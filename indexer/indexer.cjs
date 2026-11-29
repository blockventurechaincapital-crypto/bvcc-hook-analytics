// indexer.cjs — Multi-chain BVCC Hook indexer (4 chains, 1 SQLite DB)
'use strict';

require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const { ethers } = require('ethers');
const { db, getState, setState, poolExists, insertPool, insertSwap, applyLiquidityDelta, upsertPoolMeta } = require('./db.cjs');
const { FEE_TOPIC, FEE_TOPIC_V5, parseReceipt, discoverTokens, discoverTokensFromInitialize, sqrtToPrice, resolveSwapDirection } = require('./parser.cjs');

const splitRpcs = (env, defaults) => env ? env.split(',').map(s => s.trim()).filter(Boolean) : defaults;

// ─── Chain configs ───────────────────────────────────────────────────────────
const CHAINS = {
  arbitrum: {
    name:        'Arbitrum',
    rpcs: splitRpcs(process.env.ARB_RPCS, [
      'https://arb-one.api.pocket.network',
      'https://arbitrum.meowrpc.com',
      'https://public-arb-mainnet.fastnode.io',
      'https://arbitrum-one.public.blastapi.io',
    ]),
    hook:        '0x2097d7329389264a1542Ad50802bB0DE84a650c4',
    poolManager: '0x360e68faccca8ca495c1b759fd9eee466db9fb32',
    deployBlock: 414666196,
    // Every BVCC hook on this chain. `stateKey` keeps v4.3 on its original progress key so an
    // existing database carries on where it was; v5 starts from its own deploy block.
    // v5 goes first: its range is short, so a long v4.3 catch-up never delays it.
    hooks: [
      { version: 'v5',   address: '0x429C97dD475767B1B35e7FE230226bB16bEDDDC7', deployBlock: 527854645, stateKey: 'last_block_arbitrum_v5' },
      { version: 'v4.3', address: '0x2097d7329389264a1542Ad50802bB0DE84a650c4', deployBlock: 414666196, stateKey: 'last_block_arbitrum' },
    ],
    chunkSize:   2000,
    chunkDelay:  200,
  },
  bsc: {
    name:        'BSC',
    rpcs: splitRpcs(process.env.BSC_RPCS, [
      'https://bsc.api.pocket.network',
      'https://bsc.meowrpc.com',
      'https://bsc.publicnode.com',
      'https://bsc-dataseed1.ninicoin.io',
    ]),
    hook:        '0x8a36d8408F5285c3F81509947bc187b3c0eFD0C4',
    poolManager: '0x28e2ea090877bf75740558f6bfb36a5ffee9e9df',
    deployBlock: 72781693,
    // Every BVCC hook on this chain. `stateKey` keeps v4.3 on its original progress key so an
    // existing database carries on where it was; v5 starts from its own deploy block.
    // v5 goes first: its range is short, so a long v4.3 catch-up never delays it.
    hooks: [
      { version: 'v5',   address: '0x3978F690Ce071BD9E97df3AC46aE86BAeFb31dc7', deployBlock: 135937494, stateKey: 'last_block_bsc_v5' },
      { version: 'v4.3', address: '0x8a36d8408F5285c3F81509947bc187b3c0eFD0C4', deployBlock: 72781693, stateKey: 'last_block_bsc' },
    ],
    chunkSize:   2000,
    chunkDelay:  200,
  },
  base: {
    name:        'Base',
    rpcs: splitRpcs(process.env.BASE_RPCS, [
      'https://rpc.ankr.com/base',
      'https://mainnet.base.org',
      'https://base.drpc.org',
      'https://base-rpc.publicnode.com',
    ]),
    hook:        '0x2c56c1302B6224B2bB1906c46F554622e12F10C4',
    poolManager: '0x498581ff718922c3f8e6a244956af099b2652b2b',
    deployBlock: 39977919,
    // Every BVCC hook on this chain. `stateKey` keeps v4.3 on its original progress key so an
    // existing database carries on where it was; v5 starts from its own deploy block.
    // v5 goes first: its range is short, so a long v4.3 catch-up never delays it.
    hooks: [
      { version: 'v5',   address: '0xff468FF5CAa7c4dF6264B54A3BA9d444aaaf5dc7', deployBlock: 62735850, stateKey: 'last_block_base_v5' },
      { version: 'v4.3', address: '0x2c56c1302B6224B2bB1906c46F554622e12F10C4', deployBlock: 39977919, stateKey: 'last_block_base' },
    ],
    chunkSize:   2000,
    chunkDelay:  200,
  },
  ethereum: {
    name:        'Ethereum',
    rpcs: splitRpcs(process.env.ETH_RPCS, [
      'https://ethereum-rpc.publicnode.com',
      'https://eth.llamarpc.com',
      'https://ethereum-public.nodies.app',
      'https://eth-mainnet.public.blastapi.io',
    ]),
    hook:        '0xF9CED7D0F5292aF02385410Eda5B7570b10b50c4',
    poolManager: '0x000000000004444c5dc75cb358380d2e3de08a90',
    deployBlock: 24096297,
    // Every BVCC hook on this chain. `stateKey` keeps v4.3 on its original progress key so an
    // existing database carries on where it was; v5 starts from its own deploy block.
    // v5 goes first: its range is short, so a long v4.3 catch-up never delays it.
    hooks: [
      { version: 'v5',   address: '0xdCbB78943F2142E06232961275562bC142699Dc7', deployBlock: 26502792, stateKey: 'last_block_ethereum_v5' },
      { version: 'v4.3', address: '0xF9CED7D0F5292aF02385410Eda5B7570b10b50c4', deployBlock: 24096297, stateKey: 'last_block_ethereum' },
    ],
    chunkSize:   500,
    chunkDelay:  300,
  },
};

// ModifyLiquidity event — PoolManager emits this for every LP add/remove
const ML_TOPIC = ethers.utils.id('ModifyLiquidity(bytes32,address,int24,int24,int256,bytes32)');
const ML_IFACE = new ethers.utils.Interface([
  'event ModifyLiquidity(bytes32 indexed id, address indexed sender, int24 tickLower, int24 tickUpper, int256 liquidityDelta, bytes32 salt)',
]);

const POLL_INTERVAL_MS = 180_000; // 3 minutes between polls per chain (reduces Infura getLogs usage)
// ─────────────────────────────────────────────────────────────────────────────

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

/**
 * Try each RPC in order, return the first one that responds to getBlockNumber().
 * Returns { provider, rpcUrl } or null if all fail.
 */
async function getWorkingProvider(chainKey) {
  const { rpcs, name } = CHAINS[chainKey];
  for (const url of rpcs) {
    try {
      const provider = new ethers.providers.JsonRpcProvider(url);
      await Promise.race([
        provider.getBlockNumber(),
        new Promise((_, r) => setTimeout(() => r(new Error('timeout')), 6000))
      ]);
      return { provider, rpcUrl: url };
    } catch (e) {
      console.warn(`[${chainKey}] RPC failed (${url}): ${e.message.slice(0, 60)}`);
    }
  }
  console.error(`[${chainKey}] All RPCs unavailable — skipping this poll cycle`);
  return null;
}

/**
 * Wraps the chain's RPC list so a failed getLogs can be retried on the next RPC
 * instead of aborting the cycle.
 *
 * Without this, one RPC that answers eth_blockNumber but rejects eth_getLogs
 * stalls a chain permanently: the chunk fails, progress is never saved, and the
 * next cycle resolves the same RPC and asks for an even older range. That is how
 * Ethereum sat on block 25,818,287 for a day — publicnode 403s anything outside
 * its recent-block window ("Archive requests require a personal token"), so
 * falling a few hours behind was enough to make catching up impossible.
 *
 * `provider` reflects the RPC currently in use, so callers must read it fresh
 * after every getLogs rather than caching it.
 */
function createRpcRotator(chainKey, startUrl) {
  const urls = [startUrl, ...CHAINS[chainKey].rpcs.filter(u => u !== startUrl)];
  let idx = 0;
  let active = new ethers.providers.JsonRpcProvider(urls[0]);

  return {
    get provider() { return active; },
    get url()      { return urls[idx]; },

    /** Switch to the next RPC in the list. Returns false when exhausted. */
    rotate() {
      if (idx + 1 >= urls.length) return false;
      idx++;
      active = new ethers.providers.JsonRpcProvider(urls[idx]);
      return true;
    },

    /** getLogs that retries the same range on the next RPC when one fails. */
    async getLogs(filter, label) {
      while (true) {
        try {
          return await active.getLogs(filter);
        } catch (e) {
          console.error(`  [${chainKey}] ${label} failed on ${urls[idx]}: ${e.message.slice(0, 120)}`);
          if (!this.rotate()) throw e;
          console.warn(`  [${chainKey}] retrying ${label} via ${urls[idx]}`);
        }
      }
    },
  };
}

/**
 * Fetch FeeCalculated logs in chunked ranges for one hook of one chain.
 * `hook` is one entry of cfg.hooks: { version, address, deployBlock, stateKey }.
 * Returns { events, stalled } — `stalled` means a chunk exhausted every RPC, so
 * the range was NOT fully scanned and progress stopped short of `toBlock`.
 */
async function fetchFeeEvents(chainKey, cfg, hook, rot, fromBlock, toBlock) {
  const events = [];
  const { chunkSize, chunkDelay } = cfg;
  const stateKey = hook.stateKey;
  const feeTopic = hook.version === 'v5' ? FEE_TOPIC_V5 : FEE_TOPIC;
  let stalled = false;
  // Cache block timestamps within this call to avoid redundant getBlock() calls
  const blockTsCache = new Map();
  async function getBlockTimestamp(blockNumber) {
    if (blockTsCache.has(blockNumber)) return blockTsCache.get(blockNumber);
    try {
      const blk = await rot.provider.getBlock(blockNumber);
      const ts = blk?.timestamp ?? null;
      blockTsCache.set(blockNumber, ts);
      return ts;
    } catch { return null; }
  }

  for (let from = fromBlock; from <= toBlock; from += chunkSize) {
    const to = Math.min(from + chunkSize - 1, toBlock);
    try {
      const logs = await rot.getLogs({
        address: hook.address,
        topics:  [feeTopic],
        fromBlock: from,
        toBlock:   to,
      }, `getLogs chunk ${from}-${to}`);

      if (logs.length > 0) {
        console.log(`  [${chainKey} ${hook.version}] chunk ${from}-${to}: ${logs.length} events`);
        for (const log of logs) {
          try {
            const receipt = await rot.provider.getTransactionReceipt(log.transactionHash);
            if (!receipt) continue;

            const { feeData, swapData } = parseReceipt(receipt, hook.address, cfg.poolManager, log);
            if (!feeData) continue;

            // Discover pool tokens if not yet known
            if (!poolExists(chainKey, feeData.poolId)) {
              // Pass the poolId + block range so the parser can read the pool's
              // Initialize event (authoritative) before falling back to guessing
              // the pair from the receipt's Transfers, which multi-hop txs poison.
              const tokens = await discoverTokens(rot.provider, receipt, hook.address, cfg.poolManager, chainKey, {
                poolId:    feeData.poolId,
                fromBlock: hook.deployBlock,
                toBlock:   log.blockNumber,
              });
              if (tokens) {
                insertPool({
                  chain:            chainKey,
                  poolId:           feeData.poolId,
                  token0_address:   tokens.token0.address,
                  token0_symbol:    tokens.token0.symbol,
                  token0_decimals:  tokens.token0.decimals,
                  token1_address:   tokens.token1.address,
                  token1_symbol:    tokens.token1.symbol,
                  token1_decimals:  tokens.token1.decimals,
                  discovered_at:    log.blockNumber,
                  hook_version:     hook.version,
                });
                console.log(`  [${chainKey} ${hook.version}] new pool: ${tokens.token0.symbol}/${tokens.token1.symbol} poolId=${feeData.poolId.slice(0, 14)}...`);
                queueMLBackfill(chainKey, cfg, feeData.poolId, tokens.initBlock ?? null, log.blockNumber);
              }
            }

            // Resolve swap direction if Swap event present
            let tokenIn = null, tokenOut = null, amountIn = null, amountOut = null, price = null;
            if (swapData) {
              const pool = require('./db.cjs').db.prepare(
                'SELECT * FROM pools WHERE chain = ? AND poolId = ?'
              ).get(chainKey, feeData.poolId);
              if (pool) {
                const token0 = { address: pool.token0_address, decimals: pool.token0_decimals };
                const token1 = { address: pool.token1_address, decimals: pool.token1_decimals };
                const dir = resolveSwapDirection(swapData, token0, token1);
                tokenIn = dir.tokenIn; tokenOut = dir.tokenOut;
                amountIn = dir.amountIn; amountOut = dir.amountOut;
                price = sqrtToPrice(swapData.sqrtPriceX96, pool.token0_decimals, pool.token1_decimals);
              }
            }

            const blockTs = await getBlockTimestamp(log.blockNumber);
            insertSwap({
              chain:          chainKey,
              txHash:         log.transactionHash,
              block:          log.blockNumber,
              timestamp:      blockTs,
              poolId:         feeData.poolId,
              fromAddress:    feeData.user,
              tokenIn,  tokenOut,
              amountIn, amountOut,
              price,
              liquidity:      swapData?.liquidity ?? null,
              tick:           swapData?.tick ?? null,
              feeApplied:     feeData.finalFee,
              baseFee:        feeData.baseFee,
              finalFee:       feeData.finalFee,
              chainFee:       swapData?.fee ?? null,
              gasLevel:       feeData.gasLevel,
              penaltyApplied: feeData.penaltyApplied ? 1 : 0,
              strategy:       feeData.strategy,
              hook_version:   hook.version,
              lpFee:          feeData.lpFee,
              hookFeePpm:     feeData.hookFeePpm,
              reversalFee:    feeData.reversalFee ?? null,
              reversalTicks:  feeData.reversalTicks ?? null,
            });

            events.push(feeData);
          } catch (e) {
            console.error(`  [${chainKey}] tx ${log.transactionHash.slice(0, 12)}... error: ${e.message}`);
          }
        }
      }
      // Save progress only on success — failed chunks will be retried next cycle
      setState(stateKey, String(to));
    } catch (e) {
      // Every RPC in the list failed this chunk (rot.getLogs already logged each
      // attempt), or the chunk blew up while being processed.
      console.error(`  [${chainKey}] chunk ${from}-${to} abandoned: ${e.message.slice(0, 120)}`);
      stalled = true;
      break; // stop loop — retry from last saved position on next cycle
    }

    await sleep(chunkDelay);
  }

  return { events, stalled };
}

// A pool only enters `pools` with its first hook swap, but its first mint always comes
// BEFORE that swap — usually in a range the ML cursor already scanned without the pool.
// Without this backfill the pool keeps zero positions forever and server.js falls back to
// virtual reserves, which over-count concentrated liquidity (real case 2026-09-27: ETH/AAVE
// `0x330747b7…` showed $22K TVL for ~$1K, mint 3,200 blocks before the first swap).
const ML_BACKFILL_FALLBACK = 50000; // blocks before the first swap when Initialize wasn't found
const mlBackfillKey = (chainKey, poolId) => `ml_backfill_${chainKey}_${poolId.toLowerCase()}`;

/**
 * Queue a one-off ModifyLiquidity scan for a newly discovered pool over [creation, ML cursor].
 * The upper bound is frozen NOW: the regular ML pass covers everything after the cursor with
 * the pool already included, so a retry later must not re-scan (and double-count) that part.
 */
function queueMLBackfill(chainKey, cfg, poolId, initBlock, swapBlock) {
  const cursor = parseInt(getState(`last_ml_block_${chainKey}`) || String(cfg.deployBlock - 1));
  const from = initBlock ?? Math.max(cfg.deployBlock, swapBlock - ML_BACKFILL_FALLBACK);
  if (from > cursor) return;
  setState(mlBackfillKey(chainKey, poolId), `${from}-${cursor}`);
  console.log(`  [${chainKey}] ML backfill queued for ${poolId.slice(0, 14)}...: blocks ${from}-${cursor}${initBlock == null ? ' (Initialize not found, approximate start)' : ''}`);
}

/**
 * Run the queued backfills. All logs of a pool are fetched first and applied in a single
 * transaction — applyLiquidityDelta SUMS, so a half-applied range would corrupt positions.
 * On RPC failure the job stays queued and is retried next cycle.
 */
async function runMLBackfills(chainKey, cfg, rot) {
  const jobs = db.prepare('SELECT key, value FROM indexer_state WHERE key LIKE ?').all(`ml_backfill_${chainKey}_%`);
  for (const { key, value } of jobs) {
    const poolId = key.slice(`ml_backfill_${chainKey}_`.length);
    const [from, to] = value.split('-').map(Number);
    const logs = [];
    try {
      for (let f = from; f <= to; f += cfg.chunkSize) {
        const t = Math.min(f + cfg.chunkSize - 1, to);
        logs.push(...await rot.getLogs({
          address: cfg.poolManager,
          topics:  [ML_TOPIC, poolId],
          fromBlock: f,
          toBlock:   t,
        }, `ML backfill ${f}-${t} pool ${poolId.slice(0, 10)}`));
        await sleep(cfg.chunkDelay);
      }
    } catch (e) {
      console.error(`  [${chainKey}] ML backfill ${poolId.slice(0, 14)}... deferred: ${e.message.slice(0, 100)}`);
      continue;
    }
    const deltas = [];
    for (const log of logs) {
      try { deltas.push(ML_IFACE.parseLog(log).args); }
      catch (e) { console.error(`  [${chainKey}] ML parse error: ${e.message.slice(0, 80)}`); }
    }
    db.transaction(() => {
      for (const a of deltas) {
        applyLiquidityDelta(chainKey, a.id.toLowerCase(), a.sender.toLowerCase(),
          a.tickLower, a.tickUpper, a.salt, a.liquidityDelta.toString());
      }
      db.prepare('DELETE FROM indexer_state WHERE key = ?').run(key);
    })();
    console.log(`  [${chainKey}] ML backfill ${poolId.slice(0, 14)}...: ${logs.length} LP events in ${from}-${to}`);
  }
}

/**
 * Fetch ModifyLiquidity logs from PoolManager for known pools.
 * Builds/updates the positions table so server.js can compute accurate TVL.
 */
async function fetchMLEvents(chainKey, cfg, rot, fromBlock, toBlock) {
  await runMLBackfills(chainKey, cfg, rot);

  const poolIds = db.prepare('SELECT poolId FROM pools WHERE chain = ?').all(chainKey).map(r => r.poolId);
  if (!poolIds.length) {
    setState(`last_ml_block_${chainKey}`, String(toBlock));
    return;
  }

  const { chunkSize, chunkDelay } = cfg;

  for (let from = fromBlock; from <= toBlock; from += chunkSize) {
    const to = Math.min(from + chunkSize - 1, toBlock);
    try {
      let totalLogs = 0;
      for (const poolId of poolIds) {
        const logs = await rot.getLogs({
          address: cfg.poolManager,
          topics:  [ML_TOPIC, poolId],   // exact match per pool — more reliable than OR array
          fromBlock: from,
          toBlock:   to,
        }, `ML ${from}-${to} pool ${poolId.slice(0, 10)}`);
        for (const log of logs) {
          try {
            const { args } = ML_IFACE.parseLog(log);
            applyLiquidityDelta(
              chainKey,
              args.id.toLowerCase(),
              args.sender.toLowerCase(),
              args.tickLower,
              args.tickUpper,
              args.salt,
              args.liquidityDelta.toString(),
            );
          } catch (e) {
            console.error(`  [${chainKey}] ML parse error: ${e.message.slice(0, 80)}`);
          }
        }
        totalLogs += logs.length;
      }

      if (totalLogs) console.log(`  [${chainKey}] ML ${from}-${to}: ${totalLogs} LP events`);
      setState(`last_ml_block_${chainKey}`, String(to));
    } catch (e) {
      // Every RPC failed this chunk — rot.getLogs already logged each attempt.
      console.error(`  [${chainKey}] ML chunk ${from}-${to} abandoned: ${e.message.slice(0, 100)}`);
      break; // stop loop — retry from last saved position on next cycle
    }

    await sleep(chunkDelay);
  }
}

// ─── v5 pool state ──────────────────────────────────────────────────────────
// The v5 hook (and its delegatecalled libraries, whose events carry the hook's address) emits
// everything needed to describe a pool without reading storage: when it was created, who its
// operator is, when the anti-sniper launch fee ends, its base fee and any scheduled change, and
// emergency mode. Scanning these also lists a new pool BEFORE its first swap.
const V5_META_IFACE = new ethers.utils.Interface([
  'event PoolDynamicConfigInitialized(bytes32 indexed poolId)',
  'event OperatorSet(bytes32 indexed poolId, address operator)',
  'event OperatorTransferStarted(bytes32 indexed poolId, address from, address to)',
  'event LaunchStarted(bytes32 indexed poolId, uint256 endsAt)',
  'event BaseFeeScheduled(bytes32 indexed poolId, uint24 fee, uint256 effectiveAt, bool byAdmin)',
  'event BaseFeeSet(bytes32 indexed poolId, uint24 fee)',
  'event BaseFeeCancelled(bytes32 indexed poolId)',
  'event EmergencyModeActivated(bytes32 indexed poolId)',
  'event EmergencyModeDeactivated(bytes32 indexed poolId)',
]);
// DefaultBaseFeeSet has no poolId: it changes the base fee of every pool without its own.
const V5_DEFAULT_FEE_IFACE = new ethers.utils.Interface(['event DefaultBaseFeeSet(uint24 fee)']);
const V5_DEFAULT_FEE_TOPIC = V5_DEFAULT_FEE_IFACE.getEventTopic('DefaultBaseFeeSet');
const V5_META_TOPICS = [...Object.values(V5_META_IFACE.events).map(e => V5_META_IFACE.getEventTopic(e)), V5_DEFAULT_FEE_TOPIC];

async function fetchV5MetaEvents(chainKey, cfg, hook, rot, fromBlock, toBlock) {
  const stateKey = `last_meta_block_${chainKey}_v5`;
  const blockTs = new Map();
  const tsOf = async (bn) => {
    if (!blockTs.has(bn)) blockTs.set(bn, (await rot.provider.getBlock(bn).catch(() => null))?.timestamp ?? null);
    return blockTs.get(bn);
  };
  for (let from = fromBlock; from <= toBlock; from += cfg.chunkSize) {
    const to = Math.min(from + cfg.chunkSize - 1, toBlock);
    try {
      const logs = await rot.getLogs({ address: hook.address, topics: [V5_META_TOPICS], fromBlock: from, toBlock: to },
                                     `v5 meta ${from}-${to}`);
      logs.sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
      for (const log of logs) {
        if (log.topics[0] === V5_DEFAULT_FEE_TOPIC) {
          setState(`v5_default_base_fee_${chainKey}`, String(V5_DEFAULT_FEE_IFACE.parseLog(log).args.fee));
          continue;
        }
        let ev;
        try { ev = V5_META_IFACE.parseLog(log); } catch { continue; }
        const poolId = ev.args.poolId.toLowerCase();
        switch (ev.name) {
          case 'PoolDynamicConfigInitialized': {
            upsertPoolMeta(chainKey, poolId, { created_block: log.blockNumber, created_ts: await tsOf(log.blockNumber) });
            if (!poolExists(chainKey, poolId)) {
              const tokens = await discoverTokensFromInitialize(rot.provider, {
                poolId, poolManager: cfg.poolManager, chainKey, fromBlock: log.blockNumber, toBlock: log.blockNumber,
              });
              if (tokens) {
                insertPool({
                  chain: chainKey, poolId,
                  token0_address: tokens.token0.address, token0_symbol: tokens.token0.symbol, token0_decimals: tokens.token0.decimals,
                  token1_address: tokens.token1.address, token1_symbol: tokens.token1.symbol, token1_decimals: tokens.token1.decimals,
                  discovered_at: log.blockNumber, hook_version: 'v5',
                });
                console.log(`  [${chainKey} v5] new pool (no swaps yet): ${tokens.token0.symbol}/${tokens.token1.symbol} poolId=${poolId.slice(0, 14)}...`);
                queueMLBackfill(chainKey, cfg, poolId, log.blockNumber, log.blockNumber);
              }
            }
            break;
          }
          case 'OperatorSet':
            upsertPoolMeta(chainKey, poolId, { operator: ev.args.operator.toLowerCase(), pending_operator: null }); break;
          case 'OperatorTransferStarted':
            upsertPoolMeta(chainKey, poolId, { pending_operator: ev.args.to.toLowerCase() }); break;
          case 'LaunchStarted':
            upsertPoolMeta(chainKey, poolId, { launch_ends_at: Number(ev.args.endsAt) }); break;
          case 'BaseFeeScheduled':
            upsertPoolMeta(chainKey, poolId, { pending_base_fee: ev.args.fee, pending_effective: Number(ev.args.effectiveAt),
                                               pending_by_admin: ev.args.byAdmin ? 1 : 0 }); break;
          case 'BaseFeeSet':
            upsertPoolMeta(chainKey, poolId, { base_fee: ev.args.fee, pending_base_fee: null, pending_effective: null, pending_by_admin: null }); break;
          case 'BaseFeeCancelled':
            upsertPoolMeta(chainKey, poolId, { pending_base_fee: null, pending_effective: null, pending_by_admin: null }); break;
          case 'EmergencyModeActivated':
            upsertPoolMeta(chainKey, poolId, { emergency: 1 }); break;
          case 'EmergencyModeDeactivated':
            upsertPoolMeta(chainKey, poolId, { emergency: 0 }); break;
        }
      }
      setState(stateKey, String(to));
    } catch (e) {
      console.error(`  [${chainKey} v5] meta chunk ${from}-${to} abandoned: ${e.message.slice(0, 120)}`);
      return;
    }
    await sleep(cfg.chunkDelay);
  }
}

/**
 * Main polling loop for one chain. Runs forever.
 * On each cycle, resolves a working RPC — falls back through the list automatically.
 */
async function runChain(chainKey) {
  const cfg = CHAINS[chainKey];
  console.log(`[${chainKey}] Starting — hooks ${cfg.hooks.map(h => `${h.version} ${h.address}`).join(', ')}`);

  while (true) {
    try {
      // Resolve a working provider each cycle — handles RPC outages transparently
      const conn = await getWorkingProvider(chainKey);
      if (!conn) {
        await sleep(POLL_INTERVAL_MS);
        continue;
      }
      const { provider, rpcUrl } = conn;
      // Start on the RPC that answered, but let a failed chunk fall through to
      // the rest of the list instead of killing the whole cycle.
      const rot = createRpcRotator(chainKey, rpcUrl);

      const currentBlock = await provider.getBlockNumber();

      // v5 pool state first, so a pool created before its first swap is already listed.
      for (const hook of cfg.hooks.filter(h => h.version === 'v5')) {
        const metaFrom = parseInt(getState(`last_meta_block_${chainKey}_v5`) || String(hook.deployBlock - 1)) + 1;
        if (metaFrom <= currentBlock) await fetchV5MetaEvents(chainKey, cfg, hook, rot, metaFrom, currentBlock);
      }

      // One FeeCalculated scan per hook (v4.3 and v5), each with its own progress key.
      for (const hook of cfg.hooks) {
        const stateKey = hook.stateKey;
        const lastBlock = parseInt(getState(stateKey) || String(hook.deployBlock - 1));
        const fromBlock = lastBlock + 1;
        if (fromBlock > currentBlock) continue;

        const tag = `${chainKey} ${hook.version}`;
        const isBackfill = (currentBlock - fromBlock) > cfg.chunkSize;
        if (isBackfill) {
          console.log(`[${tag}] BACKFILL: ${fromBlock.toLocaleString()} → ${currentBlock.toLocaleString()} (${(currentBlock - fromBlock).toLocaleString()} blocks) via ${rpcUrl}`);
        } else {
          console.log(`[${tag}] Scanning ${fromBlock.toLocaleString()} → ${currentBlock.toLocaleString()} via ${rpcUrl}`);
        }

        const { events, stalled } = await fetchFeeEvents(chainKey, cfg, hook, rot, fromBlock, currentBlock);

        // Never report a range as covered when it was not: a stalled scan stops at
        // the last saved block, so announcing "complete — 0 events" here is how a
        // total RPC failure used to pass for an idle chain.
        const reached = parseInt(getState(stateKey) || String(fromBlock - 1));
        if (stalled) {
          console.error(`[${tag}] STALLED at block ${reached.toLocaleString()} of ${currentBlock.toLocaleString()} — ${(currentBlock - reached).toLocaleString()} blocks still pending, ${events.length} events this cycle`);
        } else if (isBackfill) {
          console.log(`[${tag}] Backfill complete up to block ${currentBlock.toLocaleString()} — ${events.length} events`);
        } else if (events.length === 0) {
          console.log(`[${tag}] No events in range.`);
        }
      }

      // Scan ModifyLiquidity events for accurate TVL (separate progress tracker, all pools)
      const mlLastBlock = parseInt(getState(`last_ml_block_${chainKey}`) || String(cfg.deployBlock - 1));
      const mlFromBlock  = mlLastBlock + 1;
      if (mlFromBlock <= currentBlock) {
        await fetchMLEvents(chainKey, cfg, rot, mlFromBlock, currentBlock);
      }

    } catch (e) {
      console.error(`[${chainKey}] Poll error: ${e.message}`);
    }

    await sleep(POLL_INTERVAL_MS);
  }
}

/**
 * One-time backfill: update timestamp for all existing rows that have NULL.
 * Groups by (chain, blockNumber) so each unique block is fetched only once.
 */
async function backfillTimestamps() {
  const { db } = require('./db.cjs');
  const nullRows = db.prepare('SELECT id, chain, block FROM swaps WHERE timestamp IS NULL').all();
  if (!nullRows.length) { console.log('[backfill] All timestamps already set.'); return; }
  console.log(`[backfill] Updating timestamps for ${nullRows.length} swaps…`);

  // Group by chain → Set of block numbers
  const byChain = {};
  for (const r of nullRows) {
    if (!byChain[r.chain]) byChain[r.chain] = new Set();
    byChain[r.chain].add(r.block);
  }

  const updateStmt = db.prepare('UPDATE swaps SET timestamp = ? WHERE id = ?');

  for (const [chainKey, blocks] of Object.entries(byChain)) {
    const cfg = CHAINS[chainKey];
    if (!cfg) continue;
    const conn = await getWorkingProvider(chainKey);
    if (!conn) { console.warn(`[backfill] No RPC for ${chainKey}, skipping`); continue; }
    const { provider } = conn;

    const blockTs = new Map();
    const blockArr = [...blocks];
    console.log(`[backfill] ${chainKey}: fetching ${blockArr.length} block timestamps…`);
    // Fetch in small parallel batches to avoid RPC overload
    const BATCH = 10;
    for (let i = 0; i < blockArr.length; i += BATCH) {
      const batch = blockArr.slice(i, i + BATCH);
      const results = await Promise.all(batch.map(async bn => {
        try { const b = await provider.getBlock(bn); return [bn, b?.timestamp ?? null]; }
        catch { return [bn, null]; }
      }));
      for (const [bn, ts] of results) blockTs.set(bn, ts);
      await sleep(100);
    }

    // Apply updates in a transaction
    const rows = nullRows.filter(r => r.chain === chainKey);
    db.transaction(() => {
      for (const r of rows) {
        const ts = blockTs.get(r.block);
        if (ts != null) updateStmt.run(ts, r.id);
      }
    })();
    console.log(`[backfill] ${chainKey}: done (${rows.length} rows updated)`);
  }
  console.log('[backfill] Complete.');
}

// ─── Main ────────────────────────────────────────────────────────────────────
console.log('╔══════════════════════════════════════════════════════╗');
console.log('║   BVCC Hook Indexer — 4 Chains                      ║');
console.log('║   ARB · BSC · BASE · ETH                            ║');
console.log('╚══════════════════════════════════════════════════════╝');

const chainKeys = Object.keys(CHAINS);

// Run timestamp backfill first, then start chain loops
backfillTimestamps()
  .catch(e => console.error('[backfill] Error:', e.message))
  .finally(() => {
    // Stagger startup by 3s per chain to avoid burst RPC load
    Promise.all(
      chainKeys.map((key, i) =>
        sleep(i * 3000).then(() => runChain(key))
      )
    ).catch(console.error);
  });
