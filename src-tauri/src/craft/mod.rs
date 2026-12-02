//! Crafting data. The pools come from **poe2db** (`poe2db.rs`: its item-class pages +
//! repoe-fork's base list), one consistent source.
//!
//! Craft of Exile's data file `json/poe2/main/poec_data.json` (undocumented, third-party, no
//! stated licence) is used only as the id dictionary its simulator exports need (`coe.rs`: base /
//! mod / essence ids → names); its weights aren't used. Fetched only on a click, at most weekly,
//! cached on disk (`<data dir>/craft/poec_data.json`), identifiable User-Agent, no retries.
//! `parse` reads it fully (the id map and its tests).

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

pub mod coe;
pub mod poe2db;
pub mod saved;
pub mod search;
pub mod solver;
pub mod trade_goal;

pub const URL: &str = "https://www.craftofexile.com/json/poe2/main/poec_data.json";
pub const REFRESH: Duration = Duration::from_secs(7 * 86_400);

pub fn dir() -> PathBuf {
    crate::data_dir("craft")
}
fn data_path() -> PathBuf {
    dir().join("poec_data.json")
}
fn meta_path() -> PathBuf {
    dir().join("meta.json")
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Meta {
    /// The server's Last-Modified header: when Craft of Exile last changed the file.
    pub last_modified: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct Status {
    pub present: bool,
    /// Days since it was downloaded.
    pub age_days: Option<f64>,
    /// Missing or older than a week: the refresh button is offered.
    pub can_refresh: bool,
    pub last_modified: Option<String>,
    pub source: &'static str,
    /// Files missing or a week old (poe2db: pages + the base list).
    pub due: usize,
    pub total: usize,
}

/// The poe2db data: present when every page and the base list are cached.
pub fn status() -> Status {
    let due = poe2db::due();
    let age = poe2db::oldest_days();
    Status {
        present: age.is_some(),
        age_days: age,
        can_refresh: !due.is_empty(),
        last_modified: None,
        source: poe2db::SITE,
        due: due.len(),
        total: poe2db::PAGES.len() + poe2db::MAP_PAGES.len() + 1,
    }
}

/// Craft of Exile's file (only for reading its simulator exports).
pub fn coe_status() -> Status {
    let age = std::fs::metadata(data_path())
        .ok()
        .and_then(|m| m.modified().ok())
        .map(|m| SystemTime::now().duration_since(m).unwrap_or_default());
    let meta: Meta = std::fs::read_to_string(meta_path())
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    Status {
        present: age.is_some(),
        age_days: age.map(|a| a.as_secs_f64() / 86_400.0),
        can_refresh: age.is_none_or(|a| a >= REFRESH),
        last_modified: meta.last_modified,
        source: URL,
        due: usize::from(age.is_none_or(|a| a >= REFRESH)),
        total: 1,
    }
}

/// The file is `poecd={…}` (a script assignment); keeps the JSON object only.
pub fn strip_assignment(body: &str) -> Result<&str> {
    let start = body.find('{').context("no JSON object in the crafting data")?;
    let end = body.rfind('}').context("no JSON object in the crafting data")?;
    anyhow::ensure!(end > start, "no JSON object in the crafting data");
    Ok(&body[start..=end])
}

/// Downloads the poe2db pages that are missing or a week old (one click; never automatic).
pub async fn refresh(progress: impl FnMut(usize, usize, &str)) -> Result<Status> {
    poe2db::refresh(progress).await?;
    Ok(status())
}

/// Downloads Craft of Exile's file if it's missing or a week old (one click; never automatic).
pub async fn coe_refresh() -> Result<Status> {
    if !coe_status().can_refresh {
        return Ok(coe_status());
    }
    let http = reqwest::Client::builder()
        .user_agent(crate::cx::user_agent())
        .timeout(Duration::from_secs(60))
        .build()?;
    let resp = http.get(URL).send().await.context("Craft of Exile request failed")?;
    let code = resp.status();
    anyhow::ensure!(code.is_success(), "Craft of Exile answered HTTP {code}");
    let last_modified = resp
        .headers()
        .get("last-modified")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let body = resp.text().await?;
    save(&body, Meta { last_modified })?;
    Ok(coe_status())
}

pub fn save(body: &str, meta: Meta) -> Result<()> {
    let json = strip_assignment(body)?;
    // Refuse to cache something that isn't the expected shape.
    parse(json).context("crafting data has an unexpected shape")?;
    let d = dir();
    std::fs::create_dir_all(&d)?;
    let tmp = d.join(".poec_data.tmp");
    std::fs::write(&tmp, json)?;
    std::fs::rename(&tmp, data_path())?;
    std::fs::write(meta_path(), serde_json::to_string(&meta)?)?;
    Ok(())
}

// ------------------------------------------------------------------ parsed shapes (to the UI)

#[derive(Clone, Debug, Serialize)]
pub struct BaseGroup {
    /// Craft of Exile's grouping: "Jewellery", "Body Armours", "One-Handed Weapons", …
    pub name: String,
    pub bases: Vec<Base>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Base {
    pub id: String,
    /// Pool name: "Ring", "Body Armour (STR/DEX)", "Bow".
    pub name: String,
    /// The game's "Item Class:" line, which the trade price check reads ("Rings", "Bucklers").
    pub item_class: String,
    /// Rare affix total (6 = 3 prefixes + 3 suffixes; jewels 4; flasks 2).
    pub max_affix: u32,
    pub items: Vec<BaseItem>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BaseItem {
    pub name: String,
    pub drop_level: u32,
    /// Raw base properties: armour / evasion / energy_shield, physical_damage_min/max,
    /// critical_strike_chance (hundredths of a %), attack_time (ms), …
    pub properties: HashMap<String, f64>,
    /// Implicit lines with their ranges, "(20-30)% increased Mana Regeneration Rate".
    pub implicits: Vec<String>,
    pub legacy: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PoolMod {
    /// Craft of Exile modifier id (one per mod and affix side; tiers share it).
    pub id: String,
    /// "+# to maximum Life"; hybrids join their lines with ", ".
    pub text: String,
    pub affix: String,
    /// Mod groups: two mods sharing one can't be on an item together.
    pub families: Vec<String>,
    pub tags: Vec<String>,
    /// Item level the tier needs.
    pub level: u32,
    pub weight: f64,
    /// 1 = the highest-level tier of this mod on this base.
    pub tier: u32,
    /// One [min, max] per `#` in `text`.
    pub ranges: Vec<[f64; 2]>,
    /// Desecrated mods of one Abyssal lord (Amanamu / Kurgal / Ulaman).
    pub lord: Option<String>,
    /// Tags the mod puts on the item (poe2db `adds_no`: a fire damage prefix adds
    /// `no_cold_spell_mods`, …).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub adds: Vec<String>,
    /// Tags that block this mod when another mod on the item adds them.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub blocks: Vec<String>,
    /// poe2db gives a placeholder weight (1) where the rest of the pool weighs hundreds.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unweighted: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct EssenceMod {
    pub essence: String,
    /// Perfect and corrupted-type essences remove a random mod from a rare first.
    pub removes: bool,
    /// An Alloy: removes a random mod like a Perfect essence and adds a crafted mod.
    pub alloy: bool,
    pub m: PoolMod,
}

/// One anointment: the notable, the three Distilled Emotions that instill it (item names, in
/// poe2db's order), its passive's lines, and whether anointing is the only way to it (poe2db's
/// "Liquid Emotions Only Passives": notables not on the tree).
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Anoint {
    pub name: String,
    pub emotions: Vec<String>,
    pub lines: Vec<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub only: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Pool {
    pub base: Base,
    /// Mods currency can roll (positive weight), one entry per tier.
    pub mods: Vec<PoolMod>,
    pub essences: Vec<EssenceMod>,
    pub desecrated: Vec<PoolMod>,
    /// Vaal Orb enchantment outcomes.
    pub corrupted: Vec<PoolMod>,
    /// Upgraded corruption enchantments (Orbs of Sacrifice).
    #[serde(default)]
    pub upgrades: Vec<PoolMod>,
    /// Jewels' Liquid Emotions (`essence` = the liquid's name).
    #[serde(default)]
    pub liquids: Vec<EssenceMod>,
    /// Altered Collarbone's otherworldly mods (poe2db `breach_otherworldly`; weight 1 = unknown).
    #[serde(default)]
    pub otherworldly: Vec<PoolMod>,
    /// Amulets' anointments (poe2db's "Liquid Emotions Passives"): the notable an instill of three
    /// Distilled Emotions allocates ("Allocates X (enchant)" on the item). Empty elsewhere.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub anoints: Vec<Anoint>,
    /// Base group shown in the picker ("Jewellery", "Body Armours", …).
    #[serde(skip)]
    pub group: String,
}

pub struct Parsed {
    pub groups: Vec<BaseGroup>,
    pub pools: HashMap<String, Pool>,
    /// Craft of Exile ids → names, for reading its simulator exports (`coe`).
    pub ids: Ids,
}

#[derive(Default)]
pub struct Ids {
    /// Base item id → (pool id, base item name).
    pub bitems: HashMap<String, (String, String)>,
    pub essences: HashMap<String, String>,
    pub catalysts: HashMap<String, String>,
    /// Modifier id → (text, affix).
    pub mods: HashMap<String, (String, String)>,
}

// ------------------------------------------------------------------ parsing

/// Game item class for a Craft of Exile pool name.
pub fn item_class(base: &str) -> &'static str {
    let b = base.split(" (").next().unwrap_or(base);
    match b {
        "Amulet" => "Amulets",
        "Ring" => "Rings",
        "Belt" => "Belts",
        "Body Armour" | "Grasping Mail" => "Body Armours",
        "Boots" => "Boots",
        "Gloves" => "Gloves",
        "Helmet" => "Helmets",
        // Dexterity shields are bucklers in PoE2.
        "Shield" if base == "Shield (DEX)" => "Bucklers",
        "Shield" => "Shields",
        "Focus" => "Foci",
        "Quiver" => "Quivers",
        "Bow" => "Bows",
        "Crossbow" => "Crossbows",
        "Claw" => "Claws",
        "Dagger" => "Daggers",
        "Flail" => "Flails",
        "One Hand Axe" => "One Hand Axes",
        "One Hand Mace" => "One Hand Maces",
        "One Hand Sword" => "One Hand Swords",
        "Two Hand Axe" => "Two Hand Axes",
        "Two Hand Mace" => "Two Hand Maces",
        "Two Hand Sword" => "Two Hand Swords",
        "Sceptre" => "Sceptres",
        "Spear" => "Spears",
        "Talisman" => "Talismans",
        "Warstaff" => "Quarterstaves",
        "Ruby" | "Emerald" | "Sapphire" => "Jewels",
        "Life Flask" => "Life Flasks",
        "Mana Flask" => "Mana Flasks",
        "Charm" => "Charms",
        "Low Tier" | "Mid Tier" | "Top Tier" | "Uber Tier" => "Waystones",
        _ if b.ends_with("Staff") => "Staves",
        _ if b.ends_with("Wand") => "Wands",
        _ if b.ends_with("Tablet") => "Tablet",
        _ => "",
    }
}

const LORDS: &[&str] = &["Amanamu", "Kurgal", "Ulaman"];
/// Essences that remove a random mod from a rare before adding theirs (besides Perfect ones).
const REMOVING_ESSENCES: &[&str] = &[
    "Essence of Hysteria",
    "Essence of Delirium",
    "Essence of Horror",
    "Essence of Insanity",
    "Essence of the Abyss",
    "Essence of the Breach",
];

fn s(v: &Value) -> String {
    match v {
        Value::String(x) => x.clone(),
        Value::Number(n) => n.to_string(),
        _ => String::new(),
    }
}
fn num(v: &Value) -> f64 {
    match v {
        Value::String(x) => x.parse().unwrap_or(0.0),
        Value::Number(n) => n.as_f64().unwrap_or(0.0),
        _ => 0.0,
    }
}
/// Fields that hold JSON inside a string ("[\"Life\"]").
fn inner(v: &Value) -> Value {
    match v {
        Value::String(x) => serde_json::from_str(x).unwrap_or(Value::Null),
        other => other.clone(),
    }
}
fn seq<'a>(j: &'a Value, k: &str) -> &'a [Value] {
    j.get(k)
        .and_then(|t| t.get("seq"))
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

#[derive(Deserialize)]
struct RawTier {
    ilvl: Value,
    weighting: Value,
    nvalues: Value,
}

struct ModInfo {
    text: String,
    affix: String,
    group: String,
    families: Vec<String>,
    tags: Vec<String>,
    lord: Option<String>,
}

// "[NatureArchon|Nature's Archon]" → "Nature's Archon" (the game's markup: last alternative).
use crate::trade::types::strip_markup;

pub fn parse(json: &str) -> Result<Parsed> {
    let j: Value = serde_json::from_str(json).context("crafting data is not JSON")?;
    for k in [
        "bitems",
        "bases",
        "bgroups",
        "modifiers",
        "tiers",
        "basemods",
        "mtypes",
        "essences",
    ] {
        anyhow::ensure!(j.get(k).is_some(), "crafting data lacks `{k}`");
    }
    let mtypes: HashMap<String, String> = seq(&j, "mtypes")
        .iter()
        .map(|t| (s(&t["id_mtype"]), s(&t["name_mtype"])))
        .collect();
    let mut mods: HashMap<String, ModInfo> = HashMap::new();
    for m in seq(&j, "modifiers") {
        let tags: Vec<String> = s(&m["mtypes"])
            .split('|')
            .filter(|x| !x.is_empty())
            .filter_map(|x| mtypes.get(x).cloned())
            .collect();
        let families = match inner(&m["modgroups"]) {
            Value::Array(a) => a.iter().map(s).filter(|x| !x.is_empty()).collect(),
            _ => vec![],
        };
        let families = if families.is_empty() {
            vec![s(&m["modgroup"])].into_iter().filter(|x| !x.is_empty()).collect()
        } else {
            families
        };
        let lord = tags.iter().find(|t| LORDS.contains(&t.as_str())).cloned();
        mods.insert(
            s(&m["id_modifier"]),
            ModInfo {
                text: strip_markup(&s(&m["name_modifier"])),
                affix: s(&m["affix"]),
                group: s(&m["id_mgroup"]),
                families,
                tags: tags.into_iter().filter(|t| !LORDS.contains(&t.as_str())).collect(),
                lord,
            },
        );
    }
    let tiers: HashMap<String, HashMap<String, Vec<RawTier>>> =
        serde_json::from_value(j["tiers"].clone()).context("crafting data: tiers")?;

    // Tiers of one mod on one base, numbered from the highest level (tier 1).
    let tiers_of = |mod_id: &str, base: &str| -> Vec<PoolMod> {
        let (Some(info), Some(ts)) = (mods.get(mod_id), tiers.get(mod_id).and_then(|b| b.get(base))) else {
            return vec![];
        };
        let mut out: Vec<PoolMod> = ts
            .iter()
            .map(|t| PoolMod {
                id: mod_id.to_string(),
                text: info.text.clone(),
                affix: info.affix.clone(),
                families: info.families.clone(),
                tags: info.tags.clone(),
                level: num(&t.ilvl) as u32,
                weight: num(&t.weighting),
                tier: 0,
                ranges: match inner(&t.nvalues) {
                    Value::Array(a) => a
                        .iter()
                        // A plain number is a fixed value ("+1 to Level of all Spell Skills").
                        .filter_map(|r| match r {
                            Value::Array(r) => {
                                Some([r.first().map(num).unwrap_or(0.0), r.get(1).map(num).unwrap_or(0.0)])
                            }
                            Value::Number(_) | Value::String(_) => Some([num(r), num(r)]),
                            _ => None,
                        })
                        .collect(),
                    _ => vec![],
                },
                lord: info.lord.clone(),
                adds: vec![],
                blocks: vec![],
                unweighted: false,
            })
            .collect();
        out.sort_by(|a, b| b.level.cmp(&a.level));
        for (i, m) in out.iter_mut().enumerate() {
            m.tier = i as u32 + 1;
        }
        out
    };

    let group_names: HashMap<String, (String, u32)> = seq(&j, "bgroups")
        .iter()
        .map(|g| (s(&g["id_bgroup"]), (s(&g["name_bgroup"]), num(&g["max_affix"]) as u32)))
        .collect();
    let bitems = seq(&j, "bitems");
    let base_items: HashMap<String, Vec<BaseItem>> = {
        let mut m: HashMap<String, Vec<BaseItem>> = HashMap::new();
        for b in bitems {
            let props = match inner(&b["properties"]) {
                Value::Object(o) => o.iter().map(|(k, v)| (k.clone(), num(v))).collect(),
                _ => HashMap::new(),
            };
            let implicits = match inner(&b["implicits"]) {
                Value::Array(a) => a.iter().map(|x| strip_markup(&s(x))).collect(),
                _ => vec![],
            };
            m.entry(s(&b["id_base"])).or_default().push(BaseItem {
                name: s(&b["name_bitem"]),
                drop_level: num(&b["drop_level"]) as u32,
                properties: props,
                implicits,
                legacy: s(&b["is_legacy"]) == "1",
            });
        }
        for v in m.values_mut() {
            v.sort_by(|a, b| a.drop_level.cmp(&b.drop_level).then(a.name.cmp(&b.name)));
        }
        m
    };
    let basemods: HashMap<String, Vec<String>> = serde_json::from_value(j["basemods"].clone()).unwrap_or_default();

    let essence_rows = seq(&j, "essences");
    let mut groups: Vec<BaseGroup> = Vec::new();
    let mut pools = HashMap::new();
    for b in seq(&j, "bases") {
        let id = s(&b["id_base"]);
        let name = s(&b["name_base"]);
        let Some((gname, max_affix)) = group_names.get(&s(&b["id_bgroup"])).cloned() else {
            continue;
        };
        let items = base_items.get(&id).cloned().unwrap_or_default();
        let ids = basemods.get(&id).cloned().unwrap_or_default();
        if items.is_empty() || ids.is_empty() {
            continue;
        }
        let base = Base {
            id: id.clone(),
            item_class: item_class(&name).to_string(),
            name,
            max_affix,
            items,
        };
        let (mut normal, mut desecrated, mut corrupted) = (vec![], vec![], vec![]);
        for mid in &ids {
            let Some(info) = mods.get(mid) else { continue };
            let ts = tiers_of(mid, &id);
            match (info.group.as_str(), info.affix.as_str()) {
                ("1", "prefix" | "suffix") => normal.extend(ts.into_iter().filter(|t| t.weight > 0.0)),
                ("1", "corrupted") => corrupted.extend(ts),
                ("10", "prefix" | "suffix") => desecrated.extend(ts),
                _ => {}
            }
        }
        let mut essences = vec![];
        for e in essence_rows {
            let ename = s(&e["name_essence"]);
            // Alloys sit in the same table: they remove a mod like Perfect essences and add a crafted one.
            let alloy = ename.contains("Alloy");
            if !ename.contains("Essence") && !alloy {
                continue;
            }
            let Value::Object(per_base) = inner(&e["tiers"]) else {
                continue;
            };
            let Some(Value::Array(opts)) = per_base.get(&id) else {
                continue;
            };
            let removes = alloy
                || ename.starts_with("Perfect ")
                || s(&e["corrupt"]) == "1"
                || REMOVING_ESSENCES.contains(&ename.as_str());
            for o in opts.iter().filter_map(Value::as_array).flatten() {
                let mid = s(&o["mod"]);
                let lvl = num(&o["ilvl"]) as u32;
                let ts = tiers_of(&mid, &id);
                // The essence's tier is the one at its level (else the nearest below).
                if let Some(t) = ts
                    .iter()
                    .find(|t| t.level == lvl)
                    .or_else(|| ts.iter().find(|t| t.level <= lvl))
                    .or(ts.last())
                {
                    essences.push(EssenceMod {
                        essence: ename.clone(),
                        removes,
                        alloy,
                        m: t.clone(),
                    });
                }
            }
        }
        match groups.iter_mut().find(|g| g.name == gname) {
            Some(g) => g.bases.push(base.clone()),
            None => groups.push(BaseGroup {
                name: gname,
                bases: vec![base.clone()],
            }),
        }
        pools.insert(
            id,
            Pool {
                base,
                mods: normal,
                essences,
                desecrated,
                corrupted,
                upgrades: vec![],
                liquids: vec![],
                otherworldly: vec![],
                anoints: vec![],
                group: String::new(),
            },
        );
    }
    for g in &mut groups {
        g.bases.sort_by(|a, b| a.name.cmp(&b.name));
    }
    groups.sort_by(|a, b| a.name.cmp(&b.name));
    anyhow::ensure!(!pools.is_empty(), "crafting data has no craftable bases");
    let ids = Ids {
        bitems: bitems
            .iter()
            .map(|b| (s(&b["id_bitem"]), (s(&b["id_base"]), s(&b["name_bitem"]))))
            .collect(),
        essences: essence_rows
            .iter()
            .map(|e| (s(&e["id_essence"]), s(&e["name_essence"])))
            .collect(),
        catalysts: seq(&j, "catalysts")
            .iter()
            .map(|c| (s(&c["id_catalyst"]), s(&c["name_catalyst"])))
            .collect(),
        mods: mods
            .iter()
            .map(|(k, m)| (k.clone(), (m.text.clone(), m.affix.clone())))
            .collect(),
    };
    Ok(Parsed { groups, pools, ids })
}

// ------------------------------------------------------------------ cache

static CACHE: Mutex<Option<(SystemTime, Arc<Parsed>)>> = Mutex::new(None);
static COE_CACHE: Mutex<Option<(SystemTime, Arc<Parsed>)>> = Mutex::new(None);

/// The poe2db pools, re-read when a cached file changes. None until every page is downloaded.
pub fn data() -> Result<Option<Arc<Parsed>>> {
    let Some(stamp) = poe2db::stamp() else { return Ok(None) };
    let mut c = CACHE.lock().unwrap();
    if let Some((t, p)) = c.as_ref()
        && *t == stamp
    {
        return Ok(Some(p.clone()));
    }
    let Some(p) = poe2db::load()? else { return Ok(None) };
    let p = Arc::new(p);
    *c = Some((stamp, p.clone()));
    Ok(Some(p))
}

/// Craft of Exile's file parsed (the id dictionary for its exports). None if it isn't downloaded.
pub fn coe_data() -> Result<Option<Arc<Parsed>>> {
    let Ok(mtime) = std::fs::metadata(data_path()).and_then(|m| m.modified()) else {
        return Ok(None);
    };
    let mut c = COE_CACHE.lock().unwrap();
    if let Some((t, p)) = c.as_ref()
        && *t == mtime
    {
        return Ok(Some(p.clone()));
    }
    let raw = std::fs::read_to_string(data_path())?;
    let p = Arc::new(parse(&raw)?);
    *c = Some((mtime, p.clone()));
    Ok(Some(p))
}
