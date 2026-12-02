//! Parser for PoE2 item text (English client), as the game puts it on the clipboard with Ctrl+C
//! (plain) or Ctrl+Alt+C (advanced: `{ Prefix Modifier "Name" (Tier: 2) — Tags }` headers and
//! `value(min-max)` ranges). Ported from Exiled Exchange 2 (`renderer/src/parser/Parser.ts`,
//! `advanced-mod-desc.ts`, `stat-translations.ts` `linesToStatStrings`, English
//! `client_strings.js`; MIT, see THIRD_PARTY.md), without its item database: the item class
//! line gives the trade category, and magic base types are resolved later against the trade
//! site's item list (`resolve_magic_base`).
//!
//! Sections are separated by `--------`. Mod lines are tagged by section: in advanced text by
//! the `{ … }` header, in both formats by the line suffixes the game adds (`(implicit)`,
//! `(rune)`, `(enchant)`, `(fractured)`, `(desecrated)`, `(crafted)`, `(added rune)`), and
//! `Grants Skill: …` lines. Plain explicit lines carry no marker: sections the parser can't
//! place are returned in `other` and the stat matcher decides (a section with at least one
//! matching line is treated as explicit mods, see `price_check`).

use serde::Serialize;

pub const SEPARATOR: &str = "--------";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub enum Rarity {
    Normal,
    Magic,
    Rare,
    Unique,
    Currency,
    Gem,
    #[serde(rename = "Divination Card")]
    DivinationCard,
    Quest,
    Other,
}

/// Where a mod line came from; also picks the trade stat group (`stats.json` group id).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Section {
    Enchant,
    Rune,
    Implicit,
    Explicit,
    Fractured,
    Desecrated,
    Crafted,
    Skill,
}

impl Section {
    pub fn group(self) -> &'static str {
        match self {
            Section::Enchant => "enchant",
            Section::Rune => "rune",
            Section::Implicit => "implicit",
            Section::Explicit => "explicit",
            Section::Fractured => "fractured",
            Section::Desecrated => "desecrated",
            Section::Crafted => "crafted",
            Section::Skill => "skill",
        }
    }
}

/// Header of an advanced (Ctrl+Alt+C) mod block.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct ModHeader {
    /// "prefix" | "suffix" | "unique" | "implicit" | "corrupted" | "enchant" | other text.
    pub kind: String,
    pub name: Option<String>,
    pub tier: Option<u32>,
    pub tags: Vec<String>,
}

/// One stat line (advanced ranges stripped, section suffix removed).
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ModLine {
    pub text: String,
    pub section: Section,
    /// Lines of one advanced mod block (or one plain section) share a group; multi-line stats
    /// are only joined within a group.
    pub group: usize,
    pub header: Option<ModHeader>,
    /// Advanced text only: `(min-max)` per number in `text`, in order (None where absent).
    pub ranges: Vec<Option<(f64, f64)>>,
    /// "— Unscalable Value" suffix (advanced).
    pub unscalable: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Requires {
    pub level: u32,
    pub str: u32,
    pub dex: u32,
    pub int: u32,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct WeaponProps {
    /// "Physical Damage: a-b".
    pub physical: Option<(f64, f64)>,
    /// Fire/cold/lightning ranges ("Elemental Damage: a-b (fire), …" or per-element lines).
    pub elemental: Vec<(f64, f64)>,
    pub chaos: Option<(f64, f64)>,
    pub crit: Option<f64>,
    pub aps: Option<f64>,
    pub reload: Option<f64>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct ArmourProps {
    pub armour: Option<u32>,
    pub evasion: Option<u32>,
    pub energy_shield: Option<u32>,
    pub block: Option<u32>,
}

#[derive(Clone, Debug, Serialize)]
pub struct ParsedItem {
    pub item_class: Option<String>,
    /// Trade category id (`type_filters.category`), from the item class.
    pub category: Option<String>,
    pub rarity: Rarity,
    /// First name line ("Oblivion Strike", "Crackling Temple Maul of the Brute", "Divine Orb").
    pub name: String,
    /// Second name line if present (rare/unique base type), else None.
    pub type_line: Option<String>,
    /// Best guess of the base type: rare/unique → second line; normal → name without
    /// "Superior "/"Exceptional "; magic → name (narrowed by `resolve_magic_base`).
    pub base_type: String,
    pub item_level: Option<u32>,
    pub quality: Option<u32>,
    pub gem_level: Option<u32>,
    pub stack_size: Option<(u32, u32)>,
    /// From "Waystone (Tier N)" / "Waystone Tier: N" / "Map Tier: N".
    pub map_tier: Option<u32>,
    pub area_level: Option<u32>,
    pub requires: Option<Requires>,
    /// "S" sockets on equipment (rune/soul core sockets).
    pub rune_sockets: Option<u32>,
    /// Support sockets on gems.
    pub gem_sockets: Option<u32>,
    pub spirit: Option<u32>,
    pub weapon: WeaponProps,
    pub armour: ArmourProps,
    pub corrupted: bool,
    pub unmodifiable: bool,
    pub unidentified: bool,
    pub unidentified_tier: Option<u32>,
    pub mirrored: bool,
    pub sanctified: bool,
    pub fractured: bool,
    pub foil: bool,
    /// Ctrl+Alt+C text (mod headers present).
    pub advanced: bool,
    pub note: Option<String>,
    /// Unrevealed desecrated mods: the game writes each as a line "Desecrated Prefix" /
    /// "Desecrated Suffix" (EE's `VEILED_PREFIX` / `VEILED_SUFFIX`) in place of its stat.
    pub unrevealed_prefixes: u32,
    pub unrevealed_suffixes: u32,
    pub mods: Vec<ModLine>,
    /// Sections not recognised as properties or tagged mods (plain explicit mods, flavour and
    /// help text). The matcher turns the ones with matching lines into explicit mods.
    pub other: Vec<Vec<String>>,
}

impl ParsedItem {
    pub fn is_weapon(&self) -> bool {
        self.category.as_deref().is_some_and(|c| c.starts_with("weapon."))
    }
    /// Armour pieces with local defences (not quivers).
    pub fn is_armour(&self) -> bool {
        matches!(
            self.category.as_deref(),
            Some(
                "armour.chest"
                    | "armour.boots"
                    | "armour.gloves"
                    | "armour.helmet"
                    | "armour.shield"
                    | "armour.buckler"
                    | "armour.focus"
            )
        )
    }
    pub fn is_gem(&self) -> bool {
        self.rarity == Rarity::Gem || self.category.as_deref().is_some_and(|c| c.starts_with("gem."))
    }
    /// EE `itemIsModifiable` without the item database's `craftable` flag.
    pub fn is_modifiable(&self) -> bool {
        !self.corrupted && !self.mirrored && !self.sanctified && !self.unmodifiable
    }
}

/// PoE2 item classes (the "Item Class:" line) → trade category id (EE `CATEGORY_TO_TRADE_ID`).
/// Classes not listed (currency, fragments, …) get no category; they are searched by base type.
pub const ITEM_CLASSES: &[(&str, &str)] = &[
    ("Amulets", "accessory.amulet"),
    ("Rings", "accessory.ring"),
    ("Belts", "accessory.belt"),
    ("Body Armours", "armour.chest"),
    ("Boots", "armour.boots"),
    ("Gloves", "armour.gloves"),
    ("Helmets", "armour.helmet"),
    ("Shields", "armour.shield"),
    ("Bucklers", "armour.buckler"),
    ("Foci", "armour.focus"),
    ("Quivers", "armour.quiver"),
    ("Bows", "weapon.bow"),
    ("Crossbows", "weapon.crossbow"),
    ("Daggers", "weapon.dagger"),
    ("Claws", "weapon.claw"),
    ("One Hand Axes", "weapon.oneaxe"),
    ("One Hand Maces", "weapon.onemace"),
    ("One Hand Swords", "weapon.onesword"),
    ("Two Hand Axes", "weapon.twoaxe"),
    ("Two Hand Maces", "weapon.twomace"),
    ("Two Hand Swords", "weapon.twosword"),
    ("Spears", "weapon.spear"),
    ("Flails", "weapon.flail"),
    ("Sceptres", "weapon.sceptre"),
    ("Staves", "weapon.staff"),
    ("Quarterstaves", "weapon.warstaff"),
    ("Wands", "weapon.wand"),
    ("Talismans", "weapon.talisman"),
    ("Jewels", "jewel"),
    ("Life Flasks", "flask"),
    ("Mana Flasks", "flask"),
    ("Charms", "flask.charm"),
    ("Skill Gems", "gem.activegem"),
    ("Support Gems", "gem.supportgem"),
    ("Meta Gems", "gem.metagem"),
    ("Waystones", "map.waystone"),
    ("Tablet", "map.tablet"),
    ("Tablets", "map.tablet"),
    ("Map Fragments", "map.fragment"),
];

/// Mod-type suffixes (EE `advanced-mod-desc.ts`), checked in EE's order.
const SUFFIXES: &[(&str, Section)] = &[
    (" (enchant)", Section::Enchant),
    (" (implicit)", Section::Implicit),
    (" (fractured)", Section::Fractured),
    (" (crafted)", Section::Crafted),
    (" (rune)", Section::Rune),
    (" (added rune)", Section::Rune),
    (" (desecrated)", Section::Desecrated),
];
const UNSCALABLE: &str = " — Unscalable Value";
const GRANTS_SKILL: &str = "Grants Skill: ";

fn strip_suffix_section(line: &str) -> Option<(&str, Section)> {
    SUFFIXES
        .iter()
        .find_map(|(suf, s)| line.strip_suffix(suf).map(|t| (t, *s)))
}

/// Splits item text into sections (EE `itemTextToSections`). Trailing whitespace and CRLF are
/// tolerated; empty lines are dropped.
pub fn sections(text: &str) -> Vec<Vec<String>> {
    let mut out: Vec<Vec<String>> = vec![Vec::new()];
    for raw in text.lines() {
        let line = raw.trim_end();
        if line == SEPARATOR {
            out.push(Vec::new());
        } else if !line.trim().is_empty() {
            out.last_mut().unwrap().push(line.to_string());
        }
    }
    out.into_iter().filter(|s| !s.is_empty()).collect()
}

/// Quick check used by the UI's paste handler and the CLI: does this look like copied item text?
pub fn looks_like_item(text: &str) -> bool {
    let first = text.trim_start().lines().next().unwrap_or("");
    (first.starts_with("Item Class: ") || first.starts_with("Rarity: ")) && text.contains(SEPARATOR)
}

fn num_prefix(s: &str) -> Option<f64> {
    let t: String = s
        .trim_start()
        .chars()
        .take_while(|c| c.is_ascii_digit() || *c == '.' || *c == ',' || *c == '+' || *c == '-')
        .collect();
    let t = t.replace(',', "");
    let t = t.trim_start_matches('+');
    t.parse().ok()
}

fn uint_after(line: &str, prefix: &str) -> Option<u32> {
    line.strip_prefix(prefix).and_then(num_prefix).map(|v| v as u32)
}

/// "414-1,043" → (414, 1043).
fn range_pair(s: &str) -> Option<(f64, f64)> {
    let s = s.trim();
    let s = s.split(' ').next().unwrap_or(s);
    let (a, b) = s.split_once('-')?;
    Some((a.replace(',', "").parse().ok()?, b.replace(',', "").parse().ok()?))
}

fn parse_requires(line: &str) -> Requires {
    // EE REQUIRES_LINE: "Requires: Level 79, 89 (unmet) Str, 89 Dex" / "Requires: 78 (unmet) Intelligence".
    let mut r = Requires::default();
    let body = line.trim_start_matches("Requires:").trim();
    for part in body.split(',') {
        let p = part.trim();
        let digits: String = p.chars().filter(|c| c.is_ascii_digit()).collect();
        let Ok(v) = digits.parse::<u32>() else { continue };
        if p.starts_with("Level") {
            r.level = v;
        } else if p.ends_with("Str") || p.ends_with("Strength") {
            r.str = v;
        } else if p.ends_with("Dex") || p.ends_with("Dexterity") {
            r.dex = v;
        } else if p.ends_with("Int") || p.ends_with("Intelligence") {
            r.int = v;
        }
    }
    r
}

/// EE `parseModInfoLine` (English): `{ Fractured Prefix Modifier "Name" (Tier: 2) — Tags }`.
/// Returns the header and the section it implies (None = keep the line's own section).
fn parse_header(line: &str) -> (ModHeader, Option<Section>) {
    let inner = line.trim_start_matches('{').trim_end_matches('}').trim();
    let mut parts = inner.split('\u{2014}').map(str::trim);
    let head = parts.next().unwrap_or("");
    let tags: Vec<String> = parts
        .next()
        .filter(|t| !t.ends_with("% Increased"))
        .map(|t| t.split(", ").map(str::to_string).collect())
        .unwrap_or_default();
    let (mut kind_text, rest) = match head.find('"') {
        Some(i) => (head[..i].trim().to_string(), &head[i..]),
        None => match head.find('(') {
            Some(i) => (head[..i].trim().to_string(), &head[i..]),
            None => (head.trim().to_string(), ""),
        },
    };
    let name = rest
        .strip_prefix('"')
        .and_then(|r| r.split_once('"'))
        .map(|(n, _)| n.to_string())
        .filter(|n| !n.is_empty());
    let tier = rest
        .find("(Tier: ")
        .and_then(|i| num_prefix(&rest[i + 7..]))
        .map(|v| v as u32);
    let mut section = None;
    if let Some(k) = kind_text.strip_prefix("Fractured ") {
        kind_text = k.to_string();
        section = Some(Section::Fractured);
    }
    if let Some(k) = kind_text.strip_prefix("Desecrated ") {
        kind_text = k.to_string();
        section.get_or_insert(Section::Desecrated);
    } else if let Some(k) = kind_text.strip_prefix("Crafted ") {
        kind_text = k.to_string();
        section.get_or_insert(Section::Crafted);
    }
    let kind = match kind_text.as_str() {
        "Prefix Modifier" => "prefix",
        "Suffix Modifier" => "suffix",
        "Unique Modifier" | "Vaal Unique Modifier" => "unique",
        "Implicit Modifier" => {
            section = Some(Section::Implicit);
            "implicit"
        }
        "Corruption Enhancement" => {
            section = Some(Section::Enchant);
            "corrupted"
        }
        "Enhancement" => {
            section = Some(Section::Enchant);
            "enchant"
        }
        other => other,
    }
    .to_string();
    (ModHeader { kind, name, tier, tags }, section)
}

/// Removes advanced-mode `(min-max)` ranges after numbers and returns them per number (EE
/// `_statPlaceholderGenerator`'s value regex). "173(170-179)% increased" → ("173% increased",
/// [Some((170, 179))]); reversed ranges ("48(50-46)") are normalised to (46, 50).
pub fn strip_ranges(s: &str) -> (String, Vec<Option<(f64, f64)>>) {
    let c: Vec<char> = s.chars().collect();
    let (mut out, mut ranges) = (String::new(), Vec::new());
    let mut i = 0;
    while i < c.len() {
        let starts_num = c[i].is_ascii_digit()
            && (i == 0 || !(c[i - 1].is_ascii_digit() || c[i - 1] == ')' || c[i - 1] == '.' || c[i - 1] == ','));
        if !starts_num {
            out.push(c[i]);
            i += 1;
            continue;
        }
        let mut j = i;
        while j < c.len()
            && (c[j].is_ascii_digit() || ((c[j] == '.' || c[j] == ',') && j + 1 < c.len() && c[j + 1].is_ascii_digit()))
        {
            j += 1;
        }
        out.extend(&c[i..j]);
        let mut range = None;
        if j < c.len()
            && c[j] == '('
            && let Some(close) = c[j..].iter().position(|&x| x == ')')
        {
            let inner: String = c[j + 1..j + close].iter().collect();
            // "min-max" (min may be negative) or a single legacy value.
            let split = inner.char_indices().skip(1).find(|&(_, ch)| ch == '-').map(|(k, _)| k);
            let (a, b) = match split {
                Some(k) => (
                    inner[..k].trim().parse::<f64>().ok(),
                    inner[k + 1..].trim().parse::<f64>().ok(),
                ),
                None => {
                    let v = inner.trim().parse::<f64>().ok();
                    (v, v)
                }
            };
            if let (Some(a), Some(b)) = (a, b) {
                range = Some((a.min(b), a.max(b)));
                j += close + 1;
            } else if inner.is_empty() {
                j += close + 1; // "()" when GGG gave no range
            }
        }
        ranges.push(range);
        i = j;
    }
    (out, ranges)
}

/// An unrevealed desecrated mod's line (EE `client_strings` VEILED_PREFIX / VEILED_SUFFIX).
const UNREVEALED_PREFIX: &str = "Desecrated Prefix";
const UNREVEALED_SUFFIX: &str = "Desecrated Suffix";

struct Builder {
    group: usize,
    mods: Vec<ModLine>,
}

impl Builder {
    fn push(&mut self, raw: &str, mut section: Section, header: Option<&ModHeader>) {
        let mut line = raw.trim();
        let unscalable = line.ends_with(UNSCALABLE);
        if unscalable {
            line = &line[..line.len() - UNSCALABLE.len()];
        }
        if let Some((t, s)) = strip_suffix_section(line) {
            line = t;
            // Fractured/desecrated suffix inside an explicit block: the suffix wins (EE).
            section = s;
        }
        let (text, ranges) = strip_ranges(line);
        self.mods.push(ModLine {
            text,
            section,
            group: self.group,
            header: header.cloned(),
            ranges,
            unscalable,
        });
    }
}

/// Lines inside `( … )` reminder text are not stats (EE `linesToStatStrings`).
fn drop_reminders(lines: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut in_reminder = false;
    for l in lines {
        let t = l.trim();
        if t.starts_with('(') {
            in_reminder = true;
        }
        if in_reminder {
            if t.ends_with(')') {
                in_reminder = false;
            }
            continue;
        }
        out.push(l.clone());
    }
    out
}

/// Parses copied item text. Errors only when the text isn't item text at all.
pub fn parse(text: &str) -> anyhow::Result<ParsedItem> {
    let mut secs = sections(text);
    anyhow::ensure!(!secs.is_empty(), "empty item text");
    let plate = secs.remove(0);
    let mut it = read_name_plate(plate, &secs)?;
    let mut b = Builder {
        group: 0,
        mods: Vec::new(),
    };
    for sec in secs {
        if read_flag(&mut it, &sec) || read_info_line(&mut it, &sec) || read_properties(&mut it, &sec) {
            continue;
        }
        read_mods(&mut it, &mut b, &sec);
    }
    it.mods = b.mods;
    Ok(it)
}

/// The first section (item class, rarity, name, type line) → the item with its category and base
/// type; `secs` = the other sections (unidentified, advanced text).
fn read_name_plate(mut plate: Vec<String>, secs: &[Vec<String>]) -> anyhow::Result<ParsedItem> {
    let item_class = plate
        .first()
        .and_then(|l| l.strip_prefix("Item Class: "))
        .map(str::to_string);
    if item_class.is_some() {
        plate.remove(0);
    }
    let rarity_text = plate
        .first()
        .and_then(|l| l.strip_prefix("Rarity: "))
        .map(str::to_string);
    anyhow::ensure!(
        rarity_text.is_some(),
        "not PoE2 item text (no \"Rarity:\" line; only the English client is supported)"
    );
    plate.remove(0);
    let rarity = match rarity_text.as_deref().unwrap() {
        "Normal" => Rarity::Normal,
        "Magic" => Rarity::Magic,
        "Rare" => Rarity::Rare,
        "Unique" => Rarity::Unique,
        "Currency" => Rarity::Currency,
        "Gem" => Rarity::Gem,
        "Divination Card" => Rarity::DivinationCard,
        "Quest" => Rarity::Quest,
        _ => Rarity::Other,
    };
    let name = plate.first().cloned().unwrap_or_default();
    anyhow::ensure!(!name.is_empty(), "item text has no name line");
    let type_line = plate.get(1).cloned();
    let category = item_class
        .as_deref()
        .and_then(|c| ITEM_CLASSES.iter().find(|(k, _)| *k == c).map(|(_, v)| v.to_string()))
        .or_else(|| {
            (rarity == Rarity::Gem)
                .then(|| "gem.activegem".to_string())
                .filter(|_| item_class.is_none())
        });

    let mut base_type = match (&type_line, rarity) {
        (Some(t), Rarity::Rare | Rarity::Unique) => t.clone(),
        _ => name.clone(),
    };
    let unidentified_any = secs.iter().any(|s| s[0].starts_with("Unidentified"));
    if matches!(rarity, Rarity::Normal) || (unidentified_any && rarity != Rarity::Currency) {
        for p in ["Superior ", "Exceptional "] {
            if let Some(b) = base_type.strip_prefix(p) {
                base_type = b.to_string();
            }
        }
    }

    let advanced = secs.iter().flatten().any(|l| l.starts_with('{') && l.ends_with('}'));
    Ok(ParsedItem {
        item_class,
        category,
        rarity,
        map_tier: base_type
            .find("(Tier ")
            .and_then(|i| num_prefix(&base_type[i + 6..]))
            .map(|v| v as u32),
        name,
        type_line,
        base_type,
        item_level: None,
        quality: None,
        gem_level: None,
        stack_size: None,
        area_level: None,
        requires: None,
        rune_sockets: None,
        gem_sockets: None,
        spirit: None,
        weapon: WeaponProps::default(),
        armour: ArmourProps::default(),
        corrupted: false,
        unmodifiable: false,
        unidentified: false,
        unidentified_tier: None,
        mirrored: false,
        sanctified: false,
        fractured: false,
        foil: false,
        advanced,
        note: None,
        unrevealed_prefixes: 0,
        unrevealed_suffixes: 0,
        mods: Vec::new(),
        other: Vec::new(),
    })
}

/// Single-line flag sections (Corrupted, Mirrored, Unidentified (Tier n), Note: …); true when
/// `sec` was one.
fn read_flag(it: &mut ParsedItem, sec: &[String]) -> bool {
    if sec.len() != 1 {
        return false;
    }
    let first = sec[0].trim();
    match first {
        "Corrupted" | "Twice Corrupted" => it.corrupted = true,
        "Unmodifiable" => {
            it.corrupted = true;
            it.unmodifiable = true;
        }
        "Mirrored" => it.mirrored = true,
        "Sanctified" => it.sanctified = true,
        "Fractured Item" => it.fractured = true,
        "Foil Unique" => it.foil = true,
        _ => {
            if let Some(rest) = first.strip_prefix("Unidentified") {
                it.unidentified = true;
                it.unidentified_tier = rest
                    .find("(Tier")
                    .and_then(|i| num_prefix(&rest[i + 5..]))
                    .map(|v| v as u32);
            } else if let Some(n) = first.strip_prefix("Note: ") {
                it.note = Some(n.to_string());
            } else {
                return false;
            }
        }
    }
    true
}

/// Sections read by their first line or one line (requirements, stack size, sockets, item
/// level); true when `sec` was one.
fn read_info_line(it: &mut ParsedItem, sec: &[String]) -> bool {
    let first = sec[0].trim();
    if first.starts_with("Requires:") && !sec.iter().any(|l| l.starts_with("Item Level: ")) {
        // Gems carry a second "Requires: Spear, Bow" line; only the first has numbers.
        it.requires = Some(parse_requires(first));
        return true;
    }
    if let Some(v) = uint_after(first, "Stack Size: ") {
        // "Stack Size: 2,448/40"
        let rest = first.trim_start_matches("Stack Size: ").replace(',', "");
        let max = rest.split('/').nth(1).and_then(|m| m.trim().parse().ok()).unwrap_or(0);
        let v = rest.split('/').next().and_then(|m| m.trim().parse().ok()).unwrap_or(v);
        it.stack_size = Some((v, max));
        return true;
    }
    if let Some(s) = first.strip_prefix("Sockets: ") {
        let n = s.split_whitespace().filter(|t| !t.is_empty()).count() as u32;
        if it.is_gem() {
            it.gem_sockets = Some(n);
        } else {
            it.rune_sockets = Some(s.matches('S').count() as u32);
        }
        return true;
    }
    if let Some(v) = sec.iter().find_map(|l| uint_after(l, "Item Level: ")) {
        it.item_level = Some(v);
        return true;
    }
    false
}

/// Property section (weapon/armour/gem/waystone lines): read if any line is a property; true
/// when `sec` was one.
fn read_properties(it: &mut ParsedItem, sec: &[String]) -> bool {
    let mut is_props = false;
    for (i, l) in sec.iter().enumerate() {
        let l = l.as_str();
        let mut hit = true;
        if let Some(v) = uint_after(l, "Quality: ") {
            it.quality = Some(v);
        } else if let Some(v) = l
            .strip_prefix("Quality (")
            .and_then(|r| r.split_once("): "))
            .and_then(|(_, v)| num_prefix(v))
        {
            // jewellery catalyst quality: "Quality (Caster Modifiers): +34% (augmented)" (EE's form),
            // the Craft tab's "Quality (Sibilant Catalyst): …"
            it.quality = Some(v as u32);
        } else if let Some(r) = l.strip_prefix("Physical Damage: ").and_then(range_pair) {
            it.weapon.physical = Some(r);
        } else if let Some(s) = l.strip_prefix("Elemental Damage: ") {
            it.weapon.elemental.extend(s.split(", ").filter_map(range_pair));
        } else if let Some(r) = ["Fire Damage: ", "Cold Damage: ", "Lightning Damage: "]
            .iter()
            .find_map(|p| l.strip_prefix(p))
            .and_then(range_pair)
        {
            it.weapon.elemental.push(r);
        } else if let Some(r) = l.strip_prefix("Chaos Damage: ").and_then(range_pair) {
            it.weapon.chaos = Some(r);
        } else if let Some(v) = l.strip_prefix("Critical Hit Chance: ").and_then(num_prefix) {
            it.weapon.crit = Some(v);
        } else if let Some(v) = l.strip_prefix("Attacks per Second: ").and_then(num_prefix) {
            it.weapon.aps = Some(v);
        } else if let Some(v) = l.strip_prefix("Reload Time: ").and_then(num_prefix) {
            it.weapon.reload = Some(v);
        } else if let Some(v) = uint_after(l, "Armour: ") {
            it.armour.armour = Some(v);
        } else if let Some(v) = uint_after(l, "Evasion Rating: ") {
            it.armour.evasion = Some(v);
        } else if let Some(v) = uint_after(l, "Energy Shield: ") {
            it.armour.energy_shield = Some(v);
        } else if let Some(v) = uint_after(l, "Block chance: ") {
            it.armour.block = Some(v);
        } else if let Some(v) = uint_after(l, "Spirit: ") {
            it.spirit = Some(v);
        } else if let Some(v) = uint_after(l, "Area Level: ") {
            it.area_level = Some(v);
        } else if let Some(v) = uint_after(l, "Waystone Tier: ").or_else(|| uint_after(l, "Map Tier: ")) {
            it.map_tier = Some(v);
        } else if it.is_gem() && i <= 1 && l.starts_with("Level: ") {
            it.gem_level = uint_after(l, "Level: ");
        } else if [
            "Revives Available: ",
            "Pack Size: ",
            "Magic Monsters: ",
            "Rare Monsters: ",
            "Waystone Drop Chance: ",
            "Item Rarity: ",
            "Monster Rarity: ",
            "Monster Effectiveness: ",
            "Runic Ward: ",
            "Reservation: ",
            "Cost: ",
            "Cooldown Time: ",
            "Cast Time: ",
        ]
        .iter()
        .any(|p| l.starts_with(p))
        {
            // Known property, not used for the query.
        } else {
            hit = false;
        }
        is_props |= hit;
    }
    is_props
}

/// A mod section: counts unrevealed desecrated lines, then adds its lines to `b` (Ctrl+Alt+C mod
/// blocks, or plain lines with a section suffix); a section that is neither goes to `other`.
fn read_mods(it: &mut ParsedItem, b: &mut Builder, sec: &[String]) {
    let mut lines = drop_reminders(sec);
    lines.retain(|l| match l.trim() {
        UNREVEALED_PREFIX => {
            it.unrevealed_prefixes += 1;
            false
        }
        UNREVEALED_SUFFIX => {
            it.unrevealed_suffixes += 1;
            false
        }
        _ => true,
    });
    if lines.is_empty() {
        return;
    }
    let has_header = lines.iter().any(|l| l.starts_with('{') && l.ends_with('}'));
    if has_header {
        let mut header: Option<(ModHeader, Option<Section>)> = None;
        for l in &lines {
            if l.starts_with('{') && l.ends_with('}') {
                b.group += 1;
                header = Some(parse_header(l));
                continue;
            }
            let (h, s) = match &header {
                Some((h, s)) => (Some(h), s.unwrap_or(Section::Explicit)),
                None => (None, Section::Explicit),
            };
            let s = if l.starts_with(GRANTS_SKILL) { Section::Skill } else { s };
            b.push(l, s, h);
        }
        b.group += 1;
        return;
    }
    // Plain lines with suffixes (EE parseModifiersPoe2): a section with an enchant / rune /
    // granted-skill line is all of that kind; otherwise each line's suffix gives its kind
    // and untagged lines are explicit.
    let suffix_of = |l: &str| strip_suffix_section(l.trim_end_matches(UNSCALABLE)).map(|(_, s)| s);
    let whole = lines.iter().find_map(|l| {
        if l.starts_with(GRANTS_SKILL) {
            Some(Section::Skill)
        } else {
            suffix_of(l).filter(|s| matches!(s, Section::Enchant | Section::Rune))
        }
    });
    if whole.is_some() || lines.iter().any(|l| suffix_of(l).is_some()) {
        for l in &lines {
            let s = if l.starts_with(GRANTS_SKILL) {
                Section::Skill
            } else {
                whole.or(suffix_of(l)).unwrap_or(Section::Explicit)
            };
            b.push(l, s, None);
        }
        b.group += 1;
        return;
    }
    it.other.push(lines);
}

/// Turns one of `other`'s sections into explicit mod lines (plain Ctrl+C explicit mods carry no
/// marker; the matcher calls this once it has found a matching line in the section).
pub fn other_as_explicit(item: &mut ParsedItem, idx: usize) {
    let lines = item.other.remove(idx);
    let group = item.mods.iter().map(|m| m.group).max().map(|g| g + 1).unwrap_or(0) + 1000 * (idx + 1);
    let mut b = Builder {
        group,
        mods: Vec::new(),
    };
    for l in &lines {
        let s = if l.starts_with(GRANTS_SKILL) {
            Section::Skill
        } else {
            Section::Explicit
        };
        b.push(l, s, None);
    }
    item.mods.extend(b.mods);
}

/// Magic items: "Crackling Temple Maul of the Brute" → the longest known base type contained in
/// the name on word boundaries (EE `magicBasetype`, against the trade item list).
pub fn resolve_magic_base(name: &str, bases: &[&str]) -> Option<String> {
    let words: Vec<&str> = name.split(' ').collect();
    let mut best: Option<String> = None;
    for start in 0..words.len() {
        for end in start + 1..=words.len() {
            let cand = words[start..end].join(" ");
            if bases.contains(&cand.as_str()) && best.as_ref().is_none_or(|b| cand.len() > b.len()) {
                best = Some(cand);
            }
        }
    }
    best
}
