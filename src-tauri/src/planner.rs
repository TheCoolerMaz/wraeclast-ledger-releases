//! Path of Exile 2's Build Planner files (GGG developer docs, /developer/docs/game, "Build
//! Planner", Build object version 1, marked experimental). The game watches its `BuildPlanner`
//! folder (`Documents/My Games/Path of Exile 2/BuildPlanner`) for `*.build` files, each one JSON
//! Build object, and shows the build's passives on its passive tree.
//!
//! The JSON comes from the PoB sidecar (`tree.lua` "planner"). This module only finds the folder
//! and writes the file: on a click, one file per character (`<character name>.build`, replaced by
//! the next send of that character, never a history; a same-named file we didn't write is never
//! replaced, and one another character sent is left alone: the next free `<name> (2).build` … is used),
//! only into a folder named `BuildPlanner`, nothing else of the game's is read or written. Which
//! character each file belongs to is noted in the app's own data (`planner-owners.json`), not in the file.

use anyhow::{Context, Result, bail};
use serde_json::Value;
use std::path::{Path, PathBuf};

/// The file name the app writes (and replaces): one build in the game's planner.
pub const DEFAULT_NAME: &str = "Wraeclast Ledger";
/// The `author` the sidecar writes (`tree.lua` planner): how a file of ours is told apart.
pub const AUTHOR: &str = "Wraeclast Ledger";

/// Where the game's BuildPlanner folder usually is: Windows' Documents (the known folder, so a
/// OneDrive-moved Documents too; the standalone client and Steam both use it), or on Linux Steam's Proton
/// prefix for Path of Exile 2 (app 2694490), which sits in the Steam library the game is installed in
/// (any library listed in `steamapps/libraryfolders.vdf`, a second drive included). The first one that
/// exists, else None; the UI's folder field covers the rest (Lutris / Bottles / Heroic prefixes).
pub fn default_dir() -> Option<PathBuf> {
    candidates().into_iter().find(|p| p.is_dir())
}

fn candidates() -> Vec<PathBuf> {
    let tail = Path::new("My Games").join("Path of Exile 2").join("BuildPlanner");
    let mut out = Vec::new();
    if let Some(d) = dirs::document_dir() {
        out.push(d.join(&tail));
    }
    if let Some(h) = dirs::home_dir() {
        let mut libraries: Vec<PathBuf> = Vec::new();
        for steam in [
            ".local/share/Steam",
            ".steam/steam",
            ".var/app/com.valvesoftware.Steam/.local/share/Steam",
        ] {
            let root = h.join(steam);
            libraries.push(root.clone());
            if let Ok(vdf) = std::fs::read_to_string(root.join("steamapps").join("libraryfolders.vdf")) {
                libraries.extend(library_paths(&vdf));
            }
        }
        let mut seen = std::collections::HashSet::new();
        for lib in libraries {
            let p = lib
                .join("steamapps/compatdata/2694490/pfx/drive_c/users/steamuser/Documents")
                .join(&tail);
            if seen.insert(p.clone()) {
                out.push(p);
            }
        }
    }
    out
}

/// The library folders in Steam's `libraryfolders.vdf` (each `"path"  "…"` line; backslashes come
/// escaped as `\\`).
fn library_paths(vdf: &str) -> Vec<PathBuf> {
    vdf.lines()
        .filter_map(|l| {
            let l = l.trim();
            let rest = l.strip_prefix("\"path\"")?.trim();
            let v = rest.strip_prefix('"')?.strip_suffix('"')?;
            Some(PathBuf::from(v.replace("\\\\", "\\")))
        })
        .collect()
}

/// A file name from the build's name: letters, digits, spaces, `-`, `_`, `'`; empty → the default.
pub fn file_name(name: &str) -> String {
    let clean: String = name
        .chars()
        .filter(|c| c.is_alphanumeric() || matches!(c, ' ' | '-' | '_' | '\''))
        .collect::<String>()
        .trim()
        .chars()
        .take(80)
        .collect();
    format!("{}.build", if clean.is_empty() { DEFAULT_NAME } else { &clean })
}

/// Writes `build` (a Build object) as `<dir>/<name>.build`, replacing it if present and ours. `dir` must
/// be an existing folder named `BuildPlanner`. `owner` (a character's id) keeps each character's file
/// its own (`write_owned`). Written to a temporary name first and renamed, so the game's file watcher
/// never reads half a file. Returns the path written.
pub fn write(dir: &Path, build: &Value, owner: Option<&str>) -> Result<PathBuf> {
    write_owned(dir, build, owner, &crate::data_dir("planner-owners.json"))
}

/// Whether the file at `path` was written by the app (its `author`).
fn ours(path: &Path) -> bool {
    std::fs::read(path)
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .and_then(|v| v.get("author").and_then(Value::as_str).map(|a| a == AUTHOR))
        .unwrap_or(false)
}

/// `write` with the owners noted in `owners_file` (file path → owner id). With an owner: the file this
/// owner was last sent to, else the first of `<name>.build`, `<name> (2).build` … that is free (absent, or
/// ours with no owner noted). Without one: `<name>.build` when absent or ours.
fn write_owned(dir: &Path, build: &Value, owner: Option<&str>, owners_file: &Path) -> Result<PathBuf> {
    if dir.file_name().and_then(|n| n.to_str()) != Some("BuildPlanner") {
        bail!("{} isn't the game's BuildPlanner folder", dir.display());
    }
    if !dir.is_dir() {
        bail!(
            "{} doesn't exist (start Path of Exile 2 once, or pick the folder)",
            dir.display()
        );
    }
    let name = build.get("name").and_then(Value::as_str).unwrap_or(DEFAULT_NAME);
    if build.get("passives").and_then(Value::as_array).is_none() {
        bail!("not a build: no passives");
    }
    let first = dir.join(file_name(name));
    let mut owners: std::collections::BTreeMap<String, String> = std::fs::read(owners_file)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();
    let key = |p: &Path| p.to_string_lossy().into_owned();
    let path = match owner {
        None => first,
        Some(o) => {
            let stem = first
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or(DEFAULT_NAME)
                .to_string();
            let slots: Vec<PathBuf> = std::iter::once(first.clone())
                .chain((2..=20).map(|i| dir.join(format!("{stem} ({i}).build"))))
                .collect();
            let mine = slots
                .iter()
                .find(|p| owners.get(&key(p)).is_some_and(|x| x == o) && (!p.exists() || ours(p)));
            let free = || {
                slots
                    .iter()
                    .find(|p| !p.exists() || (ours(p) && !owners.contains_key(&key(p))))
            };
            match mine.or_else(free) {
                Some(p) => p.clone(),
                None => bail!(
                    "{} and its numbered copies are all taken: rename the character",
                    first.display()
                ),
            }
        }
    };
    // named after the character, the file could be one the player made: replace only our own
    if path.exists() && !ours(&path) {
        bail!(
            "{} is already there and wasn't written by Wraeclast Ledger: rename or move it first",
            path.display()
        );
    }
    let tmp = dir.join(".wraeclast-ledger.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(build)?).with_context(|| format!("writing {}", tmp.display()))?;
    std::fs::rename(&tmp, &path).with_context(|| format!("writing {}", path.display()))?;
    if let Some(o) = owner {
        // files gone from the folder (deleted in game or by hand) drop out of the notes
        owners.retain(|p, _| Path::new(p).exists());
        owners.insert(key(&path), o.to_string());
        if let Some(d) = owners_file.parent() {
            std::fs::create_dir_all(d)?;
        }
        std::fs::write(owners_file, serde_json::to_vec_pretty(&owners)?)
            .with_context(|| format!("writing {}", owners_file.display()))?;
    }
    Ok(path)
}
