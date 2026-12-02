//! The trade site (undocumented API; each command is one explicit action, see the library's `trade` module):
//! static data, search, fetch, price check, filter states, listing rows, the limiter's state, Find best.

use crate::cli::{read_input, split_flags};
use anyhow::{Context, Result, bail};
use rusqlite::Connection;
use wraeclast_ledger_lib::{cx, trade};

pub fn print_limits() {
    for v in trade::limits() {
        let lim: Vec<String> = v
            .limits
            .iter()
            .map(|l| format!("{}/{}s used {}", l.max, l.window_s, l.used))
            .collect();
        print!(
            "  {:<8} {:<7} wait {:>5.1}s  [{}]",
            v.policy.name(),
            v.state,
            v.wait_s,
            lim.join(", ")
        );
        if let Some(r) = &v.reason {
            print!("  {r}");
        }
        println!();
        for (k, h) in &v.last_headers {
            println!("           {k}: {h}");
        }
        if let Some(r) = &v.last_429 {
            let ours: Vec<String> = r
                .ours
                .iter()
                .map(|l| format!("{}/{} per {}s", l.used, l.max, l.server_window_s))
                .collect();
            println!(
                "           last 429 at {}: ours then {}; body {}",
                trade::limiter::fmt_utc_hm(r.at_unix),
                ours.join(", "),
                r.body
            );
            for (k, h) in &r.headers {
                println!("             {k}: {h}");
            }
        }
    }
}

async fn fetch_and_print(conn: &Connection, league: &str, qid: &str, ids: &[String]) -> Result<()> {
    let names = trade::currency_names();
    let div = trade::currency_div(conn, league, &names)?;
    let rows = trade::fetch(qid, ids).await;
    print_limits();
    let now = cx::now();
    println!(
        "{:<44} {:>10} {:<18} {:>10} {:>5} {:>6} {:<8} instant",
        "item", "price", "currency", "div", "stack", "age", "seller"
    );
    for x in rows?.iter().map(|f| trade::types::listing_row(f, &names, &div)) {
        let item = if x.name.is_empty() {
            x.type_line.clone()
        } else {
            format!("{} {}", x.name, x.base_type)
        };
        println!(
            "{:<44} {:>10} {:<18} {:>10} {:>5} {:>6} {:<8} {}",
            item,
            x.price_amount.map(|a| format!("{a}")).unwrap_or("-".into()),
            x.price_currency_name.or(x.price_currency).unwrap_or("no price".into()),
            x.price_div.map(|d| format!("{d:.3}")).unwrap_or("-".into()),
            x.stack_size.map(|s| s.to_string()).unwrap_or_default(),
            parse_iso_unix(&x.indexed)
                .map(|t| age_str(now - t))
                .unwrap_or("?".into()),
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
            println!(
                "    [{}] {fid:<18} {val:<16}{}",
                if v.enabled { "x" } else { " " },
                v.note.as_ref().map(|n| format!("  -- {n}")).unwrap_or_default()
            );
        }
    }
    for (i, g) in st.stats.iter().enumerate() {
        let range = match g.count_text() {
            Some(t) => format!(
                ": {t} (min {}{})",
                bounds(g.min, g.max),
                if g.auto_min { ", automatic" } else { ", edited" }
            ),
            None if g.kind.has_group_range() => format!(" {}", bounds(g.min, g.max)),
            None => String::new(),
        };
        println!(
            "  stat group {} {}{range}{}",
            i + 1,
            g.kind.name(),
            if g.enabled { "" } else { " (off)" }
        );
        for r in &g.rows {
            println!(
                "    [{}] {:<10} {:<52} {:<12} {}{}{}{}",
                if r.enabled && !r.ids.is_empty() { "x" } else { " " },
                r.group,
                r.line.replace('\n', " / "),
                bounds(r.min, r.max),
                if r.ids.is_empty() {
                    "UNMATCHED".to_string()
                } else {
                    r.ids.join("|")
                },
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
async fn send_state(conn: &Connection, league: &str, st: &trade::filters::FilterState, no_fetch: bool) -> Result<()> {
    let res = trade::search(league, st).await;
    print_limits();
    let (r, hit) = res?;
    println!(
        "search {}: {} results{}{}",
        r.id,
        r.total,
        if r.inexact { " (inexact)" } else { "" },
        if hit { " (cached)" } else { "" }
    );
    if r.result.is_empty() || no_fetch {
        return Ok(());
    }
    eprintln!("waiting 5 s before fetch...");
    tokio::time::sleep(std::time::Duration::from_millis(5200)).await;
    let ids: Vec<String> = r.result.iter().take(trade::FETCH_MAX).cloned().collect();
    fetch_and_print(conn, league, &r.id, &ids).await
}

fn age_str(a: i64) -> String {
    if a < 3600 {
        format!("{}m", a / 60)
    } else if a < 172_800 {
        format!("{}h", a / 3600)
    } else {
        format!("{}d", a / 86_400)
    }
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

/// `ledger trade-data [items|static|stats|filters|all]`: download the trade site's static data if missing or old.
pub async fn trade_data(args: &[String]) -> Result<()> {
    let arg = |i: usize| args.get(i).map(String::as_str);
    use trade::static_data::Kind;
    let kinds: Vec<Kind> = match arg(1) {
        None | Some("all") => Kind::ALL.to_vec(),
        Some(k) => vec![Kind::parse(k).context("kind: items | static | stats | filters | all")?],
    };
    let done = trade::refresh_static_many(&kinds).await;
    for k in &kinds {
        let p = trade::static_data::path(*k);
        let age = trade::static_data::age(*k)
            .map(|a| age_str(a.as_secs() as i64))
            .unwrap_or("missing".into());
        println!("{:<7} {} ({age} old)", k.name(), p.display());
    }
    print_limits();
    println!("downloaded: {:?}", done?);
    Ok(())
}

/// `ledger trade-search LEAGUE TEXT [--status S] [--category ID] [--no-fetch]`: search by name, then fetch the
/// first listings.
pub async fn trade_search(conn: &Connection, args: &[String]) -> Result<()> {
    let (pos, flags) = split_flags(&args[1..]);
    let (Some(league), Some(text)) = (pos.first(), pos.get(1)) else {
        bail!("usage: ledger trade-search LEAGUE TEXT [--status S] [--category ID] [--no-fetch]");
    };
    let status = flags.get("status").map(|s| s.parse()).transpose()?.unwrap_or_default();
    let st = trade::filters::FilterState::for_name(text, flags.get("category").map(String::as_str), status);
    println!("query: {}", trade::filters::body(&st, &trade::items()));
    send_state(conn, league, &st, flags.contains_key("no-fetch")).await?;
    Ok(())
}

/// `ledger trade-fetch LEAGUE QUERY_ID ID[,ID...]`: fetch listings of an earlier search.
pub async fn trade_fetch(conn: &Connection, args: &[String]) -> Result<()> {
    let arg = |i: usize| args.get(i).map(String::as_str);
    let (Some(league), Some(qid), Some(ids)) = (arg(1), arg(2), arg(3)) else {
        bail!("usage: ledger trade-fetch LEAGUE QUERY_ID ID[,ID...]   (at most 10 ids)");
    };
    let ids: Vec<String> = ids.split(',').map(str::to_string).collect();
    fetch_and_print(conn, league, qid, &ids).await?;
    Ok(())
}

/// `ledger trade-price [FILE|-] [--json] [--status S] [--link LEAGUE] [--send LEAGUE] [--no-fetch]`: price check
/// of copied item text; only `--send` makes a request.
pub async fn trade_price(conn: &Connection, args: &[String]) -> Result<()> {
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
        send_state(conn, league, &pc.state, flags.contains_key("no-fetch")).await?;
    }
    Ok(())
}

/// `ledger trade-query FILE|- [--link LEAGUE] [--send LEAGUE] [--no-fetch]`: a filter state as JSON, printed with
/// its query; only `--send` makes a request.
pub async fn trade_query(conn: &Connection, args: &[String]) -> Result<()> {
    let (pos, flags) = split_flags(&args[1..]);
    let st: trade::filters::FilterState =
        serde_json::from_str(&read_input(pos.first().map(String::as_str))?).context("filter state JSON")?;
    print_state(&st);
    println!("query: {}", trade::filters::body(&st, &trade::items()));
    if let Some(league) = flags.get("link") {
        println!("link: {}", trade::site_link(league, &st)?);
    }
    if let Some(league) = flags.get("send") {
        send_state(conn, league, &st, flags.contains_key("no-fetch")).await?;
    }
    Ok(())
}

/// `ledger trade-rows LEAGUE FILE`: a saved fetch response as the GUI's listing rows (no request).
pub fn trade_rows(conn: &Connection, args: &[String]) -> Result<()> {
    let arg = |i: usize| args.get(i).map(String::as_str);
    let (Some(league), Some(file)) = (arg(1), arg(2)) else {
        bail!("usage: ledger trade-rows LEAGUE FILE")
    };
    let names = trade::currency_names();
    let div = trade::currency_div(conn, league, &names)?;
    let r: trade::types::FetchResponse =
        serde_json::from_str(&read_input(Some(file))?).context("fetch response JSON")?;
    let rows: Vec<_> = r
        .result
        .iter()
        .flatten()
        .map(|f| trade::types::listing_row(f, &names, &div))
        .collect();
    println!("{}", serde_json::to_string_pretty(&rows)?);
    Ok(())
}

/// `ledger trade-find-best BUILD_FILE SLOT [--weights S=W,…] [--json] [--link LEAGUE] …`: which mods are worth
/// most to a build in a slot (PoB headless), and the search they make.
pub fn trade_find_best(args: &[String]) -> Result<()> {
    let (pos, flags) = split_flags(&args[1..]);
    let usage = "usage: ledger trade-find-best BUILD_FILE SLOT [--weights dps=1,TotalEHP=1] [--min-pct 100] [--main-skill N] [--no-res] [--no-attr] [--corrupted] [--runes] [--json] [--link LEAGUE]";
    let (Some(build), Some(slot)) = (pos.first().map(String::as_str), pos.get(1)) else {
        bail!(usage)
    };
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
        print_find_best(&out);
    }
    if let Some(league) = flags.get("link") {
        println!("{}", wraeclast_ledger_lib::trade::site_link(league, &out.state)?);
    }
    Ok(())
}

/// Find best's summary, its floors and the mods it weighed (ticked: the ones its search uses).
fn print_find_best(out: &trade::find_best::Out) {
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
    for (i, m) in f
        .mods
        .iter()
        .enumerate()
        .take(wraeclast_ledger_lib::trade::find_best::MAX_ROWS)
    {
        let ch: Vec<String> = f
            .stats
            .iter()
            .filter_map(|s| {
                m.changes
                    .get(&s.stat)
                    .filter(|v| v.abs() >= 0.05)
                    .map(|v| format!("{} {v:+.1}", s.label))
            })
            .collect();
        let flat = if m.flat() {
            format!(
                "  ⚠ at {}: {:.1} (not per point)",
                m.top.unwrap_or(m.value),
                m.top_worth.unwrap_or(m.worth)
            )
        } else {
            String::new()
        };
        println!(
            "  {} {:<56} at {:>5}: worth {:>6.1}, per point {:.4}  {}{flat}",
            if i < out.ticked { "✓" } else { " " },
            m.text,
            m.value,
            m.worth,
            m.weight,
            ch.join(", ")
        );
    }
}
