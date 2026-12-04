//! Backfill + catch-up of hourly Currency Exchange digests. Fetched: at least `HISTORY_DAYS`, and back
//! to the start of each league kept that far (`history_floor`; the main league unless set otherwise).
//! Each page covers every league; each league keeps only its range of them (`Range`, set per league in
//! the app).
//! Newest hours are fetched first so recent charts fill in before older history; hours older than
//! the rolling window come last, in chunks of `OLDER_BUDGET`, so new hours keep arriving meanwhile.

use crate::cx::{self, Client, Fetched};
use crate::db::{self, Ids};
use anyhow::Result;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::Mutex;
use std::time::Duration;

/// Rolling history window: always fetched (each league keeps its `Range` of it). Older hours are kept
/// too while a league kept back to its start needs them (`history_floor`); the rest is deleted on every sync.
pub const HISTORY_DAYS: i64 = 30;
/// Furthest back the league's start is looked for (a PoE2 league runs ~3–4 months).
pub const MAX_HISTORY_DAYS: i64 = 180;
/// Hours kept before the main league's first digest: they show where it began (`query::league_age_h`
/// needs 6), and with this many in a row without the league its start is known.
pub const PRE_LEAGUE_H: i64 = 12;
/// One sync fetches hours older than the rolling window for at most this long, then reports `more`
/// and the auto-sync comes back soon (`lib.rs`); old pages take ~0.6 s each.
const OLDER_BUDGET: Duration = Duration::from_secs(180);
/// `kv` key: the oldest hour the CDN served, set when an older one came back empty.
const KV_OLDEST_AVAILABLE: &str = "ingest.oldest_available";
/// Gap between requests. The digests are CDN-cached permanently, but stay polite.
const REQUEST_GAP: Duration = Duration::from_millis(250);

#[derive(Debug, Clone, Serialize)]
pub struct Progress {
    pub done: usize,
    pub total: usize,
    pub hour: i64,
    pub start: i64,
    pub latest: i64,
    /// Why item names / gold fees / categories were not refreshed this time (prices still sync).
    pub items_error: Option<String>,
    /// Whether anything was written (hours or item data): when not, kept results stay valid.
    pub changed: bool,
    /// Fetching hours older than the rolling window (`hour` is the one reached): newer results are final.
    pub older: bool,
    /// The main league's start isn't reached yet: sync again soon to fetch more of it.
    pub more: bool,
    /// Commits of fetched hours so far this sync: when it moves, the stored data changed and open views
    /// can refresh mid-sync (the UI fills in while a backfill runs).
    pub stored: usize,
}

/// How far back to keep, and whether to look further back (see `history_floor`).
#[derive(Debug, PartialEq)]
pub struct Floor {
    /// Hours before this are deleted.
    pub keep_from: i64,
    /// The leagues kept back to their start whose start isn't stored yet, and the lowest hour to fetch
    /// while looking for it (None: no need).
    pub extend: Option<(Vec<String>, i64)>,
}

/// How much of a league's history is kept (and fetched): its last `hours`, or back to its start.
/// Set per league in the app (the gear by the league picker); unset = `auto_range`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Range {
    Hours { hours: i64 },
    Start,
}

/// The ranges a league can be set to besides its start: 2, 7, 14 and 30 days (the rolling window, the
/// most of every hour fetched anyway).
pub const RANGE_HOURS: [i64; 4] = [48, 7 * 24, 14 * 24, HISTORY_DAYS * 24];

/// One league's range: the one set, the automatic one and why.
#[derive(Debug, Clone, Serialize)]
pub struct LeagueRange {
    pub name: String,
    pub set: Option<Range>,
    pub auto: Range,
    pub auto_why: &'static str,
}

/// Leagues not set in the app: the main league (`query::default_league`) back to its start; leagues
/// picked in the app within `IN_USE_DAYS` the rolling window; others only their last `OTHER_LEAGUE_H`
/// (kept in full they'd be ~37% of the rows, indexed and written every hour). Before the app
/// has named a league (a CLI-only database), every other league keeps the rolling window.
fn auto_range(name: &str, main: Option<&str>, used: &BTreeMap<String, i64>) -> (Range, &'static str) {
    if main == Some(name) {
        (Range::Start, "the main league")
    } else if used.contains_key(name) {
        (
            Range::Hours {
                hours: HISTORY_DAYS * 24,
            },
            "shown in the last 7 days",
        )
    } else if used.is_empty() {
        (
            Range::Hours {
                hours: HISTORY_DAYS * 24,
            },
            "no league shown yet",
        )
    } else {
        (Range::Hours { hours: OTHER_LEAGUE_H }, "not shown in the last 7 days")
    }
}

/// Every stored league's range (`query::leagues` order).
pub fn league_ranges(conn: &Connection) -> Result<Vec<LeagueRange>> {
    Ok(effective_ranges(conn)?.into_iter().map(|(_, r)| r).collect())
}

fn effective_ranges(conn: &Connection) -> Result<Vec<(crate::query::LeagueInfo, LeagueRange)>> {
    let leagues = crate::query::leagues(conn)?;
    let main = crate::query::default_league(&leagues).map(|l| l.name.clone());
    let used = leagues_in_use(conn, cx::now())?;
    let set: BTreeMap<String, Range> = kv_json(conn, KV_RANGES)?;
    Ok(leagues
        .into_iter()
        .map(|l| {
            let (auto, auto_why) = auto_range(&l.name, main.as_deref(), &used);
            let r = LeagueRange {
                name: l.name.clone(),
                set: set.get(&l.name).copied(),
                auto,
                auto_why,
            };
            (l, r)
        })
        .collect())
}

impl LeagueRange {
    pub fn range(&self) -> Range {
        self.set.unwrap_or(self.auto)
    }
}

/// Sets `league`'s range (None: back to automatic). True when hours it now keeps were trimmed before:
/// they're forgotten so the next sync fetches them again (the caller starts one).
pub fn set_league_range(conn: &Connection, league: &str, range: Option<Range>) -> Result<bool> {
    if let Some(Range::Hours { hours }) = range
        && !RANGE_HOURS.contains(&hours)
    {
        anyhow::bail!("{hours} hours isn't one of the ranges offered");
    }
    let mut set: BTreeMap<String, Range> = kv_json(conn, KV_RANGES)?;
    match range {
        Some(r) => set.insert(league.to_string(), r),
        None => set.remove(league),
    };
    db::kv_set(conn, KV_RANGES, &serde_json::to_string(&set)?)?;
    restore_trimmed(conn)
}

/// From `history_floor` on: how far back each league's history goes is its range (`LeagueRange`).
/// A league kept back to its start whose first hour is within `PRE_LEAGUE_H` of the oldest stored one
/// (its start isn't stored yet): keep all it has and look further back, down to `MAX_HISTORY_DAYS` or
/// the oldest hour the CDN has. Once its start is stored, keep `PRE_LEAGUE_H` before it. Either way at
/// least the rolling window from `window_start` (every page holds every league). A new main league (the
/// next one's launch) is inside the window, so the old league's older hours go unless it's set to keep them.
pub fn history_floor(conn: &Connection, window_start: i64, latest: i64) -> Result<Floor> {
    let only_window = Floor {
        keep_from: window_start,
        extend: None,
    };
    let oldest: Option<i64> = conn.query_row("SELECT min(hour) FROM ingest_hour", [], |r| r.get(0))?;
    let Some(oldest) = oldest else { return Ok(only_window) };
    let mut keep_from = window_start;
    let mut unfinished = vec![];
    for (l, r) in effective_ranges(conn)? {
        if r.range() != Range::Start {
            continue;
        }
        let Some(first) = l.first_hour else { continue };
        if first - oldest >= PRE_LEAGUE_H * 3600 {
            keep_from = keep_from.min(first - PRE_LEAGUE_H * 3600);
        } else {
            // Below `oldest` too when its pages were forgotten to fetch another league's history again
            // (`restore_trimmed`): what it has is kept meanwhile.
            keep_from = keep_from.min(first.min(oldest));
            unfinished.push(l.name);
        }
    }
    if unfinished.is_empty() {
        return Ok(Floor {
            keep_from,
            extend: None,
        });
    }
    let available: Option<i64> = db::kv_get(conn, KV_OLDEST_AVAILABLE)?.and_then(|v| v.parse().ok());
    let lowest = (latest - (MAX_HISTORY_DAYS * 24 - 1) * 3600).max(available.unwrap_or(i64::MIN));
    Ok(Floor {
        keep_from,
        extend: (oldest > lowest).then_some((unfinished, lowest)),
    })
}

/// Hours kept by a league not shown lately and not set otherwise (`auto_range`).
pub const OTHER_LEAGUE_H: i64 = 48;
const IN_USE_DAYS: i64 = 7;
/// `kv` keys: league name → when the app last showed it (unix s); league name → the newest hour of it
/// deleted by `trim_leagues` (its rows up to there are gone while the hours' pages stay stored); league
/// name → its range when set in the app.
const KV_IN_USE: &str = "ingest.leagues_in_use";
const KV_TRIMMED_TO: &str = "ingest.leagues_trimmed_to";
const KV_RANGES: &str = "ingest.league_ranges";
/// Legacy key: the names of leagues trimmed to `OTHER_LEAGUE_H` (read once into `KV_TRIMMED_TO`).
const KV_TRIMMED_OLD: &str = "ingest.leagues_trimmed";

fn kv_json<T: serde::de::DeserializeOwned + Default>(conn: &Connection, k: &str) -> Result<T> {
    Ok(db::kv_get(conn, k)?
        .and_then(|v| serde_json::from_str(&v).ok())
        .unwrap_or_default())
}

fn latest_ingested(conn: &Connection) -> Result<Option<i64>> {
    Ok(conn.query_row("SELECT max(hour) FROM ingest_hour", [], |r| r.get(0))?)
}

/// League name → the newest hour of it trimmed away (the legacy name set read as trimmed to 48 h).
fn trimmed_to(conn: &Connection) -> Result<BTreeMap<String, i64>> {
    let mut t: BTreeMap<String, i64> = kv_json(conn, KV_TRIMMED_TO)?;
    let old: std::collections::BTreeSet<String> = kv_json(conn, KV_TRIMMED_OLD)?;
    if !old.is_empty()
        && let Some(latest) = latest_ingested(conn)?
    {
        for l in old {
            t.entry(l).or_insert(latest - OTHER_LEAGUE_H * 3600);
        }
        db::kv_set(conn, KV_TRIMMED_TO, &serde_json::to_string(&t)?)?;
        conn.execute("DELETE FROM kv WHERE k = ?1", [KV_TRIMMED_OLD])?;
    }
    Ok(t)
}

/// The leagues picked in the app within `IN_USE_DAYS`.
fn leagues_in_use(conn: &Connection, now: i64) -> Result<BTreeMap<String, i64>> {
    let mut used: BTreeMap<String, i64> = kv_json(conn, KV_IN_USE)?;
    used.retain(|_, t| now - *t < IN_USE_DAYS * 86_400);
    Ok(used)
}

/// The app shows `league`: unless set otherwise it keeps the rolling window from now on. True when
/// hours it now keeps had been trimmed (`restore_trimmed`; the caller starts a sync).
pub fn note_league_in_use(conn: &Connection, league: &str) -> Result<bool> {
    let now = cx::now();
    let mut used = leagues_in_use(conn, now)?;
    used.insert(league.to_string(), now);
    db::kv_set(conn, KV_IN_USE, &serde_json::to_string(&used)?)?;
    restore_trimmed(conn)
}

/// A trimmed league whose range now reaches hours it lost: those hours' `ingest_hour` rows are
/// forgotten so the next sync fetches their pages again (each holds every league; `INSERT OR REPLACE`
/// keeps the other leagues' rows as they were). Hours still below its range stay noted as trimmed, so a
/// range widened again later fetches them too. One transaction. True when any were forgotten.
pub fn restore_trimmed(conn: &Connection) -> Result<bool> {
    let tx = conn.unchecked_transaction()?;
    let mut trimmed = trimmed_to(&tx)?;
    let Some(latest) = latest_ingested(&tx)? else {
        return Ok(false);
    };
    let oldest: i64 = tx.query_row("SELECT min(hour) FROM ingest_hour", [], |r| r.get(0))?;
    let ranges = effective_ranges(&tx)?;
    let (mut any, mut changed) = (false, false);
    for (name, to) in trimmed.clone() {
        // Older than every stored hour: fetched like any missing hour, if its range reaches there.
        if to < oldest {
            trimmed.remove(&name);
            changed = true;
            continue;
        }
        // A league no longer listed (no hours left) only comes back with new hours.
        let Some((_, r)) = ranges.iter().find(|(l, _)| l.name == name) else {
            continue;
        };
        let from = match r.range() {
            Range::Hours { hours } => latest - (hours - 1) * 3600,
            Range::Start => oldest,
        };
        if from > to {
            continue;
        }
        any |= tx.execute(
            "DELETE FROM ingest_hour WHERE hour >= ?1 AND hour <= ?2",
            [from.max(oldest), to],
        )? > 0;
        if from > oldest {
            trimmed.insert(name, from - 3600);
        } else {
            trimmed.remove(&name);
        }
        changed = true;
    }
    if changed {
        db::kv_set(&tx, KV_TRIMMED_TO, &serde_json::to_string(&trimmed)?)?;
    }
    tx.commit()?;
    Ok(any)
}

/// `kv` key: set once `repair_trim_gaps` has run on this database.
const KV_GAPS_REPAIRED: &str = "ingest.trim_gaps_repaired";

/// Once per database: a league kept for a number of hours whose oldest row is newer than its range
/// start, with stored hours in between, is noted as trimmed up to just before that row, so
/// `restore_trimmed` fetches those hours again. Older builds dropped the whole trim note when a range
/// was widened only part of the way, so a later wider range never fetched the rest. A league that
/// simply didn't exist yet in those hours costs one refetch of them.
pub fn repair_trim_gaps(conn: &Connection) -> Result<()> {
    if db::kv_get(conn, KV_GAPS_REPAIRED)?.is_some() {
        return Ok(());
    }
    if let Some(latest) = latest_ingested(conn)? {
        let oldest: i64 = conn.query_row("SELECT min(hour) FROM ingest_hour", [], |r| r.get(0))?;
        let mut trimmed = trimmed_to(conn)?;
        let mut changed = false;
        for (l, r) in effective_ranges(conn)? {
            let (Range::Hours { hours }, Some(first)) = (r.range(), l.first_hour) else {
                continue;
            };
            let from = (latest - (hours - 1) * 3600).max(oldest);
            if first > from && !trimmed.get(&l.name).is_some_and(|&t| t >= first - 3600) {
                trimmed.insert(l.name, first - 3600);
                changed = true;
            }
        }
        if changed {
            db::kv_set(conn, KV_TRIMMED_TO, &serde_json::to_string(&trimmed)?)?;
        }
    }
    db::kv_set(conn, KV_GAPS_REPAIRED, "1")?;
    Ok(())
}

/// Deletes each league's hours older than its range (`LeagueRange`; leagues kept back to their start
/// are left to `history_floor`), noting how far (`KV_TRIMMED_TO`). Returns rows removed.
pub fn trim_leagues(conn: &mut Connection, latest: i64) -> Result<usize> {
    let ranges = effective_ranges(conn)?;
    let mut trimmed = trimmed_to(conn)?;
    let tx = conn.transaction()?;
    let mut n = 0;
    for (l, r) in &ranges {
        let Range::Hours { hours } = r.range() else { continue };
        let from = latest - (hours - 1) * 3600;
        let k = tx.execute(
            "DELETE FROM cx_hour WHERE league = ?1 AND hour < ?2",
            rusqlite::params![l.id, from],
        )?;
        if k > 0 {
            let t = trimmed.entry(l.name.clone()).or_insert(i64::MIN);
            *t = (*t).max(from - 3600);
            n += k;
        }
    }
    if n > 0 {
        db::kv_set(&tx, KV_TRIMMED_TO, &serde_json::to_string(&trimmed)?)?;
    }
    tx.commit()?;
    Ok(n)
}

/// A backfill commits at most this many hours at once, and at least every `FLUSH_EVERY`.
const FLUSH_HOURS: usize = 24;
const FLUSH_EVERY: Duration = Duration::from_secs(5);

pub async fn sync(
    conn: &Mutex<Connection>,
    client: &Client,
    mut on_progress: impl FnMut(&Progress),
) -> Result<Progress> {
    // Item names first (cheap no-op when fresh). A failure here (repoe-fork down, or its export
    // changed with a patch) must not stop the price sync: note it, keep the old item data, and
    // try again after `items::retry_secs`. A DB that never had item data gets the bundled copy first, so a
    // network that can't reach repoe-fork still shows names and gold fees.
    let mut items_error = None;
    let mut changed = db_call(conn, crate::items::apply_snapshot_if_needed)? > 0;
    if db_call(conn, |c| crate::items::needs_refresh(c))? {
        let res = match crate::items::download().await {
            Ok(d) => db_call(conn, |c| crate::items::apply(c, &d)).map(|_| ()),
            Err(e) => Err(e),
        };
        changed |= res.is_ok();
        if let Err(e) = res {
            let why = format!("{e:#}");
            db_call(conn, |c| crate::items::note_failure(c, &why))?;
            items_error = Some(why);
        }
    }

    let mut ids = Ids::default();
    let stored = |h: i64| db_call(conn, |c| db::fetched_hours(c, h, h)).is_ok_and(|s| !s.is_empty());
    let (latest, page) = cx::latest_ready_hour(client, stored).await?;
    let mut stored = 0;
    if let Some(page) = &page {
        db_call(conn, |c| cx::store_page(c, &mut ids, latest, page))?;
        changed = true;
        stored = 1;
    }

    let window_start = latest - (HISTORY_DAYS * 24 - 1) * 3600;
    // A league whose range now reaches hours it lost gets them back (also done when the app changes a
    // range or shows a league; here for a range grown by itself, e.g. a league becoming the main one).
    db_call(conn, |c| {
        repair_trim_gaps(c)?;
        restore_trimmed(c)
    })?;
    let floor = db_call(conn, |c| history_floor(c, window_start, latest))?;
    if db_call(conn, |c| prune(c, floor.keep_from))? > 0 {
        changed = true;
    }
    if db_call(conn, |c| trim_leagues(c, latest))? > 0 {
        changed = true;
    }
    // Hours below the oldest stored one are the older-history phase's (budgeted, below), also when a
    // league kept back to its start keeps rows under it while its pages are fetched again.
    let oldest: i64 = db_call(conn, |c| {
        Ok(c.query_row("SELECT min(hour) FROM ingest_hour", [], |r| r.get::<_, Option<i64>>(0))?)
    })?
    .unwrap_or(latest);
    let start = floor.keep_from.max(oldest.min(window_start));

    let have = db_call(conn, |c| db::fetched_hours(c, start, latest))?;
    let mut missing: Vec<i64> = (start..=latest).step_by(3600).filter(|h| !have.contains(h)).collect();
    missing.reverse();

    let mut p = Progress {
        done: 0,
        total: missing.len(),
        hour: latest,
        start,
        latest,
        items_error,
        changed,
        older: false,
        more: false,
        stored,
    };
    on_progress(&p);
    // Fetched pages wait here and are committed together (`cx::store_pages`), the lock held only
    // for the commit.
    let mut batch: Vec<(i64, cx::Page)> = vec![];
    let mut flushed = std::time::Instant::now();
    let flush = |batch: &mut Vec<(i64, cx::Page)>, ids: &mut Ids, p: &mut Progress| -> Result<()> {
        if !batch.is_empty() {
            let pages: Vec<(i64, &cx::Page)> = batch.iter().map(|(h, p)| (*h, p)).collect();
            db_call(conn, |c| cx::store_pages(c, ids, &pages))?;
            batch.clear();
            p.stored += 1;
        }
        Ok(())
    };
    // An hour that can't be fetched or read is skipped and reported, and the next sync tries it again
    // (stopping there, newest first, would leave a permanent hole behind it). Three failures in a row
    // stop the sync (the CDN or the network is down: no point asking for the rest).
    let (mut failed, mut in_row, mut last_err) = (0usize, 0usize, None::<anyhow::Error>);
    for h in missing {
        tokio::time::sleep(REQUEST_GAP).await;
        match client.page(h).await {
            Ok(Fetched::Ready(page)) => {
                batch.push((h, page));
                p.changed = true;
                in_row = 0;
            }
            Ok(_) => in_row = 0,
            Err(e) => {
                failed += 1;
                in_row += 1;
                last_err = Some(e.context(format!("hour {h}")));
                if in_row >= 3 {
                    flush(&mut batch, &mut ids, &mut p)?;
                    return Err(last_err
                        .unwrap()
                        .context("3 hours in a row couldn't be fetched: sync stopped"));
                }
            }
        }
        if batch.len() >= FLUSH_HOURS || flushed.elapsed() >= FLUSH_EVERY {
            flush(&mut batch, &mut ids, &mut p)?;
            flushed = std::time::Instant::now();
        }
        p.done += 1;
        p.hour = h;
        on_progress(&p);
    }
    flush(&mut batch, &mut ids, &mut p)?;
    // Then older than the window, back to the main league's start (only once the window is whole:
    // an hour that failed above is tried again next time first).
    if last_err.is_none()
        && let Some((leagues, lowest)) = db_call(conn, |c| history_floor(c, window_start, latest))?.extend
    {
        p.older = true;
        let began = std::time::Instant::now();
        let mut oldest: i64 = db_call(conn, |c| {
            Ok(c.query_row("SELECT min(hour) FROM ingest_hour", [], |r| r.get(0))?)
        })?;
        // Each league's first hour so far: all their starts are reached `PRE_LEAGUE_H` hours below the
        // lowest of them.
        let mut first: BTreeMap<String, i64> = BTreeMap::new();
        for league in leagues {
            let f = db_call(conn, |c| {
                Ok(c.query_row(
                    "SELECT min(c.hour) FROM cx_hour c JOIN league l ON l.id = c.league WHERE l.name = ?1",
                    [&league],
                    |r| r.get::<_, Option<i64>>(0),
                )?
                .unwrap_or(oldest))
            })?;
            first.insert(league, f);
        }
        let mut in_row = 0usize;
        loop {
            let need = first.values().min().copied().unwrap_or(oldest) - PRE_LEAGUE_H * 3600;
            if oldest <= need || oldest <= lowest {
                break;
            }
            if began.elapsed() >= OLDER_BUDGET {
                p.more = true;
                break;
            }
            let h = oldest - 3600;
            tokio::time::sleep(REQUEST_GAP).await;
            match client.page(h).await {
                Ok(Fetched::Ready(page)) => {
                    for m in &page.markets {
                        if let Some(f) = first.get_mut(&m.league) {
                            *f = h;
                        }
                    }
                    batch.push((h, page));
                    p.changed = true;
                    in_row = 0;
                }
                Ok(Fetched::NotYet) => {
                    // Nothing this far back: don't ask again.
                    flush(&mut batch, &mut ids, &mut p)?;
                    db_call(conn, |c| db::kv_set(c, KV_OLDEST_AVAILABLE, &oldest.to_string()))?;
                    break;
                }
                Err(e) => {
                    in_row += 1;
                    if in_row >= 3 {
                        flush(&mut batch, &mut ids, &mut p)?;
                        return Err(e.context(format!(
                            "hour {h}: 3 older hours in a row couldn't be fetched: sync stopped (the next sync goes on)"
                        )));
                    }
                    // Skipped: inside the kept span from now on, so the next sync's catch-up fetches it.
                    failed += 1;
                    last_err = Some(e.context(format!("hour {h}")));
                }
            }
            oldest = h;
            if batch.len() >= FLUSH_HOURS || flushed.elapsed() >= FLUSH_EVERY {
                flush(&mut batch, &mut ids, &mut p)?;
                flushed = std::time::Instant::now();
            }
            p.hour = h;
            on_progress(&p);
        }
        flush(&mut batch, &mut ids, &mut p)?;
    }
    // Pages fetched again for one league (`restore_trimmed`) brought the other leagues' older hours back too.
    if p.changed {
        db_call(conn, |c| trim_leagues(c, latest))?;
    }
    // Table statistics for SQLite's query planner (without them its plans are guesses). 0x10002 =
    // check every table, not only ones this connection queried; a full ANALYZE of cx_hour the first
    // time (~0.5 s), then ~2 ms unless a table's size has moved a lot. Best effort: a failure here
    // doesn't fail the sync.
    if p.changed {
        let _ = db_call(conn, |c| Ok(c.execute_batch("PRAGMA optimize=0x10002")?));
    }
    if let Some(e) = last_err {
        return Err(e.context(format!(
            "{failed} hour(s) couldn't be fetched (the rest synced; the next sync tries them again)"
        )));
    }
    Ok(p)
}

/// Deletes hours before `start`. Returns rows removed from cx_hour.
pub fn prune(conn: &mut Connection, start: i64) -> Result<usize> {
    let tx = conn.transaction()?;
    let n = tx.execute("DELETE FROM cx_hour WHERE hour < ?1", [start])?;
    tx.execute("DELETE FROM ingest_hour WHERE hour < ?1", [start])?;
    tx.commit()?;
    Ok(n)
}

/// Runs a short synchronous DB operation; the lock is never held across an await.
fn db_call<T>(conn: &Mutex<Connection>, f: impl FnOnce(&mut Connection) -> Result<T>) -> Result<T> {
    let mut g = conn.lock().map_err(|_| anyhow::anyhow!("db mutex poisoned"))?;
    f(&mut g)
}
