'use strict';
require('dotenv').config();
const express = require('express');
const rateLimit = require('express-rate-limit');
const path = require('path');
const fs = require('fs');
const { ethers } = require('./indexer/node_modules/ethers');
const { CG_PLATFORM, priceAt, primePrices } = require('./price-history');

// PoolManager: read storage slots directly via extsload (Uniswap v4 standard)
const PM_ABI = ['function extsload(bytes32 slot) external view returns (bytes32)'];

const CHAIN_RPC = {
  arbitrum: { rpc: process.env.ARB_RPC  || 'https://arbitrum-one.public.blastapi.io', poolManager: '0x360e68faccca8ca495c1b759fd9eee466db9fb32' },
  bsc:      { rpc: process.env.BSC_RPC  || 'https://bsc.publicnode.com',              poolManager: '0x28e2ea090877bf75740558f6bfb36a5ffee9e9df' },
  base:     { rpc: process.env.BASE_RPC || 'https://base-rpc.publicnode.com',         poolManager: '0x498581ff718922c3f8e6a244956af099b2652b2b' },
  ethereum: { rpc: process.env.ETH_RPC  || 'https://ethereum-rpc.publicnode.com',     poolManager: '0x000000000004444c5dc75cb358380d2e3de08a90' },
};

// Pool state cache (1 min TTL)
const poolStateCache = {};
const POOL_STATE_TTL = 60_000;

// Current block cache per chain (30s TTL) — used for accurate timestamp estimation
const currentBlockCache = {};
const CURRENT_BLOCK_TTL = 30_000;

async function fetchCurrentBlock(chain) {
  const cached = currentBlockCache[chain];
  if (cached && Date.now() - cached.ts < CURRENT_BLOCK_TTL) return cached.block;
  try {
    const cfg = CHAIN_RPC[chain];
    const provider = new ethers.providers.JsonRpcProvider(cfg.rpc);
    const block = await provider.getBlockNumber();
    currentBlockCache[chain] = { block, ts: Date.now() };
    return block;
  } catch {
    // Fall back to cached value or last indexed block
    return currentBlockCache[chain]?.block || 0;
  }
}

// Discovered POOLS_SLOT per chain (varies between PoolManager deployments)
const chainPoolsSlot = {};
const SLOTS_TO_TRY = [5n, 6n, 7n, 8n, 4n];

function sqrtPriceX96ToPrice(sqrtPriceX96, d0, d1) {
  try {
    const Q96 = 2n ** 96n;
    const sq = BigInt(sqrtPriceX96.toString());
    const numerator = sq * sq * BigInt(10 ** d0);
    const denominator = Q96 * Q96 * BigInt(10 ** d1);
    if (denominator === 0n) return null;
    return Number(numerator * 1_000_000n / denominator) / 1_000_000;
  } catch { return null; }
}

async function fetchPoolState(chain, poolId) {
  const key = `${chain}:${poolId}`;
  const cached = poolStateCache[key];
  if (cached && Date.now() - cached.ts < POOL_STATE_TTL) return cached.data;

  const cfg = CHAIN_RPC[chain];
  if (!cfg) return null;
  try {
    const provider = new ethers.providers.JsonRpcProvider(cfg.rpc);
    const pm = new ethers.Contract(cfg.poolManager, PM_ABI, provider);

    // POOLS_SLOT varies by PoolManager deployment — discover once per chain, then cache
    const slots = chainPoolsSlot[chain] != null ? [chainPoolsSlot[chain]] : SLOTS_TO_TRY;

    for (const poolsSlot of slots) {
      const encoded = ethers.utils.defaultAbiCoder.encode(['bytes32', 'uint256'], [poolId, poolsSlot]);
      const baseSlot = ethers.utils.keccak256(encoded);
      const slot0Raw = await pm.extsload(baseSlot);
      const sqrtPriceX96 = ethers.BigNumber.from(slot0Raw).mask(160);

      if (!sqrtPriceX96.isZero()) {
        if (chainPoolsSlot[chain] == null) {
          chainPoolsSlot[chain] = poolsSlot;
          console.log(`[server] ${chain} POOLS_SLOT=${poolsSlot}`);
        }
        const liqSlot = ethers.utils.hexZeroPad(
          ethers.BigNumber.from(baseSlot).add(3).toHexString(), 32
        );
        const liqRaw = await pm.extsload(liqSlot);
        const liquidity = ethers.BigNumber.from(liqRaw).mask(128).toString();
        const data = { sqrtPriceX96, liquidity };
        poolStateCache[key] = { data, ts: Date.now() };
        return data;
      }
    }

    return null; // pool not initialized or slot not found
  } catch (e) {
    console.warn(`[server] poolState ${chain}:${poolId.slice(0, 10)}: ${e.message.slice(0, 80)}`);
    return null;
  }
}

const app = express();
const PORT = process.env.PORT || 3000;
const HTML_FILE = path.join(__dirname, 'BVCC Hook Analytics.html');
const DB_PATH = path.join(__dirname, 'indexer', 'bvcc_indexer.db');

// Approximate blocks per day per chain (for 24h window)
const BLOCKS_PER_DAY = { arbitrum: 345600, bsc: 28800, base: 43200, ethereum: 7200 };

// Seconds per block per chain — used to estimate real timestamps from block numbers
const BLOCK_SEC = { arbitrum: 0.26, bsc: 3, base: 2, ethereum: 12 };

// Stablecoins — treated as $1
const STABLES = new Set(['USDC', 'USDT', 'BUSD', 'DAI', 'FRAX', 'LUSD', 'FDUSD']);

// Native wrapped tokens → CoinGecko IDs
// v5 hooks per chain — used to rebuild each v5 pool's exact PoolKey for the operator guide.
const V5_HOOKS = {
  arbitrum: '0x429C97dD475767B1B35e7FE230226bB16bEDDDC7',
  bsc:      '0x3978F690Ce071BD9E97df3AC46aE86BAeFb31dc7',
  base:     '0xff468FF5CAa7c4dF6264B54A3BA9d444aaaf5dc7',
  ethereum: '0xdCbB78943F2142E06232961275562bC142699Dc7',
};
const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
const DYNAMIC_FEE_FLAG = 0x800000;
const poolKeyCache = {};
/**
 * The PoolKey an operator must pass to scheduleBaseFee/executeBaseFee/cancelBaseFee.
 * The DB stores the WRAPPED token for a native currency and no tick spacing, so the key is
 * rebuilt and proven: the candidate whose keccak256(abi.encode(key)) equals the poolId wins.
 * v5 only accepts dynamic-fee pools, so fee is always the dynamic flag.
 */
function v5PoolKey(p) {
  const id = `${p.chain}:${p.poolId.toLowerCase()}`;
  if (id in poolKeyCache) return poolKeyCache[id];
  const hook = V5_HOOKS[p.chain];
  let found = null;
  if (hook && p.token0_address && p.token1_address) {
    const c1 = ethers.utils.getAddress(p.token1_address);
    const c0s = [ZERO_ADDR, ethers.utils.getAddress(p.token0_address)];
    outer:
    for (const c0 of c0s) {
      for (let ts = 1; ts <= 1000; ts++) {
        const enc = ethers.utils.defaultAbiCoder.encode(
          ['address', 'address', 'uint24', 'int24', 'address'], [c0, c1, DYNAMIC_FEE_FLAG, ts, hook]);
        if (ethers.utils.keccak256(enc).toLowerCase() === p.poolId.toLowerCase()) {
          found = { currency0: c0, currency1: c1, fee: DYNAMIC_FEE_FLAG, tickSpacing: ts, hooks: hook };
          break outer;
        }
      }
    }
  }
  poolKeyCache[id] = found;
  return found;
}

const NATIVE_SYMBOLS = { WBNB: 'bnb', BNB: 'bnb', WETH: 'eth', ETH: 'eth', WMATIC: 'matic' };

// Price cache (5 min TTL)
let priceCache = { data: null, ts: 0 };
async function fetchPrices() {
  if (priceCache.data && Date.now() - priceCache.ts < 5 * 60_000) return priceCache.data;
  try {
    const r = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=binancecoin,ethereum,matic-network&vs_currencies=usd');
    const j = await r.json();
    priceCache.data = {
      bnb:   j['binancecoin']?.usd  || 0,
      eth:   j['ethereum']?.usd     || 0,
      matic: j['matic-network']?.usd || 0,
    };
    priceCache.ts = Date.now();
    console.log(`[server] prices: BNB=$${priceCache.data.bnb} ETH=$${priceCache.data.eth}`);
  } catch (e) {
    console.warn('[server] Price fetch failed:', e.message);
    priceCache.data = priceCache.data || { bnb: 0, eth: 0, matic: 0 };
  }
  return priceCache.data;
}

/**
 * STRICT input-side USD value — the ONLY valid basis for LP / base / dynamic / penalty fees.
 *
 * Priced from the input token's contract address at the swap's own timestamp. Deliberately no
 * symbol-based fallback (a token whose symbol reads "ETH" or "USDC" is not necessarily either)
 * and deliberately no fallback to the output side: valuing a swap by what came out and then
 * charging the LP fee against that figure inflates fees without bound.
 *
 * Returns null when the input token cannot be priced — the swap is then left out of fee math.
 */
function swapInputUsdValue(swap) {
  if (!swap || !swap.tokenIn || !swap.amountIn || !swap.timestamp) return null;
  const amt = parseFloat(swap.amountIn);
  if (!isFinite(amt) || amt <= 0) return null;
  const px = priceAt(swap.chain, swap.tokenIn, swap.timestamp);
  if (px == null) return null;
  return amt * px;
}

/**
 * BEST-EFFORT USD value — volume and swap-size display only, never fees.
 * Falls back to the output side and then to the symbol tables, so volume coverage stays as
 * wide as it is today even for tokens CoinGecko does not list.
 */
function swapUsdValue(swap, pool, prices) {
  const strict = swapInputUsdValue(swap);
  if (strict != null) return strict;

  if (!pool || !swap.amountIn || !swap.amountOut) return null;

  const inAmt  = parseFloat(swap.amountIn);
  const outAmt = parseFloat(swap.amountOut);
  if (isNaN(inAmt) || isNaN(outAmt)) return null;

  // Output side, still priced by contract address
  if (swap.tokenOut && swap.timestamp) {
    const pxOut = priceAt(swap.chain, swap.tokenOut, swap.timestamp);
    if (pxOut != null) return outAmt * pxOut;
  }

  const inSym  = (swap.tokenIn  === pool.token0_address ? pool.token0_symbol : pool.token1_symbol)?.toUpperCase();
  const outSym = (swap.tokenOut === pool.token0_address ? pool.token0_symbol : pool.token1_symbol)?.toUpperCase();

  // Stablecoin: use amount directly as USD
  if (STABLES.has(outSym)) return outAmt;
  if (STABLES.has(inSym))  return inAmt;

  // Native token: multiply by price
  const inNative  = NATIVE_SYMBOLS[inSym];
  const outNative = NATIVE_SYMBOLS[outSym];
  if (inNative  && prices[inNative])  return inAmt  * prices[inNative];
  if (outNative && prices[outNative]) return outAmt * prices[outNative];

  return null;
}

/**
 * Fee the PoolManager actually charged, in pips (1e-6).
 *
 * On a pool created without the dynamic-fee flag the hook still emits FeeCalculated but the
 * chain ignores it and charges the static tier, so `chainFee` is the ground truth wherever the
 * indexer captured it. Rows indexed before that column existed have it NULL and fall back to
 * the hook's own number.
 */
function effectiveFeePips(s) {
  const cf = Number(s.chainFee);
  if (s.chainFee != null && Number.isFinite(cf)) return cf;
  if (s.hook_version === 'v5' && s.lpFee != null) return Number(s.lpFee);
  return Number(s.finalFee || s.baseFee || 0);
}

/**
 * Fee the hook asked the PoolManager to charge. v4.3 overrides with finalFee; v5 overrides with
 * lpFee (the LPs keep 90 % of F, the hook fee is taken on top), so comparing v5's chainFee
 * against finalFee would flag every v5 pool as static.
 */
function hookChargedFee(s) {
  return s.hook_version === 'v5' && s.lpFee != null ? Number(s.lpFee) : Number(s.finalFee);
}

/** True when the chain charged something other than what the hook computed (static-fee pool). */
function isStaticFeeSwap(s) {
  return s.chainFee != null && Number(s.chainFee) !== hookChargedFee(s);
}

/**
 * Bot penalty in pips that actually reached the LPs — zero on static-fee pools, where the
 * hook's penalty is cosmetic and nobody ever paid it.
 */
function bonusFeePips(s) {
  if (isStaticFeeSwap(s)) return 0;
  const bonus = Math.max(0, Number(s.finalFee || 0) - Number(s.baseFee || 0));
  // v5: the LPs keep lpFee/finalFee (90 %) of every part of F, the penalty included.
  if (s.hook_version === 'v5' && s.lpFee != null && Number(s.finalFee) > 0) {
    return Math.min(bonus, bonus * Number(s.lpFee) / Number(s.finalFee));
  }
  return bonus;
}

/**
 * USD price of a token amount given its symbol.
 */
function tokenUsdPrice(symbol, amount, prices) {
  if (symbol == null || amount == null || !isFinite(amount)) return null;
  const sym = symbol.toUpperCase();
  if (STABLES.has(sym)) return amount;
  const nativeKey = NATIVE_SYMBOLS[sym];
  if (nativeKey && prices[nativeKey]) return amount * prices[nativeKey];
  return null;
}

/**
 * sqrt(1.0001^tick) — normalized sqrtPrice (same scale as sqrtPriceX96 / 2^96).
 */
function sqrtAtTick(tick) {
  return Math.sqrt(Math.pow(1.0001, tick));
}

/**
 * Compute pool TVL from actual LP positions (positions table).
 * Handles in-range and out-of-range positions correctly.
 */
function computePoolTVLFromPositions(pool, positions, sqrtPriceX96, prices) {
  if (!positions?.length || !sqrtPriceX96) return null;

  const sqrtP = Number(BigInt(sqrtPriceX96.toString()) * 1_000_000n / (2n ** 96n)) / 1_000_000;
  if (!sqrtP || !isFinite(sqrtP)) return null;

  const d0 = pool.token0_decimals || 18;
  const d1 = pool.token1_decimals || 18;
  const scale0 = Math.pow(10, d0);
  const scale1 = Math.pow(10, d1);

  let total0 = 0, total1 = 0;

  for (const pos of positions) {
    const L = parseFloat(pos.liquidity);
    if (!L || L <= 0) continue;

    const sqrtLower = sqrtAtTick(pos.tickLower);
    const sqrtUpper = sqrtAtTick(pos.tickUpper);

    if (sqrtP <= sqrtLower) {
      // Below range: 100% token0
      total0 += L * (1 / sqrtLower - 1 / sqrtUpper) / scale0;
    } else if (sqrtP >= sqrtUpper) {
      // Above range: 100% token1
      total1 += L * (sqrtUpper - sqrtLower) / scale1;
    } else {
      // In range: both tokens
      total0 += L * (1 / sqrtP - 1 / sqrtUpper) / scale0;
      total1 += L * (sqrtP - sqrtLower) / scale1;
    }
  }

  if (!isFinite(total0) || !isFinite(total1)) return null;

  let usd0 = tokenUsdPrice(pool.token0_symbol, total0, prices);
  let usd1 = tokenUsdPrice(pool.token1_symbol, total1, prices);

  // Derive unknown token price from pool spot price
  const priceHuman = sqrtP * sqrtP * scale0 / scale1;
  if (usd0 == null && usd1 != null && total1 > 0) {
    usd0 = total0 * (usd1 / total1) * priceHuman;
  } else if (usd1 == null && usd0 != null && total0 > 0) {
    usd1 = total1 * (usd0 / total0) / priceHuman;
  }

  const tvlUsd = (usd0 != null && usd1 != null) ? usd0 + usd1 : null;
  return { amount0: total0, amount1: total1, sym0: pool.token0_symbol, sym1: pool.token1_symbol, tvlUsd };
}

/**
 * Fallback TVL from virtual reserves (when positions table is empty).
 */
function computePoolTVL(pool, latestSwap, prices) {
  if (!latestSwap?.liquidity || !latestSwap?.price) return null;

  const L = parseFloat(latestSwap.liquidity);
  const priceHuman = latestSwap.price;
  const d0 = pool.token0_decimals || 18;
  const d1 = pool.token1_decimals || 18;

  const rawPrice = priceHuman * Math.pow(10, d1) / Math.pow(10, d0);
  const sqrtRawPrice = Math.sqrt(rawPrice);
  if (!sqrtRawPrice || !isFinite(sqrtRawPrice)) return null;

  const amount0 = L / (sqrtRawPrice * Math.pow(10, d0));
  const amount1 = L * sqrtRawPrice / Math.pow(10, d1);
  if (!isFinite(amount0) || !isFinite(amount1)) return null;

  let usd0 = tokenUsdPrice(pool.token0_symbol, amount0, prices);
  let usd1 = tokenUsdPrice(pool.token1_symbol, amount1, prices);

  if (usd0 == null && usd1 != null && amount1 > 0) {
    usd0 = amount0 * (usd1 / amount1) * priceHuman;
  } else if (usd1 == null && usd0 != null && amount0 > 0) {
    usd1 = amount1 * (usd0 / amount0) / priceHuman;
  }

  let tvlUsd = null;
  if (usd0 != null && usd1 != null) tvlUsd = usd0 + usd1;

  return { amount0, amount1, sym0: pool.token0_symbol, sym1: pool.token1_symbol, tvlUsd };
}

// Token logo cache — resolved once via CoinGecko, persisted to disk (survives restarts)
const LOGOS_FILE = path.join(__dirname, 'token_logos.json');
const tokenLogoCache = fs.existsSync(LOGOS_FILE)
  ? JSON.parse(fs.readFileSync(LOGOS_FILE, 'utf8'))
  : {};
// CG_PLATFORM (chain -> CoinGecko asset platform) is imported from ./price-history

function saveLogoCache() {
  fs.writeFileSync(LOGOS_FILE + '.tmp', JSON.stringify(tokenLogoCache, null, 2));
  fs.renameSync(LOGOS_FILE + '.tmp', LOGOS_FILE);
}

async function resolveTokenLogo(address, chain, symbol) {
  if (!address) return null;
  const key = `${chain}:${address.toLowerCase()}`;
  if (key in tokenLogoCache) return tokenLogoCache[key];

  const platform = CG_PLATFORM[chain] || chain;

  // 1. Try by contract address
  try {
    const r = await fetch(`https://api.coingecko.com/api/v3/coins/${platform}/contract/${address.toLowerCase()}`);
    if (r.ok) {
      const j = await r.json();
      const logo = j.image?.small || null;
      if (logo) {
        tokenLogoCache[key] = logo;
        saveLogoCache();
        console.log(`[server] logo (contract): ${symbol} → ${logo}`);
        return logo;
      }
    }
  } catch {}

  // Small delay before second attempt to respect CoinGecko rate limits
  await new Promise(r => setTimeout(r, 300));

  // 2. Fallback: search by symbol — catches tokens not indexed by contract on CoinGecko
  if (symbol) {
    try {
      const r = await fetch(`https://api.coingecko.com/api/v3/search?query=${encodeURIComponent(symbol)}`);
      if (r.ok) {
        const j = await r.json();
        const match = (j.coins || []).find(c => c.symbol?.toUpperCase() === symbol.toUpperCase());
        const logo = match?.large || match?.thumb || null;
        if (logo) {
          tokenLogoCache[key] = logo;
          saveLogoCache();
          console.log(`[server] logo (search): ${symbol} → ${logo}`);
          return logo;
        }
      }
    } catch {}
  }

  // Do NOT cache null — retry next buildPayload cycle (avoids permanent failure from rate limiting)
  return null;
}

let db = null;
function getDb() {
  if (!db) {
    try {
      const Database = require('./indexer/node_modules/better-sqlite3');
      db = new Database(DB_PATH, { readonly: true });
    } catch (e) {
      console.warn('[server] SQLite unavailable:', e.message);
    }
  }
  return db;
}

/* ══════════════════════════════════════════
   RATE LIMITING
   Behind Cloudflare — trust CF-Connecting-IP forwarded by Apache as X-Forwarded-For
══════════════════════════════════════════ */
app.set('trust proxy', 1); // trust first proxy (Apache → Express)

const apiLimiter = rateLimit({
  windowMs: 60_000,       // 1 minute window
  max: 30,                // 30 requests per minute per IP
  standardHeaders: true,  // Return rate limit info in RateLimit-* headers
  legacyHeaders: false,
  message: { error: 'Too many requests, please slow down.' },
});

app.use('/api/', apiLimiter);

/* ══════════════════════════════════════════
   ROUTES
══════════════════════════════════════════ */

app.get('/', (req, res) => {
  res.sendFile(HTML_FILE);
});

// GEO / crawler files (served from repo root — Express has no static root)
app.get('/robots.txt', (req, res) => {
  res.type('text/plain; charset=utf-8').sendFile(path.join(__dirname, 'robots.txt'));
});
app.get('/llms.txt', (req, res) => {
  res.type('text/plain; charset=utf-8').sendFile(path.join(__dirname, 'llms.txt'));
});
app.get('/sitemap.xml', (req, res) => {
  res.type('application/xml; charset=utf-8').sendFile(path.join(__dirname, 'sitemap.xml'));
});

/* ══════════════════════════════════════════
   BACKGROUND CACHE — built once, refreshed every 60s
   The API endpoint returns instantly from cache instead of
   blocking on RPC calls (tipBlocks, TVL, prices) per request.
══════════════════════════════════════════ */
let indexerCache = null;

async function buildPayload() {
  const db = getDb();
  if (!db || !fs.existsSync(DB_PATH)) return null;
  try {
    const prices = await fetchPrices();

    // Last indexed block per chain (from indexer progress)
    const lastBlocks = {};
    for (const chain of Object.keys(BLOCKS_PER_DAY)) {
      const row = db.prepare('SELECT value FROM indexer_state WHERE key = ?').get(`last_block_${chain}`);
      lastBlocks[chain] = row ? parseInt(row.value) : 0;
    }

    // Current tip block per chain — needed for accurate timestamp estimation.
    // lastBlocks[chain] may be hours behind the real tip (indexer catching up),
    // so we use the actual current block from the RPC as the time reference.
    const tipBlocks = {};
    await Promise.all(Object.keys(BLOCKS_PER_DAY).map(async chain => {
      const tip = await fetchCurrentBlock(chain);
      tipBlocks[chain] = tip || lastBlocks[chain] || 0;
    }));

    const rawPools = db.prepare('SELECT * FROM pools').all();
    // v5 pool state (operator, launch fee, base fee, emergency) — absent until the v5 indexer ran.
    const poolMeta = {};
    const v5DefaultFee = chain => {
      const r = db.prepare('SELECT value FROM indexer_state WHERE key = ?').get(`v5_default_base_fee_${chain}`);
      return r ? Number(r.value) : 2500;
    };
    try {
      for (const m of db.prepare('SELECT * FROM pool_meta').all()) poolMeta[m.chain + ':' + m.poolId.toLowerCase()] = m;
    } catch { /* table not created yet */ }
    // Sort by real timestamp when available, otherwise estimate from block distance to tip.
    const nowSec = Math.round(Date.now() / 1000);
    function estimateTs(s) {
      if (s.timestamp) return s.timestamp;
      const tip = tipBlocks[s.chain];
      if (!tip) return 0;
      return nowSec - (tip - s.block) * (BLOCK_SEC[s.chain] || 12);
    }
    // ORDER BY matters: without it SQLite returns rowid order, so once the table grows past
    // the LIMIT we would keep the OLDEST 20k rows and every 24h window would silently empty.
    const rawSwaps = db.prepare('SELECT * FROM swaps ORDER BY timestamp DESC LIMIT 20000').all();
    rawSwaps.sort((a, b) => estimateTs(b) - estimateTs(a)); // most recent first

    // Pool lookup — used by the valuation pass below and by the swap payload further down
    const poolLookup = {};
    for (const p of rawPools) {
      poolLookup[p.chain + ':' + p.poolId] = p;
    }

    // Historical token prices by chain + contract address. One series per token, fetched in
    // <=90 day windows because CoinGecko degrades anything wider to daily granularity.
    const priceTokens = [];
    for (const p of rawPools) {
      if (p.token0_address) priceTokens.push({ chain: p.chain, address: p.token0_address, symbol: p.token0_symbol });
      if (p.token1_address) priceTokens.push({ chain: p.chain, address: p.token1_address, symbol: p.token1_symbol });
    }
    const oldestTs = rawSwaps.reduce((m, s) => (s.timestamp && s.timestamp < m ? s.timestamp : m), nowSec);
    await primePrices(priceTokens, oldestTs);

    // Value every swap once per cycle — this used to run three times per row — and derive the
    // LP fee split here so the rule exists in exactly one place, server and frontend alike.
    const usdBySwap = new Map();
    for (const s of rawSwaps) {
      const strict = swapInputUsdValue(s);
      usdBySwap.set(s.id, {
        strict,
        best:    swapUsdValue(s, poolLookup[s.chain + ':' + s.poolId], prices),
        lpFee:   strict == null ? null : strict * (effectiveFeePips(s) / 1_000_000),
        lpBonus: strict == null ? null : strict * (bonusFeePips(s)     / 1_000_000),
      });
    }
    // v5 swap classification. A launch swap is the only kind with no hook fee (hookFeePpm 0).
    // Cooldown is inferred: the hook reports one penaltyApplied flag for both surcharges, so a
    // penalised swap counts as cooldown when there was no reversal or F exceeds the reversal
    // surcharge by at least the 2.5 % cooldown surcharge (at the default base fee the rule fee
    // alone never reaches 2.5 %).
    const V5_COOLDOWN_PIPS = 25000;
    const v5Kind = s => {
      if (s.hook_version !== 'v5') return null;
      const rev = Number(s.reversalFee || 0);
      return {
        launch:   s.hookFeePpm != null && Number(s.hookFeePpm) === 0,
        reversal: rev > 0,
        cooldown: !!s.penaltyApplied && (rev === 0 || Number(s.finalFee) - rev >= V5_COOLDOWN_PIPS),
      };
    };
    // Hook fee in USD, estimated from the input side (exact-input swaps pay it in the output
    // token, worth about the same).
    const hookFeeUsd = s => {
      if (s.hook_version !== 'v5' || !s.hookFeePpm) return s.hook_version === 'v5' ? 0 : null;
      const u = usdBySwap.get(s.id)?.strict ?? usdBySwap.get(s.id)?.best ?? null;
      return u == null ? null : u * Number(s.hookFeePpm) / 1_000_000;
    };
    const usdIn   = s => usdBySwap.get(s.id)?.strict  ?? null;
    const usdBest = s => usdBySwap.get(s.id)?.best    ?? null;
    const lpFee   = s => usdBySwap.get(s.id)?.lpFee   ?? null;
    const lpBonus = s => usdBySwap.get(s.id)?.lpBonus ?? null;

    const pools = await Promise.all(rawPools.map(async p => {
      const ps = rawSwaps.filter(s => s.poolId === p.poolId && s.chain === p.chain);

      // 24h cutoff — use real timestamp when available, block estimate as fallback
      const cutoffTs = nowSec - 86400;
      const swaps24h = ps.filter(s => estimateTs(s) >= cutoffTs);

      // 7d cutoff for APR calculation
      const cutoffTs7d = nowSec - 7 * 86400;
      const swaps7d = ps.filter(s => estimateTs(s) >= cutoffTs7d);

      // Volume 24h — best-effort valuation, may fall back to the output side
      let volume24h = null;
      for (const s of swaps24h) {
        const usd = usdBest(s);
        if (usd != null) volume24h = (volume24h || 0) + usd;
      }

      // Fees collected by LPs — STRICT input-side value x the fee the chain actually charged.
      // A swap whose input token has no historical price is excluded rather than guessed at.
      let fees7d = null;
      for (const s of swaps7d) {
        const f = lpFee(s);
        if (f == null) continue;
        fees7d = (fees7d || 0) + f;
      }

      // TVL — prefer actual positions (accurate) over virtual reserves fallback
      const onChain   = await fetchPoolState(p.chain, p.poolId);
      const positions = db.prepare('SELECT * FROM positions WHERE chain=? AND poolId=?').all(p.chain, p.poolId);
      // v5 pools never use the virtual-reserves fallback: it counts concentrated liquidity as
      // if it spanned every price (a $9.66 ETH/USDC position showed $84). Their positions are
      // always backfilled from creation, so until that runs the TVL is simply unknown.
      // Pools rebuilt by reindex-ml-missing.cjs that ended with no positions were fully withdrawn.
      const mlRebuilt = !!db.prepare('SELECT 1 FROM indexer_state WHERE key = ?')
        .get(`ml_rebuilt_${p.chain}_${p.poolId.toLowerCase()}`);
      const tvl = (positions.length > 0 && onChain)
        ? computePoolTVLFromPositions(p, positions, onChain.sqrtPriceX96, prices)
        : (mlRebuilt && positions.length === 0)
          ? { amount0: 0, amount1: 0, sym0: p.token0_symbol, sym1: p.token1_symbol, tvlUsd: 0 }
        : p.hook_version === 'v5' ? null
        : computePoolTVL(p, onChain ? {
            liquidity: onChain.liquidity,
            price: sqrtPriceX96ToPrice(onChain.sqrtPriceX96, p.token0_decimals || 18, p.token1_decimals || 18),
          } : null, prices);

      // Token logos — resolved sequentially to avoid CoinGecko rate limiting on startup
      const logoUri0 = await resolveTokenLogo(p.token0_address, p.chain, p.token0_symbol);
      const logoUri1 = await resolveTokenLogo(p.token1_address, p.chain, p.token1_symbol);

      // APR = annualised LP fees / TVL (7d window → × 52.14 weeks/year)
      // Uses finalFee (includes bot penalty) → real yield for LPs
      const apr7d = (fees7d != null && tvl?.tvlUsd > 0)
        ? (fees7d / tvl.tvlUsd) * (365 / 7) * 100
        : null;

      // Dynamic fee sanity check — compares the fee the hook computed (finalFee) against
      // the fee the PoolManager actually charged (chainFee, from the Swap event itself).
      // They only match on pools initialized with the dynamic-fee flag; on a pool created
      // with a fixed fee tier, the hook still emits FeeCalculated but the chain ignores it
      // and always charges the static tier — the hook's number becomes purely cosmetic.
      // Real case: BVCC ETH/USDC pool 0x83fdf8b0... (static 500) vs 0x3237341f... (dynamic).
      const latestWithChainFee = ps.find(s => s.chainFee != null);
      const feeMode = !latestWithChainFee ? 'unknown'
        : (isStaticFeeSwap(latestWithChainFee) ? 'static' : 'dynamic');

      return {
        id: p.poolId,
        chain: p.chain,
        hookVersion: p.hook_version || 'v4.3',
        swapsTotal: ps.length,
        botSwaps: ps.filter(s => s.penaltyApplied).length,
        symbol0: p.token0_symbol,
        symbol1: p.token1_symbol,
        currency0: p.token0_address,
        currency1: p.token1_address,
        decimals0: p.token0_decimals,
        decimals1: p.token1_decimals,
        fee: p.hook_version === 'v5'
          ? (poolMeta[p.chain + ':' + p.poolId.toLowerCase()]?.base_fee ?? v5DefaultFee(p.chain))
          : (ps.length ? ps[0].baseFee : null),
        feeMode,
        chainFee: latestWithChainFee ? latestWithChainFee.chainFee : null,
        blockNumber: p.discovered_at,
        volume24h,
        volume24hSwaps: swaps24h.length,
        fees7d,
        apr7d,
        v5: p.hook_version === 'v5' ? (() => {
          const m = poolMeta[p.chain + ':' + p.poolId.toLowerCase()] || {};
          const kinds = ps.map(v5Kind);
          let hookFees = null;
          for (const s of ps) { const f = hookFeeUsd(s); if (f != null) hookFees = (hookFees || 0) + f; }
          return {
            poolKey:         v5PoolKey(p),
            operator:        m.operator || null,
            pendingOperator: m.pending_operator || null,
            createdTs:       m.created_ts || null,
            launchEndsAt:    m.launch_ends_at || null,
            // Current base fee: the pool's last BaseFeeSet, else the hook's default for every
            // pool without its own (0.25 % unless the admin changed it with DefaultBaseFeeSet).
            baseFee:         m.base_fee ?? v5DefaultFee(p.chain),
            pendingBaseFee:  m.pending_base_fee ?? null,
            pendingEffective: m.pending_effective ?? null,
            pendingByAdmin:  m.pending_by_admin == null ? null : !!m.pending_by_admin,
            emergency:       !!m.emergency,
            hookFeesUsd:     hookFees,
            reversalSwaps:   kinds.filter(k => k?.reversal).length,
            cooldownSwaps:   kinds.filter(k => k?.cooldown).length,
            launchSwaps:     kinds.filter(k => k?.launch).length,
          };
        })() : null,
        tvlUsd:   tvl?.tvlUsd   ?? null,
        // true when TVL comes from the virtual-reserves fallback (no LP positions indexed):
        // an estimate that over-counts concentrated liquidity.
        tvlEstimated: tvl?.tvlUsd != null && !(positions.length > 0 && onChain) && !mlRebuilt,
        tvlToken0: tvl ? `${tvl.amount0.toPrecision(4)} ${tvl.sym0}` : null,
        tvlToken1: tvl ? `${tvl.amount1.toPrecision(4)} ${tvl.sym1}` : null,
        logoUri0,
        logoUri1,
      };
    }));

    const swaps = rawSwaps.map(s => {
      const pool = poolLookup[s.chain + ':' + s.poolId];
      let symIn = null, symOut = null;
      if (pool && s.tokenIn) {
        symIn  = s.tokenIn  === pool.token0_address ? pool.token0_symbol : pool.token1_symbol;
        symOut = s.tokenOut === pool.token0_address ? pool.token0_symbol : pool.token1_symbol;
      }
      return {
        poolId:         s.poolId,
        chain:          s.chain,
        hookVersion:    s.hook_version || 'v4.3',
        blockNumber:    s.block,
        timestamp:      estimateTs(s),
        txHash:         s.txHash,
        baseFee:        s.baseFee,
        finalFee:       s.finalFee,
        chainFee:       s.chainFee ?? null,
        lpFee:          s.lpFee ?? null,       // v5 only
        hookFeePpm:     s.hookFeePpm ?? null,  // v5 only
        reversalFee:    s.reversalFee ?? null, // v5 only
        reversalTicks:  s.reversalTicks ?? null,
        v5:             v5Kind(s),             // { launch, reversal, cooldown } on v5 swaps
        hookFeeUsd:     hookFeeUsd(s),
        gasLevel:       s.gasLevel,
        penaltyApplied: !!s.penaltyApplied,
        strategy:       s.strategy,
        amountIn:       s.amountIn  ?? null,
        amountOut:      s.amountOut ?? null,
        tokenInSym:     symIn,
        tokenOutSym:    symOut,
        amount0:        s.amountIn  ?? null,
        amount1:        s.amountOut ?? null,
        usdValue:       usdBest(s),   // best-effort — volume / swap-size display
        usdValueIn:     usdIn(s),     // strict input-side — the only valid basis for fee math
        // LP fee split, already in USD. lpFeeUsd is what the LPs earned on this swap;
        // lpBonusUsd is the slice of it that came from the bot penalty (0 on static-fee pools).
        lpFeeUsd:       lpFee(s),
        lpBonusUsd:     lpBonus(s),
      };
    });

    const totalBots = swaps.filter(s => s.penaltyApplied).length;
    const hookEventCounts = {};
    const hookEventCountsByVersion = {};
    for (const s of swaps) {
      hookEventCounts[s.chain] = (hookEventCounts[s.chain] || 0) + 1;
      const byV = (hookEventCountsByVersion[s.chain] ||= {});
      byV[s.hookVersion] = (byV[s.hookVersion] || 0) + 1;
    }

    const totalVolume24h = pools.reduce((a, p) => a + (p.volume24h || 0), 0);

    return {
      pools,
      swaps,
      hookEventCounts,
      hookEventCountsByVersion,
      nativePrices: { arbitrum: prices.eth, base: prices.eth, ethereum: prices.eth, bsc: prices.bnb },
      timestamp:  Date.now(),
      isLiveData: true,
      stats: {
        totalSwaps: swaps.length,
        totalBots,
        botRate: swaps.length ? (totalBots / swaps.length * 100).toFixed(1) : '0',
        totalVolume24h,
      }
    };
  } catch (err) {
    console.error('[buildPayload] Error:', err.message);
    return null;
  }
}

// All-chain indexer data — served instantly from cache
app.get('/api/indexer', (req, res) => {
  if (!indexerCache) {
    return res.status(503).json({ error: 'Data not ready yet — server is warming up, try again in a few seconds' });
  }
  res.setHeader('Cache-Control', 'no-store');
  res.json(indexerCache);
});

// Static assets
app.use('/assets', express.static(path.join(__dirname, 'assets')));

/* ══════════════════════════════════════════
   STARTUP
══════════════════════════════════════════ */
app.listen(PORT, '127.0.0.1', () => {
  console.log(`[server] BVCC Hook Analytics → http://localhost:${PORT}`);
  console.log(`[server] DB: ${DB_PATH}`);

  // Warm cache immediately, then refresh every 60s in background.
  // Guarded against overlap: a cold start has to back-fill price history and can easily run
  // longer than the 60s interval, and two concurrent passes would double the CoinGecko calls.
  let refreshing = false;
  async function refreshCache() {
    if (refreshing) return;
    refreshing = true;
    try {
      const payload = await buildPayload();
      if (payload) {
        indexerCache = payload;
        const priced = payload.swaps.filter(s => s.usdValueIn != null).length;
        console.log(`[server] Cache refreshed — ${payload.swaps.length} swaps (${priced} priced for fees), ${payload.pools.length} pools`);

        // Say it out loud when the fee math is running blind. A price series that stops being
        // refreshed empties the Fee Revenue chart and zeroes APR while swap counts and volume
        // (which fall back to symbols) keep looking perfectly healthy — easy to miss for days.
        const dayAgo = Math.floor(Date.now() / 1000) - 86400;
        const recent = payload.swaps.filter(s => s.timestamp >= dayAgo);
        const blind = recent.filter(s => s.usdValueIn == null).length;
        if (recent.length >= 10 && blind > recent.length / 2) {
          console.warn(`[server] WARNING: ${blind}/${recent.length} swaps in the last 24h have no input-token price — `
                     + `LP fees and APR are incomplete. Diagnose with: node diag-prices.js`);
        }
      }
    } finally {
      refreshing = false;
    }
  }

  refreshCache();
  setInterval(refreshCache, 60_000);
});
