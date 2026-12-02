//! "Find best" for a slot: the build's per-stat weights from Path of Building (`pob/findbest.lua`,
//! a port of PoB's Trader "Find best") turned into a filter state with one weighted-sum group, as
//! PoB's `FinishQuery` builds its query: category, non-unique, not mirrored, usable at the
//! character's level, the weighted sum at least what the slot's item scores now, plus floors (an
//! "and" group of pseudo totals) for the resistances / attributes the build would lose without the
//! item. The trade site refuses weighted sums anonymously ("Query is too complex"), so
//! this state is for the Trade site ↗ link (the signed-in browser): the app never searches it.

use super::filters::{FilterState, FilterValue, StatGroup, StatGroupType};
use super::price_check::StatRow;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// What the Trade tab asks for.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Request {
    pub slot: String,
    /// `[{stat, weight}]`, stat "dps" = the build's DPS stat (as the Tree tab's).
    pub weights: Vec<Value>,
    /// Floors for the fire / cold / lightning resistance the item gives toward the build's.
    #[serde(default = "yes")]
    pub resistances: bool,
    /// Floors for attributes gear / gems need that the item supplies.
    #[serde(default = "yes")]
    pub attributes: bool,
    /// Also weigh corrupted (Vaal) implicits and rune / soul core stats.
    #[serde(default)]
    pub corrupted: bool,
    #[serde(default)]
    pub runes: bool,
    /// Weighted-sum minimum as a percentage of what the slot's item scores now (100 = upgrades).
    #[serde(default = "hundred")]
    pub min_pct: f64,
    /// The skill group whose DPS counts (the Tree tab's "DPS from"), for this run; None = PoB's main skill.
    #[serde(default)]
    pub main_skill: Option<u32>,
    /// Without `main_skill`: the skill named so (the character's Tree tab pick), else PoB's main skill
    /// when it has DPS, else the skill with the most.
    #[serde(default)]
    pub dps_skill: Option<String>,
}

fn yes() -> bool {
    true
}
fn hundred() -> f64 {
    100.0
}

/// One weighted stat (sidecar `find.mods[]`).
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Mod {
    pub id: String,
    pub text: String,
    pub section: String,
    /// The line PoB was given, at `value`.
    pub line: String,
    pub value: f64,
    #[serde(default)]
    pub min: Option<f64>,
    #[serde(default)]
    pub max: Option<f64>,
    /// Σ weight × ln(stat ÷ stat on the blank base) × 100 with the mod alone at `value`.
    pub worth: f64,
    /// worth ÷ value: what one point of the stat adds to the weighted sum.
    pub weight: f64,
    /// Each shown stat's change from the blank base (percent; points for resistances / stats at 0).
    #[serde(default)]
    pub changes: std::collections::BTreeMap<String, f64>,
    /// The same stat at the top of its range (when above `value`): its worth there, and that ÷ what
    /// the per-point weight predicts (1 = grows with the roll; well under 1 = a threshold).
    #[serde(default)]
    pub top: Option<f64>,
    #[serde(default)]
    pub top_worth: Option<f64>,
    #[serde(default)]
    pub linearity: Option<f64>,
}

impl Mod {
    /// Its worth barely grows past the middle roll (a requirement or condition met at some value).
    pub fn flat(&self) -> bool {
        self.linearity.is_some_and(|l| l < FLAT_BELOW)
    }
}

/// `Mod::linearity` under this = flagged: the weight overrates high rolls by more than a third.
pub const FLAT_BELOW: f64 = 0.75;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Floor {
    pub stat: String,
    pub id: String,
    pub label: String,
    pub min: f64,
    pub why: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct StatShown {
    pub stat: String,
    pub label: String,
    #[serde(default)]
    pub weighted: bool,
    #[serde(default)]
    pub weight: Option<f64>,
}

/// The sidecar's answer.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Find {
    pub slot: String,
    pub base: String,
    #[serde(default)]
    pub replaces: Option<String>,
    /// Trade category option (`weapon.crossbow`).
    pub category: String,
    pub category_key: String,
    #[serde(default)]
    pub level: Option<f64>,
    /// The skill whose DPS was counted.
    #[serde(default)]
    pub dps_skill: Option<String>,
    /// What the slot's item scores now, on the same scale as `worth` (0 when the slot is empty).
    pub current: f64,
    #[serde(default)]
    pub current_changes: Option<std::collections::BTreeMap<String, f64>>,
    pub stats: Vec<StatShown>,
    pub dps_stat: String,
    pub mods: Vec<Mod>,
    pub floors: Vec<Floor>,
    pub tested: u32,
    pub calcs: u32,
    pub ms: u64,
    /// The slot's item as the game's Ctrl+C text (None when the slot is empty).
    #[serde(default)]
    pub current_text: Option<String>,
}

/// The slot's item read with the trade price check and summed on the sent weights: what a listing
/// has to beat on the trade site's own scale.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct CurrentSum {
    pub sum: f64,
    /// Lines of the item counted (their stat is a sent weight) / read as trade stats / in all.
    pub counted: usize,
    pub read: usize,
    pub lines: usize,
    /// The item's lines whose stat isn't weighted (count 0).
    pub unweighted: Vec<String>,
}

/// What the Trade tab gets: the table and the filter state.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Out {
    pub find: Find,
    pub state: FilterState,
    /// Weighted rows ticked (the rest are listed unticked, most worth first).
    pub ticked: usize,
    pub min: f64,
    /// The slot's item's weighted sum (None: empty slot, or the trade stat data isn't downloaded;
    /// then the minimum is PoB's worth of the item).
    pub current_sum: Option<CurrentSum>,
    /// Why there's no `current_sum` for an equipped item.
    pub current_note: Option<String>,
}

/// Weighted rows sent at most. PoB's budget: the site allows a complexity of 200, a weighted
/// group costs 54 and each filter in it 4, category + rarity 4, the and group 4, each other filter
/// ~3; it stops with 8 left. Our extras (level, mirrored, collapse) leave room for ~30 rows, one
/// fewer per floor.
pub const MAX_TICKED: usize = 30;
/// Rows listed at most (ticked or not).
pub const MAX_ROWS: usize = 60;

fn round_sig(v: f64, digits: i32) -> f64 {
    if v == 0.0 || !v.is_finite() {
        return 0.0;
    }
    let m = 10f64.powi(digits - 1 - v.abs().log10().floor() as i32);
    (v * m).round() / m
}

/// Weighted rows ticked for a find.
pub fn ticked(find: &Find) -> usize {
    MAX_TICKED.saturating_sub(find.floors.len()).min(find.mods.len())
}

/// The item's weighted sum on the ticked weights (as sent: rounded) from its price-check rows.
pub fn current_sum(find: &Find, rows: &[StatRow]) -> CurrentSum {
    let sent: std::collections::HashMap<&str, f64> = find
        .mods
        .iter()
        .take(ticked(find))
        .map(|m| (m.id.as_str(), round_sig(m.weight, 4)))
        .collect();
    let mut c = CurrentSum::default();
    for r in rows.iter().filter(|r| r.kind != "pseudo") {
        c.lines += 1;
        let Some(v) = r.value else { continue };
        if r.ids.is_empty() {
            continue;
        }
        c.read += 1;
        match r.ids.iter().find_map(|id| sent.get(id.as_str())) {
            Some(w) => {
                c.counted += 1;
                c.sum += w * if r.negated { -v } else { v };
            }
            None => c.unweighted.push(r.line.clone()),
        }
    }
    c.sum = (c.sum * 10.0).round() / 10.0;
    c
}

/// The filter state for a find (`status` kept from the panel); `base` = what the slot's item
/// scores on the search's scale (its weighted sum, else PoB's worth).
pub fn state(find: &Find, req: &Request, base: f64) -> (FilterState, usize, f64) {
    let mut s = FilterState::default();
    let on = |option: &str| FilterValue {
        enabled: true,
        option: Some(option.into()),
        ..Default::default()
    };
    s.set("type_filters", "category", on(&find.category));
    s.set("type_filters", "rarity", on("nonunique"));
    s.set("misc_filters", "mirrored", on("false"));
    if let Some(l) = find.level {
        s.set(
            "req_filters",
            "lvl",
            FilterValue {
                enabled: true,
                max: Some(l),
                note: Some(format!("your character's level ({l})")),
                ..Default::default()
            },
        );
    }
    let ticked = ticked(find);
    let rows = find
        .mods
        .iter()
        .take(MAX_ROWS)
        .enumerate()
        .map(|(i, m)| StatRow {
            line: m.text.clone(),
            kind: "added".into(),
            group: m.section.clone(),
            ids: vec![m.id.clone()],
            trade_text: Some(m.text.clone()),
            weight: Some(round_sig(m.weight, 4)),
            enabled: i < ticked,
            note: Some(if m.flat() {
                format!(
                    "{} at {}: worth {:.1}; at {}: {:.1}, not per point (a threshold): the weight overrates high rolls",
                    m.section,
                    fmt(m.value),
                    m.worth,
                    fmt(m.top.unwrap_or(m.value)),
                    m.top_worth.unwrap_or(m.worth)
                )
            } else {
                format!("{} at {}: worth {:.1}", m.section, fmt(m.value), m.worth)
            }),
            ..Default::default()
        })
        .collect();
    let min = (base * req.min_pct / 100.0 * 10.0).round() / 10.0;
    s.stats = vec![StatGroup {
        kind: StatGroupType::Weight,
        min: (min > 0.0).then_some(min),
        rows,
        note: Some(format!(
            "Weights = Path of Building's worth of one point of each stat on your build. The sum must reach {} ({}% of your {}'s {}).",
            fmt(min),
            fmt(req.min_pct),
            find.replaces.as_deref().unwrap_or("empty slot"),
            fmt((base * 10.0).round() / 10.0)
        )),
        ..Default::default()
    }];
    if !find.floors.is_empty() {
        s.stats.push(StatGroup {
            kind: StatGroupType::And,
            rows: find
                .floors
                .iter()
                .map(|f| StatRow {
                    line: if f.stat.ends_with("Resist") {
                        format!("+#% total to {}", f.label)
                    } else {
                        format!("+# total to {}", f.label)
                    },
                    kind: "pseudo".into(),
                    group: "pseudo".into(),
                    ids: vec![f.id.clone()],
                    min: Some(f.min),
                    enabled: true,
                    note: Some(f.why.clone()),
                    ..Default::default()
                })
                .collect(),
            note: Some("Floors: what your current item gives that the build would lose without it.".into()),
            ..Default::default()
        });
    }
    (s, ticked, min)
}

fn fmt(v: f64) -> String {
    if v.fract() == 0.0 {
        format!("{v:.0}")
    } else {
        format!("{v}")
    }
}

/// Runs the sidecar and builds the state (the active build, or `code`).
pub fn find_best(req: &Request, code: Option<&str>) -> anyhow::Result<Out> {
    let body = serde_json::json!({
        "slot": req.slot, "weights": req.weights, "resistances": req.resistances, "attributes": req.attributes,
        "corrupted": req.corrupted, "runes": req.runes, "main_skill": req.main_skill, "dps_skill": req.dps_skill,
    });
    let v = crate::pob::find_best(&body, code)?;
    let find: Find = serde_json::from_value(v).map_err(|e| anyhow::anyhow!("decode find_best: {e}"))?;
    anyhow::ensure!(
        !find.mods.is_empty(),
        "no stat that can roll on a {} changes the weighted stats with {} as the DPS skill (a slot the skill doesn't use, e.g. the other weapon set: pick another skill under settings)",
        find.base,
        find.dps_skill.as_deref().unwrap_or("PoB's main skill")
    );
    let (current, current_note) = match find.current_text.as_deref() {
        None => (None, None),
        Some(text) => match super::price_check(text) {
            // The item's own lines once: a weighted group (skill-level totals) holds copies of them.
            Ok(pc) => (
                Some(current_sum(
                    &find,
                    &pc.state
                        .stats
                        .iter()
                        .filter(|g| g.kind != StatGroupType::Weight)
                        .flat_map(|g| g.rows.iter())
                        .cloned()
                        .collect::<Vec<_>>(),
                )),
                None,
            ),
            Err(e) => (
                None,
                Some(format!(
                    "{e:#}; the minimum is Path of Building's worth of the item instead"
                )),
            ),
        },
    };
    let base = current.as_ref().map(|c| c.sum).unwrap_or(find.current);
    let (state, ticked, min) = state(&find, req, base);
    Ok(Out {
        find,
        state,
        ticked,
        min,
        current_sum: current,
        current_note,
    })
}
