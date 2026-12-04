//! The passive tree: data, the optimiser, and the game's Build Planner export.

use super::{CmdResult, err};
use crate::{characters, planner, pob};
use tauri::Emitter;

/// The passive tree for the Tree tab: the saved build's (or PoB's default), its per-build part with
/// the tree version's static part only when the UI doesn't have it (`have` = the version it has).
/// Local only.
#[tauri::command]
pub async fn tree_data(have: Option<String>) -> CmdResult<serde_json::Value> {
    tauri::async_runtime::spawn_blocking(move || pob::tree_part(have.as_deref()))
        .await
        .map_err(err)?
        .map_err(err)
}

/// Runs the passive tree optimiser on the saved build (one click; emits `tree-progress`). Local
/// only.
#[tauri::command]
pub async fn tree_optimise(
    app: tauri::AppHandle,
    req: serde_json::Value,
    at: Option<LevelAt>,
) -> CmdResult<serde_json::Value> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut emit = |p| {
            let _ = app.emit("tree-progress", p);
        };
        match &at {
            Some(a) => {
                let store = characters::Store::default_store();
                // from_active: the tree in use (a picked breakpoint's), not the base's own
                let active = if a.from_active && a.tree_from.is_none() {
                    Some(store.get(&a.id)?.code().to_string())
                } else {
                    None
                };
                let code = store.level_build(
                    &characters::Sidecar,
                    &a.id,
                    a.level,
                    a.tree_from.as_deref().or(active.as_deref()),
                )?;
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
pub struct LevelAt {
    id: String,
    level: u32,
    tree_from: Option<String>,
    /// Without `tree_from`: start from the tree in use (else the base's own).
    #[serde(default)]
    from_active: bool,
}

/// The saved build's skill groups with PoB's DPS for each as the main skill. Local only.
#[tauri::command]
pub async fn tree_skills() -> CmdResult<serde_json::Value> {
    tauri::async_runtime::spawn_blocking(|| pob::tree_skills(None))
        .await
        .map_err(err)?
        .map_err(err)
}

/// Stops a running optimise; it returns the best tree found so far.
#[tauri::command]
pub fn tree_stop() {
    pob::tree_stop()
}

/// The game's Build Planner JSON for `code` (an optimiser result's build code) or the saved build.
/// Local only.
#[tauri::command]
pub async fn planner_build(code: Option<String>, req: serde_json::Value) -> CmdResult<serde_json::Value> {
    tauri::async_runtime::spawn_blocking(move || pob::planner(code.as_deref(), &req))
        .await
        .map_err(err)?
        .map_err(err)
}

/// The game's BuildPlanner folder where it usually is, if it exists.
#[tauri::command(async)]
pub fn planner_dir() -> Option<String> {
    planner::default_dir().map(|p| p.to_string_lossy().into_owned())
}

/// Writes a Build Planner JSON into the game's BuildPlanner folder (one click, one file, replaced
/// by the next send of the same `owner`, a character's id); returns the path written.
#[tauri::command(async)]
pub fn planner_send(dir: String, build: serde_json::Value, owner: Option<String>) -> CmdResult<String> {
    planner::write(std::path::Path::new(&dir), &build, owner.as_deref())
        .map(|p| p.to_string_lossy().into_owned())
        .map_err(err)
}
