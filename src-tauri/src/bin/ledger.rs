//! Headless CLI over the same database as the GUI (handy for testing the pipeline).
//!
//!   ledger sync                          backfill + catch up the last 30 days (all leagues)
//!   ledger backfill FROM_HOUR HOURS      fetch a fixed past window (unix start hour) into $WL_DB
//!                                        (required; never the live DB): no pruning, no item refresh
//!   ledger leagues [--default]           stored leagues and coverage (--default: the busiest seasonal
//!                                        league's name only, what scripts default to)
//!   ledger items-snapshot OUT            download the item data (repoe-fork) and write the copy bundled into the
//!                                        app for networks that can't reach it (src-tauri/data/items-snapshot.json)
//!   ledger league-range [LEAGUE RANGE]  history kept per league (RANGE: auto, 48, 168, 336, 720 hours or
//!                                        start); without arguments, lists them
//!   ledger health [LEAGUE] [--json]      data health: age and completeness of every source (local only;
//!                                        WL_VERBOSE=1 shows detail for ok checks too; exit 1 on an error)
//!   ledger board LEAGUE [UNIT] [N]       top N items by volume, valued in UNIT (default Divine Orb, 25;
//!                                         --json: every row, the Market tab's payload)
//!   ledger series LEAGUE ITEM QUOTE [H]  last H hourly points (default 24; bridged if no direct pair;
//!                                         --json: the Market chart's payload)
//!   ledger flips LEAGUE [N] [SHARE%] [ORDER_DIV] [DIV_PER_1M_GOLD]
//!                                        top N range flips and loops by net profit/h
//!   ledger liquidity LEAGUE [NAME|--json] last 7 days per item: hours with a sale, units, Divine traded, hourly price quartiles
//!   ledger markets LEAGUE [NAME|--json]   24h per item and currency (Divine / Exalted / Chaos): median, instant buy / sell
//!   ledger gold LEAGUE [N|--json]        exchange items by Divine per 1M gold (vendor pays 11%
//!                                        of Cost, no Omen, net of the exchange fee); --json = the
//!                                        GUI's Gold tab payload
//!   ledger flip LEAGUE ITEM_A ITEM_B     drill-down: ratios, time of day, daily history
//!   ledger flips-json LEAGUE [AS_OF]     the GUI's flips payload as JSON (for testing). AS_OF =
//!                                        unix hour or -N (N hours before the newest): the payload
//!                                        as it was then, from hours <= AS_OF only (backtest).
//!                                        Tuning overrides (env): WL_ANCHOR_HOURS, WL_RECENT_H,
//!                                        WL_MIN_END_SHARE, WL_EARLY_WINDOW=0 (no shorter window in a league's first day),
//!                                        WL_LADDER_A_FLOW=1 (ladder flow on item a's side: the old).
//!
//! Trade site (undocumented API; each command = one explicit action, see trade/mod.rs):
//!   ledger trade-data [items|static|stats|filters|all]   download static data if missing or
//!                                        > 1 week old (default: all four, like the GUI button)
//!   ledger trade-search LEAGUE TEXT [--status available|securable|online|any] [--category ID]
//!                                        [--no-fetch]   search, then (5 s later) fetch the first 10
//!   ledger trade-fetch LEAGUE QUERY_ID ID[,ID...]   fetch up to 10 listings of an earlier search
//!   ledger trade-price [FILE|-] [--json] [--send LEAGUE] [--status S]   price check of copied
//!                                        item text (file or stdin): prints the parsed item, the
//!                                        filled-in filter state (every filter and stat row, on/off)
//!                                        and the query; --json prints the GUI's PriceCheck JSON;
//!                                        --send searches it (and fetches the first 10 after 5 s)
//!   ledger trade-query FILE|- [--send LEAGUE] [--no-fetch]   a filter state as JSON (the GUI's
//!                                        FilterState, e.g. `trade-price --json | jq .state`):
//!                                        prints it and its query; --send searches it
//!   ledger trade-rows LEAGUE FILE        a saved fetch response → the GUI's listing rows as JSON
//!                                        (no request; currency names/values from the local cache)
//!   ledger trade-limits                  limiter state of this process
//!   $WL_TRADE_DUMP=DIR saves every raw response + headers to DIR.
//!
//! Crafting data (Craft of Exile's poec_data.json; one explicit action, at most weekly):
//!   ledger craft-data [--status | --from FILE]   download it if missing or > 1 week old; --status
//!                                        only reports; --from caches a file downloaded earlier
//!   ledger craft-pool BASE_ID|NAME [--json]   one base's pool: tiers, weights, ranges
//!   ledger craft-search-data [--json]        what the in-game search can match: gear lines, waystone / tablet mods
//!   ledger craft-import FILE|- [--json]   a Craft of Exile simulator export read against the
//!                                        data: base, steps, what isn't read (offline)

use anyhow::{Context, Result, bail};
use std::sync::Mutex;
use wraeclast_ledger_lib::flips::payload::{Knobs, compute_flips_at};
use wraeclast_ledger_lib::flips::{Assumptions, at_share};
use wraeclast_ledger_lib::{compute_flip_detail, compute_flips, craft, cx, db, db_path, find_item, health, ingest, query, trade};

fn print_limits() {
    for v in trade::limits() {
        let lim: Vec<String> = v.limits.iter().map(|l| format!("{}/{}s used {}", l.max, l.window_s, l.used)).collect();
        print!("  {:<8} {:<7} wait {:>5.1}s  [{}]", v.policy.name(), v.state, v.wait_s, lim.join(", "));
        if let Some(r) = &v.reason {
            print!("  {r}");
        }
        println!();
        for (k, h) in &v.last_headers {
            println!("           {k}: {h}");
        }
        if let Some(r) = &v.last_429 {
            let ours: Vec<String> = r.ours.iter().map(|l| format!("{}/{} per {}s", l.used, l.max, l.server_window_s)).collect();
            println!("           last 429 at {}: ours then {}; body {}", trade::limiter::fmt_utc_hm(r.at_unix), ours.join(", "), r.body);
            for (k, h) in &r.headers {
                println!("             {k}: {h}");
            }
        }
    }
}

/// `--flag value` lookup; the remaining positional args.
fn split_flags(args: &[String]) -> (Vec<String>, std::collections::HashMap<String, String>) {
    let (mut pos, mut flags) = (Vec::new(), std::collections::HashMap::new());
    let mut it = args.iter();
    while let Some(a) = it.next() {
        if let Some(k) = a.strip_prefix("--") {
            let v = if matches!(k, "no-fetch" | "json" | "no-res" | "no-attr" | "corrupted" | "runes") { String::new() } else { it.next().cloned().unwrap_or_default() };
            flags.insert(k.to_string(), v);
        } else {
            pos.push(a.clone());
        }
    }
    (pos, flags)
}

async fn fetch_and_print(conn: &rusqlite::Connection, league: &str, qid: &str, ids: &[String]) -> Result<()> {
    let names = trade::currency_names();
    let div = trade::currency_div(conn, league, &names)?;
    let rows = trade::fetch(qid, ids).await;
    print_limits();
    let now = cx::now();
    println!("{:<44} {:>10} {:<18} {:>10} {:>5} {:>6} {:<8} instant", "item", "price", "currency", "div", "stack", "age", "seller");
    for x in rows?.iter().map(|f| trade::types::listing_row(f, &names, &div)) {
        let item = if x.name.is_empty() { x.type_line.clone() } else { format!("{} {}", x.name, x.base_type) };
        println!(
            "{:<44} {:>10} {:<18} {:>10} {:>5} {:>6} {:<8} {}",
            item,
            x.price_amount.map(|a| format!("{a}")).unwrap_or("-".into()),
            x.price_currency_name.or(x.price_currency).unwrap_or("no price".into()),
            x.price_div.map(|d| format!("{d:.3}")).unwrap_or("-".into()),
            x.stack_size.map(|s| s.to_string()).unwrap_or_default(),
            parse_iso_unix(&x.indexed).map(|t| age_str(now - t)).unwrap_or("?".into()),
            x.seller,
            if x.instant_buyout { "yes" } else { "" }
        );
    }
    Ok(())
}

fn bounds(min: Option<f64>, max: Option<f64>) -> String {
    match (min, max) {
        (Some(a), Some(b)) => format!(">= {a} <= {b}"),
        (Some(a), None) => format!(">= {a}"),
        (None, Some(b)) => format!("<= {b}"),
        _ => String::new(),
    }
}

/// Every filter and stat row of a state, on/off.
fn print_state(st: &trade::filters::FilterState) {
    println!("status {:?}; search box {:?}", st.status, st.term);
    for (gid, g) in &st.groups {
        println!("  {gid}{}", if g.enabled { "" } else { " (group off)" });
        for (fid, v) in &g.filters {
            let val = match (&v.option, &v.input) {
                (Some(o), _) if v.min.is_none() && v.max.is_none() => o.clone(),
                (Some(o), _) => format!("{o} {}", bounds(v.min, v.max)),
                (None, Some(t)) => format!("\"{t}\""),
                _ => bounds(v.min, v.max),
            };
            println!("    [{}] {fid:<18} {val:<16}{}", if v.enabled { "x" } else { " " }, v.note.as_ref().map(|n| format!("  -- {n}")).unwrap_or_default());
        }
    }
    for (i, g) in st.stats.iter().enumerate() {
        let range = match g.count_text() {
            Some(t) => format!(": {t} (min {}{})", bounds(g.min, g.max), if g.auto_min { ", automatic" } else { ", edited" }),
            None if g.kind.has_group_range() => format!(" {}", bounds(g.min, g.max)),
            None => String::new(),
        };
        println!("  stat group {} {}{range}{}", i + 1, g.kind.name(), if g.enabled { "" } else { " (off)" });
        for r in &g.rows {
            println!(
                "    [{}] {:<10} {:<52} {:<12} {}{}{}{}",
                if r.enabled && !r.ids.is_empty() { "x" } else { " " },
                r.group,
                r.line.replace('\n', " / "),
                bounds(r.min, r.max),
                if r.ids.is_empty() { "UNMATCHED".to_string() } else { r.ids.join("|") },
                r.weight.map(|w| format!(" weight {w}")).unwrap_or_default(),
                if r.negated { " (negated)" } else { "" },
                r.note.as_ref().map(|n| format!("  -- {n}")).unwrap_or_default(),
            );
        }
    }
    println!("searches: {}", trade::filters::describe(st));
}

fn print_price_check(pc: &trade::price_check::PriceCheck) {
    let it = &pc.item;
    println!(
        "{:?} {} | {} | class {} | category {} | ilvl {} | {}{}{}",
        it.rarity,
        it.name,
        it.base_type,
        it.item_class.as_deref().unwrap_or("-"),
        it.category.as_deref().unwrap_or("-"),
        it.item_level.map(|v| v.to_string()).unwrap_or("-".into()),
        if it.advanced { "advanced text" } else { "plain text" },
        if it.corrupted { ", corrupted" } else { "" },
        if it.fractured { ", fractured" } else { "" },
    );
    println!("kind {:?}; mod lines matched {}/{}", pc.kind, pc.matched, pc.lines);
    print_state(&pc.state);
    for n in &pc.notes {
        println!("  note: {n}");
    }
    if !pc.other_text.is_empty() {
        println!("  other text (not mods): {}", pc.other_text.len());
    }
}

/// Searches a state, then (5 s later, CLI pacing) fetches the first 10.
async fn send_state(conn: &rusqlite::Connection, league: &str, st: &trade::filters::FilterState, no_fetch: bool) -> Result<()> {
    let res = trade::search(league, st).await;
    print_limits();
    let (r, hit) = res?;
    println!("search {}: {} results{}{}", r.id, r.total, if r.inexact { " (inexact)" } else { "" }, if hit { " (cached)" } else { "" });
    if r.result.is_empty() || no_fetch {
        return Ok(());
    }
    eprintln!("waiting 5 s before fetch...");
    tokio::time::sleep(std::time::Duration::from_millis(5200)).await;
    let ids: Vec<String> = r.result.iter().take(trade::FETCH_MAX).cloned().collect();
    fetch_and_print(conn, league, &r.id, &ids).await
}

fn read_input(path: Option<&str>) -> Result<String> {
    Ok(match path {
        None | Some("-") => {
            let mut s = String::new();
            std::io::Read::read_to_string(&mut std::io::stdin(), &mut s)?;
            s
        }
        Some(f) => std::fs::read_to_string(f).with_context(|| format!("read {f}"))?,
    })
}

fn age_str(a: i64) -> String {
    if a < 3600 { format!("{}m", a / 60) } else if a < 172_800 { format!("{}h", a / 3600) } else { format!("{}d", a / 86_400) }
}

fn parse_iso_unix(s: &str) -> Option<i64> {
    // "2026-11-15T12:34:56Z"
    let b = s.as_bytes();
    if b.len() < 19 {
        return None;
    }
    let n = |r: std::ops::Range<usize>| s.get(r)?.parse::<i64>().ok();
    let (y, m, d, hh, mm, ss) = (n(0..4)?, n(5..7)?, n(8..10)?, n(11..13)?, n(14..16)?, n(17..19)?);
    let (y2, m2) = if m <= 2 { (y - 1, m + 9) } else { (y, m - 3) };
    let era = y2.div_euclid(400);
    let yoe = y2 - era * 400;
    let doy = (153 * m2 + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some((era * 146_097 + doe - 719_468) * 86_400 + hh * 3600 + mm * 60 + ss)
}

fn fmt_hour(h: i64) -> String {
    // UTC, YYYY-MM-DD HH:00 without pulling in a date crate.
    let days = h.div_euclid(86_400);
    let hh = h.rem_euclid(86_400) / 3600;
    let (y, m, d) = civil_from_days(days);
    format!("{y:04}-{m:02}-{d:02} {hh:02}:00Z")
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (yoe + era * 400 + i64::from(m <= 2), m, d)
}

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let path = db_path();
    let conn = db::open(&path)?;
    let arg = |i: usize| args.get(i).map(String::as_str);

    match arg(0) {
        Some("sync") => {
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
                        eprintln!("{}/{} hours (window {} .. {}, now at {})", p.done, p.total, fmt_hour(p.start), fmt_hour(p.latest), fmt_hour(p.hour));
                    }
                })
                .await?;
                eprintln!("done: {} hours fetched{}", p.done, if p.older { format!(", older history back to {}", fmt_hour(p.hour)) } else { String::new() });
                if let Some(e) = &p.items_error {
                    eprintln!("item data (names / gold fees) not downloaded; ledger health says what is used meanwhile: {e}");
                }
                if !p.more {
                    break;
                }
            }
        }
        Some("backfill") => {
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
            eprintln!("done: {done} hours fetched, {empty} not published, {} already stored ({} .. {})", have.len(), fmt_hour(from), fmt_hour(to));
        }
        Some("items-snapshot") => {
            let out = args.get(1).context("usage: ledger items-snapshot OUT")?;
            let d = wraeclast_ledger_lib::items::download().await?;
            let json = wraeclast_ledger_lib::items::snapshot_json(&d)?;
            std::fs::write(out, &json)?;
            eprintln!("wrote {out}: {} items, {} KB", json.lines().count().saturating_sub(3), json.len() / 1024);
        }
        Some("health") => {
            // Data health (local only): every source's age and completeness. LEAGUE defaults to
            // the busiest seasonal one. Exit code 1 when a check is an error.
            let json = args.iter().any(|a| a == "--json");
            let league = args.iter().skip(1).find(|a| *a != "--json").map(String::as_str);
            let h = health::report(&conn, league)?;
            if json {
                println!("{}", serde_json::to_string_pretty(&h)?);
            } else {
                use health::Level;
                println!("Data health for {}{}", h.league.as_deref().unwrap_or("(no league)"), h.league_age_h.map(|a| format!(" ({a} h old)")).unwrap_or_default());
                for c in &h.checks {
                    let tag = match c.level { Level::Ok => "ok  ", Level::Warn => "WARN", Level::Error => "ERR " };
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
        }
        Some("leagues") => {
            if arg(1) == Some("--default") {
                // The busiest seasonal league (what scripts default to; the app also switches to a
                // seasonal league the first time it appears).
                let ls = query::leagues(&conn)?;
                println!("{}", query::default_league(&ls).or(ls.first()).context("no league stored")?.name);
                return Ok(());
            }
            for l in query::leagues(&conn)? {
                println!("{:<40} markets(latest)={:<5} hours={}", l.name, l.markets_latest, l.hours_stored);
            }
        }
        Some("league-range") => {
            // History kept per league (the app's gear by the league picker): list, or set one.
            if let Some(league) = arg(1) {
                let r = match arg(2).context("RANGE required: auto, 48, 168, 336, 720 (hours) or start")? {
                    "auto" => None,
                    "start" => Some(ingest::Range::Start),
                    h => Some(ingest::Range::Hours { hours: h.parse().context("RANGE: auto, start or hours")? }),
                };
                let refetch = ingest::set_league_range(&conn, league, r)?;
                if refetch {
                    eprintln!("hours {league} lost are fetched again by the next sync");
                }
            }
            for r in ingest::league_ranges(&conn)? {
                let show = |r: ingest::Range| match r {
                    ingest::Range::Start => "league start".to_string(),
                    ingest::Range::Hours { hours } => format!("{hours} h"),
                };
                let set = r.set.map(show).unwrap_or_else(|| format!("auto: {} ({})", show(r.auto), r.auto_why));
                println!("{:<40} {set}", r.name);
            }
        }
        Some("board") => {
            let json = args.iter().any(|a| a == "--json");
            let pos: Vec<&str> = args.iter().map(String::as_str).filter(|a| *a != "--json").collect();
            let league = pos.get(1).copied().context("league required")?;
            let unit = pos.get(2).copied().unwrap_or("Divine Orb");
            let n: usize = pos.get(3).map(|s| s.parse()).transpose()?.unwrap_or(25);
            let l = db::league_id(&conn, league)?.context("unknown league")?;
            let u = find_item(&conn, unit)?.context("unknown unit item")?;
            let latest = query::latest_hour(&conn, l)?.context("no data")?;
            let rows = query::market(&conn, l, u, latest)?;
            if json {
                // The Market tab's payload (every row; N is ignored).
                println!("{}", serde_json::to_string(&rows)?);
                return Ok(());
            }
            println!("{league}: {} items valued in {unit}, 24h to {}", rows.len(), fmt_hour(latest));
            println!("{:<34} {:>12} {:>8} {:>12} {:>5} {:>4} {:>10}", "item", "value", "24h%", "vol 24h", "hrs", "mkts", "stock");
            for r in rows.into_iter().take(n) {
                println!(
                    "{:<34} {:>12.5} {:>8} {:>12.1} {:>5} {:>4} {:>10}",
                    r.name,
                    r.value,
                    r.change_pct.map(|c| format!("{c:+.1}")).unwrap_or("-".into()),
                    r.vol_24h,
                    r.hours_traded_24h,
                    r.pairs,
                    r.stock
                );
            }
        }
        Some("liquidity") => {
            let league = arg(1).context("league required")?;
            let l = db::league_id(&conn, league)?.context("unknown league")?;
            let latest = query::latest_hour(&conn, l)?.context("no data")?;
            let rows = query::liquidity(&conn, l, latest, query::LIQUIDITY_DAYS)?;
            if arg(2) == Some("--json") {
                println!("{}", serde_json::to_string(&rows)?);
                return Ok(());
            }
            let filter = arg(2).map(str::to_lowercase);
            println!("{league}: last {} days to {}; price = hourly Divine per unit (one value per hour)", query::LIQUIDITY_DAYS, fmt_hour(latest));
            println!("{:<40} {:>8} {:>8} {:>8} {:>8} {:>8} {:>8}", "item", "hours", "units", "div", "p25", "median", "p75");
            for r in rows.iter().filter(|r| filter.as_ref().is_none_or(|f| r.name.to_lowercase().contains(f.as_str()))) {
                println!("{:<40} {:>8} {:>8} {:>8.1} {:>8.3} {:>8.3} {:>8.3}", r.name, r.hours, r.units, r.div, r.p25, r.median, r.p75);
            }
        }
        Some("markets") => {
            let league = arg(1).context("league required")?;
            let l = db::league_id(&conn, league)?.context("unknown league")?;
            let latest = query::latest_hour(&conn, l)?.context("no data")?;
            let rows = query::currency_markets(&conn, l, latest)?;
            if arg(2) == Some("--json") {
                println!("{}", serde_json::to_string(&rows)?);
                return Ok(());
            }
            let filter = arg(2).map(str::to_lowercase);
            println!("{league}: 24h to {}; prices in the currency per item; buy / sell = instant (median taker end), div = at the currency's valuation", fmt_hour(latest));
            println!("{:<36} {:<12} {:>5} {:>8} {:>10} {:>10} {:>10} {:>9} {:>9} {:>9}", "item", "in", "hours", "units", "median", "buy", "sell", "med div", "buy div", "sell div");
            let f = |v: Option<f64>| v.map_or("-".to_string(), |v| format!("{v:.4}"));
            for r in rows.iter().filter(|r| filter.as_ref().is_none_or(|f| r.name.to_lowercase().contains(f.as_str()))) {
                for m in &r.markets {
                    let d = |v: Option<f64>| f(v.map(|v| v * m.currency_div));
                    println!(
                        "{:<36} {:<12} {:>5} {:>8} {:>10.4} {:>10} {:>10} {:>9} {:>9} {:>9}",
                        r.name, m.currency, m.hours, m.units, m.median, f(m.buy), f(m.sell), d(Some(m.median)), d(m.buy), d(m.sell)
                    );
                }
            }
        }
        Some("gold") => {
            let league = arg(1).context("league required")?;
            let l = db::league_id(&conn, league)?.context("unknown league")?;
            let latest = query::latest_hour(&conn, l)?.context("no data")?;
            let mut rows = query::gold(&conn, l, latest)?;
            if arg(2) == Some("--json") {
                println!("{}", serde_json::to_string(&rows)?);
                return Ok(());
            }
            let n: usize = arg(2).map(str::parse).transpose()?.unwrap_or(25);
            let sells = |r: &query::GoldRow| r.vendor_gold as f64 * query::VENDOR_SHARE;
            // Gold per Divine spent; Divine per 1M gold is its inverse (losing items last).
            let net = |r: &query::GoldRow| (sells(r) - r.gold_fee.unwrap_or(0) as f64) / r.market.value_div;
            // An unknown fee (item data older than the item) isn't free: left out, as the Gold tab does.
            let unknown_fee = rows.iter().filter(|r| r.gold_fee.is_none()).count();
            rows.retain(|r| r.gold_fee.is_some());
            let per_m = |r: &query::GoldRow| if net(r) > 0.0 { format!("{:.2}", 1e6 / net(r)) } else { "loses".into() };
            rows.retain(|r| r.market.value_div > 0.0 && r.market.hours_traded_24h >= 12);
            rows.sort_by(|a, b| net(b).total_cmp(&net(a)));
            println!(
                "{league}: {} liquid items with a vendor price (>= 12 of 24 h traded), 24h to {}; vendor pays {:.0}% of Cost, no Omen",
                rows.len(),
                fmt_hour(latest),
                query::VENDOR_SHARE * 100.0
            );
            if unknown_fee > 0 {
                println!("{unknown_fee} left out: exchange fee unknown");
            }
            println!("{:<40} {:>10} {:>7} {:>6} {:>10} {:>6} {:>10}", "item", "div per 1M", "sells", "fee", "value div", "stack", "vol 24h");
            for r in rows.iter().take(n) {
                println!(
                    "{:<40} {:>10} {:>7.0} {:>6} {:>10.5} {:>6} {:>10.1}",
                    r.market.name,
                    per_m(r),
                    sells(r),
                    r.gold_fee.map(|f| f.to_string()).unwrap_or("-".into()),
                    r.market.value_div,
                    r.stack_size.map(|f| f.to_string()).unwrap_or("-".into()),
                    r.market.vol_24h
                );
            }
        }
        Some("flips") => {
            let league = arg(1).context("league required")?;
            let n: usize = arg(2).map(str::parse).transpose()?.unwrap_or(15);
            let a = Assumptions {
                share: arg(3).map(str::parse::<f64>).transpose()?.unwrap_or(10.0) / 100.0,
                order_div: arg(4).map(str::parse).transpose()?.unwrap_or(10.0),
                gold_value_div_per_m: arg(5).map(str::parse).transpose()?.unwrap_or(0.0),
            };
            let l = db::league_id(&conn, league)?.context("unknown league")?;
            let t = std::time::Instant::now();
            let f = compute_flips(&conn, l)?.context("no data")?;
            let nm = |id: &i64| f.names.get(id).cloned().unwrap_or_default();
            println!(
                "Range flips to {} ({} rows, computed in {} ms) | share {:.0}%, order {} div, 1M gold = {} div",
                fmt_hour(f.latest), f.ranges.len(), t.elapsed().as_millis(), a.share * 100.0, a.order_div, a.gold_value_div_per_m
            );
            println!(
                "{:<46} {:>5} {:>5} {:>6} {:>4} {:>5} {:>6} {:>6} {:>6} {:>5} {:>6} {:>6} {:>7} {:>6}",
                "market", "marg%", "p25%", "vol/h", "bal", "held", "adv%", "7d%", "press", "tod%", "depth", "d/Mg", "net/h", "fill"
            );
            let mut ranges: Vec<_> = f.ranges.iter().map(|r| {
                let s = at_share(r.cycle_cap_div_h, r.margin_pct / 100.0, r.gold_per_div, 2.0, 1.0, a);
                (r, s)
            }).collect();
            ranges.sort_by(|x, y| y.1.net_div_h.total_cmp(&x.1.net_div_h));
            let o = |v: Option<f64>, p: usize| v.map(|x| format!("{x:.p$}")).unwrap_or("-".into());
            for (r, s) in ranges.iter().take(n) {
                println!(
                    "{:<46} {:>5.1} {:>5.1} {:>6.0} {:>4.2} {:>2}/{:<2} {:>6} {:>6} {:>6} {:>5} {:>6.0} {:>6.1} {:>7.2} {:>5.1}h",
                    format!("{} <> {}", nm(&r.a), nm(&r.b)), r.margin_pct, r.p25_range_pct, r.vol_div_h, r.balance, r.days_held, r.days_total,
                    o(r.adverse_24h_pct, 1), o(r.drift_7d_pct, 1), o(r.pressure_pct, 0), o(r.tod_edge_pct, 1),
                    r.depth_div, r.div_per_mgold, s.net_div_h, s.fill_h
                );
            }
            println!("\nLoops ({} found):", f.loops.len());
            let mut loops: Vec<_> = f.loops.iter().map(|lp| {
                let s = at_share(lp.min_leg_div_h, lp.profit_gain_pct / 100.0, lp.gold_per_div, 1.0, 3.0, a);
                (lp, s)
            }).collect();
            loops.sort_by(|x, y| y.1.net_div_h.total_cmp(&x.1.net_div_h));
            for (lp, s) in loops.iter().take(n) {
                println!(
                    "avg {:+6.1}%  worst {:+6.1}% (median {:>6}%, held {}/{})  {} -> {} -> {}  | {:.0} div/h thinnest, depth {:.0}, {:.1} div/Mg, net {:.2}/h",
                    lp.gain_pct, lp.worst_gain_pct, o(lp.median_worst_gain_pct, 1), lp.worst_windows_held, lp.windows_active,
                    nm(&lp.path[0]), nm(&lp.path[1]), nm(&lp.path[2]), lp.min_leg_div_h, lp.depth_div, lp.div_per_mgold, s.net_div_h
                );
            }
        }
        Some("flips-json") => {
            let league = arg(1).context("league required")?;
            let l = db::league_id(&conn, league)?.context("unknown league")?;
            let as_of = match arg(2) {
                None => None,
                Some(s) if s.starts_with('-') => {
                    let back: i64 = s[1..].parse().context("AS_OF: -N hours")?;
                    Some(query::latest_hour(&conn, l)?.context("no data")? - back * 3600)
                }
                Some(s) => Some(s.parse::<i64>().context("AS_OF: unix hour")?),
            };
            let env = |k: &str| std::env::var(k).ok().filter(|v| !v.is_empty());
            let mut knobs = Knobs::default();
            if let Some(v) = env("WL_ANCHOR_HOURS") {
                knobs.ladder.anchor_hours = v.parse().context("WL_ANCHOR_HOURS")?;
            }
            if let Some(v) = env("WL_RECENT_H") {
                knobs.ladder.recent_h = v.parse().context("WL_RECENT_H")?;
            }
            if let Some(v) = env("WL_MIN_END_SHARE") {
                knobs.min_end_share = Some(v.parse().context("WL_MIN_END_SHARE")?);
            }
            if let Some(v) = env("WL_LADDER_A_FLOW") {
                knobs.ladder.a_side_flow = v == "1";
            }
            if let Some(v) = env("WL_EARLY_WINDOW") {
                knobs.early_window = Some(v != "0");
            }
            let f = compute_flips_at(&conn, l, as_of, &knobs)?.context("no data")?;
            println!("{}", serde_json::to_string(&f)?);
        }
        Some("flip") => {
            let (Some(league), Some(x), Some(y)) = (arg(1), arg(2), arg(3)) else {
                bail!("usage: ledger flip LEAGUE ITEM_A ITEM_B");
            };
            let l = db::league_id(&conn, league)?.context("unknown league")?;
            let a = find_item(&conn, x)?.context("unknown item a")?;
            let b = find_item(&conn, y)?.context("unknown item b")?;
            let d = compute_flip_detail(&conn, l, a, b)?.context("no data for that pair")?;
            let (pn, cn) = (query::display_name(&conn, d.pricey)?, query::display_name(&conn, d.cheap)?);
            let r = |o: &Option<wraeclast_ledger_lib::flips::ratio::Ratio>| {
                o.as_ref().map(|r| format!("{} {cn} : {} {pn} (= {:.4}, {}h)", r.cheap, r.pricey, r.price, r.hours)).unwrap_or("-".into())
            };
            let q = &d.ratios;
            println!("Prices in {cn} per 1 {pn}. 24h VWAP {:?}", q.vwap);
            println!("common low  {}", r(&q.common_low));
            println!("common high {}", r(&q.common_high));
            println!("suggest buy  {} {pn} for {} {cn}   sell {} {pn} for {} {cn}   inside margin {:?}%",
                q.buy.as_ref().map_or(0, |x| x.pricey), q.buy.as_ref().map_or(0, |x| x.cheap),
                q.sell.as_ref().map_or(0, |x| x.pricey), q.sell.as_ref().map_or(0, |x| x.cheap),
                q.margin_pct.map(|m| (m * 10.0).round() / 10.0));
            println!("\nhour(UTC)  n   price-dev%  range%   vol div");
            for t in &d.tod {
                println!("  {:02}     {:>3}  {:>8}  {:>7}  {:>8.0}", t.hour_utc, t.samples,
                    t.dev_pct.map(|v| format!("{v:+.2}")).unwrap_or("-".into()),
                    t.median_range_pct.map(|v| format!("{v:.1}")).unwrap_or("-".into()), t.avg_vol_div);
            }
            println!("\nday ending        vwap      range%   vol div  hrs");
            for p in &d.daily {
                println!("  {}  {:>9}  {:>7}  {:>8.0}  {:>3}", fmt_hour(p.end),
                    p.vwap.map(|v| format!("{v:.4}")).unwrap_or("-".into()),
                    p.median_range_pct.map(|v| format!("{v:.1}")).unwrap_or("-".into()), p.vol_div, p.hours_traded);
            }
        }
        Some("series") => {
            let json = args.iter().any(|a| a == "--json");
            let pos: Vec<&str> = args.iter().map(String::as_str).filter(|a| *a != "--json").collect();
            let (Some(league), Some(item), Some(quote)) = (pos.get(1).copied(), pos.get(2).copied(), pos.get(3).copied()) else {
                bail!("usage: ledger series LEAGUE ITEM QUOTE [HOURS] [--json]");
            };
            let hours: i64 = pos.get(4).map(|s| s.parse()).transpose()?.unwrap_or(24);
            let l = db::league_id(&conn, league)?.context("unknown league")?;
            let x = find_item(&conn, item)?.context("unknown item")?;
            let q = find_item(&conn, quote)?.context("unknown quote item")?;
            let to = cx::now();
            if !json {
                println!("{:<18} {:>12} {:>12} {:>12} {:>10} {:>10}", "hour", "vwap", "lo", "hi", "vol_x", "vol_q");
            }
            let sr = query::series_implied(&conn, l, x, q, to - hours * 3600, to)?;
            if json {
                // The Market chart's payload (`series` command).
                println!("{}", serde_json::to_string(&sr)?);
                return Ok(());
            }
            if let Some(v) = &sr.via {
                println!("(no direct market; bridged via {v})");
            }
            for p in sr.points {
                println!(
                    "{:<18} {:>12.4} {:>12.4} {:>12.4} {:>10} {:>10}",
                    fmt_hour(p.hour), p.vwap, p.lo, p.hi, p.vol_x, p.vol_q
                );
            }
        }
        Some("craft-data") => {
            let st = match (arg(1), arg(2)) {
                (Some("--status"), _) => craft::status(),
                // Craft of Exile's file (only for reading its exports): download, or a file downloaded earlier.
                (Some("--coe"), Some(f)) => {
                    craft::save(&std::fs::read_to_string(f)?, craft::Meta::default())?;
                    craft::coe_status()
                }
                (Some("--coe"), None) => craft::coe_refresh().await?,
                _ => craft::refresh(|done, total, name| eprintln!("{done}/{total} {name}")).await?,
            };
            println!("{} ({})", craft::poe2db::dir().display(), st.source);
            match st.age_days {
                Some(d) => println!("oldest file {d:.1} days old; {} of {} due", st.due, st.total),
                None => println!("not all downloaded: {} of {} due", st.due, st.total),
            }
            if let Some(d) = craft::data()? {
                let n: usize = d.groups.iter().map(|g| g.bases.len()).sum();
                println!("{n} bases in {} groups", d.groups.len());
            }
        }
        Some("craft-pool") => {
            let Some(q) = arg(1) else { bail!("usage: ledger craft-pool BASE_ID|NAME [--json]") };
            let d = craft::data()?.context("crafting data not downloaded: ledger craft-data")?;
            let pool = d.pools.get(q).or_else(|| d.pools.values().find(|p| p.base.name.eq_ignore_ascii_case(q))).context("no such base")?;
            if arg(2) == Some("--json") {
                println!("{}", serde_json::to_string(pool)?);
            } else {
                println!("{} ({}, {} affixes) — {} base items", pool.base.name, pool.base.item_class, pool.base.max_affix, pool.base.items.len());
                for m in &pool.mods {
                    println!("  {:<6} T{:<2} lvl {:>2} w {:>5} {} {:?} [{}]", m.affix, m.tier, m.level, m.weight, m.text, m.ranges, m.families.join(","));
                }
                println!("  essences {}, desecrated {}, corruption outcomes {}", pool.essences.len(), pool.desecrated.len(), pool.corrupted.len());
            }
        }
        Some("craft-search-data") => {
            let d = craft::search::load()?;
            if arg(1) == Some("--json") {
                println!("{}", serde_json::to_string(&d)?);
            } else {
                println!("gear: {} lines, {} names", d.gear_lines.len(), d.gear_names.len());
                for (label, mods) in [("waystone", &d.waystone), ("waystone desecrated", &d.waystone_desecrated), ("tablet", &d.tablet)] {
                    match mods {
                        None => println!("{label}: page not downloaded (ledger craft-data)"),
                        Some(m) => {
                            println!("{label}: {} mods", m.len());
                            for x in m {
                                let lines: Vec<&str> = x.lines.iter().map(|l| l.text.as_str()).collect();
                                println!("  {:<6} lvl {:>2} {}{} {}", x.affix, x.level, x.mechanic.as_deref().map(|m| format!("[{m}] ")).unwrap_or_default(), x.name, lines.join(" / "));
                            }
                        }
                    }
                }
            }
        }
        Some("craft-solve") => {
            let Some(f) = arg(1) else { bail!("usage: ledger craft-solve REQ_JSON|- [--json]") };
            let text = if f == "-" { std::io::read_to_string(std::io::stdin())? } else { std::fs::read_to_string(f)? };
            let req: craft::solver::Req = serde_json::from_str(&text)?;
            // Progress on stderr (the app shows the same as "solve-progress" events).
            let out = craft::solver::run_with(&req, &|| false, &|p| eprintln!("{} · {} states, {} worked out, {} passes, {} sweeps{} · {:.1} s", p.phase, p.states, p.expanded, p.passes, p.sweeps, p.estimate.map(|e| format!(" · ≥ {e:.4} div")).unwrap_or_default(), p.ms as f64 / 1000.0))?;
            if arg(2) == Some("--json") {
                println!("{}", serde_json::to_string(&out)?);
            } else {
                println!("{:.4} div from a new base (base not included) · {} states, {} expanded, {} sweeps + {} policy-only + {} solves, {} ms, converged {} · merged {:?}{}", out.start_value.unwrap_or(f64::NAN), out.states, out.expanded, out.sweeps, out.evals, out.krylovs, out.ms, out.converged, out.merged, out.level_edges.map(|n| format!(" · simplified Whittling ({n} level edges: the exact solve was too big)")).unwrap_or_default() + if out.lazy { " · lazy moves (to fit the size limits)" } else { "" });
                let q = craft::solver::query(out.id, &craft::solver::Query { route: Some(Default::default()), playbook: Some(Default::default()), ..Default::default() })?;
                if let Some(pb) = &q.playbook {
                    println!("playbook: {:.4} div per finished item, {:.2} bases, {} situations{}", pb.spend, pb.bases, pb.states, if pb.partial { " (partial)" } else { "" });
                    for r in &pb.rows {
                        println!("  {:>9.2}× {:>9.4} div  {} → {}", r.times, r.spend, r.state, r.mv);
                    }
                }
                for r in q.route.unwrap_or_default() {
                    let next: Vec<String> = r.outcomes.iter().take(4).map(|n| format!("{} {:.1}% → {}", n.kind, 100.0 * n.p, n.then)).collect();
                    println!("  {} → {} ({:.4} div) forward {:.1}% | {}", r.state, r.mv, r.cost, 100.0 * r.forward, next.join(" · "));
                }
                if !out.unpriced.is_empty() {
                    println!("unpriced: {}", out.unpriced.join(", "));
                }
            }
        }
        Some("craft-serve") => {
            // One JSON request per stdin line, one JSON line back: {"cmd":"solve","req":{…}} →
            // {"ok": Out}; {"cmd":"query","id":N,"q":{…}} → {"ok": QueryOut}; save / list / open / meta / delete
            // (saved solves: {"cmd":"save","id":N,"name":…,"out":…,"view":…,"check":…}); errors {"error": "…"}.
            // For the UI harness and the node tests (the kept solves live in this process).
            use std::io::{BufRead, Write};
            let stdin = std::io::stdin();
            let mut out = std::io::stdout();
            for line in stdin.lock().lines() {
                let line = line?;
                if line.trim().is_empty() {
                    continue;
                }
                let reply = (|| -> anyhow::Result<serde_json::Value> {
                    let v: serde_json::Value = serde_json::from_str(&line)?;
                    match v["cmd"].as_str() {
                        Some("solve") => Ok(serde_json::to_value(craft::solver::run(&serde_json::from_value(v["req"].clone())?, &|| false)?)?),
                        Some("query") => Ok(serde_json::to_value(craft::solver::query(v["id"].as_u64().context("id")?, &serde_json::from_value(v["q"].clone())?)?)?),
                        // Saved solves (craft::saved, under $WL_DB's folder: the harness points it elsewhere).
                        Some("save") => Ok(serde_json::to_value(craft::saved::save(v["id"].as_u64().context("id")?, v["name"].as_str().context("name")?, serde_json::from_value(v["out"].clone())?, v["view"].clone(), v["check"].clone())?)?),
                        Some("list") => Ok(serde_json::to_value(craft::saved::list()?)?),
                        Some("open") => Ok(serde_json::to_value(craft::saved::open(v["name"].as_str().context("name")?)?)?),
                        Some("goal") => {
                            let d = craft::data()?.context("crafting data not downloaded: ledger craft-data")?;
                            let st = trade::stat_index().context("trade stat data not downloaded: ledger trade-data stats")?;
                            Ok(serde_json::to_value(craft::trade_goal::read(v["text"].as_str().context("text")?, &d, &st, trade::filter_defs().as_deref(), v["pool"].as_str())?)?)
                        }
                        Some("meta") => Ok(serde_json::to_value(craft::saved::meta(v["name"].as_str().context("name")?)?)?),
                        Some("rename") => Ok(serde_json::to_value(craft::saved::rename(v["from"].as_str().context("from")?, v["to"].as_str().context("to")?)?)?),
                        Some("delete") => Ok(serde_json::to_value(craft::saved::delete(v["name"].as_str().context("name")?)?)?),
                        _ => anyhow::bail!("unknown cmd"),
                    }
                })();
                let r = match reply {
                    Ok(v) => serde_json::json!({ "ok": v }),
                    Err(e) => serde_json::json!({ "error": e.to_string() }),
                };
                writeln!(out, "{r}")?;
                out.flush()?;
            }
        }
        Some("craft-trade-goal") => {
            let Some(f) = arg(1) else { bail!("usage: ledger craft-trade-goal LINK|FILE|- [--pool ID] [--json]") };
            let text = if f == "-" {
                std::io::read_to_string(std::io::stdin())?
            } else if f.starts_with("http") || f.starts_with('{') {
                f.to_string()
            } else {
                std::fs::read_to_string(f)?
            };
            let pool = args.iter().position(|a| a == "--pool").and_then(|i| args.get(i + 1)).cloned();
            let d = craft::data()?.context("crafting data not downloaded: ledger craft-data")?;
            let st = trade::stat_index().context("trade stat data not downloaded: ledger trade-data stats")?;
            let g = craft::trade_goal::read(&text, &d, &st, trade::filter_defs().as_deref(), pool.as_deref())?;
            if args.iter().any(|a| a == "--json") {
                println!("{}", serde_json::to_string(&g)?);
            } else {
                println!("{} · base {} · item level {}", g.pool_id, g.base.as_deref().unwrap_or("(none named)"), g.ilvl.map_or("(not set)".into(), |l| l.to_string()));
                for t in &g.targets {
                    let grp = t.group.map_or(String::new(), |gr| format!("  [any {} of group {gr}]", t.need.unwrap_or(1)));
                    println!("  target {} {} T{} or better{grp}", t.affix, t.text, t.max_tier);
                }
                for r in &g.read {
                    println!("  {} {} → {}", if r.used { "+" } else { "-" }, r.filter, r.became);
                }
                for l in &g.left_out {
                    println!("  left out: {l}");
                }
                for n in &g.notes {
                    println!("  note: {n}");
                }
            }
        }
        Some("craft-import") => {
            let Some(f) = arg(1) else { bail!("usage: ledger craft-import FILE|- [--json]") };
            let text = if f == "-" { std::io::read_to_string(std::io::stdin())? } else { std::fs::read_to_string(f)? };
            let d = craft::data()?.context("crafting data not downloaded: ledger craft-data")?;
            let dict = craft::coe_data()?.context("Craft of Exile's file not downloaded: ledger craft-data --coe")?;
            let imp = craft::coe::read(&text, &dict, &d)?;
            if arg(2) == Some("--json") {
                println!("{}", serde_json::to_string(&imp)?);
            } else {
                println!("{} ({}, base {}), item level {}, {}", imp.base_item, imp.pool, imp.base_id, imp.ilvl, imp.rarity);
                for s in &imp.steps {
                    let f: Vec<String> = s.filters.iter().flat_map(|f| f.conds.iter().map(move |c| format!("{} {} ≤{:?}", f.kind, c.text.as_deref().unwrap_or(&c.id), c.threshold))).collect();
                    println!("  {:>2}. {:?} auto {} [{}] win {} fail {} coe {:?}", s.n, s.does, s.autopass, f.join("; "), s.win, s.fail, s.coe);
                }
                for p in &imp.problems {
                    println!("  not read: {p}");
                }
            }
        }
        Some("trade-data") => {
            use trade::static_data::Kind;
            let kinds: Vec<Kind> = match arg(1) {
                None | Some("all") => Kind::ALL.to_vec(),
                Some(k) => vec![Kind::parse(k).context("kind: items | static | stats | filters | all")?],
            };
            let done = trade::refresh_static_many(&kinds).await;
            for k in &kinds {
                let p = trade::static_data::path(*k);
                let age = trade::static_data::age(*k).map(|a| age_str(a.as_secs() as i64)).unwrap_or("missing".into());
                println!("{:<7} {} ({age} old)", k.name(), p.display());
            }
            print_limits();
            println!("downloaded: {:?}", done?);
        }
        Some("trade-search") => {
            let (pos, flags) = split_flags(&args[1..]);
            let (Some(league), Some(text)) = (pos.first(), pos.get(1)) else {
                bail!("usage: ledger trade-search LEAGUE TEXT [--status S] [--category ID] [--no-fetch]");
            };
            let status = flags.get("status").map(|s| s.parse()).transpose()?.unwrap_or_default();
            let st = trade::filters::FilterState::for_name(text, flags.get("category").map(String::as_str), status);
            println!("query: {}", trade::filters::body(&st, &trade::items()));
            send_state(&conn, league, &st, flags.contains_key("no-fetch")).await?;
        }
        Some("trade-fetch") => {
            let (Some(league), Some(qid), Some(ids)) = (arg(1), arg(2), arg(3)) else {
                bail!("usage: ledger trade-fetch LEAGUE QUERY_ID ID[,ID...]   (at most 10 ids)");
            };
            let ids: Vec<String> = ids.split(',').map(str::to_string).collect();
            fetch_and_print(&conn, league, qid, &ids).await?;
        }
        Some("trade-price") => {
            let (pos, flags) = split_flags(&args[1..]);
            let text = read_input(pos.first().map(String::as_str))?;
            let mut pc = trade::price_check(&text)?;
            if let Some(s) = flags.get("status") {
                pc.state.status = s.parse()?;
            }
            if flags.contains_key("json") {
                println!("{}", serde_json::to_string_pretty(&pc)?);
                return Ok(());
            }
            print_price_check(&pc);
            println!("query: {}", trade::filters::body(&pc.state, &trade::items()));
            if let Some(league) = flags.get("link") {
                println!("link: {}", trade::site_link(league, &pc.state)?);
            }
            if let Some(league) = flags.get("send") {
                send_state(&conn, league, &pc.state, flags.contains_key("no-fetch")).await?;
            }
        }
        Some("trade-query") => {
            let (pos, flags) = split_flags(&args[1..]);
            let st: trade::filters::FilterState = serde_json::from_str(&read_input(pos.first().map(String::as_str))?).context("filter state JSON")?;
            print_state(&st);
            println!("query: {}", trade::filters::body(&st, &trade::items()));
            if let Some(league) = flags.get("link") {
                println!("link: {}", trade::site_link(league, &st)?);
            }
            if let Some(league) = flags.get("send") {
                send_state(&conn, league, &st, flags.contains_key("no-fetch")).await?;
            }
        }
        Some("trade-rows") => {
            let (Some(league), Some(file)) = (arg(1), arg(2)) else { bail!("usage: ledger trade-rows LEAGUE FILE") };
            let names = trade::currency_names();
            let div = trade::currency_div(&conn, league, &names)?;
            let r: trade::types::FetchResponse = serde_json::from_str(&read_input(Some(file))?).context("fetch response JSON")?;
            let rows: Vec<_> = r.result.iter().flatten().map(|f| trade::types::listing_row(f, &names, &div)).collect();
            println!("{}", serde_json::to_string_pretty(&rows)?);
        }
        Some("trade-limits") => print_limits(),
        // The saved characters (Character tab) and their tree variants; reads only (the first use
        // imports the old single build, as the app does).
        Some("characters") => {
            use wraeclast_ledger_lib::characters::{Sidecar, Store};
            let (_, flags) = split_flags(&args[1..]);
            let l = Store::default_store().list(&Sidecar)?;
            if flags.contains_key("json") {
                println!("{}", serde_json::to_string_pretty(&l)?);
            } else {
                for c in &l.characters {
                    let s = c.summary.clone().unwrap_or_default();
                    println!(
                        "{} {} [{}] {} level {}, {} passives{}",
                        if l.active.as_deref() == Some(c.id.as_str()) { "*" } else { " " },
                        c.name,
                        c.id,
                        s.ascendancy.or(s.class).unwrap_or_else(|| "?".into()),
                        s.level.unwrap_or(0),
                        s.nodes,
                        if c.legacy { " (imported)" } else { "" }
                    );
                    if c.kind == "plan" {
                        let t = c.template.as_ref().map(|t| format!(", template {} ({})", t.archetype, t.mods.as_deref().unwrap_or("rare-2"))).unwrap_or_default();
                        let own = if c.own_slots.is_empty() { String::new() } else { format!(", your items: {}", c.own_slots.join(", ")) };
                        println!("    plan{t}{own}");
                    }
                    let mark = |id: &str| if c.active == id { "*" } else { " " };
                    println!("    {} Current", mark("current"));
                    for v in &c.variants {
                        let d = if v.dropped.is_empty() { String::new() } else { format!(", {} don't connect", v.dropped.len()) };
                        let l = v.level.map(|l| format!(", level {l}")).unwrap_or_default();
                        println!("    {} {} ({} points{l}{d})", mark(&v.id), v.name, v.nodes);
                    }
                }
                if l.characters.is_empty() {
                    println!("no characters");
                }
            }
        }
        // Offline: the gear templates (PoB headless); nothing is saved.
        Some("plan-archetypes") => {
            let (_, flags) = split_flags(&args[1..]);
            let a = wraeclast_ledger_lib::pob::archetypes()?;
            if flags.contains_key("json") {
                println!("{}", serde_json::to_string_pretty(&a)?);
                return Ok(());
            }
            for t in a["archetypes"].as_array().into_iter().flatten() {
                println!("{:<26} {} ({} / {}; {})", t["id"].as_str().unwrap_or("?"), t["name"].as_str().unwrap_or("?"), t["class"].as_str().unwrap_or("?"), t["ascendancy"].as_str().unwrap_or("-"), t["skills"][0].as_str().unwrap_or(""));
            }
        }
        // A template build at a level, printed (and written as a code with --out); nothing is saved.
        Some("plan-template") => {
            let (pos, flags) = split_flags(&args[1..]);
            let (Some(arch), Some(level)) = (pos.first(), pos.get(1).and_then(|l| l.parse::<u32>().ok())) else {
                bail!("usage: ledger plan-template ARCHETYPE LEVEL [--mods rare-2|rare|bare] [--class C] [--ascendancy A] [--out FILE] [--json]")
            };
            let spec = serde_json::json!({ "archetype": arch, "mods": flags.get("mods"), "class": flags.get("class"), "ascendancy": flags.get("ascendancy") });
            let b = wraeclast_ledger_lib::pob::template(&spec, level)?;
            if let Some(out) = flags.get("out") {
                std::fs::write(out, &b.code)?;
            }
            if flags.contains_key("json") {
                println!("{}", serde_json::to_string_pretty(&b)?);
            } else {
                let s = &b.build;
                println!(
                    "{} / {} level {}: {} {:.0}, TotalEHP {:.0}, Life {:.0}, ES {:.0}",
                    s.class.as_deref().unwrap_or("?"),
                    s.ascendancy.as_deref().unwrap_or("-"),
                    s.level.unwrap_or(0),
                    s.dps_stat,
                    s.base.get(&s.dps_stat).copied().unwrap_or(0.0),
                    s.base.get("TotalEHP").copied().unwrap_or(0.0),
                    s.base.get("Life").copied().unwrap_or(0.0),
                    s.base.get("EnergyShield").copied().unwrap_or(0.0)
                );
                for i in &s.items {
                    println!("  {:<12} {}", i.slot, i.name);
                }
                for n in &b.notes {
                    println!("  note: {n}");
                }
            }
        }
        // Offline: PoB headless (luajit + WL_POB_SRC). Neither saves anything.
        Some("pob-build") => {
            let (pos, flags) = split_flags(&args[1..]);
            let Some(file) = pos.first().map(String::as_str) else { bail!("usage: ledger pob-build FILE|- [--dps-skill LABEL] [--json]") };
            let b = wraeclast_ledger_lib::pob::load_code_as(&read_input(Some(file))?, flags.get("dps-skill").map(String::as_str))?;
            if flags.contains_key("json") {
                println!("{}", serde_json::to_string_pretty(&b)?);
            } else {
                println!(
                    "{} / {} level {}, {} nodes, main skill {}, DPS stat {} = {:.1}",
                    b.class.as_deref().unwrap_or("?"),
                    b.ascendancy.as_deref().unwrap_or("-"),
                    b.level.unwrap_or(0),
                    b.nodes,
                    b.main_skill.as_deref().unwrap_or("?"),
                    b.dps_stat,
                    b.base.get(&b.dps_stat).copied().unwrap_or(0.0)
                );
                for i in &b.items {
                    println!("  {:<12} {}", i.slot, i.name);
                }
                println!("{} sortable stats", b.stats.len());
            }
        }
        // Offline: gem advice for a build's DPS skill (PoB headless). Nothing is saved.
        Some("pob-gems") => {
            let (pos, flags) = split_flags(&args[1..]);
            let Some(file) = pos.first().map(String::as_str) else { bail!("usage: ledger pob-gems BUILD_FILE|- [--dps-skill LABEL] [--json]") };
            let g = wraeclast_ledger_lib::pob::gems(Some(&read_input(Some(file))?), flags.get("dps-skill").map(String::as_str))?;
            if flags.contains_key("json") {
                println!("{}", serde_json::to_string_pretty(&g)?);
            } else {
                let p = |v: &serde_json::Value| v.as_f64().map(|x| format!("{x:+.1}%")).unwrap_or_else(|| "?".into());
                println!("{} {} {:.0} ({} supports tried in {:.2} s)", g["skill"].as_str().unwrap_or("?"), g["dps_stat"].as_str().unwrap_or(""), g["dps"].as_f64().unwrap_or(0.0), g["tried"], g["seconds"].as_f64().unwrap_or(0.0));
                let a = &g["active"];
                if !a.is_null() {
                    if !a["level_to"].is_null() {
                        println!("  {} level {} → {}: {}", a["name"].as_str().unwrap_or("?"), a["level"], a["level_to"], p(&a["level_pct"]));
                    }
                    if !a["quality_pct"].is_null() {
                        println!("  {} quality {}% → 20%: {}", a["name"].as_str().unwrap_or("?"), a["quality"], p(&a["quality_pct"]));
                    }
                }
                for s in g["supports"].as_array().into_iter().flatten() {
                    println!("  has {}: worth {}", s["name"].as_str().unwrap_or("?"), p(&s["pct"]));
                }
                for c in g["candidates"].as_array().into_iter().flatten() {
                    let what = match c["replaces"].as_str() {
                        Some(r) => format!("for {r}: {}", p(&c["replace_pct"])),
                        None => format!("add: {}", p(&c["add_pct"])),
                    };
                    let swap = if c["swap_pct"].is_null() { String::new() } else { format!(", for {}: {}", g["weakest"].as_str().unwrap_or("?"), p(&c["swap_pct"])) };
                    let tags = [c["lineage"].as_bool().filter(|b| *b).map(|_| " lineage".to_string()), c["used_by"].as_str().map(|u| format!(" · in {u}"))].into_iter().flatten().collect::<String>();
                    println!("  {:<28} {what}{swap}{tags}", c["name"].as_str().unwrap_or("?"));
                }
            }
        }
        // Offline: the passive tree (PoB headless). Nothing is saved.
        Some("tree-data") => {
            let (pos, flags) = split_flags(&args[1..]);
            let code = pos.first().map(|f| read_input(Some(f))).transpose()?;
            let t = wraeclast_ledger_lib::pob::tree(code.as_deref())?;
            if flags.contains_key("json") {
                println!("{}", serde_json::to_string(&t)?);
            } else {
                let n = |k: &str| t[k].as_array().map_or(0, Vec::len);
                println!(
                    "tree {} {} / {}: {} nodes, {} edges, {} classes, start {}, {} points allocated",
                    t["version"].as_str().unwrap_or("?"),
                    t["class"].as_str().unwrap_or("?"),
                    t["ascendancy"].as_str().unwrap_or("-"),
                    n("nodes"),
                    n("edges"),
                    n("classes"),
                    t["start"],
                    t["points"]
                );
            }
        }
        Some("tree-skills") => {
            let (pos, _) = split_flags(&args[1..]);
            let Some(build) = pos.first().map(String::as_str) else { bail!("usage: ledger tree-skills BUILD_FILE") };
            let sk = wraeclast_ledger_lib::pob::tree_skills(Some(&read_input(Some(build))?))?;
            println!("DPS stat {}, main skill = group {}", sk["dps_stat"].as_str().unwrap_or("?"), sk["main"]);
            for g in sk["list"].as_array().into_iter().flatten() {
                println!("  {:>2} {:<28} {:>10.1} DPS{}", g["index"], g["label"].as_str().unwrap_or("?"), g["dps"].as_f64().unwrap_or(0.0),
                    if g["full_dps"] == true { " (in Full DPS)" } else { "" });
            }
        }
        Some("tree-opt") => {
            let (pos, flags) = split_flags(&args[1..]);
            let Some(build) = pos.first().map(String::as_str) else { bail!("usage: ledger tree-opt BUILD_FILE [REQ_JSON|-] [--json]") };
            let code = read_input(Some(build))?;
            let req: serde_json::Value = match pos.get(1) {
                Some(f) => serde_json::from_str(&read_input(Some(f))?).context("request JSON")?,
                None => serde_json::json!({ "mode": "improve", "attributes": true,
                    "weights": [{"stat": "dps", "weight": 1}, {"stat": "TotalEHP", "weight": 1}] }),
            };
            let r = wraeclast_ledger_lib::pob::optimise(&req, Some(&code), &mut |p| {
                eprintln!("{} {}/{} points, score {:.4}, {} evals, {:.1} s", p["phase"].as_str().unwrap_or(""),
                    p["points"], p["budget"], p["score"].as_f64().unwrap_or(0.0), p["evals"], p["seconds"].as_f64().unwrap_or(0.0));
            })?;
            if flags.contains_key("json") {
                println!("{}", serde_json::to_string_pretty(&r)?);
            } else {
                let f = |v: &serde_json::Value| v.as_f64().unwrap_or(0.0);
                let len = |k: &str| r[k].as_array().map_or(0, Vec::len);
                println!(
                    "{}: {}/{} points (+{} −{}), objective {:.3} → {:.3}, {} evals ({:.1} ms each), {:.1} s{}",
                    r["mode"].as_str().unwrap_or(""), r["points"], r["budget"], len("added"), len("removed"),
                    f(&r["objective_before"]), f(&r["objective"]), r["evals"], f(&r["eval_ms"]), f(&r["seconds"]),
                    if r["stopped"] == true { " (stopped)" } else if r["timed_out"] == true { " (time limit)" } else { "" }
                );
                let dps = r["dps_stat"].as_str().unwrap_or("CombinedDPS");
                for s in [dps, "TotalEHP", "Life", "EnergyShield", "Str", "Dex", "Int", "FireResist", "ColdResist", "LightningResist", "ChaosResist"] {
                    println!("  {:<16} {:>12.1} → {:>12.1}", s, f(&r["before"][s]), f(&r["after"][s]));
                }
                if let Some(n) = r["refunds"].as_u64().filter(|&n| n > 0) {
                    println!("refunds: {n}{}", r["refund_gold"].as_f64().map_or(String::new(), |g| format!(", {g:.0} gold at level {}", r["level"])));
                }
                if let Some(steps) = r["steps"].as_array() {
                    // when: the points the character has now, then a level each (as the Tree tab shows it)
                    let (avail, level) = (r["available"].as_i64().unwrap_or(0), r["level"].as_i64().unwrap_or(100));
                    let when = |p: i64| if p <= avail { "now".to_string() } else { format!("level {}", level + p - avail) };
                    let (mut pd, mut pe) = (f(&r["before"][dps]), f(&r["before"]["TotalEHP"]));
                    let pct = |a: f64, b: f64| if b > 0.0 { (a / b - 1.0) * 100.0 } else { 0.0 };
                    println!("steps:");
                    for (i, st) in steps.iter().enumerate() {
                        let names: Vec<&str> = st["names"].as_array().map(|v| v.iter().filter_map(|x| x.as_str()).collect()).unwrap_or_default();
                        let p = st["points"].as_i64().unwrap_or(0);
                        let (d, e) = (f(&st["dps"]), f(&st["ehp"]));
                        println!("  {:>2}. {:<9} {} ({} pt{})  DPS {:+.1}%  EHP {:+.1}%", i + 1, when(p), names.last().unwrap_or(&"?"),
                            names.len(), if names.len() == 1 { "" } else { "s" }, pct(d, pd), pct(e, pe));
                        (pd, pe) = (d, e);
                    }
                }
                if let Some(e) = r["steps_error"].as_str() {
                    println!("steps: {e}");
                }
                println!("code: {}", r["code"].as_str().unwrap_or(""));
            }
        }
        Some("tree-planner") => {
            // the game's Build Planner JSON for a build; --send DIR writes it into a BuildPlanner
            // folder ("default" = the detected one)
            let (pos, flags) = split_flags(&args[1..]);
            let Some(build) = pos.first().map(String::as_str) else {
                bail!("usage: ledger tree-planner BUILD_FILE [--name NAME] [--send DIR|default]")
            };
            let code = read_input(Some(build))?;
            let mut req = serde_json::json!({});
            if let Some(n) = flags.get("name") {
                req["name"] = serde_json::json!(n);
            }
            let b = wraeclast_ledger_lib::pob::planner(Some(&code), &req)?;
            match flags.get("send").map(String::as_str) {
                None => println!("{}", serde_json::to_string_pretty(&b)?),
                Some(d) => {
                    let dir = if d == "default" {
                        wraeclast_ledger_lib::planner::default_dir().ok_or_else(|| anyhow::anyhow!("no BuildPlanner folder found; pass it"))?
                    } else {
                        std::path::PathBuf::from(d)
                    };
                    println!("wrote {}", wraeclast_ledger_lib::planner::write(&dir, &b)?.display());
                }
            }
        }
        Some("trade-find-best") => {
            let (pos, flags) = split_flags(&args[1..]);
            let usage = "usage: ledger trade-find-best BUILD_FILE SLOT [--weights dps=1,TotalEHP=1] [--min-pct 100] [--main-skill N] [--no-res] [--no-attr] [--corrupted] [--runes] [--json] [--link LEAGUE]";
            let (Some(build), Some(slot)) = (pos.first().map(String::as_str), pos.get(1)) else { bail!(usage) };
            let code = read_input(Some(build))?;
            let weights: Vec<serde_json::Value> = flags
                .get("weights")
                .map(String::as_str)
                .unwrap_or("dps=1,TotalEHP=1")
                .split(',')
                .filter_map(|kv| {
                    let (k, v) = kv.split_once('=')?;
                    Some(serde_json::json!({ "stat": k.trim(), "weight": v.trim().parse::<f64>().ok()? }))
                })
                .collect();
            let req = wraeclast_ledger_lib::trade::find_best::Request {
                slot: slot.clone(),
                weights,
                resistances: !flags.contains_key("no-res"),
                attributes: !flags.contains_key("no-attr"),
                corrupted: flags.contains_key("corrupted"),
                runes: flags.contains_key("runes"),
                min_pct: flags.get("min-pct").and_then(|v| v.parse().ok()).unwrap_or(100.0),
                main_skill: flags.get("main-skill").and_then(|v| v.parse().ok()),
                dps_skill: None,
            };
            let out = wraeclast_ledger_lib::trade::find_best::find_best(&req, Some(&code))?;
            if flags.contains_key("json") {
                println!("{}", serde_json::to_string_pretty(&out)?);
            } else {
                let f = &out.find;
                println!(
                    "{}: {} ({}), replaces {}; DPS from {}; current item worth {:.1}; {} stats tried, {} weighted, {} ticked; weighted sum ≥ {} ({} ms)",
                    f.slot,
                    f.base,
                    f.category,
                    f.replaces.as_deref().unwrap_or("nothing"),
                    f.dps_skill.as_deref().unwrap_or("?"),
                    f.current,
                    f.tested,
                    f.mods.len(),
                    out.ticked,
                    out.min,
                    f.ms
                );
                for fl in &f.floors {
                    println!("  floor: {} ≥ {} ({})", fl.label, fl.min, fl.why);
                }
                for (i, m) in f.mods.iter().enumerate().take(wraeclast_ledger_lib::trade::find_best::MAX_ROWS) {
                    let ch: Vec<String> = f.stats.iter().filter_map(|s| m.changes.get(&s.stat).filter(|v| v.abs() >= 0.05).map(|v| format!("{} {v:+.1}", s.label))).collect();
                    let flat = if m.flat() { format!("  ⚠ at {}: {:.1} (not per point)", m.top.unwrap_or(m.value), m.top_worth.unwrap_or(m.worth)) } else { String::new() };
                    println!("  {} {:<56} at {:>5}: worth {:>6.1}, per point {:.4}  {}{flat}", if i < out.ticked { "✓" } else { " " }, m.text, m.value, m.worth, m.weight, ch.join(", "));
                }
            }
            if let Some(league) = flags.get("link") {
                println!("{}", wraeclast_ledger_lib::trade::site_link(league, &out.state)?);
            }
        }
        Some("pob-score") => {
            let (pos, flags) = split_flags(&args[1..]);
            let (Some(build), Some(file)) = (pos.first().map(String::as_str), pos.get(1).map(String::as_str)) else { bail!("usage: ledger pob-score BUILD_FILE FETCH_JSON [--json] | BUILD_FILE ITEM_TEXT… --text") };
            let code = read_input(Some(build))?;
            // --text: item text files (the game's Ctrl+C / Ctrl+Alt+C, as copied items are scored), JSON out.
            if flags.contains_key("text") {
                let items: Vec<(String, String)> = pos[1..].iter().map(|f| Ok((f.clone(), read_input(Some(f))?))).collect::<Result<_>>()?;
                let b = wraeclast_ledger_lib::pob::load_code(&code)?;
                let res = wraeclast_ledger_lib::pob::score_texts(&items, Some(&code))?;
                println!("{}", serde_json::to_string_pretty(&serde_json::json!({ "build": b, "scores": res }))?);
                return Ok(());
            }
            let body: serde_json::Value = serde_json::from_str(&read_input(Some(file))?).context("fetch response JSON")?;
            let items: Vec<(String, serde_json::Value)> = body["result"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|r| Some((r.get("id")?.as_str()?.to_string(), r.get("item")?.clone())))
                .collect();
            let b = wraeclast_ledger_lib::pob::load_code(&code)?;
            let res = wraeclast_ledger_lib::pob::score(&items, Some(&code))?;
            if flags.contains_key("json") {
                println!("{}", serde_json::to_string_pretty(&serde_json::json!({ "build": b, "scores": res }))?);
            } else {
                let pct = |stat: &str, v: Option<&f64>| match (v, b.base.get(stat)) {
                    (Some(n), Some(o)) if *o != 0.0 => format!("{:+.1}%", (n / o - 1.0) * 100.0),
                    (Some(n), Some(o)) => format!("{:+.0}", n - o),
                    _ => "-".into(),
                };
                for (r, (_, item)) in res.iter().zip(&items) {
                    let name = format!("{} {}", item["name"].as_str().unwrap_or(""), item["typeLine"].as_str().unwrap_or("")).trim().to_string();
                    println!("{name}");
                    if let Some(e) = &r.error {
                        println!("  {e}");
                    }
                    for sl in &r.slots {
                        println!(
                            "  {:<12} (replaces {}): {} {}, EHP {}, Life {}, ES {}",
                            sl.slot,
                            sl.replaces.as_deref().unwrap_or("nothing"),
                            b.dps_stat,
                            pct(&b.dps_stat, sl.stats.get(&b.dps_stat)),
                            pct("TotalEHP", sl.stats.get("TotalEHP")),
                            pct("Life", sl.stats.get("Life")),
                            pct("EnergyShield", sl.stats.get("EnergyShield")),
                        );
                    }
                }
            }
        }
        _ => bail!("usage: ledger sync | leagues | board LEAGUE [UNIT] [N] [--json] | series LEAGUE ITEM QUOTE [HOURS] [--json] | flips LEAGUE [N] [SHARE%] [ORDER_DIV] [DIV_PER_1M_GOLD] | gold LEAGUE [N|--json] | liquidity LEAGUE [NAME|--json] | markets LEAGUE [NAME|--json] | flip LEAGUE A B | trade-data | trade-search LEAGUE TEXT | trade-fetch LEAGUE QUERY_ID IDS | trade-price [FILE] [--send LEAGUE] | trade-query FILE [--send LEAGUE] | trade-limits | characters [--json] | plan-archetypes [--json] | plan-template ARCHETYPE LEVEL [--mods M] [--out FILE] [--json] | pob-build FILE [--json] | pob-gems BUILD_FILE [--dps-skill L] [--json] | pob-score BUILD_FILE FETCH_JSON [--json] | pob-score BUILD_FILE ITEM_TEXT… --text | trade-find-best BUILD_FILE SLOT [--weights S=W,…] [--json] [--link LEAGUE] | tree-data [BUILD_FILE] [--json] | tree-skills BUILD_FILE | tree-opt BUILD_FILE [REQ_JSON] [--json] | tree-planner BUILD_FILE [--name NAME] [--send DIR|default]"),
    }
    Ok(())
}
