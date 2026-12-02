//! Path of Building run headless: the active build, listing scores, gem advice, Find best. Local only.

use super::{CmdResult, err};
use crate::{characters, pob, trade};

/// The active character's PoB build, loaded in the sidecar (starts PoB on first call). Local only.
#[tauri::command]
pub async fn pob_status() -> CmdResult<pob::Status> {
    tauri::async_runtime::spawn_blocking(pob::status).await.map_err(err)
}

/// Loads a pasted PoB build code without saving it (the Character tab's "what changes" check).
#[tauri::command]
pub async fn pob_preview(code: String) -> CmdResult<pob::BuildSummary> {
    // the active character's DPS skill, so the change list doesn't show the main skill moving
    tauri::async_runtime::spawn_blocking(move || pob::load_code_as(&code, characters::active_dps_skill().as_deref()))
        .await
        .map_err(err)?
        .map_err(err)
}

/// Scores recently fetched listings (by id) against the saved build. Local only: ids that
/// aren't in memory any more are skipped.
#[tauri::command]
pub async fn pob_score(ids: Vec<String>) -> CmdResult<Vec<pob::ScoreResult>> {
    let items = trade::raw_items(&ids);
    tauri::async_runtime::spawn_blocking(move || pob::score(&items, None))
        .await
        .map_err(err)?
        .map_err(err)
}

/// Gem advice for the active character's DPS skill (PoB: supports to add or swap, level, quality).
#[tauri::command]
pub async fn pob_gems() -> CmdResult<serde_json::Value> {
    tauri::async_runtime::spawn_blocking(|| pob::gems(None, None))
        .await
        .map_err(err)?
        .map_err(err)
}

/// "Find best" for a slot: Path of Building's per-stat weights for the active build and the
/// weighted-sum filter state for the Trade site ↗ link (the app never searches it). Local only.
#[tauri::command]
pub async fn trade_find_best(req: trade::find_best::Request) -> CmdResult<trade::find_best::Out> {
    tauri::async_runtime::spawn_blocking(move || trade::find_best::find_best(&req, None))
        .await
        .map_err(err)?
        .map_err(err)
}
