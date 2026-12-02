//! Characters (Character / Tree / Trade tabs): the user's builds, each a PoB build code (the
//! **base**: gear, skills, jewels, ascendancy, level) with named passive-tree **variants**. A
//! variant is a main-tree node list + attribute choices (`pob::TreeVariant`) applied to the base,
//! so a re-pasted base (new gear) carries every variant along; its code is recomputed then. The
//! built-in variant "current" is the base's own tree.
//!
//! Kept at `<data dir>/characters/<id>.json`, the active one's id in `<data dir>/characters/active`.
//! Only what the user creates is stored, until they delete it; re-pasting replaces the base, no
//! history. The first start with this store imports the legacy single build
//! (`<data dir>/pob/build.txt`, left in place) as "Imported build"; the UI then moves its legacy
//! localStorage tree state into that character's `tree` (`legacy`).
//!
//! **Plans** (kind "plan") are characters that don't exist in game: a copy of a character, or a new
//! build from a gear template (`plans.lua`). Only plans take a level change and items put into
//! slots; a template plan is rebuilt from its template at a new level, keeping the items put into
//! it (`slots`) and its tree. A variant can be for another **level** (a tree the Tree view's Optimise
//! made for a later level, saved there): its code is the build at that level ([`Store::base_at`]: gems
//! re-levelled, a template rebuilt) with the variant's tree. A real character takes such trees above its
//! own level (its level itself comes from the game / PoB); a plan at any level.
//!
//! PoB work (load, extract, apply) goes through the [`Pob`] trait so the store's rules are tested
//! without the sidecar.

use crate::pob::{self, BuildSummary, Built, ItemSource, TreeVariant};
use anyhow::{Context, Result, anyhow, bail};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// The built-in variant: the base's own tree.
pub const CURRENT: &str = "current";

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct Summary {
    pub class: Option<String>,
    pub ascendancy: Option<String>,
    pub level: Option<u32>,
    #[serde(default)]
    pub nodes: u32,
    pub main_skill: Option<String>,
}

impl From<&BuildSummary> for Summary {
    fn from(b: &BuildSummary) -> Self {
        Summary {
            class: b.class.clone(),
            ascendancy: b.ascendancy.clone(),
            level: b.level,
            nodes: b.nodes,
            main_skill: b.main_skill.clone(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Variant {
    pub id: String,
    pub name: String,
    #[serde(flatten)]
    pub tree: TreeVariant,
    /// The base with this tree.
    pub code: String,
    /// Nodes PoB didn't keep on the current base (pathing changed with it).
    #[serde(default)]
    pub dropped: Vec<u32>,
    /// A breakpoint: the character level this tree is for (its code is the plan at that level).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub level: Option<u32>,
}

/// A plan's gear template (`plans.lua` archetypes): rebuilt at each level change.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct TemplateSpec {
    pub archetype: String,
    #[serde(default)]
    pub class: Option<String>,
    #[serde(default)]
    pub ascendancy: Option<String>,
    /// "rare-2" (two tiers below the best for the level, default) | "rare" | "bare".
    #[serde(default)]
    pub mods: Option<String>,
}

impl TemplateSpec {
    fn json(&self) -> Value {
        serde_json::json!({ "archetype": self.archetype, "class": self.class, "ascendancy": self.ascendancy, "mods": self.mods })
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Character {
    pub id: String,
    pub name: String,
    /// "real" (pasted from PoB) | "plan" (copied or from a template; takes levels and items).
    #[serde(default = "real")]
    pub kind: String,
    pub base: String,
    /// A plan built from a gear template.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub template: Option<TemplateSpec>,
    /// Items the user put into a template plan, by slot (`""` = emptied): kept over rebuilds.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub slots: BTreeMap<String, String>,
    /// What the template assumed or couldn't do (mods that can't roll on a base, …).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub notes: Vec<String>,
    #[serde(default)]
    pub summary: Option<Summary>,
    #[serde(default)]
    pub variants: Vec<Variant>,
    /// The variant in use: [`CURRENT`] or a variant id.
    #[serde(default = "current")]
    pub active: String,
    /// The Tree tab's state for this character (marks, settings, DPS skill, last result), owned by
    /// the UI.
    #[serde(default)]
    pub tree: Value,
    /// The skill whose DPS counts for this character (a skill group's label; Character tab "DPS
    /// skill"): the main skill wherever its build is loaded. None = PoB's main skill, or the
    /// strongest when PoB's has no DPS.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dps_skill: Option<String>,
    /// Imported from the old single build: the UI moves its old tree state here once.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub legacy: bool,
    /// Unix seconds of the last change the user made.
    #[serde(default)]
    pub updated: u64,
    /// Unix seconds the base build was last pasted, imported or updated (None: not recorded).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_updated: Option<u64>,
}

fn real() -> String {
    "real".into()
}
fn current() -> String {
    CURRENT.into()
}

impl Character {
    /// The active variant's build code (the base for [`CURRENT`] or a variant gone missing).
    pub fn code(&self) -> &str {
        self.variant(&self.active)
            .map(|v| v.code.as_str())
            .unwrap_or(&self.base)
    }
    pub fn variant(&self, id: &str) -> Option<&Variant> {
        self.variants.iter().find(|v| v.id == id)
    }
    pub fn is_plan(&self) -> bool {
        self.kind == "plan"
    }
    /// The chosen DPS skill; else the Tree tab's legacy "DPS from" pick (kept in `tree`).
    pub fn dps_skill(&self) -> Option<&str> {
        self.dps_skill
            .as_deref()
            .or_else(|| self.tree.get("dpsSkill").and_then(Value::as_str))
            .filter(|s| !s.is_empty())
    }
    pub fn level(&self) -> Option<u32> {
        self.summary.as_ref().and_then(|s| s.level)
    }
}

/// What the UI gets: no codes.
#[derive(Clone, Debug, Serialize)]
pub struct View {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub summary: Option<Summary>,
    pub template: Option<TemplateSpec>,
    /// Slots a template plan has the user's own item in (or emptied).
    pub own_slots: Vec<String>,
    pub notes: Vec<String>,
    pub variants: Vec<VariantView>,
    pub active: String,
    pub tree: Value,
    /// The chosen DPS skill (see `Character::dps_skill`).
    pub dps_skill: Option<String>,
    pub legacy: bool,
    pub updated: u64,
    /// When the base build was last pasted, imported or updated (unix seconds).
    pub base_updated: Option<u64>,
    /// Identifies the active build (character, variant, code) for "this result is from another tree".
    pub key: String,
    /// The game character the base was imported from (PoB's `lastCharacterHash`, sha1 of its name):
    /// identifies it when updating from the game.
    pub game_hash: Option<String>,
}

/// A saved tree on a newer build (`Store::update_check`).
#[derive(Clone, Debug, Serialize)]
pub struct TreeCheck {
    pub id: String,
    pub name: String,
    pub nodes: usize,
    /// Its nodes that wouldn't connect on the new build (left out when re-applied).
    pub dropped: usize,
    /// Saved at another level of a plan: rebuilt there by the update, not checked.
    pub at_level: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct VariantView {
    pub id: String,
    pub name: String,
    pub nodes: usize,
    pub dropped: Vec<u32>,
    pub level: Option<u32>,
}

impl From<&Character> for View {
    fn from(c: &Character) -> Self {
        View {
            id: c.id.clone(),
            name: c.name.clone(),
            kind: c.kind.clone(),
            summary: c.summary.clone(),
            template: c.template.clone(),
            own_slots: c.slots.keys().cloned().collect(),
            notes: c.notes.clone(),
            variants: c
                .variants
                .iter()
                .map(|v| VariantView {
                    id: v.id.clone(),
                    name: v.name.clone(),
                    nodes: v.tree.nodes.len(),
                    dropped: v.dropped.clone(),
                    level: v.level,
                })
                .collect(),
            active: c.active.clone(),
            tree: c.tree.clone(),
            dps_skill: c.dps_skill().map(str::to_string),
            legacy: c.legacy,
            updated: c.updated,
            base_updated: c.base_updated,
            key: key(c),
            game_hash: crate::pob::character_hash(&c.base),
        }
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct List {
    pub active: Option<String>,
    pub characters: Vec<View>,
}

/// Character id, variant id and a hash of the active code.
pub fn key(c: &Character) -> String {
    format!("{}|{}|{:016x}", c.id, c.active, fnv1a(c.code().trim().as_bytes()))
}

/// FNV-1a 64: stable across builds (std's hasher isn't), so stored keys stay comparable.
fn fnv1a(b: &[u8]) -> u64 {
    b.iter().fold(0xcbf2_9ce4_8422_2325u64, |h, &x| {
        (h ^ x as u64).wrapping_mul(0x0000_0100_0000_01b3)
    })
}

/// PoB work the store needs.
pub trait Pob {
    fn load(&self, code: &str) -> Result<BuildSummary>;
    fn variant_of(&self, code: &str) -> Result<TreeVariant>;
    fn apply(&self, base: &str, tree: &TreeVariant) -> Result<(String, Vec<u32>)>;
    fn set_level(&self, code: &str, level: u32) -> Result<Built>;
    /// `item` None empties the slot.
    fn equip(&self, code: &str, slot: &str, item: Option<&ItemSource>) -> Result<Built>;
    fn template(&self, spec: &TemplateSpec, level: u32) -> Result<Built>;
}

/// The real sidecar.
pub struct Sidecar;

impl Pob for Sidecar {
    fn load(&self, code: &str) -> Result<BuildSummary> {
        pob::load_code(code)
    }
    fn variant_of(&self, code: &str) -> Result<TreeVariant> {
        pob::variant_of(code)
    }
    fn apply(&self, base: &str, tree: &TreeVariant) -> Result<(String, Vec<u32>)> {
        pob::apply_tree(base, tree)
    }
    fn set_level(&self, code: &str, level: u32) -> Result<Built> {
        pob::set_level(code, level)
    }
    fn equip(&self, code: &str, slot: &str, item: Option<&ItemSource>) -> Result<Built> {
        pob::equip(code, slot, item)
    }
    fn template(&self, spec: &TemplateSpec, level: u32) -> Result<Built> {
        pob::template(&spec.json(), level)
    }
}

fn now() -> u64 {
    crate::cx::now().max(0) as u64
}

/// A new id: time + a process counter, hex.
fn new_id() -> String {
    use std::sync::atomic::{AtomicU32, Ordering};
    static N: AtomicU32 = AtomicU32::new(0);
    let t = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!(
        "{:x}{:04x}",
        t as u64 & 0xffff_ffff_ffff,
        N.fetch_add(1, Ordering::Relaxed) & 0xffff
    )
}

/// "<Ascendancy or class> <level>".
pub fn default_name(s: &Summary) -> String {
    let who = s
        .ascendancy
        .clone()
        .or_else(|| s.class.clone())
        .unwrap_or_else(|| "Character".into());
    match s.level {
        Some(l) => format!("{who} {l}"),
        None => who,
    }
}

/// A name the app gave a real character: the legacy import's, or class / ascendancy and level (from
/// its old or new build, since the level moves).
fn is_made_up_name(c: &Character, next: &Summary) -> bool {
    c.kind == "real"
        && (c.name == "Imported build"
            || c.summary.as_ref().is_some_and(|s| c.name == default_name(s))
            || c.name == default_name(next))
}

fn clean_name(name: &str) -> Result<String> {
    let n: String = name.trim().chars().filter(|c| !c.is_control()).take(60).collect();
    if n.is_empty() {
        bail!("a name is needed");
    }
    Ok(n)
}

/// Serialises read-modify-write within the process (GUI commands run on several threads).
static LOCK: Mutex<()> = Mutex::new(());

pub struct Store {
    pub dir: PathBuf,
    /// The old single build file (imported once).
    pub legacy_file: PathBuf,
}

impl Store {
    /// `<data dir>/characters`, importing `<data dir>/pob/build.txt` on first use.
    pub fn default_store() -> Store {
        let data = crate::data_dir("");
        Store {
            dir: data.join("characters"),
            legacy_file: pob::dir().join("build.txt"),
        }
    }

    fn file(&self, id: &str) -> Result<PathBuf> {
        if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric()) {
            bail!("bad character id");
        }
        Ok(self.dir.join(format!("{id}.json")))
    }

    fn write_atomic(path: &Path, data: &[u8]) -> Result<()> {
        let tmp = path.with_extension("tmp");
        std::fs::write(&tmp, data).with_context(|| format!("writing {}", tmp.display()))?;
        std::fs::rename(&tmp, path).with_context(|| format!("writing {}", path.display()))
    }

    /// Imports the old single build the first time the store is used (the folder doesn't exist
    /// yet). The old file is left in place: an older build of the app still reads it.
    fn ensure(&self, pob: &dyn Pob) -> Result<()> {
        if self.dir.is_dir() {
            return Ok(());
        }
        std::fs::create_dir_all(&self.dir).with_context(|| format!("creating {}", self.dir.display()))?;
        let code = std::fs::read_to_string(&self.legacy_file)
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        if let Some(code) = code {
            let summary = pob.load(&code).ok().map(|b| Summary::from(&b));
            let c = Character {
                id: new_id(),
                name: "Imported build".into(),
                kind: real(),
                base: code,
                template: None,
                slots: BTreeMap::new(),
                notes: vec![],
                summary,
                variants: vec![],
                active: current(),
                tree: Value::Null,
                dps_skill: None,
                legacy: true,
                updated: now(),
                base_updated: None,
            };
            self.save(&c)?;
            self.set_active_id(Some(&c.id))?;
        }
        Ok(())
    }

    pub fn get(&self, id: &str) -> Result<Character> {
        let p = self.file(id)?;
        let s = std::fs::read_to_string(&p).map_err(|_| anyhow!("no such character"))?;
        serde_json::from_str(&s).with_context(|| format!("reading {}", p.display()))
    }

    fn save(&self, c: &Character) -> Result<()> {
        Self::write_atomic(&self.file(&c.id)?, serde_json::to_string(c)?.as_bytes())
    }

    fn all(&self) -> Vec<Character> {
        let mut v: Vec<Character> = std::fs::read_dir(&self.dir)
            .into_iter()
            .flatten()
            .flatten()
            .filter(|e| e.path().extension().is_some_and(|x| x == "json"))
            .filter_map(|e| std::fs::read_to_string(e.path()).ok())
            .filter_map(|s| serde_json::from_str(&s).ok())
            .collect();
        v.sort_by(|a: &Character, b| b.updated.cmp(&a.updated).then_with(|| a.name.cmp(&b.name)));
        v
    }

    fn active_file(&self) -> PathBuf {
        self.dir.join("active")
    }

    fn set_active_id(&self, id: Option<&str>) -> Result<()> {
        match id {
            Some(id) => Self::write_atomic(&self.active_file(), id.as_bytes()),
            None => match std::fs::remove_file(self.active_file()) {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
                _ => Ok(()),
            },
        }
    }

    /// The active character: the one in `active`, else the most recently changed.
    pub fn active(&self, pob: &dyn Pob) -> Result<Option<Character>> {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        self.ensure(pob)?;
        Ok(self.active_unlocked())
    }

    fn active_unlocked(&self) -> Option<Character> {
        let id = std::fs::read_to_string(self.active_file())
            .ok()
            .map(|s| s.trim().to_string());
        id.and_then(|id| self.get(&id).ok())
            .or_else(|| self.all().into_iter().next())
    }

    pub fn list(&self, pob: &dyn Pob) -> Result<List> {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        self.ensure(pob)?;
        let active = self.active_unlocked().map(|c| c.id);
        Ok(List {
            active,
            characters: self.all().iter().map(View::from).collect(),
        })
    }

    /// A pasted build as a new character (made active).
    pub fn add(&self, pob: &dyn Pob, code: &str, name: Option<&str>) -> Result<View> {
        let code = code.trim();
        let b = pob.load(code)?;
        let summary = Summary::from(&b);
        let name = match name.map(str::trim).filter(|n| !n.is_empty()) {
            Some(n) => clean_name(n)?,
            None => default_name(&summary),
        };
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        self.ensure(pob)?;
        let c = Character {
            id: new_id(),
            name,
            kind: real(),
            base: code.to_string(),
            template: None,
            slots: BTreeMap::new(),
            notes: vec![],
            summary: Some(summary),
            variants: vec![],
            active: current(),
            tree: Value::Null,
            dps_skill: None,
            legacy: false,
            updated: now(),
            base_updated: Some(now()),
        };
        self.save(&c)?;
        self.set_active_id(Some(&c.id))?;
        Ok(View::from(&c))
    }

    /// Replaces a character's base (a newer paste of it) and re-applies every variant to it.
    pub fn update(&self, pob: &dyn Pob, id: &str, code: &str) -> Result<View> {
        self.update_named(pob, id, code, None)
    }

    /// [`Store::update`] with the build fetched from the game: a character still under a name the app
    /// made up ("Imported build", or class / ascendancy and level) takes the character's name in game;
    /// a name the user gave stays.
    pub fn update_from_game(&self, pob: &dyn Pob, id: &str, code: &str, game_name: &str) -> Result<View> {
        self.update_named(pob, id, code, Some(game_name))
    }

    fn update_named(&self, pob: &dyn Pob, id: &str, code: &str, game_name: Option<&str>) -> Result<View> {
        let code = code.trim();
        let b = pob.load(code)?;
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut c = self.get(id)?;
        if c.template.is_some() {
            bail!("a template plan's gear comes from its template: put items into its slots instead");
        }
        let next = Summary::from(&b);
        if let Some(g) = game_name.map(clean_name).transpose()?
            && is_made_up_name(&c, &next)
        {
            c.name = g;
        }
        c.base = code.to_string();
        c.summary = Some(next);
        reapply(pob, &mut c)?;
        c.updated = now();
        c.base_updated = Some(c.updated);
        self.save(&c)?;
        Ok(View::from(&c))
    }

    /// What updating character `id` to `code` would do to its saved trees, before it's done: each
    /// variant applied to the new build and the nodes that wouldn't connect counted (the same as the
    /// update's re-apply). A plan's tree saved at another level is rebuilt at that level by the update
    /// and isn't checked here (`at_level`).
    pub fn update_check(&self, pob: &dyn Pob, id: &str, code: &str) -> Result<Vec<TreeCheck>> {
        let c = self.get(id)?;
        let code = code.trim();
        let mut out = vec![];
        for v in &c.variants {
            if v.level.is_some_and(|l| Some(l) != c.level()) {
                out.push(TreeCheck {
                    id: v.id.clone(),
                    name: v.name.clone(),
                    nodes: v.tree.nodes.len(),
                    dropped: 0,
                    at_level: true,
                });
                continue;
            }
            let (_, dropped) = pob.apply(code, &v.tree)?;
            out.push(TreeCheck {
                id: v.id.clone(),
                name: v.name.clone(),
                nodes: v.tree.nodes.len(),
                dropped: dropped.len(),
                at_level: false,
            });
        }
        Ok(out)
    }

    fn modify(&self, id: &str, f: impl FnOnce(&mut Character) -> Result<()>) -> Result<View> {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut c = self.get(id)?;
        f(&mut c)?;
        self.save(&c)?;
        Ok(View::from(&c))
    }

    pub fn rename(&self, id: &str, name: &str) -> Result<View> {
        let name = clean_name(name)?;
        self.modify(id, |c| {
            c.name = name;
            c.updated = now();
            Ok(())
        })
    }

    /// Deletes a character; another one becomes active if it was.
    pub fn delete(&self, id: &str) -> Result<()> {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let p = self.file(id)?;
        match std::fs::remove_file(&p) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.into()),
            _ => {}
        }
        let active = std::fs::read_to_string(self.active_file())
            .ok()
            .map(|s| s.trim().to_string());
        if active.as_deref() == Some(id) {
            let next = self.all().into_iter().next().map(|c| c.id);
            self.set_active_id(next.as_deref())?;
        }
        Ok(())
    }

    /// Makes a character (and, if given, one of its variants) the active build.
    pub fn activate(&self, id: &str, variant: Option<&str>) -> Result<View> {
        let v = self.modify(id, |c| {
            if let Some(v) = variant {
                if v != CURRENT && c.variant(v).is_none() {
                    bail!("no such variant");
                }
                c.active = v.to_string();
            }
            Ok(())
        })?;
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        self.set_active_id(Some(id))?;
        Ok(v)
    }

    /// Saves the tree of `code` (an optimiser result's build code) as a variant of the character;
    /// `level` (plans) = a breakpoint variant for that level.
    pub fn save_variant(&self, pob: &dyn Pob, id: &str, name: &str, code: &str, level: Option<u32>) -> Result<View> {
        let name = clean_name(name)?;
        let tree = pob.variant_of(code)?;
        let c0 = self.get(id)?;
        let base = c0.base.clone();
        // A plan keeps the level even when it's the plan's own (stored as none, a later level change
        // would move that tree onto the new level's base); the base is the plan's own there.
        let other = level.filter(|l| Some(*l) != c0.level());
        if let Some(l) = other {
            check_level(&c0, l)?;
        }
        // a real character's tree at its own level is a plain variant (its level moves with the game)
        let level = if c0.is_plan() { level } else { other };
        let at = match other {
            Some(l) => Self::base_at(pob, &c0, l)?,
            None => base.clone(),
        };
        let (vcode, dropped) = pob.apply(&at, &tree)?;
        self.modify(id, |c| {
            if c.base != base {
                bail!("the character changed meanwhile: try again");
            }
            c.variants.push(Variant {
                id: new_id(),
                name,
                tree,
                code: vcode,
                dropped,
                level,
            });
            c.updated = now();
            Ok(())
        })
    }

    pub fn rename_variant(&self, id: &str, vid: &str, name: &str) -> Result<View> {
        let name = clean_name(name)?;
        self.modify(id, |c| {
            let v = c
                .variants
                .iter_mut()
                .find(|v| v.id == vid)
                .ok_or_else(|| anyhow!("no such variant"))?;
            v.name = name;
            c.updated = now();
            Ok(())
        })
    }

    pub fn delete_variant(&self, id: &str, vid: &str) -> Result<View> {
        self.modify(id, |c| {
            c.variants.retain(|v| v.id != vid);
            if c.active == vid {
                c.active = current();
            }
            c.updated = now();
            Ok(())
        })
    }

    /// Replaces the base's tree with the tree of `code` (an optimiser result or a variant's code);
    /// gear, skills and the rest of the base stay. Variants are re-applied to the new base.
    pub fn apply_to_base(&self, pob: &dyn Pob, id: &str, code: &str) -> Result<View> {
        let tree = pob.variant_of(code)?;
        let base = self.get(id)?.base;
        let (nb, dropped) = pob.apply(&base, &tree)?;
        if !dropped.is_empty() {
            bail!(
                "{} of the tree's nodes don't connect on this build; nothing changed",
                dropped.len()
            );
        }
        let summary = pob.load(&nb).ok().map(|b| Summary::from(&b));
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut c = self.get(id)?;
        if c.base != base {
            bail!("the character changed meanwhile: try again");
        }
        c.base = nb;
        if summary.is_some() {
            c.summary = summary;
        }
        reapply(pob, &mut c)?;
        c.active = current();
        c.updated = now();
        self.save(&c)?;
        Ok(View::from(&c))
    }

    /// A copy of a character as a plan (same build, trees and Tree tab state; made active).
    pub fn copy_as_plan(&self, pob: &dyn Pob, id: &str, name: Option<&str>) -> Result<View> {
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        self.ensure(pob)?;
        let src = self.get(id)?;
        let name = match name.map(str::trim).filter(|n| !n.is_empty()) {
            Some(n) => clean_name(n)?,
            None => clean_name(&format!("{} (plan)", src.name))?,
        };
        let mut c = src.clone();
        c.id = new_id();
        c.name = name;
        c.kind = "plan".into();
        c.legacy = false;
        c.updated = now();
        self.save(&c)?;
        self.set_active_id(Some(&c.id))?;
        Ok(View::from(&c))
    }

    /// A new plan from a gear template at `level` (made active).
    pub fn new_plan(&self, pob: &dyn Pob, spec: &TemplateSpec, level: u32, name: Option<&str>) -> Result<View> {
        let b = pob.template(spec, level)?;
        let summary = Summary::from(&b.build);
        let name = match name.map(str::trim).filter(|n| !n.is_empty()) {
            Some(n) => clean_name(n)?,
            None => default_name(&summary),
        };
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        self.ensure(pob)?;
        let c = Character {
            id: new_id(),
            name,
            kind: "plan".into(),
            base: b.code,
            template: Some(spec.clone()),
            slots: BTreeMap::new(),
            notes: b.notes,
            summary: Some(summary),
            variants: vec![],
            active: current(),
            tree: Value::Null,
            dps_skill: None,
            legacy: false,
            updated: now(),
            base_updated: Some(now()),
        };
        self.save(&c)?;
        self.set_active_id(Some(&c.id))?;
        Ok(View::from(&c))
    }

    /// The plan's build at `level`, with the base's own tree: a template plan rebuilt from its
    /// template with the user's items put back, any other plan its base at that level (gems
    /// re-levelled, gear as it is).
    pub fn base_at(pob: &dyn Pob, c: &Character, level: u32) -> Result<String> {
        if c.level() == Some(level) {
            return Ok(c.base.clone());
        }
        match &c.template {
            None => Ok(pob.set_level(&c.base, level)?.code),
            Some(spec) => {
                let mut code = Self::template_build(pob, c, spec, level)?.code;
                let tree = pob.variant_of(&c.base)?;
                if !tree.nodes.is_empty() {
                    code = pob.apply(&code, &tree)?.0;
                }
                Ok(code)
            }
        }
    }

    /// The template at `level` with the user's own items in their slots.
    fn template_build(pob: &dyn Pob, c: &Character, spec: &TemplateSpec, level: u32) -> Result<Built> {
        let mut b = pob.template(spec, level)?;
        let notes = std::mem::take(&mut b.notes);
        for (slot, text) in &c.slots {
            let item = (!text.is_empty()).then(|| ItemSource::Text(text.clone()));
            b = pob
                .equip(&b.code, slot, item.as_ref())
                .with_context(|| format!("putting your {slot} back"))?;
        }
        b.notes = notes;
        Ok(b)
    }

    /// A plan at another level: the build at that level (above), every variant re-applied.
    pub fn set_level(&self, pob: &dyn Pob, id: &str, level: u32) -> Result<View> {
        if !(1..=100).contains(&level) {
            bail!("level must be 1–100");
        }
        let c0 = self.get(id)?;
        if !c0.is_plan() {
            bail!("a real character's level comes from PoB: copy it as a plan to change it");
        }
        let (base, notes) = match &c0.template {
            None => (pob.set_level(&c0.base, level)?.code, c0.notes.clone()),
            Some(spec) => {
                let b = Self::template_build(pob, &c0, spec, level)?;
                let tree = pob.variant_of(&c0.base)?;
                let code = if tree.nodes.is_empty() {
                    b.code
                } else {
                    pob.apply(&b.code, &tree)?.0
                };
                (code, b.notes)
            }
        };
        let summary = pob.load(&base)?;
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut c = self.get(id)?;
        if c.base != c0.base {
            bail!("the character changed meanwhile: try again");
        }
        c.base = base;
        c.notes = notes;
        c.summary = Some(Summary::from(&summary));
        reapply(pob, &mut c)?;
        c.updated = now();
        self.save(&c)?;
        Ok(View::from(&c))
    }

    /// An item into a plan's slot (`item` None empties it); kept over template rebuilds. Every
    /// variant is re-applied.
    pub fn equip(&self, pob: &dyn Pob, id: &str, slot: &str, item: Option<&ItemSource>) -> Result<View> {
        let c0 = self.get(id)?;
        if !c0.is_plan() {
            bail!("a real character's gear comes from PoB: copy it as a plan to try items on it");
        }
        let b = pob.equip(&c0.base, slot, item)?;
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut c = self.get(id)?;
        if c.base != c0.base {
            bail!("the character changed meanwhile: try again");
        }
        if c.template.is_some() {
            c.slots.insert(
                slot.to_string(),
                if item.is_some() {
                    b.text.clone().unwrap_or_default()
                } else {
                    String::new()
                },
            );
        }
        c.base = b.code;
        c.summary = Some(Summary::from(&b.build));
        reapply(pob, &mut c)?;
        c.updated = now();
        self.save(&c)?;
        Ok(View::from(&c))
    }

    /// A template plan's slot back to the template's item.
    pub fn reset_slot(&self, pob: &dyn Pob, id: &str, slot: &str) -> Result<View> {
        let c0 = self.get(id)?;
        let (Some(spec), Some(level)) = (c0.template.clone(), c0.level()) else {
            bail!("only template plans have template items")
        };
        if !c0.slots.contains_key(slot) {
            return Ok(View::from(&c0));
        }
        let mut c1 = c0.clone();
        c1.slots.remove(slot);
        let b = Self::template_build(pob, &c1, &spec, level)?;
        let tree = pob.variant_of(&c0.base)?;
        let base = if tree.nodes.is_empty() {
            b.code
        } else {
            pob.apply(&b.code, &tree)?.0
        };
        let summary = pob.load(&base)?;
        let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let mut c = self.get(id)?;
        if c.base != c0.base {
            bail!("the character changed meanwhile: try again");
        }
        c.slots.remove(slot);
        c.base = base;
        c.summary = Some(Summary::from(&summary));
        reapply(pob, &mut c)?;
        c.updated = now();
        self.save(&c)?;
        Ok(View::from(&c))
    }

    /// The build a breakpoint run optimises: the plan at `level`, with the tree of `tree_from`
    /// (the previous level's result) when given.
    pub fn level_build(&self, pob: &dyn Pob, id: &str, level: u32, tree_from: Option<&str>) -> Result<String> {
        let c = self.get(id)?;
        if c.level() != Some(level) {
            check_level(&c, level)?;
        }
        let at = Self::base_at(pob, &c, level)?;
        match tree_from {
            None => Ok(at),
            Some(code) => {
                let tree = pob.variant_of(code)?;
                Ok(pob.apply(&at, &tree)?.0)
            }
        }
    }

    /// The UI's tree state for the character (also ends `legacy`).
    /// Chooses the skill whose DPS counts (None = back to PoB's main skill / the strongest).
    pub fn set_dps_skill(&self, id: &str, skill: Option<String>) -> Result<View> {
        let skill = skill.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        self.modify(id, |c| {
            // "" overrides an old Tree tab pick when the choice is cleared
            c.dps_skill = Some(skill.unwrap_or_default());
            c.updated = now();
            Ok(())
        })
    }

    pub fn set_tree(&self, id: &str, tree: Value) -> Result<View> {
        self.modify(id, |c| {
            c.tree = tree;
            c.legacy = false;
            Ok(())
        })
    }
}

/// Every variant re-applied to the character's base (a breakpoint variant to the plan at its level).
/// A level a saved tree can be for: 1–100, and for a real character above its own level
/// (what it was at lower levels isn't kept: no history).
fn check_level(c: &Character, level: u32) -> Result<()> {
    if !(1..=100).contains(&level) {
        bail!("level must be 1–100");
    }
    if !c.is_plan() {
        if let Some(own) = c.level() {
            if level <= own {
                bail!(
                    "{} is level {own} already: a tree for another level is for a level still to come",
                    c.name
                );
            }
        }
    }
    Ok(())
}

/// One of a character's trees: its own (the base's, [`CURRENT`]) or a saved one.
#[derive(Clone, Debug, Serialize)]
pub struct Stop {
    pub id: String,
    pub level: Option<u32>,
    #[serde(skip)]
    pub code: String,
}

impl Store {
    /// Now and the variants: their levels and codes (for their stats).
    pub fn stops(&self, id: &str) -> Result<Vec<Stop>> {
        let c = self.get(id)?;
        let mut out = vec![Stop {
            id: CURRENT.into(),
            level: c.level(),
            code: c.base.clone(),
        }];
        out.extend(c.variants.iter().map(|v| Stop {
            id: v.id.clone(),
            level: v.level,
            code: v.code.clone(),
        }));
        Ok(out)
    }

    /// What Send to game writes for the character (one file each in the game's BuildPlanner folder): the
    /// tree in use. `refund` = passives of the character's own tree the sent one doesn't have.
    pub fn send(&self, pob: &dyn Pob, id: &str) -> Result<Send> {
        let c = self.get(id)?;
        let active = c.variant(&c.active);
        let now = pob.variant_of(&c.base)?.nodes;
        let kept: std::collections::BTreeSet<u32> = active
            .map(|v| v.tree.nodes.iter().copied().collect())
            .unwrap_or_else(|| now.iter().copied().collect());
        Ok(Send {
            code: c.code().to_string(),
            tree: active.map_or_else(|| "Current".to_string(), |v| v.name.clone()),
            refund: now.into_iter().filter(|n| !kept.contains(n)).collect(),
        })
    }
}

/// [`Store::send`]: the build to write and how it's described.
#[derive(Clone, Debug, Serialize)]
pub struct Send {
    pub code: String,
    /// The tree's name ("Current" or a saved tree's).
    pub tree: String,
    pub refund: Vec<u32>,
}

fn reapply(pob: &dyn Pob, c: &mut Character) -> Result<()> {
    let mut at: BTreeMap<u32, String> = BTreeMap::new();
    for i in 0..c.variants.len() {
        let base = match c.variants[i].level.filter(|l| Some(*l) != c.level()) {
            Some(l) => {
                if let std::collections::btree_map::Entry::Vacant(e) = at.entry(l) {
                    e.insert(Store::base_at(pob, c, l)?);
                }
                at[&l].clone()
            }
            None => c.base.clone(),
        };
        let (code, dropped) = pob.apply(&base, &c.variants[i].tree)?;
        c.variants[i].code = code;
        c.variants[i].dropped = dropped;
    }
    Ok(())
}

/// The active character's build and its chosen DPS skill.
pub fn active_build() -> Option<(String, Option<String>)> {
    Store::default_store()
        .active(&Sidecar)
        .ok()
        .flatten()
        .map(|c| (c.code().to_string(), c.dps_skill().map(str::to_string)))
}

/// Per tree of a character (its own and each saved one): its level and the build's stats as PoB counts
/// them with the character's DPS skill (Tauri `character_stops`).
pub fn stop_stats(s: &Store, id: &str) -> Result<Vec<serde_json::Value>> {
    let skill = s.get(id)?.dps_skill().map(str::to_string);
    s.stops(id)?
        .into_iter()
        .map(|st| {
            let b = pob::load_code_as(&st.code, skill.as_deref())?;
            Ok(serde_json::json!({ "id": st.id, "level": st.level, "nodes": b.nodes, "dps_stat": b.dps_stat, "base": b.base, "main_skill": b.main_skill }))
        })
        .collect()
}

/// The active character's chosen DPS skill.
pub fn active_dps_skill() -> Option<String> {
    Store::default_store()
        .active(&Sidecar)
        .ok()
        .flatten()
        .and_then(|c| c.dps_skill().map(str::to_string))
}
