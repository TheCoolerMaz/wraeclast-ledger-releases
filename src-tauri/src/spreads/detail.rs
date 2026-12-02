//! Drill-down for one range-flip market: time-of-day profile, daily history, and the exact
//! ratios the market trades at with suggested in-between ratios.
//!
//! Prices here are in "cheap per 1 pricey" (e.g. Annul per Divine), whichever item is worth
//! more, because that is how people quote them.

use super::ranges::tod_profile;
use super::ratio::{InsideRatios, inside_ratios};
use super::{DAY, Econ, HOUR, Hour, median, window_vwap};
use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
pub struct TodSlot {
    pub hour_utc: u32,
    pub samples: u32,
    /// Average price at this hour vs that day's VWAP, in percent.
    pub dev_pct: Option<f64>,
    pub median_range_pct: Option<f64>,
    pub avg_vol_div: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct DayPoint {
    /// End of the 24h window.
    pub end: i64,
    pub vwap: Option<f64>,
    pub median_range_pct: Option<f64>,
    pub vol_div: f64,
    pub hours_traded: u32,
}

#[derive(Debug, Clone, Serialize)]
pub struct Detail {
    pub pricey: i64,
    pub cheap: i64,
    pub tod: Vec<TodSlot>,
    pub daily: Vec<DayPoint>,
    pub ratios: InsideRatios,
}

pub fn detail(rows: &[Hour], a: i64, b: i64, latest: i64, history_days: i64, econ: &Econ<'_>) -> Option<Detail> {
    let (va, vb) = (econ.value(a)?, econ.value(b)?);
    let a_pricier = va >= vb;
    let (pricey, cheap) = if a_pricier { (a, b) } else { (b, a) };
    // Price as cheap per pricey.
    let conv = |v: f64| if a_pricier { v } else { 1.0 / v };
    let price = |h: &Hour| h.vwap().map(conv);
    let vwap_of = |rs: &[Hour], f: i64, t: i64| window_vwap(rs, f, t).map(conv);

    // Time of day.
    let prof = tod_profile(rows, latest, history_days, price, vwap_of);
    let mut tod = Vec::with_capacity(24);
    for (i, &(dev, n)) in prof.iter().enumerate() {
        let in_slot: Vec<&Hour> = rows
            .iter()
            .filter(|h| h.hour > latest - history_days * DAY && (h.hour.rem_euclid(DAY) / HOUR) as usize == i)
            .collect();
        let vol: f64 = in_slot.iter().map(|h| h.vol_a as f64 * va).sum();
        let days = in_slot.len().max(1) as f64;
        tod.push(TodSlot {
            hour_utc: i as u32,
            samples: n,
            dev_pct: (n > 0).then(|| (dev.exp() - 1.0) * 100.0),
            median_range_pct: median(in_slot.iter().filter_map(|h| h.range_frac()).collect()).map(|m| m * 100.0),
            avg_vol_div: vol / days,
        });
    }

    // Daily windows, oldest first.
    let mut daily = Vec::new();
    for k in (0..history_days).rev() {
        let (from, to) = (latest - (k + 1) * DAY, latest - k * DAY);
        let day: Vec<&Hour> = rows.iter().filter(|h| h.hour > from && h.hour <= to).collect();
        daily.push(DayPoint {
            end: to,
            vwap: vwap_of(rows, from, to),
            median_range_pct: median(day.iter().filter_map(|h| h.range_frac()).collect()).map(|m| m * 100.0),
            vol_div: day.iter().filter(|h| h.traded()).map(|h| h.vol_a as f64 * va).sum(),
            hours_traded: day.iter().filter(|h| h.traded()).count() as u32,
        });
    }

    let ratios = inside_ratios(rows, latest, a_pricier);

    Some(Detail {
        pricey,
        cheap,
        tod,
        daily,
        ratios,
    })
}
