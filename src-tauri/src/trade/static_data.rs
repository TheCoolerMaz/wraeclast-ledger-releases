//! Static trade data (`/api/trade2/data/{items,static,stats,filters}`), cached on disk next to the
//! database (`<data dir>/trade/<kind>.json`) and refreshed at most weekly, only when the user
//! asks (a button / CLI command). The file's mtime is its fetch time.

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::time::{Duration, SystemTime};

pub const REFRESH: Duration = Duration::from_secs(7 * 86_400);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    /// Item names / base types (EE `TradeData.ts` loadItemData), for autocomplete.
    Items,
    /// Exchange ids (`divine`, `exalted`, …) and their names: listing prices use these ids,
    /// so this converts them to names and Divine values.
    Static,
    /// Stat ids and texts (EE loadStatData): the price check maps pasted mod lines to them.
    Stats,
    /// Non-stat filter definitions (type / equipment / requirement / endgame / misc / trade
    /// groups): the Trade tab's left panel is rendered from them (`trade::filters`).
    Filters,
}

impl Kind {
    pub const ALL: [Kind; 4] = [Kind::Items, Kind::Static, Kind::Stats, Kind::Filters];
    pub fn name(self) -> &'static str {
        match self {
            Kind::Items => "items",
            Kind::Static => "static",
            Kind::Stats => "stats",
            Kind::Filters => "filters",
        }
    }
    pub fn parse(s: &str) -> Option<Self> {
        Kind::ALL.into_iter().find(|k| k.name() == s)
    }
}

pub fn dir() -> PathBuf {
    crate::data_dir("trade")
}

pub fn path(k: Kind) -> PathBuf {
    dir().join(format!("{}.json", k.name()))
}

/// Seconds since the cached file was written; None if missing.
pub fn age(k: Kind) -> Option<Duration> {
    let m = std::fs::metadata(path(k)).ok()?.modified().ok()?;
    Some(SystemTime::now().duration_since(m).unwrap_or_default())
}

pub fn is_fresh(k: Kind) -> bool {
    age(k).is_some_and(|a| a < REFRESH)
}

pub fn load_raw(k: Kind) -> Option<String> {
    std::fs::read_to_string(path(k)).ok()
}

impl Kind {
    /// The least a real answer holds (`check`): entries for items / static / stats, groups for
    /// filters. A typical answer: 3,901 items, 798 static, 8,317 stats, 7 filter groups.
    pub fn min_count(self) -> usize {
        match self {
            Kind::Items => 1000,
            Kind::Static => 200,
            Kind::Stats => 2000,
            Kind::Filters => 3,
        }
    }
}

/// Entries (groups for filters) in an answer, or why it isn't the expected shape. A patch-day
/// answer that is a stub or a new layout is refused here instead of replacing the cached copy.
pub fn check(k: Kind, body: &str) -> Result<usize> {
    let v: serde_json::Value = serde_json::from_str(body).context("static data is not JSON")?;
    let groups = v
        .get("result")
        .and_then(|r| r.as_array())
        .context("static data has no result array")?;
    let n = match k {
        Kind::Filters => groups.len(),
        _ => groups
            .iter()
            .map(|g| g.get("entries").and_then(|e| e.as_array()).map_or(0, |e| e.len()))
            .sum(),
    };
    anyhow::ensure!(
        n >= k.min_count(),
        "{} data has only {n} {} (expected {}+), not cached",
        k.name(),
        if k == Kind::Filters { "groups" } else { "entries" },
        k.min_count()
    );
    Ok(n)
}

pub fn save(k: Kind, body: &str) -> Result<()> {
    // Refuse to cache something that isn't the expected shape.
    check(k, body)?;
    let d = dir();
    std::fs::create_dir_all(&d)?;
    let tmp = d.join(format!(".{}.tmp", k.name()));
    std::fs::write(&tmp, body)?;
    std::fs::rename(&tmp, path(k))?;
    Ok(())
}

#[derive(Deserialize)]
struct Groups<E> {
    result: Vec<Group<E>>,
}
#[derive(Deserialize)]
struct Group<E> {
    #[serde(default)]
    id: String,
    #[serde(default)]
    label: Option<String>,
    #[serde(default = "Vec::new")]
    entries: Vec<E>,
}

#[derive(Deserialize)]
struct RawItem {
    #[serde(rename = "type", default)]
    type_: String,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    name: Option<String>,
}

#[derive(Deserialize)]
struct RawStatic {
    id: String,
    #[serde(default)]
    text: String,
    #[serde(default)]
    image: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct ItemEntry {
    /// What the user types/sees: "Astramentis Stellar Amulet" or "Divine Orb".
    pub text: String,
    pub name: Option<String>,
    #[serde(rename = "type")]
    pub type_: String,
    /// Group label, e.g. "Accessories", "Currency".
    pub group: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct StaticEntry {
    /// Exchange id, e.g. "divine".
    pub id: String,
    pub text: String,
    pub group: String,
    /// The icon's path on GGG's CDN ("/gen/image/…png").
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
}

pub fn parse_items(body: &str) -> Result<Vec<ItemEntry>> {
    let g: Groups<RawItem> = serde_json::from_str(body).context("decode data/items")?;
    let mut out = Vec::new();
    for grp in g.result {
        let group = grp.label.unwrap_or(grp.id);
        for e in grp.entries {
            if e.type_.is_empty() {
                continue;
            }
            let text = e.text.clone().unwrap_or_else(|| match &e.name {
                Some(n) => format!("{n} {}", e.type_),
                None => e.type_.clone(),
            });
            out.push(ItemEntry {
                text,
                name: e.name.filter(|n| !n.is_empty()),
                type_: e.type_,
                group: group.clone(),
            });
        }
    }
    Ok(out)
}

pub fn parse_static(body: &str) -> Result<Vec<StaticEntry>> {
    let g: Groups<RawStatic> = serde_json::from_str(body).context("decode data/static")?;
    let mut out = Vec::new();
    for grp in g.result {
        let group = grp.label.unwrap_or(grp.id);
        for e in grp.entries {
            // "sep" entries are section headings ("Uncut Support Gems"), not items.
            if !e.id.is_empty() && e.id != "sep" && !e.text.is_empty() {
                out.push(StaticEntry {
                    id: e.id,
                    text: e.text,
                    group: group.clone(),
                    image: e.image.filter(|x| !x.is_empty()),
                });
            }
        }
    }
    Ok(out)
}

/// The cached static data parsed, kept while the file's mtime is unchanged (every trade fetch and
/// icon lookup reads the ~184 KB file). Empty when it isn't downloaded.
pub fn static_entries() -> std::sync::Arc<Vec<StaticEntry>> {
    type Kept = Option<(std::time::SystemTime, std::sync::Arc<Vec<StaticEntry>>)>;
    static KEPT: std::sync::Mutex<Kept> = std::sync::Mutex::new(None);
    let Ok(mtime) = std::fs::metadata(path(Kind::Static)).and_then(|m| m.modified()) else {
        return Default::default();
    };
    let mut kept = KEPT.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((t, v)) = kept.as_ref()
        && *t == mtime
    {
        return v.clone();
    }
    let v = std::sync::Arc::new(
        load_raw(Kind::Static)
            .and_then(|b| parse_static(&b).ok())
            .unwrap_or_default(),
    );
    *kept = Some((mtime, v.clone()));
    v
}

/// Exchange items' icons (name → https://web.poecdn.com…) from the cached static data (no request;
/// empty when it hasn't been downloaded). The Craft tab's currency icons; the webview loads them
/// from GGG's CDN like trade listing icons.
pub fn icons() -> std::collections::HashMap<String, String> {
    Some(static_entries())
        .map(|v| {
            v.iter()
                .cloned()
                .filter_map(|e| {
                    e.image.map(|i| {
                        (
                            e.text,
                            if i.starts_with("http") {
                                i
                            } else {
                                format!("https://web.poecdn.com{i}")
                            },
                        )
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Turns what the user typed into (name, type): a unique's name or full text → its name and
/// base; a base type → type only; "<name> <base>" where the base is a known unique base (a
/// unique newer than the cached list) → that name and base; anything else is sent as a base type.
pub fn resolve(text: &str, items: &[ItemEntry]) -> (Option<String>, Option<String>) {
    let t = text.trim();
    let eq = |a: &str| a.eq_ignore_ascii_case(t);
    if let Some(e) = items
        .iter()
        .find(|e| e.name.as_deref().is_some_and(eq) || (e.name.is_some() && eq(&e.text)))
    {
        return (e.name.clone(), Some(e.type_.clone()));
    }
    if let Some(e) = items.iter().find(|e| e.name.is_none() && (eq(&e.type_) || eq(&e.text))) {
        return (None, Some(e.type_.clone()));
    }
    let lower = t.to_lowercase();
    if let Some(e) = items
        .iter()
        .filter(|e| {
            e.name.is_some()
                && t.len() > e.type_.len()
                && t.is_char_boundary(t.len() - e.type_.len())
                && lower.ends_with(&format!(" {}", e.type_.to_lowercase()))
        })
        .max_by_key(|e| e.type_.len())
    {
        let name = t[..t.len() - e.type_.len()].trim();
        return (Some(name.to_string()), Some(e.type_.clone()));
    }
    (None, Some(t.to_string()))
}
