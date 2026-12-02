//! Item names and exchange gold fees come from the community data exports at repoe-fork
//! (built from game data by that project; we never read the game files ourselves). Keyed by
//! metadata path, which is exactly what the Currency Exchange API uses.
//!
//! Gold fee: the `CurrencyExchange` table's `GoldPurchaseFee`, charged per unit of the item
//! you *receive* (Divine 800, Chaos 160, Exalted 120, Mirror 25000 — matches poe2db).
//! Category/SubCategory come from the same table (names from CurrencyExchangeCategories).
//!
//! Vendor gold: `GoldBaseTypePrices.Cost` per base type (BaseItemType = row index into
//! BaseItemTypes; 2315 rows, 580 of 687 exchange items). Divine/Exalted/Chaos are
//! all 273, keys / fragments / Sagas 20000, Omen of Bartering 970. A vendor pays **11% of Cost**
//! per unit, a stack its units × that (`query::VENDOR_SHARE`; readings in game: An Audience with the King sells for 2,200 (Cost 20,000), a stack of 20 Exalted Orbs for 600 (30 each, Cost 273)).
//! Stack size: base_items.json `properties.stack_size`.
//!
//! **Bundled copy** (`src-tauri/data/items-snapshot.json`): a fresh install whose network can't reach
//! repoe-fork (no names, no gold fees, so Market would find no Divine Orb and Spreads would drop every
//! market) starts from this copy of the same fields, written before the first download is tried; the download
//! replaces it as soon as it works. Regenerate it with `ledger items-snapshot src-tauri/data/items-snapshot.json`
//! before a release and on patch day.

use crate::db;
use anyhow::{Context, Result};
use rusqlite::{Connection, params};
use serde::Deserialize;
use std::collections::HashMap;

pub const BASE_ITEMS_URL: &str = "https://repoe-fork.github.io/poe2/base_items.json";
const DAT_CSV: &str = "https://raw.githubusercontent.com/repoe-fork/dat-export/develop/current/poe2/heuristics/csv";
pub const REFRESH_SECS: i64 = 7 * 86400;

#[derive(Deserialize)]
struct BaseItem {
    name: Option<String>,
    item_class: Option<String>,
    #[serde(default)]
    properties: Option<BaseProps>,
}

#[derive(Deserialize)]
struct BaseProps {
    stack_size: Option<i64>,
}

pub struct Downloads {
    pub base_items_json: String,
    pub base_item_types_csv: String,
    pub currency_exchange_csv: String,
    pub categories_csv: String,
    pub gold_prices_csv: String,
}

pub async fn download() -> Result<Downloads> {
    // Timeouts: a stalled response would otherwise hold the sync slot until a restart.
    let http = reqwest::Client::builder()
        .user_agent(crate::cx::user_agent())
        .connect_timeout(std::time::Duration::from_secs(10))
        .timeout(std::time::Duration::from_secs(120))
        .build()?;
    let get = |url: String| {
        let http = http.clone();
        async move { anyhow::Ok(http.get(url).send().await?.error_for_status()?.text().await?) }
    };
    // The same base list the Craft data caches: read from there while it's fresh, else downloaded and
    // cached there too.
    let base_items_json = match crate::craft::poe2db::fresh_base_items() {
        Some(b) => b,
        None => {
            let b = get(BASE_ITEMS_URL.to_owned()).await?;
            crate::craft::poe2db::keep_base_items(&b);
            b
        }
    };
    Ok(Downloads {
        base_items_json,
        base_item_types_csv: get(format!("{DAT_CSV}/BaseItemTypes.csv")).await?,
        currency_exchange_csv: get(format!("{DAT_CSV}/CurrencyExchange.csv")).await?,
        categories_csv: get(format!("{DAT_CSV}/CurrencyExchangeCategories.csv")).await?,
        gold_prices_csv: get(format!("{DAT_CSV}/GoldBaseTypePrices.csv")).await?,
    })
}

/// Per-item exchange data from the `CurrencyExchange` table.
#[derive(Debug, Clone, Default)]
pub struct ExchangeInfo {
    pub gold_fee: Option<i64>,
    pub category: Option<String>,
    pub subcategory: Option<String>,
}

fn rows(csv_text: &str, cols: &[&str]) -> Result<Vec<Vec<String>>> {
    let mut rd = csv::Reader::from_reader(csv_text.as_bytes());
    let h = rd.headers()?.clone();
    let idx: Vec<usize> = cols
        .iter()
        .map(|c| {
            h.iter()
                .position(|x| x == *c)
                .with_context(|| format!("missing column {c}"))
        })
        .collect::<Result<_>>()?;
    let mut out = Vec::new();
    for rec in rd.records() {
        let rec = rec?;
        out.push(idx.iter().map(|&i| rec.get(i).unwrap_or_default().to_owned()).collect());
    }
    Ok(out)
}

fn base_ids(d: &Downloads) -> Result<Vec<String>> {
    Ok(rows(&d.base_item_types_csv, &["Id"])?
        .into_iter()
        .map(|mut r| r.remove(0))
        .collect())
}

/// meta path -> vendor gold `Cost` from `GoldBaseTypePrices`.
pub fn parse_vendor_gold(d: &Downloads) -> Result<HashMap<String, i64>> {
    let ids = base_ids(d)?;
    let mut out = HashMap::new();
    for r in rows(&d.gold_prices_csv, &["BaseItemType", "Cost"])? {
        let (Some(meta), Ok(cost)) = (r[0].parse::<usize>().ok().and_then(|i| ids.get(i)), r[1].parse::<i64>()) else {
            continue;
        };
        out.insert(meta.clone(), cost);
    }
    Ok(out)
}

/// meta path -> exchange info. `CurrencyExchange.Item` is a row index into BaseItemTypes;
/// Category/SubCategory are row indexes into CurrencyExchangeCategories.
pub fn parse_exchange(d: &Downloads) -> Result<HashMap<String, ExchangeInfo>> {
    let ids = base_ids(d)?;
    let cats: Vec<String> = rows(&d.categories_csv, &["Name"])?
        .into_iter()
        .map(|mut r| r.remove(0))
        .collect();
    let cat = |v: &str| {
        v.parse::<usize>()
            .ok()
            .and_then(|i| cats.get(i))
            .filter(|s| !s.is_empty())
            .cloned()
    };
    let mut out = HashMap::new();
    for r in rows(
        &d.currency_exchange_csv,
        &["Item", "GoldPurchaseFee", "Category", "SubCategory"],
    )? {
        let Some(meta) = r[0].parse::<usize>().ok().and_then(|i| ids.get(i)) else {
            continue;
        };
        out.insert(
            meta.clone(),
            ExchangeInfo {
                gold_fee: r[1].parse().ok(),
                category: cat(&r[2]),
                subcategory: cat(&r[3]),
            },
        );
    }
    Ok(out)
}

pub fn needs_refresh(conn: &Connection) -> Result<bool> {
    needs_refresh_at(conn, crate::cx::now())
}

/// A failed refresh is retried after this long, not at every sync.
pub const RETRY_SECS: i64 = 6 * 3600;
/// ... unless the item data was never downloaded (at most the bundled copy): then after this long. Not at every
/// sync either: while a league's older hours are fetched, syncs follow each other 30 s apart.
pub const RETRY_NEVER_SECS: i64 = 10 * 60;

/// Seconds a failed refresh waits before the next try.
pub fn retry_secs(conn: &Connection) -> Result<i64> {
    Ok(if db::kv_get(conn, "base_items_fetched_at")?.is_some() {
        RETRY_SECS
    } else {
        RETRY_NEVER_SECS
    })
}

fn needs_refresh_at(conn: &Connection, now: i64) -> Result<bool> {
    let at = |k: &str| anyhow::Ok(db::kv_get(conn, k)?.and_then(|v| v.parse::<i64>().ok()));
    let due = at("base_items_fetched_at")?.is_none_or(|t| now - t > REFRESH_SECS);
    let wait = retry_secs(conn)?;
    Ok(due && at("base_items_failed_at")?.is_none_or(|t| now - t > wait))
}

/// Records a failed refresh (download or apply) and why, so the next attempt waits `retry_secs` and the data check
/// can say what went wrong.
pub fn note_failure(conn: &Connection, why: &str) -> Result<()> {
    db::kv_set(conn, "base_items_failed_at", &crate::cx::now().to_string())?;
    db::kv_set(conn, "base_items_error", why)
}

/// The bundled copy of the item data (see the module doc).
const SNAPSHOT: &str = include_str!("../data/items-snapshot.json");

#[derive(serde::Serialize, Deserialize)]
struct Snapshot {
    /// When it was made (unix seconds).
    made: i64,
    /// meta, name, item_class, stack_size, gold_fee, vendor_gold, category, subcategory
    #[allow(clippy::type_complexity)]
    items: Vec<(
        String,
        Option<String>,
        Option<String>,
        Option<i64>,
        Option<i64>,
        Option<i64>,
        Option<String>,
        Option<String>,
    )>,
}

/// The bundled copy's date (unix seconds) once it has been written to this DB.
pub fn snapshot_applied(conn: &Connection) -> Result<Option<i64>> {
    Ok(db::kv_get(conn, "base_items_snapshot")?.and_then(|v| v.parse().ok()))
}

/// Writes the bundled copy when the item data was never downloaded and the copy isn't in yet. Returns the rows
/// written (0: nothing to do).
pub fn apply_snapshot_if_needed(conn: &mut Connection) -> Result<usize> {
    if db::kv_get(conn, "base_items_fetched_at")?.is_some() || snapshot_applied(conn)?.is_some() {
        return Ok(0);
    }
    apply_snapshot(conn, SNAPSHOT)
}

fn apply_snapshot(conn: &mut Connection, text: &str) -> Result<usize> {
    let snap: Snapshot = serde_json::from_str(text).context("bundled item data")?;
    let tx = conn.transaction()?;
    {
        let mut st = tx.prepare(
            "INSERT INTO item (meta, name, item_class, stack_size, gold_fee, vendor_gold, category, subcategory)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(meta) DO UPDATE SET name = excluded.name, item_class = excluded.item_class,
                 stack_size = excluded.stack_size, gold_fee = excluded.gold_fee, vendor_gold = excluded.vendor_gold,
                 category = excluded.category, subcategory = excluded.subcategory",
        )?;
        for (meta, name, class, stack, fee, vendor, cat, sub) in &snap.items {
            st.execute(params![meta, name, class, stack, fee, vendor, cat, sub])?;
        }
    }
    db::kv_set(&tx, "base_items_snapshot", &snap.made.to_string())?;
    tx.commit()?;
    Ok(snap.items.len())
}

/// The bundled copy made from a download: every item with an exchange row (gold fee, category) or vendor gold,
/// with its name, class and stack size (`ledger items-snapshot`). Checked as `apply` checks a download.
pub fn snapshot_json(d: &Downloads) -> Result<String> {
    let items: HashMap<String, BaseItem> = serde_json::from_str(&d.base_items_json)?;
    let fees = parse_exchange(d)?;
    let vendor = parse_vendor_gold(d)?;
    anyhow::ensure!(
        fees.values().filter(|f| f.gold_fee.is_some()).count() >= 100,
        "exchange export looks wrong: only {} rows",
        fees.len()
    );
    anyhow::ensure!(
        vendor.len() >= 100,
        "vendor gold export looks wrong: only {} rows",
        vendor.len()
    );
    let mut metas: Vec<&String> = fees.keys().chain(vendor.keys()).collect();
    metas.sort();
    metas.dedup();
    let rows = metas
        .into_iter()
        .map(|m| {
            let it = items.get(m);
            let f = fees.get(m);
            (
                m.clone(),
                it.and_then(|i| i.name.clone()),
                it.and_then(|i| i.item_class.clone()),
                it.and_then(|i| i.properties.as_ref()).and_then(|p| p.stack_size),
                f.and_then(|f| f.gold_fee),
                vendor.get(m).copied(),
                f.and_then(|f| f.category.clone()),
                f.and_then(|f| f.subcategory.clone()),
            )
        })
        .collect();
    // One item per line: a regenerated copy diffs readably.
    let snap = Snapshot {
        made: crate::cx::now(),
        items: rows,
    };
    let mut out = format!("{{\"made\": {},\n\"items\": [\n", snap.made);
    for (i, r) in snap.items.iter().enumerate() {
        out.push_str(&serde_json::to_string(r)?);
        out.push_str(if i + 1 < snap.items.len() { ",\n" } else { "\n" });
    }
    out.push_str("]}\n");
    Ok(out)
}

/// Upserts names and gold fees for every base item. Returns (items, fees) written.
pub fn apply(conn: &mut Connection, d: &Downloads) -> Result<(usize, usize)> {
    let items: HashMap<String, BaseItem> = serde_json::from_str(&d.base_items_json)?;
    let fees = parse_exchange(d)?;
    if fees.values().filter(|f| f.gold_fee.is_some()).count() < 100 {
        anyhow::bail!("exchange export looks wrong: only {} rows", fees.len());
    }
    let vendor = parse_vendor_gold(d)?;
    if vendor.len() < 100 {
        anyhow::bail!("vendor gold export looks wrong: only {} rows", vendor.len());
    }
    let tx = conn.transaction()?;
    {
        let mut st = tx.prepare(
            "INSERT INTO item (meta, name, item_class, stack_size) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(meta) DO UPDATE SET name = excluded.name, item_class = excluded.item_class,
                 stack_size = excluded.stack_size",
        )?;
        for (meta, it) in &items {
            let stack = it.properties.as_ref().and_then(|p| p.stack_size);
            st.execute(params![meta, it.name, it.item_class, stack])?;
        }
        let mut st = tx.prepare(
            "INSERT INTO item (meta, vendor_gold) VALUES (?1, ?2)
             ON CONFLICT(meta) DO UPDATE SET vendor_gold = excluded.vendor_gold",
        )?;
        tx.execute("UPDATE item SET vendor_gold = NULL", [])?;
        for (meta, g) in &vendor {
            st.execute(params![meta, g])?;
        }
        let mut st = tx.prepare(
            "INSERT INTO item (meta, gold_fee, category, subcategory) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(meta) DO UPDATE SET gold_fee = excluded.gold_fee,
                 category = excluded.category, subcategory = excluded.subcategory",
        )?;
        for (meta, f) in &fees {
            st.execute(params![meta, f.gold_fee, f.category, f.subcategory])?;
        }
    }
    db::kv_set(&tx, "base_items_fetched_at", &crate::cx::now().to_string())?;
    tx.execute("DELETE FROM kv WHERE k = 'base_items_error'", [])?;
    tx.commit()?;
    Ok((items.len(), fees.len()))
}

/// Fallback display name: last path segment of the metadata id.
pub fn fallback_name(meta: &str) -> String {
    meta.rsplit('/').next().unwrap_or(meta).to_owned()
}
