pub mod characters;
mod commands;
pub mod craft;
pub mod cx;
pub mod db;
pub mod health;
pub mod ingest;
pub mod items;
pub mod netlog;
pub mod planner;
pub mod pob;
pub mod query;
pub mod spreads;
pub mod trade;
#[cfg(feature = "updater")]
pub mod updates;
pub mod valuation;

use commands::AppState;
use commands::market::spawn_auto_sync;
use rusqlite::Connection;
use serde::Serialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager};

pub const APP_ID: &str = "dev.local.wraeclast-ledger";

/// Shared by the GUI and the CLI: $WL_DB, else ~/.local/share/<APP_ID>/ledger.db
pub fn db_path() -> PathBuf {
    if let Ok(p) = std::env::var("WL_DB") {
        return PathBuf::from(p);
    }
    dirs::data_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(APP_ID)
        .join("ledger.db")
}

/// A folder of the app's data beside the database (`craft`, `trade`, `pob`, …); "" = the folder itself.
pub fn data_dir(sub: &str) -> PathBuf {
    db_path()
        .parent()
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
        .join(sub)
}

/// Looks up an item that has exchange markets by display name (case-insensitive) or meta path.
/// The markets are looked up per league (the keys lead with it), so a name that never traded doesn't
/// scan the table (< 1 ms, against 35–745 ms for a scan).
/// The price units (Divine / Exalted / Chaos Orb) are found by their meta path, so Market and the
/// charts work before any item names are stored (a fresh install that can't reach repoe-fork).
pub fn find_item(conn: &Connection, name: &str) -> anyhow::Result<Option<i64>> {
    use rusqlite::OptionalExtension;
    let unit = [
        ("divine orb", query::DIVINE),
        ("exalted orb", query::EXALTED),
        ("chaos orb", query::CHAOS),
    ];
    let name = unit
        .iter()
        .find(|(n, _)| name.trim().eq_ignore_ascii_case(n))
        .map_or(name, |(_, m)| *m);
    Ok(conn
        .query_row(
            "SELECT i.id FROM item i
             WHERE (lower(i.name) = lower(?1) OR i.meta = ?1)
               AND (EXISTS (SELECT 1 FROM league l JOIN cx_hour c ON c.league = l.id AND c.a = i.id)
                    OR EXISTS (SELECT 1 FROM league l JOIN cx_hour c ON c.league = l.id AND c.b = i.id))
             LIMIT 1",
            [name],
            |r| r.get(0),
        )
        .optional()?)
}

#[derive(Serialize)]
pub struct Spreads {
    pub latest: i64,
    /// Hours since the league's first stored hour, when it started inside the stored history
    /// (a new league); None for a league as old as the history.
    pub league_age_h: Option<i64>,
    /// Hours the ranges and ladders were read over (24, fewer in a league's first day).
    pub window_h: i64,
    pub ranges: Vec<spreads::ranges::RangeRow>,
    pub loops: Vec<spreads::loops::LoopRow>,
    pub names: HashMap<i64, String>,
    /// Divine value per item, for converting amounts.
    pub value_div: HashMap<i64, f64>,
    /// Exchange gold fee per unit received, for items in the results.
    pub gold_fee: HashMap<i64, i64>,
    /// Categories present in the results, for filtering.
    pub categories: Vec<String>,
    /// Price ladders keyed "a-b" (a < b) for every range market and loop leg.
    pub ladders: HashMap<String, spreads::ladder::Ladder>,
    /// Names of items traded in the window with a value but no gold fee (item data older than
    /// the items, e.g. a patch's new currency): every market with one is left out.
    pub fee_unknown: Vec<String>,
}

/// Everything the flip computations need for one league at its latest hour.
pub struct SpreadsContext {
    pub league: i64,
    pub latest: i64,
    pub vals: HashMap<i64, valuation::Val>,
    pub fees: HashMap<i64, i64>,
    pub categories: HashMap<i64, String>,
    pub core: Vec<i64>,
}

impl SpreadsContext {
    pub fn load(conn: &Connection, league: i64) -> anyhow::Result<Option<Self>> {
        let Some(latest) = query::latest_hour(conn, league)? else {
            return Ok(None);
        };
        let core = [query::DIVINE, query::EXALTED, query::CHAOS]
            .iter()
            .filter_map(|m| db::item_id(conn, m).ok().flatten())
            .collect();
        Ok(Some(Self {
            league,
            latest,
            vals: query::values_24h(conn, league, latest)?,
            fees: query::gold_fees(conn)?,
            categories: query::categories(conn)?,
            core,
        }))
    }

    pub fn econ(&self) -> spreads::Econ<'_> {
        spreads::Econ {
            fees: &self.fees,
            vals: &self.vals,
            categories: &self.categories,
            core: &self.core,
        }
    }
}

/// Window for the price ladders (volume reaching each price).
pub const LADDER_WINDOW_H: i64 = 24;

pub fn compute_spreads(conn: &Connection, league: i64) -> anyhow::Result<Option<Spreads>> {
    spreads::payload::compute_spreads_at(conn, league, None, &Default::default())
}

pub fn compute_flip_detail(
    conn: &Connection,
    league: i64,
    a: i64,
    b: i64,
) -> anyhow::Result<Option<spreads::detail::Detail>> {
    let Some(ctx) = SpreadsContext::load(conn, league)? else {
        return Ok(None);
    };
    let (a, b) = (a.min(b), a.max(b));
    let days = spreads::ranges::RangeParams::default().history_days;
    let hourly = spreads::load_hourly(conn, league, ctx.latest - days * spreads::DAY, ctx.latest, Some((a, b)))?;
    let Some(rows) = hourly.get(&(a, b)) else {
        return Ok(None);
    };
    Ok(spreads::detail::detail(rows, a, b, ctx.latest, days, &ctx.econ()))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut conn = db::open(&db_path()).expect("open database");
    // The bundled item data goes in at start, not only with a sync: auto-sync skips a DB whose prices are
    // current, so a copy updated from a build without it showed no names until the next hour's sync.
    if let Err(e) = items::apply_snapshot_if_needed(&mut conn) {
        eprintln!("bundled item data: {e:#}");
    }
    let db = Arc::new(Mutex::new(conn));
    let read = Arc::new(Mutex::new(db::open(&db_path()).expect("open database")));
    let syncing = Arc::new(Mutex::new(false));
    let (auto_db, auto_syncing) = (db.clone(), syncing.clone());
    let builder = tauri::Builder::default();
    #[cfg(feature = "updater")]
    let builder = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(updates::Pending::default());
    builder
        .plugin(tauri_plugin_opener::init())
        .manage(AppState { db, read, syncing })
        .setup(move |app| {
            // the bundled PoB and luajit (a resource; a build without the bundle has none)
            if let Ok(r) = app.path().resource_dir() {
                pob::use_bundle(r.join("pob"));
            }
            spawn_auto_sync(app.handle().clone(), auto_db, auto_syncing);
            let h = app.handle().clone();
            netlog::on_request(move || {
                let _ = h.emit("net-activity", ());
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            #[cfg(feature = "updater")]
            commands::app::update_status,
            #[cfg(feature = "updater")]
            commands::app::update_check,
            #[cfg(feature = "updater")]
            commands::app::update_install,
            commands::market::leagues,
            commands::app::health,
            commands::market::market,
            commands::market::gold,
            commands::market::quotes,
            commands::market::liquidity,
            commands::market::currency_markets,
            commands::market::series,
            commands::market::spreads,
            commands::market::flip_detail,
            commands::market::start_sync,
            commands::market::use_league,
            commands::market::league_ranges,
            commands::market::set_league_range,
            commands::trade::trade_limits,
            commands::app::net_usage,
            commands::trade::trade_data_status,
            commands::trade::trade_data_refresh,
            commands::trade::trade_items,
            commands::trade::trade_filter_defs,
            commands::trade::trade_stat_suggest,
            commands::trade::trade_search,
            commands::trade::trade_link,
            commands::trade::trade_fetch,
            commands::trade::trade_price_check,
            commands::pob::pob_status,
            commands::pob::pob_preview,
            commands::characters::characters_list,
            commands::characters::character_add,
            commands::characters::character_update,
            commands::characters::character_rename,
            commands::characters::character_set_dps_skill,
            commands::characters::character_delete,
            commands::characters::character_activate,
            commands::characters::character_set_tree,
            commands::characters::variant_save,
            commands::characters::variant_rename,
            commands::characters::variant_delete,
            commands::characters::character_apply_tree,
            commands::characters::character_copy_plan,
            commands::characters::character_stops,
            commands::characters::character_send,
            commands::characters::character_new_plan,
            commands::characters::character_set_level,
            commands::characters::character_equip,
            commands::characters::character_reset_slot,
            commands::characters::plan_archetypes,
            commands::pob::pob_score,
            commands::pob::trade_find_best,
            commands::pob::pob_gems,
            commands::characters::character_update_check,
            commands::tree::tree_data,
            commands::tree::tree_optimise,
            commands::tree::tree_skills,
            commands::tree::tree_stop,
            commands::tree::planner_build,
            commands::tree::planner_dir,
            commands::tree::planner_send,
            commands::craft::craft_status,
            commands::craft::craft_refresh,
            commands::craft::craft_coe_status,
            commands::craft::craft_coe_refresh,
            commands::craft::craft_bases,
            commands::craft::craft_pool,
            commands::craft::craft_search_data,
            commands::craft::craft_import,
            commands::craft::craft_trade_goal,
            commands::craft::craft_solve,
            commands::craft::craft_solve_stop,
            commands::craft::craft_plan_query,
            commands::craft::craft_solve_save,
            commands::craft::craft_solves,
            commands::craft::craft_solve_open,
            commands::craft::craft_solve_meta,
            commands::craft::craft_solve_rename,
            commands::craft::craft_solve_delete,
            commands::trade::exchange_icons
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
