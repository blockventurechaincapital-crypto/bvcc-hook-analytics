'use strict';
/**
 * price-history.js — Historical USD prices per token, resolved by chain + contract address.
 *
 * Used as the ONLY basis for LP / base / dynamic / penalty fee USD math. A swap whose input
 * token cannot be priced by contract address is excluded from fee math — there is deliberately
 * no symbol-based fallback and no fallback to the output side of the swap.
 *
 * Series are fetched from CoinGecko in windows of <= 90 days, which is what makes CoinGecko
 * return HOURLY granularity. A single request spanning more than 90 days silently degrades to
 * daily points, which is not precise enough to value an individual swap.
 *
 * Two passes, with very different costs:
 *   - SPOT  — ONE batched /simple/price call covers every token on every chain and appends a
 *             fresh point to each series. Flat in the number of tokens, so this is what keeps
 *             recent swaps priceable no matter how many pools exist.
 *   - RANGE — market_chart/range fills the hourly history behind the tail, per token, budgeted,
 *             and only once a day per token rather than once an hour.
 * Refreshing the tail per token used to cost ~1 call per token per hour (~700-1000 a day at 30-40
 * tokens), which quietly drains CoinGecko's demo quota of 10k calls/month around the middle of
 * the month. Every series then freezes on the same day and LP fees vanish from the charts while
 * volume, which has a symbol-based fallback, keeps working.
 */

const fs = require('fs');
const path = require('path');

// Writable caches live in their own folder (CACHE_DIR, default ./cache) so the server's user
// only needs write access there, never to the folder that holds the code.
const CACHE_DIR = process.env.CACHE_DIR || path.join(__dirname, 'cache');
const PRICES_FILE = path.join(CACHE_DIR, 'token_prices.json');
const LEGACY_PRICES_FILE = path.join(__dirname, 'token_prices.json'); // read-only fallback

// chain → CoinGecko asset platform id
const CG_PLATFORM = {
  arbitrum: 'arbitrum-one',
  bsc:      'binance-smart-chain',
  base:     'base',
  ethereum: 'ethereum',
};

const CG_BASE = 'https://api.coingecko.com/api/v3';

// <= 90 days per request → CoinGecko returns hourly points. Never widen this.
const CHUNK_SEC = 89 * 86400;
// CoinGecko free/demo tier only serves 365 days of history
const MAX_HISTORY_SEC = 364 * 86400;
// A swap is priced from the nearest point within this distance; beyond it we return null
const MAX_GAP_SEC = 6 * 3600;
// Re-fetch the hourly history behind the tail once it is this stale. The spot pass keeps the
// tail itself fresh in between, so this no longer has to run every hour per token.
const HISTORY_REFRESH_SEC = 20 * 3600;
// How often the batched spot pass runs
const SPOT_REFRESH_SEC = 1800;
// ...but a spot point is only appended when the series has nothing newer than this, so the
// series stays roughly hourly (like the range data) instead of doubling in size every day.
const MIN_SPOT_GAP_SEC = 2700;
// CoinGecko ids per batched /simple/price call (URL length is the real limit)
const SPOT_ID_BATCH = 50;
// Contract -> CoinGecko id lookups per cycle. One per token, once, cached forever after.
// Kept low on the keyless tier, which starts refusing after a handful of calls a minute.
const maxIdLookupsPerCycle = () => (process.env.COINGECKO_API_KEY ? 5 : 3);
// A token CoinGecko does not list is re-checked at most this often
const UNLISTED_RECHECK_SEC = 24 * 3600;
// Politeness: spacing between calls and a per-cycle cap so a cold backfill spreads over
// several refresh cycles instead of tripping the rate limiter. The keyless public tier is far
// stricter than the demo tier, so pace accordingly.
const maxHistoryCallsPerCycle = () => (process.env.COINGECKO_API_KEY ? 25 : 5);
const callGapMs = () => (process.env.COINGECKO_API_KEY ? 2000 : 6000);

function loadCache() {
  try {
    if (fs.existsSync(PRICES_FILE)) return JSON.parse(fs.readFileSync(PRICES_FILE, 'utf8'));
    if (fs.existsSync(LEGACY_PRICES_FILE)) return JSON.parse(fs.readFileSync(LEGACY_PRICES_FILE, 'utf8'));
  } catch (e) {
    console.warn('[prices] cache unreadable, starting empty:', e.message);
  }
  return {};
}

const cache = loadCache();
let dirty = false;
// Set after a 429; priming is skipped entirely until it passes. The keyless public tier throttles
// hard, and retrying inside the penalty window just extends it. Consecutive 429s back off
// exponentially: a fixed 90s retry against a tier that is refusing everything simply burns the
// per-minute allowance forever, which is how a whole month of prices can go missing.
let rateLimitedUntil = 0;
let rateLimitStreak = 0;
// Consecutive cycles in which the spot pass could not cover every token
let pendingStreak = 0;
const PENDING_STREAK_MAX = 20;
const RATE_LIMIT_COOLDOWN_MS = 90_000;
const RATE_LIMIT_MAX_MS = 15 * 60_000;

function noteRateLimited() {
  rateLimitStreak++;
  const wait = Math.min(RATE_LIMIT_COOLDOWN_MS * 2 ** (rateLimitStreak - 1), RATE_LIMIT_MAX_MS);
  rateLimitedUntil = Date.now() + wait;
  console.warn(`[prices] rate limited — pausa ${Math.round(wait / 1000)}s`);
}

function noteCallOk() { rateLimitStreak = 0; }

function savePriceCache() {
  if (!dirty) return;
  try {
    // Drop points older than the window CoinGecko will ever serve again: they can no longer be
    // re-requested (primePrices floors every request at now - MAX_HISTORY_SEC) and swaps that
    // old are long out of every chart. Without this the file grows forever.
    const floorMs = (Math.floor(Date.now() / 1000) - MAX_HISTORY_SEC) * 1000;
    for (const entry of Object.values(cache)) {
      if (!entry.points || !entry.points.length || entry.points[0][0] >= floorMs) continue;
      entry.points = entry.points.filter(p => p[0] >= floorMs);
    }
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(PRICES_FILE + '.tmp', JSON.stringify(cache));
    fs.renameSync(PRICES_FILE + '.tmp', PRICES_FILE);
    dirty = false;
  } catch (e) {
    console.warn('[prices] cache write failed:', e.message);
  }
}

const keyOf = (chain, address) => `${chain}:${String(address).toLowerCase()}`;

// unix seconds of the last successful spot pass (memory only: a restart costs one extra call)
let lastSpotAt = 0;

const sleep = ms => new Promise(r => setTimeout(r, ms));

/**
 * GET /coins/{platform}/contract/{address}/market_chart/range
 * Returns { prices: [[ms, usd], ...] }, or { unlisted: true } on 404.
 * Throws on any other failure so the caller can retry next cycle without corrupting the cache.
 */
async function fetchRange(platform, address, from, to) {
  const url = `${CG_BASE}/coins/${platform}/contract/${address}`
            + `/market_chart/range?vs_currency=usd&from=${from}&to=${to}`;
  const headers = process.env.COINGECKO_API_KEY
    ? { 'x-cg-demo-api-key': process.env.COINGECKO_API_KEY }
    : {};

  const r = await fetch(url, { headers });
  if (r.status === 404) { noteCallOk(); return { unlisted: true }; }
  if (r.status === 429) { const e = new Error('rate limited (429)'); e.rateLimited = true; throw e; }
  if (!r.ok) throw new Error(`HTTP ${r.status}`);

  noteCallOk();
  const j = await r.json();
  return { prices: Array.isArray(j.prices) ? j.prices : [] };
}

/**
 * GET /coins/{platform}/contract/{address} — resolve a contract to its CoinGecko id.
 *
 * Done once per token and cached forever: the id is what lets the spot pass below price every
 * token in ONE call. Resolving by symbol instead would be wrong — the BSC contract labelled UFI
 * is a different coin from the "UFI" that a symbol search returns, and prices differ by 10x.
 */
async function fetchCoinId(platform, address) {
  // Everything but the id is dead weight here — the full coin document is hundreds of KB
  const url = `${CG_BASE}/coins/${platform}/contract/${address}`
            + `?localization=false&tickers=false&market_data=false&community_data=false`
            + `&developer_data=false&sparkline=false`;
  const headers = process.env.COINGECKO_API_KEY
    ? { 'x-cg-demo-api-key': process.env.COINGECKO_API_KEY }
    : {};

  const r = await fetch(url, { headers });
  if (r.status === 404) { noteCallOk(); return { unlisted: true }; }
  if (r.status === 429) { const e = new Error('rate limited (429)'); e.rateLimited = true; throw e; }
  if (!r.ok) throw new Error(`HTTP ${r.status}`);

  noteCallOk();
  const j = await r.json();
  if (!j || !j.id) return { unlisted: true };
  return { id: j.id };
}

/**
 * GET /simple/price?ids=a,b,c — current USD price for a whole batch of coins in one call.
 *
 * Deliberately NOT /simple/token_price with contract addresses: the keyless tier caps that at a
 * single address per request (error 10012), while ids batch freely on every tier.
 */
async function fetchSimplePrices(ids) {
  const url = `${CG_BASE}/simple/price`
            + `?ids=${ids.join(',')}&vs_currencies=usd&include_last_updated_at=true`;
  const headers = process.env.COINGECKO_API_KEY
    ? { 'x-cg-demo-api-key': process.env.COINGECKO_API_KEY }
    : {};

  const r = await fetch(url, { headers });
  if (r.status === 429) { const e = new Error('rate limited (429)'); e.rateLimited = true; throw e; }
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  noteCallOk();
  return r.json();
}

/** Merge new [ms, usd] points into an existing sorted series, de-duplicating by timestamp. */
function mergePoints(existing, incoming) {
  const byTs = new Map();
  for (const p of existing) byTs.set(p[0], p[1]);
  for (const p of incoming) {
    if (!Array.isArray(p) || p.length < 2) continue;
    const ts = Number(p[0]), px = Number(p[1]);
    if (!Number.isFinite(ts) || !Number.isFinite(px) || px <= 0) continue;
    byTs.set(ts, px);
  }
  return [...byTs.entries()].sort((a, b) => a[0] - b[0]);
}

/** Split [from, to] into consecutive windows of at most CHUNK_SEC seconds. */
function chunkRange(from, to) {
  const out = [];
  for (let start = from; start < to; start += CHUNK_SEC) {
    out.push([start, Math.min(start + CHUNK_SEC, to)]);
  }
  return out;
}

/**
 * USD price of `address` on `chain` at `tsSec`, from the in-memory series.
 * Synchronous — never fetches. Returns null when the series is missing or the nearest
 * known point is further away than MAX_GAP_SEC.
 */
function priceAt(chain, address, tsSec) {
  if (!chain || !address || !tsSec) return null;
  const entry = cache[keyOf(chain, address)];
  const pts = entry && entry.points;
  if (!pts || !pts.length) return null;

  const target = tsSec * 1000;

  // Binary search for the insertion point, then compare the two neighbours
  let lo = 0, hi = pts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (pts[mid][0] < target) lo = mid + 1; else hi = mid;
  }
  let best = pts[lo];
  if (lo > 0 && Math.abs(pts[lo - 1][0] - target) < Math.abs(best[0] - target)) best = pts[lo - 1];

  if (Math.abs(best[0] - target) > MAX_GAP_SEC * 1000) return null;
  return best[1];
}

/**
 * Append a fresh point to every series, in ONE call for all tokens on all chains.
 *
 * This is the cheap pass, and the one that decides whether a swap from the last few hours can
 * be valued at all: priceAt() refuses anything further than MAX_GAP_SEC from a known point.
 * Its cost is flat in the number of tokens, so adding pools no longer pushes the daily call
 * count up. What it replaced — one market_chart/range per token per hour — cost ~1 call per
 * token per hour and drained the demo tier's 10k calls/month around the middle of the month,
 * after which every series froze on the same day and LP fees silently left the charts while
 * volume, which has a symbol fallback, carried on looking healthy.
 */
async function primeSpotPrices(seen, now) {
  // Id lookups run every cycle even when the price batch is not due yet: they are a one-off
  // cost per token and nothing can be priced cheaply until they are done.
  const due = now - lastSpotAt >= SPOT_REFRESH_SEC;

  let calls = 0;
  let lookups = 0;
  let pending = 0;   // tokens still without an id: they cannot be priced by the batch yet
  let ok = true;

  // id -> the cache entries that share it (WETH on two chains can resolve to the same coin)
  const byId = new Map();

  for (const [k, t] of seen) {
    const entry = cache[k] || (cache[k] = {});
    if (entry.unlisted && now - (entry.checkedAt || 0) < UNLISTED_RECHECK_SEC) continue;

    if (!entry.cgId) {
      // Resolve a few per cycle: the rest are picked up on later cycles, and once resolved the
      // id is cached for good.
      if (lookups >= maxIdLookupsPerCycle()) { pending++; continue; }
      if (calls > 0) await sleep(callGapMs());
      calls++; lookups++;

      let res;
      try {
        res = await fetchCoinId(CG_PLATFORM[t.chain], String(t.address).toLowerCase());
      } catch (e) {
        console.warn(`[prices] id ${t.chain}:${t.symbol || k.slice(-8)} ${e.message}`);
        pending++;
        if (e.rateLimited) { noteRateLimited(); ok = false; break; }
        continue;
      }
      if (res.unlisted) {
        entry.unlisted = true;
        entry.checkedAt = now;
        dirty = true;
        continue;
      }
      entry.cgId = res.id;
      delete entry.unlisted;   // CoinGecko knows this contract after all
      dirty = true;
    }

    if (!byId.has(entry.cgId)) byId.set(entry.cgId, []);
    byId.get(entry.cgId).push(entry);
  }

  // Also batch right after resolving new ids, so a token just added to a pool gets a price now
  // instead of waiting out the refresh interval unpriceable.
  const ids = [...byId.keys()];
  for (let i = 0; ok && (due || lookups) && i < ids.length; i += SPOT_ID_BATCH) {
    const batch = ids.slice(i, i + SPOT_ID_BATCH);
    if (calls > 0) await sleep(callGapMs());
    calls++;

    let res;
    try {
      res = await fetchSimplePrices(batch);
    } catch (e) {
      console.warn(`[prices] spot: ${e.message}`);
      if (e.rateLimited) noteRateLimited();
      ok = false;
      break;
    }

    for (const [id, v] of Object.entries(res || {})) {
      const px = Number(v && v.usd);
      if (!Number.isFinite(px) || px <= 0) continue;
      // last_updated_at is the price's own timestamp; fall back to now if absent
      const ts = Number(v.last_updated_at) || now;
      for (const entry of byId.get(id) || []) {
        const pts = entry.points || [];
        const newest = pts.length ? pts[pts.length - 1][0] / 1000 : 0;
        entry.spotTo = now;
        if (ts - newest < MIN_SPOT_GAP_SEC) continue;
        entry.points = mergePoints(pts, [[ts * 1000, px]]);
        dirty = true;
      }
    }
  }

  // Only count the pass as done when nothing failed, so a failure retries on the next cycle
  if (ok && (due || lookups)) lastSpotAt = now;
  return { calls, pending, healthy: ok };
}

/**
 * Ensure every {chain, address} has a price series covering [fromTs, now].
 * Incremental and budgeted: work left undone this cycle is picked up on the next one.
 */
async function primePrices(tokens, fromTs) {
  if (Date.now() < rateLimitedUntil) {
    return { calls: 0, complete: false, cooling: true };
  }
  const now = Math.floor(Date.now() / 1000);
  const floorTs = now - MAX_HISTORY_SEC;
  const wanted = Math.max(Math.floor(fromTs || floorTs), floorTs);

  // De-duplicate — the same token appears in several pools
  const seen = new Map();
  for (const t of tokens || []) {
    if (!t || !t.chain || !t.address) continue;
    if (!CG_PLATFORM[t.chain]) continue;
    seen.set(keyOf(t.chain, t.address), t);
  }

  // Cheap pass first: it is what keeps the most recent swaps priceable even when the range
  // budget below is exhausted or CoinGecko is refusing range requests.
  const spot = await primeSpotPrices(seen, now);
  const spotCalls = spot.calls;

  // And it goes FIRST in the queue, not just first in the code. The history pass only adds
  // retroactive precision, while the spot pass is what lets today's swaps be priced at all —
  // and on the keyless tier the two compete for the same handful of calls per minute. Letting
  // ~25 range requests a cycle run while ids are still unresolved keeps the whole thing in a
  // permanent 429 and nothing ever gets priced.
  // ...but the block expires: one token stuck on a persistent error must not keep the history
  // paused forever.
  const blockHistory = spot.pending || !spot.healthy;
  pendingStreak = blockHistory ? pendingStreak + 1 : 0;

  if (blockHistory && pendingStreak <= PENDING_STREAK_MAX) {
    if (spotCalls) savePriceCache();
    if (spotCalls || spot.pending) {
      console.log(`[prices] ${spotCalls} spot call(s)`
                + `${spot.healthy ? `, ${spot.pending} token(s) sin id` : ', CoinGecko rechazando'}`
                + ' — historico en pausa');
    }
    return { calls: spotCalls, complete: false };
  }

  let calls = 0;
  let budgetSpent = false;

  for (const [k, t] of seen) {
    if (calls >= maxHistoryCallsPerCycle()) { budgetSpent = true; break; }

    const platform = CG_PLATFORM[t.chain];
    const address = String(t.address).toLowerCase();
    const entry = cache[k] || (cache[k] = {});

    if (entry.unlisted && now - (entry.checkedAt || 0) < UNLISTED_RECHECK_SEC) continue;

    // Which windows are still missing?
    // Driven by coveredFrom/coveredTo, never by points.length: the spot pass above adds points
    // without adding hourly coverage, and a token whose only point is a spot one still needs
    // its history fetched.
    const gaps = [];
    if (entry.coveredFrom == null || entry.coveredTo == null) {
      gaps.push([wanted, now]);
    } else {
      if (wanted < entry.coveredFrom) gaps.push([wanted, entry.coveredFrom]);
      if (now - entry.coveredTo > HISTORY_REFRESH_SEC) gaps.push([entry.coveredTo, now]);
    }
    if (!gaps.length) continue;

    for (const [gFrom, gTo] of gaps) {
      for (const [cFrom, cTo] of chunkRange(gFrom, gTo)) {
        if (calls >= maxHistoryCallsPerCycle()) { budgetSpent = true; break; }
        if (calls > 0) await sleep(callGapMs());
        calls++;

        let res;
        try {
          res = await fetchRange(platform, address, cFrom, cTo);
        } catch (e) {
          // Never advance coverage on failure — retry next cycle
          console.warn(`[prices] ${t.chain}:${t.symbol || address.slice(0, 10)} ${e.message}`);
          // Back off entirely on a rate limit: more calls now would only deepen the penalty
          if (e.rateLimited) {
            noteRateLimited();
            budgetSpent = true;
          }
          break;
        }

        if (res.unlisted) {
          entry.unlisted = true;
          entry.checkedAt = now;
          dirty = true;
          console.log(`[prices] ${t.chain}:${t.symbol || address.slice(0, 10)} not listed on CoinGecko`);
          break;
        }

        delete entry.unlisted;
        entry.points = mergePoints(entry.points || [], res.prices);
        // Coverage tracks what we asked for, not what came back: a token that did not exist
        // yet in an early window legitimately returns no points, and must not be re-requested.
        entry.coveredFrom = entry.coveredFrom == null ? cFrom : Math.min(entry.coveredFrom, cFrom);
        entry.coveredTo   = entry.coveredTo   == null ? cTo   : Math.max(entry.coveredTo,   cTo);
        entry.checkedAt = now;
        dirty = true;
      }
      if (budgetSpent) break;
    }
    if (budgetSpent) break;
  }

  if (calls || spotCalls) {
    savePriceCache();
    console.log(`[prices] ${spotCalls} spot + ${calls} history CoinGecko call(s)`
              + `${budgetSpent ? ' — budget reached, continuing next cycle' : ''}`);
  }
  return { calls: calls + spotCalls, complete: !budgetSpent };
}

module.exports = { CG_PLATFORM, priceAt, primePrices, savePriceCache, PRICES_FILE, CACHE_DIR };
