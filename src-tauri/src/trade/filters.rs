//! The Trade tab's filters: the site's own filter definitions (`/api/trade2/data/filters`), the
//! **one filter state** that the left panel edits, a name search starts from and a pasted item
//! fills in (`price_check`), and the search body built from it ([`body`], the only place a
//! search query is built).
//!
//! Request shape (EE `pathofexile-trade.ts` `TradeRequest`, checked live):
//! `{query: {status: {option}, name?, type?, stats: [{type, value?, filters: [{id, value?}]}],
//! filters: {<group id>: {filters: {<filter id>: {min?, max?} | {option} | {input}}}}},
//! sort: {price: "asc"}}`. The definition's group ids are the request's keys as they are
//! (`type_filters`, `equipment_filters`, `req_filters`, `map_filters`, `misc_filters`,
//! `trade_filters`); `status_filters` holds the status options.

use super::price_check::StatRow;
use super::static_data::{ItemEntry, resolve};
use super::types::SearchStatus;
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;

// ---- Definitions (data/filters) ----

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct OptionDef {
    /// None = the site's "Any" (nothing sent).
    pub id: Option<String>,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct FilterDef {
    pub id: String,
    pub text: String,
    pub tip: Option<String>,
    /// Takes min / max.
    pub min_max: bool,
    /// Dropdown options (may come together with min/max, e.g. the price filter's currency).
    pub options: Vec<OptionDef>,
    /// Free-text input (sent as `{input}`): its placeholder.
    pub input: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct GroupDef {
    /// Request key, e.g. "equipment_filters".
    pub id: String,
    pub title: String,
    pub filters: Vec<FilterDef>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct FilterDefs {
    /// `status_filters.status` options (id, label).
    pub statuses: Vec<OptionDef>,
    /// Titled groups in the site's order (Type, Equipment, Requirements, Endgame, Misc, Trade).
    pub groups: Vec<GroupDef>,
}

#[derive(Deserialize)]
struct RawDefs {
    result: Vec<RawGroup>,
}
#[derive(Deserialize)]
struct RawGroup {
    id: String,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    filters: Vec<RawFilter>,
}
#[derive(Deserialize)]
struct RawFilter {
    id: String,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    tip: Option<String>,
    #[serde(default, rename = "minMax")]
    min_max: bool,
    #[serde(default)]
    option: Option<RawOptions>,
    #[serde(default)]
    input: Option<RawInput>,
}
#[derive(Deserialize)]
struct RawOptions {
    #[serde(default)]
    options: Vec<RawOption>,
}
#[derive(Deserialize)]
struct RawOption {
    #[serde(default)]
    id: Option<Value>,
    #[serde(default)]
    text: String,
}
#[derive(Deserialize)]
struct RawInput {
    #[serde(default)]
    placeholder: Option<String>,
}

pub fn parse_defs(body: &str) -> Result<FilterDefs> {
    let raw: RawDefs = serde_json::from_str(body).context("decode data/filters")?;
    let mut out = FilterDefs::default();
    let opts = |o: Option<RawOptions>| -> Vec<OptionDef> {
        o.map(|o| o.options)
            .unwrap_or_default()
            .into_iter()
            .map(|x| OptionDef {
                id: match x.id {
                    Some(Value::String(s)) => Some(s),
                    Some(Value::Number(n)) => Some(n.to_string()),
                    Some(Value::Bool(b)) => Some(b.to_string()),
                    _ => None,
                },
                text: x.text,
            })
            .collect()
    };
    for g in raw.result {
        if g.id == "status_filters" {
            if let Some(f) = g.filters.into_iter().find(|f| f.id == "status") {
                out.statuses = opts(f.option);
            }
            continue;
        }
        let Some(title) = g.title else { continue };
        let filters = g
            .filters
            .into_iter()
            .map(|f| FilterDef {
                text: f.text.unwrap_or_else(|| f.id.clone()),
                id: f.id,
                tip: f.tip,
                min_max: f.min_max,
                options: opts(f.option),
                input: f.input.map(|i| i.placeholder.unwrap_or_default()),
            })
            .collect();
        out.groups.push(GroupDef {
            id: g.id,
            title,
            filters,
        });
    }
    anyhow::ensure!(!out.groups.is_empty(), "filter data has no groups");
    Ok(out)
}

// ---- State ----

/// One non-stat filter's value. Sent only when `enabled` and it holds something.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct FilterValue {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub min: Option<f64>,
    #[serde(default)]
    pub max: Option<f64>,
    /// Dropdown choice (option id).
    #[serde(default)]
    pub option: Option<String>,
    /// Free text (`{input}`), e.g. seller account.
    #[serde(default)]
    pub input: Option<String>,
    /// Hint from the paste ("now 172.3, at Q20"); never sent.
    #[serde(default)]
    pub note: Option<String>,
}

impl FilterValue {
    pub fn has_value(&self) -> bool {
        self.min.is_some()
            || self.max.is_some()
            || self.option.is_some()
            || self.input.as_deref().is_some_and(|s| !s.trim().is_empty())
    }
    pub fn active(&self) -> bool {
        self.enabled && self.has_value()
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct GroupState {
    /// Unticked group = none of its filters are sent.
    #[serde(default = "yes")]
    pub enabled: bool,
    #[serde(default)]
    pub filters: BTreeMap<String, FilterValue>,
}

impl Default for GroupState {
    fn default() -> Self {
        GroupState {
            enabled: true,
            filters: BTreeMap::new(),
        }
    }
}

fn yes() -> bool {
    true
}

/// Stat group types of the trade site's stat filters. EE sends `and` / `count` / `not` (and
/// declares `if`); `weight` is the site's "Weighted Sum" (refused for anonymous searches as too
/// complex).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StatGroupType {
    /// Every filter must match, each within its own min/max.
    #[default]
    And,
    /// None of the filters may match (their min/max narrow what counts as a match).
    Not,
    /// Filters only apply to items that have the stat; items without it still match.
    If,
    /// At least `min` (at most `max`) of the filters must match.
    Count,
    /// Sum of (stat value × weight) over the filters must be within the group's min/max.
    Weight,
}

impl StatGroupType {
    pub const ALL: [StatGroupType; 5] = [
        StatGroupType::And,
        StatGroupType::Not,
        StatGroupType::If,
        StatGroupType::Count,
        StatGroupType::Weight,
    ];
    pub fn name(self) -> &'static str {
        match self {
            StatGroupType::And => "and",
            StatGroupType::Not => "not",
            StatGroupType::If => "if",
            StatGroupType::Count => "count",
            StatGroupType::Weight => "weight",
        }
    }
    /// The group itself takes min/max (count of matches, weighted sum).
    pub fn has_group_range(self) -> bool {
        matches!(self, StatGroupType::Count | StatGroupType::Weight)
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct StatGroup {
    #[serde(rename = "type", default)]
    pub kind: StatGroupType,
    #[serde(default = "yes")]
    pub enabled: bool,
    /// Count / weighted-sum bounds (other types ignore them).
    #[serde(default)]
    pub min: Option<f64>,
    #[serde(default)]
    pub max: Option<f64>,
    /// Count groups: `min` follows the ticked rows (ticked − 1, at least 1) until the user edits
    /// it; after that the user's value stays, clamped to the ticked count (the UI applies both).
    #[serde(default)]
    pub auto_min: bool,
    /// Stat rows; rows without ids are unmatched pasted lines (shown, never sent).
    #[serde(default)]
    pub rows: Vec<StatRow>,
    /// Why the price check added this group (shown above it), e.g. a skill-level total.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

impl Default for StatGroup {
    fn default() -> Self {
        StatGroup {
            kind: StatGroupType::And,
            enabled: true,
            min: None,
            max: None,
            auto_min: false,
            rows: Vec::new(),
            note: None,
        }
    }
}

impl StatGroup {
    /// Ticked rows that can be sent (matched).
    pub fn ticked(&self) -> usize {
        self.rows.iter().filter(|r| r.enabled && !r.ids.is_empty()).count()
    }

    /// Ticked mods: ticked rows, the lines of one hybrid mod counted once.
    pub fn ticked_mods(&self) -> usize {
        let mut seen = std::collections::HashSet::new();
        self.rows
            .iter()
            .filter(|r| r.enabled && !r.ids.is_empty())
            .filter(|r| r.hybrid.is_none_or(|h| seen.insert(h)))
            .count()
    }

    /// Ticked lines beyond the first of their hybrid mod (sent as "if present" in a count group).
    pub fn hybrid_extra(&self) -> usize {
        self.ticked() - self.ticked_mods()
    }

    /// The default count minimum for `mods` ticked mods: all but one from
    /// three mods up, all of them below that. Mirrors `followCount` in src/tabs/trade/TradeFilters.tsx.
    pub fn auto_count_min(mods: usize) -> f64 {
        (if mods >= 3 { mods - 1 } else { mods }) as f64
    }

    /// A count group whose minimum is every ticked mod (e.g. one ticked row, "at least 1"):
    /// the same search as plain requirements, so it is sent as "and".
    pub fn count_is_all(&self) -> bool {
        let n = self.ticked_mods() as f64;
        self.kind == StatGroupType::Count && n >= 1.0 && self.min == Some(n) && self.max.is_none_or(|m| m >= n)
    }

    /// What the group asks for in words, for count groups ("at least 4 of these 5"); None for
    /// other types.
    pub fn count_text(&self) -> Option<String> {
        if self.kind != StatGroupType::Count {
            return None;
        }
        let n = self.ticked_mods();
        let at_most = self
            .max
            .map(|m| format!(", at most {}", fmt_num(m)))
            .unwrap_or_default();
        let extra = self.hybrid_extra();
        let hybrid = if extra > 0 && !self.count_is_all() {
            format!(
                " ({extra} more hybrid line{} if present)",
                if extra == 1 { "" } else { "s" }
            )
        } else {
            String::new()
        };
        let mods = if extra > 0 { "mods" } else { "ticked" };
        Some(match self.min {
            _ if n == 0 => "no stat ticked: not sent".into(),
            _ if self.count_is_all() && n == 1 => {
                format!("the 1 ticked {} is required", if extra > 0 { "mod" } else { "stat" })
            }
            _ if self.count_is_all() => format!("all {n} {mods} are required"),
            Some(m) => format!("at least {} of these {n} {mods}{at_most}{hybrid}", fmt_num(m)),
            None if self.max.is_some() => format!("at most {} of these {n}{hybrid}", fmt_num(self.max.unwrap())),
            None => format!("any number of these {n} (no minimum){hybrid}"),
        })
    }
}

/// Everything a search is built from.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct FilterState {
    #[serde(default)]
    pub status: SearchStatus,
    /// The search box: unique name (+ base), base type, or empty (filters only).
    #[serde(default)]
    pub term: String,
    /// Group id (`type_filters`, …) → state.
    #[serde(default)]
    pub groups: BTreeMap<String, GroupState>,
    #[serde(default)]
    pub stats: Vec<StatGroup>,
}

impl Default for FilterState {
    /// Instant buyout, listings collapsed per seller (EE `collapseListings: "api"`), one empty
    /// "and" stat group. What Clear resets to.
    fn default() -> Self {
        let mut s = FilterState {
            status: SearchStatus::Securable,
            term: String::new(),
            groups: BTreeMap::new(),
            stats: vec![StatGroup::default()],
        };
        s.set(
            "trade_filters",
            "collapse",
            FilterValue {
                enabled: true,
                option: Some("true".into()),
                ..Default::default()
            },
        );
        s
    }
}

impl FilterState {
    /// Name search from the search box (+ optional category), as the CLI's `trade-search`.
    pub fn for_name(term: &str, category: Option<&str>, status: SearchStatus) -> Self {
        let mut s = FilterState {
            status,
            term: term.trim().to_string(),
            ..Default::default()
        };
        if let Some(c) = category.filter(|c| !c.is_empty()) {
            s.set(
                "type_filters",
                "category",
                FilterValue {
                    enabled: true,
                    option: Some(c.into()),
                    ..Default::default()
                },
            );
        }
        s
    }

    pub fn set(&mut self, group: &str, field: &str, v: FilterValue) {
        self.groups
            .entry(group.to_string())
            .or_default()
            .filters
            .insert(field.to_string(), v);
    }

    pub fn get(&self, group: &str, field: &str) -> Option<&FilterValue> {
        self.groups.get(group)?.filters.get(field)
    }

    /// First filter with this id in any group (tests / CLI).
    pub fn find(&self, field: &str) -> Option<&FilterValue> {
        self.groups.values().find_map(|g| g.filters.get(field))
    }

    pub fn rows(&self) -> impl Iterator<Item = &StatRow> {
        self.stats.iter().flat_map(|g| g.rows.iter())
    }

    /// Something to search for: a term, an active filter or an enabled stat row.
    /// An enabled weighted-sum group with a ticked row: the site refuses it anonymously ("Query is too
    /// complex"), so it's only for the signed-in Trade site ↗ link.
    pub fn has_weighted_sum(&self) -> bool {
        self.stats.iter().any(|g| {
            g.enabled && g.kind == StatGroupType::Weight && g.rows.iter().any(|r| r.enabled && !r.ids.is_empty())
        })
    }

    pub fn is_searchable(&self) -> bool {
        !self.term.trim().is_empty()
            || self.groups.iter().any(|(id, g)| {
                g.enabled
                    && g.filters
                        .iter()
                        .any(|(f, v)| v.active() && !(id == "trade_filters" && f == "collapse"))
            })
            || self
                .stats
                .iter()
                .any(|g| g.enabled && g.rows.iter().any(|r| r.enabled && !r.ids.is_empty()))
    }
}

fn range(min: Option<f64>, max: Option<f64>) -> Map<String, Value> {
    let mut o = Map::new();
    if let Some(v) = min {
        o.insert("min".into(), json!(v));
    }
    if let Some(v) = max {
        o.insert("max".into(), json!(v));
    }
    o
}

/// One stat row → trade filters (one per id). Rows keep bounds in the item's terms; a negated
/// row ("48% reduced X" matched as "#% increased X") goes out as `max = −min`.
fn row_filters(r: &StatRow, weight: bool) -> Vec<Value> {
    let mut value = Map::new();
    if !r.option {
        let (lo, hi) = if r.negated {
            (r.max.map(|v| -v), r.min.map(|v| -v))
        } else {
            (r.min, r.max)
        };
        value = range(lo, hi);
    }
    if weight {
        value.insert("weight".into(), json!(r.weight.unwrap_or(1.0)));
    }
    r.ids
        .iter()
        .map(|id| {
            if value.is_empty() {
                json!({ "id": id })
            } else {
                json!({ "id": id, "value": value })
            }
        })
        .collect()
}

/// Filters on one stat id merged into one at the sum of their minimums (the site compares an item's
/// total of a stat, so two mods giving it would be two filters one big roll meets: a chest's +160
/// life and a hybrid's +30 life would search "life ≥ 150" and "life ≥ 26" in one count group, and one
/// life roll of 176 would count twice). Returns the filters and how many were folded away.
fn merge_same_id(filters: Vec<Value>) -> (Vec<Value>, usize) {
    let mut out: Vec<Value> = Vec::new();
    let mut folded = 0;
    for f in filters {
        let id = f.get("id").and_then(Value::as_str).map(str::to_string);
        let min = f.get("value").and_then(|v| v.get("min")).and_then(Value::as_f64);
        let plain = f
            .get("value")
            .and_then(Value::as_object)
            .is_some_and(|v| v.keys().all(|k| k == "min"));
        if let (Some(id), Some(min), true) = (id.as_deref(), min, plain)
            && let Some(prev) = out.iter_mut().find(|p| {
                p.get("id").and_then(Value::as_str) == Some(id)
                    && p.get("value")
                        .and_then(Value::as_object)
                        .is_some_and(|v| v.keys().all(|k| k == "min"))
            })
        {
            let sum = prev["value"]["min"].as_f64().unwrap_or(0.0) + min;
            prev["value"]["min"] = json!(sum);
            folded += 1;
            continue;
        }
        out.push(f);
    }
    (out, folded)
}

/// The search body for a filter state (the only place a search query is built). `items` = the
/// trade item list, for reading the search box (unique name → name + base, else base type).
pub fn body(s: &FilterState, items: &[ItemEntry]) -> Value {
    let mut query = json!({ "status": { "option": s.status } });
    let term = s.term.trim();
    if !term.is_empty() {
        let (name, type_) = resolve(term, items);
        if let Some(n) = name {
            query["name"] = json!(n);
        }
        if let Some(t) = type_ {
            query["type"] = json!(t);
        }
    }

    let mut stats: Vec<Value> = Vec::new();
    // Index of the first "and" group sent: later "and" rows join it (one leading "and", as EE).
    let mut and_ix: Option<usize> = None;
    for g in s.stats.iter().filter(|g| g.enabled) {
        let rows: Vec<&StatRow> = g.rows.iter().filter(|r| r.enabled && !r.ids.is_empty()).collect();
        // A count group that needs every ticked row is plain requirements (one row: "at least 1
        // of 1"); a multi-id row matches at most one of its ids, so "all rows" = "and".
        let kind = if g.count_is_all() { StatGroupType::And } else { g.kind };
        match kind {
            StatGroupType::And => {
                // A text shared by several ids (EE: multi-id stat) can't be an "and" of them:
                // it becomes its own "count ≥ 1" group.
                let (single, multi): (Vec<&StatRow>, Vec<&StatRow>) = rows.into_iter().partition(|r| r.ids.len() == 1);
                let filters: Vec<Value> = single.iter().flat_map(|r| row_filters(r, false)).collect();
                match and_ix {
                    Some(i) => stats[i]["filters"].as_array_mut().unwrap().extend(filters),
                    None => {
                        and_ix = Some(stats.len());
                        stats.push(json!({ "type": "and", "filters": filters }));
                    }
                }
                for r in multi {
                    stats.push(json!({ "type": "count", "value": { "min": 1 }, "filters": row_filters(r, false) }));
                }
            }
            k => {
                // Count groups count matching filters, not mods: a hybrid mod's first ticked line
                // counts, its other lines go to an "if" group (bounded when an item has the stat,
                // never counted), so the mod counts once.
                let (counted, extra): (Vec<&StatRow>, Vec<&StatRow>) = if k == StatGroupType::Count {
                    let mut seen = std::collections::HashSet::new();
                    rows.into_iter().partition(|r| r.hybrid.is_none_or(|h| seen.insert(h)))
                } else {
                    (rows, Vec::new())
                };
                let filters: Vec<Value> = counted
                    .iter()
                    .flat_map(|r| row_filters(r, k == StatGroupType::Weight))
                    .collect();
                // Same-stat lines in a count group: one filter at their total, counted once, so the
                // group needs one fewer per line folded in (at least 1).
                let (filters, folded) = if k == StatGroupType::Count {
                    merge_same_id(filters)
                } else {
                    (filters, 0)
                };
                if filters.is_empty() {
                    continue;
                }
                let mut grp = json!({ "type": k.name(), "filters": filters });
                let v = range(
                    g.min.map(|m| if folded > 0 { (m - folded as f64).max(1.0) } else { m }),
                    g.max.map(|m| m - folded as f64),
                );
                if k.has_group_range() && !v.is_empty() {
                    grp["value"] = Value::Object(v);
                }
                stats.push(grp);
                if !extra.is_empty() {
                    stats.push(json!({ "type": "if", "filters": extra.iter().flat_map(|r| row_filters(r, false)).collect::<Vec<_>>() }));
                }
            }
        }
    }
    // The leading "and": same-stat requirements as one at their total (each alone was met by one roll).
    if let Some(i) = and_ix {
        let fs = std::mem::take(stats[i]["filters"].as_array_mut().unwrap());
        stats[i]["filters"] = json!(merge_same_id(fs).0);
    }
    if stats.is_empty() {
        stats.push(json!({ "type": "and", "filters": [] }));
    }
    query["stats"] = json!(stats);

    let mut filters = Map::new();
    for (gid, g) in s.groups.iter().filter(|(_, g)| g.enabled) {
        let mut fs = Map::new();
        for (fid, v) in g.filters.iter().filter(|(_, v)| v.active()) {
            let mut o = range(v.min, v.max);
            if let Some(opt) = &v.option {
                o.insert("option".into(), json!(opt));
            }
            if let Some(t) = v.input.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
                o.insert("input".into(), json!(t));
            }
            fs.insert(fid.clone(), Value::Object(o));
        }
        if !fs.is_empty() {
            filters.insert(gid.clone(), json!({ "filters": fs }));
        }
    }
    query["filters"] = Value::Object(filters);
    json!({ "query": query, "sort": { "price": "asc" } })
}

fn fmt_num(v: f64) -> String {
    if v.fract() == 0.0 {
        format!("{v:.0}")
    } else {
        format!("{v:.2}")
            .trim_end_matches('0')
            .trim_end_matches('.')
            .to_string()
    }
}

fn range_text(min: Option<f64>, max: Option<f64>) -> String {
    match (min, max) {
        (Some(a), Some(b)) => format!("{}–{}", fmt_num(a), fmt_num(b)),
        (Some(a), None) => format!("≥{}", fmt_num(a)),
        (None, Some(b)) => format!("≤{}", fmt_num(b)),
        _ => String::new(),
    }
}

/// Short human summary of what a state searches (UI header / CLI).
pub fn describe(s: &FilterState) -> String {
    let mut parts = Vec::new();
    if !s.term.trim().is_empty() {
        parts.push(s.term.trim().to_string());
    }
    for (gid, g) in s.groups.iter().filter(|(_, g)| g.enabled) {
        for (fid, v) in g.filters.iter().filter(|(_, v)| v.active()) {
            if gid == "trade_filters" && fid == "collapse" {
                continue;
            }
            let val = match (&v.option, v.min, v.max) {
                (Some(o), _, _) => o.clone(),
                (None, Some(a), Some(b)) if a == b => fmt_num(a),
                (None, Some(a), Some(b)) => format!("{}–{}", fmt_num(a), fmt_num(b)),
                (None, Some(a), None) => format!("≥{}", fmt_num(a)),
                (None, None, Some(b)) => format!("≤{}", fmt_num(b)),
                _ => v.input.clone().unwrap_or_default(),
            };
            parts.push(format!("{fid} {val}"));
        }
    }
    let plural = |n: usize| if n == 1 { "" } else { "s" };
    let required: usize = s
        .stats
        .iter()
        .filter(|g| g.enabled && (g.kind == StatGroupType::And || g.count_is_all()))
        .map(StatGroup::ticked)
        .sum();
    let hybrid_if: usize = s
        .stats
        .iter()
        .filter(|g| g.enabled && g.kind == StatGroupType::Count && !g.count_is_all())
        .map(StatGroup::hybrid_extra)
        .sum();
    if required > 0 {
        parts.push(format!("{required} required stat{}", plural(required)));
    }
    for g in s
        .stats
        .iter()
        .filter(|g| g.enabled && g.kind != StatGroupType::And && !g.count_is_all())
    {
        let n = if g.kind == StatGroupType::Count {
            g.ticked_mods()
        } else {
            g.ticked()
        };
        if n == 0 {
            continue;
        }
        parts.push(match g.kind {
            StatGroupType::Count => {
                let what = if g.hybrid_extra() > 0 { "mods" } else { "stats" };
                match (g.min, g.max) {
                    (Some(m), None) => format!("at least {} of {n} {what}", fmt_num(m)),
                    (Some(m), Some(x)) => format!("{}–{} of {n} {what}", fmt_num(m), fmt_num(x)),
                    (None, Some(x)) => format!("at most {} of {n} {what}", fmt_num(x)),
                    (None, None) => format!("count of {n} {what}"),
                }
            }
            StatGroupType::Not => format!("none of {n} stat{}", plural(n)),
            StatGroupType::If => format!("{n} stat{} if present", plural(n)),
            _ => format!("weighted sum of {n} stats {}", range_text(g.min, g.max)),
        });
    }
    if hybrid_if > 0 {
        parts.push(format!("{hybrid_if} hybrid line{} if present", plural(hybrid_if)));
    }
    if parts.is_empty() {
        "everything".into()
    } else {
        parts.join(", ")
    }
}
