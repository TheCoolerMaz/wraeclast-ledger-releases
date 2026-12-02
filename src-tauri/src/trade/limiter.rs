//! Server-driven rate limiter for the trade site.
//!
//! Ported from Exiled Exchange 2 (`renderer/src/web/price-check/trade/RateLimiter.ts` and
//! `adjustRateLimits` / `preventQueueCreation` in `common.ts`; MIT, see THIRD_PARTY.md):
//! - every policy (search / fetch / data) starts at 1 request per 5 s;
//! - after each response the limits are replaced by the server's: `X-Rate-Limit-Rules` names the
//!   rules (e.g. `Ip`), `X-Rate-Limit-<rule>` is `max:period:penalty,...` and
//!   `X-Rate-Limit-<rule>-State` is `hits:period:active_penalty,...`. Windows get a latency pad
//!   (EE's `apiLatencySeconds`, default 2 s). Limits the server no longer lists are dropped;
//!   if the server counts more hits than we do, we record the difference;
//! - a request that would have to wait 1.5 s or more is refused, never queued.
//!
//! Additions over EE: an HTTP 429 blocks every policy until `Retry-After` has passed, and an
//! active penalty in a `-State` header (third field > 0) blocks that policy for that long.
//!
//! Time is passed in (`now`) so the logic is testable without sleeping.

use serde::Serialize;
use std::collections::HashMap;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Policy {
    Search,
    Fetch,
    /// Static data (`/api/trade2/data/*`). EE doesn't rate-limit these; we do, the same way.
    Data,
}

pub const POLICIES: [Policy; 3] = [Policy::Search, Policy::Fetch, Policy::Data];

impl Policy {
    pub fn name(self) -> &'static str {
        match self {
            Policy::Search => "search",
            Policy::Fetch => "fetch",
            Policy::Data => "data",
        }
    }
}

/// Added to every server window (EE's `apiLatencySeconds` default).
pub const LATENCY_PAD_S: u64 = 2;
/// A request that would wait this long or longer is refused (EE's `preventQueueCreation`).
pub const MAX_INLINE_WAIT: Duration = Duration::from_millis(1500);
/// Starting limit per policy until the server tells us its own: 1 request per 5 s.
pub const INITIAL: (u32, u64) = (1, 5);
/// 429 without a usable `Retry-After`.
pub const DEFAULT_RETRY_AFTER: Duration = Duration::from_secs(60);

#[derive(Clone, Debug)]
struct Limit {
    max: u32,
    /// Window in seconds, including the latency pad for server-provided limits.
    window_s: u64,
    /// Release times of the requests counted in the window, ascending.
    stack: Vec<Instant>,
    /// A server-provided limit (its window carries `LATENCY_PAD_S`).
    padded: bool,
}

impl Limit {
    fn new(max: u32, window_s: u64) -> Self {
        Self {
            max,
            window_s,
            stack: Vec::new(),
            padded: false,
        }
    }
    fn prune(&mut self, now: Instant) {
        self.stack.retain(|&t| t > now);
    }
    fn borrow(&mut self, start: Instant) {
        self.stack.push(start + Duration::from_secs(self.window_s));
        self.stack.sort();
    }
    fn view(&self) -> LimitView {
        LimitView {
            max: self.max,
            window_s: self.window_s,
            server_window_s: if self.padded {
                self.window_s - LATENCY_PAD_S
            } else {
                self.window_s
            },
            used: self.stack.len(),
        }
    }
    fn available(&self) -> usize {
        (self.max as usize).saturating_sub(self.stack.len())
    }
    /// Earliest time one more request fits (stack must be pruned).
    fn free_at(&self, now: Instant) -> Instant {
        if self.max == 0 {
            return now + Duration::from_secs(self.window_s);
        }
        let (len, max) = (self.stack.len(), self.max as usize);
        if len < max { now } else { self.stack[len - max] }
    }
}

#[derive(Clone, Debug)]
struct Block {
    until: Instant,
    reason: String,
}

#[derive(Clone, Debug)]
struct PolicyState {
    limits: Vec<Limit>,
    block: Option<Block>,
    /// Raw `X-Rate-Limit-*` / `Retry-After` headers of the last response, for display.
    last_headers: Vec<(String, String)>,
}

impl Default for PolicyState {
    fn default() -> Self {
        Self {
            limits: vec![Limit::new(INITIAL.0, INITIAL.1)],
            block: None,
            last_headers: Vec::new(),
        }
    }
}

/// Why a request was not sent.
#[derive(Clone, Debug, PartialEq)]
pub enum Refused {
    /// Would have to wait this long (≥ `MAX_INLINE_WAIT`).
    Wait { policy: Policy, wait: Duration },
    /// Blocked (429, penalty, 403) until `until_unix`.
    Blocked {
        policy: Policy,
        until_unix: i64,
        reason: String,
    },
}

impl std::fmt::Display for Refused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Refused::Wait { policy, wait } => write!(
                f,
                "Trade {} rate limit: retry in {} s (not queued).",
                policy.name(),
                wait.as_secs_f64().ceil() as u64
            ),
            Refused::Blocked {
                policy,
                until_unix,
                reason,
            } => {
                write!(
                    f,
                    "Trade {} blocked until {} ({reason}).",
                    policy.name(),
                    fmt_utc_hm(*until_unix)
                )
            }
        }
    }
}

impl std::error::Error for Refused {}

#[derive(Clone, Debug, Serialize)]
pub struct LimitView {
    pub max: u32,
    pub window_s: u64,
    /// The window as the server states it (without our latency pad).
    pub server_window_s: u64,
    pub used: usize,
}

#[derive(Clone, Debug, Serialize)]
pub struct PolicyView {
    pub policy: Policy,
    /// "ready" | "wait" | "blocked"
    pub state: &'static str,
    /// Seconds until the next request fits (0 when ready).
    pub wait_s: f64,
    pub blocked_until: Option<i64>,
    pub reason: Option<String>,
    pub limits: Vec<LimitView>,
    pub last_headers: Vec<(String, String)>,
    /// The last 429 on this policy (this process), kept after the block ends.
    pub last_429: Option<Last429>,
}

/// What a 429 looked like: the site's headers and our own counts at that moment, so the meter
/// can say which limit the site says was broken (or that none of its stated ones was).
#[derive(Clone, Debug, Serialize)]
pub struct Last429 {
    pub at_unix: i64,
    /// Rate-limit, Retry-After, server and Cloudflare headers of the 429 response.
    pub headers: Vec<(String, String)>,
    /// The start of its body.
    pub body: String,
    /// Our count per limit when it came (incl. the request itself).
    pub ours: Vec<LimitView>,
}

#[derive(Clone, Debug, Default)]
pub struct Limiter {
    policies: HashMap<Policy, PolicyState>,
    last_429: HashMap<Policy, Last429>,
}

struct ServerLimit {
    max: u32,
    window_s: u64,
    hits: u32,
    active_s: u64,
}

fn unix_at(now: Instant, wall: SystemTime, t: Instant) -> i64 {
    let w = wall + t.saturating_duration_since(now);
    w.duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

/// "HH:MM UTC" for a unix time (no date crate; the UI shows local time from `blocked_until`).
pub fn fmt_utc_hm(unix: i64) -> String {
    let s = unix.rem_euclid(86_400);
    format!("{:02}:{:02} UTC", s / 3600, (s % 3600) / 60)
}

impl Limiter {
    fn st(&mut self, p: Policy) -> &mut PolicyState {
        self.policies.entry(p).or_default()
    }

    /// Time until a request on `p` fits, or the block on it.
    fn status(&mut self, p: Policy, now: Instant) -> Result<Duration, (Instant, String)> {
        let st = self.st(p);
        if let Some(b) = &st.block {
            if b.until > now {
                return Err((b.until, b.reason.clone()));
            }
            st.block = None;
        }
        let mut at = now;
        for l in &mut st.limits {
            l.prune(now);
            at = at.max(l.free_at(now));
        }
        Ok(at - now)
    }

    /// Refuses unless a request on every policy in `ps` could be sent within `MAX_INLINE_WAIT`
    /// (EE checks search and fetch together before a search, so a search isn't left unfetchable).
    pub fn check(&mut self, ps: &[Policy], now: Instant, wall: SystemTime) -> Result<(), Refused> {
        for &p in ps {
            match self.status(p, now) {
                Err((until, reason)) => {
                    return Err(Refused::Blocked {
                        policy: p,
                        until_unix: unix_at(now, wall, until),
                        reason,
                    });
                }
                Ok(wait) if wait >= MAX_INLINE_WAIT => return Err(Refused::Wait { policy: p, wait }),
                Ok(_) => {}
            }
        }
        Ok(())
    }

    /// Claims a slot on `p`. Returns how long to sleep before sending (< `MAX_INLINE_WAIT`).
    /// The slot is recorded immediately, so concurrent callers can't both take it.
    pub fn reserve(&mut self, p: Policy, now: Instant, wall: SystemTime) -> Result<Duration, Refused> {
        self.check(&[p], now, wall)?;
        let wait = self.status(p, now).unwrap_or_default();
        for l in &mut self.st(p).limits {
            l.borrow(now + wait);
        }
        Ok(wait)
    }

    /// Adopts the server's limits from a response's headers (`get` is a case-insensitive lookup).
    pub fn sync(&mut self, p: Policy, get: impl Fn(&str) -> Option<String>, now: Instant) {
        let mut raw: Vec<(String, String)> = Vec::new();
        if let Some(ra) = get("retry-after") {
            raw.push(("retry-after".into(), ra));
        }
        let Some(rules) = get("x-rate-limit-rules") else {
            if !raw.is_empty() {
                self.st(p).last_headers = raw;
            }
            return;
        };
        raw.push(("x-rate-limit-rules".into(), rules.clone()));
        let mut server: Vec<ServerLimit> = Vec::new();
        for rule in rules.split(',').map(str::trim).filter(|r| !r.is_empty()) {
            let key = format!("x-rate-limit-{}", rule.to_ascii_lowercase());
            let (Some(lim), Some(state)) = (get(&key), get(&format!("{key}-state"))) else {
                continue;
            };
            raw.push((key.clone(), lim.clone()));
            raw.push((format!("{key}-state"), state.clone()));
            let states: Vec<&str> = state.split(',').collect();
            for (i, l) in lim.split(',').enumerate() {
                let f: Vec<u64> = l.split(':').filter_map(|x| x.trim().parse().ok()).collect();
                let s: Vec<u64> = states
                    .get(i)
                    .map(|s| s.split(':').filter_map(|x| x.trim().parse().ok()).collect())
                    .unwrap_or_default();
                if f.len() < 2 {
                    continue;
                }
                server.push(ServerLimit {
                    max: f[0] as u32,
                    window_s: f[1] + LATENCY_PAD_S,
                    hits: s.first().copied().unwrap_or(0) as u32,
                    active_s: s.get(2).copied().unwrap_or(0),
                });
            }
        }
        let st = self.st(p);
        st.last_headers = raw;
        if server.is_empty() {
            return; // malformed: keep what we have
        }
        // Drop limits the server no longer lists (EE: "destroy").
        st.limits
            .retain(|l| server.iter().any(|s| s.max == l.max && s.window_s == l.window_s));
        // Existing: if the server counts more hits, record the difference (EE: "bursting").
        for l in &mut st.limits {
            l.prune(now);
            let s = server
                .iter()
                .find(|s| s.max == l.max && s.window_s == l.window_s)
                .unwrap();
            let delta = (s.hits as usize).saturating_sub(l.stack.len());
            for _ in 0..delta.min(l.available()) {
                l.borrow(now);
            }
        }
        // New limits start with the server's hit count.
        for s in &server {
            if !st.limits.iter().any(|l| l.max == s.max && l.window_s == s.window_s) {
                let mut l = Limit::new(s.max, s.window_s);
                l.padded = true;
                for _ in 0..s.hits.min(s.max) {
                    l.borrow(now);
                }
                st.limits.push(l);
            }
        }
        if let Some(active) = server.iter().map(|s| s.active_s).max().filter(|&a| a > 0) {
            Self::block_one(
                st,
                now + Duration::from_secs(active),
                "active rate-limit penalty from the site",
            );
        }
    }

    fn block_one(st: &mut PolicyState, until: Instant, reason: &str) {
        if st.block.as_ref().is_none_or(|b| b.until < until) {
            st.block = Some(Block {
                until,
                reason: reason.into(),
            });
        }
    }

    /// Blocks every policy until `now + d` (429, 403).
    pub fn block_all(&mut self, d: Duration, reason: &str, now: Instant) {
        for p in POLICIES {
            Self::block_one(self.st(p), now + d, reason);
        }
    }

    /// HTTP 429: honour `Retry-After` (seconds) on every policy; nothing is retried.
    pub fn on_429(&mut self, retry_after: Option<&str>, now: Instant) -> Duration {
        let d = retry_after
            .and_then(|v| v.trim().parse::<u64>().ok())
            .map(Duration::from_secs)
            .unwrap_or(DEFAULT_RETRY_AFTER);
        self.block_all(d, "HTTP 429 Too Many Requests", now);
        d
    }

    /// Records a 429 on `p`: its headers and body start, and our counts then.
    pub fn note_429(&mut self, p: Policy, headers: Vec<(String, String)>, body: &str, now: Instant, wall: SystemTime) {
        let st = self.st(p);
        for l in &mut st.limits {
            l.prune(now);
        }
        let ours = st.limits.iter().map(Limit::view).collect();
        let body: String = body.trim().chars().take(300).collect();
        self.last_429.insert(
            p,
            Last429 {
                at_unix: unix_at(now, wall, now),
                headers,
                body,
                ours,
            },
        );
    }

    pub fn snapshot(&mut self, now: Instant, wall: SystemTime) -> Vec<PolicyView> {
        POLICIES
            .iter()
            .map(|&p| {
                let status = self.status(p, now);
                let last_429 = self.last_429.get(&p).cloned();
                let st = self.st(p);
                // `status` stops at a block before pruning: prune here so a blocked policy's
                // counts keep falling instead of showing the moment it was blocked.
                for l in &mut st.limits {
                    l.prune(now);
                }
                let limits = st.limits.iter().map(Limit::view).collect();
                let last_headers = st.last_headers.clone();
                match status {
                    Err((until, reason)) => PolicyView {
                        policy: p,
                        state: "blocked",
                        wait_s: until.saturating_duration_since(now).as_secs_f64(),
                        blocked_until: Some(unix_at(now, wall, until)),
                        reason: Some(reason),
                        limits,
                        last_headers,
                        last_429,
                    },
                    Ok(w) => PolicyView {
                        policy: p,
                        state: if w.is_zero() { "ready" } else { "wait" },
                        wait_s: w.as_secs_f64(),
                        blocked_until: None,
                        reason: None,
                        limits,
                        last_headers,
                        last_429,
                    },
                }
            })
            .collect()
    }
}
