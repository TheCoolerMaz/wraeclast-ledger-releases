//! Exact exchange ratios. The API reports fills as integer ratios (e.g. 1 Divine : 2 Annul),
//! so we can see which ratios the market is using and suggest one in between.
//!
//! Prices are "cheap per 1 pricey" (e.g. Annul per Divine), whichever item is worth more.

use super::{DAY, Hour, window_vwap};
use serde::Serialize;
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize)]
pub struct Ratio {
    /// Units of the cheap item.
    pub cheap: u64,
    /// Units of the pricey item.
    pub pricey: u64,
    pub price: f64,
    /// Hours (last 24h) in which this was the hour's low / high fill ratio (0 for suggestions).
    pub hours: u32,
}

impl Ratio {
    fn new(cheap: u64, pricey: u64, hours: u32) -> Self {
        Self {
            cheap,
            pricey,
            price: cheap as f64 / pricey as f64,
            hours,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct InsideRatios {
    /// 24h VWAP, cheap per pricey.
    pub vwap: Option<f64>,
    /// Fair-price anchor the suggestions sit either side of: the median hourly VWAP (robust to
    /// spike hours), or the midpoint of the common low/high if that falls outside them.
    pub anchor: Option<f64>,
    /// Most common low and high fill ratios over the last 24h.
    pub common_low: Option<Ratio>,
    pub common_high: Option<Ratio>,
    /// Buy the pricey item a little above the common low, sell a little below the common
    /// high: the cleanest ratio strictly between each common ratio and the anchor, nearest
    /// the common ratio (see `clean_between`).
    pub buy: Option<Ratio>,
    pub sell: Option<Ratio>,
    /// sell / buy - 1, in percent. None when the market trades at a single ratio (no room
    /// inside the crowd).
    pub margin_pct: Option<f64>,
}

/// Common ratios and inside suggestions from the 24h ending at `latest`.
/// `a_pricier`: whether item a (the pair's first item) is the pricier one.
pub fn inside_ratios(rows: &[Hour], latest: i64, a_pricier: bool) -> InsideRatios {
    let as_ratio = |qa: i64, qb: i64| -> Option<(u64, u64)> {
        let (qp, qc) = if a_pricier { (qa, qb) } else { (qb, qa) };
        if qp <= 0 || qc <= 0 {
            return None;
        }
        let g = gcd(qc as u64, qp as u64);
        Some((qc as u64 / g, qp as u64 / g))
    };
    let mut lows: HashMap<(u64, u64), u32> = HashMap::new();
    let mut highs: HashMap<(u64, u64), u32> = HashMap::new();
    for h in rows.iter().filter(|h| h.hour > latest - DAY && h.traded()) {
        let (Some(r1), Some(r2)) = (as_ratio(h.lr_a, h.lr_b), as_ratio(h.hr_a, h.hr_b)) else {
            continue;
        };
        let p = |r: (u64, u64)| r.0 as f64 / r.1 as f64;
        let (lo, hi) = if p(r1) <= p(r2) { (r1, r2) } else { (r2, r1) };
        *lows.entry(lo).or_default() += 1;
        *highs.entry(hi).or_default() += 1;
    }
    // Most frequent; ties go to the simpler ratio.
    let most = |m: &HashMap<(u64, u64), u32>| {
        m.iter()
            .max_by_key(|(r, n)| (**n, std::cmp::Reverse(r.0 + r.1)))
            .map(|(&(c, p), &n)| Ratio::new(c, p, n))
    };
    let (common_low, common_high) = (most(&lows), most(&highs));
    let conv = |v: f64| if a_pricier { v } else { 1.0 / v };
    let vwap = window_vwap(rows, latest - DAY, latest).map(conv);
    // A few spike hours can drag the 24h VWAP outside the common band (Omen of Whittling:
    // fills at 15/16 div, VWAP 16.9 from hours trading up to 24), so anchor on the median
    // hourly VWAP, falling back to the band's geometric midpoint.
    let hourly: Vec<f64> = rows
        .iter()
        .filter(|h| h.hour > latest - DAY)
        .filter_map(|h| h.vwap())
        .map(conv)
        .collect();
    let anchor = match (&common_low, &common_high) {
        (Some(l), Some(h)) if l.price < h.price => {
            let inside = |v: &f64| *v > l.price && *v < h.price;
            Some(
                super::median(hourly)
                    .filter(inside)
                    .unwrap_or((l.price * h.price).sqrt()),
            )
        }
        _ => None,
    };
    let mk = |pq: Option<(u64, u64)>| pq.map(|(c, p)| Ratio::new(c, p, 0));
    let (buy, sell) = match (&common_low, &common_high, anchor) {
        (Some(l), Some(h), Some(m)) => (
            mk(clean_between(l.price, m, true).first().copied()),
            mk(clean_between(m, h.price, false).first().copied()),
        ),
        _ => (None, None),
    };
    let margin_pct = match (&buy, &sell) {
        (Some(b), Some(s)) if s.price > b.price => Some((s.price / b.price - 1.0) * 100.0),
        _ => None,
    };
    InsideRatios {
        vwap,
        anchor,
        common_low,
        common_high,
        buy,
        sell,
        margin_pct,
    }
}

/// Largest pricey-item term a suggested ratio may use. The market fills at whole and half
/// ratios: of 14 days of hourly low/high fills (Forbidden Rites), 90% were N:1,
/// 4.9% N:2, 1.5% thirds, 0.8% quarters; per available ratio a half was used ~6x more than
/// each third and ~12x more than each quarter. A ratio like 24:5 can only be filled 5 at a
/// time, by someone who wants that odd amount, so it isn't suggested.
pub const MAX_CLEAN_TERM: u64 = 4;

/// Clean ratios (cheap per pricey) strictly between `lo` and `hi`: those with the smallest
/// pricey term (1, then 2, 3, 4) that has any. Returns the one nearest the crowd's end
/// (`lo` if `near_lo`, else `hi`) first, then, if different, the one nearest the gap's middle.
/// Empty when no clean ratio fits (crowd levels too close together).
pub fn clean_between(lo: f64, hi: f64, near_lo: bool) -> Vec<(u64, u64)> {
    if !(lo >= 0.0 && hi.is_finite() && hi > lo) {
        return Vec::new();
    }
    let (lo_x, hi_x) = (lo * (1.0 + 1e-9), hi * (1.0 - 1e-9));
    for p in 1..=MAX_CLEAN_TERM {
        let pf = p as f64;
        let mut c_min = ((lo * pf).floor() as u64 + 1).max(1);
        while (c_min as f64) / pf <= lo_x {
            c_min += 1;
        }
        let mut c_max = (hi * pf).ceil() as u64;
        while c_max > 0 && (c_max as f64) / pf >= hi_x {
            c_max -= 1;
        }
        if c_min > c_max {
            continue;
        }
        // Any fraction here is already in lowest terms: a reducible one would have a smaller
        // term and would have been found at that p.
        let tight = if near_lo { c_min } else { c_max };
        let mid = ((lo * hi).sqrt() * pf).round().clamp(c_min as f64, c_max as f64) as u64;
        let mut out = vec![(tight, p)];
        if mid != tight {
            out.push((mid, p));
        }
        return out;
    }
    Vec::new()
}

pub fn gcd(a: u64, b: u64) -> u64 {
    if b == 0 { a } else { gcd(b, a % b) }
}
