//! Maps item mod lines to trade stat ids, using the trade site's own stat list
//! (`/api/trade2/data/stats`, cached as `stats.json`).
//!
//! Exiled Exchange matches against its own game-data stat file (`stats.ndjson`, with `negate`
//! matchers, "better" direction and per-type trade ids) and falls back to the trade list
//! (`TRADE_STAT_BY_MATCH_STR`). We only have the trade list, so the parts of EE's matching that
//! its data provides are rebuilt here (MIT, see THIRD_PARTY.md):
//! - numbers → `#` (`_statPlaceholderGenerator`, incl. keeping some numbers literal, up to 4
//!   numbers); a leading `+` belongs to the number; "Adds # to #" values are averaged
//!   (`getRollOrMinmaxAvg`);
//! - the negated forms EE's matchers carry (`#% reduced X` → `#% increased X` with the value
//!   negated; also less/more, slower/faster, shorter/longer, fewer/additional);
//! - the trade list's `(Local)` / `(Global)` variants: a weapon's accuracy / attack speed /
//!   culling and an armour piece's armour / evasion / energy shield / block pick the local id,
//!   everything else the global one; a text that still has several ids becomes a "count ≥ 1"
//!   group of all of them (EE does that for stats with several trade ids);
//! - stat group per section (explicit / implicit / rune / enchant / skill; fractured,
//!   desecrated and crafted lines use the explicit id when one exists, as EE's default preset
//!   does, else their own group).
//! - multi-line stats: up to 3 consecutive lines of one mod are tried joined, longest first.
//! - plural fallback: "Has 2 Charm Slots" vs the list's "Has # Charm Slot" (words compared
//!   without a trailing "s"); such matches are flagged `approx`.
//!
//! A line that matches nothing is reported as unmatched; nothing is guessed across groups.

use super::item::{ParsedItem, Section};
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Clone, Debug, Serialize)]
pub struct StatEntry {
    pub id: String,
    /// Trade text as listed ("# to Accuracy Rating (Local)").
    pub text: String,
    /// stats.json group id: explicit, implicit, rune, enchant, fractured, desecrated, crafted, …
    pub group: String,
    pub local: bool,
    pub global: bool,
}

#[derive(Default)]
pub struct StatIndex {
    entries: Vec<StatEntry>,
    /// (group, normalised key) → entry indices.
    exact: HashMap<(String, String), Vec<usize>>,
    /// Same with every word's trailing "s" removed (plural fallback).
    plural: HashMap<(String, String), Vec<usize>>,
}

#[derive(Deserialize)]
struct RawGroups {
    result: Vec<RawGroup>,
}
#[derive(Deserialize)]
struct RawGroup {
    id: String,
    #[serde(default)]
    entries: Vec<RawEntry>,
}
#[derive(Deserialize)]
struct RawEntry {
    id: String,
    #[serde(default)]
    text: String,
}

/// Normalises a trade stat text: `+#` → `#`, " \n" → "\n", strips the "(Local)"/"(Global)" tag.
fn norm_trade(text: &str) -> (String, bool, bool) {
    let mut t = text.trim().replace(" \n", "\n").replace("+#", "#");
    let local = t.ends_with(" (Local)");
    let global = t.ends_with(" (Global)");
    if local {
        t.truncate(t.len() - " (Local)".len());
    }
    if global {
        t.truncate(t.len() - " (Global)".len());
    }
    (t, local, global)
}

fn depluralise(key: &str) -> String {
    key.split(' ')
        .map(|w| {
            let w2 = w
                .strip_suffix('s')
                .filter(|r| r.len() > 1 && !r.ends_with('s'))
                .unwrap_or(w);
            w2.to_string()
        })
        .collect::<Vec<_>>()
        .join(" ")
}

impl StatIndex {
    pub fn from_json(body: &str) -> Result<Self> {
        let g: RawGroups = serde_json::from_str(body).context("decode data/stats")?;
        let mut ix = StatIndex::default();
        for grp in g.result {
            for e in grp.entries {
                if e.text.is_empty() || e.id.is_empty() {
                    continue;
                }
                let (key, local, global) = norm_trade(&e.text);
                let i = ix.entries.len();
                ix.exact.entry((grp.id.clone(), key.clone())).or_default().push(i);
                ix.plural
                    .entry((grp.id.clone(), depluralise(&key)))
                    .or_default()
                    .push(i);
                ix.entries.push(StatEntry {
                    id: e.id,
                    text: e.text,
                    group: grp.id.clone(),
                    local,
                    global,
                });
            }
        }
        anyhow::ensure!(!ix.entries.is_empty(), "stats data has no entries");
        Ok(ix)
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// The entry with this id (the first, for texts listed under two groups).
    pub fn by_id(&self, id: &str) -> Option<&StatEntry> {
        self.entries.iter().find(|e| e.id == id)
    }
}

/// One stat of the "add stat" autocomplete.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct StatSuggestion {
    pub id: String,
    pub text: String,
    /// stats.json group id (pseudo, explicit, implicit, rune, …).
    pub group: String,
}

/// Group order in suggestions: what's searched most first.
const SUGGEST_GROUPS: &[&str] = &[
    "pseudo",
    "explicit",
    "implicit",
    "rune",
    "enchant",
    "fractured",
    "desecrated",
    "crafted",
    "skill",
    "sanctum",
];

impl StatIndex {
    /// Top `limit` stats whose text contains every word of `q` (case-insensitive): the exact
    /// text first, then texts that start with the query, then those containing it whole, then by group and length.
    pub fn suggest(&self, q: &str, limit: usize) -> Vec<StatSuggestion> {
        let ql = q.trim().to_lowercase();
        let words: Vec<&str> = ql.split_whitespace().collect();
        if words.is_empty() {
            return Vec::new();
        }
        let mut hits: Vec<(u8, usize, usize, &StatEntry)> = Vec::new();
        for e in &self.entries {
            let t = e.text.to_lowercase();
            let bare = t.trim_start_matches(['+', '#', '%', ' ']);
            if !words.iter().all(|w| t.contains(w)) {
                continue;
            }
            let rank = if bare == ql || t == ql {
                0
            } else if bare.starts_with(&ql) || t.starts_with(&ql) {
                1
            } else if t.contains(&ql) {
                2
            } else {
                3
            };
            let g = SUGGEST_GROUPS
                .iter()
                .position(|x| *x == e.group)
                .unwrap_or(SUGGEST_GROUPS.len());
            hits.push((rank, g, e.text.len(), e));
        }
        hits.sort_by(|a, b| {
            (a.0, a.1, a.2)
                .cmp(&(b.0, b.1, b.2))
                .then_with(|| a.3.text.cmp(&b.3.text))
        });
        hits.into_iter()
            .take(limit)
            .map(|(_, _, _, e)| StatSuggestion {
                id: e.id.clone(),
                text: e.text.clone(),
                group: e.group.clone(),
            })
            .collect()
    }
}

/// One way of reading a line: the key with some numbers as `#`, and those numbers' values.
#[derive(Clone, Debug, PartialEq)]
pub struct Variant {
    pub key: String,
    pub values: Vec<f64>,
    /// Indices (into the line's numbers) that became `#`.
    pub replaced: Vec<usize>,
}

/// A number in a stat line: its text span (incl. sign) and value.
fn numbers(text: &str) -> Vec<(usize, usize, f64)> {
    let b: Vec<char> = text.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        let sign = (b[i] == '+' || b[i] == '-') && i + 1 < b.len() && b[i + 1].is_ascii_digit();
        let start_ok = i == 0 || !(b[i - 1].is_alphanumeric() || b[i - 1] == '.');
        if (b[i].is_ascii_digit() || sign) && start_ok {
            let s = i;
            let mut j = if sign { i + 1 } else { i };
            while j < b.len()
                && (b[j].is_ascii_digit()
                    || ((b[j] == '.' || b[j] == ',') && j + 1 < b.len() && b[j + 1].is_ascii_digit() && j > s))
            {
                j += 1;
            }
            let txt: String = b[s..j].iter().filter(|&&c| c != ',').collect();
            if let Ok(v) = txt.trim_start_matches('+').parse::<f64>() {
                out.push((s, j, v));
            }
            i = j;
        } else {
            i += 1;
        }
    }
    out
}

/// EE `getRollOrMinmaxAvg`: 2 or 4 numbers → their mean, else the first.
pub fn roll_value(values: &[f64]) -> Option<f64> {
    match values.len() {
        0 => None,
        2 | 4 => Some(values.iter().sum::<f64>() / values.len() as f64),
        _ => Some(values[0]),
    }
}

/// EE `PLACEHOLDER_MAP` order: all numbers as `#` first, then fewer, then the literal text.
pub fn variants(text: &str) -> Vec<Variant> {
    let text = text.trim().replace(" \n", "\n");
    let chars: Vec<char> = text.chars().collect();
    let nums = numbers(&text);
    let n = nums.len();
    let mut masks: Vec<u32> = if n <= 4 {
        (0..(1u32 << n)).collect()
    } else {
        vec![(1u32 << n.min(31)) - 1, 0]
    };
    masks.sort_by_key(|m| std::cmp::Reverse(m.count_ones()));
    let mut out = Vec::new();
    for m in masks {
        let mut key = String::new();
        let mut last = 0;
        let (mut values, mut replaced) = (Vec::new(), Vec::new());
        for (k, &(s, e, v)) in nums.iter().enumerate() {
            key.extend(&chars[last..s]);
            if m & (1 << k) != 0 {
                key.push('#');
                values.push(v);
                replaced.push(k);
            } else {
                key.extend(&chars[s..e]);
            }
            last = e;
        }
        key.extend(&chars[last..]);
        out.push(Variant { key, values, replaced });
    }
    // "fire an additional Arrow" ↔ "fire # additional Arrows" (EE matchers carry value 1 for
    // these; only reachable through the plural fallback since the noun's number differs).
    if nums.is_empty() && text.contains(" an additional ") {
        out.push(Variant {
            key: text.replacen(" an additional ", " # additional ", 1),
            values: vec![1.0],
            replaced: vec![],
        });
    }
    out
}

/// Negated pairs from EE's stat matchers (`negate: true`): the key itself, then each single swap.
fn negations(key: &str) -> Vec<(String, bool)> {
    const PAIRS: &[(&str, &str)] = &[
        ("reduced", "increased"),
        ("increased", "reduced"),
        ("less", "more"),
        ("more", "less"),
        ("slower", "faster"),
        ("faster", "slower"),
        ("shorter", "longer"),
        ("longer", "shorter"),
        ("fewer", "additional"),
        ("additional", "fewer"),
    ];
    let mut out = vec![(key.to_string(), false)];
    let words: Vec<&str> = key.split(' ').collect();
    for (wi, w) in words.iter().enumerate() {
        for (a, b) in PAIRS {
            if w == a {
                let mut ws = words.clone();
                ws[wi] = b;
                out.push((ws.join(" "), true));
            }
        }
    }
    out
}

/// Trade stat groups to try for a line from `section`, in order.
pub fn groups_for(section: Section) -> &'static [&'static str] {
    match section {
        Section::Explicit => &["explicit"],
        Section::Implicit => &["implicit"],
        Section::Enchant => &["enchant"],
        Section::Rune => &["rune"],
        Section::Skill => &["skill"],
        Section::Fractured => &["explicit", "fractured"],
        Section::Desecrated => &["explicit", "desecrated"],
        Section::Crafted => &["explicit", "crafted"],
    }
}

/// Local variants that apply on weapons / armour pieces (the stats.json "(Local)" texts).
const WEAPON_LOCAL: &[&str] = &["Accuracy Rating", "Attack Speed", "Culling Strike"];
const ARMOUR_LOCAL: &[&str] = &["Armour", "Evasion Rating", "Energy Shield", "Block chance"];

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct StatMatch {
    /// One id, or several for a "count ≥ 1" group.
    pub ids: Vec<String>,
    /// Trade text of the (first) chosen entry.
    pub trade_text: String,
    /// Normalised trade text (no `+`, no local tag): what pseudo rules and property rules key on.
    pub key: String,
    pub group: String,
    /// Numbers that became `#`, as written on the item (sign included).
    pub values: Vec<f64>,
    /// Which of the line's numbers those are (indices in reading order).
    pub replaced: Vec<usize>,
    /// The item says the opposite word (reduced vs increased …): trade value = −item value.
    pub negated: bool,
    pub local: bool,
    /// Matched only after singular/plural folding.
    pub approx: bool,
    /// Option stat (`id|n`): no numeric value is sent.
    pub option: bool,
}

impl StatIndex {
    fn pick(&self, idx: &[usize], kind: (bool, bool), key: &str) -> (Vec<String>, bool, String) {
        let ents: Vec<&StatEntry> = idx.iter().map(|&i| &self.entries[i]).collect();
        let has_local = ents.iter().any(|e| e.local);
        let (weapon, armour) = kind;
        let want_local = has_local
            && ((weapon && WEAPON_LOCAL.iter().any(|w| key.contains(w)))
                || (armour && ARMOUR_LOCAL.iter().any(|w| key.contains(w))));
        let mut chosen: Vec<&StatEntry> = ents
            .iter()
            .copied()
            .filter(|e| if has_local { e.local == want_local } else { true })
            .collect();
        if chosen.is_empty() {
            chosen = ents;
        }
        let mut ids: Vec<String> = chosen.iter().map(|e| e.id.clone()).collect();
        ids.dedup();
        (ids, want_local, chosen[0].text.clone())
    }

    /// Matches one stat text (possibly several lines joined with "\n") from `section`.
    pub fn match_text(&self, text: &str, section: Section, item: Option<&ParsedItem>) -> Option<StatMatch> {
        self.match_on(
            text,
            section,
            item.map_or((false, false), |it| (it.is_weapon(), it.is_armour())),
        )
    }

    /// `match_text` for a line on a weapon (`kind.0`) or an armour piece with local defences
    /// (`kind.1`), without a parsed item (the crafting pools' mod lines).
    pub fn match_on(&self, text: &str, section: Section, kind: (bool, bool)) -> Option<StatMatch> {
        let vars = variants(text);
        for plural in [false, true] {
            for v in &vars {
                for (k, negated) in negations(&v.key) {
                    for g in groups_for(section) {
                        let map = if plural { &self.plural } else { &self.exact };
                        let lookup = if plural { depluralise(&k) } else { k.clone() };
                        if let Some(idx) = map.get(&(g.to_string(), lookup)) {
                            let (ids, local, trade_text) = self.pick(idx, kind, &k);
                            let option = ids.iter().any(|i| i.contains('|'));
                            return Some(StatMatch {
                                ids,
                                key: norm_trade(&trade_text).0,
                                trade_text,
                                group: g.to_string(),
                                values: v.values.clone(),
                                replaced: v.replaced.clone(),
                                negated,
                                local,
                                approx: plural,
                                option,
                            });
                        }
                    }
                }
            }
        }
        None
    }
}
