// reindex-pool-tokens.cjs — Fix a pool whose tokens were mis-detected (multi-hop
// contamination) and re-index its swaps with the correct decimals.
//
// Use when discoverTokens() stored the wrong token0/token1 for a pool (e.g. the
// first swap was a multi-hop tx and the PM-related Transfers belonged to OTHER
// pools). Corrects the pools row, deletes the bad swaps, then re-scans
// FeeCalculated for this poolId from <fromBlock> and re-inserts them correctly.
//
// Usage:
//   node reindex-pool-tokens.cjs <chain> <poolId> \
//        <t0addr> <t0sym> <t0dec> <t1addr> <t1sym> <t1dec> [fromBlock] [toBlock]
//
// [toBlock] caps the re-scan instead of running to the chain tip. Use it when you already
// know which block the swap is in — a flaky RPC only has to survive a few getLogs calls
// instead of tens of thousands of blocks. Any swap of this pool AFTER toBlock stays deleted,
// so only cap it when you know there are none.
//
// Example (ETH/SPCXx on Ethereum):
//   node reindex-pool-tokens.cjs ethereum \
//     0xc3998c0ad946931e271a6a0489eddb560cd4a76b5990c430677b508e83f01f45 \
//     0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2 ETH 18 \
//     0x68fa48b1c2fe52b3d776e1953e0e782b5044ce28 SPCXx 18 \
//     25304538
'use strict';

require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const { ethers } = require('ethers');
const { db, insertSwap } = require('./db.cjs');
const { FEE_TOPIC, parseReceipt, resolveSwapDirection, sqrtToPrice } = require('./parser.cjs');

// Merge .env RPCs with the built-in fallbacks (env first) and de-dupe, so a single
// rate-limited endpoint in .env doesn't strand the re-scan — we can rotate to others.
const splitRpcs = (env, defaults) => {
  const e = env ? env.split(',').map(s => s.trim()).filter(Boolean) : [];
  return [...new Set([...e, ...defaults])];
};

const CHAINS = {
  arbitrum: {
    rpcs: splitRpcs(process.env.ARB_RPCS, ['https://arb-one.api.pocket.network', 'https://arbitrum.meowrpc.com']),
    hook: '0x2097d7329389264a1542Ad50802bB0DE84a650c4',
    poolManager: '0x360e68faccca8ca495c1b759fd9eee466db9fb32',
    deployBlock: 414666196, chunkSize: 2000, chunkDelay: 200,
  },
  bsc: {
    rpcs: splitRpcs(process.env.BSC_RPCS, ['https://bsc.publicnode.com', 'https://bsc.meowrpc.com']),
    hook: '0x8a36d8408F5285c3F81509947bc187b3c0eFD0C4',
    poolManager: '0x28e2ea090877bf75740558f6bfb36a5ffee9e9df',
    deployBlock: 72781693, chunkSize: 2000, chunkDelay: 200,
  },
  base: {
    rpcs: splitRpcs(process.env.BASE_RPCS, ['https://rpc.ankr.com/base', 'https://mainnet.base.org']),
    hook: '0x2c56c1302B6224B2bB1906c46F554622e12F10C4',
    poolManager: '0x498581ff718922c3f8e6a244956af099b2652b2b',
    deployBlock: 39977919, chunkSize: 2000, chunkDelay: 200,
  },
  ethereum: {
    rpcs: splitRpcs(process.env.ETH_RPCS, [
      'https://eth.llamarpc.com',
      'https://ethereum-public.nodies.app',
      'https://eth-mainnet.public.blastapi.io',
      'https://ethereum-rpc.publicnode.com', // last: blocks getLogs ranges under load (403)
    ]),
    hook: '0xF9CED7D0F5292aF02385410Eda5B7570b10b50c4',
    poolManager: '0x000000000004444c5dc75cb358380d2e3de08a90',
    deployBlock: 24096297, chunkSize: 500, chunkDelay: 300,
  },
};

const [,, chainKey, poolIdArg, t0addr, t0sym, t0decArg, t1addr, t1sym, t1decArg, fromBlockArg, toBlockArg] = process.argv;

if (!chainKey || !poolIdArg || !t0addr || !t0sym || !t0decArg || !t1addr || !t1sym || !t1decArg) {
  console.error('Usage: node reindex-pool-tokens.cjs <chain> <poolId> <t0addr> <t0sym> <t0dec> <t1addr> <t1sym> <t1dec> [fromBlock] [toBlock]');
  process.exit(1);
}
const cfg = CHAINS[chainKey];
if (!cfg) { console.error(`Unknown chain: ${chainKey}. Valid: ${Object.keys(CHAINS).join(', ')}`); process.exit(1); }

const poolId = poolIdArg.toLowerCase();
let token0 = { address: t0addr.toLowerCase(), symbol: t0sym, decimals: Number(t0decArg) };
let token1 = { address: t1addr.toLowerCase(), symbol: t1sym, decimals: Number(t1decArg) };

// Uniswap v4 stores the pool with currency0 < currency1 by address — and NATIVE
// ETH/BNB is the ZERO address (0x0), so the native side is ALWAYS currency0 even
// though we store its WRAPPED address (WETH/WBNB) for the frontend. Sort with the
// native side forced first; otherwise swap direction, price and TVL come out
// inverted. Real case: native-ETH/SPCXx pool — WETH addr 0xc02a... > SPCXx
// 0x68fa..., but on-chain currency0 is native ETH (0x0), so ETH must be token0.
const NATIVE_SYMS = new Set(['ETH', 'WETH', 'BNB', 'WBNB', 'MATIC', 'WMATIC']);
const sortKey = (t) => NATIVE_SYMS.has((t.symbol || '').toUpperCase()) ? 0n : BigInt(t.address);
if (sortKey(token0) > sortKey(token1)) {
  console.warn(`[order] Swapping token0/token1 so ${token1.symbol} (currency0) comes first ` +
               `(native side or lower address sorts first on-chain).`);
  [token0, token1] = [token1, token0];
}
const fromBlock = fromBlockArg ? parseInt(fromBlockArg) : cfg.deployBlock;

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// Build the list of usable providers (those that answer getBlockNumber).
async function buildProviders() {
  const out = [];
  for (const url of cfg.rpcs) {
    try { const p = new ethers.providers.JsonRpcProvider(url); await p.getBlockNumber(); out.push({ url, provider: p }); console.log(`[rpc] ready: ${url}`); }
    catch { console.warn(`[rpc] unreachable: ${url}`); }
  }
  if (!out.length) throw new Error('No working RPC found');
  return out;
}

let PROVIDERS = [];
let pIdx = 0;

// Run an RPC call against the current provider; on failure, rotate to the next RPC.
// Aborts with a clear error if every RPC fails `rounds` times — never hangs forever.
async function rpcCall(label, fn, rounds = 3) {
  const maxAttempts = PROVIDERS.length * rounds;
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const { url, provider } = PROVIDERS[pIdx];
    try {
      return await fn(provider);
    } catch (e) {
      lastErr = e;
      console.error(`  ${label} failed on ${url} (attempt ${attempt}/${maxAttempts}): ${e.message.slice(0, 80)}`);
      pIdx = (pIdx + 1) % PROVIDERS.length;            // rotate RPC
      await sleep(Math.min(1000 * attempt, 8000));      // light backoff
    }
  }
  throw new Error(`${label}: all ${PROVIDERS.length} RPC(s) failed ${rounds}x. ` +
    `Set a reliable ETH_RPCS in ../.env (e.g. an Alchemy/Infura URL) and re-run. Last error: ${lastErr?.message}`);
}

async function main() {
  console.log(`\nFixing ${chainKey} pool ${poolId}`);
  console.log(`  token0 = ${token0.symbol} (${token0.address}) dec ${token0.decimals}`);
  console.log(`  token1 = ${token1.symbol} (${token1.address}) dec ${token1.decimals}\n`);

  // 1) Show current (wrong) pool row
  const before = db.prepare('SELECT * FROM pools WHERE chain=? AND poolId=?').get(chainKey, poolId);
  console.log('Current pool row:', before ? `${before.token0_symbol}/${before.token1_symbol}` : '(not found)');

  // 2) Correct the pools row (insert if missing)
  if (before) {
    db.prepare(`UPDATE pools SET token0_address=?, token0_symbol=?, token0_decimals=?,
                token1_address=?, token1_symbol=?, token1_decimals=? WHERE chain=? AND poolId=?`)
      .run(token0.address, token0.symbol, token0.decimals, token1.address, token1.symbol, token1.decimals, chainKey, poolId);
  } else {
    db.prepare(`INSERT INTO pools (chain, poolId, token0_address, token0_symbol, token0_decimals,
                token1_address, token1_symbol, token1_decimals, discovered_at)
                VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(chainKey, poolId, token0.address, token0.symbol, token0.decimals,
           token1.address, token1.symbol, token1.decimals, fromBlock);
  }
  console.log(`Pool row set to ${token0.symbol}/${token1.symbol}.`);

  // 3) Delete the bad swaps for this pool (they were computed with wrong decimals)
  const del = db.prepare('DELETE FROM swaps WHERE chain=? AND poolId=?').run(chainKey, poolId);
  console.log(`Deleted ${del.changes} bad swap row(s). Re-scanning from block ${fromBlock.toLocaleString()}...\n`);

  // 4) Re-scan FeeCalculated for this poolId and re-insert swaps correctly
  PROVIDERS = await buildProviders();
  const tip = await rpcCall('getBlockNumber', p => p.getBlockNumber());
  const currentBlock = toBlockArg ? Math.min(Number(toBlockArg), tip) : tip;
  console.log(`Current block: ${tip.toLocaleString()}`);
  if (toBlockArg) {
    const chunks = Math.ceil((currentBlock - fromBlock + 1) / cfg.chunkSize);
    console.log(`Scan capped at block ${currentBlock.toLocaleString()} (${chunks} chunk(s)).`);
  }

  let inserted = 0;
  for (let from = fromBlock; from <= currentBlock; from += cfg.chunkSize) {
    const to = Math.min(from + cfg.chunkSize - 1, currentBlock);

    const logs = await rpcCall(`getLogs [${from}-${to}]`,
      p => p.getLogs({ address: cfg.hook, topics: [FEE_TOPIC], fromBlock: from, toBlock: to }));

    for (const log of logs) {
      try {
        const receipt = await rpcCall('getTransactionReceipt', p => p.getTransactionReceipt(log.transactionHash));
        if (!receipt) continue;
        const { feeData, swapData } = parseReceipt(receipt, cfg.hook, cfg.poolManager, log);
        if (!feeData || feeData.poolId.toLowerCase() !== poolId) continue; // only our pool

        let tokenIn = null, tokenOut = null, amountIn = null, amountOut = null, price = null;
        if (swapData) {
          const dir = resolveSwapDirection(swapData, token0, token1);
          tokenIn = dir.tokenIn; tokenOut = dir.tokenOut; amountIn = dir.amountIn; amountOut = dir.amountOut;
          price = sqrtToPrice(swapData.sqrtPriceX96, token0.decimals, token1.decimals);
        }
        const blk = await rpcCall('getBlock', p => p.getBlock(log.blockNumber));
        insertSwap({
          chain: chainKey, txHash: log.transactionHash, block: log.blockNumber,
          timestamp: blk?.timestamp ?? null, poolId: feeData.poolId, fromAddress: feeData.user,
          tokenIn, tokenOut, amountIn, amountOut, price,
          liquidity: swapData?.liquidity ?? null, tick: swapData?.tick ?? null,
          feeApplied: feeData.finalFee, baseFee: feeData.baseFee, finalFee: feeData.finalFee,
          chainFee: swapData?.fee ?? null,
          gasLevel: feeData.gasLevel, penaltyApplied: feeData.penaltyApplied ? 1 : 0, strategy: feeData.strategy,
        });
        inserted++;
        console.log(`  + swap ${log.transactionHash.slice(0, 14)}… block ${log.blockNumber} ${amountIn} ${token0.address===tokenIn?token0.symbol:token1.symbol} → ${amountOut} ${token0.address===tokenOut?token0.symbol:token1.symbol}`);
      } catch (e) {
        console.error(`  tx ${log.transactionHash.slice(0, 12)}… error: ${e.message}`);
      }
    }
    if (cfg.chunkDelay > 0) await sleep(cfg.chunkDelay);
  }

  // 5) Report
  const swaps = db.prepare('SELECT id, block, tokenIn, tokenOut, amountIn, amountOut, price FROM swaps WHERE chain=? AND poolId=? ORDER BY block').all(chainKey, poolId);
  console.log(`\nDone. Re-inserted ${inserted} swap(s). Pool now has ${swaps.length} swap(s):`);
  for (const s of swaps) console.log(`  block ${s.block}: in=${s.amountIn} out=${s.amountOut} price=${s.price}`);
  console.log('\nTVL will recompute on the next server cycle (positions table is unaffected).');
}

main().catch(e => { console.error(e); process.exit(1); });
