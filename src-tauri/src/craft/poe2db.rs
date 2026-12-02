//! Crafting data from poe2db, the one source for the Craft tab's pools (emulator, solver, imports).
//!
//! poe2db's item-class pages (`https://poe2db.tw/us/<Page>`, e.g. `Rings`, `Body_Armours_str_dex`,
//! `Sapphire`) embed the class's modifier tables as JSON arrays: `"normal":[…]`, `"desecrated"`,
//! `"essence"`, `"perfect_essence"`, `"corrupted"` (Vaal enchantments), `"corruption_upgrade"`
//! (Orbs of Sacrifice), `"liquid"` (jewels' Liquid Emotions), plus rune / breach pools not read
//! here. One row per tier: `Name`, `Level` (mod level = item level it needs), `ModGenerationTypeID`
//! (1 prefix, 2 suffix, 3 / 5 corruption), `ModFamilyList` (exclusion groups), `DropChance` (the
//! community spawn weight; desecrated, jewel and flask rows are a placeholder 1 or 0), `str` (HTML
//! with `<span class='mod-value'>` around each number or `(min—max)` range, `<br>` between hybrid
//! lines), `spawn_no` (the spawn-weight tag list in order: the first tag the item has decides, and a
//! `no_*` tag there blocks the mod), `adds_no` (tags the mod puts on the item, e.g. a fire damage
//! prefix adds `no_cold_spell_mods`), `fossil_no` (mod type tags: `fire`, `caster`, `amanamu_mod`…),
//! essence rows also `IsPerfect` / `IsAlloy` / `Removes`. The page's item tab lists the class's base
//! types with their implicit lines.
//!
//! Base types come from repoe-fork's `base_items.json` (the game's own export, already used for item
//! names): tags (which decide which mods spawn, and wand / staff element locks), properties (armour,
//! weapon damage, crit, attack time) and drop level.
//!
//! Same care as Craft of Exile's file: pages fetched only on a click, at most weekly each,
//! 5 s apart, identifiable User-Agent, no retries, stop on the first error; cached in
//! `<data dir>/craft/poe2db/<Page>.html` (mtime = fetch time) and `<data dir>/craft/base_items.json`.
use super::{Anoint, Base, BaseGroup, BaseItem, EssenceMod, Ids, Parsed, Pool, PoolMod};
use anyhow::{Context, Result};
use serde::Serialize;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::PathBuf;
use std::time::{Duration, SystemTime};

pub const SITE: &str = "https://poe2db.tw/us/";
pub const BASE_ITEMS_URL: &str = "https://repoe-fork.github.io/poe2/base_items.json";
pub const REFRESH: Duration = Duration::from_secs(7 * 86_400);
/// Gap between page requests.
pub const GAP: Duration = Duration::from_secs(5);
/// A class page with fewer normal modifier rows than this is refused (not cached): poe2db changed
/// its layout or served a stub. The fewest seen are Ruby's 50 (gear pages 100–209).
pub const MIN_NORMAL_ROWS: usize = 20;
/// A base list with fewer entries than this is refused (the real list has ~4,000).
pub const MIN_BASE_ITEMS: usize = 1000;

/// One poe2db class page.
pub struct Page {
    pub page: &'static str,
    /// repoe-fork `item_class` of its bases.
    pub class: &'static str,
    /// Armour pages: the attribute tag the bases carry (`str_dex_armour`).
    pub tag: Option<&'static str>,
    /// Pool name (kept from Craft of Exile's names: recipes and imports use them).
    pub pool: &'static str,
    /// The game's "Item Class:" line (the trade price check reads it).
    pub item_class: &'static str,
    pub group: &'static str,
    /// Rare affix total.
    pub max_affix: u32,
}

const fn p(
    page: &'static str,
    class: &'static str,
    pool: &'static str,
    item_class: &'static str,
    group: &'static str,
) -> Page {
    Page {
        page,
        class,
        tag: None,
        pool,
        item_class,
        group,
        max_affix: 6,
    }
}
const fn a(
    page: &'static str,
    class: &'static str,
    tag: &'static str,
    pool: &'static str,
    item_class: &'static str,
    group: &'static str,
) -> Page {
    Page {
        page,
        class,
        tag: Some(tag),
        pool,
        item_class,
        group,
        max_affix: 6,
    }
}

/// Every page read. Flasks and charms are left out: poe2db gives all their mods weight 0.
pub const PAGES: &[Page] = &[
    p("Rings", "Ring", "Ring", "Rings", "Jewellery"),
    p("Amulets", "Amulet", "Amulet", "Amulets", "Jewellery"),
    p("Belts", "Belt", "Belt", "Belts", "Jewellery"),
    p("Wands", "Wand", "Wand", "Wands", "One-Handed Weapons"),
    p("Sceptres", "Sceptre", "Sceptre", "Sceptres", "One-Handed Weapons"),
    p(
        "One_Hand_Maces",
        "One Hand Mace",
        "One Hand Mace",
        "One Hand Maces",
        "One-Handed Weapons",
    ),
    p("Spears", "Spear", "Spear", "Spears", "One-Handed Weapons"),
    p("Bows", "Bow", "Bow", "Bows", "Two-Handed Weapons"),
    p("Crossbows", "Crossbow", "Crossbow", "Crossbows", "Two-Handed Weapons"),
    p(
        "Quarterstaves",
        "Warstaff",
        "Warstaff",
        "Quarterstaves",
        "Two-Handed Weapons",
    ),
    p("Staves", "Staff", "Staff", "Staves", "Two-Handed Weapons"),
    p(
        "Two_Hand_Maces",
        "Two Hand Mace",
        "Two Hand Mace",
        "Two Hand Maces",
        "Two-Handed Weapons",
    ),
    p("Foci", "Focus", "Focus", "Foci", "Off-hands"),
    p("Quivers", "Quiver", "Quiver", "Quivers", "Off-hands"),
    p("Bucklers", "Buckler", "Buckler", "Bucklers", "Off-hands"),
    a(
        "Shields_str",
        "Shield",
        "str_armour",
        "Shield (STR)",
        "Shields",
        "Off-hands",
    ),
    a(
        "Shields_str_dex",
        "Shield",
        "str_dex_armour",
        "Shield (STR/DEX)",
        "Shields",
        "Off-hands",
    ),
    a(
        "Shields_str_int",
        "Shield",
        "str_int_armour",
        "Shield (STR/INT)",
        "Shields",
        "Off-hands",
    ),
    a(
        "Body_Armours_str",
        "Body Armour",
        "str_armour",
        "Body Armour (STR)",
        "Body Armours",
        "Body Armours",
    ),
    a(
        "Body_Armours_dex",
        "Body Armour",
        "dex_armour",
        "Body Armour (DEX)",
        "Body Armours",
        "Body Armours",
    ),
    a(
        "Body_Armours_int",
        "Body Armour",
        "int_armour",
        "Body Armour (INT)",
        "Body Armours",
        "Body Armours",
    ),
    a(
        "Body_Armours_str_dex",
        "Body Armour",
        "str_dex_armour",
        "Body Armour (STR/DEX)",
        "Body Armours",
        "Body Armours",
    ),
    a(
        "Body_Armours_str_int",
        "Body Armour",
        "str_int_armour",
        "Body Armour (STR/INT)",
        "Body Armours",
        "Body Armours",
    ),
    a(
        "Body_Armours_dex_int",
        "Body Armour",
        "dex_int_armour",
        "Body Armour (DEX/INT)",
        "Body Armours",
        "Body Armours",
    ),
    a("Boots_str", "Boots", "str_armour", "Boots (STR)", "Boots", "Boots"),
    a("Boots_dex", "Boots", "dex_armour", "Boots (DEX)", "Boots", "Boots"),
    a("Boots_int", "Boots", "int_armour", "Boots (INT)", "Boots", "Boots"),
    a(
        "Boots_str_dex",
        "Boots",
        "str_dex_armour",
        "Boots (STR/DEX)",
        "Boots",
        "Boots",
    ),
    a(
        "Boots_str_int",
        "Boots",
        "str_int_armour",
        "Boots (STR/INT)",
        "Boots",
        "Boots",
    ),
    a(
        "Boots_dex_int",
        "Boots",
        "dex_int_armour",
        "Boots (DEX/INT)",
        "Boots",
        "Boots",
    ),
    a("Gloves_str", "Gloves", "str_armour", "Gloves (STR)", "Gloves", "Gloves"),
    a("Gloves_dex", "Gloves", "dex_armour", "Gloves (DEX)", "Gloves", "Gloves"),
    a("Gloves_int", "Gloves", "int_armour", "Gloves (INT)", "Gloves", "Gloves"),
    a(
        "Gloves_str_dex",
        "Gloves",
        "str_dex_armour",
        "Gloves (STR/DEX)",
        "Gloves",
        "Gloves",
    ),
    a(
        "Gloves_str_int",
        "Gloves",
        "str_int_armour",
        "Gloves (STR/INT)",
        "Gloves",
        "Gloves",
    ),
    a(
        "Gloves_dex_int",
        "Gloves",
        "dex_int_armour",
        "Gloves (DEX/INT)",
        "Gloves",
        "Gloves",
    ),
    a(
        "Helmets_str",
        "Helmet",
        "str_armour",
        "Helmet (STR)",
        "Helmets",
        "Helmets",
    ),
    a(
        "Helmets_dex",
        "Helmet",
        "dex_armour",
        "Helmet (DEX)",
        "Helmets",
        "Helmets",
    ),
    a(
        "Helmets_int",
        "Helmet",
        "int_armour",
        "Helmet (INT)",
        "Helmets",
        "Helmets",
    ),
    a(
        "Helmets_str_dex",
        "Helmet",
        "str_dex_armour",
        "Helmet (STR/DEX)",
        "Helmets",
        "Helmets",
    ),
    a(
        "Helmets_str_int",
        "Helmet",
        "str_int_armour",
        "Helmet (STR/INT)",
        "Helmets",
        "Helmets",
    ),
    a(
        "Helmets_dex_int",
        "Helmet",
        "dex_int_armour",
        "Helmet (DEX/INT)",
        "Helmets",
        "Helmets",
    ),
    Page {
        page: "Ruby",
        class: "Jewel",
        tag: Some("strjewel"),
        pool: "Ruby",
        item_class: "Jewels",
        group: "Jewels",
        max_affix: 4,
    },
    Page {
        page: "Emerald",
        class: "Jewel",
        tag: Some("dexjewel"),
        pool: "Emerald",
        item_class: "Jewels",
        group: "Jewels",
        max_affix: 4,
    },
    Page {
        page: "Sapphire",
        class: "Jewel",
        tag: Some("intjewel"),
        pool: "Sapphire",
        item_class: "Jewels",
        group: "Jewels",
        max_affix: 4,
    },
];

/// Pages read only by the search-string generator (`search.rs`): plain HTML modifier tables, no
/// embedded JSON, and no pools. Downloaded with the rest; the pools don't wait for them.
pub const MAP_PAGES: &[(&str, &str)] = &[("Waystones", "WaystonesMods"), ("Tablet", "PrecursorTowersMods")];

// ------------------------------------------------------------------ files

pub fn dir() -> PathBuf {
    super::dir().join("poe2db")
}
pub fn page_path(page: &str) -> PathBuf {
    dir().join(format!("{page}.html"))
}
pub fn base_items_path() -> PathBuf {
    super::dir().join("base_items.json")
}

/// A base list worth caching: JSON with at least `MIN_BASE_ITEMS` entries.
pub fn check_base_items(body: &str) -> Result<()> {
    let v = serde_json::from_str::<Value>(body).context("base_items.json isn't JSON")?;
    let n = v.as_object().map_or(0, |o| o.len());
    anyhow::ensure!(n >= MIN_BASE_ITEMS, "only {n} base items (expected {MIN_BASE_ITEMS}+)");
    Ok(())
}

/// The cached base list when it's under a day old (the sync's item refresh reads it instead of
/// downloading the same file again). A day, not `REFRESH`: item names must
/// follow a patch within the sync's own weekly refresh.
pub fn fresh_base_items() -> Option<String> {
    (age(&base_items_path())? < Duration::from_secs(86_400))
        .then(|| std::fs::read_to_string(base_items_path()).ok())
        .flatten()
}

/// Caches a base list the sync downloaded (when it passes `check_base_items`), so the Craft data's
/// next refresh doesn't fetch it again. Best effort.
pub fn keep_base_items(body: &str) {
    if check_base_items(body).is_ok() && std::fs::create_dir_all(super::dir()).is_ok() {
        let tmp = base_items_path().with_extension("tmp");
        if std::fs::write(&tmp, body).is_ok() {
            let _ = std::fs::rename(&tmp, base_items_path());
        }
    }
}

fn age(path: &std::path::Path) -> Option<Duration> {
    let m = std::fs::metadata(path).ok()?.modified().ok()?;
    Some(SystemTime::now().duration_since(m).unwrap_or_default())
}

/// Pages (and the base list) that are missing or a week old.
pub fn due() -> Vec<String> {
    let mut out: Vec<String> = PAGES
        .iter()
        .map(|p| p.page)
        .chain(MAP_PAGES.iter().map(|(p, _)| *p))
        .filter(|p| age(&page_path(p)).is_none_or(|a| a >= REFRESH))
        .map(str::to_string)
        .collect();
    if age(&base_items_path()).is_none_or(|a| a >= REFRESH) {
        out.push("base_items".into());
    }
    out
}

/// Age in days of the oldest cached file, None if any is missing.
pub fn oldest_days() -> Option<f64> {
    let mut worst = 0f64;
    for p in PAGES.iter().map(|p| page_path(p.page)).chain([base_items_path()]) {
        worst = worst.max(age(&p)?.as_secs_f64() / 86_400.0);
    }
    Some(worst)
}

/// Newest mtime among the cached files (the parsed cache is rebuilt when it changes).
pub fn stamp() -> Option<SystemTime> {
    let mut newest = None;
    for p in PAGES.iter().map(|p| page_path(p.page)).chain([base_items_path()]) {
        let m = std::fs::metadata(&p).ok()?.modified().ok()?;
        newest = Some(newest.map_or(m, |n: SystemTime| n.max(m)));
    }
    newest
}

/// Downloads what's due, one request at a time, `GAP` apart; stops at the first failure (what
/// was fetched before it stays). `progress(done, total, name)` after each.
pub async fn refresh(mut progress: impl FnMut(usize, usize, &str)) -> Result<()> {
    let todo = due();
    if todo.is_empty() {
        return Ok(());
    }
    let http = reqwest::Client::builder()
        .user_agent(crate::cx::user_agent())
        .timeout(Duration::from_secs(90))
        .build()?;
    std::fs::create_dir_all(dir())?;
    for (i, name) in todo.iter().enumerate() {
        if i > 0 {
            tokio::time::sleep(GAP).await;
        }
        let (url, path) = if name == "base_items" {
            (BASE_ITEMS_URL.to_string(), base_items_path())
        } else {
            (format!("{SITE}{name}"), page_path(name))
        };
        let resp = http
            .get(&url)
            .send()
            .await
            .with_context(|| format!("{url}: request failed"))?;
        let code = resp.status();
        anyhow::ensure!(code.is_success(), "{url} answered HTTP {code}");
        let body = resp.text().await?;
        // Refuse to cache something that isn't the expected shape.
        if name == "base_items" {
            check_base_items(&body).with_context(|| format!("{url}: not cached"))?;
        } else if let Some((_, section)) = MAP_PAGES.iter().find(|(p, _)| p == name) {
            anyhow::ensure!(
                body.contains(&format!("id=\"{section}\"")),
                "{url}: no modifier table in the page"
            );
        } else {
            check_page(name, &body).with_context(|| format!("{url}: not cached"))?;
        }
        let tmp = path.with_extension("tmp");
        std::fs::write(&tmp, &body)?;
        std::fs::rename(&tmp, &path)?;
        progress(i + 1, todo.len(), name);
    }
    Ok(())
}

/// A class page's shape: a normal modifier table with at least `MIN_NORMAL_ROWS` rows.
pub fn check_page(name: &str, html: &str) -> Result<()> {
    let n = json_array(html, "normal")
        .context("no modifier table in the page")?
        .len();
    anyhow::ensure!(
        n >= MIN_NORMAL_ROWS,
        "{name}: only {n} modifier rows (expected {MIN_NORMAL_ROWS}+)"
    );
    Ok(())
}

// ------------------------------------------------------------------ class coverage

/// repoe-fork item classes the Craft tab never reads: not gear, or left out on purpose (flasks and
/// charms: poe2db gives all their mods weight 0). Any other class with no page in `PAGES` is
/// reported by `coverage` (a class a patch added, or one GGG hadn't released when this was written).
pub const NOT_CRAFTED: &[&str] = &[
    "AtlasUpgradeItem",
    "Charm",
    "ExpeditionLogbook",
    "FishingRod",
    "HeistBlueprint",
    "HeistContract",
    "HeistEquipmentReward",
    "HeistEquipmentTool",
    "HeistEquipmentUtility",
    "HeistEquipmentWeapon",
    "HiddenItem",
    "IncursionArm",
    "IncursionLeg",
    "LifeFlask",
    "ManaFlask",
    "Map",
    "MapFragment",
    "MemoryLine",
    "MiscMapItem",
    "Relic",
    "SanctumSpecialRelic",
    "SentinelDrone",
    "TowerAugmentation",
    "UltimatumKey",
    "UniqueFragment",
    "UtilityFlask",
    "VaultKey",
];

/// Gear classes the 0.5 base list already had that no page here reads: listed apart so the report
/// flags only classes added after it. After a patch, check poe2db for a page.
pub const KNOWN_UNREAD: &[&str] = &[
    "Claw",
    "Dagger",
    "Flail",
    "One Hand Axe",
    "One Hand Sword",
    "Talisman",
    "TrapTool",
    "Two Hand Axe",
    "Two Hand Sword",
];

#[derive(Clone, Debug, Default, Serialize)]
pub struct Coverage {
    /// Item classes in the base list (released bases) with no page, not in `NOT_CRAFTED` or
    /// `KNOWN_UNREAD`, with their base counts: new classes, each needing a `PAGES` line.
    pub unread: Vec<(String, usize)>,
    /// `KNOWN_UNREAD` classes the base list has.
    pub known_unread: Vec<(String, usize)>,
    /// Pages whose class has no released base in the base list (renamed or removed).
    pub empty: Vec<String>,
}

/// Which item classes in the base list have no page here, and which pages have no bases.
pub fn coverage(base_items_json: &str) -> Result<Coverage> {
    let repoe = repoe_bases(base_items_json)?;
    let mut per: BTreeMap<&str, usize> = BTreeMap::new();
    for (class, _) in repoe.values() {
        *per.entry(class.as_str()).or_default() += 1;
    }
    let read: BTreeSet<&str> = PAGES.iter().map(|p| p.class).collect();
    let (mut unread, mut known_unread) = (vec![], vec![]);
    for (c, n) in per
        .iter()
        .filter(|(c, _)| !read.contains(*c) && !NOT_CRAFTED.contains(*c))
    {
        let to = if KNOWN_UNREAD.contains(c) {
            &mut known_unread
        } else {
            &mut unread
        };
        to.push((c.to_string(), *n));
    }
    let empty = PAGES
        .iter()
        .filter(|p| !per.contains_key(p.class))
        .map(|p| p.page.to_string())
        .collect();
    Ok(Coverage {
        unread,
        known_unread,
        empty,
    })
}

/// `coverage` of the cached base list, None when it isn't cached. Kept while the file's mtime is
/// unchanged: every health check (the footer's Data line) would otherwise parse the 8 MB list under
/// the DB lock (~200 ms).
pub fn cached_coverage() -> Option<Result<Coverage>> {
    static KEPT: std::sync::Mutex<Option<(SystemTime, Coverage)>> = std::sync::Mutex::new(None);
    let mtime = std::fs::metadata(base_items_path()).and_then(|m| m.modified()).ok()?;
    let mut kept = KEPT.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((t, c)) = kept.as_ref()
        && *t == mtime
    {
        return Some(Ok(c.clone()));
    }
    let bi = std::fs::read_to_string(base_items_path()).ok()?;
    let c = coverage(&bi);
    if let Ok(c) = &c {
        *kept = Some((mtime, c.clone()));
    }
    Some(c)
}

// ------------------------------------------------------------------ page parsing

/// The JSON array after `"key":` in the page (strings and nesting honoured).
pub fn json_array(html: &str, key: &str) -> Option<Vec<Value>> {
    let open = format!("\"{key}\":[");
    let at = html.find(&open)? + open.len() - 1;
    let b = html.as_bytes();
    let (mut depth, mut in_str, mut esc) = (0i32, false, false);
    for (i, &c) in b.iter().enumerate().skip(at) {
        if in_str {
            if esc {
                esc = false;
            } else if c == b'\\' {
                esc = true;
            } else if c == b'"' {
                in_str = false;
            }
            continue;
        }
        match c {
            b'"' => in_str = true,
            b'[' | b'{' => depth += 1,
            b']' | b'}' => {
                depth -= 1;
                if depth == 0 {
                    return serde_json::from_str(&html[at..=i]).ok();
                }
            }
            _ => {}
        }
    }
    None
}

fn decode_entities(s: &str) -> String {
    s.replace("&#39;", "'")
        .replace("&#039;", "'")
        .replace("&quot;", "\"")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
}

/// Text with every tag removed (`<br>` → `\n`), entities decoded, spaces collapsed.
pub fn strip_tags(s: &str) -> String {
    let mut out = String::new();
    let mut rest = s;
    while let Some(i) = rest.find('<') {
        out.push_str(&rest[..i]);
        let Some(j) = rest[i..].find('>') else {
            rest = "";
            break;
        };
        let tag = &rest[i + 1..i + j];
        if tag.trim_start().to_ascii_lowercase().starts_with("br") {
            out.push('\n');
        }
        rest = &rest[i + j + 1..];
    }
    out.push_str(rest);
    let t = decode_entities(&out);
    t.split('\n')
        .map(|l| l.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

/// A value inside a mod-value span: "+(20—30)", "(3.1—6)", "5", "+1", "-(10—5)".
fn read_value(v: &str) -> Option<(String, [f64; 2])> {
    let v = v.trim();
    let (sign, body) = match v.chars().next()? {
        '+' => ("+", &v[1..]),
        '-' | '−' => ("-", &v[v.chars().next()?.len_utf8()..]),
        _ => ("", v),
    };
    let body = body.trim().trim_start_matches('(').trim_end_matches(')');
    let parts: Vec<&str> = body.split(['—', '–']).map(str::trim).collect();
    let nums: Option<Vec<f64>> = parts.iter().map(|x| x.parse::<f64>().ok()).collect();
    let nums = nums?;
    let r = match nums.as_slice() {
        [x] => [*x, *x],
        [x, y] => [x.min(*y), x.max(*y)],
        _ => return None,
    };
    Some((sign.to_string(), r))
}

/// A row's `str`: the text with `#` for each value (hybrid lines joined with ", " as Craft of
/// Exile does, which recipes match on) and one [min, max] per `#`.
pub fn mod_text(html: &str) -> (String, Vec<[f64; 2]>) {
    const OPEN: &str = "<span class='mod-value'>";
    let mut text = String::new();
    let mut ranges = vec![];
    let mut rest = html;
    while let Some(i) = rest.find(OPEN) {
        text.push_str(&rest[..i]);
        rest = &rest[i + OPEN.len()..];
        // The span holds nested spans (the dash); find its own closing tag.
        let (mut depth, mut end) = (1, rest.len());
        let mut k = 0;
        while k < rest.len() {
            if rest[k..].starts_with("<span") {
                depth += 1;
            } else if rest[k..].starts_with("</span>") {
                depth -= 1;
                if depth == 0 {
                    end = k;
                    break;
                }
            }
            k += rest[k..].chars().next().map_or(1, char::len_utf8);
        }
        let inner = strip_tags(&rest[..end]);
        match read_value(&inner) {
            Some((sign, r)) => {
                text.push_str(&sign);
                text.push('#');
                ranges.push(r);
            }
            None => text.push_str(&inner),
        }
        rest = rest.get(end + "</span>".len()..).unwrap_or("");
    }
    text.push_str(rest);
    (strip_tags(&text).replace('\n', ", "), ranges)
}

fn strip_secondary(html: &str) -> String {
    const OPEN: &str = "<span class=\"secondary\">";
    let mut out = String::new();
    let mut rest = html;
    while let Some(i) = rest.find(OPEN) {
        out.push_str(rest[..i].trim_end_matches("<br>").trim_end_matches("<br/>"));
        rest = &rest[i + OPEN.len()..];
        rest = rest.find("</span>").map_or("", |j| &rest[j + "</span>".len()..]);
    }
    out.push_str(rest);
    out
}

/// Implicit line in Craft of Exile's form: "+(8-12) to all Attributes", "Adds 1 to 4 …".
fn implicit_line(html: &str) -> String {
    let (t, ranges) = mod_text(html);
    let mut out = String::new();
    let mut it = ranges.iter();
    for c in t.chars() {
        if c == '#' {
            match it.next() {
                Some([a, b]) if a == b => out.push_str(&fmt_num(*a)),
                Some([a, b]) => out.push_str(&format!("({}-{})", fmt_num(*a), fmt_num(*b))),
                None => out.push('#'),
            }
        } else {
            out.push(c);
        }
    }
    out
}
fn fmt_num(x: f64) -> String {
    if x.fract() == 0.0 {
        format!("{}", x as i64)
    } else {
        format!("{x}")
    }
}

/// Base names and implicit lines from the page's item tab (`id="<Class>Item"`).
pub fn page_bases(html: &str) -> Vec<(String, Vec<String>)> {
    let mut out = vec![];
    let mut from = 0;
    while let Some(i) = html[from..].find("Item\" class=\"tab-pane").map(|i| i + from) {
        let end = html[i + 10..]
            .find("class=\"tab-pane")
            .map_or(html.len(), |e| e + i + 10);
        let seg = &html[i..end];
        for piece in seg.split("<div class=\"flex-grow-1 ms-2\">").skip(1) {
            let Some(a0) = piece.find("<a ") else { continue };
            let Some(gt) = piece[a0..].find('>').map(|g| g + a0 + 1) else {
                continue;
            };
            let Some(close) = piece[gt..].find("</a>").map(|c| c + gt) else {
                continue;
            };
            let name = strip_tags(&piece[gt..close]);
            if name.is_empty() {
                continue;
            }
            let mut implicits = vec![];
            let mut r = &piece[close..];
            while let Some(k) = r.find("<div class=\"implicitMod\">") {
                r = &r[k + "<div class=\"implicitMod\">".len()..];
                // The line ends at its own </div> (no nested divs inside).
                let e = r.find("</div>").unwrap_or(r.len());
                implicits.push(implicit_line(&r[..e]));
                r = &r[e..];
            }
            out.push((name, implicits));
        }
        from = end;
    }
    out
}

/// A tab's markup by its id (`id="X"` up to the next tab), or "".
fn tab<'a>(html: &'a str, id: &str) -> &'a str {
    let Some(i) = html.find(&format!("id=\"{id}\"")) else {
        return "";
    };
    // The tab's own tag carries class="tab-pane": look past it.
    let from = (i + id.len() + 25).min(html.len());
    let end = html[from..].find("class=\"tab-pane").map_or(html.len(), |e| e + from);
    &html[i..end]
}

/// The anointments on a page (amulets): poe2db's "Liquid Emotions Passives" tab, one card per notable
/// with its three Distilled Emotions (links to the items: "Diluted_Liquid_Ire" → "Diluted Liquid
/// Ire") and its lines; `only` from the "Liquid Emotions Only Passives" tab. A name listed twice keeps
/// its first card.
pub fn page_anoints(html: &str) -> Vec<Anoint> {
    fn names(seg: &str) -> Vec<(String, &str)> {
        seg.split("<div class=\"flex-grow-1 ms-2\">")
            .skip(1)
            .filter_map(|piece| {
                let a = piece.find("class=\"PassiveSkills\"")?;
                let gt = piece[a..].find('>')? + a + 1;
                let close = piece[gt..].find("</a>")? + gt;
                let name = strip_tags(&piece[gt..close]).trim().to_string();
                (!name.is_empty()).then_some((name, &piece[close..]))
            })
            .collect()
    }
    let only: BTreeSet<String> = names(tab(html, "LiquidEmotionsOnlyPassives"))
        .into_iter()
        .map(|(n, _)| n)
        .collect();
    let mut seen = BTreeSet::new();
    let mut out = vec![];
    for (name, rest) in names(tab(html, "LiquidEmotionsPassives")) {
        if !seen.insert(name.clone()) {
            continue;
        }
        let mut emotions = vec![];
        if let Some(k) = rest.find("<span class='text-type'>") {
            let span = &rest[k..];
            let span = &span[..span.find("</span>").unwrap_or(span.len())];
            let mut r = span;
            while let Some(h) = r.find("href=\"") {
                r = &r[h + 6..];
                let e = r.find('"').unwrap_or(r.len());
                emotions.push(r[..e].replace('_', " "));
                r = &r[e..];
            }
        }
        let mut lines = vec![];
        let mut r = rest;
        while let Some(k) = r.find("<div class=\"implicitMod\">") {
            r = &r[k + "<div class=\"implicitMod\">".len()..];
            let e = r.find("</div>").unwrap_or(r.len());
            lines.push(implicit_line(&r[..e]));
            r = &r[e..];
        }
        if emotions.len() == 3 {
            out.push(Anoint {
                only: only.contains(&name),
                name,
                emotions,
                lines,
            });
        }
    }
    out
}

// ------------------------------------------------------------------ rows

fn s(v: &Value) -> String {
    match v {
        Value::String(x) => x.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        _ => String::new(),
    }
}
use super::num;
fn truthy(v: &Value) -> bool {
    match v {
        Value::Bool(b) => *b,
        Value::String(x) => x == "1" || x.eq_ignore_ascii_case("true"),
        Value::Number(n) => n.as_f64().unwrap_or(0.0) != 0.0,
        _ => false,
    }
}
fn strs(v: &Value) -> Vec<String> {
    v.as_array()
        .map(|a| a.iter().map(s).filter(|x| !x.is_empty()).collect())
        .unwrap_or_default()
}

const LORDS: &[(&str, &str)] = &[
    ("amanamu_mod", "Amanamu"),
    ("kurgal_mod", "Kurgal"),
    ("ulaman_mod", "Ulaman"),
];

/// One table row read.
#[derive(Clone, Debug)]
pub struct Row {
    pub name: String,
    pub level: u32,
    pub affix: String,
    pub families: Vec<String>,
    pub weight: f64,
    pub text: String,
    pub ranges: Vec<[f64; 2]>,
    pub spawn: Vec<String>,
    pub adds: Vec<String>,
    pub tags: Vec<String>,
    pub lord: Option<String>,
    pub is_alloy: bool,
    pub removes: bool,
}

pub fn rows(html: &str, key: &str) -> Vec<Row> {
    json_array(html, key)
        .unwrap_or_default()
        .iter()
        .map(|r| {
            // Hidden stats (`<span class="secondary">minion area of effect +% [3,6]</span>`) aren't text
            // the game shows on gear (else jewels' desecrated minion life mod reads "…, minion area
            // of effect +% [3,6]"). Map mods keep theirs: they name a tablet's mechanic.
            let (text, ranges) = mod_text(&strip_secondary(&s(&r["str"])));
            let fossil = strs(&r["fossil_no"]);
            let lord = LORDS
                .iter()
                .find(|(t, _)| fossil.iter().any(|f| f == t))
                .map(|(_, l)| l.to_string());
            Row {
                name: strip_tags(&s(&r["Name"])),
                level: num(&r["Level"]) as u32,
                affix: match s(&r["ModGenerationTypeID"]).as_str() {
                    "1" => "prefix",
                    "2" => "suffix",
                    _ => "corrupted",
                }
                .to_string(),
                families: strs(&r["ModFamilyList"]),
                weight: num(&r["DropChance"]),
                text,
                ranges,
                spawn: strs(&r["spawn_no"]),
                adds: strs(&r["adds_no"]),
                tags: fossil
                    .into_iter()
                    .filter(|t| !LORDS.iter().any(|(l, _)| l == t) && t != "unveiled_mod")
                    .collect(),
                lord,
                is_alloy: truthy(&r["IsAlloy"]),
                removes: truthy(&r["Removes"]),
            }
        })
        .collect()
}

/// For a base with these tags: None = the row can't spawn (its first matching spawn tag is a `no_*`
/// tag or `default`, or none matches); else the `no_*` tags listed before that match, which block
/// the row when another mod adds them (`adds_no`).
pub fn spawn_rule(row: &Row, base_tags: &BTreeSet<String>) -> Option<Vec<String>> {
    let mut blocks = vec![];
    for t in &row.spawn {
        if base_tags.contains(t) {
            return if t.starts_with("no_") || t == "default" {
                None
            } else {
                Some(blocks)
            };
        }
        if t.starts_with("no_") {
            blocks.push(t.clone());
        }
    }
    None
}

fn pool_mod(r: &Row, id_prefix: &str) -> PoolMod {
    PoolMod {
        id: format!("{id_prefix}{}|{}", r.affix, r.text),
        text: r.text.clone(),
        affix: r.affix.clone(),
        families: r.families.clone(),
        tags: r.tags.clone(),
        level: r.level,
        weight: r.weight,
        tier: 0,
        ranges: r.ranges.clone(),
        lord: r.lord.clone(),
        adds: r.adds.clone(),
        blocks: vec![],
        unweighted: false,
    }
}

/// Tier numbers: 1 = the highest level of each (side, text) among `mods`.
fn number_tiers(mods: &mut [PoolMod]) {
    let mut by: HashMap<(String, String), Vec<usize>> = HashMap::new();
    for (i, m) in mods.iter().enumerate() {
        by.entry((m.affix.clone(), m.text.clone())).or_default().push(i);
    }
    for idx in by.values() {
        let mut v = idx.clone();
        v.sort_by(|&a, &b| mods[b].level.cmp(&mods[a].level));
        for (n, &i) in v.iter().enumerate() {
            mods[i].tier = n as u32 + 1;
        }
    }
}

// ------------------------------------------------------------------ repoe bases

pub struct RepoeBase {
    pub tags: BTreeSet<String>,
    pub drop_level: u32,
    pub properties: HashMap<String, f64>,
}

/// Released, real (not "undefined" domain) bases by name.
pub fn repoe_bases(json: &str) -> Result<HashMap<String, (String, RepoeBase)>> {
    let v: HashMap<String, Value> = serde_json::from_str(json).context("base_items.json")?;
    let mut out = HashMap::new();
    let mut keys: Vec<&String> = v.keys().collect();
    keys.sort();
    for k in keys {
        let b = &v[k];
        if s(&b["release_state"]) != "released" || s(&b["domain"]) == "undefined" {
            continue;
        }
        let mut props = HashMap::new();
        if let Value::Object(o) = &b["properties"] {
            for (pk, pv) in o {
                let x = match pv {
                    Value::Object(mm) => mm.get("max").map(num),
                    Value::Number(n) => n.as_f64(),
                    _ => None,
                };
                if let Some(x) = x {
                    props.insert(pk.clone(), x);
                }
            }
        }
        let name = s(&b["name"]);
        out.entry(name).or_insert((
            s(&b["item_class"]),
            RepoeBase {
                tags: strs(&b["tags"]).into_iter().collect(),
                drop_level: num(&b["drop_level"]) as u32,
                properties: props,
            },
        ));
    }
    Ok(out)
}

// ------------------------------------------------------------------ pools

/// The wand / staff element a base is locked to: the one spell element it has no `no_*` tag for.
fn element_of(tags: &BTreeSet<String>) -> Option<&'static str> {
    const E: &[(&str, &str)] = &[
        ("fire", "Fire"),
        ("cold", "Ice"),
        ("lightning", "Lightning"),
        ("chaos", "Chaos"),
        ("physical", "Physical"),
    ];
    let free: Vec<&str> = E
        .iter()
        .filter(|(e, _)| !tags.contains(&format!("no_{e}_spell_mods")))
        .map(|(_, n)| *n)
        .collect();
    if free.len() == 1 { Some(free[0]) } else { None }
}

fn slug(s: &str) -> String {
    let mut out = String::new();
    for c in s.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
        } else if !out.ends_with('_') {
            out.push('_');
        }
    }
    out.trim_matches('_').to_string()
}

/// Pools of one page: its bases grouped by the mods they can roll (wands and staves split by
/// element; a base whose tags differ from the rest gets its own pool).
pub fn page_pools(pg: &Page, html: &str, repoe: &HashMap<String, (String, RepoeBase)>) -> Vec<Pool> {
    let normal = rows(html, "normal");
    let desecrated = rows(html, "desecrated");
    let corrupted = rows(html, "corrupted");
    let upgrades = rows(html, "corruption_upgrade");
    let ess = rows(html, "essence");
    let perfect = rows(html, "perfect_essence");
    let liquids = rows(html, "liquid");
    // Altered Collarbone's "otherworldly" mods (rings, amulets, belts): rows that spawn once the item
    // carries `breach_desecration` (the bone's tag, read from their spawn lists).
    let otherworldly = rows(html, "breach_otherworldly");
    let anoints = page_anoints(html);

    // The page's bases: from its item tab, else (jewel pages) the page name itself.
    let mut listed = page_bases(html);
    // A name can be listed more than once (variants of one base): keep the first.
    let mut seen = BTreeSet::new();
    listed.retain(|(n, _)| seen.insert(n.clone()));
    if listed.is_empty() {
        listed.push((pg.pool.to_string(), vec![]));
    }
    type Key = Vec<(usize, Vec<String>)>;
    let mut groups: BTreeMap<Key, Vec<(String, Vec<String>, &RepoeBase)>> = BTreeMap::new();
    for (name, imps) in &listed {
        let Some((class, rb)) = repoe.get(name) else { continue };
        if class != pg.class || pg.tag.is_some_and(|t| !rb.tags.contains(t)) {
            continue;
        }
        let key: Key = normal
            .iter()
            .enumerate()
            .filter(|(_, r)| r.weight > 0.0)
            .filter_map(|(i, r)| spawn_rule(r, &rb.tags).map(|b| (i, b)))
            .collect();
        if key.is_empty() {
            continue;
        }
        groups.entry(key).or_default().push((name.clone(), imps.clone(), rb));
    }
    let many = groups.len() > 1;
    let mut out = vec![];
    for (key, bases) in groups {
        let tags = &bases[0].2.tags;
        let name = if !many {
            pg.pool.to_string()
        } else if let Some(e) = element_of(tags) {
            format!("{e} {}", pg.pool)
        } else if tags.iter().any(|t| t.ends_with("_spell_mods")) || bases.len() > 1 {
            pg.pool.to_string()
        } else {
            format!("{} ({})", pg.pool, bases[0].0)
        };
        let id = slug(&name);
        let prefix = String::new();
        let mut mods: Vec<PoolMod> = key
            .iter()
            .map(|(i, blocks)| {
                let mut m = pool_mod(&normal[*i], &prefix);
                m.blocks = blocks.clone();
                m
            })
            .collect();
        number_tiers(&mut mods);
        // poe2db's placeholder: weight 1 among mods weighing hundreds (cast speed on rings and
        // amulets, ES recharge on ES body armours, …). Kept as 1, flagged so the UI says so.
        let heaviest = mods.iter().map(|m| m.weight).fold(0.0, f64::max);
        for m in &mut mods {
            m.unweighted = heaviest >= 100.0 && m.weight <= 1.0;
        }
        // Rows tagged only `default` (jewel corruptions) belong to the whole page.
        let fits = |r: &Row| spawn_rule(r, tags).is_some() || r.spawn.iter().all(|t| t == "default");
        let mut des: Vec<PoolMod> = desecrated
            .iter()
            .filter(|r| fits(r))
            .map(|r| pool_mod(r, &prefix))
            .collect();
        number_tiers(&mut des);
        let mut cor: Vec<PoolMod> = corrupted
            .iter()
            .filter(|r| fits(r))
            .map(|r| pool_mod(r, &prefix))
            .collect();
        number_tiers(&mut cor);
        let mut upg: Vec<PoolMod> = upgrades
            .iter()
            .filter(|r| fits(r))
            .map(|r| pool_mod(r, &prefix))
            .collect();
        number_tiers(&mut upg);
        let mut breach_tags = tags.clone();
        breach_tags.insert("breach_desecration".to_string());
        let mut other: Vec<PoolMod> = otherworldly
            .iter()
            .filter(|r| spawn_rule(r, &breach_tags).is_some())
            .map(|r| pool_mod(r, &prefix))
            .collect();
        number_tiers(&mut other);
        // Essences: the tier is the rolled tier with the same text and ranges, if any.
        let essence = |r: &Row, perfect: bool| {
            let mut m = pool_mod(r, &prefix);
            m.tier = mods
                .iter()
                .find(|x| x.affix == m.affix && x.text == m.text && x.ranges == m.ranges)
                .map_or(1, |x| x.tier);
            EssenceMod {
                essence: r.name.clone(),
                removes: perfect && (r.removes || !r.is_alloy),
                alloy: r.is_alloy,
                m,
            }
        };
        let mut essences: Vec<EssenceMod> = ess.iter().map(|r| essence(r, false)).collect();
        essences.extend(perfect.iter().map(|r| essence(r, true)));
        let liq: Vec<EssenceMod> = liquids.iter().map(|r| essence(r, false)).collect();
        let mut items: Vec<BaseItem> = bases
            .iter()
            .map(|(n, imps, rb)| BaseItem {
                name: n.clone(),
                drop_level: rb.drop_level,
                properties: rb.properties.clone(),
                implicits: imps.clone(),
                legacy: false,
            })
            .collect();
        items.sort_by(|a, b| a.drop_level.cmp(&b.drop_level).then(a.name.cmp(&b.name)));
        let base = Base {
            id,
            name,
            item_class: pg.item_class.to_string(),
            max_affix: pg.max_affix,
            items,
        };
        out.push(Pool {
            base,
            mods,
            essences,
            desecrated: des,
            corrupted: cor,
            upgrades: upg,
            liquids: liq,
            otherworldly: other,
            anoints: anoints.clone(),
            group: pg.group.to_string(),
        });
    }
    out
}

/// Every cached page + the base list → pools. Missing pages are skipped (listed in `missing`).
pub fn parse_all(pages: &[(&Page, String)], base_items_json: &str) -> Result<Parsed> {
    let repoe = repoe_bases(base_items_json)?;
    let mut pools = HashMap::new();
    let mut groups: Vec<BaseGroup> = vec![];
    for (pg, html) in pages {
        for pool in page_pools(pg, html, &repoe) {
            match groups.iter_mut().find(|g| g.name == pool.group) {
                Some(g) => g.bases.push(pool.base.clone()),
                None => groups.push(BaseGroup {
                    name: pool.group.clone(),
                    bases: vec![pool.base.clone()],
                }),
            }
            pools.insert(pool.base.id.clone(), pool);
        }
    }
    for g in &mut groups {
        g.bases.sort_by(|a, b| a.name.cmp(&b.name));
    }
    groups.sort_by(|a, b| a.name.cmp(&b.name));
    anyhow::ensure!(!pools.is_empty(), "the poe2db pages have no craftable bases");
    Ok(Parsed {
        groups,
        pools,
        ids: Ids::default(),
    })
}

/// The cached files parsed, None if any is missing.
pub fn load() -> Result<Option<Parsed>> {
    let Ok(bi) = std::fs::read_to_string(base_items_path()) else {
        return Ok(None);
    };
    let mut pages = vec![];
    for pg in PAGES {
        let Ok(h) = std::fs::read_to_string(page_path(pg.page)) else {
            return Ok(None);
        };
        pages.push((pg, h));
    }
    parse_all(&pages, &bi).map(Some)
}
