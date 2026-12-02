//! Price check of a pasted item: parsed item → matched mod rows → a filled-in filter state
//! (`filters::FilterState`, the same model the left panel edits) whose defaults follow Exiled
//! Exchange 2 (`create-presets.ts`, `create-item-filters.ts`,
//! `create-stat-filters.ts`, `pseudo/index.ts`, `pseudo/item-property.ts`,
//! `pathofexile-trade.ts` `createTradeRequest`; MIT, see THIRD_PARTY.md):
//! - **Unique**: name + base type; mods listed but off (plain text has no ranges, so like EE all
//!   rolls count as constant); with advanced text and ≤ 3 variable mods those are on, with the
//!   minimum 10% of the roll range below the roll (EE `percentRollDelta`).
//!   With more variable mods, those rolled in the top quarter of their range are on.
//! - **Currency / stackables / divination cards / other**: base type only.
//! - **Gem**: gem name; level ≥ value when ≥ 19, quality when ≥ 16, support sockets when ≥ 3.
//! - **Waystone**: category + tier (min = max); mods off. **Tablet**: base type; explicit mods on
//!   at their exact value, "uses remaining" on.
//! - **Normal / unidentified / non-unique flask**: EE's "exact" preset: base type, item level on
//!   for normal and unidentified magic bases (not unidentified rares, flasks or charms),
//!   implicits and other non-explicit mods on at −2% (the tier's lower bound when known).
//! - **Magic / rare equipment** (tighter than EE's default preset): item category, rarity rare
//!   for rares (else non-unique); required
//!   ("and"): EE's pseudo totals (total elemental resistance, total life when there's a flat life
//!   mod, total chaos resistance unless only from a rune, movement speed unless only implicit),
//!   granted skills and the item's T1–T2 mods (Ctrl+Alt+C); EE's item properties (weapons: total
//!   DPS when there's elemental damage, elemental DPS when ≥ 15% of it, physical DPS on physical
//!   weapon classes when ≥ 67%; critical hit chance / block when the item has that mod; armour
//!   pieces: armour / evasion / energy shield; sceptres: spirit) 10% below the value (EE
//!   `searchStatRange`). The other lines go in a **count** group, "at least N of these M" in mods
//!   (N = M − 1 from three mods up, else all; a hybrid mod's lines count once), ticked except
//!   lines that feed those properties ("counted in the … filter"; EE removes them), implicits,
//!   enchants, runes / soul cores, and lines a ticked total already sums (total elemental
//!   resistance, or a total of one line). Item level and quality filled in, off.
//! - Not corrupted → `corrupted: false`; magic/rare/normal: `mirrored: false`, and
//!   `sanctified: false` unless corrupted; rune sockets when more than the base allows or when
//!   corrupted; listings collapsed per seller (EE `collapseListings: "api"`).
//! - **Filled in but off** (so they can be ticked): category (when the search is by base or
//!   name), item level, quality, requirements (max = the item's level / attributes), weapon
//!   DPS / APS / crit / reload time and armour / evasion / ES / block on every weapon or armour
//!   piece, the item's own "yes" states (corrupted, mirrored, sanctified, fractured,
//!   desecrated), stack size, area level.
//! - The search box gets the unique's "name base", a gem's name or the base type; a category
//!   search leaves it empty, as the game does.
//!
//! Minimums of non-unique lines: the tier's lower bound when the text shows the range
//! (Ctrl+Alt+C, "same tier or better"; totals: the sum of the lines' lower bounds, at most 10%
//! under the total), else the roll
//! − 10% (Ctrl+C; EE). Every row keeps its minimum in the item's own terms (what the tooltip says). A line matched
//! through its negated form ("15% reduced X" ↔ "#% increased X") is searched as
//! `increased X ≤ −min`: the roll is taken to be good in the direction it's written (EE reads
//! the direction from game data we don't have).

use super::filters::{FilterState, FilterValue, StatGroup, StatGroupType};
use super::item::{self, ParsedItem, Rarity, Section};
use super::static_data::ItemEntry;
use super::stats::{StatIndex, StatMatch, roll_value};
use anyhow::Result;
use serde::{Deserialize, Serialize};

/// EE `searchStatRange` default (percent below the roll).
pub const STAT_RANGE_PCT: f64 = 10.0;
/// A unique with more than three variable rolls: the share of a roll's range at or above which it
/// is ticked.
pub const UNIQUE_GOOD_ROLL: f64 = 0.75;
/// Ctrl+Alt+C tiers at or above which (1 = best) a rare's mod is required rather than counted.
pub const REQUIRED_TIER: u32 = 2;
/// EE exact preset: `Math.min(2, searchStatRange)`.
pub const EXACT_RANGE_PCT: f64 = 2.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Unique,
    Currency,
    Gem,
    Waystone,
    Tablet,
    /// Normal, unidentified, non-unique flasks: base type search.
    Exact,
    /// Magic / rare equipment: category search.
    Equipment,
}

/// One stat filter row: a mod line of the pasted item, a pseudo total, or a stat the user added
/// from the stat list.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct StatRow {
    /// The item's line(s), as shown on the tooltip (ranges stripped); the trade text for added stats.
    pub line: String,
    /// "mod" (a line of the item), "pseudo" (a trade pseudo total of several lines) or "added".
    #[serde(default)]
    pub kind: String,
    /// Section label shown in the UI: the item section (explicit, implicit, rune, fractured, …),
    /// "pseudo", or the stat list group of an added stat.
    #[serde(default)]
    pub group: String,
    #[serde(default)]
    pub section: Option<Section>,
    #[serde(default)]
    pub tier: Option<u32>,
    /// Empty = unmatched (never searched).
    #[serde(default)]
    pub ids: Vec<String>,
    #[serde(default)]
    pub trade_text: Option<String>,
    /// Roll in the item's terms (sign as written); None for option / text-only stats.
    #[serde(default)]
    pub value: Option<f64>,
    /// Bounds in the item's terms (editable in the UI).
    #[serde(default)]
    pub min: Option<f64>,
    #[serde(default)]
    pub max: Option<f64>,
    /// Weighted-sum groups only (default 1).
    #[serde(default)]
    pub weight: Option<f64>,
    /// Lines of one mod with several stat lines (a Ctrl+Alt+C mod block, e.g. "of Warmth": mana
    /// regeneration + light radius) share this number: a count group counts the mod once (the
    /// first ticked line counts, the others are sent as "if present" checks). None with plain
    /// Ctrl+C text, which doesn't show where a mod ends.
    #[serde(default)]
    pub hybrid: Option<u32>,
    #[serde(default)]
    pub negated: bool,
    #[serde(default)]
    pub option: bool,
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub note: Option<String>,
    /// The pseudo totals (ids) this line adds to, each with its multiplier (an all-resistances
    /// line counts ×3 in the elemental total): lets a focus search a total in place of its lines.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub totals: Vec<TotalPart>,
}

/// One pseudo total a mod line adds to (`StatRow::totals`).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct TotalPart {
    pub id: String,
    pub mult: f64,
}

impl StatRow {
    /// A stat picked from the stat list (enabled, no bounds).
    pub fn added(id: &str, text: &str, group: &str) -> Self {
        StatRow {
            line: text.to_string(),
            kind: "added".into(),
            group: group.to_string(),
            ids: vec![id.to_string()],
            trade_text: Some(text.to_string()),
            option: id.contains('|'),
            enabled: true,
            ..Default::default()
        }
    }
}

/// `trade_filters.indexed` option a gear price check starts with ("Up to 2 Weeks Ago").
pub const LISTED_WITHIN: &str = "2weeks";

/// Every non-stat filter the paste prefill can set (group, filter id); the definitions test
/// checks each exists in data/filters.
pub const PREFILL_FILTERS: &[(&str, &str)] = &[
    ("trade_filters", "indexed"),
    ("type_filters", "category"),
    ("type_filters", "rarity"),
    ("type_filters", "ilvl"),
    ("type_filters", "quality"),
    ("equipment_filters", "dps"),
    ("equipment_filters", "pdps"),
    ("equipment_filters", "edps"),
    ("equipment_filters", "aps"),
    ("equipment_filters", "crit"),
    ("equipment_filters", "reload_time"),
    ("equipment_filters", "ar"),
    ("equipment_filters", "ev"),
    ("equipment_filters", "es"),
    ("equipment_filters", "block"),
    ("equipment_filters", "spirit"),
    ("equipment_filters", "rune_sockets"),
    ("req_filters", "lvl"),
    ("req_filters", "str"),
    ("req_filters", "dex"),
    ("req_filters", "int"),
    ("map_filters", "map_tier"),
    ("misc_filters", "gem_level"),
    ("misc_filters", "gem_sockets"),
    ("misc_filters", "area_level"),
    ("misc_filters", "stack_size"),
    ("misc_filters", "identified"),
    ("misc_filters", "fractured_item"),
    ("misc_filters", "corrupted"),
    ("misc_filters", "sanctified"),
    ("misc_filters", "desecrated"),
    ("misc_filters", "veiled"),
    ("misc_filters", "mirrored"),
    ("misc_filters", "unidentified_tier"),
    ("trade_filters", "collapse"),
];

#[derive(Clone, Debug, Serialize)]
pub struct PriceCheck {
    pub item: ParsedItem,
    pub kind: Kind,
    /// The filled-in filter state (what the left panel shows and Search sends).
    pub state: FilterState,
    /// Matched / total mod lines (pseudo rows excluded).
    pub matched: usize,
    pub lines: usize,
    /// Sections that weren't mods (flavour / help text), for display.
    pub other_text: Vec<String>,
    pub notes: Vec<String>,
    /// Currency Exchange value of one unit in Divine (stackables on the exchange; set by the
    /// caller from the local valuation, no request).
    pub exchange_div: Option<f64>,
}

fn decimal_places(value: f64, dp: bool) -> i32 {
    if !dp || value.abs() >= 10.0 {
        0
    } else if value.abs() < 2.3 {
        2
    } else {
        1
    }
}

/// EE `percentRoll`.
pub fn percent_roll(value: f64, p: f64, up: bool, dp: bool) -> f64 {
    let res = value + value.abs() * p / 100.0;
    let r = 10f64.powi(decimal_places(value, dp));
    let x = (res + f64::EPSILON) * r;
    (if up { x.ceil() } else { x.floor() }) / r
}

/// EE `percentRollDelta` (uniques: a share of the roll range).
pub fn percent_roll_delta(value: f64, delta: f64, p: f64, up: bool, dp: bool) -> f64 {
    let res = value + delta * p / 100.0;
    let r = 10f64.powi(decimal_places(value, dp));
    let x = (res + f64::EPSILON) * r;
    (if up { x.ceil() } else { x.floor() }) / r
}

/// EE `getMaxSockets` by category (rune sockets a base has without corruption).
fn normal_sockets(category: Option<&str>) -> u32 {
    match category {
        Some(
            "armour.chest" | "weapon.twoaxe" | "weapon.twomace" | "weapon.twosword" | "weapon.crossbow" | "weapon.bow"
            | "weapon.warstaff" | "weapon.staff" | "weapon.talisman",
        ) => 2,
        Some(
            "armour.helmet" | "armour.shield" | "armour.gloves" | "armour.boots" | "weapon.oneaxe" | "weapon.onemace"
            | "weapon.onesword" | "weapon.claw" | "weapon.dagger" | "armour.focus" | "weapon.spear" | "weapon.flail"
            | "weapon.wand" | "armour.buckler" | "weapon.sceptre",
        ) => 1,
        _ => 0,
    }
}

/// EE `maxUsefulItemLevel`; 1 = item level doesn't matter (no filter).
fn max_useful_ilvl(category: Option<&str>) -> u32 {
    match category {
        Some("weapon.wand" | "weapon.staff") => 81,
        Some("jewel" | "map.tablet" | "map.waystone") => 1,
        _ => 82,
    }
}

const PHYS_WEAPONS: &[&str] = &[
    "weapon.oneaxe",
    "weapon.twoaxe",
    "weapon.onesword",
    "weapon.twosword",
    "weapon.onemace",
    "weapon.twomace",
    "weapon.bow",
    "weapon.warstaff",
    "weapon.crossbow",
    "weapon.spear",
    "weapon.flail",
    "weapon.dagger",
    "weapon.claw",
    "weapon.talisman",
];

/// Trade texts (normalised) that feed weapon / armour properties (EE `WEAPON_STATS`,
/// `ARMOUR_STATS`).
const WEAPON_PROP_STATS: &[&str] = &[
    "Adds # to # Physical Damage",
    "#% increased Physical Damage",
    "#% increased Attack Speed",
    "#% to Critical Hit Chance",
    "Adds # to # Lightning Damage",
    "Adds # to # Cold Damage",
    "Adds # to # Fire Damage",
    "#% increased Spirit",
];
const ARMOUR_PROP_STATS: &[&str] = &[
    "# to Armour",
    "# to Evasion Rating",
    "# to maximum Energy Shield",
    "#% increased Armour",
    "#% increased Evasion Rating",
    "#% increased Energy Shield",
    "#% increased Armour and Energy Shield",
    "#% increased Armour and Evasion",
    "#% increased Evasion and Energy Shield",
    "#% increased Armour, Evasion and Energy Shield",
    "# to maximum Runic Ward",
    "#% increased Runic Ward",
    "#% increased Block chance",
];

/// Weapon / armour property lines that DPS and defences don't include: their own filter is ticked
/// when the item has the mod.
const CRIT_STAT: &str = "#% to Critical Hit Chance";
const BLOCK_STAT: &str = "#% increased Block chance";

/// Skills every base of a class grants (EE skips them entirely).
const BUILTIN_SKILLS: &[&str] = &["Parry", "Raise Shield", "Spear Throw"];

/// One matched or unmatched line, before defaults.
struct Line {
    text: String,
    section: Section,
    tier: Option<u32>,
    m: Option<StatMatch>,
    /// Ranges of the replaced numbers (advanced only), averaged like the values.
    range: Option<(f64, f64)>,
    dp: bool,
    /// The Ctrl+Alt+C mod block (header) the line belongs to.
    block: Option<usize>,
}

fn match_lines(item: &ParsedItem, ix: &StatIndex) -> Vec<Line> {
    let mut out = Vec::new();
    let mods = &item.mods;
    let mut i = 0;
    while i < mods.len() {
        let g = mods[i].group;
        let mut done = false;
        // Longest first: up to 3 consecutive lines of the same group.
        for len in (1..=3).rev() {
            if i + len > mods.len()
                || mods[i..i + len]
                    .iter()
                    .any(|m| m.group != g || m.section != mods[i].section)
            {
                continue;
            }
            let text = mods[i..i + len]
                .iter()
                .map(|m| m.text.as_str())
                .collect::<Vec<_>>()
                .join("\n");
            if let Some(m) = ix.match_text(&text, mods[i].section, Some(item)) {
                let ranges: Vec<Option<(f64, f64)>> = mods[i..i + len].iter().flat_map(|m| m.ranges.clone()).collect();
                // Advanced text shows a range for every rolled number: a number without one is
                // fixed (EE: bounds = value). A value-1 "an additional" match is fixed too.
                let picked: Vec<(f64, f64)> = if m.replaced.is_empty() && !m.values.is_empty() {
                    m.values.iter().map(|&v| (v, v)).collect()
                } else {
                    m.replaced
                        .iter()
                        .zip(&m.values)
                        .filter_map(|(&k, &v)| {
                            ranges
                                .get(k)
                                .copied()
                                .flatten()
                                .or_else(|| item.advanced.then_some((v, v)))
                        })
                        .collect()
                };
                let range = (!picked.is_empty() && picked.len() == m.values.len()).then(|| {
                    (
                        roll_value(&picked.iter().map(|r| r.0).collect::<Vec<_>>()).unwrap(),
                        roll_value(&picked.iter().map(|r| r.1).collect::<Vec<_>>()).unwrap(),
                    )
                });
                let dp = text.contains('.') && m.values.iter().any(|v| v.fract() != 0.0)
                    || picked.iter().any(|r| r.0.fract() != 0.0 || r.1.fract() != 0.0);
                out.push(Line {
                    text,
                    section: mods[i].section,
                    tier: mods[i].header.as_ref().and_then(|h| h.tier),
                    m: Some(m),
                    range,
                    dp,
                    block: mods[i].header.is_some().then_some(g),
                });
                i += len;
                done = true;
                break;
            }
        }
        if !done {
            out.push(Line {
                text: mods[i].text.clone(),
                section: mods[i].section,
                tier: mods[i].header.as_ref().and_then(|h| h.tier),
                m: None,
                range: None,
                dp: false,
                block: mods[i].header.is_some().then_some(mods[i].group),
            });
            i += 1;
        }
    }
    out
}

fn kind_of(it: &ParsedItem) -> Kind {
    let cat = it.category.as_deref();
    match it.rarity {
        Rarity::Unique => Kind::Unique,
        Rarity::Gem => Kind::Gem,
        Rarity::Currency | Rarity::DivinationCard | Rarity::Quest | Rarity::Other => Kind::Currency,
        _ if it.stack_size.is_some() => Kind::Currency,
        _ if cat == Some("map.waystone") => Kind::Waystone,
        _ if cat == Some("map.tablet") => Kind::Tablet,
        _ if cat.is_none() && it.is_gem() => Kind::Gem,
        Rarity::Normal => Kind::Exact,
        _ if it.unidentified || cat == Some("flask") => Kind::Exact,
        _ if cat.is_none() => Kind::Exact,
        _ => Kind::Equipment,
    }
}

/// EE pseudo rules (enabled-by-default ones and their companions).
struct Pseudo {
    id: &'static str,
    text: &'static str,
    enabled: bool,
    /// (normalised trade text, multiplier)
    sources: &'static [(&'static str, f64)],
    required: Option<&'static str>,
}

const ELE_RES: &[(&str, f64)] = &[
    ("#% to all Elemental Resistances", 3.0),
    ("#% to Fire Resistance", 1.0),
    ("#% to Cold Resistance", 1.0),
    ("#% to Lightning Resistance", 1.0),
    ("#% to Fire and Lightning Resistances", 2.0),
    ("#% to Fire and Cold Resistances", 2.0),
    ("#% to Cold and Lightning Resistances", 2.0),
    ("#% to Fire and Chaos Resistances", 1.0),
    ("#% to Cold and Chaos Resistances", 1.0),
    ("#% to Lightning and Chaos Resistances", 1.0),
];
const PSEUDO: &[Pseudo] = &[
    Pseudo {
        id: "pseudo.pseudo_total_elemental_resistance",
        text: "+#% total Elemental Resistance",
        enabled: true,
        sources: ELE_RES,
        required: None,
    },
    Pseudo {
        id: "pseudo.pseudo_total_fire_resistance",
        text: "+#% total to Fire Resistance",
        enabled: false,
        sources: &[
            ("#% to all Elemental Resistances", 1.0),
            ("#% to Fire Resistance", 1.0),
            ("#% to Fire and Lightning Resistances", 1.0),
            ("#% to Fire and Cold Resistances", 1.0),
            ("#% to Fire and Chaos Resistances", 1.0),
        ],
        required: None,
    },
    Pseudo {
        id: "pseudo.pseudo_total_cold_resistance",
        text: "+#% total to Cold Resistance",
        enabled: false,
        sources: &[
            ("#% to all Elemental Resistances", 1.0),
            ("#% to Cold Resistance", 1.0),
            ("#% to Fire and Cold Resistances", 1.0),
            ("#% to Cold and Lightning Resistances", 1.0),
            ("#% to Cold and Chaos Resistances", 1.0),
        ],
        required: None,
    },
    Pseudo {
        id: "pseudo.pseudo_total_lightning_resistance",
        text: "+#% total to Lightning Resistance",
        enabled: false,
        sources: &[
            ("#% to all Elemental Resistances", 1.0),
            ("#% to Lightning Resistance", 1.0),
            ("#% to Fire and Lightning Resistances", 1.0),
            ("#% to Cold and Lightning Resistances", 1.0),
            ("#% to Lightning and Chaos Resistances", 1.0),
        ],
        required: None,
    },
    Pseudo {
        id: "pseudo.pseudo_total_chaos_resistance",
        text: "+#% total to Chaos Resistance",
        enabled: true,
        sources: &[
            ("#% to Chaos Resistance", 1.0),
            ("#% to Fire and Chaos Resistances", 1.0),
            ("#% to Cold and Chaos Resistances", 1.0),
            ("#% to Lightning and Chaos Resistances", 1.0),
        ],
        required: None,
    },
    Pseudo {
        id: "pseudo.pseudo_total_strength",
        text: "+# total to Strength",
        enabled: false,
        sources: &[
            ("# to all Attributes", 1.0),
            ("# to Strength", 1.0),
            ("# to Strength and Intelligence", 1.0),
            ("# to Strength and Dexterity", 1.0),
        ],
        required: None,
    },
    Pseudo {
        id: "pseudo.pseudo_total_dexterity",
        text: "+# total to Dexterity",
        enabled: false,
        sources: &[
            ("# to all Attributes", 1.0),
            ("# to Dexterity", 1.0),
            ("# to Strength and Dexterity", 1.0),
            ("# to Dexterity and Intelligence", 1.0),
        ],
        required: None,
    },
    Pseudo {
        id: "pseudo.pseudo_total_intelligence",
        text: "+# total to Intelligence",
        enabled: false,
        sources: &[
            ("# to all Attributes", 1.0),
            ("# to Intelligence", 1.0),
            ("# to Strength and Intelligence", 1.0),
            ("# to Dexterity and Intelligence", 1.0),
        ],
        required: None,
    },
    Pseudo {
        id: "pseudo.pseudo_total_life",
        text: "+# total maximum Life",
        enabled: true,
        sources: &[
            ("# to maximum Life", 1.0),
            ("# to all Attributes", 2.0),
            ("# to Strength", 2.0),
            ("# to Strength and Intelligence", 2.0),
            ("# to Strength and Dexterity", 2.0),
        ],
        required: Some("# to maximum Life"),
    },
    Pseudo {
        id: "pseudo.pseudo_total_mana",
        text: "+# total maximum Mana",
        enabled: false,
        sources: &[
            ("# to maximum Mana", 1.0),
            ("# to all Attributes", 2.0),
            ("# to Intelligence", 2.0),
            ("# to Strength and Intelligence", 2.0),
            ("# to Dexterity and Intelligence", 2.0),
        ],
        required: Some("# to maximum Mana"),
    },
    Pseudo {
        id: "pseudo.pseudo_increased_energy_shield",
        text: "#% total increased maximum Energy Shield",
        enabled: false,
        sources: &[("#% increased maximum Energy Shield", 1.0)],
        required: None,
    },
    Pseudo {
        id: "pseudo.pseudo_increased_movement_speed",
        text: "#% increased Movement Speed",
        enabled: true,
        sources: &[("#% increased Movement Speed", 1.0)],
        required: None,
    },
];

/// Builds the price check: the filled-in filter state. `items` = the trade item list (for magic
/// base types and base-type checks), may be empty.
pub fn check(text: &str, ix: &StatIndex, items: &[ItemEntry]) -> Result<PriceCheck> {
    let mut notes = Vec::new();
    let it = read_item(text, ix, items, &mut notes)?;
    let other_text: Vec<String> = it.other.iter().map(|s| s.join("\n")).collect();
    let lines = if reads_mods(&it) {
        match_lines(&it, ix)
    } else {
        Vec::new()
    };
    let cx = Ctx::new(&it, &lines);

    let mut rows: Vec<StatRow> = lines.iter().map(|l| line_row(&cx, l)).collect();
    let mut pseudo = pseudo_totals(&cx, &mut rows);
    if cx.kind == Kind::Tablet
        && let Some(r) = tablet_uses_row(&lines)
    {
        pseudo.rows.push(r);
    }
    if cx.kind == Kind::Unique {
        tick_unique_rolls(&mut rows, &lines);
    }

    let mut st = FilterState::default();
    let mut search = Search {
        name: None,
        type_: Some(it.base_type.clone()),
        use_category: false,
    };
    item_level_filter(&mut st, &cx);
    kind_filters(&mut st, &cx, &mut search, &mut notes);
    requirement_filters(&mut st, &cx);
    quality_filter(&mut st, &cx);
    rune_socket_filter(&mut st, &cx);
    property_filters(&mut st, &cx);
    state_filters(&mut st, &cx);
    check_item_list(&mut search, items, it.category.is_some(), &mut notes);
    search_notes(&cx, &mut notes);
    set_search(&mut st, &search, it.category.as_deref());
    st.stats = stat_groups(&cx, rows, pseudo);
    unrevealed_filters(&mut st, &it);

    let kind = cx.kind;
    Ok(PriceCheck {
        matched: lines.iter().filter(|l| l.m.is_some()).count(),
        lines: lines.len(),
        other_text,
        notes,
        kind,
        item: it,
        state: st,
        exchange_div: None,
    })
}

/// What the phases after matching read: the item, its kind and lines, and what follows from them.
struct Ctx<'a> {
    it: &'a ParsedItem,
    kind: Kind,
    lines: &'a [Line],
    /// Percent below the roll a line's minimum starts at.
    pct: f64,
    /// Magic / rare weapons with damage, speed or spirit: their property mods are searched as
    /// the DPS filters.
    weapon_props: bool,
    /// Magic / rare armour pieces with defences: their property mods are searched as the defence
    /// filters.
    armour_props: bool,
}

impl<'a> Ctx<'a> {
    fn new(it: &'a ParsedItem, lines: &'a [Line]) -> Self {
        let kind = kind_of(it);
        let pct = match kind {
            Kind::Tablet => 0.0,
            Kind::Exact => EXACT_RANGE_PCT,
            _ if it.rarity == Rarity::Magic && !it.is_modifiable() => 0.0,
            _ => STAT_RANGE_PCT,
        };
        let weapon_props = kind == Kind::Equipment
            && it.is_weapon()
            && (it.weapon.physical.is_some()
                || !it.weapon.elemental.is_empty()
                || it.weapon.aps.is_some()
                || it.spirit.is_some());
        let armour_props = kind == Kind::Equipment
            && it.is_armour()
            && (it.armour.armour.is_some()
                || it.armour.evasion.is_some()
                || it.armour.energy_shield.is_some()
                || it.armour.block.is_some());
        Ctx {
            it,
            kind,
            lines,
            pct,
            weapon_props,
            armour_props,
        }
    }

    /// Kinds searched as gear (requirements, sockets, properties, listing age).
    fn gear(&self) -> bool {
        matches!(self.kind, Kind::Equipment | Kind::Exact | Kind::Unique)
    }

    /// Normal, magic or rare.
    fn nmr(&self) -> bool {
        matches!(self.it.rarity, Rarity::Normal | Rarity::Magic | Rarity::Rare)
    }

    fn cat(&self) -> Option<&'a str> {
        self.it.category.as_deref()
    }
}

/// What the search box gets (name / base) and whether the category is ticked.
struct Search {
    name: Option<String>,
    type_: Option<String>,
    use_category: bool,
}

/// Rarities whose lines are mods matched to trade stats.
fn reads_mods(it: &ParsedItem) -> bool {
    matches!(
        it.rarity,
        Rarity::Normal | Rarity::Magic | Rarity::Rare | Rarity::Unique
    )
}

/// Parses the text; finds a magic item's base type in the trade item list, and turns plain
/// Ctrl+C sections with a line matching an explicit stat into explicit mods.
fn read_item(text: &str, ix: &StatIndex, items: &[ItemEntry], notes: &mut Vec<String>) -> Result<ParsedItem> {
    let mut it = item::parse(text)?;
    if it.rarity == Rarity::Magic && !it.unidentified {
        let bases: Vec<&str> = items
            .iter()
            .filter(|e| e.name.is_none())
            .map(|e| e.type_.as_str())
            .collect();
        match item::resolve_magic_base(&it.name, &bases) {
            Some(b) => it.base_type = b,
            None => notes.push(format!(
                "Base type of \"{}\" not found in the trade item list (download item data); searching by category.",
                it.name
            )),
        }
    }
    // Plain explicit mods: sections with at least one matching line.
    if reads_mods(&it) && !it.advanced {
        for idx in (0..it.other.len()).rev() {
            if it.other[idx].iter().any(|l| {
                ix.match_text(&item::strip_ranges(l).0, Section::Explicit, Some(&it))
                    .is_some()
            }) {
                item::other_as_explicit(&mut it, idx);
            }
        }
        it.mods.sort_by_key(|m| m.group);
    }
    Ok(it)
}

/// The stat row of one line: its trade stat, minimum, default tick and note for the item's kind.
fn line_row(cx: &Ctx, l: &Line) -> StatRow {
    let kind = cx.kind;
    let mut row = StatRow {
        line: l.text.clone(),
        kind: "mod".into(),
        group: l.section.group().into(),
        section: Some(l.section),
        tier: l.tier,
        ..Default::default()
    };
    let Some(m) = &l.m else {
        row.note = Some("unmatched: no trade stat with this text".into());
        return row;
    };
    row.ids = m.ids.clone();
    row.trade_text = Some(m.trade_text.clone());
    row.negated = m.negated;
    row.option = m.option;
    if m.approx {
        row.note = Some("matched ignoring singular/plural".into());
    }
    if m.ids.len() > 1 {
        row.note = Some(format!("{} trade stats share this text: any of them", m.ids.len()));
    }
    if l.section == Section::Skill && BUILTIN_SKILLS.iter().any(|s| l.text.ends_with(s)) {
        row.note = Some("skill every base of this class grants: not searched".into());
        return row;
    }
    let value = if m.option { None } else { roll_value(&m.values) };
    row.value = value;
    if let Some(v) = value {
        row.min = Some(line_min(cx, l, v));
    }
    row.enabled = line_ticked(kind, l);
    if kind == Kind::Equipment && matches!(l.section, Section::Implicit | Section::Enchant) {
        row.note.get_or_insert_with(|| {
            if l.section == Section::Implicit {
                "implicit: comes with the base, not counted"
            } else {
                "enchant: not counted"
            }
            .into()
        });
    }
    if kind == Kind::Tablet && l.section == Section::Implicit {
        row.note = Some("tablet implicit: not searched by default (EE)".into());
    }
    if kind == Kind::Equipment && l.section == Section::Rune {
        row.note.get_or_insert_with(|| "rune / soul core".into());
    }
    if kind == Kind::Waystone {
        row.enabled = false;
    }
    if (cx.weapon_props && WEAPON_PROP_STATS.contains(&m.key.as_str()))
        || (cx.armour_props && ARMOUR_PROP_STATS.contains(&m.key.as_str()))
    {
        row.enabled = false;
        row.note = Some(
            match m.key.as_str() {
                CRIT_STAT => "counted in the critical hit chance filter",
                BLOCK_STAT => "counted in the block filter",
                _ if cx.weapon_props => "counted in the DPS filters",
                _ => "counted in the defence filters",
            }
            .into(),
        );
    }
    // Uniques: only variable rolls (advanced text) are worth a filter.
    if kind == Kind::Unique && !l.range.is_some_and(|r| r.0 != r.1) {
        row.note.get_or_insert_with(|| {
            if cx.it.advanced {
                "constant roll"
            } else {
                "no roll range in Ctrl+C text"
            }
            .into()
        });
    }
    row
}

/// A line's minimum in the item's terms, from its roll `v` and, when the text shows it, its range.
fn line_min(cx: &Ctx, l: &Line, v: f64) -> f64 {
    let p = if cx.kind == Kind::Unique {
        // Perfect roll -> exact (EE).
        if l.range.is_some_and(|r| v >= r.1) { 0.0 } else { cx.pct }
    } else if l.range.is_some_and(|r| r.0 == r.1) {
        0.0
    } else {
        cx.pct
    };
    match (cx.kind, l.range) {
        (Kind::Unique, Some(r)) => percent_roll_delta(v, r.1 - r.0, -p, false, l.dp).max(r.0.min(v)),
        // With the tier's range known (Ctrl+Alt+C), "same tier or
        // better" = the tier's lower bound; plain Ctrl+C text keeps roll − 10%.
        // A value past its tier's top (sanctified: × up to 1.2) is worth more than the
        // tier: roll − 10%, never under the tier's lower bound.
        (Kind::Equipment | Kind::Exact, Some(r)) if v > r.1 => percent_roll(v, -p, false, l.dp).max(r.0),
        (Kind::Equipment | Kind::Exact, Some(r)) => r.0.min(v),
        (_, Some(r)) => percent_roll(v, -p, false, l.dp).max(r.0.min(v)),
        (_, None) => percent_roll(v, -p, false, l.dp),
    }
}

/// Whether a matched line starts ticked, by kind and section (before the notes that untick it).
fn line_ticked(kind: Kind, l: &Line) -> bool {
    match kind {
        Kind::Tablet => matches!(
            l.section,
            Section::Explicit | Section::Fractured | Section::Desecrated | Section::Crafted
        ),
        // EE exact preset: explicit only for tier <= 2 (advanced text), runes not kept.
        Kind::Exact => match l.section {
            Section::Explicit => l.tier.is_some_and(|t| t <= 2),
            Section::Rune => false,
            _ => true,
        },
        // Every mod of the item starts ticked (in the "at least N of these"
        // group, see `equipment_stat_groups`). Runes/soul cores are socketed by the owner, not
        // part of the item, so they stay off.
        // Implicits come with the base and enchants are added on top:
        // counted, they let a listing miss one of the item's own mods. Listed, off.
        Kind::Equipment => !matches!(l.section, Section::Rune | Section::Implicit | Section::Enchant),
        _ => false,
    }
}

/// The pseudo total rows and, per row, the indices into the lines it sums.
#[derive(Default)]
struct Pseudos {
    rows: Vec<StatRow>,
    sources: Vec<Vec<usize>>,
}

/// One pseudo total of the item's lines.
struct PseudoTotal {
    row: StatRow,
    /// Indices into the lines of the lines it sums.
    sources: Vec<usize>,
    /// Per summed line, what it adds to the total (`StatRow::totals`).
    parts: Vec<(usize, TotalPart)>,
}

/// Pseudo totals (EE filterPseudo) for magic/rare equipment, and for uniques of classes without
/// rune sockets (EE: `!getMaxSockets(item)`) when the text has roll ranges. Each summed line's
/// row (`rows`, one per line) gets the total in its `totals`.
fn pseudo_totals(cx: &Ctx, rows: &mut [StatRow]) -> Pseudos {
    let mut out = Pseudos::default();
    let it = cx.it;
    if !(cx.kind == Kind::Equipment
        || (cx.kind == Kind::Unique && it.advanced && normal_sockets(it.category.as_deref()) == 0))
    {
        return out;
    }
    for p in PSEUDO {
        let Some(t) = pseudo_total(cx, p) else { continue };
        for (li, part) in t.parts {
            rows[li].totals.push(part);
        }
        // A pseudo of a single line duplicates that line; keep it (EE does) but note it.
        out.sources.push(t.sources);
        out.rows.push(t.row);
    }
    out
}

/// One pseudo rule over the item's lines; None when no line feeds it, its required line is
/// missing, or it is constant on a unique.
fn pseudo_total(cx: &Ctx, p: &Pseudo) -> Option<PseudoTotal> {
    let kind = cx.kind;
    let mut sum = 0.0;
    let (mut lo, mut hi) = (0.0, 0.0);
    let mut n = 0;
    let mut src = Vec::new();
    let mut all_ranged = true;
    let mut only_rune = true;
    let mut only_implicit = true;
    let mut has_required = p.required.is_none();
    let mut parts = Vec::new();
    for (li, l) in cx.lines.iter().enumerate() {
        let Some(m) = &l.m else { continue };
        let Some(&(_, mult)) = p.sources.iter().find(|(k, _)| *k == m.key) else {
            continue;
        };
        let Some(v) = roll_value(&m.values) else { continue };
        let v = if m.negated { -v } else { v };
        sum += v * mult;
        match l.range {
            Some(r) => {
                let (a, b) = if m.negated { (-r.1, -r.0) } else { r };
                lo += a * mult;
                hi += b * mult;
            }
            None => all_ranged = false,
        }
        n += 1;
        src.push(li);
        parts.push((
            li,
            TotalPart {
                id: p.id.to_string(),
                mult,
            },
        ));
        only_rune &= l.section == Section::Rune;
        only_implicit &= l.section == Section::Implicit;
        has_required |= p.required == Some(m.key.as_str());
    }
    if n == 0 || !has_required {
        return None;
    }
    let mut enabled = p.enabled;
    if p.id.ends_with("chaos_resistance") && only_rune {
        enabled = false;
    }
    if p.id.ends_with("movement_speed") && only_implicit {
        enabled = false;
    }
    let range = (all_ranged && cx.it.advanced).then_some((lo, hi));
    if kind == Kind::Unique && range.is_none_or(|r| r.0 == r.1) {
        return None; // constant on a unique (EE hides it)
    }
    let min = match (kind, range) {
        (Kind::Unique, Some(r)) => percent_roll_delta(sum, r.1 - r.0, -STAT_RANGE_PCT, false, false).max(r.0),
        // Every component's tier range known: the sum of their lower bounds, but never more
        // than 10% under the total (stacked floors would take 39 → 32 on a ring).
        (_, Some(r)) => percent_roll(sum, -cx.pct, false, false).max(r.0).min(sum),
        _ => percent_roll(sum, -cx.pct, false, false),
    };
    Some(PseudoTotal {
        row: StatRow {
            line: p
                .text
                .replace("+#", &format!("+{}", fmt_num(sum)))
                .replace('#', &fmt_num(sum)),
            kind: "pseudo".into(),
            group: "pseudo".into(),
            ids: vec![p.id.to_string()],
            trade_text: Some(p.text.to_string()),
            value: Some(sum),
            min: Some(min),
            enabled,
            note: Some(format!("sum of {n} line{}", if n == 1 { "" } else { "s" })),
            ..Default::default()
        },
        sources: src,
        parts,
    })
}

/// A tablet's "uses remaining" line as the trade site's pseudo stat (on, at its exact value).
fn tablet_uses_row(lines: &[Line]) -> Option<StatRow> {
    let u = lines.iter().find_map(|l| {
        let m = l.m.as_ref()?;
        (m.key.contains("use remaining") || m.key.contains("uses remaining"))
            .then(|| roll_value(&m.values))
            .flatten()
    })?;
    Some(StatRow {
        line: format!("{} uses remaining", fmt_num(u)),
        kind: "pseudo".into(),
        group: "pseudo".into(),
        ids: vec!["pseudo.pseudo_number_of_uses_remaining".into()],
        trade_text: Some("# uses remaining (Tablets)".into()),
        value: Some(u),
        min: Some(u),
        enabled: true,
        ..Default::default()
    })
}

/// Uniques: ≤ 3 variable rows → all on (EE finalFilterTweaks); with more, the rolls in the top
/// quarter of their range. `rows` = one per line.
fn tick_unique_rolls(rows: &mut [StatRow], lines: &[Line]) {
    let visible: Vec<usize> = rows
        .iter()
        .enumerate()
        // Variable = the line's own range, not its note: a line with an earlier note ("2 trade stats
        // share this text", e.g. "+10 to all Attributes") still gets "constant roll".
        .filter(|&(i, r)| {
            !r.ids.is_empty()
                && r.section != Some(Section::Rune)
                && lines.get(i).and_then(|l| l.range).is_some_and(|g| g.0 != g.1)
                && r.note.as_deref().is_none_or(|n| !n.starts_with("skill every"))
        })
        .map(|(i, _)| i)
        .collect();
    if !visible.is_empty() && visible.len() <= 3 {
        for i in visible {
            rows[i].enabled = true;
        }
    } else {
        // More rolls than that: the name alone finds the worst rolls first, so the
        // rolls in the top quarter of their range (what the item is priced on) are ticked.
        for i in visible {
            let (Some(v), Some(r)) = (rows[i].value, lines[i].range) else {
                continue;
            };
            if r.1 != r.0 && (v - r.0) / (r.1 - r.0) >= UNIQUE_GOOD_ROLL {
                rows[i].enabled = true;
                rows[i]
                    .note
                    .get_or_insert_with(|| "roll in the top quarter of its range".into());
            }
        }
    }
}

/// Item level: on only for bases (the exact preset), capped where more doesn't change mods.
fn item_level_filter(st: &mut FilterState, cx: &Ctx) {
    let it = cx.it;
    let Some(il) = it.item_level else { return };
    let cap = max_useful_ilvl(cx.cat());
    let flaskish = matches!(cx.cat(), Some("flask" | "flask.charm"));
    // Only bases (normal, unidentified magic: the exact preset) search by item level; a
    // finished item's mods matter more than the level it dropped at.
    let on = cap > 1 && cx.kind == Kind::Exact && !flaskish && matches!(it.rarity, Rarity::Normal | Rarity::Magic);
    let v = if cap > 1 { il.min(cap) } else { il };
    let note = (cap > 1 && il > cap).then(|| format!("item level {il}; above {cap} doesn't change mods"));
    put(st, "type_filters.ilvl", Some(v as f64), None, None, on, note);
}

/// The filters each kind searches by (stack size, gem level, map tier, rarity, …) and the search
/// box's gem or unique name.
fn kind_filters(st: &mut FilterState, cx: &Ctx, search: &mut Search, notes: &mut Vec<String>) {
    let it = cx.it;
    match cx.kind {
        Kind::Currency => currency_filters(st, it, notes),
        Kind::Gem => {
            search.type_ = Some(it.name.clone());
            gem_filters(st, it);
        }
        Kind::Unique => {
            search.name = (!it.unidentified).then(|| it.name.clone());
            if it.unidentified {
                put(st, "type_filters.rarity", None, None, Some("unique"), true, None);
                put(st, "misc_filters.identified", None, None, Some("false"), true, None);
            }
        }
        Kind::Waystone => {
            search.use_category = true;
            waystone_filters(st, it);
        }
        // Searched by base type and its "uses remaining" row (`tablet_uses_row`).
        Kind::Tablet => {}
        Kind::Exact => exact_filters(st, it),
        Kind::Equipment => {
            search.use_category = it.category.is_some();
            equipment_filters(st, it);
        }
    }
}

/// Currency: the exchange note and the stack size (off).
fn currency_filters(st: &mut FilterState, it: &ParsedItem, notes: &mut Vec<String>) {
    // Observed live: "Divine Orb" had 0 instant-buyout listings and 42 "instant or
    // online" ones, mostly priced in odd currency (EE sends currency to the bulk exchange).
    notes.push("Currency mostly trades on the in-game exchange: instant-buyout listings are rare and online ones often troll-priced (the Market tab has the exchange rate).".into());
    if let Some((n, _)) = it.stack_size {
        notes.push(format!(
            "Stack of {n}: listings may price the stack or one unit (unverified)."
        ));
        put(st, "misc_filters.stack_size", Some(n as f64), None, None, false, None);
    }
}

/// Gems: level ≥ value when ≥ 19, quality when ≥ 16, support sockets when ≥ 3, not corrupted.
fn gem_filters(st: &mut FilterState, it: &ParsedItem) {
    if let Some(l) = it.gem_level {
        put(st, "misc_filters.gem_level", Some(l as f64), None, None, l >= 19, None);
    }
    if let Some(v) = it.quality {
        put(st, "type_filters.quality", Some(v as f64), None, None, v >= 16, None);
    }
    if let Some(s) = it.gem_sockets {
        put(st, "misc_filters.gem_sockets", Some(s as f64), None, None, s >= 3, None);
    }
    if !it.corrupted {
        put(st, "misc_filters.corrupted", None, None, Some("false"), true, None);
    }
}

/// Waystones: the tier (min = max), area level filled in (off).
fn waystone_filters(st: &mut FilterState, it: &ParsedItem) {
    if let Some(t) = it.map_tier {
        put(
            st,
            "map_filters.map_tier",
            Some(t as f64),
            Some(t as f64),
            None,
            true,
            None,
        );
    }
    if let Some(a) = it.area_level {
        put(st, "misc_filters.area_level", Some(a as f64), None, None, false, None);
    }
}

/// The exact preset: the rarity, not fractured, the unidentified tier (on from tier 5).
fn exact_filters(st: &mut FilterState, it: &ParsedItem) {
    let rarity = match it.rarity {
        Rarity::Normal => "normal",
        Rarity::Magic => "magic",
        _ => "nonunique",
    };
    put(st, "type_filters.rarity", None, None, Some(rarity), true, None);
    if !it.fractured {
        put(st, "misc_filters.fractured_item", None, None, Some("false"), true, None);
    }
    if let Some(t) = it.unidentified_tier {
        put(
            st,
            "misc_filters.unidentified_tier",
            Some(t as f64),
            None,
            None,
            t >= 5,
            None,
        );
    } else if it.unidentified {
        put(st, "misc_filters.identified", None, None, Some("false"), false, None);
    }
}

/// Magic / rare equipment: the rarity (rare for rares, magic for corrupted adorned jewels).
fn equipment_filters(st: &mut FilterState, it: &ParsedItem) {
    let adorned_jewel = it.rarity == Rarity::Magic && it.category.as_deref() == Some("jewel");
    // A rare's comps are rares: a magic item with two of its lines would match.
    let rarity = if adorned_jewel {
        "magic"
    } else if it.rarity == Rarity::Rare {
        "rare"
    } else {
        "nonunique"
    };
    put(st, "type_filters.rarity", None, None, Some(rarity), true, None);
    if adorned_jewel && it.corrupted {
        put(st, "misc_filters.corrupted", None, None, Some("true"), true, None);
    }
}

/// Requirements: "no harder to equip than this one" (max = the item's), off.
fn requirement_filters(st: &mut FilterState, cx: &Ctx) {
    if !cx.gear() {
        return;
    }
    let Some(r) = &cx.it.requires else { return };
    for (f, v) in [("lvl", r.level), ("str", r.str), ("dex", r.dex), ("int", r.int)] {
        if v > 0 {
            put(st, &format!("req_filters.{f}"), None, Some(v as f64), None, false, None);
        }
    }
}

/// Quality (EE createFilters, non-gems): on past the usual maximum.
fn quality_filter(st: &mut FilterState, cx: &Ctx) {
    let cat = cx.cat();
    if cx.kind == Kind::Gem {
        return;
    }
    let Some(qv) = cx.it.quality else { return };
    let useful =
        cat.is_some_and(|c| c.starts_with("weapon.") || c.starts_with("armour.") || c == "flask" || c == "flask.charm");
    let on = if cat == Some("flask") {
        qv > 20
    } else if cat == Some("flask.charm") {
        qv >= 10
    } else {
        // Over-quality (Vaal infusers, 21–30%) is part of the value on magic / rare gear too
        // (30-quality magic wands sell for 55–100 div); on jewellery it's catalyst quality past 20
        // (Essence of the Breach's +20% max quality, 40% rings). Whether the site's quality
        // filter reads catalyst quality is unverified.
        let jewellery = cat.is_some_and(|c| c.starts_with("accessory."));
        qv > 20 && (useful || jewellery) && matches!(cx.kind, Kind::Exact | Kind::Equipment)
    };
    put(st, "type_filters.quality", Some(qv as f64), None, None, on, None);
}

/// Rune sockets: on when more than the base allows or when corrupted.
fn rune_socket_filter(st: &mut FilterState, cx: &Ctx) {
    let it = cx.it;
    if let Some(s) = it.rune_sockets.filter(|&s| s > 0)
        && cx.gear()
    {
        let normal = normal_sockets(cx.cat());
        put(
            st,
            "equipment_filters.rune_sockets",
            Some(s as f64),
            None,
            None,
            s > normal || it.corrupted,
            None,
        );
    }
}

/// Weapon / armour properties (EE filterItemProp): on for magic/rare only; filled in (off) for
/// uniques and normal items so they can be ticked.
fn property_filters(st: &mut FilterState, cx: &Ctx) {
    if !cx.gear() {
        return;
    }
    let it = cx.it;
    // Modifiable items are searched at 20% quality.
    let quality_factor = if it.is_modifiable() {
        let qv = it.quality.unwrap_or(0) as f64;
        (1.0 + qv.max(20.0) / 100.0) / (1.0 + qv / 100.0)
    } else {
        1.0
    };
    if it.is_weapon() {
        weapon_filters(st, cx, quality_factor);
    }
    if it.is_armour() {
        armour_filters(st, cx, quality_factor);
    }
}

/// The item has this property's mod (not from a rune).
fn has_mod(lines: &[Line], key: &str) -> bool {
    lines
        .iter()
        .any(|l| l.section != Section::Rune && l.m.as_ref().is_some_and(|m| m.key == key))
}

/// ", at Q20" for the notes of properties raised to 20% quality.
fn q20_note(it: &ParsedItem, quality_factor: f64) -> &'static str {
    if it.is_modifiable() && quality_factor > 1.0 {
        ", at Q20"
    } else {
        ""
    }
}

/// Weapons: DPS (total, elemental, physical), attack speed, crit, reload time, spirit.
fn weapon_filters(st: &mut FilterState, cx: &Ctx, quality_factor: f64) {
    let it = cx.it;
    let props_on = cx.kind == Kind::Equipment;
    let q20 = q20_note(it, quality_factor);
    let aps = it.weapon.aps.unwrap_or(0.0);
    let phys = it.weapon.physical.map(|(a, b)| (a + b) / 2.0).unwrap_or(0.0);
    let ele: f64 = it.weapon.elemental.iter().map(|(a, b)| (a + b) / 2.0).sum();
    let pdps = phys * quality_factor * aps;
    let edps = ele * aps;
    let dps = pdps + edps;
    let r1 = |v: f64| (v * 10.0).round() / 10.0;
    let below = |v: f64| Some(percent_roll(r1(v), -STAT_RANGE_PCT, false, false));
    if dps > 0.0 {
        put(
            st,
            "equipment_filters.dps",
            below(dps),
            None,
            None,
            props_on && ele > 0.0,
            Some(format!("now {:.1}{q20}", dps)),
        );
    }
    if ele > 0.0 && aps > 0.0 {
        put(
            st,
            "equipment_filters.edps",
            below(edps),
            None,
            None,
            props_on && edps / dps >= 0.15,
            Some(format!("now {:.1}", edps)),
        );
    }
    if phys > 0.0 && aps > 0.0 {
        let important = cx.cat().is_some_and(|c| PHYS_WEAPONS.contains(&c));
        put(
            st,
            "equipment_filters.pdps",
            below(pdps),
            None,
            None,
            props_on && important && pdps / dps >= 0.67,
            Some(format!("now {:.1}{q20}", pdps)),
        );
    }
    if let Some(a) = it.weapon.aps {
        put(
            st,
            "equipment_filters.aps",
            Some(percent_roll(a, -STAT_RANGE_PCT, false, true)),
            None,
            None,
            false,
            Some(format!("now {a}")),
        );
    }
    if let Some(c) = it.weapon.crit {
        put(
            st,
            "equipment_filters.crit",
            Some(percent_roll(c, -STAT_RANGE_PCT, false, true)),
            None,
            None,
            props_on && has_mod(cx.lines, CRIT_STAT),
            Some(format!("now {c}%")),
        );
    }
    if let Some(r) = it.weapon.reload {
        put(
            st,
            "equipment_filters.reload_time",
            None,
            Some(r),
            None,
            false,
            Some(format!("now {r} s")),
        );
    }
    if let Some(s) = it.spirit {
        put(
            st,
            "equipment_filters.spirit",
            Some(percent_roll(s as f64, -STAT_RANGE_PCT, false, false)),
            None,
            None,
            props_on,
            Some(format!("now {s}")),
        );
    }
}

/// Armour pieces: armour, evasion, energy shield (from a round number), block.
fn armour_filters(st: &mut FilterState, cx: &Ctx, quality_factor: f64) {
    let it = cx.it;
    let props_on = cx.kind == Kind::Equipment;
    let q20 = q20_note(it, quality_factor);
    for (field, v) in [
        ("ar", it.armour.armour),
        ("ev", it.armour.evasion),
        ("es", it.armour.energy_shield),
    ] {
        if let Some(v) = v {
            let q = (v as f64 * quality_factor).round();
            let mut min = percent_roll(q, -STAT_RANGE_PCT, false, false);
            let mut note = format!("now {v}{q20}");
            // Energy shield: buyers search round numbers (e.g. ES helmets at 450 / 500 /
            // 600), so an item just over one competes with everything above it: the
            // minimum is the round number below (steps of 50, 100 from 1000) when that is
            // above the usual 10% under.
            if field == "es" {
                let step = if q >= 1000.0 { 100.0 } else { 50.0 };
                let round = (q / step).floor() * step;
                if round > min {
                    min = round;
                    note.push_str(&format!(", searched from {round}: buyers search round numbers"));
                }
            }
            put(
                st,
                &format!("equipment_filters.{field}"),
                Some(min),
                None,
                None,
                props_on,
                Some(note),
            );
        }
    }
    if let Some(b) = it.armour.block {
        put(
            st,
            "equipment_filters.block",
            Some(percent_roll(b as f64, -STAT_RANGE_PCT, false, false)),
            None,
            None,
            props_on && has_mod(cx.lines, BLOCK_STAT),
            Some(format!("now {b}%")),
        );
    }
}

/// Listing age and the item's states: listed within 2 weeks; not corrupted / mirrored /
/// sanctified (EE createTradeRequest), the item's own "yes" states filled in (off).
fn state_filters(st: &mut FilterState, cx: &Ctx) {
    let (it, kind) = (cx.it, cx.kind);
    // Listed within 2 weeks: listings are asks, and old ones are the asks nobody took (late-league
    // rings can sit 19–28 days unsold), so they aren't comps.
    if cx.gear() {
        put(
            st,
            "trade_filters.indexed",
            None,
            None,
            Some(LISTED_WITHIN),
            true,
            Some("older listings are asks nobody took".into()),
        );
    }
    if matches!(kind, Kind::Equipment | Kind::Exact | Kind::Unique | Kind::Tablet) && !it.unmodifiable && !it.corrupted
    {
        put(st, "misc_filters.corrupted", None, None, Some("false"), true, None);
    }
    if cx.nmr() && !matches!(kind, Kind::Currency | Kind::Gem) {
        if !it.mirrored {
            put(st, "misc_filters.mirrored", None, None, Some("false"), true, None);
        }
        if !it.sanctified && !it.corrupted {
            put(st, "misc_filters.sanctified", None, None, Some("false"), true, None);
        }
    }
    for (flag, f) in [
        (it.corrupted, "corrupted"),
        (it.mirrored, "mirrored"),
        (it.sanctified, "sanctified"),
        (it.fractured, "fractured_item"),
    ] {
        if flag && st.get("misc_filters", f).is_none() {
            put(st, &format!("misc_filters.{f}"), None, None, Some("true"), false, None);
        }
    }
    if cx.gear() && it.mods.iter().any(|m| m.section == Section::Desecrated) {
        put(st, "misc_filters.desecrated", None, None, Some("true"), false, None);
    }
    if matches!(kind, Kind::Waystone | Kind::Tablet) && cx.nmr() {
        put(st, "type_filters.rarity", None, None, Some("nonunique"), true, None);
    }
}

/// Base types / unique names the trade site doesn't list are refused (HTTP 400): checks them
/// against the cached item list and falls back to the category where there is one.
fn check_item_list(search: &mut Search, items: &[ItemEntry], has_category: bool, notes: &mut Vec<String>) {
    if items.is_empty() {
        return;
    }
    if let Some(n) = search.name.clone()
        && !items.iter().any(|e| e.name.as_deref() == Some(n.as_str()))
    {
        notes.push(format!(
            "\"{n}\" is not in the trade item list: the search may be refused."
        ));
    }
    if !search.use_category
        && let Some(t) = search.type_.clone()
        && !items.iter().any(|e| e.type_ == t)
    {
        if has_category && search.name.is_none() {
            search.use_category = true;
            notes.push(format!(
                "Base type \"{t}\" is not in the trade item list: searching the category instead."
            ));
        } else {
            notes.push(format!(
                "Base type \"{t}\" is not in the trade item list: the search may be refused."
            ));
        }
    }
}

/// Notes on how the item is searched: by base type for lack of a category; plain text without
/// tiers or ranges.
fn search_notes(cx: &Ctx, notes: &mut Vec<String>) {
    if cx.kind == Kind::Equipment && cx.cat().is_none() {
        notes.push("Item class without a trade category: searching by base type.".into());
    }
    if !cx.it.advanced && matches!(cx.kind, Kind::Equipment | Kind::Unique) {
        notes.push("Plain Ctrl+C text: no tiers or roll ranges (Ctrl+Alt+C adds them).".into());
    }
}

/// Search box and category: a category search leaves the box empty (as the game does).
fn set_search(st: &mut FilterState, search: &Search, cat: Option<&str>) {
    if let Some(c) = cat {
        put(
            st,
            "type_filters.category",
            None,
            None,
            Some(c),
            search.use_category,
            None,
        );
    }
    st.term = match (&search.name, search.use_category) {
        (Some(n), _) => format!("{n} {}", search.type_.clone().unwrap_or_default())
            .trim()
            .to_string(),
        (None, true) => String::new(),
        (None, false) => search.type_.clone().unwrap_or_default(),
    };
}

/// The stat groups: pseudo totals first (the "totals" EE leads with), then the item's lines in
/// tooltip order; equipment splits them into required rows and a count group.
fn stat_groups(cx: &Ctx, rows: Vec<StatRow>, pseudo: Pseudos) -> Vec<StatGroup> {
    if cx.kind == Kind::Equipment {
        return equipment_stat_groups(cx.lines, rows, pseudo);
    }
    let mut all = pseudo.rows;
    all.extend(rows);
    vec![StatGroup {
        rows: all,
        ..Default::default()
    }]
}

/// Requiring every mod finds identical items, not comparable ones (8 required mods find
/// nothing). Totals (and granted skills, which come with the base) stay required; the item's own
/// lines go in a count group, "at least all but one of the ticked mods" from three mods up, all
/// of them below that. Then the skill level weighted sums.
fn equipment_stat_groups(lines: &[Line], rows: Vec<StatRow>, pseudo: Pseudos) -> Vec<StatGroup> {
    let counted_in = counted_in_totals(lines, &pseudo);
    // Mod blocks with two or more matched lines: hybrids.
    let mut block_lines: std::collections::HashMap<usize, usize> = Default::default();
    for l in lines.iter().filter(|l| l.m.is_some()) {
        if let Some(b) = l.block {
            *block_lines.entry(b).or_default() += 1;
        }
    }
    let (mut required, mut lines_group) = (pseudo.rows, Vec::new());
    for ((l, mut row), counted) in lines.iter().zip(rows).zip(counted_in) {
        if !counted.is_empty() && l.section != Section::Rune {
            row.enabled = false;
            row.note = Some(format!("counted in {}", counted.join(" and ")));
        }
        if l.m.is_some()
            && let Some(b) = l.block.filter(|b| block_lines[b] > 1)
        {
            row.hybrid = Some(b as u32);
        }
        // T1–T2 mods are required: in the count group the one a listing may miss would be,
        // sorted cheapest first, the item's dearest mod.
        let top_tier = row.enabled
            && l.m.is_some()
            && l.tier.is_some_and(|t| t <= REQUIRED_TIER)
            && !matches!(l.section, Section::Implicit | Section::Enchant | Section::Rune);
        if top_tier {
            row.note
                .get_or_insert_with(|| format!("tier {}: required", l.tier.unwrap()));
        }
        if l.section == Section::Skill || top_tier {
            required.push(row)
        } else {
            lines_group.push(row)
        }
    }
    let totals = skill_level_totals(&required.iter().chain(&lines_group).cloned().collect::<Vec<_>>());
    let mut stats = vec![StatGroup {
        rows: required,
        ..Default::default()
    }];
    if lines_group.iter().any(|r| !r.ids.is_empty()) {
        let mut g = StatGroup {
            kind: StatGroupType::Count,
            auto_min: true,
            rows: lines_group,
            ..Default::default()
        };
        g.min = Some(StatGroup::auto_count_min(g.ticked_mods()));
        stats.push(g);
    } else {
        stats[0].rows.extend(lines_group);
    }
    stats.extend(totals);
    stats
}

/// Per line, the names of the ticked totals that replace it: the total elemental resistance, or
/// a total built from that one line (the lines stay listed, unticked); chaos resistance stays a
/// line unless its total is ticked.
fn counted_in_totals(lines: &[Line], pseudo: &Pseudos) -> Vec<Vec<String>> {
    let total_on = |id: &str| pseudo.rows.iter().any(|r| r.enabled && r.ids == [id]);
    let chaos_total = total_on("pseudo.pseudo_total_chaos_resistance");
    let mut counted_in: Vec<Vec<String>> = vec![Vec::new(); lines.len()];
    for (r, src) in pseudo.rows.iter().zip(&pseudo.sources) {
        if r.enabled && (r.ids == ["pseudo.pseudo_total_elemental_resistance"] || src.len() == 1) {
            let name = total_name(r.trade_text.as_deref().unwrap_or(""));
            for &li in src {
                if !counted_in[li].contains(&name) {
                    counted_in[li].push(name.clone());
                }
            }
        }
    }
    for (names, l) in counted_in.iter_mut().zip(lines) {
        // A fire-and-chaos line is in both resistance totals.
        let dual_chaos = l.m.as_ref().is_some_and(|m| m.key.contains("and Chaos"));
        if chaos_total && dual_chaos && names.iter().any(|n| n == "total elemental resistance") {
            *names = vec!["total elemental and chaos resistance".into()];
        }
    }
    counted_in
}

/// Unrevealed desecrated mods ("Desecrated Prefix" / "Desecrated Suffix" lines): an item with
/// them is priced as a gamble, not on its revealed mods (an unrevealed Unborn Lich lists for a
/// Vaal Orb), so the search asks for "Unrevealed: yes" and the same number per side (EE adds the
/// unrevealed count the same way).
fn unrevealed_filters(st: &mut FilterState, it: &ParsedItem) {
    let (p, s) = (it.unrevealed_prefixes, it.unrevealed_suffixes);
    if p + s == 0 {
        return;
    }
    put(
        st,
        "misc_filters.veiled",
        None,
        None,
        Some("true"),
        true,
        Some(format!(
            "{} unrevealed desecrated mod{}",
            p + s,
            if p + s == 1 { "" } else { "s" }
        )),
    );
    for (n, id, text) in [
        (
            p,
            "pseudo.pseudo_number_of_unrevealed_prefix_mods",
            "# Unrevealed Prefix Modifiers",
        ),
        (
            s,
            "pseudo.pseudo_number_of_unrevealed_suffix_mods",
            "# Unrevealed Suffix Modifiers",
        ),
    ] {
        if n == 0 {
            continue;
        }
        let v = f64::from(n);
        let row = StatRow {
            line: text.replace('#', &n.to_string()),
            kind: "pseudo".into(),
            group: "pseudo".into(),
            ids: vec![id.to_string()],
            trade_text: Some(text.to_string()),
            value: Some(v),
            min: Some(v),
            max: Some(v),
            enabled: true,
            note: Some("\"Desecrated Prefix / Suffix\" lines in the item text".into()),
            ..Default::default()
        };
        match st.stats.first_mut() {
            Some(g) => g.rows.push(row),
            None => st.stats.push(StatGroup {
                rows: vec![row],
                ..Default::default()
            }),
        }
    }
}

/// Buyers search the total of "+# to Level of all X Skills" across mods, hybrids and runes (e.g.
/// the rune that makes a wand +6 spell skills is what its buyers search). The trade site has no
/// pseudo stat for it, so it's a weighted sum (weight 1 per line, min = the total): unticked,
/// because anonymous searches refuse weighted sums ("Query is too complex"); tick it for the
/// signed-in "Trade site ↗" link. One group per skill kind with two or more lines.
fn skill_level_totals(rows: &[StatRow]) -> Vec<StatGroup> {
    let mut by: Vec<(String, Vec<StatRow>)> = Vec::new();
    for r in rows.iter().filter(|r| !r.ids.is_empty()) {
        // The stat list writes most without the "+" ("# to Level of all Spell Skills"), a few with it.
        let Some(t) = r
            .trade_text
            .as_deref()
            .map(|t| t.trim_start_matches('+'))
            .filter(|t| t.starts_with("# to Level of all ") && t.ends_with("Skills"))
        else {
            continue;
        };
        match by.iter_mut().find(|(k, _)| k == t) {
            Some((_, v)) => v.push(r.clone()),
            None => by.push((t.to_string(), vec![r.clone()])),
        }
    }
    by.into_iter()
        .filter(|(_, v)| v.len() >= 2)
        .map(|(t, v)| {
            let total: f64 = v.iter().filter_map(|r| r.value).sum();
            let rows = v
                .into_iter()
                .map(|mut r| {
                    r.enabled = true;
                    r.weight = Some(1.0);
                    r.min = None;
                    r.max = None;
                    r.hybrid = None;
                    r.note = None;
                    r
                })
                .collect();
            StatGroup {
                kind: StatGroupType::Weight,
                enabled: false,
                min: Some(total),
                rows,
                note: Some(format!(
                    "total {} = {} (what buyers search); the site refuses weighted sums anonymously: tick it and use Trade site ↗ signed in",
                    t.trim_start_matches("# to ").to_lowercase(),
                    fmt_num(total)
                )),
                ..Default::default()
            }
        })
        .collect()
}

/// "+#% total to Chaos Resistance" → "total chaos resistance", "#% increased Movement Speed" →
/// "total movement speed" (for "counted in …" notes).
fn total_name(trade_text: &str) -> String {
    let t = trade_text
        .trim_start_matches(['+', '#', '%', ' '])
        .to_lowercase()
        .replace("total to ", "total ")
        .replace("increased ", "");
    if t.starts_with("total") {
        t
    } else {
        format!("total {t}")
    }
}

/// Sets one prefilled filter (`group.field`).
fn put(
    st: &mut FilterState,
    path: &str,
    min: Option<f64>,
    max: Option<f64>,
    option: Option<&str>,
    enabled: bool,
    note: Option<String>,
) {
    let (group, field) = path.split_once('.').unwrap();
    debug_assert!(
        PREFILL_FILTERS.contains(&(group, field)),
        "{path} not in PREFILL_FILTERS"
    );
    st.set(
        group,
        field,
        FilterValue {
            enabled,
            min,
            max,
            option: option.map(str::to_string),
            input: None,
            note,
        },
    );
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
