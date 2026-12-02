//! Range flips: markets whose fills span a wide range within the hour, consistently.
//! Buy near the low and sell near the high of the same market.
//!
//! The margin used for profit is NOT the observed range: it is the gap between the cleanest
//! ratios just inside the crowd's common low and high (see `ratio::inside_ratios`) — what
//! you could post and expect to fill ahead of others — capped at the p25 hourly range.

use super::ratio::{InsideRatios, inside_ratios};
use super::{DAY, Econ, HOUR, Hour, Hourly, median, quantile, window_vwap};
use serde::Serialize;

pub struct RangeParams {
    /// Window for the headline stats (hours).
    pub window_h: i64,
    /// Minimum traded hours inside the window.
    pub min_hours: u32,
    pub min_vol_div_h: f64,
    /// Days of history used for persistence, trend and time of day.
    pub history_days: i64,
}

impl Default for RangeParams {
    fn default() -> Self {
        Self {
            window_h: 24,
            min_hours: 12,
            min_vol_div_h: 1.0,
            history_days: 14,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct RangeRow {
    pub a: i64,
    pub b: i64,
    pub categories: Vec<String>,
    /// Median / 25th percentile over traded hours of (hi / lo - 1), in percent.
    pub median_range_pct: f64,
    pub p25_range_pct: f64,
    pub hours: u32,
    /// Margin used for profit, in percent: the inside-ratio margin capped at the p25 hourly
    /// range (0 if there is no room inside the crowd's ratios).
    pub margin_pct: f64,
    pub inside: InsideRatios,
    /// Volume-weighted rate over the window: b per 1 a.
    pub vwap_b_per_a: f64,
    /// Traded volume per hour over the window, in Divine.
    pub vol_div_h: f64,
    /// 1 = fills split evenly between the low and high end of the range; 0 = all at one end.
    /// From where the hour's VWAP sits between its low and high fill.
    pub balance: f64,
    /// Share of the traded volume that filled at the pricey item's high price (w: where you sell); the rest
    /// filled at the low end. Low-end volume = vol_div_h × (1 − w), high-end = vol_div_h × w.
    pub high_end_share: f64,
    /// Divine you could cycle per hour at 100% share: the smaller of the volumes at the two
    /// ends of the range (you buy at one end and sell at the other).
    pub cycle_cap_div_h: f64,
    /// Currency to hold between cycles (the cheaper orientation in gold).
    pub hold: i64,
    pub gold_per_div: f64,
    /// Profit per 1M gold, in Divine, at the inside-ratio margin.
    pub div_per_mgold: f64,
    // --- book ---
    pub stock_a: i64,
    pub stock_b: i64,
    /// Smallest Divine value listed on either side during the latest hour: what you could
    /// fill straight away.
    pub depth_div: f64,
    /// Share of the listed stock that trades per hour (slower side). High = book refills fast.
    pub turnover_h: Option<f64>,
    /// Stock change of b minus that of a, last 6h vs the 18h before, in percent. Positive =
    /// a's listings draining faster than b's = buying pressure on a.
    pub pressure_pct: Option<f64>,
    // --- trend ---
    /// Price of a in b: last 6h VWAP vs the same 6h a day earlier (a market under 30h old: vs
    /// its first 6 hours).
    pub drift_24h_pct: Option<f64>,
    /// Last 24h VWAP vs the 24h a week earlier.
    pub drift_7d_pct: Option<f64>,
    /// 24h drift against the inventory you hold mid-cycle (positive = it hurts).
    pub adverse_24h_pct: Option<f64>,
    // --- persistence ---
    /// 24h windows (of `days_total` with data) where the range held: ≥ min hours traded and
    /// median range ≥ half of today's p25.
    pub days_held: u32,
    pub days_total: u32,
    // --- time of day (price of the pricier item, in UTC hours) ---
    /// Item the time-of-day figures refer to (the pricier of a and b).
    pub tod_item: i64,
    pub tod_cheap_hour: Option<u32>,
    pub tod_dear_hour: Option<u32>,
    /// Average gap between the cheapest and dearest hour of day, in percent.
    pub tod_edge_pct: Option<f64>,
}

/// Mean log-deviation of price by UTC hour of day, relative to each 24h window's VWAP.
/// Returns 24 slots of (mean deviation, samples). `price` maps a row to the price used.
pub fn tod_profile(
    rows: &[Hour],
    latest: i64,
    days: i64,
    price: impl Fn(&Hour) -> Option<f64>,
    vwap_of: impl Fn(&[Hour], i64, i64) -> Option<f64>,
) -> [(f64, u32); 24] {
    let mut acc = [(0.0f64, 0u32); 24];
    for k in 0..days {
        let (from, to) = (latest - (k + 1) * DAY, latest - k * DAY);
        let Some(day_vwap) = vwap_of(rows, from, to) else {
            continue;
        };
        for h in rows.iter().filter(|h| h.hour > from && h.hour <= to) {
            if let Some(p) = price(h) {
                let slot = (h.hour.rem_euclid(DAY) / HOUR) as usize;
                acc[slot].0 += (p / day_vwap).ln();
                acc[slot].1 += 1;
            }
        }
    }
    for s in &mut acc {
        if s.1 > 0 {
            s.0 /= s.1 as f64;
        }
    }
    acc
}

pub fn ranges(hourly: &Hourly, latest: i64, econ: &Econ<'_>, p: &RangeParams) -> Vec<RangeRow> {
    let mut out = Vec::new();
    let win_from = latest - p.window_h * HOUR;
    for (&(a, b), rows) in hourly {
        let recent: Vec<&Hour> = rows.iter().filter(|h| h.hour > win_from).collect();
        let traded: Vec<&Hour> = recent.iter().copied().filter(|h| h.range().is_some()).collect();
        let n = traded.len() as u32;
        if n < p.min_hours {
            continue;
        }
        let (Some(va), Some(vb)) = (econ.value(a), econ.value(b)) else {
            continue;
        };
        let (sum_a, sum_b): (i64, i64) = traded.iter().fold((0, 0), |s, h| (s.0 + h.vol_a, s.1 + h.vol_b));
        // Per window hour (not per active hour): an item trading half the day has half the capacity.
        let vol_div_h = sum_a as f64 * va / p.window_h as f64;
        if vol_div_h < p.min_vol_div_h {
            continue;
        }
        let mut spreads: Vec<f64> = traded.iter().filter_map(|h| h.range_frac()).collect();
        spreads.sort_by(f64::total_cmp);
        let (Some(med), Some(p25)) = (quantile(&spreads, 0.5), quantile(&spreads, 0.25)) else {
            continue;
        };

        // Where fills sit inside the range: with fills at lo and hi only, the a-volume share
        // traded at hi is w = (vwap - lo) / (hi - lo). Volume-weighted over the window.
        let (mut wsum, mut wvol) = (0.0, 0.0);
        for h in &traded {
            let (Some((lo, hi)), Some(v)) = (h.range(), h.vwap()) else {
                continue;
            };
            if hi > lo {
                wsum += ((v - lo) / (hi - lo)).clamp(0.0, 1.0) * h.vol_a as f64;
                wvol += h.vol_a as f64;
            }
        }
        let w_b_per_a = if wvol > 0.0 { wsum / wvol } else { 0.5 };
        let end_share = w_b_per_a.min(1.0 - w_b_per_a);

        let a_pricier = va >= vb;
        // `high_end_share` is the pricey item's high price (where you sell): b per a is that price
        // only when a is the pricey item; else its high end is the pricey item's low.
        let w = if a_pricier { w_b_per_a } else { 1.0 - w_b_per_a };
        let inside = inside_ratios(rows, latest, a_pricier);
        // Capped at the p25 hourly range: the common low and high can come from different
        // hours when the price drifts, and buying early / selling later is a trend bet, not
        // a repeatable flip (Her Declaration: 40% inside vs 12.6% p25 while moving 26%/day).
        let m = (inside.margin_pct.unwrap_or(0.0) / 100.0).min(p25);

        let (Some(ga), Some(gb)) = (econ.gold_per_div(a), econ.gold_per_div(b)) else {
            continue;
        };
        let (hold, gold_per_div) = if ga + (1.0 + m) * gb <= gb + (1.0 + m) * ga {
            (b, ga + (1.0 + m) * gb)
        } else {
            (a, gb + (1.0 + m) * ga)
        };

        // Book.
        let last = rows.last().copied();
        let depth_div = last.map_or(0.0, |h| (h.lo_stock_a as f64 * va).min(h.lo_stock_b as f64 * vb));
        let mean_stock = |rs: &[&Hour], f: fn(&Hour) -> i64| {
            (!rs.is_empty()).then(|| rs.iter().map(|h| f(h) as f64).sum::<f64>() / rs.len() as f64)
        };
        let turnover_h = (|| {
            let sa = mean_stock(&recent, |h| h.hi_stock_a)?;
            let sb = mean_stock(&recent, |h| h.hi_stock_b)?;
            (sa > 0.0 && sb > 0.0).then(|| {
                let hours = p.window_h as f64;
                ((sum_a as f64 / hours) / sa).min((sum_b as f64 / hours) / sb)
            })
        })();
        let pressure_pct = (|| {
            let r6: Vec<&Hour> = recent.iter().copied().filter(|h| h.hour > latest - 6 * HOUR).collect();
            let pr: Vec<&Hour> = recent.iter().copied().filter(|h| h.hour <= latest - 6 * HOUR).collect();
            let (a6, ap) = (mean_stock(&r6, |h| h.hi_stock_a)?, mean_stock(&pr, |h| h.hi_stock_a)?);
            let (b6, bp) = (mean_stock(&r6, |h| h.hi_stock_b)?, mean_stock(&pr, |h| h.hi_stock_b)?);
            (a6 > 0.0 && ap > 0.0 && b6 > 0.0 && bp > 0.0).then(|| ((b6 / bp).ln() - (a6 / ap).ln()) * 100.0)
        })();

        // Trend.
        let ratio = |x: Option<f64>, y: Option<f64>| Some((x? / y? - 1.0) * 100.0);
        // A market under 30h old (a new league) has no hours a day back: compare with its first
        // 6 hours instead, once those end before the last 6 begin. Without this nothing is a
        // trend risk in a league's first ~30h, when prices move most.
        let day_ago = window_vwap(rows, latest - 30 * HOUR, latest - 24 * HOUR).or_else(|| {
            let first = rows.first()?.hour;
            (first > latest - 30 * HOUR && first + 5 * HOUR <= latest - 6 * HOUR)
                .then(|| window_vwap(rows, first - HOUR, first + 5 * HOUR))
                .flatten()
        });
        let drift_24h_pct = ratio(window_vwap(rows, latest - 6 * HOUR, latest), day_ago);
        let drift_7d_pct = ratio(
            window_vwap(rows, latest - DAY, latest),
            window_vwap(rows, latest - 7 * DAY, latest - 6 * DAY),
        );
        // Holding b, you are long a mid-cycle: a falling hurts. Holding a, a rising hurts.
        let adverse_24h_pct = drift_24h_pct.map(|d| if hold == b { -d } else { d });

        // Persistence over 24h windows.
        let (mut days_held, mut days_total) = (0u32, 0u32);
        for k in 0..p.history_days {
            let (from, to) = (latest - (k + 1) * DAY, latest - k * DAY);
            let day: Vec<f64> = rows
                .iter()
                .filter(|h| h.hour > from && h.hour <= to)
                .filter_map(|h| h.range_frac())
                .collect();
            if day.is_empty() {
                continue;
            }
            days_total += 1;
            if day.len() as u32 >= p.min_hours && median(day).is_some_and(|m| p25 > 0.0 && m >= 0.5 * p25) {
                days_held += 1;
            }
        }

        // Time of day, for the pricier item priced in the cheaper one.
        let tod_item = if a_pricier { a } else { b };
        let price = |h: &Hour| h.vwap().map(|v| if a_pricier { v } else { 1.0 / v });
        let vwap_of = |rs: &[Hour], f: i64, t: i64| window_vwap(rs, f, t).map(|v| if a_pricier { v } else { 1.0 / v });
        let prof = tod_profile(rows, latest, p.history_days, price, vwap_of);
        let slots: Vec<(usize, f64)> = prof
            .iter()
            .enumerate()
            .filter(|(_, s)| s.1 >= 3)
            .map(|(i, s)| (i, s.0))
            .collect();
        let (tod_cheap_hour, tod_dear_hour, tod_edge_pct) = if slots.len() >= 12 {
            let lo = slots.iter().min_by(|x, y| x.1.total_cmp(&y.1)).unwrap();
            let hi = slots.iter().max_by(|x, y| x.1.total_cmp(&y.1)).unwrap();
            (
                Some(lo.0 as u32),
                Some(hi.0 as u32),
                Some(((hi.1 - lo.1).exp() - 1.0) * 100.0),
            )
        } else {
            (None, None, None)
        };

        out.push(RangeRow {
            a,
            b,
            categories: econ.category_of(&[a, b]),
            median_range_pct: med * 100.0,
            p25_range_pct: p25 * 100.0,
            hours: n,
            margin_pct: m * 100.0,
            inside,
            vwap_b_per_a: sum_b as f64 / sum_a as f64,
            vol_div_h,
            balance: 2.0 * end_share,
            high_end_share: w,
            cycle_cap_div_h: vol_div_h * end_share,
            hold,
            gold_per_div,
            div_per_mgold: m / gold_per_div * 1e6,
            stock_a: last.map_or(0, |h| h.hi_stock_a),
            stock_b: last.map_or(0, |h| h.hi_stock_b),
            depth_div,
            turnover_h,
            pressure_pct,
            drift_24h_pct,
            drift_7d_pct,
            adverse_24h_pct,
            days_held,
            days_total,
            tod_item,
            tod_cheap_hour,
            tod_dear_hour,
            tod_edge_pct,
        });
    }
    out.sort_by(|l, r| (r.cycle_cap_div_h * r.margin_pct).total_cmp(&(l.cycle_cap_div_h * l.margin_pct)));
    out
}
