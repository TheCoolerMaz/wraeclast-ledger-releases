//! The Spreads engine: range flips and loops, its JSON payload, one pair's drill-down.

use crate::cli::fmt_hour;
use anyhow::{Context, Result, bail};
use rusqlite::Connection;
use wraeclast_ledger_lib::spreads::payload::{Knobs, compute_spreads_at};
use wraeclast_ledger_lib::spreads::{Assumptions, at_share};
use wraeclast_ledger_lib::{Spreads, compute_flip_detail, compute_spreads, db, find_item, query};

/// `ledger spreads LEAGUE [N] [SHARE%] [ORDER_DIV] [DIV_PER_1M_GOLD]`: top N range flips and loops by net profit/h.
pub fn spreads(conn: &Connection, args: &[String]) -> Result<()> {
    let arg = |i: usize| args.get(i).map(String::as_str);
    let league = arg(1).context("league required")?;
    let n: usize = arg(2).map(str::parse).transpose()?.unwrap_or(15);
    let a = Assumptions {
        share: arg(3).map(str::parse::<f64>).transpose()?.unwrap_or(10.0) / 100.0,
        order_div: arg(4).map(str::parse).transpose()?.unwrap_or(10.0),
        gold_value_div_per_m: arg(5).map(str::parse).transpose()?.unwrap_or(0.0),
    };
    let l = db::league_id(conn, league)?.context("unknown league")?;
    let t = std::time::Instant::now();
    let f = compute_spreads(conn, l)?.context("no data")?;
    println!(
        "Range flips to {} ({} rows, computed in {} ms) | share {:.0}%, order {} div, 1M gold = {} div",
        fmt_hour(f.latest),
        f.ranges.len(),
        t.elapsed().as_millis(),
        a.share * 100.0,
        a.order_div,
        a.gold_value_div_per_m
    );
    print_ranges(&f, a, n);
    print_loops(&f, a, n);
    Ok(())
}

/// An item's name in the payload, empty when unknown.
fn name(f: &Spreads, id: &i64) -> String {
    f.names.get(id).cloned().unwrap_or_default()
}

/// An optional number with `p` decimals, `-` when missing.
fn opt(v: Option<f64>, p: usize) -> String {
    v.map(|x| format!("{x:.p$}")).unwrap_or("-".into())
}

/// The range flips table: the N best by net profit/h at the given assumptions.
fn print_ranges(f: &Spreads, a: Assumptions, n: usize) {
    println!(
        "{:<46} {:>5} {:>5} {:>6} {:>4} {:>5} {:>6} {:>6} {:>6} {:>5} {:>6} {:>6} {:>7} {:>6}",
        "market",
        "marg%",
        "p25%",
        "vol/h",
        "bal",
        "held",
        "adv%",
        "7d%",
        "press",
        "tod%",
        "depth",
        "d/Mg",
        "net/h",
        "fill"
    );
    let mut ranges: Vec<_> = f
        .ranges
        .iter()
        .map(|r| {
            let s = at_share(r.cycle_cap_div_h, r.margin_pct / 100.0, r.gold_per_div, 2.0, 1.0, a);
            (r, s)
        })
        .collect();
    ranges.sort_by(|x, y| y.1.net_div_h.total_cmp(&x.1.net_div_h));
    for (r, s) in ranges.iter().take(n) {
        println!(
            "{:<46} {:>5.1} {:>5.1} {:>6.0} {:>4.2} {:>2}/{:<2} {:>6} {:>6} {:>6} {:>5} {:>6.0} {:>6.1} {:>7.2} {:>5.1}h",
            format!("{} <> {}", name(f, &r.a), name(f, &r.b)),
            r.margin_pct,
            r.p25_range_pct,
            r.vol_div_h,
            r.balance,
            r.days_held,
            r.days_total,
            opt(r.adverse_24h_pct, 1),
            opt(r.drift_7d_pct, 1),
            opt(r.pressure_pct, 0),
            opt(r.tod_edge_pct, 1),
            r.depth_div,
            r.div_per_mgold,
            s.net_div_h,
            s.fill_h
        );
    }
}

/// The loops (arbitrage routes): the N best by net profit/h at the given assumptions.
fn print_loops(f: &Spreads, a: Assumptions, n: usize) {
    println!("\nLoops ({} found):", f.loops.len());
    let mut loops: Vec<_> = f
        .loops
        .iter()
        .map(|lp| {
            let s = at_share(
                lp.min_leg_div_h,
                lp.profit_gain_pct / 100.0,
                lp.gold_per_div,
                1.0,
                3.0,
                a,
            );
            (lp, s)
        })
        .collect();
    loops.sort_by(|x, y| y.1.net_div_h.total_cmp(&x.1.net_div_h));
    for (lp, s) in loops.iter().take(n) {
        println!(
            "avg {:+6.1}%  worst {:+6.1}% (median {:>6}%, held {}/{})  {} -> {} -> {}  | {:.0} div/h thinnest, depth {:.0}, {:.1} div/Mg, net {:.2}/h",
            lp.gain_pct,
            lp.worst_gain_pct,
            opt(lp.median_worst_gain_pct, 1),
            lp.worst_windows_held,
            lp.windows_active,
            name(f, &lp.path[0]),
            name(f, &lp.path[1]),
            name(f, &lp.path[2]),
            lp.min_leg_div_h,
            lp.depth_div,
            lp.div_per_mgold,
            s.net_div_h
        );
    }
}

/// `ledger spreads-json LEAGUE [AS_OF]`: the GUI's Spreads payload as JSON, optionally as it was at an earlier hour;
/// tuning overrides come from `WL_*` environment variables.
pub fn spreads_json(conn: &Connection, args: &[String]) -> Result<()> {
    let arg = |i: usize| args.get(i).map(String::as_str);
    let league = arg(1).context("league required")?;
    let l = db::league_id(conn, league)?.context("unknown league")?;
    let as_of = match arg(2) {
        None => None,
        Some(s) if s.starts_with('-') => {
            let back: i64 = s[1..].parse().context("AS_OF: -N hours")?;
            Some(query::latest_hour(conn, l)?.context("no data")? - back * 3600)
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
    let f = compute_spreads_at(conn, l, as_of, &knobs)?.context("no data")?;
    println!("{}", serde_json::to_string(&f)?);
    Ok(())
}

/// `ledger flip LEAGUE ITEM_A ITEM_B`: one pair's drill-down: ratios, time of day, daily history.
pub fn flip(conn: &Connection, args: &[String]) -> Result<()> {
    let arg = |i: usize| args.get(i).map(String::as_str);
    let (Some(league), Some(x), Some(y)) = (arg(1), arg(2), arg(3)) else {
        bail!("usage: ledger flip LEAGUE ITEM_A ITEM_B");
    };
    let l = db::league_id(conn, league)?.context("unknown league")?;
    let a = find_item(conn, x)?.context("unknown item a")?;
    let b = find_item(conn, y)?.context("unknown item b")?;
    let d = compute_flip_detail(conn, l, a, b)?.context("no data for that pair")?;
    let (pn, cn) = (
        query::display_name(conn, d.pricey)?,
        query::display_name(conn, d.cheap)?,
    );
    let r = |o: &Option<wraeclast_ledger_lib::spreads::ratio::Ratio>| {
        o.as_ref()
            .map(|r| format!("{} {cn} : {} {pn} (= {:.4}, {}h)", r.cheap, r.pricey, r.price, r.hours))
            .unwrap_or("-".into())
    };
    let q = &d.ratios;
    println!("Prices in {cn} per 1 {pn}. 24h VWAP {:?}", q.vwap);
    println!("common low  {}", r(&q.common_low));
    println!("common high {}", r(&q.common_high));
    println!(
        "suggest buy  {} {pn} for {} {cn}   sell {} {pn} for {} {cn}   inside margin {:?}%",
        q.buy.as_ref().map_or(0, |x| x.pricey),
        q.buy.as_ref().map_or(0, |x| x.cheap),
        q.sell.as_ref().map_or(0, |x| x.pricey),
        q.sell.as_ref().map_or(0, |x| x.cheap),
        q.margin_pct.map(|m| (m * 10.0).round() / 10.0)
    );
    println!("\nhour(UTC)  n   price-dev%  range%   vol div");
    for t in &d.tod {
        println!(
            "  {:02}     {:>3}  {:>8}  {:>7}  {:>8.0}",
            t.hour_utc,
            t.samples,
            t.dev_pct.map(|v| format!("{v:+.2}")).unwrap_or("-".into()),
            t.median_range_pct.map(|v| format!("{v:.1}")).unwrap_or("-".into()),
            t.avg_vol_div
        );
    }
    println!("\nday ending        vwap      range%   vol div  hrs");
    for p in &d.daily {
        println!(
            "  {}  {:>9}  {:>7}  {:>8.0}  {:>3}",
            fmt_hour(p.end),
            p.vwap.map(|v| format!("{v:.4}")).unwrap_or("-".into()),
            p.median_range_pct.map(|v| format!("{v:.1}")).unwrap_or("-".into()),
            p.vol_div,
            p.hours_traded
        );
    }
    Ok(())
}
