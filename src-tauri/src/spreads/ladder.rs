//! Price ladder: how much volume would have reached an order at each candidate price.
//!
//! Prices are "cheap per 1 pricey" (P). On the exchange a fill happens at the maker's price,
//! so fills at the low end of an hour were pricey-buyers' orders being taken, and fills at the
//! high end were pricey-sellers' orders. A fill at the hour's lowest price means the best
//! buy order at that moment sat at that price: an order one step better would have been first
//! in line for it ("better" volume). An order at the same price shares it with the crowd
//! ("tie" volume). At a tie you wait behind the orders already listed: whether matching is
//! first-come or pro-rata, the expected wait is (queue + your order) / tie volume, so the
//! client scales tie volume by order / (order + queue), with the queue taken from the listed
//! stock on that side of the book.
//!
//! With only the hour's low, high, VWAP and volume, the spread of fills inside an hour is an
//! assumption, chosen by the hour's width:
//! - narrow hours (hi/lo ≤ 1.6, e.g. Annul trading at exactly 2:1 and 3:1): two points —
//!   share w = (vwap - lo) / (hi - lo) at the high end, the rest at the low end;
//! - wide hours (hi/lo ≥ 3, e.g. Whetstones from 1/3 to 10 Exalted): a triangle in log price
//!   peaked at the VWAP, so the extremes are thin tails (a few careless fills), not half the
//!   volume. Below-VWAP fills count as sellers hitting bids, above-VWAP as buyers lifting asks;
//! - in between: a blend.

use super::ratio::{clean_between, gcd};
use super::{Econ, Hour, median};
use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
pub struct Level {
    /// Units of the cheap item.
    pub cheap: u64,
    /// Units of the pricey item.
    pub pricey: u64,
    /// cheap per pricey.
    pub price: f64,
    /// Divine per hour that would have reached this order as the best price.
    pub better_div_h: f64,
    /// Divine per hour traded at exactly this price (shared with the crowd).
    pub tie_div_h: f64,
    /// Hours (of the window) in which this order would have been reached at all.
    pub hours: u32,
    /// Hours in which it would have been first in line / only in the crowd's queue.
    pub better_hours: u32,
    pub tie_hours: u32,
    /// The same two counts over the last `Ladder::recent_h` clock hours (untraded hours count
    /// as not reached): a level the market has moved away from scores 0 here.
    pub recent_better_hours: u32,
    pub recent_tie_hours: u32,
    /// True if this is better than an observed crowd price (not observed itself): a clean
    /// ratio (`ratio::clean_between`) just past the crowd, or nearer the gap's middle.
    pub improved: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct Ladder {
    pub pricey: i64,
    pub cheap: i64,
    /// Current fair price (cheap per pricey): median VWAP of the last `ANCHOR_HOURS` traded
    /// hours. Bids sit below it, asks above, so every pair straddles where the market is now.
    pub anchor: f64,
    /// Median hourly VWAP over the whole window (reference for drift).
    pub anchor_window: f64,
    /// Buy-the-pricey orders, best price for you (lowest) first.
    pub bids: Vec<Level>,
    /// Sell-the-pricey orders, best price for you (highest) first.
    pub asks: Vec<Level>,
    pub window_h: u32,
    /// Length of the recent window behind `Level::recent_*_hours`.
    pub recent_h: u32,
    /// Divine listed on each side of the book (median over the window): the queue an order at
    /// the crowd's price waits behind. Bids offer the cheap item, asks offer the pricey one.
    pub bid_queue_div: f64,
    pub ask_queue_div: f64,
    /// The crowd's levels (P, ascending): an hour's low / high seen in at least a quarter of the
    /// window's hours. Rarer extremes are clipped inward to these; the backtest's scorer clips the
    /// hours it scores the same way.
    pub crowd_lows: Vec<f64>,
    pub crowd_highs: Vec<f64>,
}

/// One hour's two fill points in P orientation, with integer ratios and Divine volumes.
struct Ends {
    hour: i64,
    lo: f64,
    lo_div: f64,
    hi: f64,
    hi_div: f64,
    vwap: f64,
    div: f64,
    /// Weight of the two-point model (1) vs the triangle (0).
    lambda: f64,
}

impl Ends {
    /// Triangle CDF in log price on [ln lo, ln hi] with mode at ln vwap.
    fn cdf(&self, x: f64) -> f64 {
        let (a, c, b) = (
            self.lo.ln(),
            self.hi.ln(),
            self.vwap.ln().clamp(self.lo.ln(), self.hi.ln()),
        );
        let x = x.ln();
        if c <= a || x <= a {
            return if x >= c { 1.0 } else { 0.0 };
        }
        if x >= c {
            return 1.0;
        }
        if x <= b {
            if b <= a {
                0.0
            } else {
                (x - a).powi(2) / ((c - a) * (b - a))
            }
        } else if c <= b {
            1.0
        } else {
            1.0 - (c - x).powi(2) / ((c - a) * (c - b))
        }
    }
}

/// Two-point weight from the hour's width: 1 at hi/lo ≤ 1.6, 0 at ≥ 3, linear in log between.
fn two_point_weight(lo: f64, hi: f64) -> f64 {
    let r = (hi / lo).ln();
    let (n, w) = (1.6f64.ln(), 3.0f64.ln());
    (1.0 - (r - n) / (w - n)).clamp(0.0, 1.0)
}

/// Volume reaching one candidate price, summed over the window's hours.
#[derive(Default)]
struct Flow {
    better: f64,
    tie: f64,
    nb: u32,
    nt: u32,
    recent_nb: u32,
    recent_nt: u32,
}

impl Flow {
    fn add(&mut self, better: f64, tie: f64, recent: bool) {
        if better > 0.0 {
            self.nb += 1;
            self.recent_nb += recent as u32;
        } else if tie > 0.0 {
            self.nt += 1;
            self.recent_nt += recent as u32;
        }
        self.better += better;
        self.tie += tie;
    }
    fn per_hour(mut self, hours: f64) -> Self {
        self.better /= hours;
        self.tie /= hours;
        self
    }
    fn level(&self, r: (u64, u64), price: f64, improved: bool) -> Level {
        Level {
            cheap: r.0,
            pricey: r.1,
            price,
            better_div_h: self.better,
            tie_div_h: self.tie,
            hours: self.nb + self.nt,
            better_hours: self.nb,
            tie_hours: self.nt,
            recent_better_hours: self.recent_nb,
            recent_tie_hours: self.recent_nt,
            improved,
        }
    }
}

const MAX_LEVELS: usize = 10;
/// An observed price only counts as a crowd level if it was the hour's low/high in at least
/// this share of window hours. Rarer extremes (a Divine sold for 1 Exalted, or for 1 Annul a
/// few times a day) are clipped inward to the nearest crowd level before modelling the hour.
const MIN_LEVEL_SHARE: f64 = 0.25;
/// The anchor is the median VWAP of this many most recent traded hours. A 24h median lags
/// drifting markets: Origin Spark <> Divine anchored at ~3 while the last 3h traded at 4.18,
/// so the suggested 2.5 / 3.5 pair sat entirely below the market.
pub const ANCHOR_HOURS: usize = 3;
/// Recent window for `Level::recent_*_hours`.
pub const RECENT_H: i64 = 6;

/// Tunable ladder settings (defaults = the constants above; the backtest varies them).
#[derive(Debug, Clone, Copy)]
pub struct LadderParams {
    pub anchor_hours: usize,
    pub recent_h: i64,
    /// Backtest only: each hour's flow valued on item `a`'s side (the lower id) instead of the
    /// pricey side that orders and queue shares are sized in.
    pub a_side_flow: bool,
}

impl Default for LadderParams {
    fn default() -> Self {
        Self {
            anchor_hours: ANCHOR_HOURS,
            recent_h: RECENT_H,
            a_side_flow: false,
        }
    }
}

/// Median VWAP of the last `n` entries of a time-ordered hourly VWAP series.
fn recent_anchor(hourly_p: &[f64], n: usize) -> Option<f64> {
    median(hourly_p[hourly_p.len().saturating_sub(n.max(1))..].to_vec())
}

pub fn ladder(rows: &[Hour], a: i64, b: i64, latest: i64, window_h: i64, econ: &Econ<'_>) -> Option<Ladder> {
    ladder_with(rows, a, b, latest, window_h, econ, &LadderParams::default())
}

pub fn ladder_with(
    rows: &[Hour],
    a: i64,
    b: i64,
    latest: i64,
    window_h: i64,
    econ: &Econ<'_>,
    lp: &LadderParams,
) -> Option<Ladder> {
    let (va, vb) = (econ.value(a)?, econ.value(b)?);
    let a_pricier = va >= vb;
    let (pricey, cheap) = if a_pricier { (a, b) } else { (b, a) };
    let from = latest - window_h * super::HOUR;

    // (cheap units, pricey units) from an a:b integer ratio.
    let as_ratio = |qa: i64, qb: i64| -> Option<(u64, u64)> {
        let (qp, qc) = if a_pricier { (qa, qb) } else { (qb, qa) };
        (qp > 0 && qc > 0).then(|| {
            let g = gcd(qc as u64, qp as u64);
            (qc as u64 / g, qp as u64 / g)
        })
    };
    let price = |r: (u64, u64)| r.0 as f64 / r.1 as f64;

    // Raw hourly extremes.
    struct Raw {
        hour: i64,
        lo_r: (u64, u64),
        hi_r: (u64, u64),
        vwap: f64,
        div: f64,
    }
    // An hour's flow in Divine on the pricey side: orders, queue shares and the backtest's capture
    // are all pricey units × the pricey value. Where a market trades off the valuation, the pricey
    // side and item `a`'s (the lower id) differ (e.g. Chaos <> Blacksmith's Whetstone: 1.4 div/h on
    // the pricey side vs 4.18 on `a`'s).
    let flow_div = |h: &Hour| {
        if lp.a_side_flow || a_pricier {
            h.vol_a as f64 * va
        } else {
            h.vol_b as f64 * vb
        }
    };
    let mut raw: Vec<Raw> = Vec::new();
    for h in rows.iter().filter(|h| h.hour > from && h.traded()) {
        let (Some(r1), Some(r2), Some(v)) = (as_ratio(h.lr_a, h.lr_b), as_ratio(h.hr_a, h.hr_b), h.vwap()) else {
            continue;
        };
        let (lo_r, hi_r) = if price(r1) <= price(r2) { (r1, r2) } else { (r2, r1) };
        raw.push(Raw {
            hour: h.hour,
            lo_r,
            hi_r,
            vwap: if a_pricier { v } else { 1.0 / v },
            div: flow_div(h),
        });
    }
    let min_hours = ((window_h as f64) * MIN_LEVEL_SHARE).ceil() as usize;
    let crowd_of = |rs: Vec<(u64, u64)>| -> Vec<(u64, u64)> {
        let mut count: std::collections::HashMap<(u64, u64), usize> = std::collections::HashMap::new();
        for r in rs {
            *count.entry(r).or_default() += 1;
        }
        let mut v: Vec<(u64, u64)> = count
            .into_iter()
            .filter(|(_, n)| *n >= min_hours)
            .map(|(r, _)| r)
            .collect();
        v.sort_by(|x, y| price(*x).total_cmp(&price(*y)));
        v
    };
    let crowd_lows = crowd_of(raw.iter().map(|r| r.lo_r).collect());
    let crowd_highs = crowd_of(raw.iter().map(|r| r.hi_r).collect());

    let mut ends: Vec<Ends> = Vec::new();
    let mut hourly_p: Vec<f64> = Vec::new();
    for r in &raw {
        let vp = r.vwap;
        hourly_p.push(vp);
        // Clip rare extremes inward to the nearest crowd level (never past the VWAP).
        let lo_r = if crowd_lows.contains(&r.lo_r) {
            r.lo_r
        } else {
            crowd_lows
                .iter()
                .copied()
                .find(|c| price(*c) > price(r.lo_r) && price(*c) <= vp)
                .unwrap_or(r.lo_r)
        };
        let hi_r = if crowd_highs.contains(&r.hi_r) {
            r.hi_r
        } else {
            crowd_highs
                .iter()
                .rev()
                .copied()
                .find(|c| price(*c) < price(r.hi_r) && price(*c) >= vp)
                .unwrap_or(r.hi_r)
        };
        let (lo, hi) = (price(lo_r), price(hi_r));
        // Share of volume at the high end of P. (Single-price hours: split evenly.)
        let w = if hi > lo {
            ((vp - lo) / (hi - lo)).clamp(0.0, 1.0)
        } else {
            0.5
        };
        ends.push(Ends {
            hour: r.hour,
            lo,
            lo_div: r.div * (1.0 - w),
            hi,
            hi_div: r.div * w,
            vwap: vp,
            div: r.div,
            lambda: two_point_weight(lo, hi),
        });
    }
    if ends.is_empty() {
        return None;
    }
    // Rows are in hour order, so the tail of `hourly_p` is the most recent traded hours.
    let anchor = recent_anchor(&hourly_p, lp.anchor_hours)?;
    let anchor_window = median(hourly_p)?;
    let recent_from = latest - lp.recent_h * super::HOUR;
    // Listed stock per item, median over the window (mid of the hour's lowest and highest).
    let stock = |f: fn(&Hour) -> (i64, i64)| {
        median(
            rows.iter()
                .filter(|h| h.hour > from)
                .map(|h| {
                    let (lo, hi) = f(h);
                    (lo + hi) as f64 / 2.0
                })
                .collect(),
        )
        .unwrap_or(0.0)
    };
    let stock_a = stock(|h| (h.lo_stock_a, h.hi_stock_a)) * va;
    let stock_b = stock(|h| (h.lo_stock_b, h.hi_stock_b)) * vb;
    // Bids offer the cheap item; asks offer the pricey one.
    let (bid_queue_div, ask_queue_div) = if a_pricier {
        (stock_b, stock_a)
    } else {
        (stock_a, stock_b)
    };
    let hours = window_h as f64;
    let eps = |x: f64| x.abs() * 1e-9;

    // Bids: buying pricey at P. Reached when P > hour's low (first in line) or == (queue).
    let bid_flow = |p: f64| {
        let mut f = Flow::default();
        for e in &ends {
            let (mut b, mut t) = (0.0, 0.0);
            if p > e.lo + eps(p) {
                b += e.lambda * e.lo_div;
                // Triangle: fills below min(p, vwap) were sellers who'd have hit your bid first.
                b += (1.0 - e.lambda) * e.div * e.cdf(p.min(e.vwap));
            } else if (p - e.lo).abs() <= eps(p) {
                t += e.lambda * e.lo_div;
            }
            f.add(b, t, e.hour > recent_from);
        }
        f.per_hour(hours)
    };
    // Asks: selling pricey at Q. Reached when Q < hour's high or == (queue).
    let ask_flow = |q: f64| {
        let mut f = Flow::default();
        for e in &ends {
            let (mut b, mut t) = (0.0, 0.0);
            if q < e.hi - eps(q) {
                b += e.lambda * e.hi_div;
                // Triangle: fills above max(q, vwap) were buyers who'd have lifted your ask first.
                b += (1.0 - e.lambda) * e.div * (1.0 - e.cdf(q.max(e.vwap)));
            } else if (q - e.hi).abs() <= eps(q) {
                t += e.lambda * e.hi_div;
            }
            f.add(b, t, e.hour > recent_from);
        }
        f.per_hour(hours)
    };

    // Crowd levels below / above the anchor.
    let lows: Vec<(u64, u64)> = crowd_lows.iter().copied().filter(|r| price(*r) < anchor).collect();
    let highs: Vec<(u64, u64)> = crowd_highs
        .iter()
        .rev()
        .copied()
        .filter(|r| price(*r) > anchor)
        .collect();

    let mut bids: Vec<Level> = Vec::new();
    for (i, &r) in lows.iter().enumerate() {
        let next_up = lows.get(i + 1).map(|n| price(*n)).unwrap_or(anchor).min(anchor);
        let mut cands = vec![(r, false)];
        cands.extend(clean_between(price(r), next_up, true).into_iter().map(|s| (s, true)));
        for (rr, improved) in cands {
            let p = price(rr);
            if p >= anchor {
                continue;
            }
            bids.push(bid_flow(p).level(rr, p, improved));
        }
    }
    let mut asks: Vec<Level> = Vec::new();
    for (i, &r) in highs.iter().enumerate() {
        let next_down = highs.get(i + 1).map(|n| price(*n)).unwrap_or(anchor).max(anchor);
        let mut cands = vec![(r, false)];
        cands.extend(clean_between(next_down, price(r), false).into_iter().map(|s| (s, true)));
        for (rr, improved) in cands {
            let q = price(rr);
            if q <= anchor {
                continue;
            }
            asks.push(ask_flow(q).level(rr, q, improved));
        }
    }

    // Keep only levels not dominated for any queue share: a level is dominated if another is at
    // least as good on price and on both "better" and "better + tie" volume.
    fn prune(mut v: Vec<Level>, better_price: impl Fn(f64, f64) -> bool) -> Vec<Level> {
        let dominated = |x: &Level, y: &Level| {
            (better_price(y.price, x.price) || y.price == x.price)
                && y.better_div_h >= x.better_div_h
                && y.better_div_h + y.tie_div_h >= x.better_div_h + x.tie_div_h
                && (y.price != x.price || y.better_div_h > x.better_div_h || y.tie_div_h > x.tie_div_h)
        };
        let keep: Vec<bool> = v
            .iter()
            .map(|x| !v.iter().any(|y| !std::ptr::eq(x, y) && dominated(x, y)))
            .collect();
        let mut i = 0;
        v.retain(|_| {
            let k = keep[i];
            i += 1;
            k
        });
        v.retain(|l| l.better_div_h + l.tie_div_h > 0.0);
        v
    }
    let mut bids = prune(bids, |y, x| y < x);
    let mut asks = prune(asks, |y, x| y > x);
    bids.sort_by(|x, y| x.price.total_cmp(&y.price));
    asks.sort_by(|x, y| y.price.total_cmp(&x.price));
    bids.dedup_by(|x, y| x.price == y.price);
    asks.dedup_by(|x, y| x.price == y.price);
    // Too many levels: keep an even spread across the ladder.
    let thin = |v: Vec<Level>| -> Vec<Level> {
        if v.len() <= MAX_LEVELS {
            return v;
        }
        let step = v.len() as f64 / MAX_LEVELS as f64;
        (0..MAX_LEVELS)
            .map(|i| v[((i as f64 * step) as usize).min(v.len() - 1)].clone())
            .collect()
    };
    Some(Ladder {
        pricey,
        cheap,
        anchor,
        anchor_window,
        bids: thin(bids),
        asks: thin(asks),
        window_h: window_h as u32,
        recent_h: lp.recent_h as u32,
        bid_queue_div,
        ask_queue_div,
        crowd_lows: crowd_lows.iter().map(|c| price(*c)).collect(),
        crowd_highs: crowd_highs.iter().map(|c| price(*c)).collect(),
    })
}
