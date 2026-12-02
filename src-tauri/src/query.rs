//! Read-side queries: market board (all items valued in one unit) and hourly series.
//!
//! Price semantics (verified against poe.ninja): for an hour, the
//! volume-weighted rate of X in Q is `vol_Q / vol_X`. The two ratio dictionaries give
//! the range: each is an X:Q ratio, but which one is the lower price is not consistent
//! across pairs, so lo/hi are taken as min/max of the two.

use crate::items::fallback_name;
use crate::valuation::{self, Val};
use anyhow::{Context, Result, bail};
use rusqlite::{Connection, params};
use serde::Serialize;
use std::collections::HashMap;

pub const DIVINE: &str = "Metadata/Items/Currency/CurrencyModValues";
pub const EXALTED: &str = "Metadata/Items/Currency/CurrencyAddModToRare";
pub const CHAOS: &str = "Metadata/Items/Currency/CurrencyRerollRare";
const DAY: i64 = 86_400;
const HOUR: i64 = 3_600;
/// A book's listed stock is its newest row within this many hours: the exchange writes no row for a
/// book that didn't change in an hour.
pub const STOCK_CARRY_H: i64 = 6;

#[derive(Debug, Clone, Serialize)]
pub struct Point {
    pub hour: i64,
    /// Volume-weighted rate: Q per 1 X.
    pub vwap: f64,
    pub lo: f64,
    pub hi: f64,
    pub vol_x: i64,
    pub vol_q: i64,
}

fn point(q: i64, r: &rusqlite::Row<'_>) -> rusqlite::Result<Option<Point>> {
    let b: i64 = r.get("b")?;
    let hour: i64 = r.get("hour")?;
    let g = |k: &str| r.get::<_, i64>(k);
    // x_* belongs to X, q_* to Q.
    let (vx, vq, lrx, lrq, hrx, hrq) = if b == q {
        (g("vol_a")?, g("vol_b")?, g("lr_a")?, g("lr_b")?, g("hr_a")?, g("hr_b")?)
    } else {
        (g("vol_b")?, g("vol_a")?, g("lr_b")?, g("lr_a")?, g("hr_b")?, g("hr_a")?)
    };
    Ok((vx > 0 && vq > 0 && lrx > 0 && hrx > 0).then(|| {
        let (r1, r2) = (lrq as f64 / lrx as f64, hrq as f64 / hrx as f64);
        Point {
            hour,
            vwap: vq as f64 / vx as f64,
            lo: r1.min(r2),
            hi: r1.max(r2),
            vol_x: vx,
            vol_q: vq,
        }
    }))
}

/// Direct-pair hourly series of X priced in Q.
pub fn series(conn: &Connection, league: i64, x: i64, q: i64, from: i64, to: i64) -> Result<Vec<Point>> {
    let (a, b) = if x < q { (x, q) } else { (q, x) };
    let mut st = conn.prepare_cached(
        "SELECT * FROM cx_hour WHERE league = ?1 AND a = ?2 AND b = ?3 AND hour BETWEEN ?4 AND ?5 ORDER BY hour",
    )?;
    let rows = st.query_map(params![league, a, b, from, to], |r| point(q, r))?;
    let mut out = Vec::new();
    for p in rows {
        out.extend(p?);
    }
    Ok(out)
}

#[derive(Debug, Clone, Serialize)]
pub struct Series {
    pub points: Vec<Point>,
    /// Bridge currency name when X has no direct market against Q.
    pub via: Option<String>,
}

/// Series of X in Q: the direct pair, unless it has under half the hours the best bridge has (then, or
/// with no direct pair, X->B->Q through the bridge B that traded in the most hours alongside both;
/// the band then reflects the X/B leg only). This keeps a sparse direct pair from hiding a busy bridge
/// (Omen of the Liege: 16 Divine hours in 30 days, the newest 95 h old, while it traded 13 of the last 24).
pub fn series_implied(conn: &Connection, league: i64, x: i64, q: i64, from: i64, to: i64) -> Result<Series> {
    if x == q {
        return Ok(Series {
            points: vec![],
            via: None,
        });
    }
    let direct = series(conn, league, x, q, from, to)?;
    // A bridge wins only with more than twice the direct pair's hours, and has at most the window's:
    // a direct pair with half the window or more needs no search (Chaos→Divine would search 654
    // partners, ~70 ms).
    if (direct.len() as i64) * 2 > (to - from) / HOUR {
        return Ok(Series {
            points: direct,
            via: None,
        });
    }
    // X's partners and the hours each traded: its `a` side by the primary key, its `b` side by
    // cx_hour_by_b (`a = ?2 OR b = ?2` scans the window by hour: ~1 s per call on 30 days).
    let mut st = conn.prepare_cached(
        "SELECT p, count(*) FROM (
             SELECT b AS p FROM cx_hour WHERE league = ?1 AND a = ?2 AND +hour BETWEEN ?3 AND ?4 AND vol_a > 0 AND vol_b > 0
             UNION ALL
             SELECT a AS p FROM cx_hour WHERE league = ?1 AND b = ?2 AND hour BETWEEN ?3 AND ?4 AND vol_a > 0 AND vol_b > 0
         ) GROUP BY 1",
    )?;
    let px: Vec<(i64, i64)> = st
        .query_map(params![league, x, from, to], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    // Each partner's hours against Q: one primary-key seek per partner (not all of Q's markets).
    let mut pair_hours = conn.prepare_cached(
        "SELECT count(*) FROM cx_hour WHERE league = ?1 AND a = ?2 AND b = ?3 AND hour BETWEEN ?4 AND ?5 AND vol_a > 0 AND vol_b > 0",
    )?;
    let mut best: Option<(i64, i64)> = None;
    for (b, hx) in px {
        if b == q {
            continue;
        }
        let hq: i64 = pair_hours.query_row(params![league, b.min(q), b.max(q), from, to], |r| r.get(0))?;
        let h = hx.min(hq);
        // The most hours alongside both; a tie goes to the higher id (deterministic).
        if hq > 0 && best.is_none_or(|(bb, bh)| h > bh || (h == bh && b > bb)) {
            best = Some((b, h));
        }
    }
    let bridge = match best {
        Some((b, h)) if direct.is_empty() || (direct.len() as i64) * 2 < h => b,
        _ => {
            return Ok(Series {
                points: direct,
                via: None,
            });
        }
    };
    let xb = series(conn, league, x, bridge, from, to)?;
    let bq: HashMap<i64, f64> = series(conn, league, bridge, q, from, to)?
        .into_iter()
        .map(|p| (p.hour, p.vwap))
        .collect();
    let points = xb
        .into_iter()
        .filter_map(|p| {
            let r = *bq.get(&p.hour)?;
            Some(Point {
                hour: p.hour,
                vwap: p.vwap * r,
                lo: p.lo * r,
                hi: p.hi * r,
                vol_x: p.vol_x,
                vol_q: (p.vol_q as f64 * r).round() as i64,
            })
        })
        .collect();
    Ok(Series {
        points,
        via: Some(display_name(conn, bridge)?),
    })
}

pub fn display_name(conn: &Connection, id: i64) -> Result<String> {
    let (meta, name): (String, Option<String>) =
        conn.query_row("SELECT meta, name FROM item WHERE id = ?1", [id], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })?;
    Ok(name.unwrap_or_else(|| fallback_name(&meta)))
}

pub fn names(conn: &Connection) -> Result<HashMap<i64, String>> {
    let mut st = conn.prepare_cached("SELECT id, meta, name FROM item")?;
    let rows = st.query_map([], |r| {
        let (id, meta, name): (i64, String, Option<String>) = (r.get(0)?, r.get(1)?, r.get(2)?);
        Ok((id, name.unwrap_or_else(|| fallback_name(&meta))))
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

/// item id -> exchange gold fee per unit received.
pub fn gold_fees(conn: &Connection) -> Result<HashMap<i64, i64>> {
    let mut st = conn.prepare_cached("SELECT id, gold_fee FROM item WHERE gold_fee IS NOT NULL")?;
    let rows = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

/// item id -> exchange category name.
pub fn categories(conn: &Connection) -> Result<HashMap<i64, String>> {
    let mut st = conn.prepare_cached("SELECT id, category FROM item WHERE category IS NOT NULL")?;
    let rows = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

pub fn latest_hour(conn: &Connection, league: i64) -> Result<Option<i64>> {
    Ok(
        conn.query_row("SELECT max(hour) FROM cx_hour WHERE league = ?1", [league], |r| {
            r.get(0)
        })?,
    )
}

/// Hours from the league's first stored hour to `latest` (inclusive), if the league began after
/// the stored history did (its first hour is at least 6h after the oldest ingested hour); None
/// when it is as old as the history, i.e. its real age is unknown and at least the history's.
pub fn league_age_h(conn: &Connection, league: i64, latest: i64) -> Result<Option<i64>> {
    let first: Option<i64> = conn.query_row("SELECT min(hour) FROM cx_hour WHERE league = ?1", [league], |r| {
        r.get(0)
    })?;
    let oldest: Option<i64> = conn.query_row("SELECT min(hour) FROM ingest_hour", [], |r| r.get(0))?;
    let (Some(f), Some(o)) = (first, oldest) else {
        return Ok(None);
    };
    if f - o < 6 * 3600 || latest < f {
        return Ok(None);
    }
    let age = (latest - f) / 3600 + 1;
    // A new league trades every hour from its first; an old thin one (Hardcore: 98 hours with a trade
    // in 30 days, the first 10 h into the window) only now and then. Under half its hours traded
    // means it's as old as the history (else Hardcore would read 710 h old, and a long quiet spell
    // could put it under the launch calibration's 240 h).
    let traded: i64 = conn.query_row(
        "SELECT count(DISTINCT hour) FROM cx_hour WHERE league = ?1 AND hour >= ?2 AND hour <= ?3",
        params![league, f, latest],
        |r| r.get(0),
    )?;
    Ok((traded * 2 >= age).then_some(age))
}

/// Newest stored hour <= `as_of` (any hour if None).
pub fn latest_hour_at(conn: &Connection, league: i64, as_of: Option<i64>) -> Result<Option<i64>> {
    Ok(conn.query_row(
        "SELECT max(hour) FROM cx_hour WHERE league = ?1 AND (?2 IS NULL OR hour <= ?2)",
        params![league, as_of],
        |r| r.get(0),
    )?)
}

/// Divine-based valuation over the 24h ending at `latest`. Kept (`VALS_24H`) while the database
/// is unchanged: Market, Gold, EVs, Spreads, every Spreads card and trade fetch need it, ~25 ms
/// each and up to 2× per command.
pub fn values_24h(conn: &Connection, league: i64, latest: i64) -> Result<HashMap<i64, Val>> {
    let key = vals_key(conn, league, latest);
    if let Some(k) = &key
        && let Some((_, v)) = VALS_24H
            .lock()
            .ok()
            .and_then(|m| m.iter().find(|(c, _)| c == k).cloned())
    {
        return Ok(v.as_ref().clone());
    }
    let base = crate::db::item_id(conn, DIVINE)?.context("Divine Orb not in database yet")?;
    let v = valuation::values(&valuation::aggregate(conn, league, latest - DAY, latest)?, base);
    if let Some(k) = key
        && let Ok(mut m) = VALS_24H.lock()
    {
        m.retain(|(c, _)| c.0 == k.0 && c.3 == k.3 && c.4 == k.4);
        m.push((k, std::sync::Arc::new(v.clone())));
        if m.len() > 8 {
            m.remove(0);
        }
    }
    Ok(v)
}

/// (DB file, league, latest, this connection's writes, other connections' commits): any write to
/// the file changes the last two, so a kept valuation is never stale. None (not kept) for an
/// in-memory database, which has no file to tell connections apart.
type ValsKey = (String, i64, i64, u64, i64);

static VALS_24H: std::sync::LazyLock<std::sync::Mutex<Vec<(ValsKey, std::sync::Arc<HashMap<i64, Val>>)>>> =
    std::sync::LazyLock::new(Default::default);

fn vals_key(conn: &Connection, league: i64, latest: i64) -> Option<ValsKey> {
    let path = conn.path().filter(|p| !p.is_empty())?.to_string();
    let version: i64 = conn.query_row("PRAGMA data_version", [], |r| r.get(0)).ok()?;
    Some((path, league, latest, conn.total_changes(), version))
}

#[derive(Debug, Clone, Serialize)]
pub struct MarketRow {
    pub item: i64,
    pub meta: String,
    pub name: String,
    pub item_class: Option<String>,
    pub category: Option<String>,
    /// Value in the display unit (24h, all markets combined).
    pub value: f64,
    pub value_div: f64,
    pub change_pct: Option<f64>,
    /// Volume across all markets over 24h, in the display unit.
    pub vol_24h: f64,
    pub pairs: u32,
    pub hours_traded_24h: u32,
    /// Total stock of this item across all its books in the latest hour.
    pub stock: i64,
}

/// Every exchange item valued in `unit` (an item id), with 24h change.
pub fn market(conn: &Connection, league: i64, unit: i64, latest: i64) -> Result<Vec<MarketRow>> {
    let now = values_24h(conn, league, latest)?;
    let prev = values_24h(conn, league, latest - DAY)?;
    // Values are anchored on Divine: a league where Divine didn't trade in 24 h has none (e.g.
    // Hardcore), which is "nothing to show", not an error.
    if now.is_empty() {
        return Ok(Vec::new());
    }
    let Some(unit_div) = now.get(&unit).map(|v| v.value) else {
        let name: Option<String> = conn
            .query_row("SELECT name FROM item WHERE id = ?1", [unit], |r| r.get(0))
            .ok();
        bail!(
            "No {} trades in this league's last 24 hours to price in it",
            name.as_deref().unwrap_or("such")
        );
    };
    // The 24h change in the display unit, not in Divine (in Exalted, Divine would read 0% while it
    // rose 4% against Exalted).
    let unit_prev = prev.get(&unit).map(|v| v.value);

    // Hours each item traded in: one pass over the 24h in hour order, counting an item once per hour
    // (its last hour counted, kept alongside).
    let mut hours: HashMap<i64, (i64, u32)> = HashMap::new();
    let mut st = conn.prepare_cached(
        "SELECT a, b, hour, vol_a, vol_b FROM cx_hour WHERE league = ?1 AND hour > ?2 AND hour <= ?3 ORDER BY hour",
    )?;
    for r in st.query_map(params![league, latest - DAY, latest], |r| {
        Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
    })? {
        let (a, b, hour, va, vb): (i64, i64, i64, i64, i64) = r?;
        for (x, v) in [(a, va), (b, vb)] {
            let e = hours.entry(x).or_insert((i64::MIN, 0));
            if v > 0 && e.0 != hour {
                *e = (hour, e.1 + 1);
            }
        }
    }
    let mut stock: HashMap<i64, i64> = HashMap::new();
    // Each book's newest row within `STOCK_CARRY_H` (no row is written for a book that didn't change).
    // INDEXED BY: without statistics SQLite reads the league's whole primary-key range for a few hours
    // (~22 ms vs ~1 ms for one hour).
    let mut st = conn.prepare_cached(
        "SELECT a, b, hi_stock_a, hi_stock_b FROM cx_hour INDEXED BY cx_hour_by_hour WHERE league = ?1 AND hour > ?2 AND hour <= ?3 ORDER BY hour",
    )?;
    let mut books: HashMap<(i64, i64), (i64, i64)> = HashMap::new();
    for r in st.query_map(params![league, latest - STOCK_CARRY_H * HOUR, latest], |r| {
        Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
    })? {
        let (a, b, sa, sb): (i64, i64, i64, i64) = r?;
        books.insert((a, b), (sa, sb));
    }
    for ((a, b), (sa, sb)) in books {
        *stock.entry(a).or_default() += sa;
        *stock.entry(b).or_default() += sb;
    }

    let mut meta_st = conn.prepare_cached("SELECT meta, name, item_class, category FROM item WHERE id = ?1")?;
    let mut out = Vec::with_capacity(now.len());
    for (&x, v) in &now {
        let (meta, name, item_class, category): (String, Option<String>, Option<String>, Option<String>) =
            meta_st.query_row([x], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?;
        out.push(MarketRow {
            item: x,
            name: name.unwrap_or_else(|| fallback_name(&meta)),
            meta,
            item_class,
            category,
            value: v.value / unit_div,
            value_div: v.value,
            change_pct: prev
                .get(&x)
                .zip(unit_prev)
                .map(|(p, up)| ((v.value / unit_div) / (p.value / up) - 1.0) * 100.0),
            vol_24h: v.vol_base / unit_div,
            pairs: v.pairs,
            hours_traded_24h: hours.get(&x).map_or(0, |h| h.1),
            stock: stock.get(&x).copied().unwrap_or(0),
        });
    }
    out.sort_by(|l, r| r.vol_24h.total_cmp(&l.vol_24h));
    Ok(out)
}

/// Days of history `liquidity` reads: a thin market's one day says little about how fast it sells.
pub const LIQUIDITY_DAYS: i64 = 7;

/// How an item has sold over the last `LIQUIDITY_DAYS`: the hours with a sale, the units sold, and
/// the spread of its hourly prices in Divine (each hour's units across its pairs, the other side
/// valued at today's 24h valuation, so a partner's drift over the week is ignored).
#[derive(Debug, Clone, Serialize)]
pub struct Liquidity {
    pub item: i64,
    pub name: String,
    /// The span the sales are counted over, in days: `days`, or the league's age when it is younger
    /// (a day-2 league's sales over 7 days read 3.5× too slow).
    pub days: f64,
    /// Hours (of days × 24) in which at least one unit changed hands.
    pub hours: u32,
    pub units: i64,
    /// Divine paid for those units (the other side at today's 24h valuation).
    pub div: f64,
    /// Quartiles and median of those hours' prices (Divine per unit), one value per hour.
    pub p25: f64,
    pub median: f64,
    pub p75: f64,
}

/// One item's market against a currency (Divine, Exalted or Chaos) over the last 24 hours, priced in
/// that currency per item. A cheap item's ratios are coarse in a dear currency (a 0.4 div catalyst
/// fills at 3:1 and 2:1 Divine, and inverted orders like 1:4 land in the same book), so the
/// cross-market valuation can sit far from what it costs in the market you buy it in; each
/// market's own instant prices say what crossing costs there.
#[derive(Debug, Clone, Serialize)]
pub struct CurrencyMarket {
    pub currency: String,
    /// The currency's 24h valuation in Divine.
    pub currency_div: f64,
    /// Exchange gold fee per unit of the currency received (selling the item for it).
    pub currency_fee: Option<i64>,
    /// Hours (of 24) with a fill.
    pub hours: u32,
    /// Item units and currency units that changed hands.
    pub units: i64,
    pub currency_units: i64,
    /// Unit-weighted median of the hours' VWAPs (currency per item).
    pub median: f64,
    /// Instant buy: unit-weighted median of the hours' high ends (currency per item) where takers paid it (two-sided
    /// hours with at least `MIN_END_SHARE` of the volume there, as the loops' legs).
    pub buy: Option<f64>,
    pub buy_hours: u32,
    /// Instant sell: the same for the low ends.
    pub sell: Option<f64>,
    pub sell_hours: u32,
    /// Listed in the latest hour's book: item units and currency units.
    pub stock: i64,
    pub currency_stock: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ItemMarkets {
    pub item: i64,
    pub name: String,
    pub markets: Vec<CurrencyMarket>,
}

/// Median of (price, units) pairs weighted by units: the price half the units traded at or under.
fn unit_median(mut v: Vec<(f64, i64)>) -> Option<f64> {
    let total: i64 = v.iter().map(|x| x.1).sum();
    if total <= 0 {
        return None;
    }
    v.sort_by(|x, y| x.0.total_cmp(&y.0));
    let mut acc = 0i64;
    v.iter()
        .find(|(_, u)| {
            acc += u;
            2 * acc >= total
        })
        .map(|x| x.0)
}

/// Every item's markets against Divine, Exalted and Chaos over the 24 hours to `latest`.
pub fn currency_markets(conn: &Connection, league: i64, latest: i64) -> Result<Vec<ItemMarkets>> {
    let now = values_24h(conn, league, latest)?;
    let fees = gold_fees(conn)?;
    let mut cur: Vec<(i64, &str)> = Vec::new();
    for (meta, name) in [(DIVINE, "Divine Orb"), (EXALTED, "Exalted Orb"), (CHAOS, "Chaos Orb")] {
        if let Some(id) = crate::db::item_id(conn, meta)? {
            cur.push((id, name));
        }
    }
    let hourly = crate::spreads::load_hourly(conn, league, latest - DAY, latest, None)?;
    let mut by: HashMap<i64, Vec<CurrencyMarket>> = HashMap::new();
    for (&(a, b), hours) in &hourly {
        for &(c, cname) in &cur {
            let item = if b == c {
                a
            } else if a == c {
                b
            } else {
                continue;
            };
            if item == c {
                continue;
            }
            // Ratios are b per a; the item's price in the currency is b per a when the item is a.
            let item_is_a = item == a;
            let to_price = |r: f64| if item_is_a { r } else { 1.0 / r };
            let (mut vw, mut lows, mut highs) = (Vec::new(), Vec::new(), Vec::new());
            let (mut n, mut units, mut cunits) = (0u32, 0i64, 0i64);
            for h in hours {
                let Some(v) = h.vwap() else { continue };
                let (iu, cu) = if item_is_a {
                    (h.vol_a, h.vol_b)
                } else {
                    (h.vol_b, h.vol_a)
                };
                n += 1;
                units += iu;
                cunits += cu;
                vw.push((to_price(v), iu));
                if let Some((lo, hi, lo_ok, hi_ok)) = crate::spreads::loops::taker_ends(h) {
                    // The item's low price is the low b per a when it is a, else 1 / the high.
                    let (plo, phi, plo_ok, phi_ok) = if item_is_a {
                        (lo, hi, lo_ok, hi_ok)
                    } else {
                        (1.0 / hi, 1.0 / lo, hi_ok, lo_ok)
                    };
                    if plo_ok {
                        lows.push((plo, iu));
                    }
                    if phi_ok {
                        highs.push((phi, iu));
                    }
                }
            }
            if n == 0 || units == 0 {
                continue;
            }
            // The book's newest row within `STOCK_CARRY_H`: the exchange writes no row for a book that
            // didn't change, so "latest hour only" would read 255 of 978 listed books as empty.
            let last = hours.last().filter(|h| h.hour > latest - STOCK_CARRY_H * HOUR);
            let (stock, currency_stock) = last.map_or((0, 0), |h| {
                if item_is_a {
                    (h.hi_stock_a, h.hi_stock_b)
                } else {
                    (h.hi_stock_b, h.hi_stock_a)
                }
            });
            let (buy_hours, sell_hours) = (highs.len() as u32, lows.len() as u32);
            // The ends are medians over different hours, so one can land on the wrong side of the
            // median (Uncut Support Gem (Level 2) in Exalted: buy 10, sell 35, median 5.9): crossing the
            // book never pays under the median to buy or over it to sell.
            let median = unit_median(vw).unwrap_or(0.0);
            let buy = unit_median(highs).map(|b| if median > 0.0 { b.max(median) } else { b });
            let sell = unit_median(lows).map(|x| if median > 0.0 { x.min(median) } else { x });
            by.entry(item).or_default().push(CurrencyMarket {
                currency: cname.to_string(),
                currency_div: now.get(&c).map_or(0.0, |v| v.value),
                currency_fee: fees.get(&c).copied(),
                hours: n,
                units,
                currency_units: cunits,
                median,
                buy,
                buy_hours,
                sell,
                sell_hours,
                stock,
                currency_stock,
            });
        }
    }
    let mut meta_st = conn.prepare_cached("SELECT meta, name FROM item WHERE id = ?1")?;
    let mut out = Vec::with_capacity(by.len());
    for (item, mut markets) in by {
        markets.sort_by(|x, y| y.hours.cmp(&x.hours).then(y.units.cmp(&x.units)));
        let (meta, name): (String, Option<String>) = meta_st.query_row([item], |r| Ok((r.get(0)?, r.get(1)?)))?;
        out.push(ItemMarkets {
            item,
            name: name.unwrap_or_else(|| fallback_name(&meta)),
            markets,
        });
    }
    out.sort_by(|x, y| x.name.cmp(&y.name));
    Ok(out)
}

/// Every item traded in the last `days` days, with its sales and hourly price spread.
pub fn liquidity(conn: &Connection, league: i64, latest: i64, days: i64) -> Result<Vec<Liquidity>> {
    let now = values_24h(conn, league, latest)?;
    let span_h = league_age_h(conn, league, latest)?
        .map_or(days * 24, |a| a.min(days * 24))
        .max(1);
    // (item, hour) -> (units of the item, Divine paid for them).
    let mut per: HashMap<(i64, i64), (i64, f64)> = HashMap::new();
    // `+hour`: the league's primary-key range, not the hour index (a key lookup per row): see
    // spreads::load_hourly. ~30 vs ~170 ms for 7 days.
    let mut st = conn.prepare_cached("SELECT a, b, hour, vol_a, vol_b FROM cx_hour WHERE league = ?1 AND +hour > ?2 AND +hour <= ?3 AND vol_a > 0 AND vol_b > 0")?;
    for r in st.query_map(params![league, latest - days * DAY, latest], |r| {
        Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
    })? {
        let (a, b, hour, va, vb): (i64, i64, i64, i64, i64) = r?;
        for (x, vx, o, vo) in [(a, va, b, vb), (b, vb, a, va)] {
            let Some(ov) = now.get(&o) else { continue };
            let e = per.entry((x, hour)).or_default();
            e.0 += vx;
            e.1 += vo as f64 * ov.value;
        }
    }
    let mut by: HashMap<i64, (i64, f64, Vec<f64>)> = HashMap::new();
    for ((x, _), (units, div)) in per {
        let e = by.entry(x).or_default();
        e.0 += units;
        e.1 += div;
        e.2.push(div / units as f64);
    }
    let mut meta_st = conn.prepare_cached("SELECT meta, name FROM item WHERE id = ?1")?;
    let mut out = Vec::with_capacity(by.len());
    for (x, (units, div, mut prices)) in by {
        prices.sort_by(f64::total_cmp);
        // Linear between the nearest ranks.
        let q = |f: f64| {
            let at = (prices.len() - 1) as f64 * f;
            let (lo, hi) = (at.floor() as usize, at.ceil() as usize);
            prices[lo] + (prices[hi] - prices[lo]) * (at - lo as f64)
        };
        let (meta, name): (String, Option<String>) = meta_st.query_row([x], |r| Ok((r.get(0)?, r.get(1)?)))?;
        out.push(Liquidity {
            item: x,
            name: name.unwrap_or_else(|| fallback_name(&meta)),
            days: span_h as f64 / 24.0,
            hours: prices.len() as u32,
            units,
            div,
            p25: q(0.25),
            median: q(0.5),
            p75: q(0.75),
        });
    }
    out.sort_by(|l, r| r.units.cmp(&l.units));
    Ok(out)
}

/// Share of `GoldBaseTypePrices.Cost` a vendor pays per unit (in-game readings: An Audience with the
/// King sells for 2,200 (Cost 20,000), a stack of 20 Exalted Orbs for 600 (30 each, Cost 273)). Mirrored by `VENDOR_SHARE` in src/tabs/gold/goldModel.ts.
pub const VENDOR_SHARE: f64 = 0.11;

/// An exchange item with a vendor gold price (`item.vendor_gold`), valued in Divine.
#[derive(Debug, Clone, Serialize)]
pub struct GoldRow {
    #[serde(flatten)]
    pub market: MarketRow,
    /// `GoldBaseTypePrices.Cost`; a vendor pays `VENDOR_SHARE` of it per unit.
    pub vendor_gold: i64,
    /// Exchange gold fee per unit received when buying it.
    pub gold_fee: Option<i64>,
    pub stack_size: Option<i64>,
}

/// Every valued exchange item that has a vendor gold price, for the Gold tab.
pub fn gold(conn: &Connection, league: i64, latest: i64) -> Result<Vec<GoldRow>> {
    let div = crate::db::item_id(conn, DIVINE)?.context("Divine Orb not in database yet")?;
    let mut st =
        conn.prepare_cached("SELECT id, vendor_gold, gold_fee, stack_size FROM item WHERE vendor_gold IS NOT NULL")?;
    let info: HashMap<i64, (i64, Option<i64>, Option<i64>)> = st
        .query_map([], |r| Ok((r.get(0)?, (r.get(1)?, r.get(2)?, r.get(3)?))))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(market(conn, league, div, latest)?
        .into_iter()
        .filter_map(|m| {
            let &(vendor_gold, gold_fee, stack_size) = info.get(&m.item)?;
            Some(GoldRow {
                market: m,
                vendor_gold,
                gold_fee,
                stack_size,
            })
        })
        .collect())
}

/// An exchange item valued in Divine with its exchange gold fee and stack size (every valued item,
/// vendor gold or not; `gold` keeps only those a vendor buys).
#[derive(Debug, Clone, Serialize)]
pub struct QuoteRow {
    #[serde(flatten)]
    pub market: MarketRow,
    pub gold_fee: Option<i64>,
    pub stack_size: Option<i64>,
}

pub fn quotes(conn: &Connection, league: i64, latest: i64) -> Result<Vec<QuoteRow>> {
    let div = crate::db::item_id(conn, DIVINE)?.context("Divine Orb not in database yet")?;
    let mut st = conn.prepare_cached("SELECT id, gold_fee, stack_size FROM item")?;
    let info: HashMap<i64, (Option<i64>, Option<i64>)> = st
        .query_map([], |r| Ok((r.get(0)?, (r.get(1)?, r.get(2)?))))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(market(conn, league, div, latest)?
        .into_iter()
        .map(|m| {
            let (gold_fee, stack_size) = info.get(&m.item).copied().unwrap_or((None, None));
            QuoteRow {
                market: m,
                gold_fee,
                stack_size,
            }
        })
        .collect())
}

#[derive(Debug, Clone, Serialize)]
pub struct LeagueInfo {
    pub id: i64,
    pub name: String,
    pub markets_latest: i64,
    pub hours_stored: i64,
    /// The newest hour stored for any league (sync is league-agnostic): the header's data age.
    pub latest_hour: Option<i64>,
    /// This league's oldest stored hour: where the Market chart's history starts.
    pub first_hour: Option<i64>,
}

pub fn leagues(conn: &Connection) -> Result<Vec<LeagueInfo>> {
    let latest: Option<i64> = conn.query_row("SELECT max(hour) FROM ingest_hour", [], |r| r.get(0))?;
    let mut st = conn.prepare(
        "SELECT l.id, l.name,
                (SELECT count(*) FROM cx_hour c WHERE c.league = l.id AND c.hour = ?1),
                (SELECT count(DISTINCT hour) FROM cx_hour c WHERE c.league = l.id),
                (SELECT min(hour) FROM cx_hour c WHERE c.league = l.id)
         FROM league l",
    )?;
    let rows = st.query_map([latest.unwrap_or(0)], |r| {
        Ok(LeagueInfo {
            id: r.get(0)?,
            name: r.get(1)?,
            markets_latest: r.get(2)?,
            hours_stored: r.get(3)?,
            latest_hour: latest,
            first_hour: r.get(4)?,
        })
    })?;
    let mut v: Vec<_> = rows.collect::<rusqlite::Result<_>>()?;
    v.retain(|l| l.hours_stored > 0);
    v.sort_by(|a, b| b.markets_latest.cmp(&a.markets_latest));
    Ok(v)
}

/// Default league: the most-traded one that is not Standard/Hardcore/HC.
pub fn default_league(leagues: &[LeagueInfo]) -> Option<&LeagueInfo> {
    leagues
        .iter()
        .find(|l| !matches!(l.name.as_str(), "Standard" | "Hardcore") && !l.name.starts_with("HC "))
}
