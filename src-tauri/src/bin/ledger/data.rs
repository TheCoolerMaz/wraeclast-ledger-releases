//! Exchange data: sync, backfill, item data, data health, leagues and the history kept per league.

use crate::cli::fmt_hour;
use anyhow::{Context, Result, bail};
use rusqlite::Connection;
use std::path::Path;
use std::sync::Mutex;
use wraeclast_ledger_lib::{cx, db, health, ingest, query};

/// `ledger sync`: backfill and catch up the stored window for every league, progress on stderr.
pub async fn sync(conn: Connection, path: &Path) -> Result<()> {
    let conn = Mutex::new(conn);
    let client = cx::Client::new()?;
    eprintln!("db: {}", path.display());
    // Syncs again while older hours of the main league are left (each sync fetches them for
    // at most `ingest::OLDER_BUDGET`, as the app does).
    loop {
        let (mut last, mut older_n) = (0, 0usize);
        let p = ingest::sync(&conn, &client, |p| {
            if p.older {
                older_n += 1;
                if older_n % 50 == 1 {
                    eprintln!("older history: now at {}", fmt_hour(p.hour));
                }
            } else if p.done == 0 || p.done == p.total || p.done - last >= 50 {
                last = p.done;
                eprintln!(
                    "{}/{} hours (window {} .. {}, now at {})",
                    p.done,
                    p.total,
                    fmt_hour(p.start),
                    fmt_hour(p.latest),
                    fmt_hour(p.hour)
                );
            }
        })
        .await?;
        eprintln!(
            "done: {} hours fetched{}",
            p.done,
            if p.older {
                format!(", older history back to {}", fmt_hour(p.hour))
            } else {
                String::new()
            }
        );
        if let Some(e) = &p.items_error {
            eprintln!("item data (names / gold fees) not downloaded; ledger health says what is used meanwhile: {e}");
        }
        if !p.more {
            break;
        }
    }
    Ok(())
}

/// `ledger backfill FROM_HOUR HOURS`: fetch a fixed past window into `$WL_DB` (required; never the live DB).
pub async fn backfill(conn: Connection, args: &[String]) -> Result<()> {
    let arg = |i: usize| args.get(i).map(String::as_str);
    // A fixed past window into a separate DB (e.g. a league's first week for the backtest).
    // No pruning, no item refresh; refuses the live DB, whose sync would prune it again.
    if std::env::var("WL_DB").is_err() {
        bail!("backfill writes outside the rolling window: set WL_DB to a separate database");
    }
    let from = cx::floor_hour(arg(1).context("FROM_HOUR (unix) required")?.parse()?);
    let hours: i64 = arg(2).context("HOURS required")?.parse()?;
    let to = from + (hours - 1) * 3600;
    let have = db::fetched_hours(&conn, from, to)?;
    let mut conn = conn;
    let client = cx::Client::new()?;
    let mut ids = db::Ids::default();
    let (mut done, mut empty) = (0, 0);
    for h in (from..=to).step_by(3600).filter(|h| !have.contains(h)) {
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        match client.page(h).await? {
            cx::Fetched::Ready(page) => {
                cx::store_page(&mut conn, &mut ids, h, &page)?;
                done += 1;
            }
            cx::Fetched::NotYet => empty += 1,
        }
        if (done + empty) % 50 == 0 {
            eprintln!("{} fetched, now at {}", done, fmt_hour(h));
        }
    }
    eprintln!(
        "done: {done} hours fetched, {empty} not published, {} already stored ({} .. {})",
        have.len(),
        fmt_hour(from),
        fmt_hour(to)
    );
    Ok(())
}

/// `ledger items-snapshot OUT`: download the item data and write the copy bundled into the app.
pub async fn items_snapshot(args: &[String]) -> Result<()> {
    let out = args.get(1).context("usage: ledger items-snapshot OUT")?;
    let d = wraeclast_ledger_lib::items::download().await?;
    let json = wraeclast_ledger_lib::items::snapshot_json(&d)?;
    std::fs::write(out, &json)?;
    eprintln!(
        "wrote {out}: {} items, {} KB",
        json.lines().count().saturating_sub(3),
        json.len() / 1024
    );
    Ok(())
}

/// `ledger health [LEAGUE] [--json]`: every source's age and completeness (local only); exits 1 on an error.
pub fn health(conn: &Connection, args: &[String]) -> Result<()> {
    // Data health (local only): every source's age and completeness. LEAGUE defaults to
    // the busiest seasonal one. Exit code 1 when a check is an error.
    let json = args.iter().any(|a| a == "--json");
    let league = args.iter().skip(1).find(|a| *a != "--json").map(String::as_str);
    let h = health::report(conn, league)?;
    if json {
        println!("{}", serde_json::to_string_pretty(&h)?);
    } else {
        use health::Level;
        println!(
            "Data health for {}{}",
            h.league.as_deref().unwrap_or("(no league)"),
            h.league_age_h.map(|a| format!(" ({a} h old)")).unwrap_or_default()
        );
        for c in &h.checks {
            let tag = match c.level {
                Level::Ok => "ok  ",
                Level::Warn => "WARN",
                Level::Error => "ERR ",
            };
            println!("{tag} {:<20} {}", c.area, c.summary);
            if c.level != Level::Ok || std::env::var_os("WL_VERBOSE").is_some() {
                for d in &c.detail {
                    println!("       {d}");
                }
                if let Some(f) = &c.fix {
                    println!("     → {f}");
                }
            }
        }
    }
    if h.checks.iter().any(|c| c.level == health::Level::Error) {
        std::process::exit(1);
    }
    Ok(())
}

/// `ledger leagues [--default]`: stored leagues and their coverage, or only the default league's name.
pub fn leagues(conn: &Connection, args: &[String]) -> Result<()> {
    let arg = |i: usize| args.get(i).map(String::as_str);
    if arg(1) == Some("--default") {
        // The busiest seasonal league (what scripts default to; the app also switches to a
        // seasonal league the first time it appears).
        let ls = query::leagues(conn)?;
        println!(
            "{}",
            query::default_league(&ls)
                .or(ls.first())
                .context("no league stored")?
                .name
        );
        return Ok(());
    }
    for l in query::leagues(conn)? {
        println!(
            "{:<40} markets(latest)={:<5} hours={}",
            l.name, l.markets_latest, l.hours_stored
        );
    }
    Ok(())
}

/// `ledger league-range [LEAGUE RANGE]`: history kept per league; with arguments, sets one first.
pub fn league_range(conn: &Connection, args: &[String]) -> Result<()> {
    let arg = |i: usize| args.get(i).map(String::as_str);
    // History kept per league (the app's gear by the league picker): list, or set one.
    if let Some(league) = arg(1) {
        let r = match arg(2).context("RANGE required: auto, 48, 168, 336, 720 (hours) or start")? {
            "auto" => None,
            "start" => Some(ingest::Range::Start),
            h => Some(ingest::Range::Hours {
                hours: h.parse().context("RANGE: auto, start or hours")?,
            }),
        };
        let refetch = ingest::set_league_range(conn, league, r)?;
        if refetch {
            eprintln!("hours {league} lost are fetched again by the next sync");
        }
    }
    for r in ingest::league_ranges(conn)? {
        let show = |r: ingest::Range| match r {
            ingest::Range::Start => "league start".to_string(),
            ingest::Range::Hours { hours } => format!("{hours} h"),
        };
        let set = r
            .set
            .map(show)
            .unwrap_or_else(|| format!("auto: {} ({})", show(r.auto), r.auto_why));
        println!("{:<40} {set}", r.name);
    }
    Ok(())
}
