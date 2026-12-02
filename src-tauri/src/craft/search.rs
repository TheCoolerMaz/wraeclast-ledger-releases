//! The text the in-game search box (stash, vendor, inventory, map device) can match, for the
//! search-string (regex) generator (`src/tabs/craft/search/searchRegex.ts`, Craft tab "Search strings").
//!
//! Gear: every modifier line poe2db lists on the cached item-class pages (normal, desecrated,
//! essence, corruption, liquid and otherworldly tables, implicits), the mod names (the advanced
//! Ctrl+Alt text shows them, and 0.5.0's notes say the search matches that format: unverified) and
//! the base names. Waystones and tablets: poe2db's `Waystones` and `Tablet` pages, whose modifier
//! tables are plain HTML (`<tr><td>level</td><td>Prefix</td><td>lines with <br></td></tr>`, the
//! desecrated table's first column is the mod's name) rather than the gear pages' embedded JSON.
//! Lines in lower case ending in `[n]` ("map contains powerful map boss [0]") are hidden stats the
//! game doesn't show: dropped, but a tablet's "<mechanic> additional core league level" says which
//! league mechanic it belongs to (`mechanic`).
use super::poe2db::{self, mod_text, page_bases, rows, strip_tags};
use anyhow::Result;
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};

/// One line of a map / tablet modifier: text with `#` per value, a [min, max] per `#`.
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct Line {
    pub text: String,
    pub ranges: Vec<[f64; 2]>,
}

#[derive(Clone, Debug, Serialize)]
pub struct MapMod {
    /// Mod level (the waystone tier's area level it needs); 0 where the table has none.
    pub level: u32,
    pub affix: String,
    /// The desecrated table's mod name; empty elsewhere.
    pub name: String,
    pub lines: Vec<Line>,
    /// Tablets: the league mechanic its hidden stat names ("ritual", "delirium", "incursion",
    /// "abyss", "breach", "expedition"; "boss" for "map contains powerful map boss").
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mechanic: Option<String>,
}

#[derive(Clone, Debug, Serialize, Default)]
pub struct SearchData {
    /// Every distinct gear line (text with `#`), hybrids split into their lines, with each `#`'s
    /// lowest and highest value over every base and tier (implicits' from their text; empty where
    /// no source gave any).
    pub gear_lines: Vec<Line>,
    /// Gear mod names and base names (other text an item can show).
    pub gear_names: Vec<String>,
    /// None while the page isn't downloaded.
    pub waystone: Option<Vec<MapMod>>,
    pub waystone_desecrated: Option<Vec<MapMod>>,
    pub tablet: Option<Vec<MapMod>>,
}

/// poe2db joins a hybrid's lines with ", " (`mod_text`); a new line starts with a capital, a
/// number, a sign or a bracket.
pub fn split_hybrid(text: &str) -> Vec<String> {
    let mut out = vec![];
    let mut cur = String::new();
    let mut rest = text;
    while let Some(i) = rest.find(", ") {
        let next = rest[i + 2..].chars().next();
        cur.push_str(&rest[..i]);
        if next.is_some_and(|c| c.is_uppercase() || c.is_ascii_digit() || "#+-(".contains(c)) {
            out.push(std::mem::take(&mut cur));
        } else {
            cur.push_str(", ");
        }
        rest = &rest[i + 2..];
    }
    cur.push_str(rest);
    out.push(cur);
    out.into_iter()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
        .collect()
}

/// A hidden stat line: "map contains powerful map boss [0]", "ritual additional core league level [0]".
fn hidden(line: &str) -> bool {
    line.chars().next().is_some_and(|c| c.is_ascii_lowercase()) && line.trim_end().ends_with(']')
}

fn mechanic_of(hidden_lines: &[String]) -> Option<String> {
    for h in hidden_lines {
        if let Some(i) = h.find(" additional core league level") {
            return Some(h[..i].trim().to_string());
        }
        if h.starts_with("map contains powerful map boss") {
            return Some("boss".into());
        }
    }
    None
}

/// The cells' inner HTML of each `<tr>` in the first `<tbody>` after `id="{section}"`, with the
/// `<th>` names of the table's header.
fn table(html: &str, section: &str) -> Option<(Vec<String>, Vec<Vec<String>>)> {
    let at = html.find(&format!("id=\"{section}\""))?;
    let body_at = html[at..].find("<tbody").map(|i| i + at)?;
    let head = &html[at..body_at];
    let heads: Vec<String> = head
        .split("<th>")
        .skip(1)
        .map(|h| strip_tags(h.split("</th>").next().unwrap_or("")))
        .collect();
    let end = html[body_at..].find("</tbody>").map_or(html.len(), |i| i + body_at);
    let body = &html[body_at..end];
    let mut out = vec![];
    for tr in body.split("<tr>").skip(1) {
        let tr = tr.split("</tr>").next().unwrap_or("");
        let cells: Vec<String> = tr
            .split("<td")
            .skip(1)
            .map(|c| {
                let c = &c[c.find('>').map_or(0, |i| i + 1)..];
                c.split("</td>").next().unwrap_or("").to_string()
            })
            .collect();
        out.push(cells);
    }
    Some((heads, out))
}

/// A modifier table (`WaystonesMods`, `DesecratedWaystoneMods`, `PrecursorTowersMods`) read.
pub fn map_mods(html: &str, section: &str) -> Option<Vec<MapMod>> {
    let (heads, trs) = table(html, section)?;
    let col = |name: &str| heads.iter().position(|h| h.eq_ignore_ascii_case(name));
    let (lvl, side, desc, name) = (col("Level"), col("Pre/Suf")?, col("Description")?, col("Name"));
    let mut out = vec![];
    for cells in trs {
        let Some(d) = cells.get(desc) else { continue };
        let mut lines = vec![];
        let mut hid = vec![];
        for part in d
            .split("<br>")
            .flat_map(|p| p.split("<br />"))
            .flat_map(|p| p.split("<br/>"))
        {
            let (text, ranges) = mod_text(part);
            let text = text.trim().to_string();
            if text.is_empty() {
                continue;
            }
            if hidden(&text) {
                hid.push(text);
            } else {
                lines.push(Line { text, ranges });
            }
        }
        if lines.is_empty() {
            continue;
        }
        let affix = strip_tags(cells.get(side).map_or("", |s| s)).to_ascii_lowercase();
        out.push(MapMod {
            level: lvl
                .and_then(|i| cells.get(i))
                .and_then(|s| strip_tags(s).trim().parse().ok())
                .unwrap_or(0),
            affix,
            name: name
                .and_then(|i| cells.get(i))
                .map(|s| strip_tags(s).trim().to_string())
                .unwrap_or_default(),
            lines,
            mechanic: mechanic_of(&hid),
        });
    }
    Some(out)
}

// `socketable` / `bonded`: runes and soul cores show their lines on the gear they're in ("o str" for
// +# to Strength also matches Soul Core of Atmohua's "Convert 40% of Requirements to Strength").
const GEAR_TABLES: &[&str] = &[
    "normal",
    "desecrated",
    "essence",
    "perfect_essence",
    "corrupted",
    "corruption_upgrade",
    "liquid",
    "breach_otherworldly",
    "socketable",
    "bonded",
];

/// Gear lines (with their value ranges over every base) and names from the cached item-class pages.
pub fn gear(pages: &[String]) -> (Vec<Line>, Vec<String>) {
    // Per line: the union of each `#`'s range over the sources that gave one.
    let mut lines: BTreeMap<String, Option<Vec<[f64; 2]>>> = BTreeMap::new();
    let mut names = BTreeSet::new();
    let mut add = |text: String, ranges: Option<&[[f64; 2]]>| {
        let n = text.matches('#').count();
        let r = ranges.filter(|r| r.len() == n).map(|r| r.to_vec());
        let e = lines.entry(text).or_insert_with(|| r.clone());
        match (e.as_mut(), r) {
            (Some(cur), Some(r)) => {
                for (c, x) in cur.iter_mut().zip(r) {
                    c[0] = c[0].min(x[0]);
                    c[1] = c[1].max(x[1]);
                }
            }
            (None, Some(r)) => *e = Some(r),
            _ => {}
        }
    };
    for html in pages {
        for key in GEAR_TABLES {
            for r in rows(html, key) {
                let mut k = 0;
                for l in split_hybrid(&r.text) {
                    let n = l.matches('#').count();
                    let rs = r.ranges.get(k..k + n);
                    k += n;
                    add(l, rs);
                }
                if !r.name.is_empty() {
                    names.insert(r.name);
                }
            }
        }
        for (base, imps) in page_bases(html) {
            names.insert(base);
            for i in imps {
                // Implicits carry their ranges ("+(8-12) to all Attributes"): back to `#`.
                let rs = text_ranges(&i);
                let mut k = 0;
                for l in split_hybrid(&hash_numbers(&i)) {
                    let n = l.matches('#').count();
                    add(l.clone(), rs.get(k..k + n));
                    k += n;
                }
            }
        }
    }
    (
        lines
            .into_iter()
            .map(|(text, r)| Line {
                text,
                ranges: r.unwrap_or_default(),
            })
            .collect(),
        names.into_iter().collect(),
    )
}

/// The values `hash_numbers` replaces, in order: "(8-12)" → [8, 12], "4" → [4, 4].
pub fn text_ranges(s: &str) -> Vec<[f64; 2]> {
    let mut out = vec![];
    let mut chars = s.chars().peekable();
    let num = |t: &str| t.trim().parse::<f64>().ok();
    while let Some(c) = chars.next() {
        if c == '(' && chars.peek().is_some_and(|d| d.is_ascii_digit() || *d == '-') {
            let mut inner = String::new();
            for d in chars.by_ref() {
                if d == ')' {
                    break;
                }
                inner.push(d);
            }
            // "8-12", "-5--3": split at the "-" after the first number.
            let at = inner.char_indices().skip(1).find(|&(_, ch)| ch == '-').map(|(i, _)| i);
            let r = match at {
                Some(i) => num(&inner[..i]).zip(num(&inner[i + 1..])).map(|(a, b)| [a, b]),
                None => num(&inner).map(|a| [a, a]),
            };
            out.push(r.unwrap_or([0.0, 0.0]));
        } else if c.is_ascii_digit() {
            let mut t = c.to_string();
            while chars.peek().is_some_and(|d| d.is_ascii_digit() || *d == '.') {
                t.push(chars.next().unwrap());
            }
            let v = num(&t).unwrap_or(0.0);
            out.push([v, v]);
        }
    }
    out
}

/// "+(8-12) to all Attributes" / "Adds 1 to 4" → "+# to all Attributes" / "Adds # to #".
pub fn hash_numbers(s: &str) -> String {
    let mut out = String::new();
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '(' && chars.peek().is_some_and(|d| d.is_ascii_digit() || *d == '-') {
            for d in chars.by_ref() {
                if d == ')' {
                    break;
                }
            }
            out.push('#');
        } else if c.is_ascii_digit() {
            while chars.peek().is_some_and(|d| d.is_ascii_digit() || *d == '.') {
                chars.next();
            }
            out.push('#');
        } else {
            out.push(c);
        }
    }
    out
}

/// `load`, kept while the cached pages' mtimes are unchanged: Search strings and Tablet strings
/// call it on every mount, and re-reading and parsing ~25 MB of pages takes 150–180 ms.
pub fn cached() -> Result<std::sync::Arc<SearchData>> {
    static KEPT: std::sync::Mutex<Option<(Vec<Option<std::time::SystemTime>>, std::sync::Arc<SearchData>)>> =
        std::sync::Mutex::new(None);
    let stamp: Vec<Option<std::time::SystemTime>> = poe2db::PAGES
        .iter()
        .map(|p| p.page)
        .chain(["Waystones", "Tablet"])
        .map(|p| std::fs::metadata(poe2db::page_path(p)).and_then(|m| m.modified()).ok())
        .collect();
    let mut kept = KEPT.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((s, d)) = kept.as_ref()
        && *s == stamp
    {
        return Ok(d.clone());
    }
    let d = std::sync::Arc::new(load()?);
    *kept = Some((stamp, d.clone()));
    Ok(d)
}

/// Everything from the cache; pages not downloaded are left out (None / skipped).
pub fn load() -> Result<SearchData> {
    let pages: Vec<String> = poe2db::PAGES
        .iter()
        .filter_map(|p| std::fs::read_to_string(poe2db::page_path(p.page)).ok())
        .collect();
    let (gear_lines, gear_names) = gear(&pages);
    let way = std::fs::read_to_string(poe2db::page_path("Waystones")).ok();
    let tab = std::fs::read_to_string(poe2db::page_path("Tablet")).ok();
    Ok(SearchData {
        gear_lines,
        gear_names,
        waystone: way.as_deref().and_then(|h| map_mods(h, "WaystonesMods")),
        waystone_desecrated: way.as_deref().and_then(|h| map_mods(h, "DesecratedWaystoneMods")),
        tablet: tab.as_deref().and_then(|h| map_mods(h, "PrecursorTowersMods")),
    })
}
