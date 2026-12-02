//! Data health: how old and how complete each data source is, in one report (`ledger health`, the
//! header's Data check). Built for patch days: a source that went stale or
//! changed shape shows here instead of as a quietly wrong number elsewhere. Local only: reads the
//! database and the cached files, never the network.
use crate::{craft, db, items, query, trade};
use anyhow::Result;
use rusqlite::{Connection, params};
use serde::Serialize;
use std::path::Path;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    Ok,
    /// Usable, but something is stale or left out.
    Warn,
    /// Missing or unusable.
    Error,
}

#[derive(Clone, Debug, Serialize)]
pub struct Check {
    pub area: &'static str,
    pub level: Level,
    /// One line: what's there and how old.
    pub summary: String,
    /// Lines worth reading when it isn't ok (names left out, pages missing …).
    pub detail: Vec<String>,
    /// What to do about it, when something can be done.
    pub fix: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct Health {
    /// League the market checks were read for (the given one, else the default).
    pub league: Option<String>,
    /// Its age in hours while it began inside the stored history (a new league).
    pub league_age_h: Option<i64>,
    pub checks: Vec<Check>,
}

/// The newest stored hour is stale past this (the newest page is ~1-2 h old at best: an hour's
/// digest is published after it ends; the app syncs every 10 min).
const STALE_MARKET_S: i64 = 2 * 3600;
const DAY_S: i64 = 86_400;
/// Item names shown in a check's detail before "… and N more".
const SHOW: usize = 12;

fn days(s: f64) -> String {
    if s < 1.0 {
        "today".into()
    } else {
        format!("{s:.0} d old")
    }
}

fn listed(mut v: Vec<String>) -> Vec<String> {
    let n = v.len();
    if n > SHOW {
        v.truncate(SHOW);
        v.push(format!("… and {} more", n - SHOW));
    }
    v
}

/// The report, for `league` (None = the default league: busiest seasonal one).
pub fn report(conn: &Connection, league: Option<&str>) -> Result<Health> {
    let now = crate::cx::now();
    let leagues = query::leagues(conn)?;
    let pick = match league {
        Some(n) => leagues.iter().find(|l| l.name == n),
        None => query::default_league(&leagues).or(leagues.first()),
    };
    let mut checks = vec![];

    // ---- market data
    let latest: Option<i64> = conn.query_row("SELECT max(hour) FROM ingest_hour", [], |r| r.get(0))?;
    let mut age_h = None;
    match (latest, pick) {
        (None, _) => checks.push(Check {
            area: "Market data",
            level: Level::Error,
            summary: "no exchange hours stored".into(),
            detail: vec![],
            fix: Some("Sync (the app syncs every 10 min; CLI: ledger sync)".into()),
        }),
        (Some(h), l) => {
            // A page covers the hour before it is published, so the newest is ~1-2 h old at best.
            let old = now - (h + 3600);
            let mut detail = vec![];
            if let Some(l) = l {
                let lat = query::latest_hour(conn, l.id)?.unwrap_or(h);
                age_h = query::league_age_h(conn, l.id, lat)?;
                detail.push(format!(
                    "{}: {} markets in the newest hour, {} hours stored",
                    l.name, l.markets_latest, l.hours_stored
                ));
                if let Some(a) = age_h {
                    detail.push(format!(
                        "New league: {a} h old (the launch calibration applies up to 240 h)"
                    ));
                }
            }
            let names: Vec<&str> = leagues.iter().map(|l| l.name.as_str()).collect();
            detail.push(format!("Leagues: {}", names.join(", ")));
            checks.push(Check {
                area: "Market data",
                level: if old > STALE_MARKET_S + 3600 {
                    Level::Warn
                } else {
                    Level::Ok
                },
                summary: format!("newest hour {} min old", old.max(0) / 60),
                detail,
                fix: (old > STALE_MARKET_S + 3600)
                    .then(|| "Sync (CLI: ledger sync); GGG may not have published the hour yet".into()),
            });
        }
    }

    // ---- item data (repoe-fork): names, gold fees, vendor gold
    {
        let kv = |k: &str| -> Result<Option<i64>> { Ok(db::kv_get(conn, k)?.and_then(|v| v.parse().ok())) };
        let fetched = kv("base_items_fetched_at")?;
        let failed = kv("base_items_failed_at")?;
        let mut detail = vec![];
        let mut level = Level::Ok;
        let mut fix = None;
        if let (Some(l), Some(h)) = (pick, latest) {
            // Items the league traded in the last 24 h that the item data doesn't know.
            let mut st = conn.prepare(
                // INDEXED BY: without it SQLite seeks the primary key by league and reads all 30
                // days (100 ms vs 6 ms).
                "WITH t(id) AS (SELECT a FROM cx_hour INDEXED BY cx_hour_by_hour WHERE league = ?1 AND hour > ?2
                                 UNION SELECT b FROM cx_hour INDEXED BY cx_hour_by_hour WHERE league = ?1 AND hour > ?2)
                 SELECT i.meta, i.name, i.gold_fee IS NULL FROM item i JOIN t ON t.id = i.id
                 WHERE i.name IS NULL OR i.gold_fee IS NULL ORDER BY i.meta",
            )?;
            let rows: Vec<(String, Option<String>, bool)> = st
                .query_map(params![l.id, h - DAY_S], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
                .collect::<rusqlite::Result<_>>()?;
            let no_fee: Vec<String> = rows
                .iter()
                .filter(|r| r.2)
                .map(|r| r.1.clone().unwrap_or_else(|| items::fallback_name(&r.0)))
                .collect();
            let no_name: Vec<String> = rows
                .iter()
                .filter(|r| r.1.is_none())
                .map(|r| items::fallback_name(&r.0))
                .collect();
            if !no_fee.is_empty() {
                level = Level::Warn;
                detail.push(format!(
                    "{} traded item(s) with no gold fee: Spreads and Arbitrage leave their markets out, Gold lists them as fee unknown",
                    no_fee.len()
                ));
                detail.extend(listed(no_fee));
            }
            if !no_name.is_empty() {
                level = Level::Warn;
                detail.push(format!(
                    "{} traded item(s) with no name (shown by their metadata id):",
                    no_name.len()
                ));
                detail.extend(listed(no_name));
            }
            if level == Level::Warn {
                let next = fetched.map_or(0, |t| (t + items::REFRESH_SECS - now).max(0));
                fix = Some(format!(
                    "Item data refreshes with a sync once it is 7 days old ({}); repoe-fork may lag a patch by days",
                    if next > 0 {
                        format!("next in {:.0} d", next as f64 / DAY_S as f64)
                    } else {
                        "due at the next sync".into()
                    }
                ));
            }
        }
        let snapshot = items::snapshot_applied(conn)?;
        if let Some(f) = failed.filter(|&f| fetched.is_none_or(|t| f > t)) {
            level = Level::Warn;
            let next = (f + items::retry_secs(conn)? - now).max(0);
            let when = if next >= 3600 {
                format!("in {:.0} h", next as f64 / 3600.0)
            } else if next > 0 {
                format!("in {} min", (next + 59) / 60)
            } else {
                "at the next sync".into()
            };
            let kept = if fetched.is_some() {
                "the old data is kept"
            } else if snapshot.is_some() {
                "the copy bundled with the app is used"
            } else {
                "no item data yet"
            };
            detail.insert(0, format!("The last download failed; {kept}; tried again {when}"));
            if let Some(why) = db::kv_get(conn, "base_items_error")? {
                detail.insert(1, format!("Error: {why}"));
            }
        }
        let summary = match (fetched, snapshot) {
            (Some(t), _) => format!("repoe-fork data {}", days((now - t) as f64 / DAY_S as f64)),
            (None, Some(made)) => {
                level = Level::Warn;
                format!(
                    "copy bundled with the app ({}; not downloaded yet)",
                    days((now - made) as f64 / DAY_S as f64)
                )
            }
            (None, None) => {
                level = Level::Error;
                "never downloaded".into()
            }
        };
        checks.push(Check {
            area: "Item data",
            level,
            summary,
            detail,
            fix,
        });
    }

    // ---- trade-site static data
    {
        use trade::static_data::{Kind, REFRESH, age, check, load_raw};
        let mut detail = vec![];
        let mut level = Level::Ok;
        let mut oldest = 0f64;
        let mut present = 0;
        for k in Kind::ALL {
            match (age(k), load_raw(k)) {
                (Some(a), Some(body)) => {
                    let d = a.as_secs_f64() / DAY_S as f64;
                    oldest = oldest.max(d);
                    present += 1;
                    match check(k, &body) {
                        Ok(n) => detail.push(format!("{}: {n}, {}", k.name(), days(d))),
                        Err(e) => {
                            level = Level::Error;
                            detail.push(format!("{}: {e}", k.name()));
                        }
                    }
                }
                _ => {
                    level = level.max_with(Level::Warn);
                    detail.push(format!("{}: not downloaded", k.name()));
                }
            }
        }
        let next = (REFRESH.as_secs_f64() / DAY_S as f64 - oldest).max(0.0);
        checks.push(Check {
            area: "Trade-site data",
            level,
            summary: if present == 0 {
                "not downloaded (Trade tab: refresh)".into()
            } else {
                format!("oldest file {}", days(oldest))
            },
            detail,
            fix: Some(if next > 0.0 {
                format!("Refresh (Trade tab) allowed in {next:.0} d (at most weekly)")
            } else {
                "Refresh allowed now (Trade tab, or ledger trade-data)".into()
            }),
        });
    }

    // ---- crafting data (poe2db + base list)
    {
        let st = craft::status();
        let mut detail = vec![];
        let mut level = if st.present { Level::Ok } else { Level::Error };
        match craft::poe2db::cached_coverage() {
            Some(Ok(c)) => {
                if !c.unread.is_empty() {
                    level = level.max_with(Level::Warn);
                    detail.push("Item classes in the base list with no Craft page (add a PAGES line in craft/poe2db.rs once poe2db has one):".into());
                    detail.extend(c.unread.iter().map(|(cl, n)| format!("{cl} ({n} bases)")));
                }
                if !c.known_unread.is_empty() {
                    let names: Vec<&str> = c.known_unread.iter().map(|(c, _)| c.as_str()).collect();
                    detail.push(format!(
                        "Not read since before 1.0 (check poe2db for a page after a patch): {}",
                        names.join(", ")
                    ));
                }
                if !c.empty.is_empty() {
                    level = level.max_with(Level::Warn);
                    detail.push(format!(
                        "Pages whose item class has no bases any more: {}",
                        c.empty.join(", ")
                    ));
                }
            }
            Some(Err(e)) => {
                level = Level::Error;
                detail.push(format!("base list unreadable: {e}"));
            }
            None => {}
        }
        if st.due > 0 && st.present {
            detail.push(format!("{} of {} files are a week old", st.due, st.total));
        }
        checks.push(Check {
            area: "Crafting data",
            level,
            summary: match st.age_days {
                Some(d) => format!("poe2db pages: oldest {}", days(d)),
                None => format!("{} of {} files missing", st.due, st.total),
            },
            detail,
            fix: Some(if st.can_refresh {
                "Refresh allowed (Craft tab) for the files a week old".into()
            } else {
                format!(
                    "Refresh (Craft tab) allowed in {:.0} d",
                    (7.0 - st.age_days.unwrap_or(0.0)).max(0.0)
                )
            }),
        });
        let coe = craft::coe_status();
        checks.push(Check {
            area: "Craft of Exile data",
            level: Level::Ok,
            summary: match (coe.present, coe.age_days) {
                (true, Some(d)) => format!("downloaded {}", days(d)),
                _ => "not downloaded (only needed to import its simulator)".into(),
            },
            detail: coe
                .last_modified
                .map(|m| vec![format!("Craft of Exile last changed it {m}")])
                .unwrap_or_default(),
            fix: None,
        });
    }

    // ---- Path of Building
    checks.push(pob_check(
        &crate::pob::pob_src(),
        &dirs::home_dir()
            .unwrap_or_default()
            .join("Games")
            .join("PathOfBuilding-PoE2"),
    ));

    Ok(Health {
        league: pick.map(|l| l.name.clone()),
        league_age_h: age_h,
        checks,
    })
}

impl Level {
    fn max_with(self, o: Level) -> Level {
        let r = |l: Level| match l {
            Level::Ok => 0,
            Level::Warn => 1,
            Level::Error => 2,
        };
        if r(o) > r(self) { o } else { self }
    }
}

/// `<Version number="0.23.1" …/>` in a PoB manifest.
fn manifest_version(dir: &Path) -> Option<String> {
    let m = std::fs::read_to_string(dir.join("manifest.xml")).ok()?;
    let at = m.find("<Version number=\"")? + 17;
    Some(m[at..].split('"').next()?.to_string())
}

/// The newest tree in `treeVersionList = { "0_1", … }` (src/GameVersions.lua).
fn latest_tree(src: &Path) -> Option<String> {
    let g = std::fs::read_to_string(src.join("src").join("GameVersions.lua")).ok()?;
    let line = g.lines().find(|l| l.trim_start().starts_with("treeVersionList"))?;
    let list = &line[line.find('{')? + 1..line.find('}')?];
    Some(
        list.split(',')
            .filter_map(|v| v.trim().strip_prefix('"')?.strip_suffix('"'))
            .next_back()?
            .to_string(),
    )
}

/// The checkout's commit: `.git/HEAD` → ref file or packed-refs (no git process).
fn git_head(src: &Path) -> Option<String> {
    let git = src.join(".git");
    let head = std::fs::read_to_string(git.join("HEAD")).ok()?;
    let head = head.trim();
    let Some(r) = head.strip_prefix("ref: ") else {
        return Some(head.chars().take(8).collect());
    };
    let sha = std::fs::read_to_string(git.join(r)).ok().or_else(|| {
        let p = std::fs::read_to_string(git.join("packed-refs")).ok()?;
        p.lines()
            .find(|l| l.ends_with(r))
            .map(|l| l.split(' ').next().unwrap_or("").to_string())
    })?;
    let branch = r.rsplit('/').next().unwrap_or(r);
    Some(format!("{branch} {}", sha.trim().chars().take(8).collect::<String>()))
}

fn pob_check(src: &Path, installed: &Path) -> Check {
    let mut detail = vec![];
    let problem = crate::pob::setup_problem();
    let ver = manifest_version(src);
    let tree = latest_tree(src);
    let inst = manifest_version(installed);
    if let Some(h) = git_head(src) {
        detail.push(format!("Source {} at {h}", src.display()));
    }
    if let Some(t) = &tree {
        detail.push(format!("Newest passive tree in it: {t}"));
    }
    let mut level = if problem.is_some() { Level::Error } else { Level::Ok };
    match (&ver, &inst) {
        (Some(v), Some(i)) if v != i => {
            level = level.max_with(Level::Warn);
            detail.push(format!("The installed PoB (Send to game, wine) is {i}, the source {v}"));
        }
        (_, Some(i)) => detail.push(format!("Installed PoB (wine): {i}")),
        _ => {}
    }
    Check {
        area: "Path of Building",
        level,
        summary: match (&problem, &ver) {
            (Some(p), _) => p.clone(),
            (None, Some(v)) => format!("PoB PoE2 {v}, tree {}", tree.as_deref().unwrap_or("?")),
            (None, None) => "source found, version unknown".into(),
        },
        detail,
        fix: Some("After a PoB release: scripts/pob-update.sh (pulls, runs the sidecar tests)".into()),
    }
}
