//! The app itself: data health, the API meter, in-app updates. The update commands exist only with the
//! feature `updater` (updates.rs); without it the footer's Updates line stays hidden (`update_status` fails).

use super::{AppState, CmdResult, err};
#[cfg(feature = "updater")]
use crate::updates;
use crate::{health, netlog};
use tauri::State;

/// Data health (`health::report`): every source's age and completeness. Local only.
#[tauri::command(async)]
pub fn health(state: State<'_, AppState>, league: Option<String>) -> CmdResult<health::Health> {
    let c = state.read.lock().map_err(err)?;
    health::report(&c, league.as_deref().filter(|l| !l.is_empty())).map_err(err)
}

/// Requests to each outside service this session (the footer's API meter; memory only).
#[tauri::command]
pub fn net_usage() -> Vec<netlog::ServiceView> {
    netlog::snapshot()
}

#[cfg(feature = "updater")]
#[tauri::command]
pub fn update_status(app: tauri::AppHandle) -> updates::Status {
    updates::status(&app)
}

/// One request to the releases repo (on a click, or once at launch unless the user turned that off).
#[cfg(feature = "updater")]
#[tauri::command]
pub async fn update_check(app: tauri::AppHandle) -> CmdResult<Option<updates::Available>> {
    updates::check(&app).await.map_err(err)
}

/// Downloads and installs the update the last check found, then restarts (on a click).
#[cfg(feature = "updater")]
#[tauri::command]
pub async fn update_install(app: tauri::AppHandle) -> CmdResult<()> {
    updates::install(&app).await.map_err(err)
}
