//! SQLite storage. One row per (league, pair, hour) from GGG's Currency Exchange digests.
//! Pairs are stored normalised so that item id `a < b`; the raw API pair order is arbitrary.

use anyhow::Result;
use rusqlite::{Connection, OptionalExtension, params};
use std::collections::HashMap;
use std::path::Path;

pub(crate) const SCHEMA: &str = r#"
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
-- The WAL shrinks back after a checkpoint instead of staying at its high-water mark, and reads map
-- the file (14-day scan 35 → 27 ms, 24 h aggregate 25 → 18 ms).
PRAGMA journal_size_limit = 8388608;
PRAGMA mmap_size = 268435456;
CREATE TABLE IF NOT EXISTS item (
    id         INTEGER PRIMARY KEY,
    meta       TEXT NOT NULL UNIQUE,      -- e.g. Metadata/Items/Currency/CurrencyModValues
    name       TEXT,                      -- from repoe-fork base_items.json; NULL if unknown
    item_class TEXT,
    gold_fee   INTEGER,                   -- exchange GoldPurchaseFee per unit bought; NULL if unknown
    category   TEXT,                      -- exchange category, e.g. "Essences"
    subcategory TEXT,                     -- e.g. "Greater Essences"
    vendor_gold INTEGER,                  -- GoldBaseTypePrices.Cost; NULL if none (see items.rs)
    stack_size INTEGER                    -- max stack size from base_items.json; NULL if unstackable
);
CREATE TABLE IF NOT EXISTS league (
    id   INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE
);
-- Hourly digest per market pair. Ratios are the raw "a:b" dictionaries from the API.
CREATE TABLE IF NOT EXISTS cx_hour (
    league     INTEGER NOT NULL,
    a          INTEGER NOT NULL,
    b          INTEGER NOT NULL,
    hour       INTEGER NOT NULL,           -- unix seconds, start of the digested hour
    vol_a      INTEGER NOT NULL,
    vol_b      INTEGER NOT NULL,
    lo_stock_a INTEGER NOT NULL,
    lo_stock_b INTEGER NOT NULL,
    hi_stock_a INTEGER NOT NULL,
    hi_stock_b INTEGER NOT NULL,
    lr_a       INTEGER NOT NULL,
    lr_b       INTEGER NOT NULL,
    hr_a       INTEGER NOT NULL,
    hr_b       INTEGER NOT NULL,
    PRIMARY KEY (league, a, b, hour)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS cx_hour_by_hour ON cx_hour (league, hour);
-- An item's markets where it is the `b` side (the primary key finds the `a` side); the Market
-- chart's bridge lookup (query::series_implied). ~13% of the table's size.
CREATE INDEX IF NOT EXISTS cx_hour_by_b ON cx_hour (league, b, hour);
-- Which hourly digests have been fetched (an hour can legitimately have zero markets).
CREATE TABLE IF NOT EXISTS ingest_hour (
    hour       INTEGER PRIMARY KEY,
    markets    INTEGER NOT NULL,
    fetched_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
"#;

pub fn open(path: &Path) -> Result<Connection> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let conn = Connection::open(path)?;
    conn.execute_batch(SCHEMA)?;
    migrate(&conn)?;
    // Drop the removed order journal's tables from databases that have them.
    conn.execute_batch("DROP TABLE IF EXISTS journal_leg; DROP TABLE IF EXISTS journal_entry;")?;
    Ok(conn)
}

/// Additive migrations for databases created by older builds.
fn migrate(conn: &Connection) -> Result<()> {
    let has = |table: &str, col: &str| -> Result<bool> {
        let mut st = conn.prepare(&format!("PRAGMA table_info({table})"))?;
        let cols = st
            .query_map([], |r| r.get::<_, String>(1))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(cols.iter().any(|c| c == col))
    };
    let mut refresh = false;
    for (col, ty) in [
        ("gold_fee", "INTEGER"),
        ("category", "TEXT"),
        ("subcategory", "TEXT"),
        ("vendor_gold", "INTEGER"),
        ("stack_size", "INTEGER"),
    ] {
        if !has("item", col)? {
            conn.execute_batch(&format!("ALTER TABLE item ADD COLUMN {col} {ty}"))?;
            refresh = true;
        }
    }
    // Crafting tables from an earlier build.
    conn.execute_batch("DROP TABLE IF EXISTS base_info; DROP TABLE IF EXISTS pdb_pool;")?;
    if refresh {
        // Force a data refresh so the new columns get filled in.
        conn.execute("DELETE FROM kv WHERE k = 'base_items_fetched_at'", [])?;
    }
    Ok(())
}

/// Caches meta-path -> id and league-name -> id lookups for bulk inserts.
#[derive(Default)]
pub struct Ids {
    items: HashMap<String, i64>,
    leagues: HashMap<String, i64>,
}

impl Ids {
    pub fn item(&mut self, conn: &Connection, meta: &str) -> Result<i64> {
        if let Some(&id) = self.items.get(meta) {
            return Ok(id);
        }
        conn.execute("INSERT OR IGNORE INTO item (meta) VALUES (?1)", [meta])?;
        let id = conn.query_row("SELECT id FROM item WHERE meta = ?1", [meta], |r| r.get(0))?;
        self.items.insert(meta.to_owned(), id);
        Ok(id)
    }

    pub fn league(&mut self, conn: &Connection, name: &str) -> Result<i64> {
        if let Some(&id) = self.leagues.get(name) {
            return Ok(id);
        }
        conn.execute("INSERT OR IGNORE INTO league (name) VALUES (?1)", [name])?;
        let id = conn.query_row("SELECT id FROM league WHERE name = ?1", [name], |r| r.get(0))?;
        self.leagues.insert(name.to_owned(), id);
        Ok(id)
    }
}

pub fn league_id(conn: &Connection, name: &str) -> Result<Option<i64>> {
    Ok(conn
        .query_row("SELECT id FROM league WHERE name = ?1", [name], |r| r.get(0))
        .optional()?)
}

pub fn item_id(conn: &Connection, meta: &str) -> Result<Option<i64>> {
    Ok(conn
        .query_row("SELECT id FROM item WHERE meta = ?1", [meta], |r| r.get(0))
        .optional()?)
}

pub fn kv_get(conn: &Connection, k: &str) -> Result<Option<String>> {
    Ok(conn
        .query_row("SELECT v FROM kv WHERE k = ?1", [k], |r| r.get(0))
        .optional()?)
}

pub fn kv_set(conn: &Connection, k: &str, v: &str) -> Result<()> {
    conn.execute(
        "INSERT INTO kv (k, v) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
        params![k, v],
    )?;
    Ok(())
}

pub fn fetched_hours(conn: &Connection, from: i64, to: i64) -> Result<std::collections::HashSet<i64>> {
    let mut st = conn.prepare("SELECT hour FROM ingest_hour WHERE hour BETWEEN ?1 AND ?2")?;
    let rows = st.query_map([from, to], |r| r.get(0))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}
