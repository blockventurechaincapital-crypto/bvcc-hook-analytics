// parser.cjs — Receipt parsing: token discovery, swap direction, price calculation
'use strict';

const { ethers } = require('ethers');

// Minimal ERC20 ABI
const ERC20_ABI = [
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)'
];

// Transfer topic (ERC20 standard)
const TRANSFER_TOPIC = ethers.utils.id('Transfer(address,address,uint256)');
// WBNB/WETH Withdrawal topic
const WITHDRAWAL_TOPIC = ethers.utils.id('Withdrawal(address,uint256)');
// WBNB/WETH Deposit topic
const DEPOSIT_TOPIC = ethers.utils.id('Deposit(address,uint256)');

const FEE_CALCULATED_ABI = [
  'event FeeCalculated(bytes32 indexed poolId, address indexed user, uint24 baseFee, uint24 finalFee, uint256 gasPrice, string gasLevel, bool penaltyApplied, string strategy)'
];

// v5 adds lpFee (what the LPs keep, = the fee the PoolManager charges) and hookFeePpm.
const FEE_CALCULATED_V5_ABI = [
  'event FeeCalculated(bytes32 indexed poolId, address indexed user, uint24 baseFee, uint24 finalFee, uint24 lpFee, uint256 hookFeePpm, uint256 gasPrice, string gasLevel, bool penaltyApplied, string strategy)'
];

// v5: emitted in beforeSwap, just before FeeCalculated, when the swap undoes a recent move.
const REVERSAL_ABI = [
  'event ReversalPenaltyApplied(bytes32 indexed poolId, address indexed user, uint256 displacementTicks, uint24 penaltyFee)'
];

const SWAP_ABI = [
  'event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)'
];

// PoolManager.Initialize — the pool's currencies straight from the chain, in their
// real currency0/currency1 order. id/currency0/currency1 are indexed (topics 1-3).
const INITIALIZE_ABI = [
  'event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)'
];

const FEE_IFACE = new ethers.utils.Interface(FEE_CALCULATED_ABI);
const FEE_V5_IFACE = new ethers.utils.Interface(FEE_CALCULATED_V5_ABI);
const REVERSAL_IFACE = new ethers.utils.Interface(REVERSAL_ABI);
const REVERSAL_TOPIC = REVERSAL_IFACE.getEventTopic('ReversalPenaltyApplied');
const SWAP_IFACE = new ethers.utils.Interface(SWAP_ABI);
const INIT_IFACE = new ethers.utils.Interface(INITIALIZE_ABI);

const FEE_TOPIC = FEE_IFACE.getEventTopic('FeeCalculated');
const FEE_TOPIC_V5 = FEE_V5_IFACE.getEventTopic('FeeCalculated');
const SWAP_TOPIC = SWAP_IFACE.getEventTopic('Swap');
const INITIALIZE_TOPIC = INIT_IFACE.getEventTopic('Initialize');

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

// Native currency per chain (address is the wrapped token's, used for display/logo
// purposes only — the pool's real currency0 is the zero address). Same addresses as
// NATIVE_WRAPPERS in the frontend and NATIVE_SYMS in reindex-pool-tokens.cjs.
const NATIVE_TOKENS = {
  ethereum: { address: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', symbol: 'ETH', decimals: 18 },
  arbitrum: { address: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', symbol: 'ETH', decimals: 18 },
  base:     { address: '0x4200000000000000000000000000000000000006', symbol: 'ETH', decimals: 18 },
  bsc:      { address: '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c', symbol: 'BNB', decimals: 18 },
};

/**
 * Try to call symbol() and decimals() on an address.
 * Returns null if the contract doesn't respond (not ERC20).
 */
async function tryGetTokenInfo(provider, address) {
  const contract = new ethers.Contract(address, ERC20_ABI, provider);
  try {
    const [symbol, decimals] = await Promise.all([
      contract.symbol(),
      contract.decimals()
    ]);
    return { address: address.toLowerCase(), symbol, decimals: Number(decimals) };
  } catch {
    return null;
  }
}

// Pools whose Initialize log was searched for in full and genuinely isn't there.
// Only populated on a clean "not found" (never on an RPC error), so a flaky endpoint
// doesn't permanently downgrade a pool to the heuristic. Process-lifetime only.
const initLookupMissed = new Set();

// How far back to walk in chunks when the RPC refuses a wide getLogs range. Covers
// ~1M blocks behind the swap, which is where a recently-created pool's Initialize
// lives; beyond that we give up and let the heuristic try.
const INIT_CHUNK = 50000;
const INIT_MAX_CHUNKS = 20;

/**
 * Resolve one on-chain currency into a token record. The zero address is the chain's
 * NATIVE currency (ETH/BNB) — we store the WRAPPED token's address for it so the
 * frontend's logos and swap/add-liq links work, exactly as reindex-pool-tokens.cjs does.
 */
async function currencyToToken(provider, currency, chainKey) {
  if (currency.toLowerCase() === ZERO_ADDRESS) {
    return NATIVE_TOKENS[chainKey] || null;
  }
  return tryGetTokenInfo(provider, currency);
}

/**
 * Read the pool's currencies from its PoolManager `Initialize` event — the only source
 * that cannot be fooled by a multi-hop tx, and the only one that settles the
 * native-vs-wrapped currency0/currency1 ORDER without guessing.
 *
 * Returns { token0, token1, initBlock } in on-chain order, or null if the log can't be
 * found (caller falls back to the Transfer heuristic). `initBlock` is where the pool was
 * created — the indexer backfills its ModifyLiquidity from there.
 */
async function discoverTokensFromInitialize(provider, { poolId, poolManager, chainKey, fromBlock, toBlock }) {
  if (!poolId || fromBlock == null || toBlock == null) return null;
  if (initLookupMissed.has(poolId.toLowerCase())) return null;

  const query = (from, to) => provider.getLogs({
    address: poolManager,
    topics: [INITIALIZE_TOPIC, poolId],
    fromBlock: from,
    toBlock: to,
  });

  let logs = null;
  try {
    logs = await query(fromBlock, toBlock);
    if (logs.length === 0) {
      // The whole range answered cleanly and the pool isn't in it — don't ask again.
      initLookupMissed.add(poolId.toLowerCase());
      return null;
    }
  } catch {
    // Range too wide for this RPC. Walk backwards from the swap in chunks, since a pool
    // is always initialized before (usually shortly before) the swap we're indexing.
    for (let i = 0; i < INIT_MAX_CHUNKS; i++) {
      const to = toBlock - i * INIT_CHUNK;
      const from = Math.max(fromBlock, to - INIT_CHUNK + 1);
      if (to < fromBlock) break;
      try {
        const chunk = await query(from, to);
        if (chunk.length > 0) { logs = chunk; break; }
      } catch { /* try the next chunk */ }
      if (from === fromBlock) break;
    }
    if (!logs || logs.length === 0) return null;
  }

  try {
    const parsed = INIT_IFACE.parseLog(logs[0]);
    const [token0, token1] = await Promise.all([
      currencyToToken(provider, parsed.args.currency0, chainKey),
      currencyToToken(provider, parsed.args.currency1, chainKey),
    ]);
    if (!token0 || !token1) return null;
    return { token0, token1, initBlock: logs[0].blockNumber };
  } catch (e) {
    console.error('[parser] Failed to parse Initialize:', e.message);
    return null;
  }
}

/**
 * From a transaction receipt, discover the two pool tokens.
 * poolManager: chain-specific PoolManager address.
 *
 * opts: { poolId, fromBlock, toBlock } — when given, the pool's `Initialize` event is
 * read first. That is authoritative; everything below it is guesswork that a multi-hop
 * tx can defeat (real case: an ETH/USDC pool stored as USDC/ATH, 2026-08-23).
 */
async function discoverTokens(provider, receipt, hookAddress, poolManager, chainKey, opts = null) {
  if (opts) {
    const fromInit = await discoverTokensFromInitialize(provider, {
      poolId: opts.poolId,
      poolManager,
      chainKey,
      fromBlock: opts.fromBlock,
      toBlock: opts.toBlock ?? receipt.blockNumber,
    });
    if (fromInit) return fromInit;
  }

  const hookLower = hookAddress.toLowerCase();
  const pmLower = poolManager.toLowerCase();

  // Step 1: unique contract addresses (excluding PM and hook itself)
  const addresses = new Set();
  for (const log of receipt.logs) {
    const addr = log.address.toLowerCase();
    if (addr !== pmLower && addr !== hookLower) {
      addresses.add(addr);
    }
  }

  if (addresses.size === 0) return null;

  // Step 2: parallel ERC20 probe
  const results = await Promise.all(
    [...addresses].map(addr => tryGetTokenInfo(provider, addr))
  );
  const erc20s = results.filter(Boolean);

  if (erc20s.length === 0) return null;

  // Step 3: find tokens with Transfer/Withdrawal involving PoolManager
  const pmPaddedLower = '0x' + pmLower.replace('0x', '').padStart(64, '0');
  const pmRelated = new Set();

  for (const log of receipt.logs) {
    const topic0 = log.topics[0];
    if (!topic0) continue;

    if (topic0 === TRANSFER_TOPIC && log.topics.length >= 3) {
      const from = log.topics[1].toLowerCase();
      const to = log.topics[2].toLowerCase();
      if (from === pmPaddedLower || to === pmPaddedLower) {
        pmRelated.add(log.address.toLowerCase());
      }
    } else if (topic0 === WITHDRAWAL_TOPIC || topic0 === DEPOSIT_TOPIC) {
      const addr = log.address.toLowerCase();
      if (erc20s.some(t => t.address === addr)) {
        pmRelated.add(addr);
      }
    }
  }

  let candidates = erc20s.filter(t => pmRelated.has(t.address));

  // Native currency (ETH/BNB) never emits a Transfer log — it moves via msg.value,
  // not an ERC20 event — so a clean single-hop swap on a native-currency pool can only
  // ever surface ONE PM-related ERC20 here, never two. Without this, discoverTokens()
  // returns null forever for every native pool (confirmed on two real ETH/USDC pools,
  // 2026-07-19), even though the single candidate found is a confident match: it's the
  // one ERC20 that moved to/from the PoolManager in the exact tx that emitted this
  // pool's FeeCalculated event. Native always sorts as currency0 on-chain (0x0 is the
  // lowest possible address), matching the "native forced first" convention already
  // used in reindex-pool-tokens.cjs.
  if (candidates.length === 1) {
    const native = NATIVE_TOKENS[chainKey];
    if (native && candidates[0].address !== native.address) {
      return { token0: native, token1: candidates[0] };
    }
  }

  // If fewer than 2 PM-related tokens found (and no native-currency match above),
  // do not guess — return null. The pool will remain undiscovered until a cleaner tx
  // comes along. Using a broad fallback risks picking up unrelated ERC20s from complex
  // txs (e.g. routers).
  if (candidates.length < 2) return null;

  candidates.sort((a, b) => a.address.localeCompare(b.address));
  return { token0: candidates[0], token1: candidates[1] };
}

/**
 * Compute price from sqrtPriceX96.
 */
function sqrtToPrice(sqrtPriceX96, decimals0, decimals1) {
  try {
    const Q96 = 2n ** 96n;
    const sq = BigInt(sqrtPriceX96.toString());
    const d0 = BigInt(10 ** decimals0);
    const d1 = BigInt(10 ** decimals1);
    const numerator = sq * sq * d0;
    const denominator = Q96 * Q96 * d1;
    if (denominator === 0n) return null;
    return Number(numerator * 1000000n / denominator) / 1000000;
  } catch {
    return null;
  }
}

/**
 * Parse a receipt that contains a FeeCalculated event.
 * feeLog: the specific FeeCalculated log that triggered this call (from getLogs).
 *         Passing it avoids the bug where multiple FeeCalculated events in the same
 *         tx cause the parser to use the wrong one (last-wins overwrite).
 */
function parseReceipt(receipt, hookAddress, poolManager, feeLog = null) {
  const hookLower = hookAddress.toLowerCase();
  const pmLower = poolManager.toLowerCase();
  let feeData = null;
  const swapCandidates = [];
  const reversals = [];      // v5 ReversalPenaltyApplied logs of this hook
  const feeLogIdx = [];      // logIndex of every FeeCalculated of this hook (both versions)

  // Parse the specific FeeCalculated event we were called for.
  // Matching by logIndex is reliable — each log in a receipt has a unique index.
  const targetLogIndex = feeLog?.logIndex ?? null;

  for (const log of receipt.logs) {
    const isV5 = log.topics[0] === FEE_TOPIC_V5;
    if (log.address.toLowerCase() === hookLower && log.topics[0] === REVERSAL_TOPIC) {
      try {
        const r = REVERSAL_IFACE.parseLog(log);
        reversals.push({ logIndex: log.logIndex, poolId: r.args.poolId.toLowerCase(),
          ticks: Number(r.args.displacementTicks), fee: Number(r.args.penaltyFee) });
      } catch (e) { console.error('[parser] Failed to parse ReversalPenaltyApplied:', e.message); }
    }
    if (log.address.toLowerCase() === hookLower && (log.topics[0] === FEE_TOPIC || isV5)) {
      feeLogIdx.push(log.logIndex);
      // If we have a specific log, only parse that one; skip all others.
      if (targetLogIndex !== null && log.logIndex !== targetLogIndex) continue;
      try {
        const parsed = (isV5 ? FEE_V5_IFACE : FEE_IFACE).parseLog(log);
        feeData = {
          poolId: parsed.args.poolId,
          user: parsed.args.user,
          baseFee: parsed.args.baseFee,
          finalFee: parsed.args.finalFee,
          // v5 only: the LP fee actually charged and the hook fee on top (ppm). null on v4.3.
          lpFee: isV5 ? parsed.args.lpFee : null,
          hookFeePpm: isV5 ? Number(parsed.args.hookFeePpm) : null,
          gasPrice: parsed.args.gasPrice.toString(),
          gasLevel: parsed.args.gasLevel,
          penaltyApplied: parsed.args.penaltyApplied,
          strategy: parsed.args.strategy
        };
      } catch (e) {
        console.error('[parser] Failed to parse FeeCalculated:', e.message);
      }
    }

    if (log.address.toLowerCase() === pmLower && log.topics[0] === SWAP_TOPIC) {
      try {
        const parsed = SWAP_IFACE.parseLog(log);
        swapCandidates.push({
          logIndex: log.logIndex,
          poolId: parsed.args.id,
          sender: parsed.args.sender,
          amount0: parsed.args.amount0.toString(),
          amount1: parsed.args.amount1.toString(),
          sqrtPriceX96: parsed.args.sqrtPriceX96,
          liquidity: parsed.args.liquidity.toString(),
          tick: parsed.args.tick,
          fee: parsed.args.fee
        });
      } catch (e) {
        console.error('[parser] Failed to parse Swap:', e.message);
      }
    }
  }

  // Match the Swap event whose poolId == feeData.poolId — prevents multi-hop tx
  // contamination where another pool's Swap event is picked up.
  //
  // When the SAME pool is touched twice in one transaction (sandwich / JIT bots do this),
  // poolId alone is ambiguous, so pair by log position: the hook emits FeeCalculated from
  // beforeSwap, so the Swap we want is the FIRST one after it. Falling back to the nearest
  // one before covers a hook that were to emit from afterSwap instead.
  let swapData = null;
  if (feeData && swapCandidates.length > 0) {
    const samePool = swapCandidates.filter(
      s => s.poolId.toLowerCase() === feeData.poolId.toLowerCase()
    );
    if (samePool.length === 1 || targetLogIndex === null) {
      swapData = samePool[0] || null;
    } else if (samePool.length > 1) {
      const after = samePool
        .filter(s => s.logIndex != null && s.logIndex > targetLogIndex)
        .sort((a, b) => a.logIndex - b.logIndex)[0];
      const before = samePool
        .filter(s => s.logIndex != null && s.logIndex < targetLogIndex)
        .sort((a, b) => b.logIndex - a.logIndex)[0];
      swapData = after || before || samePool[0];
    }
  }

  // v5: the reversal penalty of THIS swap is the ReversalPenaltyApplied of the same pool
  // emitted after the previous FeeCalculated and before this one (both come from beforeSwap).
  if (feeData && feeData.lpFee != null) {
    feeData.reversalFee = 0;
    feeData.reversalTicks = null;
    const target = targetLogIndex ?? Math.max(...feeLogIdx);
    const prev = Math.max(-1, ...feeLogIdx.filter(i => i < target));
    const rev = reversals
      .filter(r => r.poolId === feeData.poolId.toLowerCase() && r.logIndex < target && r.logIndex > prev)
      .sort((a, b) => b.logIndex - a.logIndex)[0];
    if (rev) { feeData.reversalFee = rev.fee; feeData.reversalTicks = rev.ticks; }
  }

  return { feeData, swapData };
}

/**
 * Determine swap direction and amounts.
 *
 * CRITICAL — sign convention. Uniswap v4 emits the SWAPPER's BalanceDelta:
 *   negative = the swapper paid it in    → that side is the INPUT
 *   positive = the swapper received it   → that side is the OUTPUT
 * This is the OPPOSITE of v3, whose Swap event was signed from the pool's perspective.
 * Reading it the v3 way swaps tokenIn/tokenOut on every single row. It goes unnoticed on
 * fairly-priced swaps (both sides are worth about the same) and explodes on a manipulated
 * pool: a real case valued a swap's LP fee at $4,208 instead of $17.
 * Verified on ethereum tx logs 108-114 / 162-189, block 25802023.
 */
function resolveSwapDirection(swapData, token0, token1) {
  const amount0 = BigInt(swapData.amount0);
  const amount1 = BigInt(swapData.amount1);

  const abs = v => (v < 0n ? -v : v);
  let tokenIn, tokenOut, amountIn, amountOut;

  if (amount0 < 0n) {
    // token0 went from the swapper into the pool
    tokenIn = token0.address;
    tokenOut = token1.address;
    amountIn = ethers.utils.formatUnits(abs(amount0).toString(), token0.decimals);
    amountOut = ethers.utils.formatUnits(abs(amount1).toString(), token1.decimals);
  } else {
    tokenIn = token1.address;
    tokenOut = token0.address;
    amountIn = ethers.utils.formatUnits(abs(amount1).toString(), token1.decimals);
    amountOut = ethers.utils.formatUnits(abs(amount0).toString(), token0.decimals);
  }

  return { tokenIn, tokenOut, amountIn, amountOut };
}

module.exports = {
  FEE_TOPIC,
  FEE_TOPIC_V5,
  SWAP_TOPIC,
  INITIALIZE_TOPIC,
  parseReceipt,
  discoverTokens,
  discoverTokensFromInitialize,
  sqrtToPrice,
  resolveSwapDirection
};
