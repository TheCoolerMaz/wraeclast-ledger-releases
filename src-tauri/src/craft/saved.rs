//! Named solves saved on the Solver tab (a Save button with a name), so a solve needn't be
//! regenerated each time. Each is
//! `<data dir>/craft/solves/<stem>.json` (name, when, the solve's summary, the page's view and its
//! emulator check, both opaque here, and the name of its policy file) + that policy file (every state's
//! value and best move, `solver::write_kept`). A policy file is written once under a fresh name and never
//! changed; the `.json` (replaced by a rename) is the one commit point, so a save or rename that fails
//! partway leaves the previous pair as it was. Saving a name again replaces it; nothing is saved without
//! the button.
use super::solver;
use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};

#[derive(Serialize, Deserialize)]
struct Meta {
    name: String,
    saved: i64,
    out: solver::Solution,
    #[serde(default)]
    view: Value,
    #[serde(default)]
    check: Value,
    /// The policy file's name in the same folder; `<stem>.solve` when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    policy: Option<String>,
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

/// The policy file `m` points to (a plain file name in `d`; anything else is refused).
fn policy_path(d: &Path, st: &str, m: &Meta) -> Result<PathBuf> {
    match &m.policy {
        None => Ok(d.join(format!("{st}.solve"))),
        Some(f) if f.ends_with(".solve") && !f.contains(['/', '\\']) && !f.starts_with('.') => Ok(d.join(f)),
        Some(f) => anyhow::bail!("Saved solve \"{}\" points to an invalid file ({f}).", m.name),
    }
}
/// Writes `m` as `<st>.json` through a temp file and a rename (the commit point).
fn write_meta(d: &Path, st: &str, m: &Meta) -> Result<()> {
    let mp = d.join(format!("{st}.json"));
    let tmp = mp.with_extension("json.tmp");
    let res = std::fs::write(&tmp, serde_json::to_vec(m)?).and_then(|_| std::fs::rename(&tmp, &mp));
    if res.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    Ok(res?)
}
/// Every policy file a saved solve in `d` points to.
fn policies_in_use(d: &Path) -> std::collections::HashSet<PathBuf> {
    let mut used = std::collections::HashSet::new();
    let Ok(rd) = std::fs::read_dir(d) else { return used };
    for e in rd.flatten() {
        let p = e.path();
        if p.extension().and_then(|x| x.to_str()) != Some("json") {
            continue;
        }
        let (Some(st), Ok(b)) = (p.file_stem().and_then(|x| x.to_str()), std::fs::read(&p)) else {
            continue;
        };
        if let Ok(m) = serde_json::from_slice::<Meta>(&b)
            && let Ok(pp) = policy_path(d, st, &m)
        {
            used.insert(pp);
        }
    }
    used
}
/// Removes `p` unless a saved solve still points to it (best effort: a file left behind only takes space).
fn remove_policy_if_unused(d: &Path, p: &Path) {
    if !policies_in_use(d).contains(p) {
        let _ = std::fs::remove_file(p);
    }
}

/// Saves the kept solve `id` under `name` (replacing a solve of that name).
pub fn save(id: u64, name: &str, out: solver::Solution, view: Value, check: Value) -> Result<Info> {
    save_in(&dir(), name, out, view, check, |p| solver::write_kept(id, p))
}
fn save_in(
    d: &Path,
    name: &str,
    out: solver::Solution,
    view: Value,
    check: Value,
    write_policy: impl FnOnce(&Path) -> Result<()>,
) -> Result<Info> {
    let name = name.trim();
    anyhow::ensure!(!name.is_empty(), "Give the solve a name.");
    std::fs::create_dir_all(d)?;
    let st = stem(name);
    let old = read_meta_in(d, name).ok().and_then(|m| policy_path(d, &st, &m).ok());
    // A fresh name for the new policy: the old pair stays readable until the `.json` is replaced.
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|t| t.as_nanos())
        .unwrap_or(0);
    let pf = format!("{st}.{nanos:x}.solve");
    let sp = d.join(&pf);
    let m = Meta {
        name: name.into(),
        saved: crate::cx::now(),
        out,
        view,
        check,
        policy: Some(pf),
    };
    if let Err(e) = write_policy(&sp).and_then(|_| write_meta(d, &st, &m)) {
        let _ = std::fs::remove_file(&sp);
        return Err(e);
    }
    if let Some(old) = old.filter(|o| *o != sp) {
        remove_policy_if_unused(d, &old);
    }
    Ok(info(&m, std::fs::metadata(&sp).map(|x| x.len()).unwrap_or(0)))
}
/// The saved solves, newest first (files that don't read are left out).
pub fn list() -> Result<Vec<Info>> {
    list_in(&dir())
}
fn list_in(d: &Path) -> Result<Vec<Info>> {
    let mut out = vec![];
    let Ok(rd) = std::fs::read_dir(d) else { return Ok(out) };
    for e in rd.flatten() {
        let p = e.path();
        if p.extension().and_then(|x| x.to_str()) != Some("json") {
            continue;
        }
        let Some(st) = p.file_stem().and_then(|x| x.to_str()) else {
            continue;
        };
        let Ok(m) = std::fs::read(&p)
            .map_err(anyhow::Error::from)
            .and_then(|b| Ok(serde_json::from_slice::<Meta>(&b)?))
        else {
            continue;
        };
        let Ok(sp) = policy_path(d, st, &m) else { continue };
        let Ok(md) = std::fs::metadata(&sp) else { continue };
        out.push(info(&m, md.len()));
    }
    out.sort_by(|a, b| b.saved.cmp(&a.saved).then(a.name.cmp(&b.name)));
    Ok(out)
}
fn read_meta(name: &str) -> Result<Meta> {
    read_meta_in(&dir(), name)
}
fn read_meta_in(d: &Path, name: &str) -> Result<Meta> {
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
    let d = dir();
    let m = read_meta(name)?;
    let sp = policy_path(&d, &stem(name.trim()), &m)?;
    let mut out = m.out;
    out.id = solver::read_kept(&sp)?;
    Ok(Opened {
        name: m.name,
        saved: m.saved,
        out,
        view: m.view,
        check: m.check,
    })
}
/// Renames a saved solve (a new `.json` under the new name's stem pointing at the same policy file, then
/// the old `.json` removed); refused when another solve has the new name.
pub fn rename(from: &str, to: &str) -> Result<Info> {
    rename_in(&dir(), from, to)
}
fn rename_in(d: &Path, from: &str, to: &str) -> Result<Info> {
    let to = to.trim();
    anyhow::ensure!(!to.is_empty(), "Give the solve a name.");
    let mut m = read_meta_in(d, from)?;
    let (a, b) = (stem(from.trim()), stem(to));
    if a != b {
        anyhow::ensure!(
            !d.join(format!("{b}.json")).exists(),
            "A solve named \"{to}\" is already saved."
        );
    }
    // Pin the policy file by name so the new stem finds it (a solve saved before policy names had `<a>.solve`).
    let sp = policy_path(d, &a, &m)?;
    m.policy = sp.file_name().and_then(|f| f.to_str()).map(String::from);
    m.name = to.into();
    write_meta(d, &b, &m)?;
    if a != b {
        std::fs::remove_file(d.join(format!("{a}.json")))?;
    }
    Ok(info(&m, std::fs::metadata(&sp).map(|x| x.len()).unwrap_or(0)))
}
pub fn delete(name: &str) -> Result<()> {
    delete_in(&dir(), name)
}
fn delete_in(d: &Path, name: &str) -> Result<()> {
    let st = stem(name.trim());
    let mp = d.join(format!("{st}.json"));
    let sp = read_meta_in(d, name).ok().and_then(|m| policy_path(d, &st, &m).ok());
    if mp.exists() {
        std::fs::remove_file(&mp)?;
    }
    if let Some(sp) = sp {
        remove_policy_if_unused(d, &sp);
    }
    Ok(())
}
