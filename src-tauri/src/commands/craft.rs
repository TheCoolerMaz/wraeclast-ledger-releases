//! Crafting: data downloads, the solver, saved solves, Craft of Exile imports, trade goals.

use super::{CRAFT_DATA_RUNNING, CmdResult, OneAtATime, err};
use crate::{craft, trade};
use tauri::Emitter;

/// The crafting data (poe2db pages + base list): downloaded or not, how many are due. Local only.
#[tauri::command(async)]
pub fn craft_status() -> craft::Status {
    craft::status()
}

/// Downloads the poe2db pages that are missing or a week old, 5 s apart (one click; nothing
/// automatic). Emits `craft-progress` {done, total, name} after each.
#[tauri::command]
pub async fn craft_refresh(app: tauri::AppHandle) -> CmdResult<craft::Status> {
    let _one = OneAtATime::take(&CRAFT_DATA_RUNNING, "The crafting data is already downloading.")?;
    craft::refresh(|done, total, name| {
        let _ = app.emit(
            "craft-progress",
            serde_json::json!({ "done": done, "total": total, "name": name }),
        );
    })
    .await
    .map_err(err)
}

/// Craft of Exile's file, needed only to read its simulator exports.
#[tauri::command(async)]
pub fn craft_coe_status() -> craft::Status {
    craft::coe_status()
}

#[tauri::command]
pub async fn craft_coe_refresh() -> CmdResult<craft::Status> {
    craft::coe_refresh().await.map_err(err)
}

/// Craftable bases by group (None if the data isn't downloaded).
#[tauri::command(async)]
pub fn craft_bases() -> CmdResult<Option<Vec<craft::BaseGroup>>> {
    Ok(craft::data().map_err(err)?.map(|d| d.groups.clone()))
}

/// One base's mod pool (every tier with level, weight and ranges), essences, desecrated mods
/// and corruption outcomes.
#[tauri::command(async)]
pub fn craft_pool(id: String) -> CmdResult<Option<craft::Pool>> {
    Ok(craft::data().map_err(err)?.and_then(|d| d.pools.get(&id).cloned()))
}

/// What the in-game search box can match (gear lines and names, waystone and tablet mods), for the
/// search-string generator. Local only: the cached poe2db pages.
#[tauri::command(async)]
pub fn craft_search_data() -> CmdResult<std::sync::Arc<craft::search::SearchData>> {
    craft::search::cached().map_err(err)
}

/// The crafting solver (craft::solver). A new solve stops the one before it (generation counter).
static SOLVE_GEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
#[tauri::command]
pub async fn craft_solve(app: tauri::AppHandle, req: craft::solver::Request) -> CmdResult<craft::solver::Solution> {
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
pub fn craft_solve_stop() {
    SOLVE_GEN.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
}
/// Answers about a kept solve (craft::solver::query): items' states / values / best moves, the
/// route, the moves from an item.
#[tauri::command]
pub async fn craft_plan_query(id: u64, q: craft::solver::Query) -> CmdResult<craft::solver::QueryOut> {
    tauri::async_runtime::spawn_blocking(move || craft::solver::query(id, &q))
        .await
        .map_err(|e| e.to_string())?
        .map_err(err)
}

/// Saved solves (craft::saved): the kept solve `id` under a name, with its summary and what the
/// page shows alongside (view settings, emulator check); the list; one opened (kept again, a new id).
#[tauri::command]
pub async fn craft_solve_save(
    id: u64,
    name: String,
    out: craft::solver::Solution,
    view: serde_json::Value,
    check: serde_json::Value,
) -> CmdResult<craft::saved::Info> {
    tauri::async_runtime::spawn_blocking(move || craft::saved::save(id, &name, out, view, check))
        .await
        .map_err(|e| e.to_string())?
        .map_err(err)
}
#[tauri::command(async)]
pub fn craft_solves() -> CmdResult<Vec<craft::saved::Info>> {
    craft::saved::list().map_err(err)
}
#[tauri::command]
pub async fn craft_solve_open(name: String) -> CmdResult<craft::saved::Opened> {
    tauri::async_runtime::spawn_blocking(move || craft::saved::open(&name))
        .await
        .map_err(|e| e.to_string())?
        .map_err(err)
}
#[tauri::command(async)]
pub fn craft_solve_meta(name: String) -> CmdResult<craft::saved::Opened> {
    craft::saved::meta(&name).map_err(err)
}
#[tauri::command(async)]
pub fn craft_solve_rename(from: String, to: String) -> CmdResult<craft::saved::Info> {
    craft::saved::rename(&from, &to).map_err(err)
}
#[tauri::command(async)]
pub fn craft_solve_delete(name: String) -> CmdResult<()> {
    craft::saved::delete(&name).map_err(err)
}

/// A Craft of Exile simulator export read against the crafting data (local; see craft::coe).
#[tauri::command(async)]
pub fn craft_import(text: String) -> CmdResult<craft::coe::Import> {
    let d = craft::data()
        .map_err(err)?
        .ok_or_else(|| "Download the crafting data first (Craft tab).".to_string())?;
    let dict = craft::coe_data().map_err(err)?.ok_or_else(|| {
        "Reading a Craft of Exile export needs its data file for the ids: download it in the import box.".to_string()
    })?;
    craft::coe::read(&text, &dict, &d).map_err(err)
}

/// A trade search (a link with its query, or the query JSON) as the Solver's goal; `pool` = the
/// base picked there, used when the search names no base type. Local (craft::trade_goal).
#[tauri::command(async)]
pub fn craft_trade_goal(text: String, pool: Option<String>) -> CmdResult<craft::trade_goal::Goal> {
    let d = craft::data()
        .map_err(err)?
        .ok_or_else(|| "Download the crafting data first (Craft tab).".to_string())?;
    let st = trade::stat_index().ok_or_else(|| {
        "Reading a trade search needs the trade site's stat list: download the item data on the Trade tab first."
            .to_string()
    })?;
    craft::trade_goal::read(&text, &d, &st, trade::filter_defs().as_deref(), pool.as_deref()).map_err(err)
}
