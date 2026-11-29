// db.cjs — SQLite initialization and helpers (better-sqlite3, synchronous)
'use strict';

const Database = require('better-sqlite3');
const path = require('path');

const DB_PATH = path.join(__dirname, 'bvcc_indexer.db');
const db = new Database(DB_PATH);

// Enable WAL for better concurrent read performance
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// Create tables — chain column added for multi-chain support
db.exec(`
  CREATE TABLE IF NOT EXISTS pools (
    chain TEXT NOT NULL,
    poolId TEXT NOT NULL,
    token0_address TEXT,
    token0_symbol TEXT,
    token0_decimals INTEGER,
    token1_address TEXT,
    token1_symbol TEXT,
    token1_decimals INTEGER,
    discovered_at INTEGER,
    PRIMARY KEY (chain, poolId)
  );

  CREATE TABLE IF NOT EXISTS swaps (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chain TEXT NOT NULL,
    txHash TEXT NOT NULL,
    block INTEGER,
    timestamp INTEGER,
    poolId TEXT,
    fromAddress TEXT,
    tokenIn TEXT,
    tokenOut TEXT,
    amountIn TEXT,
    amountOut TEXT,
    price REAL,
    liquidity TEXT,
    tick INTEGER,
    feeApplied INTEGER,
    baseFee INTEGER,
    finalFee INTEGER,
    chainFee INTEGER,
    gasLevel TEXT,
    penaltyApplied INTEGER,
    strategy TEXT,
    UNIQUE (chain, txHash, poolId)
  );

  CREATE TABLE IF NOT EXISTS indexer_state (
    key TEXT PRIMARY KEY,
    value TEXT
  );

  CREATE TABLE IF NOT EXISTS positions (
    chain      TEXT    NOT NULL,
    poolId     TEXT    NOT NULL,
    owner      TEXT    NOT NULL,
    tickLower  INTEGER NOT NULL,
    tickUpper  INTEGER NOT NULL,
    liquidity  TEXT    NOT NULL,
    salt       TEXT    NOT NULL,
    UNIQUE(chain, poolId, owner, tickLower, tickUpper, salt)
  );
`);

// Migration: if swaps table was created with old UNIQUE(chain, txHash),
// recreate it with UNIQUE(chain, txHash, poolId) so multi-pool transactions
// (same txHash, different poolId) can each have their own row.
{
  const schemaSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='swaps'").get()?.sql || '';
  const hasOldConstraint = /UNIQUE\s*\(\s*chain\s*,\s*txHash\s*\)/.test(schemaSql);
  if (hasOldConstraint) {
    console.log('[db] Migrating swaps table: UNIQUE(chain,txHash) → UNIQUE(chain,txHash,poolId)');
    db.exec(`
      CREATE TABLE swaps_v2 (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chain TEXT NOT NULL,
        txHash TEXT NOT NULL,
        block INTEGER,
        timestamp INTEGER,
        poolId TEXT,
        fromAddress TEXT,
        tokenIn TEXT,
        tokenOut TEXT,
        amountIn TEXT,
        amountOut TEXT,
        price REAL,
        liquidity TEXT,
        tick INTEGER,
        feeApplied INTEGER,
        baseFee INTEGER,
        finalFee INTEGER,
        gasLevel TEXT,
        penaltyApplied INTEGER,
        strategy TEXT,
        UNIQUE (chain, txHash, poolId)
      );
      INSERT OR IGNORE INTO swaps_v2
        SELECT id,chain,txHash,block,timestamp,poolId,fromAddress,tokenIn,tokenOut,
               amountIn,amountOut,price,liquidity,tick,feeApplied,
               baseFee,finalFee,gasLevel,penaltyApplied,strategy
        FROM swaps;
      DROP TABLE swaps;
      ALTER TABLE swaps_v2 RENAME TO swaps;
    `);
    console.log('[db] Migration complete.');
  }
}

// Migration: add chainFee (the fee actually charged on-chain, from the Swap event's
// own `fee` field) to pre-existing swaps tables. Lets the dashboard tell whether a
// pool's dynamic fee is really being applied by comparing chainFee vs finalFee
// (the hook's computed fee) — they only match on pools initialized with the dynamic
// fee flag; on static-fee pools the hook's number is cosmetic and chainFee stays at
// the pool's fixed tier regardless. See BVCC pool 0x83fdf8b0... (static 500, hook
// computes 250) vs 0x3237341f... (dynamic, hook and chain both land on 250).
{
  const cols = db.prepare("PRAGMA table_info(swaps)").all().map(c => c.name);
  if (!cols.includes('chainFee')) {
    console.log('[db] Migrating swaps table: adding chainFee column');
    db.exec('ALTER TABLE swaps ADD COLUMN chainFee INTEGER');
  }
}

// Migration: hook version per pool and swap (v4.3 or v5), plus the v5-only fee split.
// Every row indexed before v5 existed belongs to the v4.3 hooks, hence the default.
// lpFee = what the LPs keep (the fee the PoolManager charges); hookFeePpm = hook fee on top.
{
  const poolCols = db.prepare("PRAGMA table_info(pools)").all().map(c => c.name);
  if (!poolCols.includes('hook_version')) {
    console.log('[db] Migrating pools table: adding hook_version column');
    db.exec("ALTER TABLE pools ADD COLUMN hook_version TEXT NOT NULL DEFAULT 'v4.3'");
  }
  const swapCols = db.prepare("PRAGMA table_info(swaps)").all().map(c => c.name);
  if (!swapCols.includes('hook_version')) {
    console.log('[db] Migrating swaps table: adding hook_version, lpFee, hookFeePpm columns');
    db.exec("ALTER TABLE swaps ADD COLUMN hook_version TEXT NOT NULL DEFAULT 'v4.3'");
    db.exec('ALTER TABLE swaps ADD COLUMN lpFee INTEGER');
    db.exec('ALTER TABLE swaps ADD COLUMN hookFeePpm INTEGER');
  }
}

// v5 reversal penalty per swap (0 = none), and per-pool v5 state rebuilt from the hook's own
// events: operator, launch-fee window, base fee (current and scheduled), emergency mode.
{
  const swapCols = db.prepare("PRAGMA table_info(swaps)").all().map(c => c.name);
  if (!swapCols.includes('reversalFee')) {
    console.log('[db] Migrating swaps table: adding reversalFee, reversalTicks columns');
    db.exec('ALTER TABLE swaps ADD COLUMN reversalFee INTEGER');
    db.exec('ALTER TABLE swaps ADD COLUMN reversalTicks INTEGER');
  }
}
db.exec(`
  CREATE TABLE IF NOT EXISTS pool_meta (
    chain              TEXT NOT NULL,
    poolId             TEXT NOT NULL,
    created_block      INTEGER,
    created_ts         INTEGER,
    operator           TEXT,
    pending_operator   TEXT,
    launch_ends_at     INTEGER,
    base_fee           INTEGER,
    pending_base_fee   INTEGER,
    pending_effective  INTEGER,
    pending_by_admin   INTEGER,
    emergency          INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (chain, poolId)
  );
`);

/** Apply a partial update to a pool's v5 state, creating the row if needed. */
function upsertPoolMeta(chain, poolId, fields) {
  db.prepare('INSERT OR IGNORE INTO pool_meta (chain, poolId) VALUES (?, ?)').run(chain, poolId);
  const keys = Object.keys(fields);
  if (!keys.length) return;
  db.prepare(`UPDATE pool_meta SET ${keys.map(k => `${k} = @${k}`).join(', ')} WHERE chain = @chain AND poolId = @poolId`)
    .run({ ...fields, chain, poolId });
}

// Prepared statements
const stmts = {
  getState:   db.prepare('SELECT value FROM indexer_state WHERE key = ?'),
  setState:   db.prepare('INSERT OR REPLACE INTO indexer_state (key, value) VALUES (?, ?)'),
  getPool:    db.prepare('SELECT * FROM pools WHERE chain = ? AND poolId = ?'),
  insertPool: db.prepare(`
    INSERT OR IGNORE INTO pools
      (chain, poolId, token0_address, token0_symbol, token0_decimals,
       token1_address, token1_symbol, token1_decimals, discovered_at, hook_version)
    VALUES
      (@chain, @poolId, @token0_address, @token0_symbol, @token0_decimals,
       @token1_address, @token1_symbol, @token1_decimals, @discovered_at, @hook_version)
  `),
  insertSwap: db.prepare(`
    INSERT OR IGNORE INTO swaps
      (chain, txHash, block, timestamp, poolId, fromAddress, tokenIn, tokenOut,
       amountIn, amountOut, price, liquidity, tick, feeApplied,
       baseFee, finalFee, chainFee, gasLevel, penaltyApplied, strategy,
       hook_version, lpFee, hookFeePpm, reversalFee, reversalTicks)
    VALUES
      (@chain, @txHash, @block, @timestamp, @poolId, @fromAddress, @tokenIn, @tokenOut,
       @amountIn, @amountOut, @price, @liquidity, @tick, @feeApplied,
       @baseFee, @finalFee, @chainFee, @gasLevel, @penaltyApplied, @strategy,
       @hook_version, @lpFee, @hookFeePpm, @reversalFee, @reversalTicks)
  `)
};

function getState(key)         { const r = stmts.getState.get(key); return r ? r.value : null; }
function setState(key, value)  { stmts.setState.run(key, String(value)); }
function poolExists(chain, poolId) { return !!stmts.getPool.get(chain, poolId); }
function insertPool(pool)      { stmts.insertPool.run({ hook_version: 'v4.3', ...pool }); }
function insertSwap(swap)      { stmts.insertSwap.run({ hook_version: 'v4.3', lpFee: null, hookFeePpm: null, reversalFee: null, reversalTicks: null, ...swap }); }

const _getPos = db.prepare('SELECT liquidity FROM positions WHERE chain=? AND poolId=? AND owner=? AND tickLower=? AND tickUpper=? AND salt=?');
const _upsPos = db.prepare('INSERT INTO positions (chain,poolId,owner,tickLower,tickUpper,liquidity,salt) VALUES (?,?,?,?,?,?,?) ON CONFLICT(chain,poolId,owner,tickLower,tickUpper,salt) DO UPDATE SET liquidity=excluded.liquidity');
const _delPos = db.prepare('DELETE FROM positions WHERE chain=? AND poolId=? AND owner=? AND tickLower=? AND tickUpper=? AND salt=?');
const _allPos = db.prepare('SELECT * FROM positions WHERE chain=? AND poolId=?');

function applyLiquidityDelta(chain, poolId, owner, tickLower, tickUpper, salt, liquidityDelta) {
  const row  = _getPos.get(chain, poolId, owner, tickLower, tickUpper, salt);
  const cur  = BigInt(row?.liquidity ?? '0');
  const newL = cur + BigInt(liquidityDelta);
  if (newL <= 0n) {
    _delPos.run(chain, poolId, owner, tickLower, tickUpper, salt);
  } else {
    _upsPos.run(chain, poolId, owner, tickLower, tickUpper, newL.toString(), salt);
  }
}

function getPositions(chain, poolId) { return _allPos.all(chain, poolId); }

module.exports = { db, getState, setState, poolExists, insertPool, insertSwap, applyLiquidityDelta, getPositions, upsertPoolMeta };
