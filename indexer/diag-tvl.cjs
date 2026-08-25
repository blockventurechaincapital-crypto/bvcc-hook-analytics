// diag-tvl.cjs — Diagnose why a pool's TVL is wrong.
// Prints the pools row, every position, the on-chain sqrtPrice/liquidity, and
// the full TVL breakdown (per position + per token USD) so we can see exactly
// where the number goes wrong. Read-only — touches nothing.
//
// Usage:
//   node diag-tvl.cjs <chain> <poolId>
'use strict';

require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const { ethers } = require('ethers');
const { db } = require('./db.cjs');

const splitRpcs = (env, defaults) => env ? env.split(',').map(s => s.trim()).filter(Boolean) : defaults;
const CHAINS = {
  arbitrum: { rpcs: splitRpcs(process.env.ARB_RPCS, ['https://arbitrum.meowrpc.com']), pm: '0x360e68faccca8ca495c1b759fd9eee466db9fb32' },
  bsc:      { rpcs: splitRpcs(process.env.BSC_RPCS, ['https://bsc.publicnode.com']),    pm: '0x28e2ea090877bf75740558f6bfb36a5ffee9e9df' },
  base:     { rpcs: splitRpcs(process.env.BASE_RPCS, ['https://mainnet.base.org']),     pm: '0x498581ff718922c3f8e6a244956af099b2652b2b' },
  ethereum: { rpcs: splitRpcs(process.env.ETH_RPCS, ['https://ethereum-rpc.publicnode.com','https://eth.llamarpc.com']), pm: '0x000000000004444c5dc75cb358380d2e3de08a90' },
};
const PM_ABI = ['function extsload(bytes32 slot) external view returns (bytes32)'];
const SLOTS_TO_TRY = [5n, 6n, 7n, 8n, 4n];

const [,, chainKey, poolIdArg] = process.argv;
if (!chainKey || !poolIdArg) { console.error('Usage: node diag-tvl.cjs <chain> <poolId>'); process.exit(1); }
const cfg = CHAINS[chainKey];
if (!cfg) { console.error('Unknown chain'); process.exit(1); }
const poolId = poolIdArg.toLowerCase();

async function getProvider() {
  for (const url of cfg.rpcs) {
    try { const p = new ethers.providers.JsonRpcProvider(url); await p.getBlockNumber(); return p; } catch {}
  }
  throw new Error('No working RPC');
}

async function fetchPoolState(provider) {
  const pm = new ethers.Contract(cfg.pm, PM_ABI, provider);
  for (const poolsSlot of SLOTS_TO_TRY) {
    const encoded = ethers.utils.defaultAbiCoder.encode(['bytes32', 'uint256'], [poolId, poolsSlot]);
    const baseSlot = ethers.utils.keccak256(encoded);
    const slot0Raw = await pm.extsload(baseSlot);
    const sqrtPriceX96 = ethers.BigNumber.from(slot0Raw).mask(160);
    if (!sqrtPriceX96.isZero()) {
      const liqSlot = ethers.utils.hexZeroPad(ethers.BigNumber.from(baseSlot).add(3).toHexString(), 32);
      const liqRaw = await pm.extsload(liqSlot);
      const liquidity = ethers.BigNumber.from(liqRaw).mask(128).toString();
      // also read tick from slot0 (bits 160-183, int24)
      const tickRaw = ethers.BigNumber.from(slot0Raw).shr(160).mask(24).toNumber();
      const tick = tickRaw >= 2**23 ? tickRaw - 2**24 : tickRaw;
      return { poolsSlot: poolsSlot.toString(), sqrtPriceX96: sqrtPriceX96.toString(), liquidity, tick };
    }
  }
  return null;
}

const sqrtAtTick = (t) => Math.sqrt(Math.pow(1.0001, t));

(async () => {
  const pool = db.prepare('SELECT * FROM pools WHERE chain=? AND poolId=?').get(chainKey, poolId);
  console.log('\n=== pools row ===');
  console.log(pool ? `token0 = ${pool.token0_symbol} (${pool.token0_address}) dec ${pool.token0_decimals}\n` +
                     `token1 = ${pool.token1_symbol} (${pool.token1_address}) dec ${pool.token1_decimals}` : '(not found)');
  if (pool) {
    // Native ETH/BNB is the zero address on-chain (sorts first) even though we
    // store its wrapped address — so a native pool's wrapped token can have a
    // higher address yet still be currency0. Treat native symbols as 0x0.
    const NATIVE_SYMS = new Set(['ETH', 'WETH', 'BNB', 'WBNB', 'MATIC', 'WMATIC']);
    const key = (sym, addr) => NATIVE_SYMS.has((sym || '').toUpperCase()) ? 0n : BigInt(addr);
    const ok = key(pool.token0_symbol, pool.token0_address) < key(pool.token1_symbol, pool.token1_address);
    console.log(`order check (native-aware): token0 sorts before token1? ${ok}  ${ok ? 'OK' : '*** INVERTED — should be swapped ***'}`);
  }

  const positions = db.prepare('SELECT * FROM positions WHERE chain=? AND poolId=?').all(chainKey, poolId);
  console.log(`\n=== positions (${positions.length}) ===`);
  for (const p of positions) {
    console.log(`owner=${p.owner?.slice(0,10)} ticks[${p.tickLower},${p.tickUpper}] L=${p.liquidity} salt=${(p.salt||'').slice(0,10)}`);
  }

  const provider = await getProvider();
  const st = await fetchPoolState(provider);
  console.log('\n=== on-chain state ===');
  console.log(st || '(not found / slot not discovered)');
  if (!st || !pool) { process.exit(0); }

  const d0 = pool.token0_decimals || 18, d1 = pool.token1_decimals || 18;
  const scale0 = Math.pow(10, d0), scale1 = Math.pow(10, d1);
  const sqrtP = Number(BigInt(st.sqrtPriceX96) * 1_000_000n / (2n ** 96n)) / 1_000_000;
  const priceHuman = sqrtP * sqrtP * scale0 / scale1; // token1 per token0 (human)
  console.log(`\nsqrtP=${sqrtP}  price (token1/token0 human)=${priceHuman}`);

  let total0 = 0, total1 = 0;
  console.log('\n=== per-position amounts ===');
  for (const pos of positions) {
    const L = parseFloat(pos.liquidity);
    if (!L || L <= 0) { console.log(`skip L=${pos.liquidity}`); continue; }
    const sl = sqrtAtTick(pos.tickLower), su = sqrtAtTick(pos.tickUpper);
    let a0 = 0, a1 = 0, where;
    if (sqrtP <= sl) { a0 = L * (1/sl - 1/su) / scale0; where = 'below(100% t0)'; }
    else if (sqrtP >= su) { a1 = L * (su - sl) / scale1; where = 'above(100% t1)'; }
    else { a0 = L * (1/sqrtP - 1/su) / scale0; a1 = L * (sqrtP - sl) / scale1; where = 'in-range'; }
    total0 += a0; total1 += a1;
    console.log(`ticks[${pos.tickLower},${pos.tickUpper}] ${where}  t0=${a0}  t1=${a1}`);
  }
  console.log(`\ntotal0 = ${total0} ${pool.token0_symbol}`);
  console.log(`total1 = ${total1} ${pool.token1_symbol}`);
  console.log('\n(compare these token amounts to what the pool really holds on Etherscan/Uniswap.)');
  console.log('TVL would then = total0*price0 + total1*price1.');
})().catch(e => { console.error(e); process.exit(1); });
