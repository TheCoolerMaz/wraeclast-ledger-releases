//! The GUI's Spreads payload as of a past hour (backtest) and with tunable settings.
//!
//! `crate::compute_spreads` (the GUI's call) delegates here with the newest hour. Every
//! input is bounded by the as-of hour T: hourly rows in (T - 14 days, T], valuation over the
//! 24h ending at T, ladders/ranges/loops computed with `latest = T` (so latest-hour stock,
//! queues, depth and persistence windows all end at T). Item names, gold fees and categories
//! are static metadata, not market data.

use super::ladder::LadderParams;
use super::loops::LoopParams;
use super::ranges::RangeParams;
use crate::{LADDER_WINDOW_H, Spreads, SpreadsContext, db, query};
use anyhow::Result;
use rusqlite::Connection;
use std::collections::{HashMap, HashSet};

/// Settings the backtest varies (defaults = what the GUI uses).
#[derive(Debug, Clone, Copy, Default)]
pub struct Knobs {
    pub ladder: LadderParams,
    /// `loops::MIN_END_SHARE` override.
    pub min_end_share: Option<f64>,
    /// `Some(false)` = always the full 24h window, even in a league's first day (backtest).
    pub early_window: Option<bool>,
}

/// A league younger than the 24h window is read over the hours it has, down to this many: the
/// ranges need half of them traded, the ladders' reach shares are of this window (see
/// `window_for`).
pub const EARLY_MIN_WINDOW_H: i64 = 8;

/// Window for ranges and ladders: 24h, or the league's age while it is younger than that.
pub fn window_for(age_h: Option<i64>, knobs: &Knobs) -> i64 {
    match age_h {
        Some(a) if knobs.early_window != Some(false) => a.clamp(EARLY_MIN_WINDOW_H, LADDER_WINDOW_H),
        _ => LADDER_WINDOW_H,
    }
}

/// Context for the newest stored hour <= `as_of` (or the newest hour if None).
pub fn context_at(conn: &Connection, league: i64, as_of: Option<i64>) -> Result<Option<SpreadsContext>> {
    let Some(latest) = query::latest_hour_at(conn, league, as_of)? else {
        return Ok(None);
    };
    let core = [query::DIVINE, query::EXALTED, query::CHAOS]
        .iter()
        .filter_map(|m| db::item_id(conn, m).ok().flatten())
        .collect();
    Ok(Some(SpreadsContext {
        league,
        latest,
        vals: query::values_24h(conn, league, latest)?,
        fees: query::gold_fees(conn)?,
        categories: query::categories(conn)?,
        core,
    }))
}

/// `crate::compute_spreads` as of hour `as_of` (None = newest), with `knobs`.
pub fn compute_spreads_at(
    conn: &Connection,
    league: i64,
    as_of: Option<i64>,
    knobs: &Knobs,
) -> Result<Option<Spreads>> {
    let Some(ctx) = context_at(conn, league, as_of)? else {
        return Ok(None);
    };
    let league_age_h = query::league_age_h(conn, league, ctx.latest)?;
    let window_h = window_for(league_age_h, knobs);
    let rp = RangeParams {
        window_h,
        min_hours: ((window_h + 1) / 2) as u32,
        ..Default::default()
    };
    let mut lp = LoopParams::default();
    if let Some(s) = knobs.min_end_share {
        lp.min_end_share = s;
    }
    let days = rp.history_days.max(lp.history_days);
    let hourly = super::load_hourly(conn, league, ctx.latest - days * super::DAY, ctx.latest, None)?;
    let econ = ctx.econ();
    let ranges = super::ranges::ranges(&hourly, ctx.latest, &econ, &rp);
    let loops = super::loops::loops(&hourly, ctx.latest, &econ, &lp);

    let mut used: HashSet<i64> = ranges.iter().flat_map(|r| [r.a, r.b]).collect();
    used.extend(loops.iter().flat_map(|l| l.path));
    let mut names = query::names(conn)?;
    let fee_unknown = fee_unknown(&hourly, ctx.latest - window_h * 3600, &ctx, &names);
    names.retain(|k, _| used.contains(k));
    let value_div = ctx
        .vals
        .iter()
        .filter(|(k, _)| used.contains(k))
        .map(|(k, v)| (*k, v.value))
        .collect();
    let gold_fee = ctx
        .fees
        .iter()
        .filter(|(k, _)| used.contains(k))
        .map(|(k, v)| (*k, *v))
        .collect();
    let mut categories: Vec<String> = ranges
        .iter()
        .flat_map(|r| r.categories.clone())
        .chain(loops.iter().flat_map(|l| l.categories.clone()))
        .collect();
    categories.sort();
    categories.dedup();

    let mut pairs: HashSet<(i64, i64)> = ranges.iter().map(|r| (r.a, r.b)).collect();
    for l in &loops {
        for i in 0..3 {
            let (x, y) = (l.path[i], l.path[(i + 1) % 3]);
            pairs.insert((x.min(y), x.max(y)));
        }
    }
    let ladders = pairs
        .into_iter()
        .filter_map(|(a, b)| {
            let rows = hourly.get(&(a, b))?;
            let l = super::ladder::ladder_with(rows, a, b, ctx.latest, window_h, &econ, &knobs.ladder)?;
            Some((format!("{a}-{b}"), l))
        })
        .collect();
    Ok(Some(Spreads {
        latest: ctx.latest,
        league_age_h,
        window_h,
        ranges,
        loops,
        names,
        value_div,
        gold_fee,
        categories,
        ladders,
        fee_unknown,
    }))
}

/// Items traded after `from` with a value but no gold fee, by name: `ranges` / `loops` skip every
/// market that has one, so the views say how many were left out.
fn fee_unknown(hourly: &super::Hourly, from: i64, ctx: &SpreadsContext, names: &HashMap<i64, String>) -> Vec<String> {
    let mut ids: HashSet<i64> = HashSet::new();
    for (&(a, b), rows) in hourly {
        if rows.iter().any(|h| h.hour > from && h.vol_a > 0 && h.vol_b > 0) {
            ids.extend(
                [a, b]
                    .into_iter()
                    .filter(|x| !ctx.fees.contains_key(x) && ctx.vals.get(x).is_some_and(|v| v.value > 0.0)),
            );
        }
    }
    let mut out: Vec<String> = ids
        .into_iter()
        .map(|x| names.get(&x).cloned().unwrap_or_else(|| x.to_string()))
        .collect();
    out.sort();
    out
}
