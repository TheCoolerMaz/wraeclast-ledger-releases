//! Currency loops: X -> Y -> Z -> X at recent volume-weighted rates multiplying to > 1.
//! Every leg must have traded in most recent hours (one-off fat-finger fills create fake
//! loops), and persistence across 6h windows over the history shows whether it recurs.
//!
//! Average rates sit mid-spread. Running a loop means taking instant fills to finish before
//! prices move, i.e. the unfavourable end of each leg's range, so each loop also gets a
//! worst-case gain from the median of each leg's hourly unfavourable end. Profit uses that.
//!
//! The unfavourable end is only the other side of the book when the hour was two-sided: in an
//! hour that traded at a single ratio, or with (almost) all volume at one end, the fills may all
//! have been makers on one side being hit (Chaos <> Essence of Delirium traded only at 15:1 —
//! sellers hitting standing bids — while ~115 essences stayed listed untouched, and the essence
//! traded at ~3 div elsewhere). A leg is takeable (`instant`) only with enough two-sided hours
//! whose taker end carried at least `MIN_END_SHARE` of the volume.

use super::{Econ, HOUR, Hourly, median};
use serde::Serialize;
use std::collections::{HashMap, HashSet};

pub struct LoopParams {
    pub window_h: i64,
    pub top_items: usize,
    /// Minimum leg volume over the window, in Divine.
    pub min_leg_vol_div: f64,
    pub min_leg_hours: u32,
    pub min_gain_pct: f64,
    pub history_days: i64,
    /// See `MIN_END_SHARE`.
    pub min_end_share: f64,
}

impl Default for LoopParams {
    fn default() -> Self {
        Self {
            window_h: 6,
            top_items: 80,
            min_leg_vol_div: 50.0,
            min_leg_hours: 4,
            min_gain_pct: 0.5,
            history_days: 14,
            min_end_share: MIN_END_SHARE,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct LoopRow {
    /// Trade order: path[0] -> path[1] -> path[2] -> path[0].
    pub path: [i64; 3],
    pub categories: Vec<String>,
    /// Units received per unit given, for each leg.
    pub rates: [f64; 3],
    pub gain_pct: f64,
    /// Smallest leg volume per hour over the window, in Divine (= capacity at 100% share).
    pub min_leg_div_h: f64,
    pub gold_per_div: f64,
    pub div_per_mgold: f64,
    /// Smallest Divine value listed on either side of any leg in the latest hour.
    pub depth_div: f64,
    /// Per leg: Divine value of the item you receive listed in the latest hour (lowest stock):
    /// what an instant take of that leg can consume.
    pub take_depth_div: [f64; 3],
    /// Earlier windows (same length) where all legs traded, and where the loop still paid.
    pub windows_active: u32,
    pub windows_held: u32,
    pub median_gain_pct: Option<f64>,
    /// Rates at the taker's (unfavourable) end of each leg: median over the window's hours
    /// where that end is evidenced (see `instant`).
    pub worst_rates: [f64; 3],
    /// Per leg: whether `worst_rates` is a price a taker could get (two-sided hours with volume
    /// at the taker's end in at least half the leg's traded hours). If false, the leg can only
    /// be posted, and its worst rate is the median of all hourly unfavourable ends (no evidence).
    pub instant: [bool; 3],
    /// Gain if every leg fills at its unfavourable end.
    pub worst_gain_pct: f64,
    pub median_worst_gain_pct: Option<f64>,
    /// Earlier windows where the loop still paid at worst-case rates.
    pub worst_windows_held: u32,
    /// Gain used for profit: worst-case, and the lower of now and its median so a one-off
    /// spike doesn't dominate. Never negative (a losing loop just earns nothing).
    pub profit_gain_pct: f64,
}

#[derive(Default, Clone)]
struct Agg {
    va: i64,
    vb: i64,
    hours: u32,
    /// Hourly fill range ends, b per a.
    lows: Vec<f64>,
    highs: Vec<f64>,
    /// Range ends where a taker demonstrably traded: two-sided hours with at least
    /// `MIN_END_SHARE` of the volume at that end. Selling a for b gets the low end; buying a
    /// with b pays the high end.
    take_lows: Vec<f64>,
    take_highs: Vec<f64>,
}

/// Minimum share of an hour's volume at the taker's end for that end to count as a takeable
/// price (w from the two-point model: share at the high end = (vwap - lo) / (hi - lo)).
pub const MIN_END_SHARE: f64 = 0.1;

/// Whether an hour shows takers at its low and high end (b per a), from the two-point split.
pub fn taker_ends(h: &super::Hour) -> Option<(f64, f64, bool, bool)> {
    taker_ends_with(h, MIN_END_SHARE)
}

/// `taker_ends` with a given minimum end share.
pub fn taker_ends_with(h: &super::Hour, min_end_share: f64) -> Option<(f64, f64, bool, bool)> {
    let (lo, hi) = h.range()?;
    let v = h.vwap()?;
    if hi <= lo * (1.0 + 1e-9) {
        return Some((lo, hi, false, false));
    }
    let w = ((v - lo) / (hi - lo)).clamp(0.0, 1.0);
    Some((lo, hi, 1.0 - w >= min_end_share, w >= min_end_share))
}

pub fn loops(hourly: &Hourly, latest: i64, econ: &Econ<'_>, p: &LoopParams) -> Vec<LoopRow> {
    let win = p.window_h * HOUR;
    let n_windows = (p.history_days * 24 / p.window_h) as usize;

    // Per pair, per window: summed volumes and traded hours. Window 0 is the most recent.
    let mut agg: HashMap<(i64, i64), Vec<Agg>> = HashMap::new();
    let mut depth: HashMap<(i64, i64), f64> = HashMap::new();
    // Divine listed of each item of a pair (a, b) in the latest hour.
    let mut stock: HashMap<(i64, i64), (f64, f64)> = HashMap::new();
    for (&(a, b), rows) in hourly {
        let mut w = vec![Agg::default(); n_windows];
        for h in rows.iter().filter(|h| h.traded()) {
            let idx = ((latest - h.hour) / win) as usize;
            if idx < n_windows {
                w[idx].va += h.vol_a;
                w[idx].vb += h.vol_b;
                w[idx].hours += 1;
                if let Some((lo, hi, lo_ok, hi_ok)) = taker_ends_with(h, p.min_end_share) {
                    w[idx].lows.push(lo);
                    w[idx].highs.push(hi);
                    if lo_ok {
                        w[idx].take_lows.push(lo);
                    }
                    if hi_ok {
                        w[idx].take_highs.push(hi);
                    }
                }
            }
        }
        if let (Some(last), Some(va), Some(vb)) = (rows.last(), econ.value(a), econ.value(b)) {
            let (sa, sb) = (last.lo_stock_a as f64 * va, last.lo_stock_b as f64 * vb);
            depth.insert((a, b), sa.min(sb));
            stock.insert((a, b), (sa, sb));
        }
        agg.insert((a, b), w);
    }

    // Most liquid items only: loops through thin markets are noise.
    let mut items: Vec<(i64, f64)> = econ.vals.iter().map(|(k, v)| (*k, v.vol_base)).collect();
    items.sort_by(|l, r| r.1.total_cmp(&l.1));
    let keep: HashSet<i64> = items.iter().take(p.top_items).map(|x| x.0).collect();

    let leg_ok = |g: &Agg, a: i64| -> bool {
        g.hours >= p.min_leg_hours && econ.value(a).is_some_and(|v| g.va as f64 * v >= p.min_leg_vol_div)
    };
    let mut adj: HashMap<i64, Vec<i64>> = HashMap::new();
    for (&(a, b), w) in &agg {
        if keep.contains(&a) && keep.contains(&b) && leg_ok(&w[0], a) {
            adj.entry(a).or_default().push(b);
            adj.entry(b).or_default().push(a);
        }
    }
    // Rate x->y (units of y per x) in window i, if that leg traded enough there.
    let rate = |x: i64, y: i64, i: usize| -> Option<f64> {
        let (a, b) = (x.min(y), x.max(y));
        let g = agg.get(&(a, b))?.get(i)?;
        if !leg_ok(g, a) {
            return None;
        }
        Some(if x == a {
            g.vb as f64 / g.va as f64
        } else {
            g.va as f64 / g.vb as f64
        })
    };
    // Worst-case rate x->y in window i: fewest y per x, from the median hourly taker end, and
    // whether that end is evidenced in at least half the leg's traded hours. Without evidence,
    // the median of all hourly unfavourable ends (not a takeable price).
    let worst = |x: i64, y: i64, i: usize| -> Option<(f64, bool)> {
        let (a, b) = (x.min(y), x.max(y));
        let g = agg.get(&(a, b))?.get(i)?;
        if !leg_ok(g, a) {
            return None;
        }
        let (taken, all) = if x == a {
            (&g.take_lows, &g.lows)
        } else {
            (&g.take_highs, &g.highs)
        };
        let ok = taken.len() >= 2 && taken.len() * 2 >= g.hours as usize;
        let end = median(if ok { taken.clone() } else { all.clone() })?;
        Some((if x == a { end } else { 1.0 / end }, ok))
    };
    // Divine of y listed in the x/y market (what a taker of x -> y consumes).
    let take_depth = |x: i64, y: i64| -> f64 {
        stock
            .get(&(x.min(y), x.max(y)))
            .map_or(0.0, |&(sa, sb)| if y < x { sa } else { sb })
    };
    let leg_div = |x: i64, y: i64| -> f64 {
        let (a, b) = (x.min(y), x.max(y));
        agg.get(&(a, b))
            .and_then(|w| Some(w[0].va as f64 * econ.value(a)?))
            .unwrap_or(0.0)
    };
    let leg_depth = |x: i64, y: i64| depth.get(&(x.min(y), x.max(y))).copied().unwrap_or(0.0);

    let mut out = Vec::new();
    for (&x, ns) in &adj {
        for &y in ns {
            if y <= x {
                continue;
            }
            for &z in &adj[&y] {
                if z <= y || !adj[&z].contains(&x) {
                    continue;
                }
                // x < y < z: each triangle once; try both directions.
                for path in [[x, y, z], [x, z, y]] {
                    let legs = |i: usize| -> Option<[f64; 3]> {
                        Some([
                            rate(path[0], path[1], i)?,
                            rate(path[1], path[2], i)?,
                            rate(path[2], path[0], i)?,
                        ])
                    };
                    let worst_legs = |i: usize| -> Option<([f64; 3], [bool; 3])> {
                        let (w0, w1, w2) = (
                            worst(path[0], path[1], i)?,
                            worst(path[1], path[2], i)?,
                            worst(path[2], path[0], i)?,
                        );
                        Some(([w0.0, w1.0, w2.0], [w0.1, w1.1, w2.1]))
                    };
                    let Some(rates) = legs(0) else { continue };
                    let gain = rates[0] * rates[1] * rates[2] - 1.0;
                    if gain * 100.0 < p.min_gain_pct {
                        continue;
                    }
                    // Gold for cycling 1 div of path[0]: each leg pays the fee on what it receives.
                    let (Some(v0), Some(f0), Some(f1), Some(f2)) = (
                        econ.value(path[0]),
                        econ.fees.get(&path[0]),
                        econ.fees.get(&path[1]),
                        econ.fees.get(&path[2]),
                    ) else {
                        continue;
                    };
                    let u1 = rates[0] / v0;
                    let u2 = u1 * rates[1];
                    let u0 = u2 * rates[2];
                    let gold_per_div = u1 * *f1 as f64 + u2 * *f2 as f64 + u0 * *f0 as f64;

                    let Some((worst_rates, instant)) = worst_legs(0) else {
                        continue;
                    };
                    let worst_gain = worst_rates[0] * worst_rates[1] * worst_rates[2] - 1.0;
                    let (mut active, mut held, mut gains) = (0u32, 0u32, Vec::new());
                    let (mut worst_held, mut worst_gains) = (0u32, Vec::new());
                    for i in 1..n_windows {
                        if let Some(r) = legs(i) {
                            let g = r[0] * r[1] * r[2] - 1.0;
                            active += 1;
                            if g * 100.0 >= p.min_gain_pct {
                                held += 1;
                            }
                            gains.push(g * 100.0);
                        }
                        if let Some((r, _)) = worst_legs(i) {
                            let g = r[0] * r[1] * r[2] - 1.0;
                            if g * 100.0 >= p.min_gain_pct {
                                worst_held += 1;
                            }
                            worst_gains.push(g * 100.0);
                        }
                    }
                    let min_leg = leg_div(x, y).min(leg_div(y, z)).min(leg_div(z, x));
                    let median_gain_pct = median(gains);
                    let median_worst_gain_pct = median(worst_gains);
                    let profit_gain_pct = median_worst_gain_pct
                        .map_or(worst_gain * 100.0, |m| m.min(worst_gain * 100.0))
                        .max(0.0);
                    out.push(LoopRow {
                        path,
                        categories: econ.category_of(&path),
                        rates,
                        gain_pct: gain * 100.0,
                        min_leg_div_h: min_leg / p.window_h as f64,
                        gold_per_div,
                        div_per_mgold: profit_gain_pct / 100.0 / gold_per_div * 1e6,
                        depth_div: leg_depth(x, y).min(leg_depth(y, z)).min(leg_depth(z, x)),
                        windows_active: active,
                        windows_held: held,
                        median_gain_pct,
                        worst_rates,
                        instant,
                        take_depth_div: [
                            take_depth(path[0], path[1]),
                            take_depth(path[1], path[2]),
                            take_depth(path[2], path[0]),
                        ],
                        worst_gain_pct: worst_gain * 100.0,
                        median_worst_gain_pct,
                        worst_windows_held: worst_held,
                        profit_gain_pct,
                    });
                }
            }
        }
    }
    out.sort_by(|l, r| {
        (r.min_leg_div_h * r.profit_gain_pct)
            .total_cmp(&(l.min_leg_div_h * l.profit_gain_pct))
            .then(r.worst_gain_pct.total_cmp(&l.worst_gain_pct))
    });
    out
}
