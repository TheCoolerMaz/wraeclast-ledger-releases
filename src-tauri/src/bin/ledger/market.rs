//! The Market tab's views: board, price series, liquidity, per-currency markets, gold.

use crate::cli::fmt_hour;
use anyhow::{Context, Result, bail};
use rusqlite::Connection;
use wraeclast_ledger_lib::{cx, db, find_item, query};

/// `ledger board LEAGUE [UNIT] [N] [--json]`: top N items by volume valued in UNIT; `--json` prints every row.
pub fn board(conn: &Connection, args: &[String]) -> Result<()> {
    let json = args.iter().any(|a| a == "--json");
    let pos: Vec<&str> = args.iter().map(String::as_str).filter(|a| *a != "--json").collect();
    let league = pos.get(1).copied().context("league required")?;
    let unit = pos.get(2).copied().unwrap_or("Divine Orb");
    let n: usize = pos.get(3).map(|s| s.parse()).transpose()?.unwrap_or(25);
    let l = db::league_id(conn, league)?.context("unknown league")?;
    let u = find_item(conn, unit)?.context("unknown unit item")?;
    let latest = query::latest_hour(conn, l)?.context("no data")?;
    let rows = query::market(conn, l, u, latest)?;
    if json {
        // The Market tab's payload (every row; N is ignored).
        println!("{}", serde_json::to_string(&rows)?);
        return Ok(());
    }
    println!(
        "{league}: {} items valued in {unit}, 24h to {}",
        rows.len(),
        fmt_hour(latest)
    );
    println!(
        "{:<34} {:>12} {:>8} {:>12} {:>5} {:>4} {:>10}",
        "item", "value", "24h%", "vol 24h", "hrs", "mkts", "stock"
    );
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
    Ok(())
}

/// `ledger liquidity LEAGUE [NAME|--json]`: per item over the last days: hours with a sale, units, Divine traded,
/// hourly price quartiles.
pub fn liquidity(conn: &Connection, args: &[String]) -> Result<()> {
    let arg = |i: usize| args.get(i).map(String::as_str);
    let league = arg(1).context("league required")?;
    let l = db::league_id(conn, league)?.context("unknown league")?;
    let latest = query::latest_hour(conn, l)?.context("no data")?;
    let rows = query::liquidity(conn, l, latest, query::LIQUIDITY_DAYS)?;
    if arg(2) == Some("--json") {
        println!("{}", serde_json::to_string(&rows)?);
        return Ok(());
    }
    let filter = arg(2).map(str::to_lowercase);
    println!(
        "{league}: last {} days to {}; price = hourly Divine per unit (one value per hour)",
        query::LIQUIDITY_DAYS,
        fmt_hour(latest)
    );
    println!(
        "{:<40} {:>8} {:>8} {:>8} {:>8} {:>8} {:>8}",
        "item", "hours", "units", "div", "p25", "median", "p75"
    );
    for r in rows.iter().filter(|r| {
        filter
            .as_ref()
            .is_none_or(|f| r.name.to_lowercase().contains(f.as_str()))
    }) {
        println!(
            "{:<40} {:>8} {:>8} {:>8.1} {:>8.3} {:>8.3} {:>8.3}",
            r.name, r.hours, r.units, r.div, r.p25, r.median, r.p75
        );
    }
    Ok(())
}

/// `ledger markets LEAGUE [NAME|--json]`: 24 h per item and quote currency: median, instant buy / sell.
pub fn markets(conn: &Connection, args: &[String]) -> Result<()> {
    let arg = |i: usize| args.get(i).map(String::as_str);
    let league = arg(1).context("league required")?;
    let l = db::league_id(conn, league)?.context("unknown league")?;
    let latest = query::latest_hour(conn, l)?.context("no data")?;
    let rows = query::currency_markets(conn, l, latest)?;
    if arg(2) == Some("--json") {
        println!("{}", serde_json::to_string(&rows)?);
        return Ok(());
    }
    let filter = arg(2).map(str::to_lowercase);
    println!(
        "{league}: 24h to {}; prices in the currency per item; buy / sell = instant (median taker end), div = at the currency's valuation",
        fmt_hour(latest)
    );
    println!(
        "{:<36} {:<12} {:>5} {:>8} {:>10} {:>10} {:>10} {:>9} {:>9} {:>9}",
        "item", "in", "hours", "units", "median", "buy", "sell", "med div", "buy div", "sell div"
    );
    let f = |v: Option<f64>| v.map_or("-".to_string(), |v| format!("{v:.4}"));
    for r in rows.iter().filter(|r| {
        filter
            .as_ref()
            .is_none_or(|f| r.name.to_lowercase().contains(f.as_str()))
    }) {
        for m in &r.markets {
            let d = |v: Option<f64>| f(v.map(|v| v * m.currency_div));
            println!(
                "{:<36} {:<12} {:>5} {:>8} {:>10.4} {:>10} {:>10} {:>9} {:>9} {:>9}",
                r.name,
                m.currency,
                m.hours,
                m.units,
                m.median,
                f(m.buy),
                f(m.sell),
                d(Some(m.median)),
                d(m.buy),
                d(m.sell)
            );
        }
    }
    Ok(())
}

/// `ledger gold LEAGUE [N|--json]`: exchange items by Divine per 1M gold from vendoring them.
pub fn gold(conn: &Connection, args: &[String]) -> Result<()> {
    let arg = |i: usize| args.get(i).map(String::as_str);
    let league = arg(1).context("league required")?;
    let l = db::league_id(conn, league)?.context("unknown league")?;
    let latest = query::latest_hour(conn, l)?.context("no data")?;
    let mut rows = query::gold(conn, l, latest)?;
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
    let per_m = |r: &query::GoldRow| {
        if net(r) > 0.0 {
            format!("{:.2}", 1e6 / net(r))
        } else {
            "loses".into()
        }
    };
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
    println!(
        "{:<40} {:>10} {:>7} {:>6} {:>10} {:>6} {:>10}",
        "item", "div per 1M", "sells", "fee", "value div", "stack", "vol 24h"
    );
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
    Ok(())
}

/// `ledger series LEAGUE ITEM QUOTE [HOURS] [--json]`: hourly points, bridged when there is no direct pair.
pub fn series(conn: &Connection, args: &[String]) -> Result<()> {
    let json = args.iter().any(|a| a == "--json");
    let pos: Vec<&str> = args.iter().map(String::as_str).filter(|a| *a != "--json").collect();
    let (Some(league), Some(item), Some(quote)) = (pos.get(1).copied(), pos.get(2).copied(), pos.get(3).copied())
    else {
        bail!("usage: ledger series LEAGUE ITEM QUOTE [HOURS] [--json]");
    };
    let hours: i64 = pos.get(4).map(|s| s.parse()).transpose()?.unwrap_or(24);
    let l = db::league_id(conn, league)?.context("unknown league")?;
    let x = find_item(conn, item)?.context("unknown item")?;
    let q = find_item(conn, quote)?.context("unknown quote item")?;
    let to = cx::now();
    if !json {
        println!(
            "{:<18} {:>12} {:>12} {:>12} {:>10} {:>10}",
            "hour", "vwap", "lo", "hi", "vol_x", "vol_q"
        );
    }
    let sr = query::series_implied(conn, l, x, q, to - hours * 3600, to)?;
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
            fmt_hour(p.hour),
            p.vwap,
            p.lo,
            p.hi,
            p.vol_x,
            p.vol_q
        );
    }
    Ok(())
}
