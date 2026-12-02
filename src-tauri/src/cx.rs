//! Client for GGG's public Currency Exchange API (documented, no OAuth needed):
//! GET https://web.poecdn.com/api/currency-exchange/poe2/<hour>
//! Each page is the digest of one past hour; `next_change_id == requested hour` means
//! that hour is not available yet (end of stream).

use crate::db::Ids;
use anyhow::{Context, Result, bail};
use rusqlite::{Connection, params};
use serde::Deserialize;
use std::collections::HashMap;
use std::time::Duration;

pub const BASE: &str = "https://web.poecdn.com/api/currency-exchange/poe2";
const HOUR: i64 = 3600;
/// Longest `Retry-After` honoured inside a sync (seconds).
const MAX_RETRY_WAIT_S: u64 = 60;

#[derive(Debug, Deserialize)]
pub struct Page {
    pub next_change_id: i64,
    pub markets: Vec<Market>,
}

#[derive(Debug, Deserialize)]
pub struct Market {
    pub league: String,
    pub market_pair: Vec<String>,
    pub volume_traded: HashMap<String, i64>,
    pub lowest_stock: HashMap<String, i64>,
    pub highest_stock: HashMap<String, i64>,
    pub lowest_ratio: HashMap<String, i64>,
    pub highest_ratio: HashMap<String, i64>,
}

pub enum Fetched {
    Ready(Page),
    NotYet,
}

pub struct Client {
    http: reqwest::Client,
}

/// Where a site operator can reach us when no `WL_CONTACT` is set: the public releases repo's issues
/// (never the user's email).
pub const CONTACT: &str = "https://github.com/TheCoolerMaz/wraeclast-ledger-releases/issues";

pub fn user_agent() -> String {
    // GGG asks for an identifiable UA with a contact; WL_CONTACT replaces the default one.
    let v = env!("CARGO_PKG_VERSION");
    let c = std::env::var("WL_CONTACT").ok().filter(|c| !c.trim().is_empty());
    format!("wraeclast-ledger/{v} (contact: {})", c.as_deref().unwrap_or(CONTACT))
}

impl Client {
    pub fn new() -> Result<Self> {
        let http = reqwest::Client::builder()
            .user_agent(user_agent())
            .timeout(Duration::from_secs(30))
            .build()?;
        Ok(Self { http })
    }

    pub async fn page(&self, hour: i64) -> Result<Fetched> {
        let url = format!("{BASE}/{hour}");
        for attempt in 0..5u32 {
            let resp = self.http.get(&url).send().await;
            crate::netlog::note(&url, &resp);
            let resp = resp?;
            let status = resp.status();
            if status.as_u16() == 429 || status.is_server_error() {
                let wait = resp
                    .headers()
                    .get("retry-after")
                    .and_then(|v| v.to_str().ok())
                    .and_then(|v| v.parse::<u64>().ok())
                    .unwrap_or(5 << attempt);
                // Capped: an outage page asking for an hour would hold the sync slot for up to 5 h; past
                // the cap the hour fails and the sync's skip-and-retry-next-time takes it.
                if wait > MAX_RETRY_WAIT_S {
                    bail!("GET {url}: HTTP {status}, asked to wait {wait} s");
                }
                tokio::time::sleep(Duration::from_secs(wait)).await;
                continue;
            }
            if !status.is_success() {
                bail!("GET {url}: HTTP {status}");
            }
            let page: Page = resp.json().await.with_context(|| format!("decode {url}"))?;
            return Ok(if page.next_change_id <= hour {
                Fetched::NotYet
            } else {
                Fetched::Ready(page)
            });
        }
        bail!("GET {url}: gave up after retries")
    }
}

/// Private leagues look like "Some Name (PL12345)"; they are skipped.
pub fn is_private_league(name: &str) -> bool {
    name.ends_with(')') && name.contains("(PL")
}

/// Stores one hourly digest. Returns the number of market rows written.
pub fn store_page(conn: &mut Connection, ids: &mut Ids, hour: i64, page: &Page) -> Result<usize> {
    store_pages(conn, ids, &[(hour, page)])
}

/// Stores hourly digests in one transaction (a backfill's batch: one commit per hour rewrites each
/// touched page to the WAL, ~267 MB for 24 hours vs ~23.5 MB in one).
/// Returns the number of market rows written.
pub fn store_pages(conn: &mut Connection, ids: &mut Ids, pages: &[(i64, &Page)]) -> Result<usize> {
    let tx = conn.transaction()?;
    let mut total = 0;
    for &(hour, page) in pages {
        total += store_in(&tx, ids, hour, page)?;
    }
    tx.commit()?;
    Ok(total)
}

fn store_in(tx: &rusqlite::Transaction, ids: &mut Ids, hour: i64, page: &Page) -> Result<usize> {
    let mut n = 0;
    {
        let mut ins = tx.prepare_cached(
            "INSERT OR REPLACE INTO cx_hour
             (league, a, b, hour, vol_a, vol_b, lo_stock_a, lo_stock_b, hi_stock_a, hi_stock_b,
              lr_a, lr_b, hr_a, hr_b)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)",
        )?;
        for m in &page.markets {
            if is_private_league(&m.league) || m.market_pair.len() != 2 {
                continue;
            }
            let (ma, mb) = (&m.market_pair[0], &m.market_pair[1]);
            let league = ids.league(&tx, &m.league)?;
            let (ia, ib) = (ids.item(&tx, ma)?, ids.item(&tx, mb)?);
            // Normalise so a < b.
            let (ia, ib, ma, mb) = if ia < ib { (ia, ib, ma, mb) } else { (ib, ia, mb, ma) };
            let g = |d: &HashMap<String, i64>, k: &str| d.get(k).copied().unwrap_or(0);
            ins.execute(params![
                league,
                ia,
                ib,
                hour,
                g(&m.volume_traded, ma),
                g(&m.volume_traded, mb),
                g(&m.lowest_stock, ma),
                g(&m.lowest_stock, mb),
                g(&m.highest_stock, ma),
                g(&m.highest_stock, mb),
                g(&m.lowest_ratio, ma),
                g(&m.lowest_ratio, mb),
                g(&m.highest_ratio, ma),
                g(&m.highest_ratio, mb),
            ])?;
            n += 1;
        }
    }
    tx.execute(
        "INSERT OR REPLACE INTO ingest_hour (hour, markets, fetched_at) VALUES (?1, ?2, strftime('%s','now'))",
        params![hour, n as i64],
    )?;
    Ok(n)
}

pub fn floor_hour(t: i64) -> i64 {
    t.div_euclid(HOUR) * HOUR
}

pub fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Most recent hour whose digest is published (walks back from the current hour), with its page;
/// None for the page when the walk reaches an hour already `stored` (not fetched again: rewriting
/// the stored hour costs ~11 MB of WAL).
pub async fn latest_ready_hour(client: &Client, stored: impl Fn(i64) -> bool) -> Result<(i64, Option<Page>)> {
    let mut h = floor_hour(now()) - HOUR;
    for _ in 0..6 {
        if stored(h) {
            return Ok((h, None));
        }
        if let Fetched::Ready(p) = client.page(h).await? {
            return Ok((h, Some(p)));
        }
        h -= HOUR;
    }
    bail!("no published digest in the last 6 hours")
}
