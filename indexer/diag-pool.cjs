#!/usr/bin/env node
'use strict';
/**
 * diag-pool.cjs — Identify the REAL currencies of a pool whose tokens were mis-detected.
 *
 * discoverTokens() guesses the pair from the ERC-20 Transfers in a receipt, which a multi-hop
 * aggregator tx defeats. This does not guess: in Uniswap v4 the pool id is
 *
 *     poolId = keccak256(abi.encode(currency0, currency1, fee, tickSpacing, hooks))
 *
 * so a candidate pair can be PROVEN by recomputing the hash. We gather candidate addresses from
 * the pool's own swap receipts, brute-force the key, and print the exact reindex command.
 *
 * Usage:  node diag-pool.cjs <chain> <poolId>
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const { ethers } = require('ethers');
const { db } = require('./db.cjs');

const splitRpcs = (env, defaults) => {
  const e = env ? env.split(',').map(s => s.trim()).filter(Boolean) : [];
  return [...new Set([...e, ...defaults])];
};

const CHAINS = {
  arbitrum: { rpcs: splitRpcs(process.env.ARB_RPCS, ['https://arbitrum-one.public.blastapi.io', 'https://arbitrum.meowrpc.com']),
    hook: '0x2097d7329389264a1542Ad50802bB0DE84a650c4', pm: '0x360e68faccca8ca495c1b759fd9eee466db9fb32',
    wrapped: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', nativeSym: 'ETH' },
  bsc: { rpcs: splitRpcs(process.env.BSC_RPCS, ['https://bsc.publicnode.com', 'https://bsc.meowrpc.com']),
    hook: '0x8a36d8408F5285c3F81509947bc187b3c0eFD0C4', pm: '0x28e2ea090877bf75740558f6bfb36a5ffee9e9df',
    wrapped: '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c', nativeSym: 'BNB' },
  base: { rpcs: splitRpcs(process.env.BASE_RPCS, ['https://base-rpc.publicnode.com', 'https://mainnet.base.org']),
    hook: '0x2c56c1302B6224B2bB1906c46F554622e12F10C4', pm: '0x498581ff718922c3f8e6a244956af099b2652b2b',
    wrapped: '0x4200000000000000000000000000000000000006', nativeSym: 'ETH' },
  ethereum: { rpcs: splitRpcs(process.env.ETH_RPCS, ['https://eth.llamarpc.com', 'https://ethereum-rpc.publicnode.com']),
    hook: '0xF9CED7D0F5292aF02385410Eda5B7570b10b50c4', pm: '0x000000000004444c5dc75cb358380d2e3de08a90',
    wrapped: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', nativeSym: 'ETH' },
};

const NATIVE = '0x0000000000000000000000000000000000000000';
const TRANSFER = ethers.utils.id('Transfer(address,address,uint256)');
const ERC20 = ['function symbol() view returns (string)', 'function decimals() view returns (uint8)'];
const DYNAMIC_FEE = 0x800000;

const poolIdOf = (c0, c1, fee, ts, hooks) => ethers.utils.keccak256(
  ethers.utils.defaultAbiCoder.encode(
    ['address', 'address', 'uint24', 'int24', 'address'], [c0, c1, fee, ts, hooks]));

async function firstWorkingProvider(rpcs) {
  for (const url of rpcs) {
    try {
      const p = new ethers.providers.JsonRpcProvider(url);
      await p.getBlockNumber();
      console.log(`[rpc] ${url}`);
      return p;
    } catch { }
  }
  throw new Error('ningun RPC responde');
}

async function main() {
  const [, , chainKey, poolIdArg] = process.argv;
  if (!chainKey || !poolIdArg) {
    console.error('Uso: node diag-pool.cjs <chain> <poolId>');
    process.exit(1);
  }
  const cfg = CHAINS[chainKey];
  if (!cfg) { console.error(`chain desconocida: ${chainKey}`); process.exit(1); }
  const poolId = poolIdArg.toLowerCase();

  const row = db.prepare('SELECT * FROM pools WHERE chain=? AND poolId=?').get(chainKey, poolId);
  console.log('\n=== fila actual en la BD ===');
  console.log(row
    ? `  ${row.token0_symbol} (${row.token0_address}) dec ${row.token0_decimals}\n  ${row.token1_symbol} (${row.token1_address}) dec ${row.token1_decimals}`
    : '  (el pool no esta en la tabla pools)');

  const swaps = db.prepare('SELECT * FROM swaps WHERE chain=? AND poolId=? ORDER BY block').all(chainKey, poolId);
  console.log(`\n=== ${swaps.length} swap(s) indexados ===`);
  for (const s of swaps.slice(0, 8)) {
    console.log(`  bloque ${s.block}  ${s.amountIn} -> ${s.amountOut}  price=${s.price}  tick=${s.tick}`);
  }
  if (!swaps.length) { console.error('\nSin swaps: no hay recibos de donde sacar candidatos.'); process.exit(1); }

  const provider = await firstWorkingProvider(cfg.rpcs);

  // Candidatos: todo ERC-20 que aparezca en los recibos del pool, mas nativo y envuelto
  const candidates = new Set([NATIVE, cfg.wrapped.toLowerCase()]);
  const sample = swaps.slice(0, 6);
  for (const s of sample) {
    try {
      const r = await provider.getTransactionReceipt(s.txHash);
      if (!r) continue;
      for (const log of r.logs) {
        if (log.topics[0] === TRANSFER) candidates.add(log.address.toLowerCase());
      }
    } catch { }
  }
  console.log(`\n=== ${candidates.size} direcciones candidatas de ${sample.length} recibo(s) ===`);

  // Fuerza bruta sobre la PoolKey
  const list = [...candidates].sort();
  const feeSet = [DYNAMIC_FEE, 100, 500, 3000, 10000, 200, 400, 2500];
  const spacingFast = [1, 10, 30, 50, 60, 100, 200, 2000];
  let found = null;

  const tryAll = (spacings) => {
    for (let i = 0; i < list.length && !found; i++) {
      for (let j = i + 1; j < list.length && !found; j++) {
        const [c0, c1] = list[i] < list[j] ? [list[i], list[j]] : [list[j], list[i]];
        for (const fee of feeSet) {
          for (const ts of spacings) {
            if (poolIdOf(c0, c1, fee, ts, cfg.hook).toLowerCase() === poolId) {
              found = { c0, c1, fee, ts }; return;
            }
          }
        }
      }
    }
  };
  tryAll(spacingFast);
  if (!found) {
    console.log('  (busqueda rapida sin exito, ampliando tickSpacing 1..2000)');
    tryAll(Array.from({ length: 2000 }, (_, k) => k + 1));
  }

  if (!found) {
    console.error('\nNo se encontro la PoolKey. Los tokens reales no aparecen en los recibos');
    console.error('examinados. Prueba a mirar el evento Initialize del PoolManager para este poolId.');
    process.exit(1);
  }

  console.log('\n=== POOLKEY VERIFICADA (el hash coincide) ===');
  console.log(`  currency0   ${found.c0}`);
  console.log(`  currency1   ${found.c1}`);
  console.log(`  fee         ${found.fee === DYNAMIC_FEE ? 'DINAMICA (0x800000)' : found.fee}`);
  console.log(`  tickSpacing ${found.ts}`);

  // symbol/decimals; el lado nativo se guarda con la direccion envuelta, como hace parser.cjs
  async function describe(addr) {
    if (addr === NATIVE) return { address: cfg.wrapped.toLowerCase(), symbol: cfg.nativeSym, decimals: 18, native: true };
    try {
      const c = new ethers.Contract(addr, ERC20, provider);
      const [symbol, decimals] = await Promise.all([c.symbol(), c.decimals()]);
      return { address: addr, symbol, decimals: Number(decimals), native: false };
    } catch {
      return { address: addr, symbol: '?', decimals: 18, native: false };
    }
  }
  const t0 = await describe(found.c0);
  const t1 = await describe(found.c1);
  console.log(`\n  token0 = ${t0.symbol} (${t0.address}) dec ${t0.decimals}${t0.native ? '  [nativo]' : ''}`);
  console.log(`  token1 = ${t1.symbol} (${t1.address}) dec ${t1.decimals}${t1.native ? '  [nativo]' : ''}`);

  const same = row && row.token0_address === t0.address && row.token1_address === t1.address
    && row.token0_decimals === t0.decimals && row.token1_decimals === t1.decimals;
  console.log(`\n=== veredicto: ${same ? 'la BD YA es correcta, no hay nada que arreglar' : 'la BD esta MAL, hay que reindexar'} ===`);
  if (same) return;

  const fromBlock = Math.min(...swaps.map(s => s.block));
  console.log('\nComando para arreglarlo:\n');
  console.log(`node ${path.basename(__filename).replace('diag-pool', 'reindex-pool-tokens')} ${chainKey} ${poolId} \\`);
  console.log(`  ${t0.address} ${t0.symbol} ${t0.decimals} \\`);
  console.log(`  ${t1.address} ${t1.symbol} ${t1.decimals} \\`);
  console.log(`  ${fromBlock}\n`);
}

main().catch(e => { console.error(e); process.exit(1); });
