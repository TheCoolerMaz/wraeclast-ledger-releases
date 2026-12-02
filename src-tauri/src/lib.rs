pub mod craft;
pub mod cx;
pub mod db;
pub mod flips;
pub mod health;
pub mod ingest;
pub mod netlog;
pub mod items;
pub mod characters;
pub mod planner;
pub mod pob;
pub mod query;
pub mod trade;
#[cfg(feature = "updater")]
pub mod updates;
pub mod valuation;

use rusqlite::Connection;
use serde::Serialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager, State};

pub const APP_ID: &str = "dev.local.wraeclast-ledger";

/// Shared by the GUI and the CLI: $WL_DB, else ~/.local/share/<APP_ID>/ledger.db
pub fn db_path() -> PathBuf {
    if let Ok(p) = std::env::var("WL_DB") {
        return PathBuf::from(p);
    }
    dirs::data_dir().unwrap_or_else(|| PathBuf::from(".")).join(APP_ID).join("ledger.db")
}

/// A folder of the app's data beside the database (`craft`, `trade`, `pob`, …); "" = the folder itself.
pub fn data_dir(sub: &str) -> PathBuf {
    db_path().parent().map(PathBuf::from).unwrap_or_else(|| PathBuf::from(".")).join(sub)
}

/// Looks up an item that has exchange markets by display name (case-insensitive) or meta path.
/// The markets are looked up per league (the keys lead with it), so a name that never traded doesn't
/// scan the table (< 1 ms, against 35–745 ms for a scan).
/// The price units (Divine / Exalted / Chaos Orb) are found by their meta path, so Market and the
/// charts work before any item names are stored (a fresh install that can't reach repoe-fork).
pub fn find_item(conn: &Connection, name: &str) -> anyhow::Result<Option<i64>> {
    use rusqlite::OptionalExtension;
    let unit = [("divine orb", query::DIVINE), ("exalted orb", query::EXALTED), ("chaos orb", query::CHAOS)];
    let name = unit.iter().find(|(n, _)| name.trim().eq_ignore_ascii_case(n)).map_or(name, |(_, m)| *m);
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
pub struct Flips {
    pub latest: i64,
    /// Hours since the league's first stored hour, when it started inside the stored history
    /// (a new league); None for a league as old as the history.
    pub league_age_h: Option<i64>,
    /// Hours the ranges and ladders were read over (24, fewer in a league's first day).
    pub window_h: i64,
    pub ranges: Vec<flips::ranges::RangeRow>,
    pub loops: Vec<flips::loops::LoopRow>,
    pub names: HashMap<i64, String>,
    /// Divine value per item, for converting amounts.
    pub value_div: HashMap<i64, f64>,
    /// Exchange gold fee per unit received, for items in the results.
    pub gold_fee: HashMap<i64, i64>,
    /// Categories present in the results, for filtering.
    pub categories: Vec<String>,
    /// Price ladders keyed "a-b" (a < b) for every range market and loop leg.
    pub ladders: HashMap<String, flips::ladder::Ladder>,
    /// Names of items traded in the window with a value but no gold fee (item data older than
    /// the items, e.g. a patch's new currency): every market with one is left out.
    pub fee_unknown: Vec<String>,
}

/// Everything the flip computations need for one league at its latest hour.
pub struct FlipContext {
    pub league: i64,
    pub latest: i64,
    pub vals: HashMap<i64, valuation::Val>,
    pub fees: HashMap<i64, i64>,
    pub categories: HashMap<i64, String>,
    pub core: Vec<i64>,
}

impl FlipContext {
    pub fn load(conn: &Connection, league: i64) -> anyhow::Result<Option<Self>> {
        let Some(latest) = query::latest_hour(conn, league)? else { return Ok(None) };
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

    pub fn econ(&self) -> flips::Econ<'_> {
        flips::Econ { fees: &self.fees, vals: &self.vals, categories: &self.categories, core: &self.core }
    }
}

/// Window for the price ladders (volume reaching each price).
pub const LADDER_WINDOW_H: i64 = 24;

pub fn compute_flips(conn: &Connection, league: i64) -> anyhow::Result<Option<Flips>> {
    flips::payload::compute_flips_at(conn, league, None, &Default::default())
}

pub fn compute_flip_detail(conn: &Connection, league: i64, a: i64, b: i64) -> anyhow::Result<Option<flips::detail::Detail>> {
    let Some(ctx) = FlipContext::load(conn, league)? else { return Ok(None) };
    let (a, b) = (a.min(b), a.max(b));
    let days = flips::ranges::RangeParams::default().history_days;
    let hourly = flips::load_hourly(conn, league, ctx.latest - days * flips::DAY, ctx.latest, Some((a, b)))?;
    let Some(rows) = hourly.get(&(a, b)) else { return Ok(None) };
    Ok(flips::detail::detail(rows, a, b, ctx.latest, days, &ctx.econ()))
}

struct AppState {
    /// The sync's connection (it writes the hours).
    db: Arc<Mutex<Connection>>,
    /// Every command's reads: a second connection on the same file (WAL), so a sync storing hours and
    /// a tab computing its results don't wait for each other.
    read: Arc<Mutex<Connection>>,
    syncing: Arc<Mutex<bool>>,
}

type CmdResult<T> = Result<T, String>;

/// Results that change only with a new hour of data or a sync's item refresh (names, gold fees,
/// categories), which take Flips ~200 ms and Gold / Market ~50 ms to compute on each visit to their tab.
/// Kept per key with the league's newest hour;
/// a different hour recomputes, and every sync's end clears them. Another process writing the DB
/// (a CLI sync) is seen through the newest hour; its item refresh alone isn't (next hour, or restart).
struct HourCache(Mutex<HashMap<String, (i64, Arc<dyn std::any::Any + Send + Sync>)>>);

static HOUR_CACHE: std::sync::LazyLock<HourCache> = std::sync::LazyLock::new(|| HourCache(Mutex::new(HashMap::new())));

/// True while a sync runs: it stores the newest hour first and backfills older ones after, so the
/// newest hour doesn't change while the results do (a first run's mid-sync result, 1 of 24 hours,
/// would be served until the sync ended). Nothing is cached then.
static SYNC_RUNNING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

impl HourCache {
    fn get_or<T: Send + Sync + 'static>(&self, key: String, latest: i64, f: impl FnOnce() -> CmdResult<T>) -> CmdResult<Arc<T>> {
        if SYNC_RUNNING.load(std::sync::atomic::Ordering::SeqCst) {
            return Ok(Arc::new(f()?));
        }
        if let Some((h, v)) = self.0.lock().map_err(err)?.get(&key)
            && *h == latest
            && let Ok(v) = v.clone().downcast::<T>()
        {
            return Ok(v);
        }
        let v = Arc::new(f()?);
        self.0.lock().map_err(err)?.insert(key, (latest, v.clone()));
        Ok(v)
    }

    fn clear(&self) {
        if let Ok(mut m) = self.0.lock() {
            m.clear();
        }
    }
}

fn err(e: impl std::fmt::Display) -> String {
    format!("{e:#}")
}

fn ids(c: &Connection, league: &str, item: &str) -> CmdResult<Option<(i64, i64)>> {
    Ok(db::league_id(c, league).map_err(err)?.zip(find_item(c, item).map_err(err)?))
}

/// Data health (`health::report`): every source's age and completeness. Local only.
#[tauri::command(async)]
fn health(state: State<'_, AppState>, league: Option<String>) -> CmdResult<health::Health> {
    let c = state.read.lock().map_err(err)?;
    health::report(&c, league.as_deref().filter(|l| !l.is_empty())).map_err(err)
}

#[tauri::command(async)]
fn leagues(state: State<'_, AppState>) -> CmdResult<Vec<query::LeagueInfo>> {
    let c = state.read.lock().map_err(err)?;
    query::leagues(&c).map_err(err)
}

#[tauri::command(async)]
fn market(state: State<'_, AppState>, league: String, unit: String) -> CmdResult<Arc<Vec<query::MarketRow>>> {
    let c = state.read.lock().map_err(err)?;
    let Some((l, u)) = ids(&c, &league, &unit)? else { return Ok(Arc::default()) };
    let Some(latest) = query::latest_hour(&c, l).map_err(err)? else { return Ok(Arc::default()) };
    HOUR_CACHE.get_or(format!("market {l} {u}"), latest, || query::market(&c, l, u, latest).map_err(err))
}

#[tauri::command(async)]
fn gold(state: State<'_, AppState>, league: String) -> CmdResult<Arc<Vec<query::GoldRow>>> {
    let c = state.read.lock().map_err(err)?;
    let Some(l) = db::league_id(&c, &league).map_err(err)? else { return Ok(Arc::default()) };
    let Some(latest) = query::latest_hour(&c, l).map_err(err)? else { return Ok(Arc::default()) };
    HOUR_CACHE.get_or(format!("gold {l}"), latest, || query::gold(&c, l, latest).map_err(err))
}

#[tauri::command(async)]
fn currency_markets(state: State<'_, AppState>, league: String) -> CmdResult<Arc<Vec<query::ItemMarkets>>> {
    let c = state.read.lock().map_err(err)?;
    let Some(l) = db::league_id(&c, &league).map_err(err)? else { return Ok(Arc::default()) };
    let Some(latest) = query::latest_hour(&c, l).map_err(err)? else { return Ok(Arc::default()) };
    HOUR_CACHE.get_or(format!("currency_markets {l}"), latest, || query::currency_markets(&c, l, latest).map_err(err))
}

#[tauri::command(async)]
fn quotes(state: State<'_, AppState>, league: String) -> CmdResult<Vec<query::QuoteRow>> {
    let c = state.read.lock().map_err(err)?;
    let Some(l) = db::league_id(&c, &league).map_err(err)? else { return Ok(vec![]) };
    let Some(latest) = query::latest_hour(&c, l).map_err(err)? else { return Ok(vec![]) };
    query::quotes(&c, l, latest).map_err(err)
}

#[tauri::command(async)]
fn liquidity(state: State<'_, AppState>, league: String) -> CmdResult<Arc<Vec<query::Liquidity>>> {
    let c = state.read.lock().map_err(err)?;
    let Some(l) = db::league_id(&c, &league).map_err(err)? else { return Ok(Arc::default()) };
    let Some(latest) = query::latest_hour(&c, l).map_err(err)? else { return Ok(Arc::default()) };
    HOUR_CACHE.get_or(format!("liquidity {l}"), latest, || query::liquidity(&c, l, latest, query::LIQUIDITY_DAYS).map_err(err))
}

#[tauri::command(async)]
fn series(
    state: State<'_, AppState>,
    league: String,
    item: i64,
    quote: String,
    from: i64,
    to: i64,
) -> CmdResult<query::Series> {
    let c = state.read.lock().map_err(err)?;
    let Some((l, q)) = ids(&c, &league, &quote)? else {
        return Ok(query::Series { points: vec![], via: None });
    };
    query::series_implied(&c, l, item, q, from, to).map_err(err)
}

#[tauri::command(async)]
fn flips(state: State<'_, AppState>, league: String) -> CmdResult<Arc<Option<Flips>>> {
    let c = state.read.lock().map_err(err)?;
    let Some(l) = db::league_id(&c, &league).map_err(err)? else { return Ok(Arc::new(None)) };
    let Some(latest) = query::latest_hour(&c, l).map_err(err)? else { return Ok(Arc::new(None)) };
    HOUR_CACHE.get_or(format!("flips {l}"), latest, || compute_flips(&c, l).map_err(err))
}

#[tauri::command(async)]
fn flip_detail(state: State<'_, AppState>, league: String, a: i64, b: i64) -> CmdResult<Option<flips::detail::Detail>> {
    let c = state.read.lock().map_err(err)?;
    let Some(l) = db::league_id(&c, &league).map_err(err)? else { return Ok(None) };
    compute_flip_detail(&c, l, a, b).map_err(err)
}

// ---- Trade site (see trade/mod.rs for the rules). Every command below runs only
// because the user clicked something; nothing calls them on a timer.

#[derive(Serialize)]
pub struct TradeDataStatus {
    /// Age in seconds of each cached static file; None = not downloaded.
    pub items_age_s: Option<u64>,
    pub static_age_s: Option<u64>,
    pub stats_age_s: Option<u64>,
    pub filters_age_s: Option<u64>,
    pub refresh_after_s: u64,
}

fn trade_data_status_now() -> TradeDataStatus {
    use trade::static_data::{Kind, REFRESH, age};
    let a = |k| age(k).map(|d| d.as_secs());
    TradeDataStatus {
        items_age_s: a(Kind::Items),
        static_age_s: a(Kind::Static),
        stats_age_s: a(Kind::Stats),
        filters_age_s: a(Kind::Filters),
        refresh_after_s: REFRESH.as_secs(),
    }
}

#[derive(Serialize)]
pub struct TradeSearchOut {
    pub query_id: String,
    pub total: u64,
    pub inexact: bool,
    pub cached: bool,
    pub complexity: Option<u32>,
    /// Result ids, cheapest first (≤ 100; fetched 10 at a time by the UI).
    pub ids: Vec<String>,
    /// What the search box resolved to.
    pub name: Option<String>,
    #[serde(rename = "type")]
    pub type_: Option<String>,
    /// Short description of the filters sent.
    pub summary: String,
}

#[tauri::command]
fn trade_limits() -> Vec<trade::limiter::PolicyView> {
    trade::limits()
}

/// Requests to each outside service this session (the footer's API meter; memory only).
#[tauri::command]
fn net_usage() -> Vec<netlog::ServiceView> {
    netlog::snapshot()
}

#[tauri::command(async)]
fn trade_data_status() -> TradeDataStatus {
    trade_data_status_now()
}

/// Downloads item names, exchange ids, stat texts and filter definitions if missing or a week
/// old (one click; nothing automatic).
#[tauri::command]
async fn trade_data_refresh() -> CmdResult<TradeDataStatus> {
    let _one = OneAtATime::take(&TRADE_DATA_RUNNING, "The trade data is already downloading.")?;
    trade::refresh_static_many(&trade::static_data::Kind::ALL).await.map_err(err)?;
    Ok(trade_data_status_now())
}

static TRADE_DATA_RUNNING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static CRAFT_DATA_RUNNING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Holds a download's flag while it runs (a second click, or the first-run dialog and a tab, are refused), and
/// clears it however the download ends.
struct OneAtATime(&'static std::sync::atomic::AtomicBool);

impl OneAtATime {
    fn take(flag: &'static std::sync::atomic::AtomicBool, busy: &str) -> CmdResult<Self> {
        use std::sync::atomic::Ordering;
        flag.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire).map_err(|_| busy.to_string())?;
        Ok(OneAtATime(flag))
    }
}

impl Drop for OneAtATime {
    fn drop(&mut self) {
        self.0.store(false, std::sync::atomic::Ordering::Release);
    }
}

/// Item names / base types for the search box's autocomplete (cached file; None if missing).
#[tauri::command(async)]
fn trade_items() -> Option<Vec<trade::static_data::ItemEntry>> {
    let items = trade::items();
    (!items.is_empty()).then(|| items.as_ref().clone())
}

/// The left panel's filter definitions (cached data/filters; None if missing).
#[tauri::command(async)]
fn trade_filter_defs() -> Option<trade::filters::FilterDefs> {
    trade::filter_defs().map(|d| d.as_ref().clone())
}

/// "Add stat" autocomplete: the top `limit` stats matching `query` (served from the cached stat
/// list, so the UI never loads the whole file).
#[tauri::command(async)]
fn trade_stat_suggest(query: String, limit: Option<usize>) -> Vec<trade::stats::StatSuggestion> {
    trade::stat_index().map(|ix| ix.suggest(&query, limit.unwrap_or(20).min(50))).unwrap_or_default()
}

/// Link to the trade site's page for a filter state. Local: no request is made.
#[tauri::command(async)]
fn trade_link(league: String, state: trade::filters::FilterState) -> CmdResult<String> {
    trade::site_link(&league, &state).map_err(err)
}

/// Searches a filter state (left panel / paste). One search request through the limiter.
#[tauri::command]
async fn trade_search(league: String, state: trade::filters::FilterState) -> CmdResult<TradeSearchOut> {
    let (name, type_) = if state.term.trim().is_empty() { (None, None) } else { trade::static_data::resolve(&state.term, &trade::items()) };
    let (r, cached) = trade::search(&league, &state).await.map_err(err)?;
    Ok(TradeSearchOut {
        query_id: r.id,
        total: r.total,
        inexact: r.inexact,
        cached,
        complexity: r.complexity,
        ids: r.result,
        name,
        type_,
        summary: trade::filters::describe(&state),
    })
}

/// Fetches up to 10 listings of an earlier search (one fetch request through the limiter).
#[tauri::command]
async fn trade_fetch(
    state: State<'_, AppState>,
    league: String,
    query_id: String,
    ids: Vec<String>,
) -> CmdResult<Vec<trade::types::ListingRow>> {
    let names = trade::currency_names();
    let div = {
        let c = state.read.lock().map_err(err)?;
        trade::currency_div(&c, &league, &names).map_err(err)?
    };
    let ids: Vec<String> = ids.into_iter().take(trade::FETCH_MAX).collect();
    let rows = trade::fetch(&query_id, &ids).await.map_err(err)?;
    Ok(rows.iter().map(|r| trade::types::listing_row(r, &names, &div)).collect())
}

/// Parses pasted item text into a filled-in filter state (local only: cached stat and item
/// lists, no network). Stackables also get their Currency Exchange value from the local
/// valuation.
#[tauri::command(async)]
fn trade_price_check(state: State<'_, AppState>, text: String, league: Option<String>) -> CmdResult<trade::price_check::PriceCheck> {
    let mut pc = trade::price_check(&text).map_err(err)?;
    if pc.kind == trade::price_check::Kind::Currency
        && let Some(l) = league.filter(|l| !l.is_empty())
    {
        let c = state.read.lock().map_err(err)?;
        let vals = trade::exchange_values(&c, &l).map_err(err)?;
        pc.exchange_div = vals.get(&pc.item.base_type.to_lowercase()).copied();
    }
    Ok(pc)
}

/// The active character's PoB build, loaded in the sidecar (starts PoB on first call). Local only.
#[tauri::command]
async fn pob_status() -> CmdResult<pob::Status> {
    tauri::async_runtime::spawn_blocking(pob::status).await.map_err(err)
}

/// Loads a pasted PoB build code without saving it (the Character tab's "what changes" check).
#[tauri::command]
async fn pob_preview(code: String) -> CmdResult<pob::BuildSummary> {
    // the active character's DPS skill, so the change list doesn't show the main skill moving
    tauri::async_runtime::spawn_blocking(move || pob::load_code_as(&code, characters::active_dps_skill().as_deref())).await.map_err(err)?.map_err(err)
}


/// Runs a character-store operation off the UI thread (PoB work in several of them).
async fn chars<T: Send + 'static>(f: impl FnOnce(&characters::Store, &characters::Sidecar) -> anyhow::Result<T> + Send + 'static) -> CmdResult<T> {
    tauri::async_runtime::spawn_blocking(move || f(&characters::Store::default_store(), &characters::Sidecar)).await.map_err(err)?.map_err(err)
}

/// The characters (no build codes) and the active one's id.
#[tauri::command]
async fn characters_list() -> CmdResult<characters::List> {
    chars(|s, p| s.list(p)).await
}

/// A pasted build as a new character (made active).
#[tauri::command]
async fn character_add(code: String, name: Option<String>) -> CmdResult<characters::View> {
    chars(move |s, p| s.add(p, &code, name.as_deref())).await
}

/// A newer paste of a character: replaces its base, re-applies its variants.
#[tauri::command]
/// `game_name`: the build came from the game: an app-made name becomes the character's.
async fn character_update(id: String, code: String, game_name: Option<String>) -> CmdResult<characters::View> {
    chars(move |s, p| match game_name {
        Some(g) => s.update_from_game(p, &id, &code, &g),
        None => s.update(p, &id, &code),
    })
    .await
}

/// Before an update: the character's base as it is now (with its DPS skill: what the change list
/// compares against, not the tree variant in use) and what the new build does to its saved trees.
#[derive(serde::Serialize)]
struct UpdateCheck {
    now: pob::BuildSummary,
    trees: Vec<characters::TreeCheck>,
}

#[tauri::command]
async fn character_update_check(id: String, code: String) -> CmdResult<UpdateCheck> {
    tauri::async_runtime::spawn_blocking(move || -> anyhow::Result<UpdateCheck> {
        let s = characters::Store::default_store();
        let c = s.get(&id)?;
        let now = pob::load_code_as(&c.base, c.dps_skill())?;
        let trees = s.update_check(&characters::Sidecar, &id, &code)?;
        Ok(UpdateCheck { now, trees })
    })
    .await
    .map_err(err)?
    .map_err(err)
}

#[tauri::command]
async fn character_rename(id: String, name: String) -> CmdResult<characters::View> {
    chars(move |s, _| s.rename(&id, &name)).await
}

/// The skill whose DPS counts for a character (a skill group's label; null = PoB's / the strongest).
#[tauri::command]
async fn character_set_dps_skill(id: String, skill: Option<String>) -> CmdResult<characters::View> {
    chars(move |s, _| s.set_dps_skill(&id, skill)).await
}

#[tauri::command]
async fn character_delete(id: String) -> CmdResult<()> {
    chars(move |s, _| s.delete(&id)).await
}

/// Makes a character (and a variant of it, "current" = its own tree) the active build.
#[tauri::command]
async fn character_activate(id: String, variant: Option<String>) -> CmdResult<characters::View> {
    chars(move |s, _| s.activate(&id, variant.as_deref())).await
}

/// The Tree tab's state for a character (marks, settings, last result).
#[tauri::command]
async fn character_set_tree(id: String, tree: serde_json::Value) -> CmdResult<characters::View> {
    chars(move |s, _| s.set_tree(&id, tree)).await
}

/// The tree of `code` (an optimiser result) saved as a named variant of the character; `level` = a
/// tree for that level (an Optimise at a later level; a plan's at any).
#[tauri::command]
async fn variant_save(id: String, name: String, code: String, level: Option<u32>) -> CmdResult<characters::View> {
    chars(move |s, p| s.save_variant(p, &id, &name, &code, level)).await
}

/// Per tree of a character (its own and each saved one): its level and the build's stats as PoB counts
/// them with the character's DPS skill (one load each, in the Trade sidecar).
#[tauri::command]
async fn character_stops(id: String) -> CmdResult<Vec<serde_json::Value>> {
    chars(move |s, _| characters::stop_stats(s, &id)).await
}

/// The character's Build Planner file for Send to game (not written: `planner_send` does that): the
/// tree in use.
#[tauri::command]
async fn character_send(id: String, name: Option<String>) -> CmdResult<serde_json::Value> {
    chars(move |s, p| {
        let out = s.send(p, &id)?;
        let c = s.get(&id)?;
        let mut req = serde_json::json!({ "name": name.unwrap_or_else(|| c.name.clone()), "refund": out.refund });
        req["description"] = serde_json::json!(if out.tree == "Current" { format!("The tree of {}.", c.name) } else { format!("The \"{}\" tree of {}.", out.tree, c.name) });
        pob::planner(Some(&out.code), &req)
    })
    .await
}

/// A character copied as a plan (made active).
#[tauri::command]
async fn character_copy_plan(id: String, name: Option<String>) -> CmdResult<characters::View> {
    chars(move |s, p| s.copy_as_plan(p, &id, name.as_deref())).await
}

/// A new plan from a gear template at `level` (made active).
#[tauri::command]
async fn character_new_plan(spec: characters::TemplateSpec, level: u32, name: Option<String>) -> CmdResult<characters::View> {
    chars(move |s, p| s.new_plan(p, &spec, level, name.as_deref())).await
}

/// A plan at another character level.
#[tauri::command]
async fn character_set_level(id: String, level: u32) -> CmdResult<characters::View> {
    chars(move |s, p| s.set_level(p, &id, level)).await
}

/// An item into a plan's slot: item text (the Craft tab's, a paste) or a fetched Trade listing by
/// id; neither = the slot emptied.
#[tauri::command]
async fn character_equip(id: String, slot: String, text: Option<String>, listing: Option<String>) -> CmdResult<characters::View> {
    let item = match (text, listing) {
        (Some(t), _) => Some(pob::ItemSource::Text(t)),
        (None, Some(l)) => {
            let raw = trade::raw_items(std::slice::from_ref(&l));
            let (_, v) = raw.into_iter().next().ok_or_else(|| "that listing isn't in memory any more: fetch it again".to_string())?;
            Some(pob::ItemSource::Trade(v))
        }
        (None, None) => None,
    };
    chars(move |s, p| s.equip(p, &id, &slot, item.as_ref())).await
}

/// A template plan's slot back to the template's item.
#[tauri::command]
async fn character_reset_slot(id: String, slot: String) -> CmdResult<characters::View> {
    chars(move |s, p| s.reset_slot(p, &id, &slot)).await
}

/// The gear templates, classes / ascendancies and mod modes for "New plan".
#[tauri::command]
async fn plan_archetypes() -> CmdResult<serde_json::Value> {
    tauri::async_runtime::spawn_blocking(pob::archetypes).await.map_err(err)?.map_err(err)
}

#[tauri::command]
async fn variant_rename(id: String, variant: String, name: String) -> CmdResult<characters::View> {
    chars(move |s, _| s.rename_variant(&id, &variant, &name)).await
}

#[tauri::command]
async fn variant_delete(id: String, variant: String) -> CmdResult<characters::View> {
    chars(move |s, _| s.delete_variant(&id, &variant)).await
}

/// The tree of `code` made the character's own tree (gear and the rest kept).
#[tauri::command]
async fn character_apply_tree(id: String, code: String) -> CmdResult<characters::View> {
    chars(move |s, p| s.apply_to_base(p, &id, &code)).await
}

/// Scores recently fetched listings (by id) against the saved build. Local only: ids that
/// aren't in memory any more are skipped.
#[tauri::command]
async fn pob_score(ids: Vec<String>) -> CmdResult<Vec<pob::ScoreResult>> {
    let items = trade::raw_items(&ids);
    tauri::async_runtime::spawn_blocking(move || pob::score(&items, None)).await.map_err(err)?.map_err(err)
}

/// "Find best" for a slot: Path of Building's per-stat weights for the active build and the
/// weighted-sum filter state for the Trade site ↗ link (the app never searches it). Local only.
/// Gem advice for the active character's DPS skill (PoB: supports to add or swap, level, quality).
#[tauri::command]
async fn pob_gems() -> CmdResult<serde_json::Value> {
    tauri::async_runtime::spawn_blocking(|| pob::gems(None, None)).await.map_err(err)?.map_err(err)
}

#[tauri::command]
async fn trade_find_best(req: trade::find_best::Request) -> CmdResult<trade::find_best::Out> {
    tauri::async_runtime::spawn_blocking(move || trade::find_best::find_best(&req, None)).await.map_err(err)?.map_err(err)
}

/// The passive tree for the Tree tab: the saved build's (or PoB's default), its per-build part with
/// the tree version's static part only when the UI doesn't have it (`have` = the version it has).
/// Local only.
#[tauri::command]
async fn tree_data(have: Option<String>) -> CmdResult<serde_json::Value> {
    tauri::async_runtime::spawn_blocking(move || pob::tree_part(have.as_deref())).await.map_err(err)?.map_err(err)
}

/// Runs the passive tree optimiser on the saved build (one click; emits `tree-progress`). Local
/// only.
#[tauri::command]
async fn tree_optimise(app: tauri::AppHandle, req: serde_json::Value, at: Option<LevelAt>) -> CmdResult<serde_json::Value> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut emit = |p| {
            let _ = app.emit("tree-progress", p);
        };
        match &at {
            Some(a) => {
                let store = characters::Store::default_store();
                // from_active: the tree in use (a picked breakpoint's), not the base's own
                let active = if a.from_active && a.tree_from.is_none() { Some(store.get(&a.id)?.code().to_string()) } else { None };
                let code = store.level_build(&characters::Sidecar, &a.id, a.level, a.tree_from.as_deref().or(active.as_deref()))?;
                let skill = store.get(&a.id)?.dps_skill().map(str::to_string);
                pob::optimise_as(&req, &code, skill.as_deref(), &mut emit)
            }
            None => pob::optimise(&req, None, &mut emit),
        }
    })
    .await
    .map_err(err)?
    .map_err(err)
}

/// A breakpoint run: the plan `id` at `level`, starting from the tree of `tree_from` (a build code)
/// when given.
#[derive(serde::Deserialize)]
struct LevelAt {
    id: String,
    level: u32,
    tree_from: Option<String>,
    /// Without `tree_from`: start from the tree in use (else the base's own).
    #[serde(default)]
    from_active: bool,
}

/// The saved build's skill groups with PoB's DPS for each as the main skill. Local only.
#[tauri::command]
async fn tree_skills() -> CmdResult<serde_json::Value> {
    tauri::async_runtime::spawn_blocking(|| pob::tree_skills(None)).await.map_err(err)?.map_err(err)
}

/// Stops a running optimise; it returns the best tree found so far.
#[tauri::command]
fn tree_stop() {
    pob::tree_stop()
}

/// The game's Build Planner JSON for `code` (an optimiser result's build code) or the saved build.
/// Local only.
#[tauri::command]
async fn planner_build(code: Option<String>, req: serde_json::Value) -> CmdResult<serde_json::Value> {
    tauri::async_runtime::spawn_blocking(move || pob::planner(code.as_deref(), &req)).await.map_err(err)?.map_err(err)
}

/// The game's BuildPlanner folder where it usually is, if it exists.
#[tauri::command(async)]
fn planner_dir() -> Option<String> {
    planner::default_dir().map(|p| p.to_string_lossy().into_owned())
}

/// Writes a Build Planner JSON into the game's BuildPlanner folder (one click, one file, replaced
/// by the next send); returns the path written.
#[tauri::command(async)]
fn planner_send(dir: String, build: serde_json::Value) -> CmdResult<String> {
    planner::write(std::path::Path::new(&dir), &build).map(|p| p.to_string_lossy().into_owned()).map_err(err)
}

/// The crafting data (poe2db pages + base list): downloaded or not, how many are due. Local only.
#[tauri::command(async)]
fn craft_status() -> craft::Status {
    craft::status()
}

/// Downloads the poe2db pages that are missing or a week old, 5 s apart (one click; nothing
/// automatic). Emits `craft-progress` {done, total, name} after each.
#[tauri::command]
async fn craft_refresh(app: tauri::AppHandle) -> CmdResult<craft::Status> {
    let _one = OneAtATime::take(&CRAFT_DATA_RUNNING, "The crafting data is already downloading.")?;
    craft::refresh(|done, total, name| {
        let _ = app.emit("craft-progress", serde_json::json!({ "done": done, "total": total, "name": name }));
    })
    .await
    .map_err(err)
}

/// Craft of Exile's file, needed only to read its simulator exports.
#[tauri::command(async)]
fn craft_coe_status() -> craft::Status {
    craft::coe_status()
}

#[tauri::command]
async fn craft_coe_refresh() -> CmdResult<craft::Status> {
    craft::coe_refresh().await.map_err(err)
}

/// Craftable bases by group (None if the data isn't downloaded).
#[tauri::command(async)]
fn craft_bases() -> CmdResult<Option<Vec<craft::BaseGroup>>> {
    Ok(craft::data().map_err(err)?.map(|d| d.groups.clone()))
}

/// One base's mod pool (every tier with level, weight and ranges), essences, desecrated mods
/// and corruption outcomes.
#[tauri::command(async)]
fn craft_pool(id: String) -> CmdResult<Option<craft::Pool>> {
    Ok(craft::data().map_err(err)?.and_then(|d| d.pools.get(&id).cloned()))
}

/// What the in-game search box can match (gear lines and names, waystone and tablet mods), for the
/// search-string generator. Local only: the cached poe2db pages.
#[tauri::command(async)]
fn craft_search_data() -> CmdResult<std::sync::Arc<craft::search::SearchData>> {
    craft::search::cached().map_err(err)
}

/// The crafting solver (craft::solver). A new solve stops the one before it (generation counter).
static SOLVE_GEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
#[tauri::command]
async fn craft_solve(app: tauri::AppHandle, req: craft::solver::Req) -> CmdResult<craft::solver::Out> {
    use std::sync::atomic::Ordering;
    let mine = SOLVE_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    // Progress as "solve-progress" events (craft::solver::Progress, at most every 150 ms).
    tauri::async_runtime::spawn_blocking(move || {
        craft::solver::run_with(&req, &|| SOLVE_GEN.load(Ordering::SeqCst) != mine, &|p| {
            let _ = app.emit("solve-progress", p);
        })
    })
        .await
        .map_err(|e| e.to_string())?
        .map_err(err)
}
/// Stops the running solve (if any).
#[tauri::command]
fn craft_solve_stop() {
    SOLVE_GEN.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
}
/// Answers about a kept solve (craft::solver::query): items' states / values / best moves, the
/// route, the moves from an item.
#[tauri::command]
async fn craft_plan_query(id: u64, q: craft::solver::Query) -> CmdResult<craft::solver::QueryOut> {
    tauri::async_runtime::spawn_blocking(move || craft::solver::query(id, &q)).await.map_err(|e| e.to_string())?.map_err(err)
}

/// Exchange items' icon URLs (GGG's CDN) from the cached trade static data; empty without it.
#[tauri::command(async)]
fn exchange_icons() -> std::collections::HashMap<String, String> {
    trade::static_data::icons()
}

/// Saved solves (craft::saved): the kept solve `id` under a name, with its summary and what the
/// page shows alongside (view settings, emulator check); the list; one opened (kept again, a new id).
#[tauri::command]
async fn craft_solve_save(id: u64, name: String, out: craft::solver::Out, view: serde_json::Value, check: serde_json::Value) -> CmdResult<craft::saved::Info> {
    tauri::async_runtime::spawn_blocking(move || craft::saved::save(id, &name, out, view, check)).await.map_err(|e| e.to_string())?.map_err(err)
}
#[tauri::command(async)]
fn craft_solves() -> CmdResult<Vec<craft::saved::Info>> {
    craft::saved::list().map_err(err)
}
#[tauri::command]
async fn craft_solve_open(name: String) -> CmdResult<craft::saved::Opened> {
    tauri::async_runtime::spawn_blocking(move || craft::saved::open(&name)).await.map_err(|e| e.to_string())?.map_err(err)
}
#[tauri::command(async)]
fn craft_solve_meta(name: String) -> CmdResult<craft::saved::Opened> {
    craft::saved::meta(&name).map_err(err)
}
#[tauri::command(async)]
fn craft_solve_rename(from: String, to: String) -> CmdResult<craft::saved::Info> {
    craft::saved::rename(&from, &to).map_err(err)
}
#[tauri::command(async)]
fn craft_solve_delete(name: String) -> CmdResult<()> {
    craft::saved::delete(&name).map_err(err)
}

/// A Craft of Exile simulator export read against the crafting data (local; see craft::coe).
#[tauri::command(async)]
fn craft_import(text: String) -> CmdResult<craft::coe::Import> {
    let d = craft::data().map_err(err)?.ok_or_else(|| "Download the crafting data first (Craft tab).".to_string())?;
    let dict = craft::coe_data().map_err(err)?.ok_or_else(|| "Reading a Craft of Exile export needs its data file for the ids: download it in the import box.".to_string())?;
    craft::coe::read(&text, &dict, &d).map_err(err)
}

/// A trade search (a link with its query, or the query JSON) as the Solver's goal; `pool` = the
/// base picked there, used when the search names no base type. Local (craft::trade_goal).
#[tauri::command(async)]
fn craft_trade_goal(text: String, pool: Option<String>) -> CmdResult<craft::trade_goal::Goal> {
    let d = craft::data().map_err(err)?.ok_or_else(|| "Download the crafting data first (Craft tab).".to_string())?;
    let st = trade::stat_index().ok_or_else(|| "Reading a trade search needs the trade site's stat list: download the item data on the Trade tab first.".to_string())?;
    craft::trade_goal::read(&text, &d, &st, trade::filter_defs().as_deref(), pool.as_deref()).map_err(err)
}

/// Claims the single sync slot; false if a sync is already running.
fn try_claim(syncing: &Mutex<bool>) -> bool {
    match syncing.lock() {
        Ok(mut s) if !*s => {
            *s = true;
            SYNC_RUNNING.store(true, std::sync::atomic::Ordering::SeqCst);
            true
        }
        _ => false,
    }
}

/// Runs a backfill/catch-up (slot already claimed). Progress arrives as `sync-progress`
/// events, completion as `sync-done` (payload: error string or null). True when older hours of the
/// main league are left for the next sync (`Progress::more`).
async fn run_sync(app: tauri::AppHandle, db: Arc<Mutex<Connection>>, syncing: Arc<Mutex<bool>>) -> bool {
    let res = async {
        let client = cx::Client::new()?;
        let mut last_emit = std::time::Instant::now() - std::time::Duration::from_secs(1);
        let mut last_stored = 0;
        ingest::sync(&db, &client, |p| {
            // Hours older than the rolling window change no current result: cache them again.
            if p.older {
                SYNC_RUNNING.store(false, std::sync::atomic::Ordering::SeqCst);
            }
            // A commit of new hours is always sent: the UI refreshes its views on it mid-sync.
            if last_emit.elapsed().as_millis() > 500 || p.done == p.total || p.stored != last_stored {
                last_stored = p.stored;
                let _ = app.emit("sync-progress", p);
                last_emit = std::time::Instant::now();
            }
        })
        .await
    }
    .await;
    // New hours, and maybe new item names / gold fees: recompute the per-hour results (kept when the
    // sync wrote nothing: an early check that found the newest hour not yet published).
    if !matches!(&res, Ok(p) if !p.changed) {
        HOUR_CACHE.clear();
    }
    if let Ok(mut s) = syncing.lock() {
        *s = false;
    }
    SYNC_RUNNING.store(false, std::sync::atomic::Ordering::SeqCst);
    let more = matches!(&res, Ok(p) if p.more);
    let msg = match res {
        Ok(p) => p.items_error.map(|e| format!("Prices synced, but the item data (names, gold fees) could not be downloaded; the Data line at the bottom says what is used meanwhile and when it is tried again: {e}")),
        Err(e) => Some(format!("{e:#}")),
    };
    let _ = app.emit("sync-done", msg);
    more
}

/// The app shows `league` (`ingest::note_league_in_use`): true when its trimmed history needs a sync.
#[tauri::command(async)]
fn use_league(state: State<'_, AppState>, league: String) -> CmdResult<bool> {
    let c = state.db.lock().map_err(err)?;
    ingest::note_league_in_use(&c, &league).map_err(err)
}

/// Every league's history range (the gear by the league picker): the one set, the automatic one and why.
#[tauri::command(async)]
fn league_ranges(state: State<'_, AppState>) -> CmdResult<Vec<ingest::LeagueRange>> {
    let c = state.read.lock().map_err(err)?;
    ingest::league_ranges(&c).map_err(err)
}

/// Sets `league`'s range (None: automatic). True when hours it lost come back with a sync (the UI starts
/// one; a shorter range is trimmed by the next sync).
#[tauri::command(async)]
fn set_league_range(state: State<'_, AppState>, league: String, range: Option<ingest::Range>) -> CmdResult<bool> {
    let c = state.db.lock().map_err(err)?;
    ingest::set_league_range(&c, &league, range).map_err(err)
}

// ---- in-app updates (feature `updater`: updates.rs). Without it these commands
// don't exist and the footer's Updates line stays hidden (`update_status` fails).

#[cfg(feature = "updater")]
#[tauri::command]
fn update_status(app: tauri::AppHandle) -> updates::Status {
    updates::status(&app)
}

/// One request to the releases repo (on a click, or once at launch unless the user turned that off).
#[cfg(feature = "updater")]
#[tauri::command]
async fn update_check(app: tauri::AppHandle) -> CmdResult<Option<updates::Available>> {
    updates::check(&app).await.map_err(err)
}

/// Downloads and installs the update the last check found, then restarts (on a click).
#[cfg(feature = "updater")]
#[tauri::command]
async fn update_install(app: tauri::AppHandle) -> CmdResult<()> {
    updates::install(&app).await.map_err(err)
}

#[tauri::command]
fn start_sync(app: tauri::AppHandle, state: State<'_, AppState>) -> CmdResult<bool> {
    if !try_claim(&state.syncing) {
        return Ok(false);
    }
    let (db, syncing) = (state.db.clone(), state.syncing.clone());
    tauri::async_runtime::spawn(async move {
        run_sync(app, db, syncing).await;
    });
    Ok(true)
}

/// How often auto-sync checks whether a newer hourly digest should exist.
const AUTO_SYNC_CHECK: std::time::Duration = std::time::Duration::from_secs(600);
/// Pause between syncs while older hours of the main league are left (each fetches them ~3 min).
const AUTO_SYNC_MORE: std::time::Duration = std::time::Duration::from_secs(30);

/// Background catch-up: at start and every 10 minutes, sync if the newest stored hour is older
/// than the last complete hour. Digests appear some time after the hour ends, so an early
/// check just finds nothing new and tries again next round (one cheap request). While the main
/// league's older hours are being fetched, syncs follow each other 30 s apart until its start.
fn spawn_auto_sync(app: tauri::AppHandle, db: Arc<Mutex<Connection>>, syncing: Arc<Mutex<bool>>) {
    tauri::async_runtime::spawn(async move {
        let mut more = false;
        loop {
            let newest: Option<i64> = db
                .lock()
                .ok()
                .and_then(|c| c.query_row("SELECT max(hour) FROM ingest_hour", [], |r| r.get(0)).ok())
                .flatten();
            let expected = cx::floor_hour(cx::now()) - 3600;
            if (more || newest.is_none_or(|h| h < expected)) && try_claim(&syncing) {
                more = run_sync(app.clone(), db.clone(), syncing.clone()).await;
            }
            tokio::time::sleep(if more { AUTO_SYNC_MORE } else { AUTO_SYNC_CHECK }).await;
        }
    });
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
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build()).manage(updates::Pending::default());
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
            update_status,
            #[cfg(feature = "updater")]
            update_check,
            #[cfg(feature = "updater")]
            update_install,
            leagues,
            health,
            market,
            gold,
            quotes,
            liquidity,
            currency_markets,
            series,
            flips,
            flip_detail,
            start_sync,
            use_league,
            league_ranges,
            set_league_range,
            trade_limits,
            net_usage,
            trade_data_status,
            trade_data_refresh,
            trade_items,
            trade_filter_defs,
            trade_stat_suggest,
            trade_search,
            trade_link,
            trade_fetch,
            trade_price_check,
            pob_status,
            pob_preview,
            characters_list,
            character_add,
            character_update,
            character_rename,
            character_set_dps_skill,
            character_delete,
            character_activate,
            character_set_tree,
            variant_save,
            variant_rename,
            variant_delete,
            character_apply_tree,
            character_copy_plan,
            character_stops,
            character_send,
            character_new_plan,
            character_set_level,
            character_equip,
            character_reset_slot,
            plan_archetypes,
            pob_score,
            trade_find_best,
            pob_gems,
            character_update_check,
            tree_data,
            tree_optimise,
            tree_skills,
            tree_stop,
            planner_build,
            planner_dir,
            planner_send,
            craft_status,
            craft_refresh,
            craft_coe_status,
            craft_coe_refresh,
            craft_bases,
            craft_pool,
            craft_search_data,
            craft_import,
            craft_trade_goal,
            craft_solve,
            craft_solve_stop,
            craft_plan_query,
            craft_solve_save,
            craft_solves,
            craft_solve_open,
            craft_solve_meta,
            craft_solve_rename,
            craft_solve_delete,
            exchange_icons
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
