#!/usr/bin/env node
'use strict';
/**
 * diag-fee-opt.cjs — Swap-size distribution and optimal base fee for one pool.
 *
 * An aggregator does not send you "less volume" when you get pricier: for each trade it picks
 * the single best venue. You win while
 *
 *     lpFee + hookFee + priceImpact  <  competitorCost
 *
 * so raising the fee does not shrink volume proportionally — it lowers the LARGEST trade you can
 * still win. Revenue is fee x (volume under that ceiling), and this walks the real distribution
 * to find where that product peaks.
 *
 * The price-impact slope is calibrated from the pool's OWN swaps (tick moved per USD traded),
 * so it needs no assumption about liquidity, decimals or token prices.
 *
 * IMPORTANT — the observed distribution is censored: trades bigger than today's ceiling went to
 * another venue and are not in the DB. So the result is only valid for fees at or ABOVE the
 * current one, where every relevant trade is already in the data.
 *
 * Usage:  node diag-fee-opt.cjs <chain> <poolId> [competitorFeePct] [hookFeePct] [nowFeePips]
 *         defaults: competitor 0.30, hook 0.01, nowFeePips = median charged in this pool
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const { db } = require('./db.cjs');
const { priceAt } = require('../price-history');

const [, , chainKey, poolIdArg, compArg, hookArg, nowFeeArg] = process.argv;
if (!chainKey || !poolIdArg) {
  console.error('Uso: node diag-fee-opt.cjs <chain> <poolId> [feeCompetidorPct] [feeHookPct] [tarifaActualPips]');
  process.exit(1);
}
const poolId = poolIdArg.toLowerCase();
const COMP = (compArg ? Number(compArg) : 0.30) / 100;   // coste total del competidor
const HOOK = (hookArg ? Number(hookArg) : 0.01) / 100;   // fee del hook, sobre la salida

const pool = db.prepare('SELECT * FROM pools WHERE chain=? AND poolId=?').get(chainKey, poolId);
if (!pool) { console.error('pool no encontrado'); process.exit(1); }

const rows = db.prepare('SELECT * FROM swaps WHERE chain=? AND poolId=? ORDER BY block, id').all(chainKey, poolId);
console.log(`\n${pool.token0_symbol}/${pool.token1_symbol}  —  ${rows.length} swaps indexados\n`);

// Tarifa que se esta cobrando HOY en este pool. Se lee de los propios swaps —
// misma regla que server.js: manda chainFee cuando el indexer la capturo, porque
// en un pool sin flag de fee dinamica el PoolManager ignora al hook.
const median = (arr) => { const a = [...arr].sort((x, y) => x - y); return a.length ? a[Math.floor(a.length / 2)] : null; };
const chargedPips = rows.map(r => r.chainFee ?? r.finalFee ?? r.baseFee).filter(v => v != null).map(Number);
const NOW_PIPS = nowFeeArg ? Number(nowFeeArg) : median(chargedPips);
if (NOW_PIPS == null) { console.error('no se puede deducir la tarifa actual; pasala como 5o argumento (en pips)'); process.exit(1); }
const NOW = NOW_PIPS / 1e6;
console.log(`tarifa actual del pool: ${NOW_PIPS} pips (${(NOW * 100).toFixed(3)}%)` +
            `${nowFeeArg ? '  [forzada por argumento]' : '  [mediana de los swaps indexados]'}\n`);

// Valor USD de cada swap por su lado de ENTRADA, igual que hace el servidor
const swaps = [];
for (const s of rows) {
  if (!s.tokenIn || !s.amountIn || !s.timestamp) continue;
  const px = priceAt(s.chain, s.tokenIn, s.timestamp);
  if (px == null) continue;
  const usd = parseFloat(s.amountIn) * px;
  if (!(usd > 0)) continue;
  swaps.push({ usd, tick: s.tick, penalty: s.penaltyApplied, block: s.block });
}
console.log(`${swaps.length} con precio historico (${(swaps.length / rows.length * 100).toFixed(0)}%)\n`);
if (swaps.length < 10) { console.error('muy pocos datos para concluir nada'); process.exit(1); }

// Separar patas de manipulacion: penalizadas o con salto de tick descomunal
const MANIP_TICKS = 2000;
const organic = [], manip = [];
for (let i = 0; i < swaps.length; i++) {
  const d = (i > 0 && swaps[i].tick != null && swaps[i - 1].tick != null)
    ? Math.abs(swaps[i].tick - swaps[i - 1].tick) : 0;
  swaps[i].dtick = d;
  (swaps[i].penalty || d > MANIP_TICKS ? manip : organic).push(swaps[i]);
}
console.log(`organicos: ${organic.length}   manipulacion: ${manip.length}\n`);

// Distribucion de tamanos
// Formato adaptativo: estos pools van de centimos a miles de dolares
const fmt = v => v >= 100 ? v.toFixed(0) : v >= 1 ? v.toFixed(2) : v.toFixed(4);
const BUCKETS = [0, 1, 5, 25, 50, 100, 200, 500, 1000, 2500, Infinity];
const counts = new Array(BUCKETS.length - 1).fill(0);
const sums = new Array(BUCKETS.length - 1).fill(0);
for (const s of organic) {
  for (let b = 0; b < BUCKETS.length - 1; b++) {
    if (s.usd >= BUCKETS[b] && s.usd < BUCKETS[b + 1]) { counts[b]++; sums[b] += s.usd; break; }
  }
}
const totalVol = organic.reduce((a, s) => a + s.usd, 0);
console.log('=== DISTRIBUCION DE TAMANOS (organicos) ===');
console.log('tramo              n     %      volumen $     % vol');
for (let b = 0; b < counts.length; b++) {
  if (!counts[b]) continue;
  const hi = BUCKETS[b + 1] === Infinity ? '+' : `-${BUCKETS[b + 1]}`;
  console.log(
    `$${BUCKETS[b]}${hi}`.padEnd(18) +
    String(counts[b]).padStart(5) +
    (counts[b] / organic.length * 100).toFixed(1).padStart(7) + '%' +
    fmt(sums[b]).padStart(12) +
    (sums[b] / totalVol * 100).toFixed(1).padStart(7) + '%');
}
const sorted = organic.map(s => s.usd).sort((a, b) => a - b);
const q = p => sorted[Math.floor(sorted.length * p)];
console.log(`\nmediana $${fmt(q(0.5))}   p75 $${fmt(q(0.75))}   p90 $${fmt(q(0.9))}   max $${fmt(sorted[sorted.length - 1])}`);
console.log(`volumen organico total: $${fmt(totalVol)}`);

// Calibrar la pendiente de impacto: ticks movidos por dolar operado
const slopes = organic.filter(s => s.dtick > 0 && s.usd > 0).map(s => (s.dtick * 1e-4) / s.usd);
if (!slopes.length) { console.error('\nno se puede calibrar el impacto (faltan ticks)'); process.exit(1); }
slopes.sort((a, b) => a - b);
const k = slopes[Math.floor(slopes.length / 2)];   // mediana: impacto por dolar
console.log(`\npendiente de impacto calibrada: ${(k * 1e4).toFixed(4)} pb por cada $1  (n=${slopes.length})`);
const nowCeiling = (COMP - HOOK - NOW) / k;
console.log(`techo actual estimado: $${fmt(nowCeiling)}`);

// Sanity check: si la mayoria de los swaps YA superan el techo competitivo, entonces ese flujo
// no esta comparando precios — nadie enruta a un venue que pierde. Es flujo cautivo (gente
// entrando por tu propia UI), y entonces el limite de la tarifa no lo marca el competidor.
const over = organic.filter(s => s.usd > nowCeiling).length;
const overPct = over / organic.length * 100;
console.log(`swaps por encima de ese techo: ${over}/${organic.length} (${overPct.toFixed(0)}%)`);
if (overPct > 60) {
  console.log('\n  !! AVISO: la mayoria de tu flujo ya opera con mas impacto del que');
  console.log('     ningun agregador aceptaria. Ese volumen NO viene de routers, viene');
  console.log('     de usuarios que no comparan. El optimo de abajo asume competencia y');
  console.log('     por tanto SE QUEDA CORTO: con flujo cautivo puedes cobrar bastante mas.');
}
console.log('');

// Barrido de tarifas
console.log('=== OPTIMO ===');
console.log('baseFee   pips   coste total   techo     n     volumen $    ingreso $');
let best = null;
// Empieza en la tarifa actual: por debajo de ella la distribucion esta censurada
// (los trades que hoy no ganamos no estan en la BD) y el resultado no significaria nada.
for (let pips = NOW_PIPS; pips <= (COMP - HOOK) * 1e6 - 100; pips += 100) {
  const f = pips / 1e6;
  const budget = COMP - HOOK - f;
  if (budget <= 0) break;
  const sMax = budget / k;
  let vol = 0, n = 0;
  for (const s of organic) if (s.usd <= sMax) { vol += s.usd; n++; }
  const rev = vol * f;
  if (!best || rev > best.rev) best = { pips, f, sMax, vol, rev, n };
  {
    console.log(
      `${(f * 100).toFixed(3)}%`.padStart(7) + String(pips).padStart(7) +
      `${((f + HOOK) * 100).toFixed(3)}%`.padStart(14) +
      `$${fmt(sMax)}`.padStart(11) + String(n).padStart(6) +
      fmt(vol).padStart(12) + fmt(rev).padStart(13));
  }
}
console.log(`\n>>> OPTIMO: baseFee = ${best.pips} pips (${(best.f * 100).toFixed(3)}%)`);
console.log(`    coste total al trader: ${((best.f + HOOK) * 100).toFixed(3)}%  (tu ${(best.f * 100).toFixed(3)}% + hook ${(HOOK * 100).toFixed(2)}%)`);
console.log(`    techo de operacion: $${fmt(best.sMax)}   captura ${best.n}/${organic.length} swaps`);

const nowBudget = COMP - HOOK - NOW;
let nowVol = 0;
for (const s of organic) if (s.usd <= nowBudget / k) nowVol += s.usd;
const nowRev = nowVol * NOW;
console.log(`\n    con tu baseFee actual (${NOW_PIPS} pips): $${fmt(nowRev)}`);
console.log(`    con el optimo:                    $${fmt(best.rev)}   (${nowRev > 0 ? (best.rev / nowRev).toFixed(1) + 'x' : 'n/a'})`);
console.log('\n(sobre el mismo historico; valido solo para tarifas IGUALES O MAYORES que la actual)\n');
