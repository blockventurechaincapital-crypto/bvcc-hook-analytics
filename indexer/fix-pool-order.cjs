#!/usr/bin/env node
'use strict';
/**
 * fix-pool-order.cjs — Fix a pool stored with the RIGHT two tokens in the WRONG order.
 *
 * If token0/token1 are inverted, resolveSwapDirection() hangs currency0's amount on token1's
 * label and vice versa. When both tokens have the same decimals the amounts and price are
 * already correct — only the labels are wrong — so this swaps them in `pools` and in
 * `swaps.tokenIn/tokenOut` instead of re-scanning the chain. No RPC needed.
 *
 * The real order is PROVEN, not assumed: in Uniswap v4
 *
 *     poolId = keccak256(abi.encode(currency0, currency1, fee, tickSpacing, hooks))
 *
 * with currency0 < currency1 and native ETH/BNB = 0x0 (always currency0). The script only
 * writes when the stored row is verifiably inverted, so re-running it is a no-op.
 *
 * Usage:  node fix-pool-order.cjs <chain> <poolId>            (dry run: prints the plan)
 *         node fix-pool-order.cjs <chain> <poolId> --apply    (stop bvcc-indexer first)
 */

const { ethers } = require('ethers');
const { db } = require('./db.cjs');

const CHAINS = {
  arbitrum: { hook: '0x2097d7329389264a1542Ad50802bB0DE84a650c4', wrapped: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1' },
  bsc:      { hook: '0x8a36d8408F5285c3F81509947bc187b3c0eFD0C4', wrapped: '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c' },
  base:     { hook: '0x2c56c1302B6224B2bB1906c46F554622e12F10C4', wrapped: '0x4200000000000000000000000000000000000006' },
  ethereum: { hook: '0xF9CED7D0F5292aF02385410Eda5B7570b10b50c4', wrapped: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2' },
};
const NATIVE = '0x0000000000000000000000000000000000000000';
const DYNAMIC_FEE = 0x800000;
const COMMON_FEES = [DYNAMIC_FEE, 100, 500, 3000, 10000, 1000, 250, 2500, 200, 400, 300, 750, 1500, 2000, 5000, 20000, 100000];
const MAX_TICK_SPACING = 5000;

// keccak over the 5-word PoolKey encoding, mutating only the fee and tickSpacing words
function findPoolKey(c0, c1, hook, target, fees) {
  const buf = new Uint8Array(160);
  buf.set(ethers.utils.arrayify(ethers.utils.getAddress(c0)), 12);
  buf.set(ethers.utils.arrayify(ethers.utils.getAddress(c1)), 44);
  buf.set(ethers.utils.arrayify(ethers.utils.getAddress(hook)), 140);
  const setU24 = (word, v) => { buf[word * 32 + 29] = (v >> 16) & 0xff; buf[word * 32 + 30] = (v >> 8) & 0xff; buf[word * 32 + 31] = v & 0xff; };
  for (const fee of fees) {
    setU24(2, fee);
    for (let ts = 1; ts <= MAX_TICK_SPACING; ts++) {
      setU24(3, ts);
      if (ethers.utils.keccak256(buf) === target) return { fee, ts };
    }
  }
  return null;
}

function main() {
  const [, , chainKey, poolIdArg, flag] = process.argv;
  if (!chainKey || !poolIdArg) {
    console.error('Uso: node fix-pool-order.cjs <chain> <poolId> [--apply]');
    process.exit(1);
  }
  const cfg = CHAINS[chainKey];
  if (!cfg) { console.error(`chain desconocida: ${chainKey}`); process.exit(1); }
  const poolId = poolIdArg.toLowerCase();
  const apply = flag === '--apply';

  const row = db.prepare('SELECT * FROM pools WHERE chain=? AND poolId=?').get(chainKey, poolId);
  if (!row) { console.error('El pool no esta en la tabla pools.'); process.exit(1); }
  const a = row.token0_address.toLowerCase();
  const b = row.token1_address.toLowerCase();
  console.log('\n=== fila actual ===');
  console.log(`  token0 = ${row.token0_symbol} (${a}) dec ${row.token0_decimals}`);
  console.log(`  token1 = ${row.token1_symbol} (${b}) dec ${row.token1_decimals}`);

  // A static-fee pool's chainFee IS its PoolKey fee, so try those first
  const seen = db.prepare('SELECT DISTINCT chainFee FROM swaps WHERE chain=? AND poolId=? AND chainFee IS NOT NULL')
    .all(chainKey, poolId).map(r => Number(r.chainFee));
  const fees = [...new Set([...seen, ...COMMON_FEES])];

  // The wrapped address may stand in for the native currency (0x0) on-chain
  const variants = [[a, b]];
  if (a === cfg.wrapped) variants.push([NATIVE, b]);
  if (b === cfg.wrapped) variants.push([a, NATIVE]);

  let real = null;
  for (const [x, y] of variants) {
    const [c0, c1] = x < y ? [x, y] : [y, x];
    const key = findPoolKey(c0, c1, cfg.hook, poolId, fees);
    if (key) { real = { c0, c1, ...key }; break; }
  }
  if (!real) {
    console.error('\nEl hash no cuadra con estos dos tokens en ningun orden: el PAR guardado es');
    console.error('incorrecto, no solo el orden. Usa diag-pool.cjs para encontrar el par real.');
    process.exit(1);
  }

  const asStored = c => (c === NATIVE ? cfg.wrapped : c);
  const real0 = asStored(real.c0);
  console.log('\n=== PoolKey verificada (el hash coincide) ===');
  console.log(`  currency0   ${real.c0}${real.c0 === NATIVE ? '  (nativo)' : ''}`);
  console.log(`  currency1   ${real.c1}`);
  console.log(`  fee         ${real.fee === DYNAMIC_FEE ? 'DINAMICA (0x800000)' : real.fee}`);
  console.log(`  tickSpacing ${real.ts}`);

  if (real0 === a) {
    console.log('\n=== veredicto: el orden YA es correcto, no hay nada que hacer ===');
    return;
  }

  const dist = () => db.prepare(`SELECT tokenIn, tokenOut, COUNT(*) n FROM swaps
    WHERE chain=? AND poolId=? GROUP BY tokenIn, tokenOut`).all(chainKey, poolId);

  if (row.token0_decimals !== row.token1_decimals) {
    const minBlock = db.prepare('SELECT MIN(block) m FROM swaps WHERE chain=? AND poolId=?').get(chainKey, poolId).m;
    console.log('\n=== veredicto: orden INVERTIDO y decimales DISTINTOS -> hay que reindexar ===');
    console.log('(las cantidades se formatearon con los decimales del otro token)\n');
    console.log(`node reindex-pool-tokens.cjs ${chainKey} ${poolId} \\`);
    console.log(`  ${b} ${row.token1_symbol} ${row.token1_decimals} \\`);
    console.log(`  ${a} ${row.token0_symbol} ${row.token0_decimals} \\`);
    console.log(`  ${minBlock ?? ''}\n`);
    return;
  }

  console.log('\n=== veredicto: orden INVERTIDO, mismos decimales -> basta con intercambiar etiquetas ===');
  console.log(`  queda: token0 = ${row.token1_symbol}, token1 = ${row.token0_symbol}`);
  console.log('\n  swaps antes:');
  for (const r of dist()) console.log(`    ${r.tokenIn} -> ${r.tokenOut}  x${r.n}`);

  if (!apply) {
    console.log('\n(simulacion: no se ha escrito nada. Para/el indexer y repite con --apply)');
    return;
  }

  db.transaction(() => {
    db.prepare(`UPDATE pools SET
        token0_address=?, token0_symbol=?, token0_decimals=?,
        token1_address=?, token1_symbol=?, token1_decimals=?
      WHERE chain=? AND poolId=?`)
      .run(row.token1_address, row.token1_symbol, row.token1_decimals,
           row.token0_address, row.token0_symbol, row.token0_decimals, chainKey, poolId);
    // Both columns are rewritten in ONE statement, so each CASE reads the old values
    db.prepare(`UPDATE swaps SET
        tokenIn  = CASE lower(tokenIn)  WHEN @a THEN @b WHEN @b THEN @a ELSE tokenIn  END,
        tokenOut = CASE lower(tokenOut) WHEN @a THEN @b WHEN @b THEN @a ELSE tokenOut END
      WHERE chain=@chain AND poolId=@poolId`)
      .run({ a, b, chain: chainKey, poolId });
  })();

  console.log('\n=== APLICADO ===');
  console.log('  swaps despues:');
  for (const r of dist()) console.log(`    ${r.tokenIn} -> ${r.tokenOut}  x${r.n}`);
  console.log('\nEl servidor recalcula volumen, fees y TVL en su siguiente ciclo.');
}

main();
