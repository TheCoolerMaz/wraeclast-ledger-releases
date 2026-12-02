//! The Tauri commands the UI calls (`src/api/` wraps each one), one file per area, and what they share:
//! the app state, the per-hour result cache, and the one-at-a-time guards for downloads.

pub mod app;
pub mod characters;
pub mod craft;
pub mod market;
pub mod pob;
pub mod trade;
pub mod tree;

use crate::{db, find_item};
use rusqlite::Connection;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

pub(crate) struct AppState {
    /// The sync's connection (it writes the hours).
    pub(crate) db: Arc<Mutex<Connection>>,
    /// Every command's reads: a second connection on the same file (WAL), so a sync storing hours and
    /// a tab computing its results don't wait for each other.
    pub(crate) read: Arc<Mutex<Connection>>,
    pub(crate) syncing: Arc<Mutex<bool>>,
}

type CmdResult<T> = Result<T, String>;

/// Results that change only with a new hour of data or a sync's item refresh (names, gold fees,
/// categories), which take Spreads ~200 ms and Gold / Market ~50 ms to compute on each visit to their tab.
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
    fn get_or<T: Send + Sync + 'static>(
        &self,
        key: String,
        latest: i64,
        f: impl FnOnce() -> CmdResult<T>,
    ) -> CmdResult<Arc<T>> {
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
    Ok(db::league_id(c, league)
        .map_err(err)?
        .zip(find_item(c, item).map_err(err)?))
}

static TRADE_DATA_RUNNING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static CRAFT_DATA_RUNNING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Holds a download's flag while it runs (a second click, or the first-run dialog and a tab, are refused), and
/// clears it however the download ends.
struct OneAtATime(&'static std::sync::atomic::AtomicBool);

impl OneAtATime {
    fn take(flag: &'static std::sync::atomic::AtomicBool, busy: &str) -> CmdResult<Self> {
        use std::sync::atomic::Ordering;
        flag.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|_| busy.to_string())?;
        Ok(OneAtATime(flag))
    }
}

impl Drop for OneAtATime {
    fn drop(&mut self) {
        self.0.store(false, std::sync::atomic::Ordering::Release);
    }
}
