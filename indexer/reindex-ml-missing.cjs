// reindex-ml-missing.cjs — Rebuild the LP positions of every pool that has NONE in the DB.
//
// Why: a pool enters `pools` with its first hook swap, but its first mint always comes before.
// Pools discovered before the ML backfill existed (indexer.cjs queueMLBackfill) never got that
// first mint, so they have zero positions and server.js falls back to virtual reserves, which
// over-count concentrated liquidity (real case: ETH/USD₮0 on Arbitrum showed $3.1K for ~$318).
//
// For each such pool: find its PoolManager `Initialize` block, read every ModifyLiquidity from
// there up to the indexer's ML cursor (`last_ml_block_<chain>`), and apply them in one
// transaction. Everything after the cursor is the regular ML pass's job, so nothing is counted
// twice. A pool whose liquidity was fully withdrawn correctly ends with zero positions.
//
// Safe with the indexer running: it catches up with the indexer's ML cursor before writing.
//
// Usage:  node reindex-ml-missing.cjs [chain]            (dry run: lists the pools)
//         node reindex-ml-missing.cjs [chain] --apply
//         add --force to redo pools already rebuilt (normally skipped)
// RPCs: tested defaults below, then ARB_RPCS / BSC_RPCS / BASE_RPCS / ETH_RPCS from ../.env (comma-separated).
// The getLogs range starts wide and halves on every RPC error, so it adapts to each provider.
'use strict';

require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const { ethers } = require('ethers');
const { db, getState, setState, applyLiquidityDelta } = require('./db.cjs');

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const ONLY = args.find(a => !a.startsWith('--')) || null;
const FORCE = args.includes('--force');
// Set once a pool's positions were rebuilt from its creation. server.js reads it: a rebuilt pool
// with no positions really holds nothing (TVL 0) instead of falling back to the estimate.
const doneKey = (chain, poolId) => `ml_rebuilt_${chain}_${poolId.toLowerCase()}`;

// Free RPCs that still serve OLD logs are rare (most prune history or cap getLogs at 10–100
// blocks). The defaults below were checked to work; the .env list (ARB_RPCS, ...) is appended
// after them as extra fallbacks. bsc has no free RPC that serves old logs at a usable range.
const rpcList = (env, defaults) => [...new Set([...defaults, ...(env ? env.split(',').map(s => s.trim()).filter(Boolean) : [])])];
const CHAINS = {
  arbitrum: { chainId: 42161, rpcs: rpcList(process.env.ARB_RPCS, ['https://arb1.arbitrum.io/rpc', 'https://arb-one.api.pocket.network']),
              poolManager: '0x360e68faccca8ca495c1b759fd9eee466db9fb32', deployBlock: 414666196, startChunk: 5_000_000 },
  bsc:      { chainId: 56,    rpcs: rpcList(process.env.BSC_RPCS, ['https://bsc.api.pocket.network', 'https://bsc.publicnode.com']),
              poolManager: '0x28e2ea090877bf75740558f6bfb36a5ffee9e9df', deployBlock: 72781693,  startChunk: 5_000 },
  base:     { chainId: 8453,  rpcs: rpcList(process.env.BASE_RPCS, ['https://base.api.pocket.network', 'https://base-rpc.publicnode.com']),
              poolManager: '0x498581ff718922c3f8e6a244956af099b2652b2b', deployBlock: 39977919,  startChunk: 49_000 },
  ethereum: { chainId: 1,     rpcs: rpcList(process.env.ETH_RPCS, ['https://rpc.mevblocker.io', 'https://eth.api.pocket.network']),
              poolManager: '0x000000000004444c5dc75cb358380d2e3de08a90', deployBlock: 24096297,  startChunk: 10_000 },
};
// Only the host is ever printed: an RPC URL can carry an API key in its path.
const hostOf = url => { try { return new URL(url).host; } catch { return 'rpc'; } };
const scrub = msg => String(msg).replace(/https?:\/\/[^\s"',)]+/g, m => hostOf(m));
const makeProvider = (cfg, idx) => new ethers.providers.StaticJsonRpcProvider(cfg.rpcs[idx], cfg.chainId);

const INIT_TOPIC = ethers.utils.id('Initialize(bytes32,address,address,uint24,int24,address,uint160,int24)');
const ML_TOPIC = ethers.utils.id('ModifyLiquidity(bytes32,address,int24,int24,int256,bytes32)');
const ML_IFACE = new ethers.utils.Interface([
  'event ModifyLiquidity(bytes32 indexed id, address indexed sender, int24 tickLower, int24 tickUpper, int256 liquidityDelta, bytes32 salt)',
]);
const MIN_CHUNK = 500;
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** getLogs over [from, to] in chunks that halve on error and grow back on success. When even the
 *  smallest chunk fails the next RPC is tried; after a full round of RPCs without success, it gives up. */
async function getLogsAdaptive(cfg, state, filter, from, to, { stopAtFirst = false, backwards = false } = {}) {
  const out = [];
  let lo = from, hi = to, rotations = 0;
  while (lo <= hi) {
    const size = state.chunk;
    const a = backwards ? Math.max(lo, hi - size + 1) : lo;
    const b = backwards ? hi : Math.min(hi, lo + size - 1);
    try {
      const logs = await state.provider.getLogs({ ...filter, fromBlock: a, toBlock: b });
      out.push(...logs);
      rotations = 0;
      if (stopAtFirst && logs.length) return out;
      if (backwards) hi = a - 1; else lo = b + 1;
      state.chunk = Math.min(size * 2, cfg.startChunk);
    } catch (e) {
      if (state.chunk > MIN_CHUNK) { state.chunk = Math.max(MIN_CHUNK, Math.floor(state.chunk / 2)); continue; }
      if (++rotations >= cfg.rpcs.length) throw new Error(scrub(e.message));
      state.rpcIdx = (state.rpcIdx + 1) % cfg.rpcs.length;
      state.provider = makeProvider(cfg, state.rpcIdx);
      state.chunk = cfg.startChunk;
      console.warn(`    switching RPC → ${hostOf(cfg.rpcs[state.rpcIdx])} (${scrub(e.message).slice(0, 60)})`);
      await sleep(1000);
    }
    await sleep(100);
  }
  return out;
}

(async () => {
  const pools = db.prepare(`
    SELECT p.chain, p.poolId, p.token0_symbol || '/' || p.token1_symbol AS pair, p.discovered_at
    FROM pools p
    WHERE NOT EXISTS (SELECT 1 FROM positions x WHERE x.chain = p.chain AND x.poolId = p.poolId)
    ORDER BY p.chain`).all()
    .filter(p => (!ONLY || p.chain === ONLY) && CHAINS[p.chain] && (FORCE || !getState(doneKey(p.chain, p.poolId))));

  console.log(`${pools.length} pool(s) without positions${ONLY ? ` on ${ONLY}` : ''}${APPLY ? '' : ' — DRY RUN (add --apply to write)'}\n`);
  if (!APPLY) { for (const p of pools) console.log(`  ${p.chain.padEnd(9)} ${p.pair.padEnd(22)} ${p.poolId}`); return; }

  const states = {};
  let rebuilt = 0, empty = 0, failed = 0;
  for (const p of pools) {
    const cfg = CHAINS[p.chain];
    const st = states[p.chain] ||= { rpcIdx: 0, provider: makeProvider(cfg, 0), chunk: cfg.startChunk };
    const readCursor = () => parseInt(getState(`last_ml_block_${p.chain}`) || '0');
    process.stdout.write(`  ${p.chain.padEnd(9)} ${p.pair.padEnd(22)} `);
    try {
      // Creation block: walk back from the first swap, where Initialize almost always is.
      const init = await getLogsAdaptive(cfg, st, { address: cfg.poolManager, topics: [INIT_TOPIC, p.poolId] },
                                         cfg.deployBlock, p.discovered_at, { stopAtFirst: true, backwards: true });
      const from = init.length ? init[0].blockNumber : cfg.deployBlock;
      const filter = { address: cfg.poolManager, topics: [ML_TOPIC, p.poolId] };
      // The indexer may be running and moving its ML cursor meanwhile: keep reading until our
      // scan reaches the cursor, then write in an IMMEDIATE transaction that re-checks it (the
      // write lock stops the indexer from moving it in between). Positions become exactly the
      // events from creation to the cursor, so nothing is lost or counted twice.
      let cursor = readCursor();
      const logs = await getLogsAdaptive(cfg, st, filter, from, cursor);
      let written = false;
      for (let round = 0; round < 20 && !written; round++) {
        const now = readCursor();
        if (now > cursor) {
          logs.push(...await getLogsAdaptive(cfg, st, filter, cursor + 1, now));
          cursor = now;
          continue;
        }
        written = db.transaction(() => {
          if (readCursor() !== cursor) return false;
          db.prepare('DELETE FROM positions WHERE chain = ? AND poolId = ?').run(p.chain, p.poolId);
          for (const l of logs) {
            const a = ML_IFACE.parseLog(l).args;
            applyLiquidityDelta(p.chain, a.id.toLowerCase(), a.sender.toLowerCase(), a.tickLower, a.tickUpper, a.salt, a.liquidityDelta.toString());
          }
          setState(doneKey(p.chain, p.poolId), String(cursor));
          return true;
        }).immediate();
      }
      if (!written) throw new Error('indexer cursor kept moving; try again');
      const n = db.prepare('SELECT COUNT(*) n FROM positions WHERE chain = ? AND poolId = ?').get(p.chain, p.poolId).n;
      console.log(`${logs.length} LP events → ${n} open position(s)${init.length ? '' : ' (Initialize not found, scanned from deploy)'}`);
      if (n) rebuilt++; else empty++;
    } catch (e) {
      console.log(`FAILED: ${scrub(e.message).slice(0, 100)}`);
      failed++;
    }
  }
  console.log(`\nDone: ${rebuilt} with liquidity, ${empty} fully withdrawn (TVL 0), ${failed} failed.`);
  console.log('Restart the server (or wait for its next cycle) to recompute TVL.');
})().catch(e => { console.error(e); process.exit(1); });
