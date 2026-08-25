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
 */

const fs = require('fs');
const path = require('path');

const PRICES_FILE = path.join(__dirname, 'token_prices.json');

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
// Re-fetch the tail of a series once it is this stale
const REFRESH_SEC = 3600;
// A token CoinGecko does not list is re-checked at most this often
const UNLISTED_RECHECK_SEC = 24 * 3600;
// Politeness: spacing between calls and a per-cycle cap so a cold backfill spreads over
// several refresh cycles instead of tripping the rate limiter. The keyless public tier is far
// stricter than the demo tier, so pace accordingly.
const MAX_CALLS_PER_CYCLE = 25;
const callGapMs = () => (process.env.COINGECKO_API_KEY ? 2000 : 6000);

function loadCache() {
  try {
    if (fs.existsSync(PRICES_FILE)) return JSON.parse(fs.readFileSync(PRICES_FILE, 'utf8'));
  } catch (e) {
    console.warn('[prices] cache unreadable, starting empty:', e.message);
  }
  return {};
}

const cache = loadCache();
let dirty = false;
// Set after a 429; priming is skipped entirely until it passes. The keyless public tier throttles
// hard, and retrying inside the penalty window just extends it.
let rateLimitedUntil = 0;
const RATE_LIMIT_COOLDOWN_MS = 90_000;

function savePriceCache() {
  if (!dirty) return;
  try {
    fs.writeFileSync(PRICES_FILE + '.tmp', JSON.stringify(cache));
    fs.renameSync(PRICES_FILE + '.tmp', PRICES_FILE);
    dirty = false;
  } catch (e) {
    console.warn('[prices] cache write failed:', e.message);
  }
}

const keyOf = (chain, address) => `${chain}:${String(address).toLowerCase()}`;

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
  if (r.status === 404) return { unlisted: true };
  if (r.status === 429) { const e = new Error('rate limited (429)'); e.rateLimited = true; throw e; }
  if (!r.ok) throw new Error(`HTTP ${r.status}`);

  const j = await r.json();
  return { prices: Array.isArray(j.prices) ? j.prices : [] };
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

  let calls = 0;
  let budgetSpent = false;

  for (const [k, t] of seen) {
    if (calls >= MAX_CALLS_PER_CYCLE) { budgetSpent = true; break; }

    const platform = CG_PLATFORM[t.chain];
    const address = String(t.address).toLowerCase();
    const entry = cache[k] || (cache[k] = {});

    if (entry.unlisted && now - (entry.checkedAt || 0) < UNLISTED_RECHECK_SEC) continue;

    // Which windows are still missing?
    const gaps = [];
    if (!entry.points || !entry.points.length) {
      gaps.push([wanted, now]);
    } else {
      if (wanted < entry.coveredFrom) gaps.push([wanted, entry.coveredFrom]);
      if (now - entry.coveredTo > REFRESH_SEC) gaps.push([entry.coveredTo, now]);
    }
    if (!gaps.length) continue;

    for (const [gFrom, gTo] of gaps) {
      for (const [cFrom, cTo] of chunkRange(gFrom, gTo)) {
        if (calls >= MAX_CALLS_PER_CYCLE) { budgetSpent = true; break; }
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
            rateLimitedUntil = Date.now() + RATE_LIMIT_COOLDOWN_MS;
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

  if (calls) {
    savePriceCache();
    console.log(`[prices] ${calls} CoinGecko call(s)${budgetSpent ? ' — budget reached, continuing next cycle' : ''}`);
  }
  return { calls, complete: !budgetSpent };
}

module.exports = { CG_PLATFORM, priceAt, primePrices, savePriceCache, PRICES_FILE };
