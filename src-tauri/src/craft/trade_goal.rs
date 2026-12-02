//! A trade search as the crafting solver's goal: a trade-site link that carries its query
//! (`/trade2/search/poe2/{league}?q={JSON}`, the form "Trade site ↗" opens, or a short link whose id
//! is the gzipped query) or the query JSON itself → the base, the item level and target mods ("this
//! tier or better", "at least N of these"). Offline: the query is in the link, the stat ids are read
//! against the cached `stats.json`, the mods against the poe2db pools. A search id that doesn't
//! decode to a query is refused: looking it up would be a request to an undocumented endpoint the
//! app doesn't make.
//!
//! What a search asks and what the solver can aim for differ, so the reading is approximate and
//! says so:
//! - a stat filter → the pool mods with a line of that stat (a pure mod, the hybrids with it, both
//!   sides for a two-sided mod); several → "at least 1 of" them. The site adds a stat up over every
//!   mod that has it; a target has to reach the value on its own.
//! - a minimum → per mod the loosest tier whose range reaches it; a tier whose lowest roll is below
//!   it is noted ("needs a good roll": the solver doesn't track values).
//! - a count group → "at least N of" the mods its filters read as (a mod matching two filters
//!   counts once, two mods for one filter twice: noted).
//! - pseudo totals, implicits / enchants / runes, `not` / `if` / weighted groups, maximums and the
//!   non-stat filters (DPS, defences, requirements, quality, sockets …) aren't part of the goal:
//!   listed as left out.

use super::{Parsed, Pool, PoolMod};
use crate::trade::filters::FilterDefs;
use crate::trade::item::{ITEM_CLASSES, Section};
use crate::trade::stats::StatIndex;
use anyhow::{Context, Result, bail};
use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

/// Most targets a request takes, group members included (the solver's `MAX_TARGETS`).
pub const MAX_TARGETS: usize = 15;

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GoalTarget {
    pub text: String,
    pub affix: String,
    /// This tier number or better (1 = the highest).
    pub max_tier: u32,
    /// "At least `need` of" the targets sharing this id (the Solver panel's form).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub need: Option<u32>,
}

/// What one stat filter of the search became.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ReadLine {
    /// The filter as the site shows it, with its bounds ("# to maximum Life ≥ 100").
    pub filter: String,
    /// The mods it reads as, or why it's left out.
    pub became: String,
    /// Part of the goal.
    pub used: bool,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Goal {
    pub pool_id: String,
    /// The search's base type (None: it names none, pick one).
    pub base: Option<String>,
    /// The search's minimum item level.
    pub ilvl: Option<u32>,
    pub targets: Vec<GoalTarget>,
    /// The skill the search asks the base to grant, as the base's implicit line ("Grants Skill: Level 12
    /// Archmage"), where the base grants one of a list (Lament / Portent / Absent Amulets). Not a target
    /// (no currency changes it): what the base and the items are priced with.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub granted: Option<String>,
    pub read: Vec<ReadLine>,
    /// Non-stat filters and groups that aren't part of the goal.
    pub left_out: Vec<String>,
    pub notes: Vec<String>,
}

/// The query object of a link or JSON (`{"query": …}` or the query itself). A short link's id
/// (`…/trade2/search/poe2/<league>/<id>`) is the query itself, gzipped and base64url-encoded
/// ("H4sI…", checked on an id the search endpoint returned), so it's decoded here too: no
/// request either way.
pub fn query_of(input: &str) -> Result<Value> {
    let s = input.trim();
    anyhow::ensure!(!s.is_empty(), "paste a trade search link");
    let json = if s.starts_with('{') {
        s.to_string()
    } else if s.starts_with("H4sI") && !s.contains('/') {
        decode_id(s)?
    } else {
        let u = url::Url::parse(s).context("not a trade search link or its JSON")?;
        anyhow::ensure!(
            u.path().contains("/trade2/search"),
            "not a PoE2 trade search link (…/trade2/search/poe2/…)"
        );
        match u.query_pairs().find(|(k, _)| k == "q") {
            Some((_, q)) => q.into_owned(),
            None => {
                let segs: Vec<&str> = u
                    .path_segments()
                    .map(|p| p.filter(|x| !x.is_empty()).collect())
                    .unwrap_or_default();
                let at = segs.iter().position(|x| *x == "search").unwrap_or(0);
                // search / poe2 / <league> / <id>
                let Some(id) = segs.get(at + 3).filter(|_| segs.get(at + 1) == Some(&"poe2")) else {
                    bail!(
                        "that link has no search in it: open the search on the trade site and copy the address once it shows results"
                    )
                };
                decode_id(id)?
            }
        }
    };
    let v: Value = serde_json::from_str(&json).context("the search's JSON doesn't read")?;
    let q = v.get("query").cloned().unwrap_or(v);
    anyhow::ensure!(q.is_object(), "the search's JSON has no query");
    Ok(q)
}

/// A search id → its query JSON (base64url of gzip; a little over 1 MB of text at most).
fn decode_id(id: &str) -> Result<String> {
    use base64::Engine;
    use std::io::Read;
    let bad = || {
        anyhow::anyhow!(
            "that link's search id isn't one the app can read (it holds no query); open it on the trade site and use the app's own Trade site ↗ link, or paste the search's JSON"
        )
    };
    let raw = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(id.trim_end_matches('='))
        .map_err(|_| bad())?;
    let mut out = String::new();
    flate2::read::GzDecoder::new(&raw[..])
        .take(1 << 20)
        .read_to_string(&mut out)
        .map_err(|_| bad())?;
    Ok(out)
}

fn opt_str(v: Option<&Value>) -> Option<String> {
    let v = v?;
    v.as_str()
        .or_else(|| v.get("option").and_then(Value::as_str))
        .map(str::to_string)
        .filter(|s| !s.is_empty())
}
fn disabled(v: &Value) -> bool {
    v.get("disabled").and_then(Value::as_bool).unwrap_or(false)
}
fn num(v: Option<&Value>, k: &str) -> Option<f64> {
    v?.get(k)?.as_f64()
}
fn fmt_n(x: f64) -> String {
    if (x - x.round()).abs() < 1e-9 {
        format!("{}", x.round() as i64)
    } else {
        format!("{x:.2}").trim_end_matches('0').to_string()
    }
}
fn bounds(min: Option<f64>, max: Option<f64>) -> String {
    match (min, max) {
        (Some(a), Some(b)) => format!(" {}–{}", fmt_n(a), fmt_n(b)),
        (Some(a), None) => format!(" ≥ {}", fmt_n(a)),
        (None, Some(b)) => format!(" ≤ {}", fmt_n(b)),
        (None, None) => String::new(),
    }
}

fn category_of(p: &Pool) -> Option<&'static str> {
    ITEM_CLASSES
        .iter()
        .find(|(k, _)| *k == p.base.item_class)
        .map(|(_, v)| *v)
}

/// The pool and base for the search: its base type, else a pool of its category (the fallback
/// first), else the fallback.
fn pool_for<'a>(
    q: &Value,
    data: &'a Parsed,
    fallback: Option<&str>,
    notes: &mut Vec<String>,
) -> Result<(&'a Pool, Option<String>)> {
    if let Some(name) = opt_str(q.get("name")) {
        bail!("that's a search for the unique {name}: uniques can't be crafted");
    }
    let cat = q
        .pointer("/filters/type_filters/filters/category")
        .and_then(|c| opt_str(Some(c)));
    if let Some(t) = opt_str(q.get("type")) {
        let mut ids: Vec<&String> = data.pools.keys().collect();
        ids.sort();
        for id in ids {
            let p = &data.pools[id];
            if p.base.items.iter().any(|b| b.name == t) {
                return Ok((p, Some(t)));
            }
        }
        bail!("{t} isn't a base type the crafting data has");
    }
    let fb = fallback.and_then(|id| data.pools.get(id));
    if let Some(c) = cat
        .as_deref()
        .filter(|c| !c.starts_with("any") && !matches!(*c, "weapon" | "armour" | "accessory" | "jewel"))
    {
        if let Some(p) = fb.filter(|p| category_of(p) == Some(c)) {
            notes.push(format!(
                "The search names no base type: using {}, the base picked here. Pick another of its kind if you want.",
                p.base.name
            ));
            return Ok((p, None));
        }
        let mut of: Vec<&Pool> = data.pools.values().filter(|p| category_of(p) == Some(c)).collect();
        of.sort_by(|a, b| a.base.name.cmp(&b.base.name));
        let Some(p) = of.first() else {
            bail!("the search's item category ({c}) isn't one the crafting data has")
        };
        let others = if of.len() > 1 {
            format!(
                " (also {})",
                of[1..]
                    .iter()
                    .map(|p| p.base.name.as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            )
        } else {
            String::new()
        };
        notes.push(format!(
            "The search names no base type: using {}{others}. Pick the base type you want.",
            p.base.name
        ));
        return Ok((p, None));
    }
    let Some(p) = fb else {
        bail!("the search names no base type or item category: pick a base first")
    };
    notes.push(format!(
        "The search names no base type or item category: using {}, the base picked here.",
        p.base.name
    ));
    Ok((p, None))
}

/// A mod's lines (hybrids join theirs with ", "; a part without `#` belongs to the line before),
/// each with the indices of its `#` values.
fn lines(text: &str) -> Vec<(String, Vec<usize>)> {
    let mut parts: Vec<String> = Vec::new();
    for p in text.split(", ") {
        match parts.last_mut() {
            Some(last) if !p.contains('#') => {
                last.push_str(", ");
                last.push_str(p);
            }
            _ => parts.push(p.to_string()),
        }
    }
    let mut at = 0;
    parts
        .into_iter()
        .map(|l| {
            let n = l.matches('#').count();
            let r = (at..at + n).collect();
            at += n;
            (l, r)
        })
        .collect()
}

/// The number part of a stat id ("explicit.stat_123" → "stat_123"), what filters of different
/// groups (explicit / fractured / desecrated / crafted) share.
/// A "Grants Skill: Level # X" stat as one of the skills a base of the pool grants one of (the base the
/// search names, else any): (the skill's name, the base's implicit line).
fn granted_line(pool: &Pool, base: Option<&str>, stat_text: &str) -> Option<(String, String)> {
    let name = stat_text
        .strip_prefix("Grants Skill: ")?
        .trim_start_matches("Level # ")
        .trim();
    let of = |t: &str| {
        t.strip_prefix("Grants Skill: ").map(|r| {
            r.trim_start_matches("Level ")
                .trim_start_matches(|c: char| c.is_ascii_digit())
                .trim()
                .to_string()
        })
    };
    pool.base
        .items
        .iter()
        .filter(|b| base.is_none_or(|n| b.name == n))
        .find_map(|b| {
            let opts: Vec<&String> = b.implicits.iter().filter(|t| t.starts_with("Grants Skill:")).collect();
            if opts.len() < 2 {
                return None;
            }
            opts.into_iter()
                .find(|t| of(t).is_some_and(|n| n.eq_ignore_ascii_case(name)))
                .map(|t| (name.to_string(), t.clone()))
        })
}

fn stat_key(id: &str) -> &str {
    id.split_once('.').map_or(id, |(_, k)| k)
}

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
enum Src {
    Normal,
    Desecrated,
    Essence,
}

/// One line of one mod tier that reads as a trade stat.
struct Hit<'a> {
    m: &'a PoolMod,
    src: Src,
    /// The stat's value range on this tier (the mean for "Adds # to #"; negated lines flipped).
    lo: f64,
    hi: f64,
}

/// Every pool line read as trade stats: stat key → the tiers with that line.
fn stat_map<'a>(pool: &'a Pool, stats: &StatIndex) -> HashMap<String, Vec<Hit<'a>>> {
    let cat = category_of(pool).unwrap_or("");
    let kind = (
        cat.starts_with("weapon."),
        matches!(
            cat,
            "armour.chest"
                | "armour.boots"
                | "armour.gloves"
                | "armour.helmet"
                | "armour.shield"
                | "armour.buckler"
                | "armour.focus"
        ),
    );
    let mods = pool.mods.iter().map(|m| (m, Src::Normal));
    let des = pool.desecrated.iter().map(|m| (m, Src::Desecrated));
    let ess = pool.essences.iter().map(|e| (&e.m, Src::Essence));
    let mut out: HashMap<String, Vec<Hit>> = HashMap::new();
    let mut seen: HashMap<String, Option<crate::trade::stats::StatMatch>> = HashMap::new();
    for (m, src) in mods.chain(des).chain(ess) {
        if m.affix != "prefix" && m.affix != "suffix" {
            continue;
        }
        for (line, idx) in lines(&m.text) {
            let hit = seen
                .entry(line.clone())
                .or_insert_with(|| stats.match_on(&line.replace('#', "10"), Section::Explicit, kind))
                .clone();
            let Some(sm) = hit else { continue };
            let vals: Vec<[f64; 2]> = idx.iter().filter_map(|&i| m.ranges.get(i).copied()).collect();
            if vals.is_empty() {
                continue;
            }
            let (mut lo, mut hi) = if vals.len() == 2 || vals.len() == 4 {
                (
                    vals.iter().map(|r| r[0].min(r[1])).sum::<f64>() / vals.len() as f64,
                    vals.iter().map(|r| r[0].max(r[1])).sum::<f64>() / vals.len() as f64,
                )
            } else {
                (vals[0][0].min(vals[0][1]), vals[0][0].max(vals[0][1]))
            };
            if sm.negated {
                (lo, hi) = (-hi, -lo);
            }
            for id in &sm.ids {
                out.entry(stat_key(id).to_string())
                    .or_default()
                    .push(Hit { m, src, lo, hi });
            }
        }
    }
    out
}

/// A mod the goal may take for one filter: text, side, the loosest tier reaching the minimum.
#[derive(Clone, Debug, PartialEq)]
struct Cand {
    text: String,
    affix: String,
    max_tier: u32,
    /// The tier's range, for the reading.
    lo: f64,
    hi: f64,
    src: Src,
}

/// The mods a stat filter reads as, and notes on how well.
fn candidates(hits: &[Hit], srcs: &[Src], min: Option<f64>) -> Vec<Cand> {
    let mut by: HashMap<(&str, &str), Vec<&Hit>> = HashMap::new();
    let mut order: Vec<(&str, &str)> = Vec::new();
    for h in hits.iter().filter(|h| srcs.contains(&h.src)) {
        let k = (h.m.text.as_str(), h.m.affix.as_str());
        if !by.contains_key(&k) {
            order.push(k);
        }
        by.entry(k).or_default().push(h);
    }
    let mut out = Vec::new();
    for k in order {
        let mut tiers = by[&k].clone();
        // Loosest first: the highest tier number whose range reaches the minimum.
        tiers.sort_by(|a, b| b.m.tier.cmp(&a.m.tier));
        let Some(t) = tiers.iter().find(|h| min.is_none_or(|m| h.hi >= m - 1e-9)) else {
            continue;
        };
        if out.iter().any(|c: &Cand| c.text == k.0 && c.affix == k.1) {
            continue;
        }
        out.push(Cand {
            text: k.0.to_string(),
            affix: k.1.to_string(),
            max_tier: t.m.tier,
            lo: t.lo,
            hi: t.hi,
            src: t.src,
        });
    }
    // Pure mods (one line) before hybrids, then prefixes before suffixes.
    out.sort_by_key(|c| (lines(&c.text).len() > 1, c.affix != "prefix"));
    out
}

fn cand_text(c: &Cand, min: Option<f64>) -> String {
    let side = if c.affix == "prefix" { "P" } else { "S" };
    let src = match c.src {
        Src::Normal => "",
        Src::Desecrated => ", desecrated",
        Src::Essence => ", crafted",
    };
    let roll = match min {
        Some(m) if c.lo < m - 1e-9 => format!(" (rolls {}–{}: needs a good roll)", fmt_n(c.lo), fmt_n(c.hi)),
        _ => String::new(),
    };
    // A pure mod is the filter's own stat: side and tier say it; a hybrid names itself.
    let name = if lines(&c.text).len() > 1 {
        format!("{} ", c.text)
    } else {
        String::new()
    };
    format!("{name}{side} T{} or better{src}{roll}", c.max_tier)
}

/// One requirement of the goal: at least `need` of these mods.
struct Need {
    cands: Vec<Cand>,
    need: usize,
    label: String,
}

/// Reads a search (link or JSON) as a goal on the crafting data. `fallback` = the pool picked in
/// the Solver, used when the search names no base type.
pub fn read(
    input: &str,
    data: &Parsed,
    stats: &StatIndex,
    defs: Option<&FilterDefs>,
    fallback: Option<&str>,
) -> Result<Goal> {
    let q = query_of(input)?;
    let mut g = Goal::default();
    let (pool, base) = pool_for(&q, data, fallback, &mut g.notes)?;
    g.pool_id = pool.base.id.clone();
    g.base = base;
    let map = stat_map(pool, stats);
    let text_of = |id: &str| stats.by_id(id).map_or_else(|| id.to_string(), |e| e.text.clone());

    // Non-stat filters.
    if let Some(groups) = q.get("filters").and_then(Value::as_object) {
        for (gid, grp) in groups {
            if disabled(grp) || matches!(gid.as_str(), "trade_filters" | "status_filters") {
                continue;
            }
            let Some(fs) = grp.get("filters").and_then(Value::as_object) else {
                continue;
            };
            for (fid, f) in fs {
                if disabled(f) {
                    continue;
                }
                let opt = opt_str(Some(f));
                let (min, max) = (num(Some(f), "min"), num(Some(f), "max"));
                match (gid.as_str(), fid.as_str()) {
                    ("type_filters", "category") => continue,
                    ("type_filters", "ilvl") => {
                        if let Some(m) = min {
                            g.ilvl = Some(m.round().clamp(1.0, 100.0) as u32);
                        }
                        if max.is_some() {
                            g.left_out
                                .push(format!("Item level{}: only the minimum is used", bounds(None, max)));
                        }
                        continue;
                    }
                    ("type_filters", "rarity") if matches!(opt.as_deref(), Some("rare" | "nonunique") | None) => {
                        continue;
                    }
                    ("type_filters", "rarity")
                        if opt.as_deref() == Some("unique") || opt.as_deref() == Some("uniquefoil") =>
                    {
                        bail!("that's a search for uniques: they can't be crafted")
                    }
                    ("misc_filters", "corrupted" | "mirrored" | "sanctified" | "twice_corrupted" | "mutated")
                        if opt.as_deref() == Some("false") =>
                    {
                        continue;
                    }
                    _ => {}
                }
                if opt.is_none() && min.is_none() && max.is_none() && f.get("input").is_none() {
                    continue;
                }
                let name = defs
                    .and_then(|d| d.groups.iter().find(|x| x.id == *gid))
                    .and_then(|x| x.filters.iter().find(|y| y.id == *fid).map(|y| y.text.clone()))
                    .unwrap_or_else(|| fid.replace('_', " "));
                let val = match (&opt, f.get("input").and_then(Value::as_str)) {
                    (Some(o), _) => format!(
                        ": {}",
                        if o == "true" {
                            "yes"
                        } else if o == "false" {
                            "no"
                        } else {
                            o
                        }
                    ),
                    (None, Some(i)) => format!(": {i}"),
                    _ => bounds(min, max),
                };
                g.left_out.push(format!("{name}{val}"));
            }
        }
    }

    // Stat groups → requirements.
    let mut needs: Vec<Need> = Vec::new();
    let empty: Vec<Hit> = Vec::new();
    for grp in q.get("stats").and_then(Value::as_array).into_iter().flatten() {
        if disabled(grp) {
            continue;
        }
        let ty = grp.get("type").and_then(Value::as_str).unwrap_or("and");
        let filters: Vec<&Value> = grp
            .get("filters")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|f| !disabled(f))
            .collect();
        if filters.is_empty() {
            continue;
        }
        let label = |f: &Value| {
            let id = f.get("id").and_then(Value::as_str).unwrap_or("?");
            format!(
                "{}{}",
                text_of(id),
                bounds(num(f.get("value"), "min"), num(f.get("value"), "max"))
            )
        };
        match ty {
            "and" | "count" => {}
            "not" => {
                for f in &filters {
                    g.read.push(ReadLine {
                        filter: label(f),
                        became: "must not have: the solver never rules a mod out, so the finished item could have it"
                            .into(),
                        used: false,
                    });
                }
                continue;
            }
            "if" => {
                for f in &filters {
                    g.read.push(ReadLine {
                        filter: label(f),
                        became: "only checked on items that have it: no goal".into(),
                        used: false,
                    });
                }
                continue;
            }
            _ => {
                for f in &filters {
                    g.read.push(ReadLine {
                        filter: label(f),
                        became: format!("in a {ty} group: the solver has no weighted sums"),
                        used: false,
                    });
                }
                continue;
            }
        }
        // Each filter's candidate mods.
        let mut per: Vec<(String, Vec<Cand>, Option<f64>)> = Vec::new();
        for f in &filters {
            let id = f.get("id").and_then(Value::as_str).unwrap_or("");
            let (min, max) = (num(f.get("value"), "min"), num(f.get("value"), "max"));
            let lab = label(f);
            let grp_id = id.split('.').next().unwrap_or("");
            if let Some(line) = granted_line(pool, g.base.as_deref(), &text_of(id)) {
                let one: Vec<&str> = pool
                    .base
                    .items
                    .iter()
                    .filter(|b| b.implicits.contains(&line.1))
                    .map(|b| b.name.as_str())
                    .collect();
                if g.base.is_none() && one.len() == 1 {
                    g.notes
                        .push(format!("Only a {} grants {}: taken as the base.", one[0], line.0));
                    g.base = Some(one[0].to_string());
                }
                g.read.push(ReadLine { filter: lab, became: format!("the skill the base grants: {} (fixed on the base, no currency changes it: the base and the items are priced with it)", line.0), used: true });
                g.granted = Some(line.1);
                continue;
            }
            let srcs: &[Src] = match grp_id {
                "explicit" | "fractured" => &[Src::Normal, Src::Desecrated, Src::Essence],
                "desecrated" => &[Src::Desecrated],
                "crafted" => &[Src::Essence],
                "pseudo" => {
                    g.read.push(ReadLine {
                        filter: lab,
                        became: "a total over several mods (pseudo): not part of the goal".into(),
                        used: false,
                    });
                    continue;
                }
                _ => {
                    g.read.push(ReadLine {
                        filter: lab,
                        became: format!("a {grp_id} stat: the solver only aims for prefixes and suffixes"),
                        used: false,
                    });
                    continue;
                }
            };
            if id.contains('|') {
                g.read.push(ReadLine {
                    filter: lab,
                    became: "an option stat: not part of the goal".into(),
                    used: false,
                });
                continue;
            }
            if min.is_none() && max.is_some() {
                g.read.push(ReadLine {
                    filter: lab,
                    became: "a maximum only: the solver aims for mods, not caps".into(),
                    used: false,
                });
                continue;
            }
            let c = candidates(map.get(stat_key(id)).unwrap_or(&empty), srcs, min);
            if c.is_empty() {
                let why = if map
                    .get(stat_key(id))
                    .is_some_and(|h| h.iter().any(|h| srcs.contains(&h.src)))
                {
                    format!("no mod on {} reaches it", pool.base.name)
                } else {
                    format!("no mod on {} has it", pool.base.name)
                };
                g.read.push(ReadLine {
                    filter: lab,
                    became: why,
                    used: false,
                });
                continue;
            }
            let mut became = c.iter().map(|x| cand_text(x, min)).collect::<Vec<_>>().join(" · or ");
            if max.is_some() {
                became.push_str(" (its maximum isn't part of the goal)");
            }
            if grp_id == "fractured" {
                became.push_str(" (the search wants it fractured; the solver finishes it fractured or not)");
            }
            g.read.push(ReadLine {
                filter: lab.clone(),
                became,
                used: true,
            });
            per.push((lab, c, min));
        }
        if per.is_empty() {
            continue;
        }
        if ty == "and" {
            for (lab, c, _) in per {
                if c.len() > 1 {
                    g.notes.push(format!("{lab}: any one of {} mods. The site adds the stat up over every mod that has it; the goal asks one of them to reach it alone.", c.len()));
                }
                needs.push(Need {
                    cands: c,
                    need: 1,
                    label: lab,
                });
            }
        } else {
            let n = num(grp.get("value"), "min").map(|x| x.round().max(1.0) as usize);
            if n.is_none() {
                g.notes
                    .push("A count group without a minimum: taken as at least 1.".into());
            }
            let n = n.unwrap_or(1).min(per.len());
            let single = per.iter().all(|(_, c, _)| c.len() == 1);
            let mut all: Vec<Cand> = Vec::new();
            let mut shared = false;
            for (_, c, _) in &per {
                for x in c {
                    match all.iter_mut().find(|y| y.text == x.text && y.affix == x.affix) {
                        Some(y) => {
                            shared = true;
                            y.max_tier = y.max_tier.min(x.max_tier);
                        }
                        None => all.push(x.clone()),
                    }
                }
            }
            if !single || shared {
                g.notes.push(format!(
                    "\"At least {n} of {}\": read as at least {n} of the {} mods they match. A mod with two of those stats counts once here (twice on the site), two mods for one stat count twice.",
                    per.len(),
                    all.len()
                ));
            }
            if single && !shared && n == per.len() {
                for (lab, c, _) in per {
                    needs.push(Need {
                        cands: c,
                        need: 1,
                        label: lab,
                    });
                }
            } else {
                needs.push(Need {
                    cands: all,
                    need: n,
                    label: format!(
                        "at least {n} of {}",
                        per.iter().map(|p| p.0.as_str()).collect::<Vec<_>>().join(", ")
                    ),
                });
            }
        }
    }
    if g.read.iter().any(|r| r.used && r.became.contains("needs a good roll")) {
        g.notes.push("\"Needs a good roll\": that tier can roll under the search's minimum; the solver doesn't track values, so a Divine Orb (or luck) is left to you.".into());
    }

    // Requirements → targets, each mod once. A mod an earlier requirement already holds:
    // required there, it counts toward this one's need ("life ≥ 60" then "2 of {life, fire, cold}" is
    // life + one of fire / cold, not all three); in an earlier "any of" and every mod of this one
    // required, it becomes required and that group needs one fewer of the rest (the other order:
    // "2 of 3" then "life ≥ 60" keeps life's requirement).
    let mut used: HashSet<(String, String)> = HashSet::new();
    let mut next_group = 1;
    let key = |c: &Cand| (c.text.clone(), c.affix.clone());
    for n in needs {
        let all_needed = n.need >= n.cands.len();
        let mut need = n.need;
        let mut cands = Vec::new();
        let mut shared = false;
        for c in n.cands {
            if !used.contains(&key(&c)) {
                cands.push(c);
                continue;
            }
            let Some(i) = g.targets.iter().position(|t| t.text == c.text && t.affix == c.affix) else {
                continue;
            };
            match g.targets[i].group {
                None => need = need.saturating_sub(1),
                Some(gid) if all_needed => {
                    let t = &mut g.targets[i];
                    (t.group, t.need, t.max_tier) = (None, None, t.max_tier.min(c.max_tier));
                    need = need.saturating_sub(1);
                    regroup(&mut g.targets, &mut used, gid);
                }
                Some(_) => shared = true,
            }
        }
        if shared {
            g.notes.push(format!("{}: some of its mods are in an earlier \"any of\" too; the solver counts them there only, so this one may read looser.", n.label));
        }
        if need == 0 {
            g.notes.push(format!(
                "{}: already met by the mods an earlier filter requires.",
                n.label
            ));
            continue;
        }
        if cands.is_empty() {
            g.notes.push(format!(
                "{}: its mods are already in the goal for an earlier filter.",
                n.label
            ));
            continue;
        }
        if g.targets.len() + cands.len() > MAX_TARGETS {
            g.notes.push(format!(
                "{}: left out, the solver takes {MAX_TARGETS} targets at most.",
                n.label
            ));
            continue;
        }
        let need = need.min(cands.len());
        let group = (need < cands.len()).then(|| {
            next_group += 1;
            next_group - 1
        });
        for c in cands {
            used.insert((c.text.clone(), c.affix.clone()));
            g.targets.push(GoalTarget {
                text: c.text,
                affix: c.affix,
                max_tier: c.max_tier,
                group,
                need: group.map(|_| need as u32),
            });
        }
    }
    g.targets.retain(|t| t.need != Some(0));
    if g.targets.is_empty() {
        bail!(
            "nothing in that search is a prefix or suffix the solver can aim for on {}",
            pool.base.name
        );
    }
    Ok(g)
}

/// Group `gid` after one of its members became required: it needs one fewer of the rest; needing none
/// drops them (free for later filters), needing all makes them required.
fn regroup(targets: &mut [GoalTarget], used: &mut HashSet<(String, String)>, gid: u32) {
    let members: Vec<usize> = (0..targets.len()).filter(|&i| targets[i].group == Some(gid)).collect();
    let Some(&first) = members.first() else { return };
    let need = targets[first].need.unwrap_or(1).saturating_sub(1);
    for &i in &members {
        let t = &mut targets[i];
        if need == 0 {
            used.remove(&(t.text.clone(), t.affix.clone()));
            t.need = Some(0); // dropped after the loop
        } else if need as usize >= members.len() {
            (t.group, t.need) = (None, None);
        } else {
            t.need = Some(need);
        }
    }
}
