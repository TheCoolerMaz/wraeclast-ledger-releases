//! The trade site (see `trade/mod.rs` for the rules). Every command here runs only because the user
//! clicked something; nothing calls them on a timer.

use super::{AppState, CmdResult, OneAtATime, TRADE_DATA_RUNNING, err};
use crate::trade;
use serde::Serialize;
use tauri::State;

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
pub fn trade_limits() -> Vec<trade::limiter::PolicyView> {
    trade::limits()
}

#[tauri::command(async)]
pub fn trade_data_status() -> TradeDataStatus {
    trade_data_status_now()
}

/// Downloads item names, exchange ids, stat texts and filter definitions if missing or a week
/// old (one click; nothing automatic).
#[tauri::command]
pub async fn trade_data_refresh() -> CmdResult<TradeDataStatus> {
    let _one = OneAtATime::take(&TRADE_DATA_RUNNING, "The trade data is already downloading.")?;
    trade::refresh_static_many(&trade::static_data::Kind::ALL)
        .await
        .map_err(err)?;
    Ok(trade_data_status_now())
}

/// Item names / base types for the search box's autocomplete (cached file; None if missing).
#[tauri::command(async)]
pub fn trade_items() -> Option<Vec<trade::static_data::ItemEntry>> {
    let items = trade::items();
    (!items.is_empty()).then(|| items.as_ref().clone())
}

/// The left panel's filter definitions (cached data/filters; None if missing).
#[tauri::command(async)]
pub fn trade_filter_defs() -> Option<trade::filters::FilterDefs> {
    trade::filter_defs().map(|d| d.as_ref().clone())
}

/// "Add stat" autocomplete: the top `limit` stats matching `query` (served from the cached stat
/// list, so the UI never loads the whole file).
#[tauri::command(async)]
pub fn trade_stat_suggest(query: String, limit: Option<usize>) -> Vec<trade::stats::StatSuggestion> {
    trade::stat_index()
        .map(|ix| ix.suggest(&query, limit.unwrap_or(20).min(50)))
        .unwrap_or_default()
}

/// Link to the trade site's page for a filter state. Local: no request is made.
#[tauri::command(async)]
pub fn trade_link(league: String, state: trade::filters::FilterState) -> CmdResult<String> {
    trade::site_link(&league, &state).map_err(err)
}

/// Searches a filter state (left panel / paste). One search request through the limiter.
#[tauri::command]
pub async fn trade_search(league: String, state: trade::filters::FilterState) -> CmdResult<TradeSearchOut> {
    let (name, type_) = if state.term.trim().is_empty() {
        (None, None)
    } else {
        trade::static_data::resolve(&state.term, &trade::items())
    };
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
pub async fn trade_fetch(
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
    Ok(rows
        .iter()
        .map(|r| trade::types::listing_row(r, &names, &div))
        .collect())
}

/// Parses pasted item text into a filled-in filter state (local only: cached stat and item
/// lists, no network). Stackables also get their Currency Exchange value from the local
/// valuation.
#[tauri::command(async)]
pub fn trade_price_check(
    state: State<'_, AppState>,
    text: String,
    league: Option<String>,
) -> CmdResult<trade::price_check::PriceCheck> {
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

/// Exchange items' icon URLs (GGG's CDN) from the cached trade static data; empty without it.
#[tauri::command(async)]
pub fn exchange_icons() -> std::collections::HashMap<String, String> {
    trade::static_data::icons()
}
