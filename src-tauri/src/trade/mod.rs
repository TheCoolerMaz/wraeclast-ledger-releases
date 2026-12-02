//! Client for the PoE2 trade site's API (`https://www.pathofexile.com/api/trade2/*`), used the
//! way Exiled Exchange 2 uses it. **Undocumented** endpoints (GGG ToS 7i), used only under these
//! rules:
//! - requests only on an explicit user action (button / CLI command): nothing here runs on a
//!   timer, and the auto-sync never calls this module;
//! - anonymous: no POESESSID, no cookies at all (reqwest's cookie store isn't even compiled in);
//! - server-driven rate limits (`limiter`), shared by every caller in the process, never retried,
//!   refused rather than queued;
//! - read-only: search, fetch and static data. No whisper, no purchase.
//! - identical searches/fetches cached in memory for 5 minutes (EE `Cache.ts`).

pub mod filters;
pub mod find_best;
pub mod item;
pub mod limiter;
pub mod price_check;
pub mod static_data;
pub mod stats;
pub mod types;

use anyhow::{Context, Result, anyhow, bail};
use limiter::{Limiter, Policy, PolicyView};
use rusqlite::Connection;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};
use types::*;

pub const HOST: &str = "https://www.pathofexile.com";
/// Listings per fetch call (EE `requestResults` fetches 10 ids at a time).
pub const FETCH_MAX: usize = 10;
/// EE `Cache.ts` CACHE_TTL.
pub const CACHE_TTL: Duration = Duration::from_secs(300);
/// After a 403 (e.g. a Cloudflare challenge) nothing is sent for this long.
pub const FORBIDDEN_BLOCK: Duration = Duration::from_secs(600);

static LIMITER: LazyLock<Mutex<Limiter>> = LazyLock::new(Default::default);
static CACHE: LazyLock<Mutex<HashMap<String, (Instant, String)>>> = LazyLock::new(Default::default);
static HTTP: OnceLock<reqwest::Client> = OnceLock::new();
/// Raw `item` JSON of recently fetched listings, for scoring them in PoB (`crate::pob`).
static RAW_ITEMS: LazyLock<Mutex<RawItems>> = LazyLock::new(Default::default);
/// Listings kept in `RAW_ITEMS` (oldest dropped first); memory only, gone at restart.
pub const RAW_ITEMS_MAX: usize = 500;

fn http() -> Result<&'static reqwest::Client> {
    if let Some(c) = HTTP.get() {
        return Ok(c);
    }
    let c = reqwest::Client::builder()
        .user_agent(crate::cx::user_agent())
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(12))
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
    Ok(HTTP.get_or_init(|| c))
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

/// Current limiter state per policy (for the UI line / CLI).
pub fn limits() -> Vec<PolicyView> {
    lock(&LIMITER).snapshot(Instant::now(), SystemTime::now())
}

fn url(segments: &[&str], query: Option<(&str, &str)>) -> Result<reqwest::Url> {
    let mut u = reqwest::Url::parse(HOST)?;
    u.path_segments_mut()
        .map_err(|_| anyhow!("bad base url"))?
        .extend(segments);
    if let Some((k, v)) = query {
        u.query_pairs_mut().append_pair(k, v);
    }
    Ok(u)
}

fn cache_get(key: &str) -> Option<String> {
    let mut c = lock(&CACHE);
    let now = Instant::now();
    c.retain(|_, (exp, _)| *exp > now);
    c.get(key).map(|(_, v)| v.clone())
}

fn cache_put(key: String, body: &str) {
    lock(&CACHE).insert(key, (Instant::now() + CACHE_TTL, body.to_string()));
}

/// Writes the raw response to $WL_TRADE_DUMP (if set), for refreshing test samples.
fn dump(policy: Policy, status: u16, headers: &reqwest::header::HeaderMap, body: &str) {
    let Ok(dir) = std::env::var("WL_TRADE_DUMP") else {
        return;
    };
    let dir = std::path::PathBuf::from(dir);
    let _ = std::fs::create_dir_all(&dir);
    let ms = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let tag = format!("{}-{ms}", policy.name());
    let mut h = format!("HTTP {status}\n");
    for (k, v) in headers {
        h.push_str(&format!("{k}: {}\n", v.to_str().unwrap_or("?")));
    }
    let _ = std::fs::write(dir.join(format!("{tag}.headers.txt")), h);
    let _ = std::fs::write(dir.join(format!("{tag}.json")), body);
}

/// Sends one request through the limiter. `also` = policies that must also be free now
/// (a search checks fetch too). No retries of any kind.
async fn send(policy: Policy, also: &[Policy], url: reqwest::Url, body: Option<&Value>) -> Result<String> {
    let wait = {
        let mut l = lock(&LIMITER);
        let (now, wall) = (Instant::now(), SystemTime::now());
        l.check(also, now, wall)?;
        l.reserve(policy, now, wall)?
    };
    if !wait.is_zero() {
        tokio::time::sleep(wait).await;
    }
    let http = http()?;
    let req = match body {
        Some(b) => http
            .post(url.clone())
            .header("Content-Type", "application/json")
            .body(b.to_string()),
        None => http.get(url.clone()),
    }
    .header("Accept", "application/json");
    let resp = req.send().await;
    crate::netlog::note(url.as_str(), &resp);
    let resp = resp.with_context(|| format!("{} {}", if body.is_some() { "POST" } else { "GET" }, url.path()))?;
    let status = resp.status();
    let headers = resp.headers().clone();
    let get = |k: &str| headers.get(k).and_then(|v| v.to_str().ok()).map(str::to_string);
    lock(&LIMITER).sync(policy, get, Instant::now());
    let text = resp.text().await.unwrap_or_default();
    dump(policy, status.as_u16(), &headers, &text);

    if status.as_u16() == 429 {
        let kept: Vec<(String, String)> = headers
            .iter()
            .filter(|(k, _)| {
                let k = k.as_str();
                k.starts_with("x-rate-limit") || k.starts_with("cf-") || matches!(k, "retry-after" | "server" | "date")
            })
            .map(|(k, v)| (k.to_string(), v.to_str().unwrap_or("?").to_string()))
            .collect();
        eprintln!("trade {}: HTTP 429; headers {kept:?}", policy.name());
        let mut l = lock(&LIMITER);
        l.note_429(policy, kept, &text, Instant::now(), SystemTime::now());
        let d = l.on_429(get("retry-after").as_deref(), Instant::now());
        drop(l);
        bail!(
            "Trade site: HTTP 429 Too Many Requests. Not retried; all trade requests blocked for {} s.",
            d.as_secs()
        );
    }
    if status.as_u16() == 403 {
        let cf = get("cf-mitigated").is_some() || text.contains("Just a moment") || text.contains("challenge-platform");
        lock(&LIMITER).block_all(FORBIDDEN_BLOCK, "HTTP 403 from the trade site", Instant::now());
        bail!(
            "Trade site refused the request: HTTP 403{} with User-Agent \"{}\". Not retried; trade requests blocked for {} min.",
            if cf { " (Cloudflare challenge)" } else { "" },
            crate::cx::user_agent(),
            FORBIDDEN_BLOCK.as_secs() / 60
        );
    }
    if let Ok(e) = serde_json::from_str::<ErrorBody>(&text) {
        bail!(
            "Trade site error {} (HTTP {}): {}",
            e.error.code,
            status.as_u16(),
            e.error.message
        );
    }
    if !status.is_success() {
        let snip: String = text.chars().take(200).collect();
        bail!("Trade site: HTTP {status}: {snip}");
    }
    Ok(text)
}

async fn cached(policy: Policy, also: &[Policy], url: reqwest::Url, body: Option<&Value>) -> Result<(String, bool)> {
    let key = format!("{url} {}", body.map(Value::to_string).unwrap_or_default());
    if let Some(hit) = cache_get(&key) {
        return Ok((hit, true));
    }
    let text = send(policy, also, url, body).await?;
    cache_put(key, &text);
    Ok((text, false))
}

/// POST /api/trade2/search/{league} for a filter state (body built by `filters::body`).
/// Returns the result ids (cheapest first) and whether it came from the 5-minute cache.
pub async fn search(league: &str, state: &filters::FilterState) -> Result<(SearchResult, bool)> {
    anyhow::ensure!(
        state.is_searchable(),
        "nothing to search: type an item name or set a filter"
    );
    // Every caller, not only the Trade tab's Search button: a certain 400 still costs a request.
    anyhow::ensure!(
        !state.has_weighted_sum(),
        "weighted sums are refused without signing in: untick the weighted group, or open it on the trade site ↗"
    );
    search_value(league, &filters::body(state, &items())).await
}

/// The trade site's own page for this filter state: `/trade2/search/poe2/{league}?q={query}`
/// (the form Exiled Exchange uses for its "Trade" links). Opened in the user's browser, where
/// they are signed in, so the search runs under their account's limits; this app sends nothing.
pub fn site_link(league: &str, state: &filters::FilterState) -> Result<String> {
    anyhow::ensure!(!league.trim().is_empty(), "no league selected");
    let mut u = url(&["trade2", "search", "poe2", league], None)?;
    u.query_pairs_mut()
        .append_pair("q", &filters::body(state, &items()).to_string());
    Ok(u.into())
}

/// POST /api/trade2/search/{league} with a prepared body.
pub async fn search_value(league: &str, body: &Value) -> Result<(SearchResult, bool)> {
    let (text, hit) = cached(
        Policy::Search,
        &[Policy::Fetch],
        url(&["api", "trade2", "search", league], None)?,
        Some(body),
    )
    .await?;
    Ok((serde_json::from_str(&text).context("decode search response")?, hit))
}

/// Parsed copy of a cached static file, re-read only when the file changes (mtime).
struct Parsed<T> {
    slot: Mutex<Option<(SystemTime, Arc<T>)>>,
}

impl<T> Parsed<T> {
    const fn new() -> Self {
        Parsed { slot: Mutex::new(None) }
    }
    fn get(&self, kind: static_data::Kind, parse: impl FnOnce(&str) -> Result<T>) -> Option<Arc<T>> {
        let mtime = std::fs::metadata(static_data::path(kind)).ok()?.modified().ok()?;
        let mut slot = lock(&self.slot);
        if let Some((t, v)) = slot.as_ref()
            && *t == mtime
        {
            return Some(v.clone());
        }
        let v = Arc::new(parse(&static_data::load_raw(kind)?).ok()?);
        *slot = Some((mtime, v.clone()));
        Some(v)
    }
}

static STATS: Parsed<stats::StatIndex> = Parsed::new();
static ITEMS: Parsed<Vec<static_data::ItemEntry>> = Parsed::new();
static DEFS: Parsed<filters::FilterDefs> = Parsed::new();

/// The cached stat list (None if not downloaded or unreadable).
pub fn stat_index() -> Option<Arc<stats::StatIndex>> {
    STATS.get(static_data::Kind::Stats, stats::StatIndex::from_json)
}

/// The cached item list (empty if not downloaded).
pub fn items() -> Arc<Vec<static_data::ItemEntry>> {
    ITEMS
        .get(static_data::Kind::Items, static_data::parse_items)
        .unwrap_or_default()
}

/// The cached filter definitions (None if not downloaded).
pub fn filter_defs() -> Option<Arc<filters::FilterDefs>> {
    DEFS.get(static_data::Kind::Filters, filters::parse_defs)
}

/// Price check of pasted item text against the cached stat and item lists. No network.
pub fn price_check(text: &str) -> Result<price_check::PriceCheck> {
    let ix = stat_index().context("trade stat data not downloaded (needed to read mods): download item data first")?;
    price_check::check(text, &ix, &items())
}

/// Query ids are base64url (`H4sIAAAA…_-`), listing ids hex: nothing that could leave a path segment.
fn is_id(s: &str) -> bool {
    !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// GET /api/trade2/fetch/{ids}?query={id}, at most `FETCH_MAX` ids. Null entries are dropped.
pub async fn fetch(query_id: &str, ids: &[String]) -> Result<Vec<FetchResult>> {
    anyhow::ensure!(
        !ids.is_empty() && ids.len() <= FETCH_MAX,
        "fetch takes 1..={FETCH_MAX} ids"
    );
    anyhow::ensure!(
        is_id(query_id) && ids.iter().all(|i| is_id(i)),
        "malformed query or listing id"
    );
    let u = url(&["api", "trade2", "fetch", &ids.join(",")], Some(("query", query_id)))?;
    let (text, _) = cached(Policy::Fetch, &[], u, None).await?;
    let r: FetchResponse = serde_json::from_str(&text).context("decode fetch response")?;
    remember_items(&text);
    Ok(r.result.into_iter().flatten().collect())
}

/// Recent listings' raw item JSON, by listing id. Only `result[i].item` is kept: no listing,
/// seller or whisper data.
#[derive(Default)]
pub struct RawItems {
    order: std::collections::VecDeque<String>,
    items: HashMap<String, Value>,
}

impl RawItems {
    pub fn insert(&mut self, id: String, item: Value) {
        if self.items.insert(id.clone(), item).is_none() {
            self.order.push_back(id);
        }
        while self.order.len() > RAW_ITEMS_MAX {
            if let Some(old) = self.order.pop_front() {
                self.items.remove(&old);
            }
        }
    }
    pub fn get(&self, id: &str) -> Option<&Value> {
        self.items.get(id)
    }
    /// Adds every listing of a fetch response body.
    pub fn insert_response(&mut self, body: &str) {
        let Ok(v) = serde_json::from_str::<Value>(body) else {
            return;
        };
        for r in v.get("result").and_then(Value::as_array).into_iter().flatten() {
            if let (Some(id), Some(item)) = (r.get("id").and_then(Value::as_str), r.get("item")) {
                self.insert(id.to_string(), item.clone());
            }
        }
    }
}

fn remember_items(body: &str) {
    lock(&RAW_ITEMS).insert_response(body);
}

/// `(id, item JSON)` for the given listing ids that were fetched recently (others are skipped).
pub fn raw_items(ids: &[String]) -> Vec<(String, Value)> {
    let m = lock(&RAW_ITEMS);
    ids.iter()
        .filter_map(|id| m.get(id).map(|v| (id.clone(), v.clone())))
        .collect()
}

/// GET /api/trade2/data/{kind} into the disk cache, unless the cached copy is under a week old.
/// Returns true if it downloaded.
pub async fn refresh_static(kind: static_data::Kind) -> Result<bool> {
    if static_data::is_fresh(kind) {
        return Ok(false);
    }
    let text = send(
        Policy::Data,
        &[],
        url(&["api", "trade2", "data", kind.name()], None)?,
        None,
    )
    .await?;
    static_data::save(kind, &text)?;
    Ok(true)
}

/// Refreshes several kinds in one user action. The data policy allows one request per 5 s
/// until the server says otherwise, so this waits for the limiter between downloads (at most
/// `MAX_STEP_WAIT` per step; longer and it stops with the limiter's message). Returns the
/// kinds downloaded.
pub async fn refresh_static_many(kinds: &[static_data::Kind]) -> Result<Vec<static_data::Kind>> {
    const MAX_STEP_WAIT: Duration = Duration::from_secs(10);
    let mut done = Vec::new();
    for &k in kinds {
        if static_data::is_fresh(k) {
            continue;
        }
        if !done.is_empty() {
            let wait = limits()
                .iter()
                .find(|v| v.policy == Policy::Data)
                .map(|v| v.wait_s)
                .unwrap_or(0.0);
            if v_secs(wait) > MAX_STEP_WAIT {
                break;
            }
            tokio::time::sleep(v_secs(wait)).await;
        }
        if refresh_static(k).await? {
            done.push(k);
        }
    }
    Ok(done)
}

fn v_secs(s: f64) -> Duration {
    Duration::from_secs_f64(s.max(0.0))
}

/// Exchange id → display name, from the cached static data (empty if not downloaded).
pub fn currency_names() -> HashMap<String, String> {
    static_data::static_entries()
        .iter()
        .map(|e| (e.id.clone(), e.text.clone()))
        .collect()
}

/// Item name (lowercase) → Divine value of one unit from the exchange valuation (24h, this
/// league). Several metas can share a name: the most-traded one wins.
pub fn exchange_values(conn: &Connection, league: &str) -> Result<HashMap<String, f64>> {
    let Some(l) = crate::db::league_id(conn, league)? else {
        return Ok(HashMap::new());
    };
    let Some(latest) = crate::query::latest_hour(conn, l)? else {
        return Ok(HashMap::new());
    };
    let vals = crate::query::values_24h(conn, l, latest)?;
    let mut by_name: HashMap<String, (f64, f64)> = HashMap::new();
    for (id, name) in crate::query::names(conn)? {
        if let Some(v) = vals.get(&id) {
            let e = by_name.entry(name.to_lowercase()).or_insert((v.value, v.vol_base));
            if v.vol_base > e.1 {
                *e = (v.value, v.vol_base);
            }
        }
    }
    Ok(by_name.into_iter().map(|(k, v)| (k, v.0)).collect())
}

/// Exchange id → Divine value of one unit, matching the static data's names to the exchange
/// valuation. Ids whose name has no exchange value are left out.
pub fn currency_div(conn: &Connection, league: &str, names: &HashMap<String, String>) -> Result<HashMap<String, f64>> {
    let by_name = exchange_values(conn, league)?;
    Ok(names
        .iter()
        .filter_map(|(id, n)| by_name.get(&n.to_lowercase()).map(|v| (id.clone(), *v)))
        .collect())
}
