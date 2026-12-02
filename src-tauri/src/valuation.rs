//! Values every exchange item in one base unit (normally Divine Orb).
//!
//! Each pair (X, Y) with traded volume gives a candidate value for X if Y is already
//! valued: `value(X) = vwap(X in Y) * value(Y)`, weighted by the pair's volume expressed
//! in the base unit. Candidates are combined as a weighted geometric mean and the process
//! is repeated until it settles, so items that only trade against Exalted/Chaos get valued
//! through them, and directly-quoted items are refined by every market they trade in.

use anyhow::Result;
use rusqlite::{Connection, params};
use std::collections::HashMap;

#[derive(Debug, Clone)]
pub struct PairAgg {
    pub a: i64,
    pub b: i64,
    pub vol_a: i64,
    pub vol_b: i64,
    pub hours: u32,
}

/// Sums volumes per pair over hours in (from, to].
pub fn aggregate(conn: &Connection, league: i64, from: i64, to: i64) -> Result<Vec<PairAgg>> {
    let mut st = conn.prepare_cached(
        "SELECT a, b, sum(vol_a), sum(vol_b), count(*) FROM cx_hour
         WHERE league = ?1 AND hour > ?2 AND hour <= ?3 AND vol_a > 0 AND vol_b > 0
         GROUP BY a, b",
    )?;
    let rows = st.query_map(params![league, from, to], |r| {
        Ok(PairAgg {
            a: r.get(0)?,
            b: r.get(1)?,
            vol_a: r.get(2)?,
            vol_b: r.get(3)?,
            hours: r.get(4)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

#[derive(Debug, Clone, Copy)]
pub struct Val {
    /// Value of one unit, in the base item.
    pub value: f64,
    /// Volume of this item traded across all its pairs, in base units.
    pub vol_base: f64,
    pub pairs: u32,
}

pub fn values(pairs: &[PairAgg], base: i64) -> HashMap<i64, Val> {
    let pairs: Vec<&PairAgg> = pairs.iter().filter(|p| p.vol_a > 0 && p.vol_b > 0).collect();
    let rate = |p: &PairAgg| p.vol_b as f64 / p.vol_a as f64; // b per 1 a

    // Pass 1: bootstrap outward from the base, one ring at a time. Values are frozen once
    // set, so a mispriced thin market can't feed back into its own weight.
    let mut val: HashMap<i64, f64> = HashMap::from([(base, 1.0)]);
    loop {
        let mut acc: HashMap<i64, (f64, f64)> = HashMap::new();
        for p in &pairs {
            match (val.get(&p.a), val.get(&p.b)) {
                (None, Some(&vb)) => {
                    let w = p.vol_b as f64 * vb;
                    let e = acc.entry(p.a).or_default();
                    e.0 += w * (rate(p) * vb).ln();
                    e.1 += w;
                }
                (Some(&va), None) => {
                    let w = p.vol_a as f64 * va;
                    let e = acc.entry(p.b).or_default();
                    e.0 += w * (va / rate(p)).ln();
                    e.1 += w;
                }
                _ => {}
            }
        }
        if acc.is_empty() {
            break;
        }
        for (k, (s, w)) in acc {
            val.insert(k, (s / w).exp());
        }
    }

    // Pass 2: consensus across every market, with weights fixed from pass 1. Weight is the
    // smaller side's base-unit volume, so pairs whose two sides disagree count for little.
    // Fixed weights + an anchored base make this a plain averaging iteration (converges).
    let edges: Vec<(i64, i64, f64, f64)> = pairs
        .iter()
        .filter_map(|p| {
            let (va, vb) = (val.get(&p.a)?, val.get(&p.b)?);
            let w = (p.vol_a as f64 * va).min(p.vol_b as f64 * vb).powi(2);
            (w > 0.0).then(|| (p.a, p.b, rate(p).ln(), w))
        })
        .collect();
    let mut lv: HashMap<i64, f64> = val.iter().map(|(k, v)| (*k, v.ln())).collect();
    for _ in 0..500 {
        let mut acc: HashMap<i64, (f64, f64)> = HashMap::new();
        for &(a, b, lr, w) in &edges {
            // ln v(a) = ln rate + ln v(b);  ln v(b) = ln v(a) - ln rate
            let ea = acc.entry(a).or_default();
            ea.0 += w * (lr + lv[&b]);
            ea.1 += w;
            let eb = acc.entry(b).or_default();
            eb.0 += w * (lv[&a] - lr);
            eb.1 += w;
        }
        let mut delta: f64 = 0.0;
        for (k, (s, w)) in acc {
            if k == base {
                continue;
            }
            let nv = s / w;
            delta = delta.max((nv - lv[&k]).abs());
            lv.insert(k, nv);
        }
        if delta < 1e-9 {
            break;
        }
    }

    let mut out: HashMap<i64, Val> = HashMap::new();
    for p in &pairs {
        let (Some(&la), Some(&lb)) = (lv.get(&p.a), lv.get(&p.b)) else {
            continue;
        };
        for (x, vx, l) in [(p.a, p.vol_a, la), (p.b, p.vol_b, lb)] {
            let v = l.exp();
            let e = out.entry(x).or_insert(Val {
                value: v,
                vol_base: 0.0,
                pairs: 0,
            });
            e.vol_base += vx as f64 * v;
            e.pairs += 1;
        }
    }
    out
}
