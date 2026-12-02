//! Every request the app makes to an outside service, counted here (in memory, this process only)
//! so the footer can show how hard we're hitting each one next to what it asks for. Nothing is
//! written to disk; it's a meter, not a log of what was asked.

use serde::Serialize;
use std::collections::VecDeque;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Service {
    /// pathofexile.com/api/trade2 (search / fetch / data): server-driven limits, `trade::limiter`.
    Trade,
    /// web.poecdn.com currency-exchange pages (the hourly sync).
    Exchange,
    /// api.pathofexile.com account API (characters).
    Account,
}

/// GGG's APIs only; third-party data sources
/// (poe2db, repoe-fork, Craft of Exile) aren't counted.
pub const SERVICES: [Service; 3] = [Service::Trade, Service::Exchange, Service::Account];

impl Service {
    pub fn label(self) -> &'static str {
        match self {
            Service::Trade => "Trade site",
            Service::Exchange => "Currency Exchange",
            Service::Account => "Account API",
        }
    }
    pub fn host(self) -> &'static str {
        match self {
            Service::Trade => "www.pathofexile.com",
            Service::Exchange => "web.poecdn.com",
            Service::Account => "api.pathofexile.com",
        }
    }
    /// What the service asks for, or what we hold ourselves to where it states nothing.
    pub fn pace(self) -> &'static str {
        match self {
            Service::Trade => {
                "on a click only; the server's limits (per rule below), refused rather than queued, 429 honoured"
            }
            Service::Exchange => {
                "public, CDN-cached pages; sync every 10 min when an hour is due, 250 ms apart; a 429 / 5xx waits Retry-After and tries again, at most 5 times"
            }
            Service::Account => "on a click only; ≥ 1 s apart, 429 honoured",
        }
    }
}

/// Requests kept for the counts: the last 6 h, at most this many per service.
const KEEP: usize = 20_000;
const KEEP_FOR: Duration = Duration::from_secs(6 * 3600);

#[derive(Default)]
struct Log {
    times: VecDeque<Instant>,
    total: u64,
    errors: u64,
    throttled: u64,
    last_at: Option<SystemTime>,
    last_status: Option<String>,
}

fn logs() -> &'static Mutex<Vec<Log>> {
    static L: OnceLock<Mutex<Vec<Log>>> = OnceLock::new();
    L.get_or_init(|| Mutex::new(SERVICES.iter().map(|_| Log::default()).collect()))
}

static NOTIFY: OnceLock<Box<dyn Fn() + Send + Sync>> = OnceLock::new();

/// Called after every recorded request (the GUI emits `net-activity`).
pub fn on_request(f: impl Fn() + Send + Sync + 'static) {
    let _ = NOTIFY.set(Box::new(f));
}

fn idx(s: Service) -> usize {
    SERVICES.iter().position(|&x| x == s).unwrap()
}

/// One request sent: its HTTP status, or None when it failed before a response.
pub fn record(s: Service, status: Option<u16>) {
    record_at(s, status, Instant::now(), SystemTime::now());
    if let Some(f) = NOTIFY.get() {
        f();
    }
}

fn record_at(s: Service, status: Option<u16>, now: Instant, wall: SystemTime) {
    let mut l = logs().lock().unwrap_or_else(|e| e.into_inner());
    let g = &mut l[idx(s)];
    g.times.push_back(now);
    while g.times.len() > KEEP
        || g.times
            .front()
            .is_some_and(|&t| now.saturating_duration_since(t) > KEEP_FOR)
    {
        g.times.pop_front();
    }
    g.total += 1;
    match status {
        Some(429) => {
            g.throttled += 1;
            g.errors += 1;
        }
        Some(c) if c >= 400 => g.errors += 1,
        None => g.errors += 1,
        _ => {}
    }
    g.last_at = Some(wall);
    g.last_status = Some(status.map_or_else(|| "failed".to_string(), |c| c.to_string()));
}

#[derive(Clone, Debug, Serialize)]
pub struct ServiceView {
    pub service: Service,
    pub label: &'static str,
    pub host: &'static str,
    pub pace: &'static str,
    /// Requests since the app started.
    pub total: u64,
    pub last_min: usize,
    pub last_5min: usize,
    pub last_hour: usize,
    /// 4xx / 5xx / failed, of which 429.
    pub errors: u64,
    pub throttled: u64,
    pub last_at: Option<i64>,
    pub last_status: Option<String>,
}

pub fn snapshot() -> Vec<ServiceView> {
    snapshot_at(Instant::now())
}

fn snapshot_at(now: Instant) -> Vec<ServiceView> {
    let l = logs().lock().unwrap_or_else(|e| e.into_inner());
    SERVICES
        .iter()
        .map(|&s| {
            let g = &l[idx(s)];
            let within = |d: u64| {
                g.times
                    .iter()
                    .rev()
                    .take_while(|&&t| now.saturating_duration_since(t) <= Duration::from_secs(d))
                    .count()
            };
            ServiceView {
                service: s,
                label: s.label(),
                host: s.host(),
                pace: s.pace(),
                total: g.total,
                last_min: within(60),
                last_5min: within(300),
                last_hour: within(3600),
                errors: g.errors,
                throttled: g.throttled,
                last_at: g
                    .last_at
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_secs() as i64),
                last_status: g.last_status.clone(),
            }
        })
        .collect()
}

/// The service a URL belongs to (None: not one we count).
pub fn service_of(url: &str) -> Option<Service> {
    let host = url.split("://").nth(1)?.split(['/', '?']).next()?;
    SERVICES.iter().copied().find(|s| s.host() == host)
}

/// Records a request by its URL and what `send` returned.
pub fn note(url: &str, r: &reqwest::Result<reqwest::Response>) {
    if let Some(s) = service_of(url) {
        record(s, r.as_ref().ok().map(|x| x.status().as_u16()));
    }
}
