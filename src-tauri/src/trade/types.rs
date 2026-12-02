//! Request bodies and response shapes of the trade site's `/api/trade2/*` endpoints, taken from
//! Exiled Exchange 2 (`pathofexile-trade.ts`, `background/TradeData.ts`)
//! and checked against saved live samples (see the tests).
//!
//! Listings are **asking prices**, not fills: nothing here says anything sold at that price.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;

/// `query.status.option` for item search (EE `TradeRequest`): "available" = instant buyout or
/// online seller, "securable" = instant buyout only, "online" = online sellers, "any" = include
/// offline.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum SearchStatus {
    Available,
    /// EE's default.
    #[default]
    Securable,
    Online,
    Any,
}

impl std::str::FromStr for SearchStatus {
    type Err = anyhow::Error;
    fn from_str(s: &str) -> anyhow::Result<Self> {
        serde_json::from_value(Value::String(s.to_ascii_lowercase()))
            .map_err(|_| anyhow::anyhow!("status: available | securable | online | any"))
    }
}

/// `{ "error": { "code", "message" } }`, returned with 4xx statuses (and sometimes 200).
#[derive(Debug, Deserialize)]
pub struct ErrorBody {
    pub error: ErrorInfo,
}
#[derive(Debug, Deserialize)]
pub struct ErrorInfo {
    #[serde(default)]
    pub code: i64,
    #[serde(default)]
    pub message: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SearchResult {
    pub id: String,
    #[serde(default)]
    pub result: Vec<String>,
    #[serde(default)]
    pub total: u64,
    #[serde(default)]
    pub inexact: bool,
    /// The site's cost of the query; anonymous searches above its limit are refused with
    /// "Query is too complex" (27 accepted, a 2-filter weighted sum refused).
    #[serde(default)]
    pub complexity: Option<u32>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct FetchResponse {
    #[serde(default)]
    pub result: Vec<Option<FetchResult>>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct FetchResult {
    pub id: String,
    pub item: FetchItem,
    pub listing: Listing,
    #[serde(default)]
    pub gone: bool,
}

#[derive(Clone, Debug, Deserialize)]
pub struct FetchItem {
    #[serde(default)]
    pub name: String,
    #[serde(rename = "typeLine", default)]
    pub type_line: String,
    #[serde(rename = "baseType", default)]
    pub base_type: String,
    #[serde(default)]
    pub rarity: Option<String>,
    #[serde(rename = "frameType", default)]
    pub frame_type: Option<i64>,
    #[serde(rename = "stackSize", default)]
    pub stack_size: Option<u32>,
    #[serde(default)]
    pub ilvl: Option<u32>,
    #[serde(default)]
    pub corrupted: bool,
    #[serde(rename = "doubleCorrupted", default)]
    pub double_corrupted: bool,
    #[serde(default = "yes")]
    pub identified: bool,
    #[serde(rename = "unidentifiedTier", default)]
    pub unidentified_tier: Option<u32>,
    /// Mirrored.
    #[serde(default)]
    pub duplicated: bool,
    #[serde(default)]
    pub sanctified: bool,
    #[serde(default)]
    pub fractured: bool,
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub note: Option<String>,
    /// Rich lines and mod blocks, read leniently (`item_card`): a shape change there must not
    /// break the listing.
    #[serde(default)]
    pub properties: Option<Value>,
    #[serde(default)]
    pub requirements: Option<Value>,
    #[serde(rename = "grantedSkills", default)]
    pub granted_skills: Option<Value>,
    #[serde(rename = "enchantMods", default)]
    pub enchant_mods: Option<Value>,
    #[serde(rename = "runeMods", default)]
    pub rune_mods: Option<Value>,
    #[serde(rename = "implicitMods", default)]
    pub implicit_mods: Option<Value>,
    #[serde(rename = "fracturedMods", default)]
    pub fractured_mods: Option<Value>,
    #[serde(rename = "explicitMods", default)]
    pub explicit_mods: Option<Value>,
    #[serde(rename = "craftedMods", default)]
    pub crafted_mods: Option<Value>,
    #[serde(rename = "desecratedMods", default)]
    pub desecrated_mods: Option<Value>,
    #[serde(rename = "mutatedMods", default)]
    pub mutated_mods: Option<Value>,
    /// Unrevealed desecrated mods: entries (strings or `{description}`) starting "Prefix" or
    /// "Suffix" (EE reads them so; not seen in our samples). Without it an unrevealed Unborn
    /// Lich's card would show only its one unique line.
    #[serde(rename = "veiledMods", default)]
    pub veiled_mods: Option<Value>,
    #[serde(default)]
    pub extended: Option<Value>,
    #[serde(default)]
    pub sockets: Option<Value>,
    /// The runes / soul cores in its augment sockets (each a fetch-shaped item: `typeLine` names it).
    #[serde(rename = "socketedItems", default)]
    pub socketed_items: Option<Value>,
}

fn yes() -> bool {
    true
}

#[derive(Clone, Debug, Deserialize)]
pub struct Listing {
    #[serde(default)]
    pub indexed: String,
    /// Present on instant-buyout listings (EE: `isInstantBuyout = listing.fee != null`).
    #[serde(default)]
    pub fee: Option<Value>,
    #[serde(default)]
    pub price: Option<Price>,
    pub account: Account,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Price {
    pub amount: f64,
    pub currency: String,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Account {
    #[serde(default)]
    pub name: String,
    /// `null`/absent = offline; an object = online, `{status: "afk"}` = AFK (EE `accountStatus`).
    #[serde(default)]
    pub online: Option<Value>,
}

impl Account {
    pub fn status(&self) -> &'static str {
        match &self.online {
            None | Some(Value::Null) | Some(Value::Bool(false)) => "offline",
            Some(v) if v.get("status").and_then(Value::as_str) == Some("afk") => "afk",
            Some(_) => "online",
        }
    }
}

/// One property / requirement line of a listing: `text` with the value(s) already filled in;
/// `color` = the trade site's number colour of the first value (0 plain, 1 augmented, 3
/// physical, 4 fire, 5 cold, 6 lightning, 7 chaos; EE `TradeNumberColors`).
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct CardLine {
    pub label: String,
    pub value: Option<String>,
    pub color: i64,
}

/// One modifier line of a listing.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct CardMod {
    /// enchant | rune | implicit | fractured | explicit | crafted | desecrated | mutated
    pub kind: &'static str,
    pub text: String,
    /// Mod tier from the fetch response ("P3", "S8", "P1 + S2" for hybrids), if given.
    pub tier: Option<String>,
    /// Trade stat id of the line ("explicit.stat_…", the response's `hash` without "stat."), new format only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stat: Option<String>,
    /// The tier's value ranges from the response (`mods[].magnitudes`), the game's own; empty if not given.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub magnitudes: Vec<(f64, f64)>,
    /// The line comes from a mod that also gives another line of this item (a hybrid): its tier
    /// and ranges are the hybrid's, not the plain mod's.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub hybrid: bool,
}

/// Mod names behind a line (`mods[].name`), to spot hybrids (one name on several lines).
fn mod_names(m: &Value) -> Vec<String> {
    m.get("mods")
        .and_then(Value::as_array)
        .map(|ms| {
            ms.iter()
                .filter_map(|x| x.get("name")?.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

/// Stat id and tier ranges of a mod line (new response format: `hash`, `mods[].magnitudes`).
fn mod_ranges(m: &Value) -> (Option<String>, Vec<(f64, f64)>) {
    let stat = m
        .get("hash")
        .and_then(Value::as_str)
        .map(|h| h.strip_prefix("stat.").unwrap_or(h).to_string());
    let mut out = Vec::new();
    if let Some(ms) = m.get("mods").and_then(Value::as_array) {
        for x in ms {
            for g in x.get("magnitudes").and_then(Value::as_array).into_iter().flatten() {
                if let (Some(a), Some(b)) = (g.get("min").and_then(as_num), g.get("max").and_then(as_num)) {
                    out.push((a, b));
                }
            }
        }
    }
    (stat, out)
}
/// Magnitudes come as numbers or numeric strings.
fn as_num(v: &Value) -> Option<f64> {
    v.as_f64().or_else(|| v.as_str().and_then(|s| s.parse().ok()))
}

/// What a listing card shows (EE `parseFetchResult`, laid out like the game's tooltip).
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct ItemCard {
    pub icon: Option<String>,
    /// Damage / crit / APS / defences / quality / waystone tier …, in the response's order.
    pub properties: Vec<CardLine>,
    /// "Level 59, 104 Dex".
    pub requirements: Option<String>,
    pub granted_skills: Vec<String>,
    /// In the game's order: enchant, rune, implicit, then fractured / explicit / crafted /
    /// desecrated / mutated.
    pub mods: Vec<CardMod>,
    /// `extended` totals: weapon DPS, and armour / evasion / ES / ward at maximum quality (what
    /// the equipment filters compare against).
    pub dps: Option<f64>,
    pub pdps: Option<f64>,
    pub edps: Option<f64>,
    pub ar: Option<f64>,
    pub ev: Option<f64>,
    pub es: Option<f64>,
    pub ward: Option<f64>,
    /// Augment (rune) sockets.
    pub sockets: usize,
    /// What's socketed in them, by name (`socketedItems[].typeLine`), in socket order.
    pub socketed: Vec<String>,
    /// Corrupted / Mirrored / Sanctified / Unidentified …
    pub tags: Vec<String>,
    pub note: Option<String>,
}

/// One listing, flattened for the UI/CLI.
#[derive(Clone, Debug, Serialize)]
pub struct ListingRow {
    pub id: String,
    pub name: String,
    pub type_line: String,
    pub base_type: String,
    pub rarity: Option<String>,
    pub stack_size: Option<u32>,
    pub ilvl: Option<u32>,
    pub corrupted: bool,
    pub price_amount: Option<f64>,
    /// Trade-site currency id, e.g. "divine", "exalted".
    pub price_currency: Option<String>,
    /// Display name of the currency from the static data, if cached.
    pub price_currency_name: Option<String>,
    /// Asking price converted to Divine with the exchange valuation (if the currency is known).
    pub price_div: Option<f64>,
    /// ISO time the listing was indexed.
    pub indexed: String,
    /// "online" | "afk" | "offline"
    pub seller: &'static str,
    pub account: String,
    pub instant_buyout: bool,
    /// Gold fee of an instant buyout.
    pub fee: Option<f64>,
    pub gone: bool,
    pub frame_type: Option<i64>,
    pub card: ItemCard,
    /// The item as the game's plain Ctrl+C text (`item_text`), for copying a listing.
    pub text: String,
}

/// Strips the site's markup: `[Physical] Damage` → `Physical Damage`, `[Critical|Critical Hit]`
/// → `Critical Hit` (EE `parseAffixStrings`).
pub fn strip_markup(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(i) = rest.find('[') {
        out.push_str(&rest[..i]);
        match rest[i..].find(']') {
            Some(j) => {
                let inner = &rest[i + 1..i + j];
                out.push_str(inner.rsplit('|').next().unwrap_or(inner));
                rest = &rest[i + j + 1..];
            }
            None => {
                out.push_str(&rest[i..]);
                rest = "";
            }
        }
    }
    out.push_str(rest);
    out
}

/// `values: [["41-76", 0], …]` → (text, colour) pairs.
fn rich_values(line: &Value) -> Vec<(String, i64)> {
    line.get("values")
        .and_then(Value::as_array)
        .map(|vs| {
            vs.iter()
                .filter_map(|v| {
                    let a = v.as_array()?;
                    let t = match a.first()? {
                        Value::String(s) => s.clone(),
                        other => other.to_string(),
                    };
                    Some((t, a.get(1).and_then(Value::as_i64).unwrap_or(0)))
                })
                .collect()
        })
        .unwrap_or_default()
}

/// A property line (displayMode 0 "name: value", 1 "value name", 3 "{0}" placeholders).
fn card_line(line: &Value) -> Option<CardLine> {
    let name = strip_markup(line.get("name")?.as_str()?);
    let vals = rich_values(line);
    let mode = line.get("displayMode").and_then(Value::as_i64).unwrap_or(0);
    let color = vals.first().map(|v| v.1).unwrap_or(0);
    if vals.is_empty() {
        // Item class line ("[Bow]") and other value-less headings aren't shown.
        return None;
    }
    if mode == 3 || name.contains("{0}") {
        let mut t = name.clone();
        for (i, (v, _)) in vals.iter().enumerate() {
            t = t.replace(&format!("{{{i}}}"), v);
        }
        return Some(CardLine {
            label: t,
            value: None,
            color,
        });
    }
    let joined = vals.iter().map(|v| v.0.as_str()).collect::<Vec<_>>().join(", ");
    if mode == 1 {
        return Some(CardLine {
            label: format!("{joined} {name}"),
            value: None,
            color,
        });
    }
    Some(CardLine {
        label: name,
        value: Some(joined),
        color,
    })
}

/// Mod tier of the i-th line of a block: new format (`mods[].tier`, EE getTierV2) or the
/// legacy one (`extended.mods` + `extended.hashes`, EE getTier).
fn mod_tier(m: &Value, i: usize, ext: Option<&Value>, kind: &str) -> Option<String> {
    let join = |ts: Vec<String>| (!ts.is_empty()).then(|| ts.join(" + "));
    if let Some(ms) = m.get("mods").and_then(Value::as_array) {
        return join(
            ms.iter()
                .filter_map(|x| {
                    x.get("tier")
                        .and_then(Value::as_str)
                        .filter(|t| !t.is_empty())
                        .map(str::to_string)
                })
                .collect(),
        );
    }
    let ext = ext?;
    let metas = ext.get("mods")?.get(kind)?.as_array()?;
    let idx = ext
        .get("hashes")?
        .get(kind)?
        .as_array()?
        .get(i)?
        .as_array()?
        .get(1)?
        .as_array()?;
    join(
        idx.iter()
            .filter_map(|n| {
                metas
                    .get(n.as_u64()? as usize)?
                    .get("tier")?
                    .as_str()
                    .map(str::to_string)
            })
            .collect(),
    )
}

pub fn item_card(it: &FetchItem) -> ItemCard {
    let ext = it.extended.as_ref();
    let lines = |v: &Option<Value>| {
        v.as_ref()
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(card_line).collect::<Vec<_>>())
            .unwrap_or_default()
    };
    let mut c = ItemCard {
        icon: it.icon.clone().filter(|u| u.starts_with("https://")),
        properties: lines(&it.properties),
        ..Default::default()
    };
    let reqs: Vec<(String, String)> = it
        .requirements
        .as_ref()
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|r| {
                    Some((
                        strip_markup(r.get("name")?.as_str()?),
                        rich_values(r).first()?.0.clone(),
                    ))
                })
                .collect()
        })
        .unwrap_or_default();
    if !reqs.is_empty() {
        let parts: Vec<String> = reqs
            .iter()
            .enumerate()
            .map(|(i, (n, v))| {
                if i == 0 && n == "Level" {
                    format!("Level {v}")
                } else {
                    format!("{v} {n}")
                }
            })
            .collect();
        c.requirements = Some(parts.join(", "));
    }
    c.granted_skills = lines(&it.granted_skills)
        .into_iter()
        .map(|l| match l.value {
            Some(v) => format!("{}: {}", l.label, strip_markup(&v)),
            None => l.label,
        })
        .collect();
    let mut names: Vec<Vec<String>> = Vec::new();
    for (kind, block) in [
        ("enchant", &it.enchant_mods),
        ("rune", &it.rune_mods),
        ("implicit", &it.implicit_mods),
        ("fractured", &it.fractured_mods),
        ("explicit", &it.explicit_mods),
        ("crafted", &it.crafted_mods),
        ("desecrated", &it.desecrated_mods),
        ("mutated", &it.mutated_mods),
    ] {
        let Some(arr) = block.as_ref().and_then(Value::as_array) else {
            continue;
        };
        for (i, m) in arr.iter().enumerate() {
            let text = match m {
                Value::String(t) => t.clone(),
                _ => m
                    .get("description")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string(),
            };
            if text.is_empty() {
                continue;
            }
            let (stat, magnitudes) = mod_ranges(m);
            names.push(mod_names(m));
            c.mods.push(CardMod {
                kind,
                text: strip_markup(&text),
                tier: mod_tier(m, i, ext, kind),
                stat,
                magnitudes,
                hybrid: false,
            });
        }
    }
    if let Some(arr) = it.veiled_mods.as_ref().and_then(Value::as_array) {
        for m in arr {
            let raw = match m {
                Value::String(t) => t.as_str(),
                _ => m.get("description").and_then(Value::as_str).unwrap_or_default(),
            };
            let side = if raw.starts_with("Prefix") {
                "Prefix"
            } else if raw.starts_with("Suffix") {
                "Suffix"
            } else {
                "Modifier"
            };
            names.push(Vec::new());
            c.mods.push(CardMod {
                kind: "desecrated",
                text: format!("Unrevealed Desecrated {side}"),
                tier: None,
                stat: None,
                magnitudes: Vec::new(),
                hybrid: false,
            });
        }
        if !arr.is_empty() {
            c.tags.push("Unrevealed".into());
        }
    }
    for i in 0..c.mods.len() {
        c.mods[i].hybrid = names[i]
            .iter()
            .any(|n| names.iter().enumerate().any(|(j, o)| j != i && o.contains(n)));
    }
    let num = |k: &str| ext.and_then(|e| e.get(k)).and_then(Value::as_f64);
    (c.dps, c.pdps, c.edps) = (num("dps"), num("pdps"), num("edps"));
    (c.ar, c.ev, c.es, c.ward) = (num("ar"), num("ev"), num("es"), num("ward"));
    c.sockets = it
        .sockets
        .as_ref()
        .and_then(Value::as_array)
        .map(|a| a.len())
        .unwrap_or(0);
    c.socketed = it
        .socketed_items
        .as_ref()
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|x| x.get("typeLine").and_then(Value::as_str))
                .filter(|n| !n.is_empty())
                .map(String::from)
                .collect()
        })
        .unwrap_or_default();
    if !it.identified {
        c.tags.push(match it.unidentified_tier {
            Some(t) => format!("Unidentified (Tier {t})"),
            None => "Unidentified".into(),
        });
    }
    if it.double_corrupted {
        c.tags.push("Twice Corrupted".into());
    } else if it.corrupted {
        c.tags.push("Corrupted".into());
    }
    if it.duplicated {
        c.tags.push("Mirrored".into());
    }
    if it.sanctified {
        c.tags.push("Sanctified".into());
    }
    c.note = it.note.clone();
    c
}

/// The game's item class ("Bows", "Body Armours") from a fetch item's first value-less property
/// ("[Bow]", "Body Armour", "[Focus]"), when it names one the price check knows.
fn item_class(it: &FetchItem) -> Option<String> {
    let first = it.properties.as_ref()?.as_array()?.first()?;
    if !rich_values(first).is_empty() {
        return None;
    }
    let one = strip_markup(first.get("name")?.as_str()?);
    let many = match one.as_str() {
        "Focus" => "Foci".to_string(),
        "Staff" => "Staves".to_string(),
        "Quarterstaff" => "Quarterstaves".to_string(),
        "Tablet" => "Tablet".to_string(),
        o => format!("{o}s"),
    };
    super::item::ITEM_CLASSES
        .iter()
        .any(|(k, _)| *k == many)
        .then_some(many)
}

/// A listing as the game's plain Ctrl+C text (what the item card shows, in the game's sections and
/// mod markers), so a copied listing reads back through the price check and the Craft emulator.
/// No tiers, roll ranges or "(augmented)" markers: the fetch only gives colours for those.
pub fn item_text(it: &FetchItem, c: &ItemCard) -> String {
    let rarity = match it.rarity.as_deref() {
        Some(r) if !r.is_empty() => r.to_string(),
        _ => match it.frame_type {
            Some(4) => "Gem".into(),
            Some(5) => "Currency".into(),
            _ => "Normal".into(),
        },
    };
    let mut secs: Vec<Vec<String>> = Vec::new();
    let mut head = Vec::new();
    if let Some(cl) = item_class(it) {
        head.push(format!("Item Class: {cl}"));
    }
    head.push(format!("Rarity: {rarity}"));
    if !it.name.is_empty() {
        head.push(it.name.clone());
    }
    head.push(it.type_line.clone());
    secs.push(head);
    // The game marks a value changed by mods "(augmented)" and elemental damage by its element.
    let mark = |c: i64| match c {
        1 => " (augmented)",
        4 => " (fire)",
        5 => " (cold)",
        6 => " (lightning)",
        7 => " (chaos)",
        _ => "",
    };
    let mut props: Vec<String> = c
        .properties
        .iter()
        .map(|p| match &p.value {
            Some(v) => format!("{}: {v}{}", p.label, mark(p.color)),
            None => p.label.clone(),
        })
        .collect();
    if let Some(n) = it
        .stack_size
        .filter(|_| !props.iter().any(|p| p.starts_with("Stack Size")))
    {
        props.insert(0, format!("Stack Size: {n}"));
    }
    secs.push(props);
    secs.push(c.requirements.iter().map(|r| format!("Requires: {r}")).collect());
    if c.sockets > 0 {
        secs.push(vec![format!("Sockets: {}", vec!["S"; c.sockets].join(" "))]);
    }
    if let Some(l) = it.ilvl.filter(|l| *l > 0) {
        secs.push(vec![format!("Item Level: {l}")]);
    }
    let block = |kinds: &[&str]| -> Vec<String> {
        c.mods
            .iter()
            .filter(|m| kinds.contains(&m.kind))
            .map(|m| {
                if let Some(side) = m.text.strip_prefix("Unrevealed Desecrated ") {
                    return format!("Desecrated {side}");
                }
                match m.kind {
                    "enchant" | "rune" | "implicit" | "fractured" | "crafted" | "desecrated" => {
                        format!("{} ({})", m.text, m.kind)
                    }
                    _ => m.text.clone(),
                }
            })
            .collect()
    };
    secs.push(block(&["enchant"]));
    secs.push(block(&["rune"]));
    secs.push(block(&["implicit"]));
    secs.push(
        c.granted_skills
            .iter()
            .map(|g| {
                if g.starts_with("Grants Skill") {
                    g.clone()
                } else {
                    format!("Grants Skill: {g}")
                }
            })
            .collect(),
    );
    secs.push(block(&["fractured", "explicit", "crafted", "desecrated", "mutated"]));
    for t in &c.tags {
        if t != "Unrevealed" {
            secs.push(vec![t.clone()]);
        }
    }
    if it.fractured {
        secs.push(vec!["Fractured Item".into()]);
    }
    if let Some(n) = it.note.as_ref().filter(|n| !n.is_empty()) {
        secs.push(vec![format!("Note: {n}")]);
    }
    let secs: Vec<String> = secs
        .into_iter()
        .filter(|s| !s.is_empty())
        .map(|s| s.join("\n"))
        .collect();
    secs.join("\n--------\n") + "\n"
}

pub fn listing_row(r: &FetchResult, names: &HashMap<String, String>, div: &HashMap<String, f64>) -> ListingRow {
    let cur = r.listing.price.as_ref().map(|p| p.currency.clone());
    let amount = r.listing.price.as_ref().map(|p| p.amount);
    let card = item_card(&r.item);
    ListingRow {
        id: r.id.clone(),
        name: r.item.name.clone(),
        type_line: r.item.type_line.clone(),
        base_type: r.item.base_type.clone(),
        rarity: r.item.rarity.clone(),
        stack_size: r.item.stack_size,
        ilvl: r.item.ilvl,
        corrupted: r.item.corrupted,
        price_amount: amount,
        price_currency_name: cur.as_ref().and_then(|c| names.get(c).cloned()),
        price_div: cur.as_ref().and_then(|c| div.get(c)).zip(amount).map(|(v, a)| v * a),
        price_currency: cur,
        indexed: r.listing.indexed.clone(),
        seller: r.listing.account.status(),
        account: r.listing.account.name.clone(),
        instant_buyout: r.listing.fee.as_ref().is_some_and(|f| !f.is_null()),
        fee: r.listing.fee.as_ref().and_then(Value::as_f64),
        gone: r.gone,
        frame_type: r.item.frame_type,
        text: item_text(&r.item, &card),
        card,
    }
}
