//! Named solves saved on the Solver tab (a Save button with a name), so a solve needn't be
//! regenerated each time. Each is
//! `<data dir>/craft/solves/<stem>.json` (name, when, the solve's summary, the page's view and its
//! emulator check, both opaque here) + `<stem>.solve` (every state's value and best move,
//! `solver::write_kept`). Saving a name again replaces it; nothing is saved without the button.
use super::solver;
use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::PathBuf;

#[derive(Serialize, Deserialize)]
struct Meta {
    name: String,
    saved: i64,
    out: solver::Solution,
    #[serde(default)]
    view: Value,
    #[serde(default)]
    check: Value,
}
#[derive(Serialize)]
pub struct Info {
    pub name: String,
    /// Unix seconds.
    pub saved: i64,
    #[serde(rename = "startValue")]
    pub start_value: Option<f64>,
    pub states: usize,
    /// From a new base with the bases bought (`startValue` + the view's `basePrice`).
    pub total: Option<f64>,
    /// The page's one-line description (its `view.summary`).
    pub summary: Option<String>,
    pub bytes: u64,
    /// The base's pool (`view.poolId`) and base name (`view.base`): the Crafts list's base filter.
    #[serde(rename = "poolId")]
    pub pool_id: Option<String>,
    pub base: Option<String>,
}
/// A saved solve kept again (`out.id` = its new id) with what the page saved alongside.
#[derive(Serialize)]
pub struct Opened {
    pub name: String,
    pub saved: i64,
    pub out: solver::Solution,
    pub view: Value,
    pub check: Value,
}

pub fn dir() -> PathBuf {
    super::dir().join("solves")
}
/// A file stem from the name: its letters and digits, then a hash so names differing only in
/// punctuation don't collide.
fn stem(name: &str) -> String {
    let mut slug: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect();
    slug = slug.split('-').filter(|p| !p.is_empty()).collect::<Vec<_>>().join("-");
    slug.truncate(48);
    let h = name
        .bytes()
        .fold(0xcbf29ce484222325u64, |h, b| (h ^ b as u64).wrapping_mul(0x100000001b3));
    format!("{slug}-{:08x}", h as u32)
}
fn info(m: &Meta, bytes: u64) -> Info {
    Info {
        name: m.name.clone(),
        saved: m.saved,
        start_value: m.out.start_value,
        states: m.out.states,
        total: m
            .view
            .get("startDiv")
            .and_then(|v| v.as_f64())
            .or(m.out.start_value)
            .map(|v| v + m.view.get("basePrice").and_then(|b| b.as_f64()).unwrap_or(0.0)),
        summary: m.view.get("summary").and_then(|s| s.as_str()).map(String::from),
        bytes,
        pool_id: m.view.get("poolId").and_then(|s| s.as_str()).map(String::from),
        base: m.view.get("base").and_then(|s| s.as_str()).map(String::from),
    }
}

/// Saves the kept solve `id` under `name` (replacing a solve of that name).
pub fn save(id: u64, name: &str, out: solver::Solution, view: Value, check: Value) -> Result<Info> {
    let name = name.trim();
    anyhow::ensure!(!name.is_empty(), "Give the solve a name.");
    let d = dir();
    std::fs::create_dir_all(&d)?;
    let st = stem(name);
    let sp = d.join(format!("{st}.solve"));
    solver::write_kept(id, &sp)?;
    let saved = crate::cx::now();
    let m = Meta {
        name: name.into(),
        saved,
        out,
        view,
        check,
    };
    let mp = d.join(format!("{st}.json"));
    let tmp = mp.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec(&m)?)?;
    std::fs::rename(&tmp, &mp)?;
    Ok(info(&m, std::fs::metadata(&sp).map(|x| x.len()).unwrap_or(0)))
}
/// The saved solves, newest first (files that don't read are left out).
pub fn list() -> Result<Vec<Info>> {
    let d = dir();
    let mut out = vec![];
    let Ok(rd) = std::fs::read_dir(&d) else { return Ok(out) };
    for e in rd.flatten() {
        let p = e.path();
        if p.extension().and_then(|x| x.to_str()) != Some("json") {
            continue;
        }
        let Ok(m) = std::fs::read(&p)
            .map_err(anyhow::Error::from)
            .and_then(|b| Ok(serde_json::from_slice::<Meta>(&b)?))
        else {
            continue;
        };
        let sp = p.with_extension("solve");
        let Ok(md) = std::fs::metadata(&sp) else { continue };
        out.push(info(&m, md.len()));
    }
    out.sort_by(|a, b| b.saved.cmp(&a.saved).then(a.name.cmp(&b.name)));
    Ok(out)
}
fn read_meta(name: &str) -> Result<Meta> {
    read_meta_in(&dir(), name)
}
fn read_meta_in(d: &std::path::Path, name: &str) -> Result<Meta> {
    let st = stem(name.trim());
    Ok(serde_json::from_slice(
        &std::fs::read(d.join(format!("{st}.json")))
            .map_err(|_| anyhow::anyhow!("No saved solve named \"{name}\"."))?,
    )?)
}
/// A saved solve's summary, view and emulator check without its states (the Crafts list's detail;
/// `out.id` is stale: `open` keeps it again to query it).
pub fn meta(name: &str) -> Result<Opened> {
    let m = read_meta(name)?;
    Ok(Opened {
        name: m.name,
        saved: m.saved,
        out: m.out,
        view: m.view,
        check: m.check,
    })
}
pub fn open(name: &str) -> Result<Opened> {
    let st = stem(name.trim());
    let d = dir();
    let m = read_meta(name)?;
    let mut out = m.out;
    out.id = solver::read_kept(&d.join(format!("{st}.solve")))?;
    Ok(Opened {
        name: m.name,
        saved: m.saved,
        out,
        view: m.view,
        check: m.check,
    })
}
/// Renames a saved solve (its two files moved to the new name's stem); refused when another solve has
/// the new name.
pub fn rename(from: &str, to: &str) -> Result<Info> {
    rename_in(&dir(), from, to)
}
fn rename_in(d: &std::path::Path, from: &str, to: &str) -> Result<Info> {
    let to = to.trim();
    anyhow::ensure!(!to.is_empty(), "Give the solve a name.");
    let mut m = read_meta_in(d, from)?;
    let (a, b) = (stem(from.trim()), stem(to));
    if a != b {
        anyhow::ensure!(
            !d.join(format!("{b}.json")).exists(),
            "A solve named \"{to}\" is already saved."
        );
        std::fs::rename(d.join(format!("{a}.solve")), d.join(format!("{b}.solve")))?;
    }
    m.name = to.into();
    let mp = d.join(format!("{b}.json"));
    let tmp = mp.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec(&m)?)?;
    std::fs::rename(&tmp, &mp)?;
    if a != b {
        std::fs::remove_file(d.join(format!("{a}.json")))?;
    }
    Ok(info(
        &m,
        std::fs::metadata(d.join(format!("{b}.solve")))
            .map(|x| x.len())
            .unwrap_or(0),
    ))
}
pub fn delete(name: &str) -> Result<()> {
    let st = stem(name.trim());
    let d = dir();
    for ext in ["json", "solve"] {
        let p = d.join(format!("{st}.{ext}"));
        if p.exists() {
            std::fs::remove_file(p)?;
        }
    }
    Ok(())
}
