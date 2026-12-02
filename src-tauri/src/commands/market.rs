//! Exchange data: leagues, the Market and Gold boards, price series, the Spreads engine, and the sync
//! (on a click and every 10 minutes in the background).

use super::{AppState, CmdResult, HOUR_CACHE, SYNC_RUNNING, err, ids};
use crate::{Spreads, compute_flip_detail, compute_spreads, cx, db, ingest, query, spreads};
use rusqlite::Connection;
use std::sync::{Arc, Mutex};
use tauri::{Emitter, State};

#[tauri::command(async)]
pub fn leagues(state: State<'_, AppState>) -> CmdResult<Vec<query::LeagueInfo>> {
    let c = state.read.lock().map_err(err)?;
    query::leagues(&c).map_err(err)
}

#[tauri::command(async)]
pub fn market(state: State<'_, AppState>, league: String, unit: String) -> CmdResult<Arc<Vec<query::MarketRow>>> {
    let c = state.read.lock().map_err(err)?;
    let Some((l, u)) = ids(&c, &league, &unit)? else {
        return Ok(Arc::default());
    };
    let Some(latest) = query::latest_hour(&c, l).map_err(err)? else {
        return Ok(Arc::default());
    };
    HOUR_CACHE.get_or(format!("market {l} {u}"), latest, || {
        query::market(&c, l, u, latest).map_err(err)
    })
}

#[tauri::command(async)]
pub fn gold(state: State<'_, AppState>, league: String) -> CmdResult<Arc<Vec<query::GoldRow>>> {
    let c = state.read.lock().map_err(err)?;
    let Some(l) = db::league_id(&c, &league).map_err(err)? else {
        return Ok(Arc::default());
    };
    let Some(latest) = query::latest_hour(&c, l).map_err(err)? else {
        return Ok(Arc::default());
    };
    HOUR_CACHE.get_or(format!("gold {l}"), latest, || query::gold(&c, l, latest).map_err(err))
}

#[tauri::command(async)]
pub fn currency_markets(state: State<'_, AppState>, league: String) -> CmdResult<Arc<Vec<query::ItemMarkets>>> {
    let c = state.read.lock().map_err(err)?;
    let Some(l) = db::league_id(&c, &league).map_err(err)? else {
        return Ok(Arc::default());
    };
    let Some(latest) = query::latest_hour(&c, l).map_err(err)? else {
        return Ok(Arc::default());
    };
    HOUR_CACHE.get_or(format!("currency_markets {l}"), latest, || {
        query::currency_markets(&c, l, latest).map_err(err)
    })
}

#[tauri::command(async)]
pub fn quotes(state: State<'_, AppState>, league: String) -> CmdResult<Vec<query::QuoteRow>> {
    let c = state.read.lock().map_err(err)?;
    let Some(l) = db::league_id(&c, &league).map_err(err)? else {
        return Ok(vec![]);
    };
    let Some(latest) = query::latest_hour(&c, l).map_err(err)? else {
        return Ok(vec![]);
    };
    query::quotes(&c, l, latest).map_err(err)
}

#[tauri::command(async)]
pub fn liquidity(state: State<'_, AppState>, league: String) -> CmdResult<Arc<Vec<query::Liquidity>>> {
    let c = state.read.lock().map_err(err)?;
    let Some(l) = db::league_id(&c, &league).map_err(err)? else {
        return Ok(Arc::default());
    };
    let Some(latest) = query::latest_hour(&c, l).map_err(err)? else {
        return Ok(Arc::default());
    };
    HOUR_CACHE.get_or(format!("liquidity {l}"), latest, || {
        query::liquidity(&c, l, latest, query::LIQUIDITY_DAYS).map_err(err)
    })
}

#[tauri::command(async)]
pub fn series(
    state: State<'_, AppState>,
    league: String,
    item: i64,
    quote: String,
    from: i64,
    to: i64,
) -> CmdResult<query::Series> {
    let c = state.read.lock().map_err(err)?;
    let Some((l, q)) = ids(&c, &league, &quote)? else {
        return Ok(query::Series {
            points: vec![],
            via: None,
        });
    };
    query::series_implied(&c, l, item, q, from, to).map_err(err)
}

#[tauri::command(async)]
pub fn spreads(state: State<'_, AppState>, league: String) -> CmdResult<Arc<Option<Spreads>>> {
    let c = state.read.lock().map_err(err)?;
    let Some(l) = db::league_id(&c, &league).map_err(err)? else {
        return Ok(Arc::new(None));
    };
    let Some(latest) = query::latest_hour(&c, l).map_err(err)? else {
        return Ok(Arc::new(None));
    };
    HOUR_CACHE.get_or(format!("spreads {l}"), latest, || compute_spreads(&c, l).map_err(err))
}

#[tauri::command(async)]
pub fn flip_detail(
    state: State<'_, AppState>,
    league: String,
    a: i64,
    b: i64,
) -> CmdResult<Option<spreads::detail::Detail>> {
    let c = state.read.lock().map_err(err)?;
    let Some(l) = db::league_id(&c, &league).map_err(err)? else {
        return Ok(None);
    };
    compute_flip_detail(&c, l, a, b).map_err(err)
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
pub fn use_league(state: State<'_, AppState>, league: String) -> CmdResult<bool> {
    let c = state.db.lock().map_err(err)?;
    ingest::note_league_in_use(&c, &league).map_err(err)
}

/// Every league's history range (the gear by the league picker): the one set, the automatic one and why.
#[tauri::command(async)]
pub fn league_ranges(state: State<'_, AppState>) -> CmdResult<Vec<ingest::LeagueRange>> {
    let c = state.read.lock().map_err(err)?;
    ingest::league_ranges(&c).map_err(err)
}

/// Sets `league`'s range (None: automatic). True when hours it lost come back with a sync (the UI starts
/// one; a shorter range is trimmed by the next sync).
#[tauri::command(async)]
pub fn set_league_range(state: State<'_, AppState>, league: String, range: Option<ingest::Range>) -> CmdResult<bool> {
    let c = state.db.lock().map_err(err)?;
    ingest::set_league_range(&c, &league, range).map_err(err)
}

#[tauri::command]
pub fn start_sync(app: tauri::AppHandle, state: State<'_, AppState>) -> CmdResult<bool> {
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
pub(crate) fn spawn_auto_sync(app: tauri::AppHandle, db: Arc<Mutex<Connection>>, syncing: Arc<Mutex<bool>>) {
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
