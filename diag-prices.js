'use strict';
/**
 * diag-prices.js — Why swaps stop producing USD fees on a given day.
 *
 * LP fees are only ever valued from the INPUT token's historical price (price-history.js).
 * priceAt() returns null when the nearest cached point is more than 6h from the swap, and a
 * swap with no input price is dropped from fees7d / apr7d / LP bonus — so the Fee Revenue
 * chart goes empty while Swap Activity and 24h Volume (best-effort, with a symbol fallback)
 * carry on looking healthy. This prints, per day and per token, how many swaps can be priced,
 * how stale each series is, and what CoinGecko answers right now.
 *
 * Usage:  node diag-prices.js [days]     (default 10)
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { priceAt, CG_PLATFORM, PRICES_FILE } = require('./price-history');

const DAYS = Number(process.argv[2] || 10);
const DB_PATH = path.join(__dirname, 'indexer', 'bvcc_indexer.db');
const Database = require('./indexer/node_modules/better-sqlite3');

const now = Math.floor(Date.now() / 1000);
const since = now - DAYS * 86400;
const KEY = process.env.COINGECKO_API_KEY;
const HEADERS = KEY ? { 'x-cg-demo-api-key': KEY } : {};
const CG = 'https://api.coingecko.com/api/v3';

const day = ts => new Date(ts * 1000).toISOString().slice(0, 10);
const stamp = ts => (ts ? new Date(ts * 1000).toISOString().slice(0, 16) : '—');
const ago = s => (s < 3600 ? `${Math.round(s / 60)}m` : s < 86400 ? `${(s / 3600).toFixed(1)}h` : `${(s / 86400).toFixed(1)}d`);

const db = new Database(DB_PATH, { readonly: true });
const pools = {};
for (const p of db.prepare('SELECT * FROM pools').all()) pools[p.chain + ':' + p.poolId] = p;
const swaps = db.prepare('SELECT chain, poolId, tokenIn, timestamp FROM swaps WHERE timestamp >= ? ORDER BY timestamp').all(since);

const st = fs.existsSync(PRICES_FILE) && fs.statSync(PRICES_FILE);
console.log(`\n=== swaps de los ultimos ${DAYS} dias: ${swaps.length} ===`);
console.log(`cache de precios: ${st ? `${(st.size / 1e6).toFixed(1)} MB, escrito hace ${ago(now - Math.floor(st.mtimeMs / 1000))}` : 'NO EXISTE'}`);
console.log(`COINGECKO_API_KEY: ${KEY ? `configurada (...${KEY.slice(-4)})` : 'AUSENTE — tier publico'}`);

// ── por dia: cuantos swaps se pueden valorar ─────────────────────────────────
const byDay = new Map();
for (const s of swaps) {
  const d = day(s.timestamp);
  const row = byDay.get(d) || { n: 0, priced: 0 };
  row.n++;
  if (priceAt(s.chain, s.tokenIn, s.timestamp) != null) row.priced++;
  byDay.set(d, row);
}
console.log('\n=== swaps con precio de entrada, por dia (sin precio = sin fee en el grafico) ===');
console.log('dia           swaps   con precio   sin precio');
for (const [d, r] of byDay) {
  const flag = r.priced === 0 ? '   <-- FEE REVENUE VACIO' : r.priced < r.n ? '   <-- parcial' : '';
  console.log(`${d}    ${String(r.n).padStart(5)}   ${String(r.priced).padStart(10)}   ${String(r.n - r.priced).padStart(10)}${flag}`);
}

// ── por token de entrada: estado de su serie ─────────────────────────────────
const cache = st ? JSON.parse(fs.readFileSync(PRICES_FILE, 'utf8')) : {};
const byTok = new Map();
for (const s of swaps) {
  const k = s.chain + ':' + String(s.tokenIn).toLowerCase();
  const row = byTok.get(k) || { n: 0, priced: 0, chain: s.chain, addr: String(s.tokenIn).toLowerCase() };
  row.n++;
  if (priceAt(s.chain, s.tokenIn, s.timestamp) != null) row.priced++;
  const p = pools[s.chain + ':' + s.poolId];
  if (p && !row.sym) row.sym = String(p.token0_address).toLowerCase() === row.addr ? p.token0_symbol : p.token1_symbol;
  byTok.set(k, row);
}
console.log('\n=== tokens de entrada (los que valoran las fees) ===');
console.log('token        chain      swaps  s/precio  id CoinGecko      ultimo punto       estado');
const rows = [...byTok.entries()].sort((a, b) => (b[1].n - b[1].priced) - (a[1].n - a[1].priced));
const broken = [];
for (const [k, r] of rows) {
  const e = cache[k] || {};
  const pts = e.points || [];
  const lastPt = pts.length ? Math.floor(pts[pts.length - 1][0] / 1000) : null;
  const state = e.unlisted ? 'UNLISTED en CoinGecko'
    : !pts.length ? 'SIN SERIE'
    : now - lastPt > 6 * 3600 ? `CONGELADA hace ${ago(now - lastPt)}${e.cgId ? '' : ' (sin id aun)'}`
    : !e.cgId ? 'al dia (id sin resolver)'
    : 'ok';
  if (!state.startsWith('ok') && !state.startsWith('al dia')) broken.push({ k, r, e });
  console.log(
    `${(r.sym || '?').slice(0, 11).padEnd(11)}  ${r.chain.padEnd(9)} ${String(r.n).padStart(6)}  ${String(r.n - r.priced).padStart(8)}  ` +
    `${(e.cgId || '—').slice(0, 16).padEnd(16)}  ${stamp(lastPt).padEnd(17)}  ${state}`
  );
}

// ── que contesta CoinGecko ahora mismo ───────────────────────────────────────
(async () => {
  const probe = async (label, url) => {
    try {
      const r = await fetch(url, { headers: HEADERS });
      const body = await r.text();
      console.log(`${label}: HTTP ${r.status}${r.status === 200 ? '' : '  ' + body.slice(0, 200)}`);
      return { status: r.status, body };
    } catch (e) {
      console.log(`${label}: fallo de red — ${e.message}`);
      return { status: 0, body: '' };
    }
  };

  console.log('\n=== CoinGecko ahora mismo ===');
  const ping = await probe('ping            ', `${CG}/ping`);

  const ids = [...new Set(rows.map(([k]) => cache[k] && cache[k].cgId).filter(Boolean))];
  // Con ids resueltos prueba los de verdad; sin ninguno, sondea el endpoint igualmente
  const probeIds = ids.length ? ids : ['binancecoin'];
  const spot = await probe('spot (simple)   ', `${CG}/simple/price?ids=${probeIds.join(',')}&vs_currencies=usd`);
  if (spot.status === 200) {
    console.log(`                  ${Object.keys(JSON.parse(spot.body)).length}/${probeIds.length} ids con precio`
              + `${ids.length ? '' : '  (sonda: aun no hay ids resueltos)'}`);
  }

  let hist = null;
  const t = broken.length ? broken[0].r : rows.length ? rows[0][1] : null;
  if (t) {
    const url = `${CG}/coins/${CG_PLATFORM[t.chain]}/contract/${t.addr}/market_chart/range`
              + `?vs_currency=usd&from=${now - 2 * 86400}&to=${now}`;
    hist = await probe(`historico ${(t.sym || '').slice(0, 6).padEnd(6)}`, url);
    if (hist.status === 200) {
      const p = (JSON.parse(hist.body).prices || []);
      console.log(`                  ${p.length} puntos, ultimo ${p.length ? stamp(p[p.length - 1][0] / 1000) : '—'}`);
    }
  }

  // progreso, para comparar entre ejecuciones
  const withId = rows.filter(([k]) => cache[k] && cache[k].cgId).length;
  const fresh = rows.filter(([k]) => {
    const pts = (cache[k] || {}).points || [];
    return pts.length && now - pts[pts.length - 1][0] / 1000 <= 6 * 3600;
  }).length;
  console.log(`\n=== progreso: ${withId}/${rows.length} ids resueltos · ${fresh}/${rows.length} series al dia ===`);

  console.log('\n=== veredicto ===');
  const rate429 = [ping, spot, hist].some(r => r && r.status === 429);
  if (rate429 && !KEY) {
    console.log('429 sin key: es el limite POR MINUTO del tier publico, que va por IP — este');
    console.log('diagnostico compite con el propio servidor, asi que un 429 aqui es normal y NO');
    console.log('prueba que haya cuota agotada. Solo hace que todo avance despacio.');
    console.log('-> con COINGECKO_API_KEY (demo, gratis): 30 llamadas/min y 10.000/mes, de sobra');
    console.log('   para el consumo actual (~100-150/dia). Vuelve a ponerla si /ping pasa con ella.');
  } else if (ping.status === 429) {
    console.log('429 hasta en /ping CON key: la cuota mensual (10.000, tier demo) esta agotada.');
    console.log('-> quita la key del .env para usar el tier publico hasta que resetee.');
  } else if (rate429) {
    console.log('/ping pasa pero las llamadas de precio dan 429: limite por minuto, no cuota.');
  } else if (broken.length) {
    console.log(`${broken.length} serie(s) sin refrescar y CoinGecko responde bien: el servidor`);
    console.log('aun esta resolviendo ids (3 por ciclo sin key, 5 con ella). Repite en unos minutos.');
  } else {
    console.log('Todo al dia: cada token de entrada tiene precio reciente.');
  }
})();
