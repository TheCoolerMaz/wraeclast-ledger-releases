//! In-app updates (Cargo feature `updater`). Tauri's updater plugin
//! reads `latest.json` from the public releases repo (endpoint and public key in
//! `tauri.dist.conf.json`), checks the download's signature and replaces the AppImage; the app then
//! restarts. One request per check: once at launch unless turned off (the footer's Updates line,
//! pref `updates.auto`) and on a click. Releases are made by `.github/workflows/release.yml`.

use anyhow::{Context, anyhow};
use serde::Serialize;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_updater::{Update, UpdaterExt};

/// The update the last check found, kept for Install (so it doesn't ask again).
#[derive(Default)]
pub struct Pending(Mutex<Option<Update>>);

#[derive(Serialize)]
pub struct Status {
    /// This build's version (tauri.conf.json).
    pub version: String,
    /// Where updates come from, for the footer panel.
    pub source: String,
}

#[derive(Serialize)]
pub struct Available {
    pub version: String,
    /// The release's notes, if it has any.
    pub notes: Option<String>,
}

/// Shown in the footer panel: the releases repo, from `latest.json`'s URL.
const SOURCE: &str = "github.com/TheCoolerMaz/wraeclast-ledger-releases";

pub fn status(app: &AppHandle) -> Status {
    Status {
        version: app.package_info().version.to_string(),
        source: SOURCE.into(),
    }
}

/// One request to the releases repo: the newer version, or None when this one is current.
pub async fn check(app: &AppHandle) -> anyhow::Result<Option<Available>> {
    let found = app
        .updater()
        .context("updater")?
        .check()
        .await
        .context("check for updates")?;
    let out = found.as_ref().map(|u| Available {
        version: u.version.clone(),
        notes: u.body.clone().filter(|b| !b.trim().is_empty()),
    });
    *app.state::<Pending>().0.lock().unwrap_or_else(|e| e.into_inner()) = found;
    Ok(out)
}

/// Downloads the update the last check found (progress as `update-progress`: [bytes, total]), checks its
/// signature, replaces the AppImage and restarts. Linux: only an AppImage can be replaced. The found update
/// stays pending, so after a failed download Install can be tried again without another check.
pub async fn install(app: &AppHandle) -> anyhow::Result<()> {
    let u = app
        .state::<Pending>()
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
        .ok_or_else(|| anyhow!("no update found yet: check first"))?;
    let h = app.clone();
    let (mut got, mut told) = (0u64, 0u64);
    u.download_and_install(
        move |chunk, total| {
            got += chunk as u64;
            // a few hundred events for a ~100 MB AppImage, not one per network chunk
            if got - told >= 512 * 1024 || total == Some(got) {
                told = got;
                let _ = h.emit("update-progress", (got, total));
            }
        },
        || {},
    )
    .await
    .context("install the update")?;
    app.restart()
}
