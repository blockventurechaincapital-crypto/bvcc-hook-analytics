#!/usr/bin/env node
'use strict';
/**
 * fix-swap-direction.cjs — one-shot migration for the v4 sign-convention bug.
 *
 * resolveSwapDirection() used to read the Swap event's amount0/amount1 the way Uniswap v3
 * signed them (from the pool's perspective). Uniswap v4 signs them from the SWAPPER's
 * perspective — negative = paid in, positive = received — so every stored row has tokenIn
 * and tokenOut the wrong way round.
 *
 * No receipts need re-fetching: the old logic always picked exactly the opposite side, so
 * swapping the two columns restores the truth. Both branches of the old code produced
 * (tokenIn, amountIn) = the real (tokenOut, amountOut) and vice versa.
 *
 * Run ONCE, with the indexer stopped, after deploying the fixed parser.cjs.
 * The run is recorded in indexer_state so a second run refuses instead of undoing itself.
 */

const path = require('path');
const Database = require(path.join(__dirname, 'node_modules', 'better-sqlite3'));

const DB_PATH = path.join(__dirname, 'bvcc_indexer.db');
const FLAG = 'swap_direction_fixed_v4';

const db = new Database(DB_PATH);

const already = db.prepare('SELECT value FROM indexer_state WHERE key = ?').get(FLAG);
if (already) {
  console.error(`\n  Esta migracion ya se aplico el ${already.value}.`);
  console.error('  Volver a ejecutarla desharia el arreglo. No se ha tocado nada.\n');
  process.exit(1);
}

const total = db.prepare('SELECT count(*) n FROM swaps').get().n;
const withDir = db.prepare('SELECT count(*) n FROM swaps WHERE tokenIn IS NOT NULL').get().n;
console.log(`\nBase: ${DB_PATH}`);
console.log(`Filas: ${total} (${withDir} con direccion resuelta, ${total - withDir} sin tokenIn)\n`);

const sample = db.prepare(
  'SELECT txHash, tokenIn, tokenOut, amountIn, amountOut FROM swaps WHERE tokenIn IS NOT NULL ORDER BY timestamp DESC LIMIT 3'
).all();
console.log('Antes:');
for (const s of sample) {
  console.log(`  ${s.txHash.slice(0, 12)}  ${s.amountIn} ${s.tokenIn.slice(0, 10)} -> ${s.amountOut} ${s.tokenOut.slice(0, 10)}`);
}

// SQL evaluates every right-hand side against the ORIGINAL row, so this swaps in place.
const run = db.transaction(() => {
  const info = db.prepare(`
    UPDATE swaps SET
      tokenIn   = tokenOut,
      tokenOut  = tokenIn,
      amountIn  = amountOut,
      amountOut = amountIn
  `).run();
  db.prepare('INSERT OR REPLACE INTO indexer_state (key, value) VALUES (?, ?)')
    .run(FLAG, new Date().toISOString());
  return info.changes;
});

const changed = run();

const after = db.prepare(
  'SELECT txHash, tokenIn, tokenOut, amountIn, amountOut FROM swaps WHERE tokenIn IS NOT NULL ORDER BY timestamp DESC LIMIT 3'
).all();
console.log('\nDespues:');
for (const s of after) {
  console.log(`  ${s.txHash.slice(0, 12)}  ${s.amountIn} ${s.tokenIn.slice(0, 10)} -> ${s.amountOut} ${s.tokenOut.slice(0, 10)}`);
}

console.log(`\n  ${changed} filas corregidas. Arranca el indexer y reinicia el servidor.\n`);
