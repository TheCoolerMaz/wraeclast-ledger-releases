//! Flip finder over hourly exchange digests. Everything here is at least an hour old by
//! construction (the API never includes the current hour).
//!
//! Economics (see `Econ`): the exchange charges `GoldPurchaseFee` gold per unit received, so
//! buying item x costs `g(x) = fee(x) / value_div(x)` gold per Divine's worth. Rows carry
//! gold per Divine cycled and the Divine volume you could cycle per hour at 100% share
//! (`cycle_cap_div_h`); volume share, order size and the value of gold are applied by the
//! caller (see `AtShare`), so the UI can change them without recomputing.
//!
//! Stock semantics (assumed from the API docs): `lowest/highest_stock[x]` is how much of x
//! was listed in that market during the hour (offers to give x).

pub mod detail;
pub mod ladder;
pub mod loops;
pub mod payload;
pub mod ranges;
pub mod ratio;

use crate::valuation::Val;
use anyhow::Result;
use rusqlite::{Connection, params};
use serde::Serialize;
use std::collections::HashMap;

pub const HOUR: i64 = 3600;
pub const DAY: i64 = 86_400;

/// One stored hourly digest row for a pair (a < b).
#[derive(Debug, Clone, Copy)]
pub struct Hour {
    pub hour: i64,
    pub vol_a: i64,
    pub vol_b: i64,
    pub lo_stock_a: i64,
    pub lo_stock_b: i64,
    pub hi_stock_a: i64,
    pub hi_stock_b: i64,
    pub lr_a: i64,
    pub lr_b: i64,
    pub hr_a: i64,
    pub hr_b: i64,
}

impl Hour {
    pub fn traded(&self) -> bool {
        self.vol_a > 0 && self.vol_b > 0
    }
    /// Volume-weighted rate, b per 1 a.
    pub fn vwap(&self) -> Option<f64> {
        self.traded().then(|| self.vol_b as f64 / self.vol_a as f64)
    }
    /// The hour's fill range (lo, hi), b per 1 a. Which ratio dict is "low" varies by pair.
    pub fn range(&self) -> Option<(f64, f64)> {
        if !self.traded() || self.lr_a <= 0 || self.lr_b <= 0 || self.hr_a <= 0 || self.hr_b <= 0 {
            return None;
        }
        let (r1, r2) = (self.lr_b as f64 / self.lr_a as f64, self.hr_b as f64 / self.hr_a as f64);
        Some((r1.min(r2), r1.max(r2)))
    }
    /// Relative width of the hour's range: hi / lo - 1.
    pub fn range_frac(&self) -> Option<f64> {
        self.range().map(|(lo, hi)| hi / lo - 1.0)
    }
}

/// All rows per pair, sorted by hour.
pub type Hourly = HashMap<(i64, i64), Vec<Hour>>;

pub fn load_hourly(conn: &Connection, league: i64, from: i64, to: i64, pair: Option<(i64, i64)>) -> Result<Hourly> {
    // Two statements, not one with `?4 IS NULL OR (a = ?4 …)`: SQLite plans that one for the
    // NULL case, so a single pair would scan the league's whole window by hour (~300 ms for 336
    // rows, on every Spreads card click) instead of seeking the primary key.
    const COLS: &str = "SELECT a, b, hour, vol_a, vol_b, lo_stock_a, lo_stock_b, hi_stock_a, hi_stock_b, lr_a, lr_b, hr_a, hr_b FROM cx_hour";
    let mut out: Hourly = HashMap::new();
    let mut take = |mut rows: rusqlite::Rows<'_>| -> Result<()> {
        while let Some(r) = rows.next()? {
            let key: (i64, i64) = (r.get(0)?, r.get(1)?);
            out.entry(key).or_default().push(Hour {
                hour: r.get(2)?,
                vol_a: r.get(3)?,
                vol_b: r.get(4)?,
                lo_stock_a: r.get(5)?,
                lo_stock_b: r.get(6)?,
                hi_stock_a: r.get(7)?,
                hi_stock_b: r.get(8)?,
                lr_a: r.get(9)?,
                lr_b: r.get(10)?,
                hr_a: r.get(11)?,
                hr_b: r.get(12)?,
            });
        }
        Ok(())
    };
    if let Some((a, b)) = pair {
        let mut st = conn.prepare_cached(&format!(
            "{COLS} WHERE league = ?1 AND a = ?4 AND b = ?5 AND hour > ?2 AND hour <= ?3 ORDER BY hour"
        ))?;
        take(st.query(params![league, from, to, a, b])?)?;
    } else {
        // `+hour`: read the league's primary-key range in key order (~65 ms for 14 of 30 days)
        // rather than the hour index, which costs a key lookup per row in a WITHOUT ROWID table
        // plus a sort (~500 ms; SQLite picks it without statistics).
        let mut st = conn.prepare_cached(&format!(
            "{COLS} WHERE league = ?1 AND +hour > ?2 AND +hour <= ?3 ORDER BY a, b, hour"
        ))?;
        take(st.query(params![league, from, to])?)?;
    }
    Ok(out)
}

/// VWAP (b per a) over rows with hour in (from, to].
pub fn window_vwap(rows: &[Hour], from: i64, to: i64) -> Option<f64> {
    let (mut va, mut vb) = (0i64, 0i64);
    for h in rows.iter().filter(|h| h.hour > from && h.hour <= to && h.traded()) {
        va += h.vol_a;
        vb += h.vol_b;
    }
    (va > 0).then(|| vb as f64 / va as f64)
}

pub fn quantile(sorted: &[f64], p: f64) -> Option<f64> {
    if sorted.is_empty() {
        return None;
    }
    Some(sorted[((sorted.len() - 1) as f64 * p).round() as usize])
}

pub fn median(mut v: Vec<f64>) -> Option<f64> {
    v.sort_by(f64::total_cmp);
    quantile(&v, 0.5)
}

/// Gold and value context shared by all flip computations.
pub struct Econ<'a> {
    pub fees: &'a HashMap<i64, i64>,
    pub vals: &'a HashMap<i64, Val>,
    pub categories: &'a HashMap<i64, String>,
    /// Item ids of Divine/Exalted/Chaos: a flip's category is that of its other item.
    pub core: &'a [i64],
}

impl Econ<'_> {
    pub fn value(&self, x: i64) -> Option<f64> {
        self.vals.get(&x).map(|v| v.value).filter(|v| *v > 0.0)
    }
    /// Gold spent per Divine's worth of `x` received.
    pub fn gold_per_div(&self, x: i64) -> Option<f64> {
        Some(*self.fees.get(&x)? as f64 / self.value(x)?)
    }
    pub fn category_of(&self, items: &[i64]) -> Vec<String> {
        let mut out: Vec<String> = items
            .iter()
            .filter(|x| !self.core.contains(x))
            .filter_map(|x| self.categories.get(x).cloned())
            .collect();
        if out.is_empty() {
            out.push("Currency".into());
        }
        out.sort();
        out.dedup();
        out
    }
}

/// User assumptions applied on top of a row (the GUI does the same maths client-side).
#[derive(Debug, Clone, Copy)]
pub struct Assumptions {
    /// Share of the market's traded volume you take part in (0..1).
    pub share: f64,
    /// Size of one order, in Divine.
    pub order_div: f64,
    /// What 1M gold is worth to you, in Divine.
    pub gold_value_div_per_m: f64,
}

#[derive(Debug, Clone, Copy, Serialize)]
pub struct AtShare {
    pub cycled_div_h: f64,
    pub profit_div_h: f64,
    pub gold_h: f64,
    pub net_div_h: f64,
    /// Hours for one order of `order_div` to fill.
    pub fill_h: f64,
    /// Orders you'd have to re-post per hour to keep cycling at this rate.
    pub reposts_h: f64,
    /// Divine tied up in open orders.
    pub capital_div: f64,
    /// Net profit per hour as a share of capital.
    pub roc_pct_h: f64,
}

/// `legs` = sequential orders per cycle (range flip: buy + sell both open = 2 orders of
/// capital; loop: 3 legs filled one after another = 1 order of capital, 3 fills).
pub fn at_share(
    cap_div_h: f64,
    margin: f64,
    gold_per_div: f64,
    capital_orders: f64,
    fills_per_cycle: f64,
    a: Assumptions,
) -> AtShare {
    let cycled = a.share * cap_div_h;
    let profit = cycled * margin;
    let gold = cycled * gold_per_div;
    let net = profit - gold / 1e6 * a.gold_value_div_per_m;
    let fill_h = if cycled > 0.0 {
        a.order_div / cycled * fills_per_cycle
    } else {
        f64::INFINITY
    };
    let capital = a.order_div * capital_orders;
    AtShare {
        cycled_div_h: cycled,
        profit_div_h: profit,
        gold_h: gold,
        net_div_h: net,
        fill_h,
        reposts_h: if a.order_div > 0.0 {
            cycled / a.order_div * fills_per_cycle
        } else {
            0.0
        },
        capital_div: capital,
        roc_pct_h: if capital > 0.0 { net / capital * 100.0 } else { 0.0 },
    }
}
