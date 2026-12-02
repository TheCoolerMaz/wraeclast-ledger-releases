//! The crafting solver (the only solver model: the page sends items and reads answers). A solve is
//! kept in memory (`run`
//! returns its id, the last few are kept) and `query` answers about it: an item's state, value and
//! best move, the advice for a pending bone reveal, the route, the moves from an item with their
//! expected cost. The emulator (src/craftSim.ts) stays the independent check of the rules: the page
//! plays the policy on it (src/craftCheck.ts) asking `query` for each item it meets.
//!
//! The item is its mods: a target at a wanted tier (ok), a target's group taken by something else
//! (blocked) or a filler; each with its side, flags fractured / desecrated / crafted and, with
//! Whittling, a level band: how many of the targets' distinct wanted levels (`Model::th`) its level is
//! at or above, fixed when the mod lands (the line = the lowest unfractured wanted mod's level is
//! always one of them, so "below the line" is a band comparison, never re-drawn). Moves are the emulator's
//! rules (`src/craftSim.ts`). Solved by ILAO* with each state's value affine in a fresh base's value
//! (V = A + B·y), unexpanded states at a lower bound. Interchangeable targets (same side, same
//! odds everywhere) are merged: a state is keyed with its targets relabelled in a canonical order.
//! The goal is groups of targets, each needing at least N of its members at a wanted tier ("at
//! least 2 of these 3 resistances"; a target on its own is a group of one): `goal_groups`.
use super::{EssenceMod, Pool, PoolMod};
use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::time::Instant;

/// A fast hasher for the solve's integer keys (FxHash's rotate-xor-multiply; the keys aren't
/// attacker-chosen, so SipHash's protection buys nothing here).
#[derive(Default, Clone, Copy)]
struct Fx(u64);
impl Fx {
    #[inline]
    fn add(&mut self, x: u64) {
        self.0 = (self.0.rotate_left(5) ^ x).wrapping_mul(0x517c_c1b7_2722_0a95);
    }
}
impl std::hash::Hasher for Fx {
    #[inline]
    fn finish(&self) -> u64 {
        self.0
    }
    fn write(&mut self, bytes: &[u8]) {
        for c in bytes.chunks(8) {
            let mut b = [0u8; 8];
            b[..c.len()].copy_from_slice(c);
            self.add(u64::from_le_bytes(b));
        }
    }
    #[inline]
    fn write_u8(&mut self, x: u8) {
        self.add(x as u64)
    }
    #[inline]
    fn write_u32(&mut self, x: u32) {
        self.add(x as u64)
    }
    #[inline]
    fn write_i32(&mut self, x: i32) {
        self.add(x as u32 as u64)
    }
    #[inline]
    fn write_u64(&mut self, x: u64) {
        self.add(x)
    }
    #[inline]
    fn write_usize(&mut self, x: usize) {
        self.add(x as u64)
    }
    #[inline]
    fn write_u128(&mut self, x: u128) {
        self.add(x as u64);
        self.add((x >> 64) as u64)
    }
}
type FxMap<K, V> = HashMap<K, V, std::hash::BuildHasherDefault<Fx>>;

// ------------------------------------------------------------------ request / result

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Target {
    pub text: String,
    pub affix: String,
    #[serde(rename = "maxTier")]
    pub max_tier: u32,
    /// "At least N of these": the index of its group in `Req::groups` (none = a group of its own:
    /// needed).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<u8>,
}
/// A group of targets: at least `need` of its members on the item at a wanted tier.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Group {
    pub need: u8,
}
/// Targets (group members included) a request may have: a mod's `i` takes 16 values, −1 = none.
pub const MAX_TARGETS: usize = 15;
/// The request's goal as groups of target indices with their need, in the order of their first
/// member (a target without a group is a group of one with need 1).
pub fn goal_groups(req: &Req) -> Result<Vec<(Vec<usize>, usize)>> {
    let mut out: Vec<(Vec<usize>, usize)> = vec![];
    let mut at: HashMap<u8, usize> = HashMap::new();
    for (i, t) in req.targets.iter().enumerate() {
        match t.group {
            None => out.push((vec![i], 1)),
            Some(g) => {
                let Some(gr) = req.groups.get(g as usize) else { bail!("\"{}\" names group {}, but the request has {} groups.", t.text, g, req.groups.len()) };
                match at.get(&g) {
                    Some(&j) => out[j].0.push(i),
                    None => {
                        at.insert(g, out.len());
                        out.push((vec![i], gr.need as usize));
                    }
                }
            }
        }
    }
    for (ms, need) in &out {
        if *need < 1 || *need > ms.len() {
            bail!("A group of {} targets needs between 1 and {} of them (it asks for {}).", ms.len(), ms.len(), need);
        }
    }
    Ok(out)
}
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Allow {
    #[serde(default)]
    pub greater: bool,
    #[serde(default)]
    pub perfect: bool,
    #[serde(default)]
    pub omens: bool,
    #[serde(default)]
    pub essences: bool,
    #[serde(default)]
    pub whittling: bool,
    #[serde(default)]
    pub fracture: bool,
    #[serde(default)]
    pub bones: bool,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Req {
    /// The pool: inline (tests) or by id from the crafting data.
    #[serde(default)]
    pub pool: Option<Pool>,
    #[serde(default, rename = "poolId")]
    pub pool_id: Option<String>,
    pub ilvl: u32,
    pub targets: Vec<Target>,
    /// "At least N of these" groups, named by the targets' `group`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub groups: Vec<Group>,
    pub prices: HashMap<String, f64>,
    #[serde(rename = "basePrice")]
    pub base_price: f64,
    pub allow: Allow,
    #[serde(default, rename = "desecratedWeight")]
    pub desecrated_weight: Option<f64>,
    /// Items to solve from as well as a new base (the emulator's item, a pasted starting item).
    #[serde(default)]
    pub start: Vec<PlanItem>,
    /// Start over buys another of the first `start` item at this price, instead of a new base at
    /// `basePrice` (`restart_of`).
    #[serde(default, rename = "restartPrice")]
    pub restart_price: Option<f64>,
    #[serde(default, rename = "timeMs")]
    pub time_ms: Option<u64>,
    #[serde(default, rename = "maxStates")]
    pub max_states: Option<usize>,
    /// Transition entries before giving up (memory), in normal-move entries of 12 bytes; a bone
    /// reveal's entry (20 bytes) counts 20/12 of one. Default 150 M (~1.8 GB of entries).
    #[serde(default, rename = "maxEntries")]
    pub max_entries: Option<usize>,
    /// Merge interchangeable targets (default on; off for the parity test against the TS solve).
    #[serde(default, rename = "noMerge")]
    pub no_merge: bool,
    /// Lazy moves (`lazy_moves`): worked out only where the check at the end shows they pay. The same
    /// answer with ~40% fewer stored transitions, but slower (the checks), so `solve_with` uses it only
    /// to retry a solve that hit the state or entry limit. Also env WL_SOLVE_LAZY=1.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub lazy: bool,
    /// The base type: its "±N Prefix / Suffix Modifier(s) allowed" implicit changes the rare limits.
    #[serde(default)]
    pub base: Option<String>,
    /// Catalyst quality the finished item needs (rings / amulets): e.g. 34% Sibilant turns +3 to Level
    /// of all Spell Skills into +4 (values × (1 + quality %), rounded down).
    #[serde(default)]
    pub quality: Option<QualityGoal>,
    /// The Whittling floor (a measurement, not for play): mods carry no level band and
    /// each Whittling Chaos removes the mod the player picks among those the real rule could ever
    /// take, so the value is a lower bound on the with-Whittling solve's (`whittle_pick`).
    #[serde(default, rename = "whittleFloor")]
    pub whittle_floor: bool,
    /// With Whittling: at most this many of the targets' distinct wanted levels as band edges
    /// (`Model::th`; default `LEVEL_EDGES`). Fewer edges, fewer states: a mod whose band straddles the
    /// line counts as not below it (Whittling then takes the wanted mod: pessimistic, never farmable).
    #[serde(default, rename = "levelEdges", skip_serializing_if = "Option::is_none")]
    pub level_edges: Option<u32>,
    /// Divine per click: the solve minimises expected divine + this × expected clicks (one click per
    /// item a move uses, one per bone reveal pick, one per Abyssal Echoes throw-back,
    /// `restartClicks` per start over). 0 = divine only.
    #[serde(default, rename = "clickPrice", skip_serializing_if = "is_zero")]
    pub click_price: f64,
    /// Clicks a start over takes (buying another base / starting item); default 1, like an item.
    #[serde(default, rename = "restartClicks", skip_serializing_if = "Option::is_none")]
    pub restart_clicks: Option<f64>,
    /// What an item given up on sells for (the player's prices for bricks and items at a stage): starting
    /// over from an item carrying an entry's targets at a wanted tier (those in `fractured` fractured)
    /// credits the dearest such entry, never past the start-over's own price.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub salvage: Vec<Salvage>,
    /// The highest rarity the craft may reach: 1 = it stays magic (Transmutation, Augmentation and
    /// Annulment only; the goal must fit a magic item). None / 2 = any.
    #[serde(default, rename = "maxRarity", skip_serializing_if = "Option::is_none")]
    pub max_rarity: Option<u8>,
}
/// The craft stays magic (`Req::max_rarity` 1 or 0).
pub fn magic_only(req: &Req) -> bool {
    req.max_rarity.is_some_and(|r| r < 2)
}
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Salvage {
    pub targets: Vec<usize>,
    #[serde(default)]
    pub fractured: Vec<usize>,
    pub price: f64,
}
fn is_zero(x: &f64) -> bool {
    *x == 0.0
}
/// Clicks a start over takes (`Req::restart_clicks`).
fn restart_clicks(req: &Req) -> f64 {
    req.restart_clicks.unwrap_or(1.0).max(0.0)
}
fn click_price(req: &Req) -> f64 {
    req.click_price.max(0.0)
}
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct QualityGoal {
    /// The catalyst type ("Sibilant"; its item is "Sibilant Catalyst").
    pub catalyst: String,
    /// At least this quality %.
    pub min: u32,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MoveOut {
    pub label: String,
    /// Divine per use (the items' prices; the solve's cost adds `clicks` × the click price).
    pub cost: f64,
    /// Clicks per use: one per item, + the reveal pick on a bone.
    #[serde(default)]
    pub clicks: f64,
    /// Echoes' throw-back price as the solve weighs it (its price + a click at the click price):
    /// throw back when the best option is worse than this + a fresh three.
    #[serde(default, rename = "echoesQ", skip_serializing_if = "Option::is_none")]
    pub echoes_q: Option<f64>,
    /// The emulator's step (src/craftSim.ts `Step`): what "Use" and the emulator check apply.
    pub step: serde_json::Value,
    pub lord: Option<String>,
    /// Some on a bone carrying Omen of Abyssal Echoes (thrown back once when it pays): divine per
    /// throw-back, 0 (the omen is one of `items`, paid on every use).
    pub echoes: Option<f64>,
    /// A bone with a Fracturing Orb before the reveal (the emulator fractures, then reveals).
    #[serde(default)]
    pub fracture: bool,
    /// The items one use takes (currency, omens incl. Abyssal Echoes, the bone, the Fracturing Orb),
    /// for icons.
    #[serde(default)]
    pub items: Vec<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Out {
    /// The kept solve, for `query`.
    pub id: u64,
    /// Expected divine to finish from a new base, the base not included (None: no route).
    #[serde(rename = "startValue")]
    pub start_value: Option<f64>,
    pub converged: bool,
    pub sweeps: u64,
    /// Policy-only sweeps between the full ones (modified policy iteration).
    #[serde(default)]
    pub evals: u64,
    /// Linear solves of the chosen moves' values (phase 4: BiCGSTAB).
    #[serde(default)]
    pub krylovs: u64,
    pub ms: u64,
    pub expanded: usize,
    pub states: usize,
    pub moves: Vec<MoveOut>,
    pub unpriced: Vec<String>,
    /// Interchangeable targets (indices) merged into one.
    pub merged: Vec<Vec<usize>>,
    /// Set when the exact solve was too big and Whittling's level bands were cut to this many edges
    /// (`FALLBACK_EDGES`): the plan is safe but its cost may be a little high.
    #[serde(default, rename = "levelEdges", skip_serializing_if = "Option::is_none")]
    pub level_edges: Option<u32>,
    /// Solved with lazy moves to fit the state / entry limits (the same answer; `Req::lazy`). Defaulted:
    /// the page sends the summary back on Save, and solves saved before it lack it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub lazy: bool,
}

// ------------------------------------------------------------------ game tables (src/craftSim.ts)

const BONE_TIERS: [&str; 3] = ["Gnawed", "Preserved", "Ancient"];
fn tier_name(kind: Kind, t: usize) -> &'static str {
    match kind {
        Kind::Transmute => ["Orb of Transmutation", "Greater Orb of Transmutation", "Perfect Orb of Transmutation"][t],
        Kind::Augment => ["Orb of Augmentation", "Greater Orb of Augmentation", "Perfect Orb of Augmentation"][t],
        Kind::Regal => ["Regal Orb", "Greater Regal Orb", "Perfect Regal Orb"][t],
        Kind::Exalt => ["Exalted Orb", "Greater Exalted Orb", "Perfect Exalted Orb"][t],
        Kind::Chaos => ["Chaos Orb", "Greater Chaos Orb", "Perfect Chaos Orb"][t],
        _ => "",
    }
}
fn min_level(kind: Kind, t: usize) -> i32 {
    match kind {
        Kind::Transmute | Kind::Augment => [0, 44, 70][t],
        Kind::Regal | Kind::Exalt | Kind::Chaos => [0, 35, 50][t],
        _ => 0,
    }
}
fn omen_name(kind: Kind, o: Omen) -> Option<&'static str> {
    use Omen::{Dex, Greater, Light, Sin, Whittling};
    Some(match (kind, o) {
        (Kind::Regal, Sin) => "Omen of Sinistral Coronation",
        (Kind::Regal, Dex) => "Omen of Dextral Coronation",
        (Kind::Alchemy, Sin) => "Omen of Sinistral Alchemy",
        (Kind::Alchemy, Dex) => "Omen of Dextral Alchemy",
        (Kind::Exalt, Sin) => "Omen of Sinistral Exaltation",
        (Kind::Exalt, Dex) => "Omen of Dextral Exaltation",
        (Kind::Exalt, Greater) => "Omen of Greater Exaltation",
        (Kind::Chaos, Whittling) => "Omen of Whittling",
        (Kind::Chaos, Sin) => "Omen of Sinistral Erasure",
        (Kind::Chaos, Dex) => "Omen of Dextral Erasure",
        (Kind::Annul, Sin) => "Omen of Sinistral Annulment",
        (Kind::Annul, Dex) => "Omen of Dextral Annulment",
        (Kind::Annul, Light) => "Omen of Light",
        (Kind::Essence, Sin) => "Omen of Sinistral Crystallisation",
        (Kind::Essence, Dex) => "Omen of Dextral Crystallisation",
        (Kind::Desecrate, Sin) => "Omen of Sinistral Necromancy",
        (Kind::Desecrate, Dex) => "Omen of Dextral Necromancy",
        _ => return Option::None,
    })
}
fn lord_omen(l: &str) -> &'static str {
    match l {
        "Ulaman" => "Omen of the Sovereign",
        "Amanamu" => "Omen of the Liege",
        _ => "Omen of the Blackblooded",
    }
}
fn bone_kind(item_class: &str) -> Option<&'static str> {
    match item_class {
        "Rings" | "Amulets" | "Belts" => Some("Collarbone"),
        "Body Armours" | "Helmets" | "Gloves" | "Boots" | "Shields" | "Bucklers" | "Foci" | "Quivers" => Some("Rib"),
        "Jewels" => Some("Cranium"),
        "Life Flasks" | "Mana Flasks" | "Charms" | "Waystones" | "Tablet" | "" => None,
        _ => Some("Jawbone"),
    }
}
fn pool_scale(pool: &Pool) -> f64 {
    let mx = pool.mods.iter().map(|m| m.weight).fold(0.0, f64::max);
    let s = (mx / 1000.0).min(1.0);
    if s > 0.0 { s } else { 1.0 }
}

// ------------------------------------------------------------------ moves

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum Kind {
    Transmute,
    Augment,
    Regal,
    Alchemy,
    Exalt,
    Chaos,
    Annul,
    Essence,
    Fracture,
    Desecrate,
    /// Catalysts up to the quality goal (`arg` = the quality before: 0 = none, 1 = 20%).
    Catalyst,
    /// Socket Astrid's Creativity (a rune: one more crafted mod allowed), rares.
    Astrid,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum Omen {
    None,
    Sin,
    Dex,
    Greater,
    Whittling,
    Light,
}
#[derive(Clone, Debug)]
struct Move {
    kind: Kind,
    tier: usize,
    omen: Omen,
    /// Essence index / bone tier.
    arg: usize,
    lord: Option<String>,
    echoes: Option<f64>,
    /// A bone with a Fracturing Orb before the reveal: the unrevealed mod counts toward the four
    /// mods a fracture needs but can't be fractured, so one target among three revealed mods locks
    /// one time in three.
    fracture: bool,
    label: String,
    /// What the solve minimises per use: `price` + the click price × `clicks`.
    cost: f64,
    /// Divine per use.
    price: f64,
    /// Clicks per use: one per item, + the reveal pick on a bone.
    clicks: f64,
    /// Divine per Echoes throw-back: 0 on a bone carrying it (the omen is in `items`, paid on every
    /// use); `echoes` = it + a click at the click price.
    echo_price: Option<f64>,
    /// What one use takes (MoveOut::items).
    items: Vec<String>,
}
fn side_of(o: Omen) -> Option<u8> {
    match o {
        Omen::Sin => Some(0),
        Omen::Dex => Some(1),
        _ => None,
    }
}
fn side_allow(o: Omen) -> [bool; 2] {
    match o {
        Omen::Sin => [true, false],
        Omen::Dex => [false, true],
        _ => [true, true],
    }
}

// ------------------------------------------------------------------ model

const K_OK: u8 = 0;
const K_BLK: u8 = 1;
const K_F: u8 = 2;
const FR: u8 = 1;
const DES: u8 = 2;
const CR: u8 = 4;
const INF: i32 = i32::MAX;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Mod {
    k: u8,
    i: i8,
    side: u8,
    band: u8,
    fl: u8,
}
#[derive(Clone, Debug)]
struct St {
    r: u8,
    mods: Vec<Mod>,
    /// Catalyst quality of the goal's type: 0 none (or another type), 1 = 20%, 2 = the goal reached.
    /// It stays when the max-quality mod goes (catalysts to 40 first, then whittle it off).
    q: u8,
    /// The item has "+#% to Maximum Quality" (Essence of the Breach's crafted mod: the cap is 40%).
    mq: bool,
    /// Astrid's Creativity is socketed: two crafted mods allowed (one otherwise).
    ast: bool,
}
/// A new base.
fn fresh() -> St {
    St { r: 0, mods: vec![], q: 0, mq: false, ast: false }
}
/// What starting over buys and its price: another of the first pasted starting item at `restartPrice`
/// when the request has both (and the item reads as a state), else a new base at `basePrice`.
/// The price is what the solve weighs: divine + the click price × `restartClicks` (`restart_div` =
/// the divine alone).
fn restart_of(md: &Model, req: &Req) -> (St, f64) {
    let (s, p) = restart_item(md, req).unwrap_or((fresh(), req.base_price));
    (s, p + click_price(req) * restart_clicks(req))
}
/// Starting over from `s`: (what the solve weighs, the divine), the item's sale (`Req::salvage`)
/// credited, never below nothing in divine (a brick that sells for more than a new base isn't a
/// profit the plan farms; it gets the base back).
fn restart_cost(md: &Model, req: &Req, s: &St) -> (f64, f64) {
    let (d, ex) = start_over_div(md, req, s);
    (d + click_price(req) * (restart_clicks(req) + if ex { 1.0 } else { 0.0 }), d)
}
/// Clicks starting over from `s` takes: `restartClicks`, + 1 for an Orb of Extraction first.
fn start_over_clicks(md: &Model, req: &Req, s: &St) -> f64 {
    restart_clicks(req) + if start_over_div(md, req, s).1 { 1.0 } else { 0.0 }
}
/// The divine starting over from `s` costs, and whether an Orb of Extraction takes Astrid's
/// Creativity out first (it destroys the item: that or a sale, whichever leaves less to pay). A sale
/// never takes the cost below 0; Astrid's back can (it was paid for, so it isn't farmed: socketing it
/// costs more than the extraction returns).
fn start_over_div(md: &Model, req: &Req, s: &St) -> (f64, bool) {
    let r = restart_div(md, req);
    let sold = (r - salvage_of(md, s)).max(0.0);
    if s.ast && md.extract > 0.0 && r - md.extract + click_price(req) < sold {
        (r - md.extract, true)
    } else {
        (sold, false)
    }
}
/// The dearest `Req::salvage` entry the item satisfies (0 without one).
fn salvage_of(md: &Model, s: &St) -> f64 {
    if md.salv.is_empty() {
        return 0.0;
    }
    let (mut ok, mut fr) = (0u32, 0u32);
    for m in s.mods.iter().filter(|m| m.k == K_OK) {
        ok |= 1 << m.i;
        if m.fl & FR != 0 {
            fr |= 1 << m.i;
        }
    }
    md.salv.iter().filter(|e| e.0 & !ok == 0 && e.1 & !fr == 0).map(|e| e.2).fold(0.0, f64::max)
}
fn restart_div(md: &Model, req: &Req) -> f64 {
    restart_item(md, req).map(|x| x.1).unwrap_or(req.base_price)
}
fn restart_item(md: &Model, req: &Req) -> Option<(St, f64)> {
    let (p, it) = (req.restart_price?, req.start.first()?);
    match classify(md, req, it) {
        Ok((s, None)) => Some((s, p)),
        _ => None,
    }
}
/// The start-over move's label (the TS side matches on "Start over").
fn restart_label(md: &Model, req: &Req) -> &'static str {
    if restart_item(md, req).is_some() { "Start over on another starting item" } else { "Start over on a new base" }
}
struct TInfo {
    side: u8,
    families: HashSet<String>,
    adds: Vec<String>,
}
struct Cand<'a> {
    m: &'a PoolMod,
    side: u8,
    k: u8,
    i: i8,
    fam: String,
    lord: Option<String>,
    des: bool,
}
struct Ess {
    name: String,
    /// Its mod is "+#% to Maximum Quality" (Essence of the Breach).
    mq: bool,
    i: i8,
    side: u8,
    removes: bool,
    level: i32,
    families: Vec<String>,
    /// The essence's mod group among `Model::egroups` (a filler essence; -1 = a target's, or untracked).
    g: i8,
}
struct DrawBase {
    hits: Vec<(u8, i8, u8, u8, f64)>,
    /// Filler weight per side and level band.
    junk: [[f64; NB_MAX]; 2],
    junk_group: [f64; 2],
}
struct Model<'a> {
    ilvl: u32,
    k: usize,
    t: Vec<TInfo>,
    cands: Vec<Cand<'a>>,
    dcands: Vec<Cand<'a>>,
    /// Rare affix limits, [prefix, suffix].
    lim: [usize; 2],
    /// Magic affix limits per side: 1, less the base's "-N … allowed" (an Absent Amulet: 0 + 0, so
    /// Transmutation adds nothing and the Regal gives the first mod). A "+N" isn't
    /// given to magic items (craftSim's `limit`).
    mlim: [usize; 2],
    levels: bool,
    /// The Whittling floor (`Req::whittle_floor`): no level bands, Whittling's removal picked.
    wfloor: bool,
    min_ok: Vec<i32>,
    /// With Whittling: the targets' distinct wanted levels (`min_ok`), ascending. A non-target mod's
    /// band = how many of them its level is at or above (0..=th.len()), set from its real level when
    /// it lands and never changed; the line is always one of them (or infinite).
    th: Vec<i32>,
    /// Bands: th.len() + 1 (1 without Whittling).
    nb: u32,
    /// Key layout (`key_layout`): bits per mod code and where the quality bits start.
    stride: u32,
    qsh: u32,
    essences: Vec<Ess>,
    /// Priced filler essences' mod groups (≤ 15): a fractured filler carries the one it's in as its `i`, and
    /// that essence can't apply again (craftPlanner's `egroups`).
    egroups: Vec<Vec<String>>,
    /// [normal, desecrated][side][group]: the share of filler weight in each group.
    eg_share: [[Vec<f64>; 2]; 2],
    lords: Vec<String>,
    bone: Option<&'static str>,
    dw: f64,
    tops: HashMap<String, u32>,
    /// Groups of interchangeable targets (each sorted); targets in one group may be relabelled.
    sym: Vec<Vec<usize>>,
    cache: FxMap<(u8, i32, u8, u32, u32), DrawBase>,
    /// A lord omen's reveal options by (side, lord, targets present, targets at a wanted tier).
    lcache: FxMap<(u8, u8, u32, u32), Vec<(u8, i8, u8)>>,
    /// The quality goal: catalyst type and minimum %.
    qgoal: Option<(String, u32)>,
    /// The goal's groups (`goal_groups`: members and need) and each target's group.
    gs: Vec<(Vec<usize>, usize)>,
    grp: Vec<usize>,
    /// `Req::salvage` as (targets mask, fractured mask, price).
    salv: Vec<(u32, u32, f64)>,
    /// Divine an Orb of Extraction gets back from an item with Astrid's Creativity socketed before
    /// starting over: Astrid's price less the Orb's, when both are priced and that's above 0 (else 0).
    extract: f64,
    /// Per target: only lower tiers of it can take its slot (labels say "too low"; else "blocked": a mod
    /// that can't sit beside it, a hybrid in its group, can too).
    blk_lower: Vec<bool>,
}
const MAX_QUALITY: &str = "+#% to Maximum Quality";
const ASTRID: &str = "Astrid's Creativity";
pub const EXTRACTION: &str = "Orb of Extraction";

fn build<'a>(pool: &'a Pool, req: &Req) -> Result<Model<'a>> {
    let ilvl = req.ilvl;
    let targets = &req.targets;
    let k = targets.len();
    if !(1..=MAX_TARGETS).contains(&k) {
        bail!("Pick 1 to {MAX_TARGETS} target mods (each group member counts).");
    }
    let gs = goal_groups(req)?;
    let mut grp = vec![0usize; k];
    for (g, (ms, _)) in gs.iter().enumerate() {
        for &i in ms {
            grp[i] = g;
        }
    }
    // Targets roll (normal or desecrated mods) or come only from an essence or an Alloy (crafted).
    let all: Vec<&PoolMod> = pool.mods.iter().chain(pool.desecrated.iter()).chain(pool.essences.iter().filter(|e| e.m.affix == "prefix" || e.m.affix == "suffix").map(|e| &e.m)).collect();
    let mut t = vec![];
    for x in targets {
        let mods: Vec<&&PoolMod> = all.iter().filter(|m| m.text == x.text && m.affix == x.affix).collect();
        if mods.is_empty() {
            bail!("\"{}\" ({}) doesn't roll on {}.", x.text, x.affix, pool.base.name);
        }
        let ok: Vec<&&&PoolMod> = mods.iter().filter(|m| m.tier <= x.max_tier && m.level <= ilvl).collect();
        if ok.is_empty() {
            bail!("\"{}\" T{} or better needs a higher item level.", x.text, x.max_tier);
        }
        t.push(TInfo { side: if x.affix == "prefix" { 0 } else { 1 }, families: mods.iter().flat_map(|m| m.families.iter().cloned()).collect(), adds: ok[0].adds.clone() });
    }
    for a in 0..k {
        for b in a + 1..k {
            if t[a].families.iter().any(|f| t[b].families.contains(f)) {
                bail!("\"{}\" and \"{}\" share a mod group: an item can't have both.", targets[a].text, targets[b].text);
            }
        }
    }
    let half = (pool.base.max_affix / 2).max(1) as i32;
    let bi = match &req.base {
        Some(b) => Some(pool.base.items.iter().find(|i| &i.name == b).ok_or_else(|| anyhow::anyhow!("{} isn't a {} base.", b, pool.base.name))?),
        None => None,
    };
    let delta = bi.map(|b| affix_delta(&b.implicits)).unwrap_or([0, 0]);
    let lim = [(half + delta[0]).max(0) as usize, (half + delta[1]).max(0) as usize];
    let mlim = [(1 + delta[0].min(0)).max(0) as usize, (1 + delta[1].min(0)).max(0) as usize];
    // Staying magic, the item never holds more than a magic one (the goal checks and `dead` read `lim`).
    let magic = magic_only(req);
    let lim = if magic { mlim } else { lim };
    let rname = if magic { "magic" } else { "rare" };
    // The fewest targets the goal needs on each side (a group's members on the other side taken
    // first) and in all; without groups, every target.
    let total_need: usize = gs.iter().map(|g| g.1).sum();
    if total_need > lim[0] + lim[1] {
        bail!("The goal needs {} targets, but a {rname} {} holds {} mods.", total_need, bi.map(|b| b.name.as_str()).unwrap_or(pool.base.name.as_str()), lim[0] + lim[1]);
    }
    for si in 0..2u8 {
        let n: usize = gs.iter().map(|(ms, need)| need.saturating_sub(ms.iter().filter(|&&i| t[i].side != si).count())).sum();
        if n > lim[si as usize] {
            let (one, many) = if si == 0 { ("prefix", "prefixes") } else { ("suffix", "suffixes") };
            bail!("{} {} targets, but a {rname} {} holds {} {}.", n, one, bi.map(|b| b.name.as_str()).unwrap_or(pool.base.name.as_str()), lim[si as usize], many);
        }
    }
    let bone = bone_kind(&pool.base.item_class);
    let des_only: Vec<bool> = targets.iter().map(|x| !pool.mods.iter().any(|m| m.text == x.text && m.affix == x.affix) && pool.desecrated.iter().any(|m| m.text == x.text && m.affix == x.affix)).collect();
    let crafted_only = |x: &Target| !pool.mods.iter().chain(pool.desecrated.iter()).any(|m| m.text == x.text && m.affix == x.affix);
    if let Some(x) = targets.iter().find(|x| crafted_only(x)) {
        if !req.allow.essences {
            bail!("\"{}\" comes only from an essence or an Alloy: tick essences.", x.text);
        }
    }
    if des_only.iter().any(|&d| d) && (!req.allow.bones || bone.is_none()) {
        bail!("A desecrated target needs bones: tick bones.");
    }
    if magic {
        if let Some(x) = targets.iter().find(|x| crafted_only(x)) {
            bail!("\"{}\" comes only from an essence or an Alloy, which makes the item rare: it can't stay magic.", x.text);
        }
        if des_only.iter().any(|&d| d) {
            bail!("A desecrated target needs bones, which only work on rares: the item can't stay magic.");
        }
        if req.start.iter().any(|it| it.rarity > 1) {
            bail!("The starting item is rare: it can't stay magic.");
        }
    }
    let whittle = req.allow.whittling && req.prices.contains_key("Omen of Whittling") && req.prices.contains_key("Chaos Orb");
    let min_ok: Vec<i32> = targets
        .iter()
        .map(|x| all.iter().filter(|m| m.text == x.text && m.affix == x.affix && m.tier <= x.max_tier && m.level <= ilvl).map(|m| m.level as i32).min().unwrap())
        .collect();
    let classify = |m: &'a PoolMod, des: bool| -> Option<Cand<'a>> {
        if m.level > ilvl || (m.affix != "prefix" && m.affix != "suffix") {
            return None;
        }
        if !des && m.weight <= 0.0 {
            return None;
        }
        let ti = targets.iter().position(|x| x.text == m.text && x.affix == m.affix);
        let (kk, ii) = match ti {
            Some(ti) => (if m.tier <= targets[ti].max_tier { K_OK } else { K_BLK }, ti as i8),
            None => match t.iter().position(|x| m.families.iter().any(|f| x.families.contains(f))) {
                Some(bi) => (K_BLK, bi as i8),
                None => (K_F, -1),
            },
        };
        Some(Cand { m, side: if m.affix == "prefix" { 0 } else { 1 }, k: kk, i: ii, fam: m.families.first().cloned().unwrap_or_else(|| m.id.clone()), lord: if des { m.lord.clone() } else { None }, des })
    };
    let cands: Vec<Cand> = pool.mods.iter().filter_map(|m| classify(m, false)).collect();
    let dcands: Vec<Cand> = if req.allow.bones && bone.is_some() { pool.desecrated.iter().filter_map(|m| classify(m, true)).collect() } else { vec![] };
    let mut essences = vec![];
    if req.allow.essences {
        for e in &pool.essences {
            // Alloys (like Perfect essences: remove a random mod, add a crafted one) only for a target.
            if e.m.level > ilvl || (e.alloy && !targets.iter().any(|x| x.text == e.m.text && x.affix == e.m.affix)) {
                continue;
            }
            if pool.essences.iter().filter(|o: &&EssenceMod| o.essence == e.essence).count() != 1 {
                continue;
            }
            if e.m.affix != "prefix" && e.m.affix != "suffix" {
                continue;
            }
            let side = if e.m.affix == "prefix" { 0 } else { 1 };
            let ti = targets.iter().position(|x| x.text == e.m.text && x.affix == e.m.affix);
            if let Some(ti) = ti {
                if e.m.tier <= targets[ti].max_tier {
                    essences.push(Ess { name: e.essence.clone(), mq: false, i: ti as i8, side, removes: e.removes || e.alloy, level: e.m.level as i32, families: e.m.families.clone(), g: -1 });
                }
                continue;
            }
            if t.iter().any(|x| e.m.families.iter().any(|f| x.families.contains(f))) {
                continue;
            }
            essences.push(Ess { name: e.essence.clone(), mq: e.m.text == MAX_QUALITY, i: -1, side, removes: e.removes, level: e.m.level as i32, families: e.m.families.clone(), g: -1 });
        }
    }
    let mut egroups: Vec<Vec<String>> = vec![];
    for e in essences.iter_mut() {
        if e.i >= 0 || !req.prices.contains_key(&e.name) {
            continue; // unpriced: never a move
        }
        let mut g = egroups.iter().position(|fs| fs.iter().any(|f| e.families.contains(f))).map(|g| g as i8).unwrap_or(-1);
        if g < 0 && egroups.len() < 15 {
            egroups.push(e.families.clone());
            g = egroups.len() as i8 - 1;
        }
        e.g = g;
    }
    // A revealed (DES-flagged) filler came from a bone's reveal, which draws normal mods at their
    // weights and desecrated ones at the desecrated weight: its group shares are over both
    // (desecrated fillers alone, at weight 1, would put nearly every revealed filler in no group, and the
    // plan would offer essences the emulator refuses on it).
    let rdw = req.desecrated_weight.unwrap_or(1000.0) * pool_scale(pool);
    let eg_share_of = |list: &[(&Cand, f64)]| -> [Vec<f64>; 2] {
        let one = |si: u8| -> Vec<f64> {
            let fill: Vec<&(&Cand, f64)> = list.iter().filter(|(c, _)| c.side == si && c.k == K_F).collect();
            let tot: f64 = fill.iter().fold(0.0, |a, (_, w)| a + w);
            egroups.iter().map(|fs| if tot > 0.0 { fill.iter().filter(|(c, _)| c.m.families.iter().any(|f| fs.contains(f))).fold(0.0, |a, (_, w)| a + w) / tot } else { 0.0 }).collect()
        };
        [one(0), one(1)]
    };
    let normal: Vec<(&Cand, f64)> = cands.iter().map(|c| (c, c.m.weight)).collect();
    let revealed: Vec<(&Cand, f64)> = normal.iter().copied().chain(dcands.iter().map(|c| (c, rdw))).collect();
    let eg_share = [eg_share_of(&normal), eg_share_of(&revealed)];
    let mut lords: Vec<String> = dcands.iter().filter(|c| c.k == K_OK).filter_map(|c| c.lord.clone()).collect::<HashSet<_>>().into_iter().collect();
    lords.sort();
    let mut tops: HashMap<String, u32> = HashMap::new();
    for m in &pool.mods {
        if m.level > ilvl {
            continue;
        }
        let e = tops.entry(format!("{}|{}", m.affix, m.text)).or_insert(0);
        if m.level > *e {
            *e = m.level;
        }
    }
    let dw = req.desecrated_weight.unwrap_or(1000.0) * pool_scale(pool);
    let wfloor = whittle && req.whittle_floor;
    let levels = whittle && !wfloor;
    let mut th: Vec<i32> = if levels { min_ok.clone() } else { vec![] };
    th.sort_unstable();
    th.dedup();
    // Over the cap: drop the upper of the two closest edges (the lowest edge always stays, so every
    // finite line has an edge at or below it).
    let cap = req.level_edges.unwrap_or(LEVEL_EDGES).max(1) as usize;
    while th.len() > cap {
        let j = (1..th.len()).min_by_key(|&j| (th[j] - th[j - 1], std::cmp::Reverse(j))).unwrap();
        th.remove(j);
    }
    let nb = th.len() as u32 + 1;
    let (stride, qsh) = key_layout(nb);
    let mut salv = vec![];
    for e in &req.salvage {
        if e.targets.iter().chain(&e.fractured).any(|&i| i >= k) || !e.fractured.iter().all(|i| e.targets.contains(i)) || !(e.price >= 0.0) {
            bail!("A sale price names targets the craft doesn't have.");
        }
        salv.push((e.targets.iter().fold(0u32, |a, &i| a | 1 << i), e.fractured.iter().fold(0u32, |a, &i| a | 1 << i), e.price));
    }
    // Orb of Extraction: "Destroys an Equipment item, returning any non Socket-Bound Augments socketed in
    // it" (game data); Astrid's Creativity isn't socket-bound, so it comes back.
    let extract = match (req.prices.get(ASTRID), req.prices.get(EXTRACTION)) {
        (Some(&a), Some(&o)) if a - o > 0.0 => a - o,
        _ => 0.0,
    };
    let blk_lower: Vec<bool> = (0..k).map(|i| cands.iter().chain(dcands.iter()).filter(|c| c.k == K_BLK && c.i as usize == i).all(|c| c.m.text == targets[i].text && c.m.affix == targets[i].affix)).collect();
    let mut md = Model { ilvl, k, t, cands, dcands, lim, mlim, levels, wfloor, min_ok, th, nb, stride, qsh, essences, egroups, eg_share, lords, bone, dw, tops, sym: vec![], cache: FxMap::default(), lcache: FxMap::default(), qgoal: req.quality.as_ref().map(|g| (g.catalyst.clone(), g.min)), gs, grp, salv, extract, blk_lower };
    if !req.no_merge {
        md.sym = symmetry(&md, &req.allow);
    }
    Ok(md)
}

/**
 * Interchangeable targets: same side, same wanted-tier level, the same odds in every draw (the
 * weights of their wanted and lower tiers and of the mods that block them, by level, both pools),
 * the same tags, lords and essences. A state with two of them swapped is the same craft, so states
 * are keyed with such targets relabelled in a canonical order (fewer states, same answer).
 */
fn symmetry(md: &Model, allow: &Allow) -> Vec<Vec<usize>> {
    // A mod's level matters only through the thresholds it's compared with: the offered currency's
    // minimum levels, an Ancient bone's floor, and (with Whittling) the targets' lines. Mods on the
    // same side of each are interchangeable (fire T4 at 48 and cold T4 at 50 differ only where a
    // Perfect orb's 50 is offered).
    let mut th: Vec<i32> = vec![];
    if allow.greater {
        th.extend([35, 44]);
    }
    if allow.perfect {
        th.extend([50, 70]);
    }
    if md.bone.is_some() && !md.dcands.is_empty() {
        th.push(40);
    }
    if md.levels {
        th.extend(md.min_ok.iter().copied());
    }
    let class = |level: u32| th.iter().filter(|&&t| level as i32 >= t).count();
    let sig = |i: usize| -> String {
        let mut parts: Vec<String> = vec![];
        for (pool, cs) in [("n", &md.cands), ("d", &md.dcands)] {
            let mut v: Vec<String> = cs
                .iter()
                .filter(|c| c.k != K_F && c.i as usize == i)
                .map(|c| {
                    let top = md.tops.get(&format!("{}|{}", c.m.affix, c.m.text)).copied() == Some(c.m.level);
                    format!("{}{}{}{}{}:{}:{}:{}", pool, c.k, c.side, class(c.m.level), u8::from(top), c.m.weight, c.lord.as_deref().unwrap_or(""), c.m.blocks.join("/"))
                })
                .collect();
            v.sort();
            parts.extend(v);
        }
        // An essence names its target (another target's essence is another move): never merged.
        let mut es: Vec<String> = md.essences.iter().filter(|e| e.i >= 0 && e.i as usize == i).map(|e| e.name.clone()).collect();
        es.sort();
        parts.extend(es);
        // Only members of one goal group, or targets each needed on its own, are interchangeable
        // (a swap keeps every group's count).
        let g = md.grp[i];
        let gk = if md.gs[g].0.len() == 1 { "own".to_string() } else { format!("g{g}") };
        format!("{}|{}|{}|{}|{}", gk, md.t[i].side, md.min_ok[i], md.t[i].adds.join("/"), parts.join(";"))
    };
    let sigs: Vec<String> = (0..md.k).map(sig).collect();
    // Mods that block two targets would tie them together: only merge targets nothing else links.
    let mut groups: Vec<Vec<usize>> = vec![];
    let mut used = vec![false; md.k];
    for a in 0..md.k {
        if used[a] {
            continue;
        }
        let g: Vec<usize> = (a..md.k).filter(|&b| !used[b] && sigs[b] == sigs[a]).collect();
        for &b in &g {
            used[b] = true;
        }
        // Sale prices (`Req::salvage`) must read the same after swapping any two of them.
        if g.len() > 1 && g.iter().all(|&a| g.iter().all(|&b| salvage_symmetric(&md.salv, a, b))) {
            groups.push(g);
        }
    }
    groups
}
/// The sale price list unchanged (as a multiset) by swapping targets `a` and `b` in every entry.
fn salvage_symmetric(salv: &[(u32, u32, f64)], a: usize, b: usize) -> bool {
    let swap = |m: u32| {
        let (x, y) = (m >> a & 1, m >> b & 1);
        (m & !(1 << a) & !(1 << b)) | (y << a) | (x << b)
    };
    let key = |e: &(u32, u32, f64)| (e.0, e.1, e.2.to_bits());
    let mut orig: Vec<_> = salv.iter().map(key).collect();
    let mut swapped: Vec<_> = salv.iter().map(|e| key(&(swap(e.0), swap(e.1), e.2))).collect();
    orig.sort_unstable();
    swapped.sort_unstable();
    orig == swapped
}

// ------------------------------------------------------------------ states

/// Bits per mod code and the quality bits' shift for `nb` bands: a code is < 768 · nb (k 3 × i 16 ×
/// side 2 × band × flags 8). Codes under 2048 (one or two bands) take 12 bits (quality at bit 100:
/// 8 codes end at bit 99), else as wide as the codes need (16 bands:
/// 14 bits, quality at bits 117–120).
fn key_layout(nb: u32) -> (u32, u32) {
    let max = 768 * nb - 1;
    let bits = (32 - max.leading_zeros()).max(12);
    if max < 2048 { (12, 100) } else { (bits, 5 + 8 * bits) }
}
fn pack(md: &Model, m: &Mod) -> u32 {
    // `i` takes 16 values: a target (0–5) or a fractured filler's essence group (0–14), −1 none.
    ((((m.k as u32) * 16 + (m.i + 1) as u32) * 2 + m.side as u32) * md.nb + m.band as u32) * 8 + m.fl as u32
}
fn unpack(md: &Model, mut c: u32) -> Mod {
    let fl = (c % 8) as u8;
    c /= 8;
    let band = (c % md.nb) as u8;
    c /= md.nb;
    let side = (c % 2) as u8;
    c /= 2;
    let i = (c % 16) as i8 - 1;
    Mod { k: (c / 16) as u8, i, side, band, fl }
}
/// The state with interchangeable targets relabelled canonically, as sorted codes.
fn canon(md: &Model, s: &St) -> (u8, Vec<u32>) {
    let mut mods = s.mods.clone();
    for g in &md.sym {
        // Each target's profile (its mods as codes with the index blanked), sorted; relabel the
        // group's targets in profile order.
        let mut prof: Vec<(Vec<u32>, usize)> = g
            .iter()
            .map(|&i| {
                let mut v: Vec<u32> = mods.iter().filter(|m| m.k != K_F && m.i as usize == i).map(|m| pack(md, &Mod { i: 0, ..*m })).collect();
                v.sort();
                (v, i)
            })
            .collect();
        prof.sort();
        let map: HashMap<usize, usize> = prof.iter().zip(g.iter()).map(|((_, from), &to)| (*from, to)).collect();
        for m in &mut mods {
            if m.k != K_F {
                if let Some(&to) = map.get(&(m.i as usize)) {
                    m.i = to as i8;
                }
            }
        }
    }
    let mut c: Vec<u32> = mods.iter().map(|m| pack(md, m)).collect();
    c.sort();
    (s.r, c)
}
/// Quality, the max-quality mod and Astrid's Creativity in a key (4 bits from `qsh`, above 8 mods' codes).
fn qbits(md: &Model, s: &St) -> u128 {
    ((s.q as u128) << md.qsh) | ((s.mq as u128) << (md.qsh + 2)) | ((s.ast as u128) << (md.qsh + 3))
}
/// One state stands for every finished item and one for every dead item with the same fractured
/// mods: a finished item's value is 0 whatever else it has, a dead one's is starting over, and
/// `dead` reads only fractured mods. The finished one keeps its wanted mods (and rarity), the dead
/// one only its fractured mods on a rare (the same stage: `stage_mask`). Bench crafts: 5–52% fewer
/// states, up to a quarter fewer reveal entries (none of them have moves).
fn terminal(md: &Model, s: &St) -> Option<St> {
    if is_goal(md, s) {
        let mods: Vec<Mod> = s.mods.iter().filter(|m| m.k == K_OK).copied().collect();
        return (mods.len() != s.mods.len() || s.mq || s.ast).then(|| St { r: s.r, mods, q: s.q, mq: false, ast: false });
    }
    if s.mods.iter().any(|m| m.fl & FR != 0) && dead(md, s) {
        // With sale prices a dead item's targets set what it sells for: kept; Astrid's too while an Orb
        // of Extraction gets it back.
        let mods: Vec<Mod> = s.mods.iter().filter(|m| m.fl & FR != 0 || (!md.salv.is_empty() && m.k == K_OK)).copied().collect();
        let ast = s.ast && md.extract > 0.0;
        return (mods.len() != s.mods.len() || s.r != 2 || s.q != 0 || s.mq || s.ast != ast).then(|| St { r: 2, mods, q: 0, mq: false, ast });
    }
    None
}
fn key_num(md: &Model, s: &St) -> u128 {
    match terminal(md, s) {
        Some(t) => key_raw(md, &t),
        None => key_raw(md, s),
    }
}
fn key_raw(md: &Model, s: &St) -> u128 {
    if md.sym.is_empty() && s.mods.len() <= 8 {
        // No relabelling: pack and sort in place (the hot path).
        let mut c = [0u32; 8];
        let n = s.mods.len();
        for (j, m) in s.mods.iter().enumerate() {
            c[j] = pack(md, m);
        }
        c[..n].sort_unstable();
        let mut k: u128 = s.r as u128 | ((n as u128) << 2) | qbits(md, s);
        for (j, x) in c[..n].iter().enumerate() {
            k |= (*x as u128) << (5 + md.stride as usize * j);
        }
        return k;
    }
    let (r, c) = canon(md, s);
    let mut k: u128 = r as u128 | ((c.len() as u128) << 2) | qbits(md, s);
    for (j, x) in c.iter().enumerate() {
        k |= (*x as u128) << (5 + md.stride as usize * j);
    }
    k
}
fn limit_of(md: &Model, r: u8, side: u8) -> usize {
    match r {
        1 => md.mlim[side as usize],
        2 => md.lim[side as usize],
        _ => 0,
    }
}
/// A base type's affix-limit implicits as the change to the rare limits, [prefix, suffix]
/// ("+2 Prefix Modifiers allowed, -2 Suffix Modifiers allowed"; craftSim's `affixDelta`).
pub fn affix_delta(implicits: &[String]) -> [i32; 2] {
    let mut d = [0, 0];
    for t in implicits {
        for part in t.split(", ") {
            let mut w = part.split_whitespace();
            let (Some(n), Some(side), Some(m), Some(a)) = (w.next(), w.next(), w.next(), w.next()) else { continue };
            if !(m == "Modifier" || m == "Modifiers") || a != "allowed" || !(n.starts_with('+') || n.starts_with('-')) {
                continue;
            }
            let Ok(n) = n.parse::<i32>() else { continue };
            match side {
                "Prefix" => d[0] += n,
                "Suffix" => d[1] += n,
                _ => {}
            }
        }
    }
    d
}
fn count(s: &St, side: u8) -> usize {
    s.mods.iter().filter(|m| m.side == side).count()
}
fn room(md: &Model, s: &St, side: u8) -> bool {
    count(s, side) < limit_of(md, s.r, side)
}
fn has_ok(s: &St, i: usize) -> bool {
    s.mods.iter().any(|m| m.k == K_OK && m.i as usize == i)
}
fn present(s: &St, i: usize) -> bool {
    s.mods.iter().any(|m| m.k != K_F && m.i as usize == i)
}
/// Every group has at least its need of members at a wanted tier (and the quality goal).
fn is_goal(md: &Model, s: &St) -> bool {
    md.gs.iter().all(|(ms, need)| ms.iter().filter(|&&i| has_ok(s, i)).count() >= *need) && (md.qgoal.is_none() || s.q == 2)
}
/// No goal can be reached: fractured mods never leave, so a group with fewer members left (not in a
/// slot fractured by something else) than it still needs, or fractured mods leaving too little room
/// for what the groups still need, is dead. Exact as a flow: each group sends its unmet need to the
/// sides its other members are on, each side holds its rare limit less its fractured mods (the
/// four cut conditions below). Groups of one: a fractured blocker, or fractured fillers + targets
/// held + targets missing over a side's limit (the check before groups).
fn dead(md: &Model, s: &St) -> bool {
    let mut fixed = [0usize; 2];
    for m in s.mods.iter().filter(|m| m.fl & FR != 0) {
        fixed[m.side as usize] += 1;
    }
    let cap = [md.lim[0].saturating_sub(fixed[0]), md.lim[1].saturating_sub(fixed[1])];
    let (mut on0, mut on1, mut total) = (0usize, 0usize, 0usize);
    for (ms, need) in &md.gs {
        let (mut f, mut a) = (0usize, [0usize; 2]);
        for &i in ms {
            match s.mods.iter().find(|m| m.k != K_F && m.i as usize == i) {
                Some(m) if m.fl & FR != 0 && m.k == K_OK => f += 1,
                Some(m) if m.fl & FR != 0 => {} // its slot fractured by something else
                _ => a[md.t[i].side as usize] += 1,
            }
        }
        let u = need.saturating_sub(f);
        if u > a[0] + a[1] {
            return true;
        }
        on0 += u.saturating_sub(a[1]);
        on1 += u.saturating_sub(a[0]);
        total += u;
    }
    on0 > cap[0] || on1 > cap[1] || total > cap[0] + cap[1]
}
fn with_mod(s: &St, m: Mod, r: u8) -> St {
    let mut mods = s.mods.clone();
    mods.push(m);
    St { r, mods, q: s.q, mq: s.mq, ast: s.ast }
}
fn without(s: &St, idx: usize) -> St {
    // The crafted mod gone: if it was the max-quality one, the cap is back to 20 (the quality stays).
    // Breach's mod is a crafted filler: a crafted target (an Alloy's) going leaves it; of
    // two crafted fillers the state can't tell which went, so either clears it (pessimistic).
    let m = s.mods[idx];
    St { r: s.r, mods: s.mods.iter().enumerate().filter(|(j, _)| *j != idx).map(|(_, m)| *m).collect(), q: s.q, mq: s.mq && !(m.fl & CR != 0 && m.k == K_F), ast: s.ast }
}
fn thr(md: &Model, s: &St) -> i32 {
    if !md.levels {
        return INF;
    }
    s.mods.iter().filter(|m| m.k == K_OK && m.fl & FR == 0).map(|m| md.min_ok[m.i as usize]).min().unwrap_or(INF)
}
/// A non-target mod's level band (`Model::th`): how many of the targets' wanted levels it's at or above.
fn band_of(md: &Model, level: i32) -> u8 {
    if !md.levels {
        return 0;
    }
    md.th.iter().filter(|&&t| t <= level).count() as u8
}
/// The line's place among `Model::th`: the last edge at or below it (th.len() when no unfractured
/// wanted mod: an infinite line). An unwanted unfractured mod is below the line iff its band ≤ this:
/// its level is under an edge at or below the line. With every wanted level an edge that's exact;
/// with edges dropped (`Req::level_edges`), a band straddling the line counts as not below.
fn line_idx(md: &Model, s: &St) -> u8 {
    let line = thr(md, s);
    if line == INF {
        return md.th.len() as u8;
    }
    (md.th.iter().filter(|&&t| t <= line).count() as u8).saturating_sub(1)
}
/// Unwanted (a filler or a blocker), not fractured, and below the line at `li` (with Whittling).
fn is_below(md: &Model, m: &Mod, li: u8) -> bool {
    md.levels && m.k != K_OK && m.fl & FR == 0 && m.band <= li
}
type Outs = Vec<(St, f64)>;
/// Bands at most (15 targets: 15 distinct levels + 1).
const NB_MAX: usize = MAX_TARGETS + 1;
/// Band edges by default (`Req::level_edges`).
const LEVEL_EDGES: u32 = MAX_TARGETS as u32;
fn masks(s: &St) -> (u32, u32) {
    let (mut p, mut o) = (0u32, 0u32);
    for m in &s.mods {
        if m.k != K_F {
            p |= 1 << m.i;
        }
        if m.k == K_OK {
            o |= 1 << m.i;
        }
    }
    (p, o)
}
fn meets_min(md: &Model, m: &PoolMod, floor: i32) -> bool {
    m.level as i32 >= floor || (floor > 0 && md.tops.get(&format!("{}|{}", m.affix, m.text)).copied() == Some(m.level))
}
fn base<'b>(md: &'b mut Model, s: &St, reveal: bool, allow: [bool; 2], floor: i32) -> &'b DrawBase {
    let (pm, om) = masks(s);
    let key = (u8::from(reveal), floor, u8::from(allow[0]) | (u8::from(allow[1]) << 1), pm, om);
    if !md.cache.contains_key(&key) {
        let mut fams: HashSet<&str> = HashSet::new();
        let mut adds: HashSet<&str> = HashSet::new();
        for i in 0..md.k {
            if pm & (1 << i) != 0 {
                fams.extend(md.t[i].families.iter().map(|x| x.as_str()));
            }
            if om & (1 << i) != 0 {
                adds.extend(md.t[i].adds.iter().map(|x| x.as_str()));
            }
        }
        let mut hits: Vec<(u8, i8, u8, u8, f64)> = vec![];
        let mut junk = [[0.0; NB_MAX]; 2];
        let mut fam_w: [HashMap<&str, f64>; 2] = [HashMap::new(), HashMap::new()];
        let iter: Box<dyn Iterator<Item = &Cand>> = if reveal { Box::new(md.cands.iter().chain(md.dcands.iter())) } else { Box::new(md.cands.iter()) };
        for c in iter {
            if !allow[c.side as usize] {
                continue;
            }
            if !c.des && !meets_min(md, c.m, floor) {
                continue;
            }
            if c.m.families.iter().any(|f| fams.contains(f.as_str())) {
                continue;
            }
            if c.m.blocks.iter().any(|b| adds.contains(b.as_str())) {
                continue;
            }
            if c.k != K_F && pm & (1 << c.i) != 0 {
                continue;
            }
            let w = if c.des { md.dw } else { c.m.weight };
            let band = if c.k == K_OK { 0 } else { band_of(md, c.m.level as i32) };
            if c.k == K_F {
                junk[c.side as usize][band as usize] += w;
                *fam_w[c.side as usize].entry(c.fam.as_str()).or_default() += w;
            } else if let Some(h) = hits.iter_mut().find(|h| h.0 == c.k && h.1 == c.i && h.2 == c.side && h.3 == band) {
                h.4 += w;
            } else {
                hits.push((c.k, c.i, c.side, band, w));
            }
        }
        let jg = [0usize, 1].map(|si| {
            let (mut s1, mut s2) = (0.0, 0.0);
            for &w in fam_w[si].values() {
                s1 += w;
                s2 += w * w;
            }
            if s1 > 0.0 { s2 / s1 } else { 0.0 }
        });
        md.cache.insert(key, DrawBase { hits, junk, junk_group: jg });
    }
    &md.cache[&key]
}
fn junk_after(b: &DrawBase, s: &St, si: u8) -> [f64; NB_MAX] {
    let j = s.mods.iter().filter(|m| m.k == K_F && m.side == si).count() as f64;
    let row = b.junk[si as usize];
    let tot: f64 = row.iter().sum();
    if tot <= 0.0 {
        return row;
    }
    let f = (tot - j * b.junk_group[si as usize]).max(0.0) / tot;
    row.map(|w| w * f)
}
fn draw(md: &mut Model, s: &St, allow_sides: [bool; 2], floor: i32, fl: u8) -> Option<Outs> {
    let allow = [allow_sides[0] && room(md, s, 0), allow_sides[1] && room(md, s, 1)];
    if !allow[0] && !allow[1] {
        return None;
    }
    let nb = md.nb;
    let b = base(md, s, false, allow, floor);
    let mut out: Outs = vec![];
    let mut total = 0.0;
    for &(k, i, side, band, w) in &b.hits {
        out.push((with_mod(s, Mod { k, i, side, band, fl }, s.r), w));
        total += w;
    }
    for si in 0..2u8 {
        if !allow[si as usize] {
            continue;
        }
        let ja = junk_after(b, s, si);
        for band in 0..nb as usize {
            let w = ja[band];
            if w > 0.0 {
                out.push((with_mod(s, Mod { k: K_F, i: -1, side: si, band: band as u8, fl }, s.r), w));
                total += w;
            }
        }
    }
    if total <= 0.0 {
        return None;
    }
    Some(out.into_iter().map(|(x, w)| (x, w / total)).collect())
}
struct Reveal {
    out: Outs,
    lord: Option<Outs>,
}
fn reveal_dist(md: &mut Model, s: &St, side: u8, floor: i32, lord: Option<&str>) -> Option<Reveal> {
    let allow = [side == 0, side == 1];
    let nb = md.nb;
    let b = base(md, s, true, allow, floor);
    let mut out: Outs = vec![];
    let mut total = 0.0;
    for &(k, i, sd, band, w) in &b.hits {
        out.push((with_mod(s, Mod { k, i, side: sd, band, fl: DES }, s.r), w));
        total += w;
    }
    let ja = junk_after(b, s, side);
    for band in 0..nb as usize {
        let w = ja[band];
        if w > 0.0 {
            out.push((with_mod(s, Mod { k: K_F, i: -1, side, band: band as u8, fl: DES }, s.r), w));
            total += w;
        }
    }
    if total <= 0.0 {
        return None;
    }
    let mut lord_out = None;
    if let Some(l) = lord {
        // The lord's mods that can land here (what the item's targets block), as (k, i, band); cached
        // by side, lord and the targets present / at a wanted tier (all it depends on).
        let (pm, om) = masks(s);
        let li = md.lords.iter().position(|x| x == l).unwrap_or(usize::MAX) as u8;
        let key = (side, li, pm, om);
        if !md.lcache.contains_key(&key) {
            let mut fams: HashSet<&str> = HashSet::new();
            let mut adds: HashSet<&str> = HashSet::new();
            for i in 0..md.k {
                if pm & (1 << i) != 0 {
                    fams.extend(md.t[i].families.iter().map(|x| x.as_str()));
                }
                if om & (1 << i) != 0 {
                    adds.extend(md.t[i].adds.iter().map(|x| x.as_str()));
                }
            }
            let ls: Vec<(u8, i8, u8)> = md
                .dcands
                .iter()
                .filter(|c| c.side == side && c.lord.as_deref() == Some(l) && !c.m.families.iter().any(|f| fams.contains(f.as_str())) && !c.m.blocks.iter().any(|x| adds.contains(x.as_str())) && !(c.k != K_F && pm & (1 << c.i) != 0))
                .map(|c| (c.k, c.i, if c.k == K_OK { 0 } else { band_of(md, c.m.level as i32) }))
                .collect();
            md.lcache.insert(key, ls);
        }
        let ls = &md.lcache[&key];
        if !ls.is_empty() {
            let n = ls.len() as f64;
            lord_out = Some(ls.iter().map(|&(k, i, band)| (with_mod(s, Mod { k, i, side, band, fl: DES }, s.r), 1.0 / n)).collect());
        }
    }
    Some(Reveal { out: out.into_iter().map(|(x, w)| (x, w / total)).collect(), lord: lord_out })
}
fn remove(md: &Model, s: &St, filter: &dyn Fn(&Mod) -> bool, lowest: bool) -> Option<Vec<(St, f64, u8)>> {
    let mut idx: Vec<usize> = (0..s.mods.len()).filter(|&j| s.mods[j].fl & FR == 0 && filter(&s.mods[j])).collect();
    if lowest && !idx.is_empty() {
        // Whittling: the lowest band among the mods below the line (each lower than every wanted mod;
        // ties within a band at random), else the wanted mods at the line.
        let li = line_idx(md, s);
        let sinks: Vec<usize> = idx.iter().copied().filter(|&j| is_below(md, &s.mods[j], li)).collect();
        if let Some(lo) = sinks.iter().map(|&j| s.mods[j].band).min() {
            idx = sinks.into_iter().filter(|&j| s.mods[j].band == lo).collect();
        } else {
            let line = thr(md, s);
            let low: Vec<usize> = idx.iter().copied().filter(|&j| s.mods[j].k == K_OK && md.min_ok[s.mods[j].i as usize] == line).collect();
            if !low.is_empty() {
                idx = low;
            }
        }
    }
    if idx.is_empty() {
        return None;
    }
    let n = idx.len() as f64;
    Some(idx.iter().map(|&j| (without(s, j), 1.0 / n, s.mods[j].side)).collect())
}
/// The Whittling floor's removal: candidate `c` (0-based) among the distinct mods (by code) the real
/// rule could take in some configuration of the level bands: every unfractured non-target-tier mod (a
/// filler or a blocker may sit below the line), and the unfractured wanted mods at the line (taken
/// when nothing is below it; with none, every non-wanted mod is below the infinite line).
fn whittle_pick(md: &Model, s: &St, c: usize) -> Option<Vec<(St, f64, u8)>> {
    let line = s.mods.iter().filter(|m| m.k == K_OK && m.fl & FR == 0).map(|m| md.min_ok[m.i as usize]).min().unwrap_or(INF);
    let mut cand: Vec<(u32, usize)> = (0..s.mods.len())
        .filter(|&j| {
            let m = &s.mods[j];
            m.fl & FR == 0 && (m.k != K_OK || md.min_ok[m.i as usize] == line)
        })
        .map(|j| (pack(md, &s.mods[j]), j))
        .collect();
    cand.sort_unstable();
    cand.dedup_by_key(|x| x.0);
    let &(_, j) = cand.get(c)?;
    Some(vec![(without(s, j), 1.0, s.mods[j].side)])
}
fn merge(md: &Model, list: Outs) -> Outs {
    let mut order: Vec<u128> = vec![];
    let mut m: FxMap<u128, (St, f64)> = FxMap::default();
    for (x, p) in list {
        let k = key_num(md, &x);
        match m.get_mut(&k) {
            Some(e) => e.1 += p,
            None => {
                order.push(k);
                m.insert(k, (x, p));
            }
        }
    }
    order.into_iter().map(|k| m.remove(&k).unwrap()).collect()
}
fn after(md: &mut Model, rm: Option<Vec<(St, f64, u8)>>, then: &mut dyn FnMut(&mut Model, &St, u8) -> Option<Outs>) -> Option<Outs> {
    let rm = rm?;
    let mut out: Outs = vec![];
    let mut ok = 0.0;
    for (x, p, sd) in rm {
        let Some(a) = then(md, &x, sd) else { continue };
        ok += p;
        for (y, q) in a {
            out.push((y, p * q));
        }
    }
    if ok <= 0.0 {
        return None;
    }
    let o: Outs = out.into_iter().map(|(y, q)| (y, q / ok)).collect();
    Some(merge(md, o))
}
fn outcomes(md: &mut Model, s: &St, mv: &Move) -> Option<Outs> {
    let l = min_level(mv.kind, mv.tier);
    let sd = side_of(mv.omen);
    let side_filter = move |m: &Mod| sd.is_none_or(|x| m.side == x);
    match mv.kind {
        Kind::Transmute => {
            if s.r != 0 {
                return None;
            }
            let magic = St { r: 1, mods: s.mods.clone(), q: s.q, mq: s.mq, ast: s.ast };
            // A base that leaves a magic item no room (Absent Amulet): magic, nothing added.
            if !room(md, &magic, 0) && !room(md, &magic, 1) {
                return Some(vec![(magic, 1.0)]);
            }
            draw(md, &magic, [true, true], l, 0)
        }
        // Without room it adds nothing (the emulator uses it up on such a base): never offered.
        Kind::Augment => (s.r == 1 && s.mods.len() < 2).then(|| draw(md, s, [true, true], l, 0)).flatten(),
        Kind::Regal => (s.r == 1).then(|| draw(md, &St { r: 2, mods: s.mods.clone(), q: s.q, mq: s.mq, ast: s.ast }, side_allow(mv.omen), l, 0)).flatten(),
        Kind::Alchemy => {
            if s.r != 0 {
                return None;
            }
            let mut cur: Outs = vec![(St { r: 2, mods: s.mods.clone(), q: s.q, mq: s.mq, ast: s.ast }, 1.0)];
            for _ in 0..4 {
                let mut nx: Outs = vec![];
                for (x, p) in cur {
                    let al = match sd {
                        Some(side) => {
                            if room(md, &x, side) { side_allow(mv.omen) } else { [side != 0, side != 1] }
                        }
                        None => [true, true],
                    };
                    match draw(md, &x, al, 0, 0) {
                        None => nx.push((x, p)),
                        Some(o) => nx.extend(o.into_iter().map(|(y, q)| (y, p * q))),
                    }
                }
                cur = merge(md, nx);
            }
            Some(cur)
        }
        Kind::Exalt => {
            if s.r != 2 {
                return None;
            }
            if mv.omen == Omen::Greater {
                let first = draw(md, s, [true, true], l, 0)?;
                let mut out: Outs = vec![];
                for (x, p) in first {
                    match draw(md, &x, [true, true], l, 0) {
                        Some(sec) => out.extend(sec.into_iter().map(|(y, q)| (y, p * q))),
                        None => out.push((x, p)),
                    }
                }
                return Some(merge(md, out));
            }
            draw(md, s, side_allow(mv.omen), l, 0)
        }
        Kind::Chaos => {
            if s.r != 2 {
                return None;
            }
            let rm = if mv.omen == Omen::Whittling && mv.arg > 0 { whittle_pick(md, s, mv.arg - 1) } else { remove(md, s, &side_filter, mv.omen == Omen::Whittling) };
            after(md, rm, &mut |md, x, _| draw(md, x, [true, true], l, 0))
        }
        Kind::Annul => {
            if s.r == 0 {
                return None;
            }
            let rm = if mv.omen == Omen::Light { remove(md, s, &|m: &Mod| m.fl & DES != 0, false) } else { remove(md, s, &side_filter, false) };
            rm.map(|v| merge(md, v.into_iter().map(|(x, p, _)| (x, p)).collect()))
        }
        Kind::Fracture => fracture_outs(md, s, 0),
        Kind::Essence => {
            let e = &md.essences[mv.arg];
            let (ei, eside, eremoves, elevel, eg, emq) = (e.i, e.side, e.removes, e.level, e.g, e.mq);
            // One crafted mod (two with Astrid's Creativity), counted before the essence's own removal.
            if s.mods.iter().filter(|m| m.fl & CR != 0).count() >= 1 + s.ast as usize || (ei >= 0 && present(s, ei as usize)) {
                return None;
            }
            if eg >= 0 && s.mods.iter().any(|m| m.k == K_F && m.fl & FR != 0 && m.i == eg) {
                return None;
            }
            let put = |md: &mut Model, x: &St| -> Option<Outs> {
                if !room(md, x, eside) {
                    return None;
                }
                let m = if ei >= 0 { Mod { k: K_OK, i: ei, side: eside, band: 0, fl: CR } } else { Mod { k: K_F, i: -1, side: eside, band: band_of(md, elevel), fl: CR } };
                let mut y = with_mod(x, m, x.r);
                // Another essence (with Astrid's) leaves Breach's mod and its 40% cap in place.
                y.mq = x.mq || emq;
                Some(vec![(y, 1.0)])
            };
            if !eremoves {
                if s.r != 1 {
                    return None;
                }
                return put(md, &St { r: 2, mods: s.mods.clone(), q: s.q, mq: s.mq, ast: s.ast });
            }
            if s.r != 2 {
                return None;
            }
            let rm = remove(md, s, &side_filter, false);
            after(md, rm, &mut |md, x, _| put(md, x))
        }
        Kind::Desecrate => None,
        Kind::Astrid => (s.r == 2 && !s.ast).then(|| vec![(St { ast: true, ..s.clone() }, 1.0)]),
        Kind::Catalyst => {
            // Up to the goal from the quality the item has; the cap is 20%, 40% with the max-quality mod.
            let (_, min) = md.qgoal.as_ref()?;
            if s.q != mv.arg as u8 || 20 + if s.mq { 20 } else { 0 } < *min {
                return None;
            }
            Some(vec![(St { q: 2, ..s.clone() }, 1.0)])
        }
    }
}
/// A Fracturing Orb's outcomes: one of the (revealed) mods fractured, uniformly. `unrevealed` = mods
/// waiting to be revealed, which count toward the four mods it needs but are never fractured.
fn fracture_outs(md: &mut Model, s: &St, unrevealed: usize) -> Option<Outs> {
    if s.r != 2 || s.mods.len() + unrevealed < 4 || s.mods.iter().any(|m| m.fl & FR != 0) || !s.mods.iter().any(|m| m.k == K_OK) {
        return None;
    }
    // A filler fractured: which filler essence's group it's in, by the fillers' weights.
    let p = 1.0 / s.mods.len() as f64;
    let mut list: Outs = vec![];
    for (j, x) in s.mods.iter().enumerate() {
        let fr = |i: i8| St { r: s.r, mods: s.mods.iter().enumerate().map(|(jj, y)| if jj == j { Mod { fl: y.fl | FR, band: 0, i, ..*y } } else { *y }).collect(), q: s.q, mq: s.mq, ast: s.ast };
        if x.k != K_F || x.fl & CR != 0 || md.egroups.is_empty() {
            list.push((fr(x.i), p));
            continue;
        }
        let mut rest = 1.0;
        for (g, &q) in md.eg_share[if x.fl & DES != 0 { 1 } else { 0 }][x.side as usize].iter().enumerate() {
            if q > 0.0 {
                list.push((fr(g as i8), p * q));
                rest -= q;
            }
        }
        if rest > 1e-12 {
            list.push((fr(-1), p * rest));
        }
    }
    Some(merge(md, list))
}
struct Stage {
    p: f64,
    side: u8,
    base: St,
}
fn bone_stages(md: &Model, s: &St, mv: &Move) -> Option<Vec<Stage>> {
    if s.r != 2 || s.mods.iter().any(|m| m.fl & DES != 0) {
        return None;
    }
    if mv.arg == 0 && md.ilvl > 64 {
        return None;
    }
    let sd = side_of(mv.omen);
    let sides: Vec<u8> = match sd {
        Some(x) => vec![x],
        None => vec![0, 1],
    };
    let open: Vec<u8> = sides.into_iter().filter(|&x| room(md, s, x)).collect();
    if !open.is_empty() {
        let n = open.len() as f64;
        return Some(open.into_iter().map(|side| Stage { p: 1.0 / n, side, base: s.clone() }).collect());
    }
    let rm = remove(md, s, &move |m: &Mod| sd.is_none_or(|x| m.side == x), false)?;
    Some(rm.into_iter().map(|(x, p, side)| Stage { p, side, base: x }).collect())
}
fn bone_floor(mv: &Move) -> i32 {
    if mv.arg == 2 { 40 } else { 0 }
}
/// A bone's reveals as (chance, the item before the reveal, the side): its stages, each fractured
/// first for a `fracture` move (None when a stage can't take the fracture).
fn bone_groups(md: &mut Model, s: &St, mv: &Move) -> Option<Vec<(f64, St, u8)>> {
    let st = bone_stages(md, s, mv)?;
    if !mv.fracture {
        return Some(st.into_iter().map(|x| (x.p, x.base, x.side)).collect());
    }
    let mut out = vec![];
    for x in st {
        for (y, q) in fracture_outs(md, &x.base, 1)? {
            out.push((x.p * q, y, x.side));
        }
    }
    Some(out)
}

/// Moves the solve works out only where a check shows they pay (see the end of `solve_inner`): variants
/// of a cheaper move that's also offered, which the bench crafts rarely choose (`WL_SOLVE_STATS`' move
/// table): Perfect currency next to a lower tier of it, a side omen next to the same move without
/// one, an Ancient bone next to a Preserved one carrying the same omens. Which of them win depends on
/// prices, so none is dropped: the check switches on any that beats a state's choice.
fn lazy_moves(moves: &[Move]) -> Vec<bool> {
    moves
        .iter()
        .map(|m| match m.kind {
            Kind::Transmute | Kind::Augment | Kind::Regal | Kind::Exalt | Kind::Chaos | Kind::Annul => {
                (m.tier == 2 && moves.iter().any(|b| b.kind == m.kind && b.omen == m.omen && b.arg == m.arg && b.tier < 2)) || (matches!(m.omen, Omen::Sin | Omen::Dex) && moves.iter().any(|b| b.kind == m.kind && b.tier == m.tier && b.arg == m.arg && b.omen == Omen::None))
            }
            Kind::Desecrate => m.arg == 2 && moves.iter().any(|b| b.kind == Kind::Desecrate && b.arg == 1 && b.omen == m.omen && b.lord == m.lord && b.echoes.is_some() == m.echoes.is_some() && b.fracture == m.fracture),
            _ => false,
        })
        .collect()
}
fn move_list(md: &Model, req: &Req) -> (Vec<Move>, Vec<String>) {
    let a = &req.allow;
    let mut tiers = vec![0usize];
    if a.greater {
        tiers.push(1);
    }
    if a.perfect {
        tiers.push(2);
    }
    let side_omens: Vec<Omen> = if a.omens { vec![Omen::None, Omen::Sin, Omen::Dex] } else { vec![Omen::None] };
    let mv = |kind, tier, omen, arg, lord: Option<String>, echoes: bool| (kind, tier, omen, arg, lord, echoes, false);
    let mut steps = vec![];
    for &t in &tiers {
        steps.push(mv(Kind::Transmute, t, Omen::None, 0, None, false));
        steps.push(mv(Kind::Augment, t, Omen::None, 0, None, false));
        for &o in &side_omens {
            steps.push(mv(Kind::Regal, t, o, 0, None, false));
            steps.push(mv(Kind::Exalt, t, o, 0, None, false));
            steps.push(mv(Kind::Chaos, t, o, 0, None, false));
        }
        if a.omens {
            steps.push(mv(Kind::Exalt, t, Omen::Greater, 0, None, false));
        }
        if md.levels {
            steps.push(mv(Kind::Chaos, t, Omen::Whittling, 0, None, false));
        }
        if md.wfloor {
            // One move per removable mod (by its place among the item's distinct candidates).
            for c in 0..md.lim[0] + md.lim[1] {
                steps.push(mv(Kind::Chaos, t, Omen::Whittling, c + 1, None, false));
            }
        }
    }
    for &o in &side_omens {
        steps.push(mv(Kind::Alchemy, 0, o, 0, None, false));
        steps.push(mv(Kind::Annul, 0, o, 0, None, false));
    }
    if a.bones && md.bone.is_some() {
        steps.push(mv(Kind::Annul, 0, Omen::Light, 0, None, false));
    }
    for (ei, e) in md.essences.iter().enumerate() {
        let os: Vec<Omen> = if e.removes { side_omens.clone() } else { vec![Omen::None] };
        for o in os {
            steps.push(mv(Kind::Essence, 0, o, ei, None, false));
        }
    }
    if a.fracture {
        steps.push(mv(Kind::Fracture, 0, Omen::None, 0, None, false));
    }
    if a.bones && md.bone.is_some() {
        // Omen of Abyssal Echoes is active before the reveal or not at all (it has to be used before
        // revealing, in case the reveal misses), so it's its own variant, paid on every use.
        let echo_opts: &[bool] = if req.prices.contains_key("Omen of Abyssal Echoes") { &[false, true] } else { &[false] };
        for bt in 0..3 {
            if bt == 0 && md.ilvl > 64 {
                continue;
            }
            for &o in &side_omens {
                for lord in std::iter::once(None).chain(md.lords.iter().map(|l| Some(l.clone()))) {
                    for &echoes in echo_opts {
                        steps.push(mv(Kind::Desecrate, 0, o, bt, lord.clone(), echoes));
                        if a.fracture {
                            steps.push((Kind::Desecrate, 0, o, bt, lord.clone(), echoes, true));
                        }
                    }
                }
            }
        }
    }
    let mut moves = vec![];
    let mut unpriced: HashSet<String> = HashSet::new();
    // Astrid's Creativity when two targets come from essences / Alloys (one crafted mod otherwise).
    let crafted_targets: HashSet<i8> = md.essences.iter().filter(|e| e.i >= 0 && req.prices.contains_key(&e.name)).map(|e| e.i).collect();
    if crafted_targets.len() >= 2 && !magic_only(req) {
        let item = "Astrid's Creativity".to_string();
        match req.prices.get(&item) {
            Some(&p) => moves.push(Move { kind: Kind::Astrid, tier: 0, omen: Omen::None, arg: 0, lord: None, echoes: None, fracture: false, label: item.clone(), cost: p, price: p, clicks: 1.0, echo_price: None, items: vec![item] }),
            None => {
                unpriced.insert(item);
            }
        }
    }
    if let Some((name, min)) = &md.qgoal {
        let item = format!("{name} Catalyst");
        for from in 0..2usize {
            let n = *min as i64 - if from == 1 { 20 } else { 0 };
            if n <= 0 {
                continue;
            }
            let Some(&p) = req.prices.get(&item) else {
                unpriced.insert(item.clone());
                continue;
            };
            let items = vec![item.clone(); n as usize];
            let label = format!("{n} × {item} (to {min}% quality)");
            moves.push(Move { kind: Kind::Catalyst, tier: 0, omen: Omen::None, arg: from, lord: None, echoes: None, fracture: false, label, cost: p * n as f64, price: p * n as f64, clicks: n as f64, echo_price: None, items });
        }
    }
    // Staying magic: only the moves that keep an item normal or magic (an essence on a magic item makes
    // it rare, the rest need a rare).
    let magic = magic_only(req);
    for (kind, tier, omen, arg, lord, echoes, fracture) in steps {
        if magic && !(matches!(kind, Kind::Transmute | Kind::Augment) || (kind == Kind::Annul && omen != Omen::Light)) {
            continue;
        }
        let mut items: Vec<String> = vec![match kind {
            Kind::Alchemy => "Orb of Alchemy".into(),
            Kind::Annul => "Orb of Annulment".into(),
            Kind::Essence => md.essences[arg].name.clone(),
            Kind::Fracture => "Fracturing Orb".into(),
            Kind::Desecrate => format!("{} {}", BONE_TIERS[arg], md.bone.unwrap()),
            Kind::Catalyst | Kind::Astrid => unreachable!("listed apart"),
            _ => tier_name(kind, tier).into(),
        }];
        if let Some(o) = omen_name(kind, omen) {
            items.push(o.into());
        }
        let pick = if kind == Kind::Chaos && omen == Omen::Whittling && arg > 0 { format!(" (floor: removes pick {arg})") } else { String::new() };
        let label = items.join(" + ") + &pick + &lord.as_deref().map(|l| format!(" + {}", lord_omen(l))).unwrap_or_default() + if echoes { " + Omen of Abyssal Echoes" } else { "" } + if fracture { ", Fracturing Orb before revealing" } else { "" };
        if fracture {
            items.push("Fracturing Orb".into());
        }
        if let Some(l) = &lord {
            items.push(lord_omen(l).into());
        }
        if echoes {
            items.push("Omen of Abyssal Echoes".into());
        }
        let missing: Vec<&String> = items.iter().filter(|n| !req.prices.contains_key(*n)).collect();
        if !missing.is_empty() {
            unpriced.extend(missing.into_iter().cloned());
            continue;
        }
        let cost = items.iter().map(|n| req.prices[n]).sum();
        let clicks = items.len() as f64 + if kind == Kind::Desecrate { 1.0 } else { 0.0 };
        // The omen is paid with the move; a throw-back costs no divine, only its click.
        let echo_price = echoes.then_some(0.0);
        moves.push(Move { kind, tier, omen, arg, lord, echoes: echo_price, fracture, label, cost, price: cost, clicks, echo_price, items });
    }
    // Clicks priced in: each move's cost and Echoes' throw-back (one click).
    let lam = click_price(req);
    for m in &mut moves {
        m.cost = m.price + lam * m.clicks;
        m.echoes = m.echo_price.map(|e| e + lam);
    }
    let mut u: Vec<String> = unpriced.into_iter().collect();
    u.sort();
    (moves, u)
}

/// Lower bound per target (`targetBounds` in the TS): the cheapest price over best-ever chance.
fn target_bounds(moves: &[Move], p: &[Vec<f64>]) -> Vec<f64> {
    p.iter()
        .map(|row| {
            let lb = row.iter().zip(moves).filter(|(p, _)| **p > 0.0).map(|(p, mv)| mv.cost / p).fold(f64::INFINITY, f64::min);
            if lb.is_finite() { lb } else { 1e12 }
        })
        .collect()
}
/// Most mods one use of a move adds (a cap on how many targets it lands).
fn move_adds(mv: &Move) -> f64 {
    match (mv.kind, mv.omen) {
        (Kind::Alchemy, _) => 4.0,
        (Kind::Exalt, Omen::Greater) => 2.0,
        (Kind::Annul | Kind::Fracture, _) => 0.0,
        _ => 1.0,
    }
}
/// Lower bound per set of missing targets (bit mask; `stateBounds` in the TS). A group missing M of
/// its members (not at a wanted tier now) still needs u = need − held of them, and every goal holds
/// at least u of those M, each landed at least once from here ("first landings"). So:
/// - when u = M, each of them is landed: the dearest one's own bound (the cheapest price over its
///   best-ever chance in one use);
/// - the group alone: per use the expected first landings it still counts are at most
///   min(mods the move adds, u, Σ its M members' chances) (Jensen: E min ≤ min E), so by Wald it
///   costs at least u × min over moves of price ÷ that;
/// - all groups together: U = Σ u first landings, each use landing at most min(mods it adds,
///   Σ over groups of min(u, Σ chances)) of them in expectation: U ÷ the most per divine (Wald).
/// The largest of these. Groups of one give the bound before groups exactly (the dearest target's
/// own bound, or m ÷ the most of the m one divine lands).
fn state_bounds(md: &Model, moves: &[Move]) -> Vec<f64> {
    let p = target_chances(md, moves);
    let ht = target_bounds(moves, &p);
    let mut out = vec![0.0; 1 << md.k];
    let mut unmet: Vec<(f64, Vec<usize>)> = vec![];
    for (mask, o) in out.iter_mut().enumerate().skip(1) {
        let inm = |i: usize| mask & (1 << i) != 0;
        unmet.clear();
        let mut lb: f64 = 0.0;
        for (ms, need) in &md.gs {
            let miss: Vec<usize> = ms.iter().copied().filter(|&i| inm(i)).collect();
            let u = need.saturating_sub(ms.len() - miss.len());
            if u == 0 {
                continue;
            }
            if u == miss.len() {
                lb = miss.iter().map(|&i| ht[i]).fold(lb, f64::max);
            } else {
                let uf = u as f64;
                let one = moves
                    .iter()
                    .enumerate()
                    .filter(|(_, mv)| mv.cost > 0.0)
                    .map(|(j, mv)| {
                        let e = move_adds(mv).min(uf).min(miss.iter().map(|&i| p[i][j]).sum::<f64>());
                        if e > 0.0 { mv.cost / e } else { f64::INFINITY }
                    })
                    .fold(f64::INFINITY, f64::min);
                lb = lb.max(if one.is_finite() { uf * one } else { 1e12 });
            }
            unmet.push((u as f64, miss));
        }
        if unmet.is_empty() {
            continue; // every group met: 0
        }
        let m: f64 = unmet.iter().map(|x| x.0).sum();
        let mut r: f64 = 0.0;
        for (j, mv) in moves.iter().enumerate() {
            if !(mv.cost > 0.0) {
                continue;
            }
            let e: f64 = unmet.iter().map(|(u, miss)| u.min(miss.iter().map(|&i| p[i][j]).sum::<f64>())).sum();
            r = r.max(move_adds(mv).min(e) / mv.cost);
        }
        *o = lb.max(if r > 0.0 { m / r } else { 1e12 }).min(1e12);
    }
    out
}
/// Per target, per move: the best chance one use could ever land it (0 = never).
fn target_chances(md: &Model, moves: &[Move]) -> Vec<Vec<f64>> {
    let blockable: HashSet<&str> = md.t.iter().flat_map(|t| t.adds.iter().map(|x| x.as_str())).collect();
    let chance = |i: usize, reveal: bool, floor: i32| -> f64 {
        let si = md.t[i].side;
        let (mut w, mut rest) = (0.0, 0.0);
        let mut fam_w: HashMap<&str, f64> = HashMap::new();
        let iter: Box<dyn Iterator<Item = &Cand>> = if reveal { Box::new(md.cands.iter().chain(md.dcands.iter())) } else { Box::new(md.cands.iter()) };
        for c in iter {
            if c.side != si {
                continue;
            }
            if !c.des && !meets_min(md, c.m, floor) {
                continue;
            }
            let wt = if c.des { md.dw } else { c.m.weight };
            if c.k == K_OK && c.i as usize == i {
                w += wt;
                continue;
            }
            if c.k != K_F {
                continue;
            }
            if c.m.blocks.iter().any(|b| blockable.contains(b.as_str())) {
                continue;
            }
            rest += wt;
            *fam_w.entry(c.fam.as_str()).or_default() += wt;
        }
        let heaviest = fam_w.values().copied().fold(0.0, f64::max);
        let rest = (rest - (md.lim[si as usize] as f64 - 1.0) * heaviest).max(0.0);
        if w > 0.0 { w / (w + rest) } else { 0.0 }
    };
    (0..md.k)
        .map(|i| {
            let tside = md.t[i].side;
            let mut row = vec![];
            for mv in moves {
                let l = min_level(mv.kind, mv.tier);
                if let Some(os) = side_of(mv.omen) {
                    if os != tside && mv.kind != Kind::Chaos && mv.kind != Kind::Annul {
                        row.push(0.0);
                        continue;
                    }
                }
                let p = match mv.kind {
                    Kind::Transmute | Kind::Augment if md.mlim[tside as usize] == 0 => 0.0,
                    Kind::Transmute | Kind::Augment | Kind::Regal | Kind::Chaos => chance(i, false, l),
                    Kind::Exalt => {
                        let p = chance(i, false, l);
                        if mv.omen == Omen::Greater { 1.0 - (1.0 - p).powi(2) } else { p }
                    }
                    Kind::Alchemy => 1.0 - (1.0 - chance(i, false, 0)).powi(4),
                    Kind::Essence => {
                        if md.essences[mv.arg].i as usize == i && md.essences[mv.arg].i >= 0 { 1.0 } else { 0.0 }
                    }
                    Kind::Desecrate => {
                        let q = chance(i, true, bone_floor(mv));
                        let mut lp = 0.0;
                        if let Some(lord) = &mv.lord {
                            let mine: Vec<&Cand> = md.dcands.iter().filter(|c| c.side == tside && c.lord.as_deref() == Some(lord.as_str()) && (c.k == K_F || c.i as usize == i)).collect();
                            let hits = mine.iter().filter(|c| c.k == K_OK && c.i as usize == i).count();
                            if hits > 0 {
                                lp = hits as f64 / mine.len() as f64;
                            }
                        }
                        let mut p = 1.0 - (1.0 - q).powi(2) * (1.0 - if mv.lord.is_some() { lp } else { q });
                        if mv.echoes.is_some() {
                            p = 1.0 - (1.0 - p).powi(2);
                        }
                        p
                    }
                    _ => 0.0,
                };
                row.push(p);
            }
            row
        })
        .collect()
}

/// The transitions a sweep reads (flat arrays, appended as states are worked out).
struct Tr<'a> {
    moves: &'a [Move],
    o_n: &'a [u32],
    o_p: &'a [f64],
    t_a: &'a [usize],
    t_z: &'a [usize],
    t_mi: &'a [u16],
    b_mi: &'a [u16],
    b_a: &'a [usize],
    b_z: &'a [usize],
    g_p: &'a [f64],
    g_l: &'a [bool],
    g_a: &'a [usize],
    g_z: &'a [usize],
    r_n: &'a [u32],
    r_q: &'a [f64],
    r_l: &'a [f64],
}
/// A plain move's expected cost to finish (A + B·y) from state i, its self-loop solved exactly;
/// None when it only loops.
fn normal_value(tr: &Tr, a_v: &[f64], b_v: &[f64], i: usize, t: usize) -> Option<(f64, f64)> {
    let (mut self_p, mut qa, mut qb) = (0.0, tr.moves[tr.t_mi[t] as usize].cost, 0.0);
    for j in tr.t_a[t]..tr.t_z[t] {
        let nx = tr.o_n[j] as usize;
        if nx == i {
            self_p += tr.o_p[j];
        } else {
            qa += tr.o_p[j] * a_v[nx];
            qb += tr.o_p[j] * b_v[nx];
        }
    }
    if self_p >= 1.0 - 1e-12 { None } else { Some((qa / (1.0 - self_p), qb / (1.0 - self_p))) }
}
/// A bone move's expected cost to finish: each stage's reveal keeps the best of three for what's left
/// (Echoes thrown back when it pays). `orders` = the move's groups' sort orders (kept between sweeps
/// when the caller keeps them; any order works).
fn bone_value(tr: &Tr, a_v: &[f64], b_v: &[f64], y: f64, t: usize, orders: &mut [Vec<u32>], sv: &mut Vec<f64>, sw: &mut Vec<f64>) -> (f64, f64) {
    let mv = &tr.moves[tr.b_mi[t] as usize];
    let (mut qa, mut qb) = (mv.cost, 0.0);
    for (k, g) in (tr.b_a[t]..tr.b_z[t]).enumerate() {
        let (lo, z) = (tr.g_a[g], tr.g_z[g]);
        sv.clear();
        for j in lo..z {
            let nx = tr.r_n[j] as usize;
            sv.push(a_v[nx] + b_v[nx] * y);
        }
        keep(sv, &tr.r_q[lo..z], if tr.g_l[g] { Some(&tr.r_l[lo..z]) } else { None }, &mut orders[k], sw);
        let (mut ga, mut gb) = (0.0, 0.0);
        for j in lo..z {
            ga += sw[j - lo] * a_v[tr.r_n[j] as usize];
            gb += sw[j - lo] * b_v[tr.r_n[j] as usize];
        }
        if let Some(echo) = mv.echoes {
            let thr_v = echo + ga + gb * y;
            let (mut ea, mut eb, mut pr) = (0.0, 0.0, 0.0);
            for j in lo..z {
                let w = sw[j - lo];
                if sv[j - lo] <= thr_v {
                    ea += w * a_v[tr.r_n[j] as usize];
                    eb += w * b_v[tr.r_n[j] as usize];
                } else {
                    pr += w;
                }
            }
            ga = ea + pr * (echo + ga);
            gb = eb + pr * gb;
        }
        qa += tr.g_p[g] * ga;
        qb += tr.g_p[g] * gb;
    }
    (qa, qb)
}
/// One row of the chosen-move system x_i = c_i + Σ p_ij x_j over the expanded states: `cols` (rows
/// of `row_of`) and probabilities, with what goes to the right-hand side (`ca`, `cb`: cost and the
/// values of states not worked out). Normalised so the diagonal is 1 (self-loops folded in).
#[allow(clippy::too_many_arguments)]
fn policy_row(tr: &Tr, a_v: &[f64], b_v: &[f64], y: f64, i: usize, bt: i64, goal: bool, base_price: f64, row_of: &[u32], orders: &mut Vec<Vec<u32>>, sv: &mut Vec<f64>, sw: &mut Vec<f64>, cols: &mut Vec<u32>, ps: &mut Vec<f64>) -> (f64, f64) {
    cols.clear();
    ps.clear();
    if goal {
        return (0.0, 0.0);
    }
    if bt == NO_T {
        return (a_v[i], b_v[i]);
    }
    if bt == RESTART_T {
        return (base_price, 1.0);
    }
    // Entries (state, probability) and the constant cost.
    let mut ent: Vec<(usize, f64)> = vec![];
    let mut ca;
    if bt >= 0 {
        let t = bt as usize;
        ca = tr.moves[tr.t_mi[t] as usize].cost;
        for j in tr.t_a[t]..tr.t_z[t] {
            ent.push((tr.o_n[j] as usize, tr.o_p[j]));
        }
    } else {
        let t = (-1 - bt) as usize;
        let mv = &tr.moves[tr.b_mi[t] as usize];
        ca = mv.cost;
        let n = tr.b_z[t] - tr.b_a[t];
        if orders.len() < n {
            orders.resize(n, vec![]);
        }
        // The reveal's keep weights frozen at the current values (and which options Echoes throws back).
        for (k, g) in (tr.b_a[t]..tr.b_z[t]).enumerate() {
            let (lo, z) = (tr.g_a[g], tr.g_z[g]);
            sv.clear();
            for j in lo..z {
                let nx = tr.r_n[j] as usize;
                sv.push(a_v[nx] + b_v[nx] * y);
            }
            keep(sv, &tr.r_q[lo..z], if tr.g_l[g] { Some(&tr.r_l[lo..z]) } else { None }, &mut orders[k], sw);
            let gp = tr.g_p[g];
            match mv.echoes {
                None => {
                    for j in lo..z {
                        ent.push((tr.r_n[j] as usize, gp * sw[j - lo]));
                    }
                }
                Some(echo) => {
                    let e: f64 = (lo..z).map(|j| sw[j - lo] * sv[j - lo]).sum();
                    let thr_v = echo + e;
                    let pr: f64 = (lo..z).filter(|&j| sv[j - lo] > thr_v).map(|j| sw[j - lo]).sum();
                    for j in lo..z {
                        let w = sw[j - lo];
                        let kept = if sv[j - lo] <= thr_v { w } else { 0.0 };
                        ent.push((tr.r_n[j] as usize, gp * (kept + pr * w)));
                    }
                    ca += gp * pr * echo;
                }
            }
        }
    }
    let (mut diag, mut cb) = (1.0, 0.0);
    for (nx, q) in ent {
        if q <= 0.0 {
            continue;
        }
        if nx == i {
            diag -= q;
        } else if row_of[nx] != u32::MAX {
            cols.push(row_of[nx]);
            ps.push(q);
        } else {
            ca += q * a_v[nx];
            cb += q * b_v[nx];
        }
    }
    if diag <= 1e-12 {
        cols.clear();
        ps.clear();
        return (a_v[i], b_v[i]);
    }
    for q in ps.iter_mut() {
        *q /= diag;
    }
    (ca / diag, cb / diag)
}
/// Strongly connected components of the rows' graph (iterative Tarjan); comp id per row, in reverse
/// topological order (a component's successors get lower ids).
fn sccs(ptr: &[usize], cols: &[u32]) -> (Vec<u32>, usize) {
    let n = ptr.len() - 1;
    let un = u32::MAX;
    let (mut idx, mut low, mut comp) = (vec![un; n], vec![0u32; n], vec![un; n]);
    let (mut on, mut st, mut call): (Vec<bool>, Vec<u32>, Vec<(u32, usize)>) = (vec![false; n], vec![], vec![]);
    let (mut next, mut nc) = (0u32, 0usize);
    for root in 0..n {
        if idx[root] != un {
            continue;
        }
        call.push((root as u32, ptr[root]));
        idx[root] = next;
        low[root] = next;
        next += 1;
        st.push(root as u32);
        on[root] = true;
        while let Some(top) = call.last_mut() {
            let v = top.0 as usize;
            if top.1 < ptr[v + 1] {
                let w = cols[top.1] as usize;
                top.1 += 1;
                if idx[w] == un {
                    idx[w] = next;
                    low[w] = next;
                    next += 1;
                    st.push(w as u32);
                    on[w] = true;
                    call.push((w as u32, ptr[w]));
                } else if on[w] {
                    low[v] = low[v].min(idx[w]);
                }
            } else {
                call.pop();
                if let Some(&(u, _)) = call.last() {
                    low[u as usize] = low[u as usize].min(low[v]);
                }
                if low[v] == idx[v] {
                    loop {
                        let w = st.pop().unwrap() as usize;
                        on[w] = false;
                        comp[w] = nc as u32;
                        if w == v {
                            break;
                        }
                    }
                    nc += 1;
                }
            }
        }
    }
    (comp, nc)
}
/// Prints the components' sizes and their exit chances (diagnostics).
fn scc_report(ptr: &[usize], cols: &[u32], ps: &[f64]) {
    let (comp, nc) = sccs(ptr, cols);
    let mut size = vec![0usize; nc];
    let mut leak = vec![0f64; nc];
    for r in 0..comp.len() {
        let c = comp[r] as usize;
        size[c] += 1;
        let inside: f64 = (ptr[r]..ptr[r + 1]).filter(|&k| comp[cols[k] as usize] as usize == c).map(|k| ps[k]).sum();
        leak[c] += 1.0 - inside;
    }
    let mut big: Vec<usize> = (0..nc).filter(|&c| size[c] > 1).collect();
    big.sort_by_key(|&c| std::cmp::Reverse(size[c]));
    let tot: usize = big.iter().map(|&c| size[c]).sum();
    let closed = big.iter().filter(|&&c| leak[c] < 1e-9).count();
    eprintln!("    scc: {} components, {} with >1 row holding {} rows, {} closed; largest: {}", nc, big.len(), tot, closed,
        big.iter().take(8).map(|&c| format!("{} rows (mean exit {:.2e})", size[c], leak[c] / size[c] as f64)).collect::<Vec<_>>().join(", "));
}
/// Solves x = c + P x (rows `ptr`/`cols`/`ps`, unit diagonal) component by component: the strongly
/// connected components of the rows' graph (`comp`, `nc` from `sccs`: successors first), each once
/// its successors are final, so the system's slow modes (sets of states left only rarely, e.g.
/// rerolls among fillers) are solved one at a time. One row: direct; up to `dense_max` rows: dense
/// elimination with partial pivoting; larger: BiCGSTAB on the component (relative residual `tol`).
/// Some(BiCGSTAB iterations) when every component is solved.
fn scc_solve(ptr: &[usize], cols: &[u32], ps: &[f64], comp: &[u32], nc: usize, c: &[f64], x: &mut [f64], tol: f64, max_it: usize, dense_max: usize) -> Option<usize> {
    scc_solve_with(ptr, cols, ps, comp, nc, c, x, tol, max_it, dense_max, true)
}
/// `scc_solve`; `need_exit` refuses a component its rows' chances never leave. Off for a transposed
/// system (the playbook's visits: x_j = c_j + Σ p_ij x_i), whose rows aren't chances.
#[allow(clippy::too_many_arguments)]
fn scc_solve_with(ptr: &[usize], cols: &[u32], ps: &[f64], comp: &[u32], nc: usize, c: &[f64], x: &mut [f64], tol: f64, max_it: usize, dense_max: usize, need_exit: bool) -> Option<usize> {
    let n = c.len();
    let mut start = vec![0usize; nc + 1];
    for &k in comp {
        start[k as usize + 1] += 1;
    }
    for k in 0..nc {
        start[k + 1] += start[k];
    }
    let mut fill = start.clone();
    let mut rows = vec![0u32; n];
    for r in 0..n {
        let k = comp[r] as usize;
        rows[fill[k]] = r as u32;
        fill[k] += 1;
    }
    let mut local = vec![u32::MAX; n];
    let mut its = 0usize;
    let (mut lp, mut lc, mut lv, mut rhs, mut lx): (Vec<usize>, Vec<u32>, Vec<f64>, Vec<f64>, Vec<f64>) = (vec![], vec![], vec![], vec![], vec![]);
    let mut dense: Vec<f64> = vec![];
    for k in 0..nc {
        let rs = &rows[start[k]..start[k + 1]];
        let m = rs.len();
        if m == 1 {
            let r = rs[0] as usize;
            let mut v = c[r];
            for j in ptr[r]..ptr[r + 1] {
                v += ps[j] * x[cols[j] as usize];
            }
            x[r] = v;
            continue;
        }
        for (q, &r) in rs.iter().enumerate() {
            local[r as usize] = q as u32;
        }
        // The component's rows: in-component entries local, the rest (final) into the right-hand side.
        lp.clear();
        lp.push(0);
        lc.clear();
        lv.clear();
        rhs.clear();
        for &r in rs {
            let r = r as usize;
            let mut v = c[r];
            for j in ptr[r]..ptr[r + 1] {
                let w = cols[j] as usize;
                if comp[w] as usize == k {
                    lc.push(local[w]);
                    lv.push(ps[j]);
                } else {
                    v += ps[j] * x[w];
                }
            }
            rhs.push(v);
            lp.push(lc.len());
        }
        // A component nothing leaves (an improper choice) has no finite solution.
        if need_exit && (0..m).map(|q| 1.0 - lv[lp[q]..lp[q + 1]].iter().sum::<f64>()).sum::<f64>() <= 1e-9 {
            return None;
        }
        lx.clear();
        if m <= dense_max {
            // (I − P) x = rhs, dense, partial pivoting.
            dense.clear();
            dense.resize(m * m, 0.0);
            for q in 0..m {
                dense[q * m + q] = 1.0;
                for j in lp[q]..lp[q + 1] {
                    dense[q * m + lc[j] as usize] -= lv[j];
                }
            }
            lx.extend_from_slice(&rhs);
            for col in 0..m {
                let mut piv = col;
                for q in col + 1..m {
                    if dense[q * m + col].abs() > dense[piv * m + col].abs() {
                        piv = q;
                    }
                }
                if dense[piv * m + col].abs() < 1e-300 {
                    return None;
                }
                if piv != col {
                    for t in 0..m {
                        dense.swap(col * m + t, piv * m + t);
                    }
                    lx.swap(col, piv);
                }
                let d = dense[col * m + col];
                for q in col + 1..m {
                    let f = dense[q * m + col] / d;
                    if f != 0.0 {
                        for t in col..m {
                            dense[q * m + t] -= f * dense[col * m + t];
                        }
                        lx[q] -= f * lx[col];
                    }
                }
            }
            for col in (0..m).rev() {
                let mut v = lx[col];
                for t in col + 1..m {
                    v -= dense[col * m + t] * lx[t];
                }
                lx[col] = v / dense[col * m + col];
            }
        } else {
            lx.extend(rs.iter().map(|&r| x[r as usize]));
            its += bicgstab(&lp, &lc, &lv, &rhs, &mut lx, tol, max_it)?;
        }
        // Costs and restart shares are never negative: a negative value means a near-singular
        // component the solve can't be trusted on.
        let big = lx.iter().chain(rhs.iter()).fold(1.0f64, |a, v| a.max(v.abs()));
        if !lx.iter().all(|v| v.is_finite() && *v >= -1e-9 * big) {
            return None;
        }
        for (q, &r) in rs.iter().enumerate() {
            x[r as usize] = lx[q];
        }
    }
    Some(its)
}
/// Solves x = c + P x (rows `ptr`/`cols`/`ps`, unit diagonal) by BiCGSTAB from `x`; Some(iterations)
/// when the relative residual gets under `tol`.
fn bicgstab(ptr: &[usize], cols: &[u32], ps: &[f64], c: &[f64], x: &mut [f64], tol: f64, max_it: usize) -> Option<usize> {
    let n = c.len();
    let mv = |v: &[f64], out: &mut [f64]| {
        for r in 0..n {
            let mut s = v[r];
            for k in ptr[r]..ptr[r + 1] {
                s -= ps[k] * v[cols[k] as usize];
            }
            out[r] = s;
        }
    };
    let dot = |a: &[f64], b: &[f64]| a.iter().zip(b).map(|(x, y)| x * y).sum::<f64>();
    let bn = dot(c, c).sqrt();
    if bn == 0.0 {
        // x = 0 solves it (the only solution when the system is regular).
        x.iter_mut().for_each(|v| *v = 0.0);
        return Some(0);
    }
    let mut r = vec![0.0; n];
    mv(x, &mut r);
    for k in 0..n {
        r[k] = c[k] - r[k];
    }
    if dot(&r, &r).sqrt() / bn < tol {
        return Some(0);
    }
    let rh = r.clone();
    let (mut rho, mut alpha, mut omega) = (1.0f64, 1.0f64, 1.0f64);
    let (mut v, mut p, mut s, mut t) = (vec![0.0; n], vec![0.0; n], vec![0.0; n], vec![0.0; n]);
    for it in 1..=max_it {
        let rho_n = dot(&rh, &r);
        if rho_n.abs() < 1e-300 {
            return None;
        }
        let beta = (rho_n / rho) * (alpha / omega);
        for k in 0..n {
            p[k] = r[k] + beta * (p[k] - omega * v[k]);
        }
        mv(&p, &mut v);
        let d = dot(&rh, &v);
        if d.abs() < 1e-300 {
            return None;
        }
        alpha = rho_n / d;
        for k in 0..n {
            s[k] = r[k] - alpha * v[k];
        }
        if dot(&s, &s).sqrt() / bn < tol {
            for k in 0..n {
                x[k] += alpha * p[k];
            }
            return Some(it);
        }
        mv(&s, &mut t);
        let tt = dot(&t, &t);
        if tt < 1e-300 {
            return None;
        }
        omega = dot(&t, &s) / tt;
        for k in 0..n {
            x[k] += alpha * p[k] + omega * s[k];
            r[k] = s[k] - omega * t[k];
        }
        if !x.iter().all(|v| v.is_finite()) {
            return None;
        }
        if dot(&r, &r).sqrt() / bn < tol {
            return Some(it);
        }
        if omega.abs() < 1e-300 {
            return None;
        }
        rho = rho_n;
    }
    None
}

/// Keep weights over a reveal (best of three, a lord's option one of them): fills `w`, returns E.
fn keep(vals: &[f64], q: &[f64], lq: Option<&[f64]>, order: &mut Vec<u32>, w: &mut Vec<f64>) -> f64 {
    let n = vals.len();
    if order.len() != n {
        *order = (0..n as u32).collect();
    }
    for a in 1..n {
        let x = order[a];
        let vx = vals[x as usize];
        let mut b = a;
        while b > 0 && vals[order[b - 1] as usize] > vx {
            order[b] = order[b - 1];
            b -= 1;
        }
        order[b] = x;
    }
    w.clear();
    w.resize(n, 0.0);
    let (mut f, mut lc, mut prev, mut e) = (0.0, 0.0, 1.0, 0.0);
    for &j in order.iter() {
        let j = j as usize;
        f += q[j];
        if let Some(l) = lq {
            lc += l[j];
        }
        let g = match lq {
            Some(_) => (1.0f64 - f).max(0.0).powi(2) * (1.0f64 - lc).max(0.0),
            None => (1.0f64 - f).max(0.0).powi(3),
        };
        w[j] = (prev - g).max(0.0);
        e += vals[j] * w[j];
        prev = g;
    }
    e
}

// ------------------------------------------------------------------ the solve

const NO_T: i64 = -(1 << 40);
/// Policy-only sweeps between full sweeps while settling (modified policy iteration).
const EVAL_SWEEPS: usize = 60;
const RESTART_T: i64 = -(1 << 39);

/// How a running solve is getting on (reported at most every 150 ms): "mapping" = a pass over good
/// play from the start, working out the states it reaches for the first time (their moves and
/// outcomes); "planning" = settling every worked-out state's expected cost and best move until they
/// stop changing. The solve alternates them until a pass finds nothing new.
#[derive(Clone, Debug, Serialize)]
pub struct Progress {
    pub phase: &'static str,
    /// States met, and worked out (their moves expanded).
    pub states: usize,
    pub expanded: usize,
    /// Transition entries stored (memory).
    pub entries: usize,
    pub passes: u64,
    pub sweeps: u64,
    /// Planning: the largest relative change in the last sweep (done below 1e-7).
    pub delta: Option<f64>,
    /// The expected cost from a new base so far (a lower bound until the solve ends).
    pub estimate: Option<f64>,
    pub ms: u64,
}

/// Solves and keeps the result (its id in `Out::id`).
pub fn solve(pool: &Pool, req: &Req, cancel: &dyn Fn() -> bool) -> Result<Out> {
    solve_with(pool, req, cancel, &|_| {})
}
/// `solve` reporting progress.
pub fn solve_with(pool: &Pool, req: &Req, cancel: &dyn Fn() -> bool, progress: &dyn Fn(&Progress)) -> Result<Out> {
    let mut req = req.clone();
    let (mut lazy_used, mut edges_used) = (false, false);
    let (mut out, kept) = loop {
        match solve_inner(pool, &req, cancel, progress) {
            Err(e) => {
                if e.downcast_ref::<SizeLimit>().is_none() {
                    return Err(e);
                }
                // Out of states or entries: once more with lazy moves (the same answer, ~40% fewer
                // entries and fewer states met: a skipped move's outcomes aren't stored; slower).
                if !req.lazy {
                    req.lazy = true;
                    lazy_used = true;
                    continue;
                }
                // Still too big with exact Whittling bands: once more with `FALLBACK_EDGES` edges (a safe
                // plan whose cost may be a little high), unless the request set its own edges or already
                // had that few.
                if req.level_edges.is_none() && build(pool, &req).is_ok_and(|md| md.levels && md.th.len() > FALLBACK_EDGES as usize) {
                    req.level_edges = Some(FALLBACK_EDGES);
                    edges_used = true;
                    continue;
                }
                return Err(e);
            }
            Ok(r) => break r,
        }
    };
    if edges_used {
        out.level_edges = Some(FALLBACK_EDGES);
    }
    out.lazy = lazy_used;
    let mut r = req.clone();
    r.pool = None;
    out.id = store(Solved { pool: pool.clone(), req: r, index: kept.0, v: kept.1, best: kept.2 });
    Ok(out)
}
type Kept = (KeyIndex, Vec<f64>, Vec<i16>);
/// A solve that hit the state or entry limit (`solve_with` may retry it with fewer band edges).
#[derive(Debug)]
struct SizeLimit(String);
impl std::fmt::Display for SizeLimit {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for SizeLimit {}
/// Band edges for the retry after a too-big exact solve (the six-target wand fits at 2, not at 3 or 4).
const FALLBACK_EDGES: u32 = 2;
fn solve_inner(pool: &Pool, req: &Req, cancel: &dyn Fn() -> bool, progress: &dyn Fn(&Progress)) -> Result<(Out, Kept)> {
    let t0 = Instant::now();
    let mut md = build(pool, req)?;
    let (moves, unpriced) = move_list(&md, req);
    // Lazy moves (`Req::lazy`, `lazy_moves`): not worked out until the check at the end shows one beats a
    // state's choice.
    let lazy: Vec<bool> = if req.lazy || std::env::var("WL_SOLVE_LAZY").is_ok_and(|v| v == "1") { lazy_moves(&moves) } else { vec![false; moves.len()] };
    // Lazy moves switched on per state, and how many times / rounds.
    let mut enabled: FxMap<usize, Vec<u16>> = FxMap::default();
    let (mut lazy_on, mut lazy_rounds, mut lazy_checked) = (0usize, 0usize, 0usize);
    // From the last check: each state's smallest margin (a lazy move's value less the state's), the
    // values the check saw (by state; later states were seen at their bound) and y. Between checks no
    // value moves by more than the largest change Δ, so a margin shrinks by at most 2Δ: a state whose
    // margin was larger can't have a winner now and isn't checked again (exact).
    let mut lazy_margin: Vec<f64> = vec![];
    let mut lazy_seen: Vec<f64> = vec![];
    let mut lazy_y = 0.0f64;
    let hs = state_bounds(&md, &moves);
    let max_states = req.max_states.unwrap_or(3_000_000);
    // Transition entries, one budget in normal-entry equivalents: a normal move's entry (o_n + o_p)
    // is 12 bytes, a bone reveal's (r_n + r_q + r_l) 20.
    let max_entries = req.max_entries.unwrap_or(150_000_000);
    let entry_budget = max_entries.saturating_mul(12);
    let time_ms = req.time_ms.unwrap_or(300_000);
    // Start over: its price (`start` below is the state it buys).
    if req.restart_price.is_some() && restart_item(&md, req).is_none() {
        bail!("Start over on the starting item needs a starting item the solver can read.");
    }
    // Another of a dead starting item is dead too: starting over on it never finishes (the solve
    // would avoid starting over altogether).
    if let Some((s, _)) = restart_item(&md, req).filter(|(s, _)| dead(&md, s)) {
        bail!("The starting item can't reach the goal ({}): starting over on another one never finishes. Leave its start-over price empty to start over on a new base.", state_label(&md, req, &s));
    }
    let tol: f64 = std::env::var("WL_SOLVE_TOL").ok().and_then(|v| v.parse().ok()).unwrap_or(1e-7);

    let mut index: FxMap<u128, usize> = FxMap::default();
    // WL_SOLVE_PROF: time working out outcomes (bones' reveals included), and plain moves' by kind.
    let mut pt_out = 0f64;
    let mut pt_lazy = 0f64;
    let (mut pt_kind, mut pt_kn) = ([0f64; 16], [0usize; 16]);
    let mut states: Vec<St> = vec![];
    let mut a_v: Vec<f64> = vec![];
    let mut b_v: Vec<f64> = vec![];
    let mut best: Vec<i16> = vec![];
    let mut best_t: Vec<i64> = vec![];
    let mut exp: Vec<bool> = vec![];
    let mut kind: Vec<u8> = vec![]; // 0 open, 1 goal, 2 dead
    // Starting over from each state: the start-over's price less what the item sells for.
    let mut rcost: Vec<f64> = vec![];
    // With Astrid's in, starting over can pay (Orb of Extraction: the start-over less Astrid's back),
    // so finishing may cost less than the landings: at least that start-over plus a new base's bound
    // (the landings alone would make such states look too dear to expand).
    let ast_floor = (md.extract > 0.0).then(|| restart_div(&md, req) - md.extract + hs[(1 << md.k) - 1]);
    let h = |md: &Model, s: &St| -> f64 {
        let b = hs[(0..md.k).filter(|&i| !has_ok(s, i)).fold(0usize, |a, i| a | (1 << i))];
        match ast_floor {
            Some(f) if s.ast => b.min(f),
            _ => b,
        }
    };
    macro_rules! add {
        ($s:expr) => {{
            let s: St = $s;
            let s: St = terminal(&md, &s).unwrap_or(s);
            let key = key_raw(&md, &s);
            match index.get(&key) {
                Some(&j) => j,
                None => {
                    if states.len() >= max_states {
                        return Err(SizeLimit(format!("More than {} item states: too many targets and moves for one solve (untick Whittling, fracturing or bones, or drop a target).", max_states)).into());
                    }
                    let j = states.len();
                    index.insert(key, j);
                    a_v.push(h(&md, &s));
                    b_v.push(0.0);
                    best.push(-2);
                    best_t.push(NO_T);
                    exp.push(false);
                    kind.push(255);
                    rcost.push(restart_cost(&md, req, &s).0);
                    // Store the canonical form, so reading it back gives the same key.
                    let (r, c) = canon(&md, &s);
                    states.push(St { r, mods: c.into_iter().map(|x| unpack(&md, x)).collect(), q: s.q, mq: s.mq, ast: s.ast });
                    j
                }
            }
        }};
    }
    let mut roots = vec![add!(fresh())];
    for it in &req.start {
        if let Ok((s, None)) = classify(&md, req, it) {
            roots.push(add!(s));
        }
    }
    // The state starting over buys (a new base unless the request restarts on its starting item): the
    // values are A + B × its value, and it has no start-over move of its own.
    let start = add!(restart_of(&md, req).0);
    // Transitions, appended on expansion (flat arrays).
    let (mut p_f, mut p_t): (Vec<usize>, Vec<usize>) = (vec![], vec![]);
    let (mut t_mi, mut t_a, mut t_z): (Vec<u16>, Vec<usize>, Vec<usize>) = (vec![], vec![], vec![]);
    let (mut o_n, mut o_p): (Vec<u32>, Vec<f64>) = (vec![], vec![]);
    let (mut b_f, mut b_t): (Vec<usize>, Vec<usize>) = (vec![], vec![]);
    let (mut b_mi, mut b_a, mut b_z): (Vec<u16>, Vec<usize>, Vec<usize>) = (vec![], vec![], vec![]);
    let (mut g_p, mut g_l, mut g_a, mut g_z): (Vec<f64>, Vec<bool>, Vec<usize>, Vec<usize>) = (vec![], vec![], vec![], vec![]);
    let (mut r_n, mut r_q, mut r_l): (Vec<u32>, Vec<f64>, Vec<f64>) = (vec![], vec![], vec![]);
    let mut orders: Vec<Vec<u32>> = vec![];

    let mut sweeps: u64 = 0;
    let mut out_of_time = false;
    let mut y = 0.0f64;

    let time_up = |sweeps: u64| t0.elapsed().as_millis() as u64 > time_ms || sweeps > 10_000_000 || cancel();

    let mut stamp: u32 = 0;
    let mut seen: Vec<u32> = vec![];
    let mut scratch_v: Vec<f64> = vec![];
    let mut scratch_w: Vec<f64> = vec![];

    macro_rules! entries_check {
        () => {
            if o_n.len() * 12 + r_n.len() * 20 > entry_budget {
                return Err(SizeLimit("Too many item states for one solve (untick Whittling, fracturing or bones, or drop a target).".into()).into());
            }
        };
    }
    // Expand state i: work out its moves' outcomes.
    macro_rules! expand {
        ($i:expr) => {{
            let i: usize = $i;
            exp[i] = true;
            let s = states[i].clone();
            kind[i] = if is_goal(&md, &s) { 1 } else if dead(&md, &s) { 2 } else { 0 };
            while p_f.len() <= i {
                p_f.push(0);
                p_t.push(0);
                b_f.push(0);
                b_t.push(0);
            }
            p_f[i] = t_mi.len();
            b_f[i] = b_mi.len();
            if kind[i] == 0 {
                let mut norm_c: Vec<(usize, Vec<(usize, f64)>)> = vec![];
                let mut bone_c: Vec<(usize, Vec<(f64, Vec<(usize, f64, f64)>, bool)>)> = vec![];
                let on = enabled.get(&i).cloned().unwrap_or_default();
                for (mi, mv) in moves.iter().enumerate() {
                    if lazy[mi] && !on.contains(&(mi as u16)) {
                        continue;
                    }
                    if mv.kind == Kind::Desecrate {
                        let mut t_o = Instant::now();
                        let Some(st) = bone_groups(&mut md, &s, mv) else { continue };
                        let mut stages: Vec<(f64, Vec<(usize, f64, f64)>, bool)> = vec![];
                        for (xp, xbase, xside) in st {
                            let Some(r) = reveal_dist(&mut md, &xbase, xside, bone_floor(mv), mv.lord.as_deref()) else { continue };
                            pt_out += t_o.elapsed().as_secs_f64();
                            t_o = Instant::now();
                            let mut ent: Vec<(usize, f64, f64)> = vec![];
                            let mut pos: FxMap<usize, usize> = FxMap::default();
                            for (yst, q) in r.out {
                                let j = add!(yst);
                                match pos.get(&j) {
                                    Some(&e) => ent[e].1 += q,
                                    None => {
                                        pos.insert(j, ent.len());
                                        ent.push((j, q, 0.0));
                                    }
                                }
                            }
                            let lord = r.lord.is_some();
                            if let Some(lo) = r.lord {
                                for (yst, q) in lo {
                                    let j = add!(yst);
                                    match pos.get(&j) {
                                        Some(&e) => ent[e].2 += q,
                                        None => {
                                            pos.insert(j, ent.len());
                                            ent.push((j, 0.0, q));
                                        }
                                    }
                                }
                            }
                            stages.push((xp, ent, lord));
                        }
                        let tot: f64 = stages.iter().map(|x| x.0).sum();
                        if tot <= 0.0 {
                            continue;
                        }
                        let mut stages: Vec<(f64, Vec<(usize, f64, f64)>, bool)> = stages.into_iter().map(|(p, mut ent, l)| {
                            ent.sort_by_key(|e| e.0);
                            (p / tot, ent, l)
                        }).collect();
                        stages.sort_by(|a, b| a.1.first().map(|e| e.0).cmp(&b.1.first().map(|e| e.0)).then(a.0.total_cmp(&b.0)));
                        bone_c.push((mi, stages));
                        continue;
                    }
                    let t_o = Instant::now();
                    let d = outcomes(&mut md, &s, mv);
                    let el = t_o.elapsed().as_secs_f64();
                    pt_out += el;
                    pt_kind[mv.kind as usize] += el;
                    pt_kn[mv.kind as usize] += d.as_ref().map_or(0, |x| x.len());
                    let Some(d) = d else { continue };
                    let mut ent: Vec<(usize, f64)> = vec![];
                    let mut pos: FxMap<usize, usize> = FxMap::default();
                    for (yst, q) in d {
                        if q <= 0.0 {
                            continue;
                        }
                        let j = add!(yst);
                        match pos.get(&j) {
                            Some(&e) => ent[e].1 += q,
                            None => {
                                pos.insert(j, ent.len());
                                ent.push((j, q));
                            }
                        }
                    }
                    if ent.is_empty() {
                        continue;
                    }
                    ent.sort_by_key(|e| e.0);
                    norm_c.push((mi, ent));
                }
                // A move with the same outcomes as another no dearer and with no more clicks is never
                // chosen (an omen on the only side with room, a Whittling with one mod to take, …):
                // not stored. The values are unchanged.
                let beats = |b: usize, a: usize| -> bool {
                    let (ma, mb) = (&moves[a], &moves[b]);
                    mb.clicks <= ma.clicks && (mb.cost < ma.cost || (mb.cost == ma.cost && (mb.clicks < ma.clicks || b < a)))
                };
                let same = |x: f64, y: f64| (x - y).abs() <= 1e-12 * x.abs().max(y.abs()).max(1e-300);
                for a in 0..norm_c.len() {
                    let (mi, ref ent) = norm_c[a];
                    let dup = norm_c.iter().any(|(mj, e2)| *mj != mi && beats(*mj, mi) && e2.len() == ent.len() && e2.iter().zip(ent).all(|(x, y)| x.0 == y.0 && same(x.1, y.1)));
                    if dup {
                        continue;
                    }
                    t_mi.push(mi as u16);
                    t_a.push(o_n.len());
                    for &(j, q) in ent {
                        o_n.push(j as u32);
                        o_p.push(q);
                    }
                    t_z.push(o_n.len());
                }
                for a in 0..bone_c.len() {
                    let (mi, ref st) = bone_c[a];
                    let dup = bone_c.iter().any(|(mj, s2)| {
                        *mj != mi
                            && moves[*mj].echoes == moves[mi].echoes
                            && beats(*mj, mi)
                            && s2.len() == st.len()
                            && s2.iter().zip(st).all(|(x, y)| same(x.0, y.0) && x.2 == y.2 && x.1.len() == y.1.len() && x.1.iter().zip(&y.1).all(|(u, v)| u.0 == v.0 && same(u.1, v.1) && same(u.2, v.2)))
                    });
                    if dup {
                        continue;
                    }
                    b_mi.push(mi as u16);
                    b_a.push(g_p.len());
                    for (p, ent, lord) in st {
                        g_p.push(*p);
                        g_l.push(*lord);
                        g_a.push(r_n.len());
                        for &(j, q, l) in ent {
                            r_n.push(j as u32);
                            r_q.push(q);
                            r_l.push(l);
                        }
                        g_z.push(r_n.len());
                        orders.push(vec![]);
                    }
                    b_z.push(g_p.len());
                }
                entries_check!();
            }
            p_t[i] = t_mi.len();
            b_t[i] = b_mi.len();
        }};
    }
    macro_rules! tr {
        () => {
            Tr { moves: &moves, o_n: &o_n, o_p: &o_p, t_a: &t_a, t_z: &t_z, t_mi: &t_mi, b_mi: &b_mi, b_a: &b_a, b_z: &b_z, g_p: &g_p, g_l: &g_l, g_a: &g_a, g_z: &g_z, r_n: &r_n, r_q: &r_q, r_l: &r_l }
        };
    }
    macro_rules! normal_q {
        ($i:expr, $t:expr) => {
            normal_value(&tr!(), &a_v, &b_v, $i, $t)
        };
    }
    macro_rules! bone_q {
        ($t:expr) => {{
            let t: usize = $t;
            bone_value(&tr!(), &a_v, &b_v, y, t, &mut orders[b_a[t]..b_z[t]], &mut scratch_v, &mut scratch_w)
        }};
    }
    // Bellman backup at the current y (every move scored, the best kept); returns the relative change.
    macro_rules! backup {
        ($i:expr) => {{
            let i: usize = $i;
            let old = a_v[i] + b_v[i] * y;
            let (mut a, mut b);
            if kind[i] == 1 {
                a = 0.0;
                b = 0.0;
            } else {
                a = if i == start { f64::INFINITY } else { rcost[i] };
                b = if i == start { 0.0 } else { 1.0 };
                let mut bi: i16 = if i == start { -2 } else { -1 };
                let mut bt: i64 = if i == start { NO_T } else { RESTART_T };
                if kind[i] == 0 {
                    for t in p_f[i]..p_t[i] {
                        let Some((qa, qb)) = normal_q!(i, t) else { continue };
                        if qa + qb * y < a + b * y {
                            a = qa;
                            b = qb;
                            bi = t_mi[t] as i16;
                            bt = t as i64;
                        }
                    }
                    for t in b_f[i]..b_t[i] {
                        let (qa, qb) = bone_q!(t);
                        if qa + qb * y < a + b * y {
                            a = qa;
                            b = qb;
                            bi = b_mi[t] as i16;
                            bt = -1 - t as i64;
                        }
                    }
                }
                if !a.is_finite() {
                    a = 1e12;
                    b = 0.0;
                }
                best[i] = bi;
                best_t[i] = bt;
            }
            a_v[i] = a;
            b_v[i] = b;
            let v = a + b * y;
            (v - old).abs() / v.abs().max(1e-9)
        }};
    }
    // Policy evaluation: state i's value along its chosen move only (no other move scored; modified
    // policy iteration's cheap sweep). Returns the relative change.
    macro_rules! evaluate {
        ($i:expr) => {{
            let i: usize = $i;
            let bt = best_t[i];
            if kind[i] == 1 || bt == NO_T {
                0.0
            } else {
                let old = a_v[i] + b_v[i] * y;
                let (a, b) = if bt == RESTART_T {
                    (rcost[i], 1.0)
                } else if bt >= 0 {
                    normal_q!(i, bt as usize).unwrap_or((a_v[i], b_v[i]))
                } else {
                    bone_q!((-1 - bt) as usize)
                };
                a_v[i] = a;
                b_v[i] = b;
                let v = a + b * y;
                (v - old).abs() / v.abs().max(1e-9)
            }
        }};
    }
    macro_rules! update_y {
        () => {{
            let b = b_v[start];
            y = if b < 1.0 - 1e-12 { a_v[start] / (1.0 - b) } else { 1e12 };
        }};
    }
    let (mut passes, mut expanded_total) = (0u64, 0usize);
    let mut last_report: Option<Instant> = None;
    macro_rules! report {
        ($phase:expr, $delta:expr) => {{
            if last_report.is_none_or(|t| t.elapsed().as_millis() >= 150) {
                last_report = Some(Instant::now());
                progress(&Progress { phase: $phase, states: states.len(), expanded: expanded_total, entries: o_n.len() + r_n.len(), passes, sweeps, delta: $delta, estimate: (y < 1e11).then_some(y), ms: t0.elapsed().as_millis() as u64 });
            }
        }};
    }
    let mut after_settle = false;
    // WL_SOLVE_PROF=1: a time / work breakdown on stderr at the end; 2: also one line per full sweep.
    let prof: u8 = std::env::var("WL_SOLVE_PROF").ok().and_then(|v| v.parse().ok()).unwrap_or(0);
    let (mut pt_expand, mut pt_map, mut pt_full, mut pt_eval, mut pt_solve) = (0f64, 0f64, 0f64, 0f64, 0f64);
    // Settling knobs (env, for measurements; defaults = the normal method): WL_SOLVE_REPAIR=0 keeps
    // improper choices in the policy solve, WL_SOLVE_PI=0 solves only once ≤ 1% of choices changed
    // (with policy-only sweeps between), WL_SOLVE_SCC=0 solves the whole system by one BiCGSTAB,
    // WL_SOLVE_SCC_MAX / WL_SOLVE_DENSE = a large component's BiCGSTAB iterations / the largest
    // component solved densely.
    let repair = std::env::var("WL_SOLVE_REPAIR").map(|v| v != "0").unwrap_or(true);
    let pi_always = std::env::var("WL_SOLVE_PI").map(|v| v != "0").unwrap_or(true);
    let mut p_repairs = 0u64;
    let use_scc = std::env::var("WL_SOLVE_SCC").map(|v| v != "0").unwrap_or(true);
    let scc_max: usize = std::env::var("WL_SOLVE_SCC_MAX").ok().and_then(|v| v.parse().ok()).unwrap_or(1000);
    let dense_max: usize = std::env::var("WL_SOLVE_DENSE").ok().and_then(|v| v.parse().ok()).unwrap_or(300);
    let (mut p_rounds, mut p_solve_fail, mut p_its, mut p_its_max) = (0u64, 0u64, 0u64, 0usize);
    let mut p_round_log: Vec<String> = vec![];
    let mut evals: u64 = 0;
    let mut krylovs: u64 = 0;
    loop {
        if time_up(sweeps) {
            out_of_time = true;
            break;
        }
        // One pass over good play from the roots: expand what it reaches unexpanded.
        stamp += 1;
        let tp_map = Instant::now();
        let mut expanded_now = 0usize;
        let mut stack: Vec<usize> = roots.clone();
        let mut post: Vec<usize> = vec![];
        while let Some(i) = stack.pop() {
            while seen.len() < states.len() {
                seen.push(0);
            }
            if seen[i] == stamp {
                continue;
            }
            seen[i] = stamp;
            if !exp[i] {
                let te = Instant::now();
                expand!(i);
                pt_expand += te.elapsed().as_secs_f64();
                expanded_now += 1;
                expanded_total += 1;
                let _ = backup!(i);
                if expanded_now % 256 == 0 {
                    report!("mapping", None);
                }
                if expanded_now % 2048 == 0 && cancel() {
                    bail!("Stopped.");
                }
                continue;
            }
            post.push(i);
            let bt = best_t[i];
            if bt >= 0 {
                let t = bt as usize;
                for j in t_a[t]..t_z[t] {
                    stack.push(o_n[j] as usize);
                }
            } else if bt != NO_T && bt != RESTART_T {
                let t = (-1 - bt) as usize;
                for g in b_a[t]..b_z[t] {
                    for j in g_a[g]..g_z[g] {
                        stack.push(r_n[j] as usize);
                    }
                }
            }
        }
        for &i in post.iter().rev() {
            let _ = backup!(i);
        }
        update_y!();
        passes += 1;
        pt_map += tp_map.elapsed().as_secs_f64();
        report!("mapping", None);
        if expanded_now > 0 {
            after_settle = false;
        } else {
            // Nothing new on good play: done if the values had settled before this pass, else settle
            // every expanded state and look again.
            if after_settle {
                // Settled with the lazy moves left out: check each of them in every worked-out state
                // against the current values (states not worked out at their lower bounds, finished and
                // dead ones exactly), without storing them. One that beats a state's choice is switched
                // on there and the solve goes on; when none does, the values and plan are those of the
                // solve with every move (the fixpoint holds for all of them).
                let mut hits: Vec<(usize, u16)> = vec![];
                if lazy.iter().any(|&l| l) {
                    let tl = Instant::now();
                    let ex: Vec<usize> = (0..states.len()).filter(|&i| exp[i] && kind[i] == 0).collect();
                    // The largest value change since the last check (none yet: check everything). Every
                    // stored state is in the index, so the check sees its current value; a state stored
                    // since was seen as finished (0), dead (starting over) or at its bound; outcomes still
                    // not stored are finished, dead (moving with y) or at their bound (fixed).
                    let delta = if lazy_seen.is_empty() {
                        f64::INFINITY
                    } else {
                        let mut d = (y - lazy_y).abs();
                        for j in 0..states.len() {
                            let now = a_v[j] + b_v[j] * y;
                            let then = if j < lazy_seen.len() { lazy_seen[j] } else if is_goal(&md, &states[j]) { 0.0 } else if dead(&md, &states[j]) { rcost[j] + lazy_y } else { h(&md, &states[j]) };
                            d = d.max((now - then).abs());
                        }
                        d
                    };
                    lazy_margin.resize(states.len(), 0.0);
                    for &i in &ex {
                        if lazy_margin[i] > 2.0 * delta * (1.0 + 1e-9) + 1e-12 {
                            // Not checked: its margin may have shrunk by up to 2Δ (carried to the next check).
                            lazy_margin[i] -= 2.0 * delta * (1.0 + 1e-9);
                            continue;
                        }
                        let mut best_margin = f64::INFINITY;
                        let s = states[i].clone();
                        let v = a_v[i] + b_v[i] * y;
                        let on = enabled.get(&i).cloned().unwrap_or_default();
                        for (mi, mv) in moves.iter().enumerate() {
                            if !lazy[mi] || on.contains(&(mi as u16)) {
                                continue;
                            }
                            lazy_checked += 1;
                            let q = {
                                // A state's value by key: worked out or met (a lower bound), else finished
                                // (0), dead (starting over, exact) or the bound.
                                let val = |md: &Model, k: u128| -> f64 {
                                    if let Some(&j) = index.get(&k) {
                                        return a_v[j] + b_v[j] * y;
                                    }
                                    let st = unkey(md, k);
                                    if is_goal(md, &st) {
                                        0.0
                                    } else if dead(md, &st) {
                                        restart_cost(md, req, &st).0 + y
                                    } else {
                                        h(md, &st)
                                    }
                                };
                                if mv.kind == Kind::Desecrate {
                                    let Some(st) = bone_groups(&mut md, &s, mv) else { continue };
                                    let (mut q, mut tot) = (mv.cost, 0.0);
                                    for (xp, xbase, xside) in st {
                                        let Some(r) = reveal_dist(&mut md, &xbase, xside, bone_floor(mv), mv.lord.as_deref()) else { continue };
                                        let ent = reveal_keys(&md, &r);
                                        let vals: Vec<f64> = ent.iter().map(|e| val(&md, e.0)).collect();
                                        let qs: Vec<f64> = ent.iter().map(|e| e.1).collect();
                                        let ls: Vec<f64> = ent.iter().map(|e| e.2).collect();
                                        let (e, _, _) = keep_echo(&vals, &qs, r.lord.as_ref().map(|_| ls.as_slice()), mv.echoes);
                                        tot += xp;
                                        q += xp * e;
                                    }
                                    if tot <= 0.0 {
                                        continue;
                                    }
                                    mv.cost + (q - mv.cost) / tot
                                } else {
                                    let Some(d) = outcomes(&mut md, &s, mv) else { continue };
                                    let me = key_num(&md, &s);
                                    let (mut selfp, mut acc) = (0.0, mv.cost);
                                    for (st, p) in d {
                                        let k = key_num(&md, &st);
                                        if k == me {
                                            selfp += p;
                                        } else {
                                            acc += p * val(&md, k);
                                        }
                                    }
                                    if selfp >= 1.0 - 1e-12 {
                                        continue;
                                    }
                                    acc / (1.0 - selfp)
                                }
                            };
                            best_margin = best_margin.min(q - v);
                            if q < v - 1e-9 * v.abs().max(1e-9) {
                                hits.push((i, mi as u16));
                            }
                        }
                        lazy_margin[i] = best_margin;
                    }
                    lazy_seen = (0..states.len()).map(|j| a_v[j] + b_v[j] * y).collect();
                    lazy_y = y;
                    pt_lazy += tl.elapsed().as_secs_f64();
                }
                if hits.is_empty() {
                    break;
                }
                lazy_rounds += 1;
                lazy_on += hits.len();
                let mut touched: Vec<usize> = vec![];
                for (i, mi) in hits {
                    enabled.entry(i).or_default().push(mi);
                    if touched.last() != Some(&i) {
                        touched.push(i);
                    }
                }
                // Worked out again with the moves switched on (a new block of transitions; the old one
                // is left unused).
                for i in touched {
                    expand!(i);
                    let _ = backup!(i);
                }
                update_y!();
                after_settle = false;
                continue;
            }
            let ex: Vec<usize> = (0..states.len()).filter(|&i| exp[i]).collect();
            // The chosen moves' values over the expanded states as one linear system (`scc_solve`, or one
            // BiCGSTAB); false (values untouched) when it can't be solved. Choices that never leave a set
            // of states (infinite cost, a singular system: met mid-settling, when values below the truth
            // make a loop look cheap) are first replaced by starting over, a proper choice.
            macro_rules! policy_solve {
                () => {{
                    let tr = tr!();
                    let mut row_of = vec![u32::MAX; states.len()];
                    for (r, &i) in ex.iter().enumerate() {
                        row_of[i] = r as u32;
                    }
                    let (mut ptr, mut cols, mut ps) = (vec![0usize], vec![], vec![]);
                    let (mut ca, mut cb) = (Vec::with_capacity(ex.len()), Vec::with_capacity(ex.len()));
                    let (mut ord, mut rc, mut rp) = (vec![], vec![], vec![]);
                    for pass in 0..2 {
                        ptr.clear();
                        ptr.push(0);
                        cols.clear();
                        ps.clear();
                        ca.clear();
                        cb.clear();
                        for &i in &ex {
                            let (a, b) = policy_row(&tr, &a_v, &b_v, y, i, best_t[i], kind[i] == 1, rcost[i], &row_of, &mut ord, &mut scratch_v, &mut scratch_w, &mut rc, &mut rp);
                            cols.extend_from_slice(&rc);
                            ps.extend_from_slice(&rp);
                            ptr.push(cols.len());
                            ca.push(a);
                            cb.push(b);
                        }
                        if pass == 1 || !repair {
                            break;
                        }
                        // An improper choice: a set of states whose chosen moves never leave it (its
                        // values would be infinite, the system singular). Those states start over
                        // instead, a proper choice; the next full sweep improves on it.
                        let (comp, nc) = sccs(&ptr, &cols);
                        let mut open = vec![false; nc];
                        for r in 0..ex.len() {
                            let c = comp[r];
                            let inside: f64 = (ptr[r]..ptr[r + 1]).filter(|&k| comp[cols[k] as usize] == c).map(|k| ps[k]).sum();
                            if inside < 1.0 - 1e-9 {
                                open[c as usize] = true;
                            }
                        }
                        let mut fixed = 0usize;
                        for (r, &i) in ex.iter().enumerate() {
                            if !open[comp[r] as usize] && i != start && kind[i] != 1 {
                                best_t[i] = RESTART_T;
                                best[i] = -1;
                                fixed += 1;
                            }
                        }
                        p_repairs += fixed as u64;
                        if fixed == 0 {
                            break;
                        }
                    }
                    let mut xa: Vec<f64> = ex.iter().map(|&i| a_v[i]).collect();
                    let mut xb: Vec<f64> = ex.iter().map(|&i| b_v[i]).collect();
                    let (ia, ib) = if use_scc {
                        let (comp, nc) = sccs(&ptr, &cols);
                        let ia = scc_solve(&ptr, &cols, &ps, &comp, nc, &ca, &mut xa, 1e-12, scc_max, dense_max);
                        let ib = if ia.is_some() { scc_solve(&ptr, &cols, &ps, &comp, nc, &cb, &mut xb, 1e-12, scc_max, dense_max) } else { None };
                        (ia, ib)
                    } else {
                        let ia = bicgstab(&ptr, &cols, &ps, &ca, &mut xa, 1e-11, 500);
                        let ib = if ia.is_some() { bicgstab(&ptr, &cols, &ps, &cb, &mut xb, 1e-11, 500) } else { None };
                        (ia, ib)
                    };
                    let ok = ia.is_some() && ib.is_some();
                    if ok {
                        p_its += (ia.unwrap() + ib.unwrap()) as u64;
                        p_its_max = p_its_max.max(ia.unwrap()).max(ib.unwrap());
                    } else {
                        p_solve_fail += 1;
                    }
                    if prof >= 3 {
                        scc_report(&ptr, &cols, &ps);
                    }
                    if prof >= 2 {
                        eprintln!("  solve rows {} nnz {} its {:?} {:?}", ex.len(), cols.len(), ia, ib);
                    }
                    if ok {
                        krylovs += 1;
                        for (r, &i) in ex.iter().enumerate() {
                            a_v[i] = xa[r];
                            b_v[i] = xb[r];
                        }
                        update_y!();
                    }
                    ok
                }};
            }

            let mut settled = false;
            p_rounds += 1;
            let (r_full0, r_eval0, r_kry0, r_t0) = (sweeps, evals, krylovs, Instant::now());
            loop {
                if time_up(sweeps) {
                    out_of_time = true;
                    break;
                }
                sweeps += 1;
                let mut delta: f64 = 0.0;
                let mut changed = 0usize;
                let tf = Instant::now();
                for &i in ex.iter().rev() {
                    let was = best_t[i];
                    delta = delta.max(backup!(i));
                    changed += (best_t[i] != was) as usize;
                }
                let y0 = y;
                update_y!();
                delta = delta.max((y - y0).abs() / y.max(1e-9));
                pt_full += tf.elapsed().as_secs_f64();
                if prof >= 2 {
                    eprintln!("  full sweep {} delta {:.3e} changed {} y {:.6} B_start {:.9} {:.1} s", sweeps, delta, changed, y, b_v[start], t0.elapsed().as_secs_f64());
                }
                report!("planning", Some(delta));
                if delta < tol {
                    settled = true;
                    // The reported values exact for the final choices.
                    let ts = Instant::now();
                    policy_solve!();
                    pt_solve += ts.elapsed().as_secs_f64();
                    break;
                }
                // Modified policy iteration: the values flow along the moves just chosen in cheap
                // sweeps (one move per state instead of every move), until they settle for this
                // policy; the next full sweep may change the choices. Settled = a full sweep moves
                // nothing, so the answer is the same fixpoint.
                // After every full sweep the chosen moves' values are solved as one linear system
                // (BiCGSTAB; A and B, the cost and the restart share, with the same matrix): policy
                // iteration. Going component by component (strongly connected sets of states left
                // only rarely, which defeat one BiCGSTAB over everything and make Gauss-Seidel crawl)
                // with improper choices replaced by starting over, it succeeds on nearly every policy
                // (bow, four targets: 2.3 s against 58 s on cheap sweeps); the cheap sweeps are the
                // fallback. WL_SOLVE_PI=0 solves only once under 1% of the choices changed (near-ties
                // keep flipping to the end; six-target wand: 1% 57 s, 5% 67 s, every sweep 93 s,
                // none 155 s).
                let ts = Instant::now();
                let solved = (pi_always || changed <= ex.len() / 100 + 20) && policy_solve!();
                pt_solve += ts.elapsed().as_secs_f64();
                let tv = Instant::now();
                let ev0 = evals;
                let mut dlast = 0.0;
                for _ in 0..if solved { 0 } else { EVAL_SWEEPS } {
                    if time_up(sweeps) {
                        break;
                    }
                    evals += 1;
                    let mut d: f64 = 0.0;
                    for &i in ex.iter().rev() {
                        d = d.max(evaluate!(i));
                    }
                    let y0 = y;
                    update_y!();
                    d = d.max((y - y0).abs() / y.max(1e-9));
                    dlast = d;
                    if d < tol * 0.5 {
                        break;
                    }
                }
                pt_eval += tv.elapsed().as_secs_f64();
                if prof >= 2 && evals > ev0 {
                    eprintln!("    {} policy-only sweeps, last delta {:.3e}", evals - ev0, dlast);
                }
            }
            p_round_log.push(format!("round {} after pass {}: {} expanded, {} full + {} policy-only + {} solves, {:.1} s", p_rounds, passes, ex.len(), sweeps - r_full0, evals - r_eval0, krylovs - r_kry0, r_t0.elapsed().as_secs_f64()));
            if !settled {
                break;
            }
            after_settle = true;
        }
        if cancel() {
            bail!("Stopped.");
        }
    }
    if prof >= 1 {
        let ne = exp.iter().filter(|&&e| e).count();
        let (nt, nb, ng, nr) = (t_mi.len(), b_mi.len(), g_p.len(), r_n.len());
        eprintln!("PROF total {:.1} s · mapping passes {} {:.1} s (expand {:.1} s) · settle rounds {} · full sweeps {} {:.1} s · policy-only {} {:.1} s · solves {} ok {} failed, {} its (max {}) {:.1} s · rows repaired {}", t0.elapsed().as_secs_f64(), passes, pt_map, pt_expand, p_rounds, sweeps, pt_full, evals, pt_eval, krylovs, p_solve_fail, p_its, p_its_max, pt_solve, p_repairs);
        eprintln!("PROF in expansion: outcomes {:.1} s · lazy moves: {} rounds, {} switched on, {} checked, {:.1} s", pt_out, lazy_rounds, lazy_on, lazy_checked, pt_lazy);
        eprintln!("PROF outcomes by kind (s / outcomes): {}", (0..16).filter(|&k| pt_kind[k] > 0.05).map(|k| format!("{k}: {:.1} / {}", pt_kind[k], pt_kn[k])).collect::<Vec<_>>().join(" · "));
        eprintln!("PROF states {} expanded {} · normal moves {} ({:.1}/state) entries {} ({:.1}/move) · bone moves {} ({:.1}/state) groups {} reveal entries {} ({:.1}/group)", states.len(), ne, nt, nt as f64 / ne as f64, o_n.len(), o_n.len() as f64 / nt.max(1) as f64, nb, nb as f64 / ne as f64, ng, nr, nr as f64 / ng.max(1) as f64);
        for l in &p_round_log {
            eprintln!("PROF {l}");
        }
    }
    if std::env::var("WL_SOLVE_STATS").is_ok() {
        // WL_SOLVE_STATS=1: where the states and entries go (a measurement, not part of the solve).
        let n = states.len();
        let term: Vec<u8> = (0..n).map(|i| if is_goal(&md, &states[i]) { 1 } else if dead(&md, &states[i]) { 2 } else { 0 }).collect();
        let ne = exp.iter().filter(|&&e| e).count();
        let open_unexp = (0..n).filter(|&i| !exp[i] && term[i] == 0).count();
        let mut seen2 = vec![false; n];
        let mut st: Vec<usize> = roots.clone();
        st.push(start);
        let mut reach = 0usize;
        while let Some(i) = st.pop() {
            if seen2[i] {
                continue;
            }
            seen2[i] = true;
            reach += 1;
            if !exp[i] {
                continue;
            }
            let bt = best_t[i];
            if bt >= 0 {
                st.extend((t_a[bt as usize]..t_z[bt as usize]).map(|j| o_n[j] as usize));
            } else if bt != NO_T && bt != RESTART_T {
                let t = (-1 - bt) as usize;
                for g in b_a[t]..b_z[t] {
                    st.extend((g_a[g]..g_z[g]).map(|j| r_n[j] as usize));
                }
            }
        }
        // Expanded open states whose choice is starting over, and their entries (a bound showing that
        // restart wins would leave them unexpanded).
        let (mut rs, mut rs_e) = (0usize, 0usize);
        for i in 0..n {
            if exp[i] && term[i] == 0 && best_t[i] == RESTART_T && p_t.len() > i {
                rs += 1;
                rs_e += (p_f[i]..p_t[i]).map(|t| t_z[t] - t_a[t]).sum::<usize>();
                rs_e += (b_f[i]..b_t[i]).map(|t| (b_a[t]..b_z[t]).map(|g| g_z[g] - g_a[g]).sum::<usize>()).sum::<usize>();
            }
        }
        let mut vals: Vec<i64> = (0..n).filter(|&i| exp[i] && term[i] == 0).map(|i| ((a_v[i] + b_v[i] * y).ln() * 1e9).round() as i64).collect();
        vals.sort_unstable();
        vals.dedup();
        let mut nob: HashSet<u128> = HashSet::new();
        for s in &states {
            let mut x = s.clone();
            for m in &mut x.mods {
                if m.k != K_OK && m.fl & FR == 0 {
                    m.band = 0;
                }
            }
            nob.insert(key_num(&md, &x));
        }
        eprintln!("STATS states {n} (finished {}, dead {}) expanded {ne} · unexpanded open {open_unexp} · reached by the final policy {reach}", term.iter().filter(|&&t| t == 1).count(), term.iter().filter(|&&t| t == 2).count());
        eprintln!("STATS expanded open states choosing start over {rs} ({rs_e} of {} entries)", o_n.len() + r_n.len());
        eprintln!("STATS distinct values among expanded open states: {} · keys with unwanted mods' bands dropped: {}", vals.len(), nob.len());
        // Per kind of move (orb tier, omen, bone): states it's offered in, entries it stores, states it's
        // chosen in (and in states the final plan reaches), and states it's within 1% / 10% of the best.
        let class = |mv: &Move| -> String {
            match mv.kind {
                Kind::Desecrate => format!("Bone t{}{}{}{}", mv.arg, if mv.lord.is_some() { " +lord" } else { "" }, if mv.echoes.is_some() { " +echoes" } else { "" }, if mv.fracture { " +fracture" } else { "" }),
                Kind::Essence => "Essence".into(),
                k => format!("{:?} t{} {:?}{}", k, mv.tier, mv.omen, if mv.arg > 0 && k == Kind::Chaos { " pick" } else { "" }),
            }
        };
        let mut by: HashMap<String, [f64; 6]> = HashMap::new();
        for i in 0..n {
            if !exp[i] || term[i] != 0 || p_t.len() <= i {
                continue;
            }
            let v = a_v[i] + b_v[i] * y;
            for t in p_f[i]..p_t[i] {
                let e = by.entry(class(&moves[t_mi[t] as usize])).or_default();
                e[0] += 1.0;
                e[1] += (t_z[t] - t_a[t]) as f64;
                if best_t[i] == t as i64 {
                    e[2] += 1.0;
                    if seen2[i] {
                        e[3] += 1.0;
                    }
                }
                if let Some((qa, qb)) = normal_q!(i, t) {
                    let q = qa + qb * y;
                    e[4] += (q <= v * 1.01) as u8 as f64;
                    e[5] += (q <= v * 1.10) as u8 as f64;
                }
            }
            for t in b_f[i]..b_t[i] {
                let e = by.entry(class(&moves[b_mi[t] as usize])).or_default();
                e[0] += 1.0;
                e[1] += (b_a[t]..b_z[t]).map(|g| g_z[g] - g_a[g]).sum::<usize>() as f64;
                if best_t[i] == -1 - t as i64 {
                    e[2] += 1.0;
                    if seen2[i] {
                        e[3] += 1.0;
                    }
                }
                let (qa, qb) = bone_q!(t);
                let q = qa + qb * y;
                e[4] += (q <= v * 1.01) as u8 as f64;
                e[5] += (q <= v * 1.10) as u8 as f64;
            }
        }
        let mut rows: Vec<(String, [f64; 6])> = by.into_iter().collect();
        rows.sort_by(|a, b| b.1[1].total_cmp(&a.1[1]));
        eprintln!("STATS moves: class · offered · entries · chosen (on the final plan's path) · within 1% / 10% of the best");
        for (c, e) in rows.iter().take(40) {
            eprintln!("STATS   {c:<44} {:>8} {:>10} {:>7} ({:>6}) {:>7} / {:>7}", e[0], e[1], e[2], e[3], e[4], e[5]);
        }
    }
    let n = states.len();
    let v: Vec<f64> = (0..n).map(|i| if exp[i] { a_v[i] + b_v[i] * y } else { f64::NAN }).collect();
    let best_out: Vec<i16> = (0..n).map(|i| if exp[i] { best[i] } else { -3 }).collect();
    let start = index[&key_num(&md, &fresh())] as usize;
    let index = KeyIndex::from_pairs(index.into_iter().map(|(k, j)| (k, j as u32)).collect());
    let out = Out {
        id: 0,
        start_value: v[start].is_finite().then_some(v[start]).filter(|&x| x < 1e11),
        converged: !out_of_time,
        sweeps,
        evals,
        krylovs,
        ms: t0.elapsed().as_millis() as u64,
        expanded: exp.iter().filter(|&&e| e).count(),
        states: n,
        moves: moves.iter().map(|m| move_out(&md, m)).collect(),
        unpriced,
        merged: md.sym.clone(),
        level_edges: None,
        lazy: false,
    };
    Ok((out, (index, v, best_out)))
}

// ------------------------------------------------------------------ kept solves and queries

/// A finished solve: the pool and request (to rebuild the model) and each state's value and best
/// move by key (NaN / -3 = not worked out; best -1 = start over).
/// A kept solve's state keys → their position in `v` / `best`: sorted keys and positions, 20 bytes a
/// state (a SipHash map of u128 → u32 takes ~36 with its padding and spare room, up to ~100 MB per
/// 3M-state solve × `KEEP`). Looked up by binary search.
pub struct KeyIndex {
    keys: Vec<u128>,
    pos: Vec<u32>,
}
impl KeyIndex {
    /// From (key, position) pairs; a key listed twice keeps its first position.
    fn from_pairs(mut v: Vec<(u128, u32)>) -> Self {
        v.sort_by_key(|e| e.0);
        v.dedup_by_key(|e| e.0);
        let pos = v.iter().map(|e| e.1).collect();
        let keys = v.into_iter().map(|e| e.0).collect();
        KeyIndex { keys, pos }
    }
    fn get(&self, k: &u128) -> Option<&u32> {
        self.keys.binary_search(k).ok().map(|i| &self.pos[i])
    }
    fn keys(&self) -> impl Iterator<Item = &u128> {
        self.keys.iter()
    }
}
impl std::ops::Index<&u128> for KeyIndex {
    type Output = u32;
    fn index(&self, k: &u128) -> &u32 {
        self.get(k).expect("state in the index")
    }
}
impl<'a> IntoIterator for &'a KeyIndex {
    type Item = (&'a u128, &'a u32);
    type IntoIter = std::iter::Zip<std::slice::Iter<'a, u128>, std::slice::Iter<'a, u32>>;
    fn into_iter(self) -> Self::IntoIter {
        self.keys.iter().zip(self.pos.iter())
    }
}
pub struct Solved {
    pool: Pool,
    req: Req,
    index: KeyIndex,
    v: Vec<f64>,
    best: Vec<i16>,
}
impl Solved {
    fn val(&self, k: u128) -> Option<f64> {
        self.index.get(&k).map(|&j| self.v[j as usize]).filter(|v| v.is_finite())
    }
    fn best_of(&self, k: u128) -> Option<i16> {
        self.index.get(&k).map(|&j| self.best[j as usize])
    }
}
static STORE: std::sync::Mutex<Vec<(u64, std::sync::Arc<Solved>)>> = std::sync::Mutex::new(Vec::new());
static NEXT_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
/// The last solves kept (the Solver tab and the Craft tab's panel each hold one, saved ones opened
/// take one each; the tests run in parallel). Values and best moves only: ~30 MB at 632k states.
// Tests run in parallel and share the store: more slots there, so none is evicted mid-test.
const KEEP: usize = if cfg!(test) { 64 } else { 8 };
fn store(s: Solved) -> u64 {
    let id = NEXT_ID.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let mut st = STORE.lock().unwrap();
    st.push((id, std::sync::Arc::new(s)));
    while st.len() > KEEP {
        st.remove(0);
    }
    id
}
/// A kept solve written to a file: "WLSOLVE2", the pool and request as JSON (length first), then
/// per state its key, value and best move (26 bytes each). Temp file + rename. "WLSOLVE1" = the same
/// layout without Whittling's level bands, read only for solves without Whittling.
pub fn write_kept(id: u64, path: &std::path::Path) -> Result<()> {
    use std::io::Write;
    let sv = kept(id)?;
    let head = serde_json::to_vec(&serde_json::json!({"pool": &sv.pool, "req": &sv.req}))?;
    let mut keys = vec![0u128; sv.v.len()];
    for (&k, &j) in &sv.index {
        keys[j as usize] = k;
    }
    let tmp = path.with_extension("tmp");
    {
        let mut w = std::io::BufWriter::new(std::fs::File::create(&tmp)?);
        w.write_all(b"WLSOLVE2")?;
        w.write_all(&(head.len() as u32).to_le_bytes())?;
        w.write_all(&head)?;
        w.write_all(&(keys.len() as u32).to_le_bytes())?;
        for (j, k) in keys.iter().enumerate() {
            w.write_all(&k.to_le_bytes())?;
            w.write_all(&sv.v[j].to_le_bytes())?;
            w.write_all(&sv.best[j].to_le_bytes())?;
        }
        w.flush()?;
    }
    std::fs::rename(&tmp, path)?;
    Ok(())
}
/// A solve written by `write_kept`, kept again under a new id.
pub fn read_kept(path: &std::path::Path) -> Result<u64> {
    let b = std::fs::read(path)?;
    let bad = || anyhow::anyhow!("{} isn't a saved solve", path.display());
    if b.len() < 16 || (&b[..8] != b"WLSOLVE1" && &b[..8] != b"WLSOLVE2") {
        return Err(bad());
    }
    let u32_at = |o: usize| -> Result<usize> { Ok(u32::from_le_bytes(b.get(o..o + 4).ok_or_else(bad)?.try_into()?) as usize) };
    let hl = u32_at(8)?;
    #[derive(Deserialize)]
    struct Head {
        pool: Pool,
        req: Req,
    }
    let head: Head = serde_json::from_slice(b.get(12..12 + hl).ok_or_else(bad)?)?;
    let r = &head.req;
    if &b[..8] == b"WLSOLVE1" && r.allow.whittling && !r.whittle_floor && r.prices.contains_key("Omen of Whittling") && r.prices.contains_key("Chaos Orb") {
        bail!("This solve was saved before Whittling's model changed: re-solve it (\"Re-solve at today's prices\").");
    }
    let n = u32_at(12 + hl)?;
    let mut o = 16 + hl;
    if b.len() != o + 26 * n {
        return Err(bad());
    }
    let (mut keys, mut v, mut best) = (Vec::with_capacity(n), Vec::with_capacity(n), Vec::with_capacity(n));
    for _ in 0..n {
        keys.push(u128::from_le_bytes(b[o..o + 16].try_into()?));
        v.push(f64::from_le_bytes(b[o + 16..o + 24].try_into()?));
        best.push(i16::from_le_bytes(b[o + 24..o + 26].try_into()?));
        o += 26;
    }
    // A base that holds fewer mods while magic ("-N … allowed"): files from older versions gave magic
    // items 1 + 1 there, so their plan rolls mods the game doesn't (refused below).
    let md = build(&head.pool, &head.req)?;
    // Keyed again as this version keys states (older files kept finished and dead items apart; a
    // merged state's values were equal already), so older files answer the same.
    let index = KeyIndex::from_pairs(keys.iter().enumerate().map(|(j, &k)| (key_num(&md, &unkey(&md, k)), j as u32)).collect());
    if md.mlim != [1, 1] && index.keys().any(|&k| {
        let s = unkey(&md, k);
        s.r == 1 && (count(&s, 0) > md.mlim[0] || count(&s, 1) > md.mlim[1])
    }) {
        bail!("This solve was saved before magic items on this base stopped holding mods the base doesn't allow: re-solve it (\"Re-solve at today's prices\").");
    }
    Ok(store(Solved { pool: head.pool, req: head.req, index, v, best }))
}
fn kept(id: u64) -> Result<std::sync::Arc<Solved>> {
    STORE.lock().unwrap().iter().find(|(i, _)| *i == id).map(|(_, s)| s.clone()).ok_or_else(|| anyhow::anyhow!("That solve is no longer kept: solve again."))
}

/// The emulator's step for a move (src/craftSim.ts `Step`).
fn move_out(md: &Model, mv: &Move) -> MoveOut {
    use serde_json::json;
    let mut step = match mv.kind {
        Kind::Transmute => json!({"kind": "transmute", "tier": mv.tier}),
        Kind::Augment => json!({"kind": "augment", "tier": mv.tier}),
        Kind::Regal => json!({"kind": "regal", "tier": mv.tier}),
        Kind::Exalt => json!({"kind": "exalt", "tier": mv.tier}),
        Kind::Chaos if mv.omen == Omen::Whittling && mv.arg > 0 => json!({"kind": "chaos", "tier": mv.tier, "floorPick": mv.arg - 1}),
        Kind::Chaos => json!({"kind": "chaos", "tier": mv.tier}),
        Kind::Alchemy => json!({"kind": "alchemy"}),
        Kind::Annul => json!({"kind": "annul"}),
        Kind::Essence => json!({"kind": "essence", "essence": md.essences[mv.arg].name}),
        Kind::Fracture => json!({"kind": "fracture"}),
        Kind::Desecrate => json!({"kind": "desecrate", "bone": format!("{} {}", BONE_TIERS[mv.arg], md.bone.unwrap_or("Collarbone"))}),
        Kind::Astrid => json!({"kind": "astrid"}),
        Kind::Catalyst => json!({"kind": "catalyst", "catalyst": md.qgoal.as_ref().map(|g| g.0.clone()).unwrap_or_default(), "n": mv.items.len()}),
    };
    let omen = match mv.omen {
        Omen::None => None,
        Omen::Sin => Some("sinistral"),
        Omen::Dex => Some("dextral"),
        Omen::Greater => Some("greater"),
        Omen::Whittling => Some("whittling"),
        Omen::Light => Some("light"),
    };
    if let Some(o) = omen {
        step["omen"] = json!(o);
    }
    MoveOut { label: mv.label.clone(), cost: mv.price, clicks: mv.clicks, echoes_q: mv.echoes, step, lord: mv.lord.clone(), echoes: mv.echo_price, fracture: mv.fracture, items: mv.items.clone() }
}

/// An item as the emulator holds it (src/craftSim.ts `Item`; other fields are ignored).
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PlanMod {
    pub text: String,
    pub affix: String,
    pub tier: u32,
    pub level: i32,
    #[serde(default)]
    pub families: Vec<String>,
    #[serde(default)]
    pub fractured: bool,
    #[serde(default)]
    pub desecrated: bool,
    #[serde(default)]
    pub crafted: bool,
    #[serde(default)]
    pub unrevealed: bool,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PlanItem {
    pub rarity: u8,
    pub ilvl: u32,
    #[serde(default)]
    pub corrupted: bool,
    #[serde(default)]
    pub sanctified: bool,
    #[serde(default, rename = "craftedLimit")]
    pub crafted_limit: Option<u32>,
    pub mods: Vec<PlanMod>,
    /// For a pending reveal: the lord omen the bone carried.
    #[serde(default)]
    pub lord: Option<String>,
    /// Catalyst quality (rings / amulets).
    #[serde(default)]
    pub catalyst: Option<PlanCatalyst>,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PlanCatalyst {
    pub name: String,
    pub quality: u32,
}
#[derive(Clone, Debug, Default, Deserialize)]
pub struct Query {
    /// Items to answer about (the emulator check's batches, reveal options as revealed items).
    #[serde(default)]
    pub items: Vec<PlanItem>,
    /// The route from an item (or a new base).
    #[serde(default)]
    pub route: Option<RouteQ>,
    /// Every move from this item with its expected cost.
    #[serde(default)]
    pub choices: Option<PlanItem>,
    /// The playbook from an item (or a new base): every situation, its move and how often.
    #[serde(default)]
    pub playbook: Option<RouteQ>,
}
#[derive(Clone, Debug, Default, Deserialize)]
pub struct RouteQ {
    #[serde(default)]
    pub from: Option<PlanItem>,
    #[serde(default)]
    pub max: Option<usize>,
}
#[derive(Clone, Debug, Serialize)]
pub struct Pending {
    pub side: &'static str,
    pub floor: i32,
}
#[derive(Clone, Debug, Default, Serialize)]
pub struct Answer {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Expected divine to finish (None: off what the solve worked out).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub v: Option<f64>,
    /// The best move's index; -1 = start over; -3 = not worked out.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub best: Option<i16>,
    pub goal: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// The item as the milestones' decision tables name it, and its milestone.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pattern: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stage: Option<String>,
    /// The targets on the item at a wanted tier (fractured or not), by short name, sorted: what the
    /// guided emulator's "play on" watches for a target landing (crafts that never fracture are one stage).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub held: Vec<String>,
    /// A bone's mod waiting to be revealed: its side and floor, and `e0` = the expected value of a
    /// fresh three (what Omen of Abyssal Echoes compares with).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending: Option<Pending>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub e0: Option<f64>,
    /// Divine starting over from this item gets back by selling it (`Req::salvage`), or by taking
    /// Astrid's Creativity out with an Orb of Extraction (`extract`; net of the Orb).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub salvage: Option<f64>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub extract: bool,
}
/// Another move from the same item and its expected cost to finish (why the chosen one won).
#[derive(Clone, Debug, Serialize)]
pub struct Alt {
    pub label: String,
    pub q: f64,
    pub bound: bool,
}
/// Where the move can land, grouped by what to do next.
#[derive(Clone, Debug, Serialize)]
pub struct Outcome {
    /// "forward" (less left to pay), "done", "same" (nothing changed: the move again), "no closer"
    /// (as much or more left to pay: carry on), "bricked" (recovering beats rolling on: annul back
    /// down or start over).
    pub kind: &'static str,
    /// The best move from there ("Done", "Start over on a new base").
    pub then: String,
    pub p: f64,
    /// Expected divine to finish from there (the range over the states in the group).
    pub lo: f64,
    pub hi: f64,
    /// The likeliest states in the group, and how many others.
    pub states: Vec<String>,
    pub more: usize,
}
#[derive(Clone, Debug, Serialize)]
pub struct RouteRow {
    pub state: String,
    /// Expected divine to finish from this item, playing the best move after every roll.
    pub value: f64,
    #[serde(rename = "move")]
    pub mv: String,
    pub cost: f64,
    /// The chosen move's expected cost to finish (its own cost included; = `value`).
    pub q: f64,
    pub alts: Vec<Alt>,
    /// A new base and everything after it (its price included).
    pub fresh: Option<f64>,
    /// The chance the move leaves the item with a lower expected cost to finish.
    pub forward: f64,
    pub outcomes: Vec<Outcome>,
    /// The item's step in the plan in steps (`PlanStep::label`): the Steps view shows the row under it.
    pub step: String,
}
#[derive(Clone, Debug, Serialize)]
pub struct Choice {
    pub label: String,
    /// The move's index; -1 = start over (on a new base, or another starting item: `restartPrice`).
    #[serde(rename = "move")]
    pub mv: i16,
    /// Expected divine to finish after taking it (its own cost included).
    pub q: f64,
    pub cost: f64,
    /// Some outcome wasn't worked out: `q` is a lower bound.
    pub bound: bool,
}
#[derive(Clone, Debug, Default, Serialize)]
pub struct QueryOut {
    pub answers: Vec<Answer>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub route: Option<Vec<RouteRow>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub choices: Option<Vec<Choice>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub playbook: Option<Playbook>,
}

/// A state from its numeric key (`key_num`: rarity, count, `stride`-bit codes, quality bits).
fn unkey(md: &Model, k: u128) -> St {
    let r = (k & 3) as u8;
    let n = ((k >> 2) & 7) as usize;
    let (w, q) = (md.stride as usize, md.qsh);
    St { r, mods: (0..n).map(|j| unpack(md, ((k >> (5 + w * j)) & ((1u128 << w) - 1)) as u32)).collect(), q: ((k >> q) & 3) as u8, mq: (k >> (q + 2)) & 1 == 1, ast: (k >> (q + 3)) & 1 == 1 }
}

/// The emulator's item as a state (and its pending reveal: side, floor), or why it can't be.
fn classify(md: &Model, req: &Req, it: &PlanItem) -> std::result::Result<(St, Option<(u8, i32)>), String> {
    if it.corrupted || it.sanctified {
        return Err("The item is corrupted or sanctified.".into());
    }
    if it.ilvl != md.ilvl {
        return Err(format!("The solve is for item level {}; this item is {}.", md.ilvl, it.ilvl));
    }
    if it.crafted_limit.unwrap_or(1) > 2 {
        return Err("More than two crafted mods (one Astrid's Creativity) isn't modelled.".into());
    }
    if it.mods.iter().any(|m| m.families.iter().any(|f| f == "EssenceAbyss")) {
        return Err("The Abyss mark isn't modelled.".into());
    }
    let tix = |m: &PlanMod| req.targets.iter().position(|x| x.text == m.text && x.affix == m.affix);
    let mut mods = vec![];
    let mut pending = None;
    for m in &it.mods {
        let side = if m.affix == "prefix" { 0 } else { 1 };
        if m.unrevealed {
            if pending.is_some() {
                return Err("More than one unrevealed mod isn't modelled.".into());
            }
            pending = Some((side, m.level));
            continue;
        }
        let band = if m.fractured { 0 } else { band_of(md, m.level) };
        let fl = if m.fractured { FR } else { 0 } | if m.desecrated { DES } else { 0 } | if m.crafted { CR } else { 0 };
        if let Some(ti) = tix(m) {
            let ok = m.tier <= req.targets[ti].max_tier;
            mods.push(Mod { k: if ok { K_OK } else { K_BLK }, i: ti as i8, side, band: if ok { 0 } else { band }, fl });
            continue;
        }
        if let Some(bi) = md.t.iter().position(|t| m.families.iter().any(|f| t.families.contains(f))) {
            mods.push(Mod { k: K_BLK, i: bi as i8, side, band, fl });
            continue;
        }
        // A fractured filler: the filler essence group it's in (that essence can't apply again).
        let g = if m.fractured && !m.crafted { md.egroups.iter().position(|fs| m.families.iter().any(|f| fs.contains(f))).map(|g| g as i8).unwrap_or(-1) } else { -1 };
        mods.push(Mod { k: K_F, i: g, side, band, fl });
    }
    for i in 0..md.k {
        if mods.iter().filter(|m| m.k != K_F && m.i as usize == i).count() > 1 {
            return Err("Two mods in one target's group isn't modelled.".into());
        }
    }
    // Quality toward the goal: reached, at the default cap (20%), else none; partial quality rounds down.
    let q = match (&md.qgoal, &it.catalyst) {
        (Some((name, min)), Some(c)) if &c.name == name => {
            if c.quality >= *min {
                2
            } else if c.quality >= 20 {
                1
            } else {
                0
            }
        }
        _ => 0,
    };
    let mq = it.mods.iter().any(|m| m.text == MAX_QUALITY);
    let s = St { r: it.rarity, mods, q, mq, ast: it.crafted_limit.unwrap_or(1) >= 2 };
    if count(&s, 0) > limit_of(md, s.r, 0) || count(&s, 1) > limit_of(md, s.r, 1) {
        return Err("The item has more mods than the solver's model allows.".into());
    }
    Ok((s, pending))
}

/// `keep` with Omen of Abyssal Echoes: thrown back once when the best is worse than `echo` (a click) plus
/// a fresh three. Returns the expected value, the weight of each outcome and the chance it's thrown back.
fn keep_echo(vals: &[f64], q: &[f64], lq: Option<&[f64]>, echo: Option<f64>) -> (f64, Vec<f64>, f64) {
    let (mut order, mut w) = (vec![], vec![]);
    let e0 = keep(vals, q, lq, &mut order, &mut w);
    let Some(echo) = echo else { return (e0, w, 0.0) };
    let thr = echo + e0;
    let (mut e, mut pr) = (0.0, 0.0);
    let mut out = vec![0.0; vals.len()];
    for j in 0..vals.len() {
        if vals[j] <= thr {
            e += vals[j] * w[j];
            out[j] += w[j];
        } else {
            pr += w[j];
        }
    }
    e += pr * thr;
    for j in 0..vals.len() {
        out[j] += pr * w[j];
    }
    (e, out, pr)
}

/// A reveal's outcomes merged by key: (key, chance, chance as the lord omen's option).
fn reveal_keys(md: &Model, r: &Reveal) -> Vec<(u128, f64, f64)> {
    let mut ent: Vec<(u128, f64, f64)> = vec![];
    let mut at: HashMap<u128, usize> = HashMap::new();
    let mut put = |k: u128, a: f64, b: f64| {
        let j = *at.entry(k).or_insert_with(|| {
            ent.push((k, 0.0, 0.0));
            ent.len() - 1
        });
        ent[j].1 += a;
        ent[j].2 += b;
    };
    for (y, p) in &r.out {
        put(key_num(md, y), *p, 0.0);
    }
    if let Some(l) = &r.lord {
        for (y, p) in l {
            put(key_num(md, y), 0.0, *p);
        }
    }
    ent
}

/// Where a move takes a state (a bone's reveal: what the best pick keeps), its expected cost to
/// finish, whether an outcome wasn't worked out (valued at 0, so a lower bound) and Abyssal Echoes'
/// throw-backs per use.
fn move_dist(md: &mut Model, sv: &Solved, s: &St, mv: &Move) -> Option<(Vec<(u128, f64)>, f64, bool, f64)> {
    let key = key_num(md, s);
    let mut bound = false;
    let mut val = |k: u128| match sv.val(k) {
        Some(v) => v,
        None => {
            bound = true;
            0.0
        }
    };
    if mv.kind == Kind::Desecrate {
        let st = bone_groups(md, s, mv)?;
        let mut dist: Vec<(u128, f64)> = vec![];
        let (mut q, mut tot, mut thrown) = (mv.cost, 0.0, 0.0);
        for (xp, xbase, xside) in st {
            let Some(r) = reveal_dist(md, &xbase, xside, bone_floor(mv), mv.lord.as_deref()) else { continue };
            tot += xp;
            let ent = reveal_keys(md, &r);
            let vals: Vec<f64> = ent.iter().map(|e| val(e.0)).collect();
            let qs: Vec<f64> = ent.iter().map(|e| e.1).collect();
            let ls: Vec<f64> = ent.iter().map(|e| e.2).collect();
            let (e, w, pr) = keep_echo(&vals, &qs, r.lord.as_ref().map(|_| ls.as_slice()), mv.echoes);
            q += xp * e;
            thrown += xp * pr;
            for (j, en) in ent.iter().enumerate() {
                match dist.iter_mut().find(|d| d.0 == en.0) {
                    Some(d) => d.1 += xp * w[j],
                    None => dist.push((en.0, xp * w[j])),
                }
            }
        }
        if tot == 0.0 {
            return None;
        }
        return Some((dist, mv.cost + (q - mv.cost) / tot, bound, thrown / tot));
    }
    let d = outcomes(md, s, mv)?;
    let (mut selfp, mut acc) = (0.0, mv.cost);
    let mut dist = vec![];
    for (y, p) in d {
        let k = key_num(md, &y);
        dist.push((k, p));
        if k == key {
            selfp += p;
        } else {
            acc += p * val(k);
        }
    }
    if selfp >= 1.0 - 1e-12 {
        return None;
    }
    Some((dist, acc / (1.0 - selfp), bound, 0.0))
}

fn short_text(t: &str) -> String {
    let t = t.strip_prefix('+').unwrap_or(t);
    let t = t.strip_prefix("#%").or_else(|| t.strip_prefix('#')).unwrap_or(t);
    let t = t.strip_prefix(' ').unwrap_or(t);
    let t = t.strip_prefix("to ").unwrap_or(t);
    t.replace("#%", "#")
}
/// A group's members by name, words they share at the start and end said once ("Fire / Cold /
/// Lightning Resistance", "Adds # to # Cold / Lightning Damage to Attacks").
fn group_name(req: &Req, ms: &[usize]) -> String {
    let names: Vec<Vec<String>> = ms.iter().map(|&i| short_text(&req.targets[i].text).split(' ').map(String::from).collect()).collect();
    let shortest = names.iter().map(|n| n.len()).min().unwrap_or(0);
    let same = |f: &dyn Fn(&Vec<String>) -> &String| names.iter().all(|n| f(n) == f(&names[0]));
    let mut pre = 0;
    while pre < shortest && same(&|n: &Vec<String>| &n[pre]) {
        pre += 1;
    }
    let mut suf = 0;
    while suf < shortest - pre && same(&|n: &Vec<String>| &n[n.len() - 1 - suf]) {
        suf += 1;
    }
    if pre + suf == shortest {
        return names.iter().map(|n| n.join(" ")).collect::<Vec<_>>().join(" / ");
    }
    let mid: Vec<String> = names.iter().map(|n| n[pre..n.len() - suf].join(" ")).collect();
    let mut parts: Vec<String> = vec![];
    if pre > 0 {
        parts.push(names[0][..pre].join(" "));
    }
    parts.push(mid.join(" / "));
    if suf > 0 {
        parts.push(names[0][names[0].len() - suf..].join(" "));
    }
    parts.join(" ")
}
/// Each "at least N of these" group (two or more members) with a member on the item, as "2 of Fire /
/// Cold / Lightning Resistance: 1 ✓" (the members' own parts follow).
fn group_parts(req: &Req, s: &St) -> Vec<String> {
    let Ok(gs) = goal_groups(req) else { return vec![] };
    gs.iter()
        .filter(|(ms, _)| ms.len() > 1 && ms.iter().any(|&i| present(s, i)))
        .map(|(ms, need)| format!("{} of {}: {} ✓", need, group_name(req, ms), ms.iter().filter(|&&i| has_ok(s, i)).count()))
        .collect()
}
/// "Rare · Life ✓ (fractured) · Fire Resistance slot taken · 2 other suffixes (1 desecrated)"
fn state_label(md: &Model, req: &Req, s: &St) -> String {
    if s.r == 0 {
        return "a new base".into();
    }
    let flags = |m: &Mod| [(FR, "fractured"), (DES, "desecrated"), (CR, "crafted")].iter().filter(|(f, _)| m.fl & f != 0).map(|(_, n)| *n).collect::<Vec<_>>().join(", ");
    let mut parts = vec![if s.r == 1 { "Magic".to_string() } else { "Rare".to_string() }];
    parts.extend(group_parts(req, s));
    for m in s.mods.iter().filter(|m| m.k != K_F) {
        let f = flags(m);
        parts.push(format!("{} {}{}", short_text(&req.targets[m.i as usize].text), if m.k == K_OK { "✓" } else { blk_word(md, m.i as usize) }, if f.is_empty() { String::new() } else { format!(" ({f})") }));
    }
    for si in 0..2u8 {
        let fs: Vec<&Mod> = s.mods.iter().filter(|m| m.k == K_F && m.side == si).collect();
        if fs.is_empty() {
            continue;
        }
        let mut f: Vec<String> = fs.iter().map(|m| flags(m)).filter(|x| !x.is_empty()).collect();
        f.sort(); // one label per situation, whatever order the mods are in
        let li = line_idx(md, s);
        let low = fs.iter().filter(|m| is_below(md, m, li)).count();
        if low > 0 {
            f.insert(0, format!("{low} below the lowest wanted"));
        }
        let side = if si == 0 { "prefix" } else { "suffix" };
        parts.push(format!("{} unwanted {}{}{}", fs.len(), side, if fs.len() > 1 { "es" } else { "" }, if f.is_empty() { String::new() } else { format!(" ({})", f.join("; ")) }));
    }
    parts.extend(quality_parts(req, s));
    parts.join(" · ")
}

const STAGE_DONE: u32 = u32::MAX;
/// Stage bits: a fractured target (bits 0–14), a target's slot fractured by something else (15–29),
/// an unwanted prefix / suffix fractured (30, 31).
const ST_BLK: u32 = 15;
const ST_SIDE: u32 = 30;
const ST_OK_BITS: u32 = (1 << ST_BLK) - 1;
/// Which milestone a state is in (bits above; a target and its slot can't both be set, so
/// `STAGE_DONE` is never a mask).
fn stage_mask(md: &Model, s: &St) -> u32 {
    if is_goal(md, s) {
        return STAGE_DONE;
    }
    s.mods.iter().filter(|m| m.fl & FR != 0).fold(0u32, |a, m| {
        a | match m.k {
            K_OK => 1 << m.i,
            K_BLK => 1 << (ST_BLK + m.i as u32),
            _ => 1 << (ST_SIDE + m.side as u32),
        }
    })
}
/// A stage is dead when the slots fractured by something else leave some group fewer members than
/// it needs (groups of one: any).
fn stage_dead(md: &Model, m: u32) -> bool {
    m != STAGE_DONE && md.gs.iter().any(|(ms, need)| ms.iter().filter(|&&i| m & 1 << (ST_BLK + i as u32) == 0).count() < *need)
}
/// A target whose slot something else holds: "too low" when only lower tiers of it can, else "blocked".
fn blk_word(md: &Model, i: usize) -> &'static str {
    if md.blk_lower.get(i).copied().unwrap_or(false) { "too low" } else { "blocked" }
}
/// "Nothing fractured yet", "Spirit fractured", "an unwanted prefix fractured", "Done".
fn stage_name(md: &Model, req: &Req, m: u32) -> String {
    if m == STAGE_DONE {
        return "Done".into();
    }
    if m == 0 {
        return "Nothing fractured yet".into();
    }
    let mut t: Vec<String> = (0..md.k).filter(|i| m & 1 << i != 0).map(|i| short_text(&req.targets[i].text)).collect();
    t.extend((0..md.k).filter(|&i| m & 1 << (ST_BLK as usize + i) != 0).map(|i| if md.blk_lower[i] { format!("a lower {}", short_text(&req.targets[i].text)) } else { format!("a mod blocking {}", short_text(&req.targets[i].text)) }));
    for (b, side) in [(ST_SIDE, "an unwanted prefix"), (ST_SIDE + 1, "an unwanted suffix")] {
        if m & 1 << b != 0 {
            t.push(side.into());
        }
    }
    format!("{} fractured", t.join(" + "))
}
/// `state_label` without what a player can't see at a glance or that rarely decides: mods' levels
/// against the lowest wanted, desecrated and essence marks ("Rare · Spirit ✓ · Spell Skills slot
/// taken · 1 unwanted prefix · 2 unwanted suffixes"). Fractured stays.
/// "34% Sibilant quality" (reached) / "20% Sibilant quality", "max quality 40% (crafted)".
fn quality_parts(req: &Req, s: &St) -> Vec<String> {
    let mut v = vec![];
    if let Some(g) = &req.quality {
        match s.q {
            2 => v.push(format!("{}% {} quality", g.min, g.catalyst)),
            1 => v.push(format!("20% {} quality", g.catalyst)),
            _ => {}
        }
    }
    if s.mq {
        v.push("max quality 40% (crafted)".into());
    }
    if s.ast {
        v.push("Astrid's Creativity".into());
    }
    v
}
fn pattern_label(md: &Model, req: &Req, s: &St) -> String {
    if s.r == 0 {
        return "a new base".into();
    }
    let mut parts = vec![if s.r == 1 { "Magic".to_string() } else { "Rare".to_string() }];
    parts.extend(group_parts(req, s));
    let mut ts: Vec<(usize, String)> = s
        .mods
        .iter()
        .filter(|m| m.k != K_F)
        .map(|m| (m.i as usize, format!("{} {}{}", short_text(&req.targets[m.i as usize].text), if m.k == K_OK { "✓" } else { blk_word(md, m.i as usize) }, if m.fl & FR != 0 { " (fractured)" } else { "" })))
        .collect();
    ts.sort();
    parts.extend(ts.into_iter().map(|x| x.1));
    for si in 0..2u8 {
        let fs: Vec<&Mod> = s.mods.iter().filter(|m| m.k == K_F && m.side == si).collect();
        if fs.is_empty() {
            continue;
        }
        let fr = fs.iter().any(|m| m.fl & FR != 0);
        let side = if si == 0 { "prefix" } else { "suffix" };
        parts.push(format!("{} unwanted {}{}{}", fs.len(), side, if fs.len() > 1 { "es" } else { "" }, if fr { " (1 fractured)" } else { "" }));
    }
    parts.extend(quality_parts(req, s));
    parts.join(" · ")
}

/// What `pattern_label` leaves out, per side: unwanted mods below the lowest wanted mod's level,
/// desecrated mods, essence mods ([prefix below, desecrated, essence, suffix …]).
fn hidden(md: &Model, s: &St) -> [u8; 6] {
    let mut f = [0u8; 6];
    let li = line_idx(md, s);
    for m in &s.mods {
        let o = 3 * m.side as usize;
        if m.k == K_F && is_below(md, m, li) {
            f[o] += 1;
        }
        if m.fl & DES != 0 {
            f[o + 1] += 1;
        }
        if m.fl & CR != 0 {
            f[o + 2] += 1;
        }
    }
    f
}
/// The one detail (a count in `hidden` at least t) that best tells a pattern's moves apart, if it's
/// right for ≥ 90% of the visits and beats always playing the most used move by 5 points.
fn best_split(vis: &[([u8; 6], i16, f64)], label: &dyn Fn(i16) -> String) -> Option<Split> {
    let tot: f64 = vis.iter().map(|v| v.2).sum();
    if tot <= 0.0 {
        return None;
    }
    let dom = |it: &mut dyn Iterator<Item = &([u8; 6], i16, f64)>| -> (i16, f64) {
        let mut m: HashMap<i16, f64> = HashMap::new();
        for v in it {
            *m.entry(v.1).or_default() += v.2;
        }
        m.into_iter().max_by(|a, b| a.1.total_cmp(&b.1)).unwrap_or((-3, 0.0))
    };
    let (_, base) = dom(&mut vis.iter());
    let mut best: Option<(f64, usize, u8, i16, i16)> = None;
    for f in 0..6 {
        for t in 1..=3u8 {
            let (yes, yw) = dom(&mut vis.iter().filter(|v| v.0[f] >= t));
            let (no, nw) = dom(&mut vis.iter().filter(|v| v.0[f] < t));
            if yes == no || yes == -3 || no == -3 {
                continue;
            }
            let agree = (yw + nw) / tot;
            if best.is_none_or(|b| agree > b.0 + 1e-9) {
                best = Some((agree, f, t, yes, no));
            }
        }
    }
    let (agree, f, t, yes, no) = best?;
    if agree < 0.9 || agree < base / tot + 0.05 {
        return None;
    }
    let side = if f < 3 { "prefix" } else { "suffix" };
    let n = if t == 1 { format!("an unwanted {side} is") } else { format!("{t} unwanted {side}es are") };
    let any = if t == 1 { format!("a {side} is") } else { format!("{t} {side}es are") };
    let test = match f % 3 {
        0 => format!("{n} below the lowest wanted"),
        1 => format!("{any} desecrated"),
        _ => format!("{any} crafted"),
    };
    Some(Split { test, yes: label(yes), no: label(no), agree })
}

fn answer(md: &mut Model, sv: &Solved, it: &PlanItem) -> Answer {
    match classify(md, &sv.req, it) {
        Err(e) => Answer { error: Some(e), ..Default::default() },
        Ok((s, Some((side, floor)))) => {
            // The fresh three's expected value, unexplored outcomes at 1e12 (never kept).
            let e0 = reveal_dist(md, &s, side, floor, it.lord.as_deref()).map(|r| {
                let ent = reveal_keys(md, &r);
                let vals: Vec<f64> = ent.iter().map(|e| sv.val(e.0).unwrap_or(1e12)).collect();
                let qs: Vec<f64> = ent.iter().map(|e| e.1).collect();
                let ls: Vec<f64> = ent.iter().map(|e| e.2).collect();
                keep_echo(&vals, &qs, r.lord.as_ref().map(|_| ls.as_slice()), None).0
            });
            Answer { pending: Some(Pending { side: if side == 0 { "prefix" } else { "suffix" }, floor }), e0, label: Some(state_label(md, &sv.req, &s)), ..Default::default() }
        }
        Ok((s, None)) => {
            let k = key_num(md, &s);
            let back = restart_div(md, &sv.req) - restart_cost(md, &sv.req, &s).1;
            Answer { v: sv.val(k), best: Some(sv.best_of(k).unwrap_or(-3)), goal: is_goal(md, &s), salvage: (back > 0.0).then_some(back), extract: back > 0.0 && start_over_div(md, &sv.req, &s).1, label: Some(state_label(md, &sv.req, &s)), pattern: Some(pattern_label(md, &sv.req, &s)), stage: Some(stage_name(md, &sv.req, stage_mask(md, &s))), held: held_names(&sv.req, &s), ..Default::default() }
        }
    }
}

/// `Answer::held`: the targets at a wanted tier, by short name, sorted and once each.
fn held_names(req: &Req, s: &St) -> Vec<String> {
    let mut v: Vec<String> = s.mods.iter().filter(|m| m.k == K_OK).map(|m| short_text(&req.targets[m.i as usize].text)).collect();
    v.sort();
    v.dedup();
    v
}

fn route(md: &mut Model, sv: &Solved, moves: &[Move], from: Option<St>, max: usize) -> Vec<RouteRow> {
    let mut rows = vec![];
    let mut key = key_num(md, &from.unwrap_or(fresh()));
    let mut seen = HashSet::new();
    let (rst, _) = restart_of(md, &sv.req);
    let v_start = sv.val(key_num(md, &rst));
    while rows.len() < max && seen.insert(key) {
        let s = unkey(md, key);
        // Starting over from here (the item's sale credited) and everything after it.
        let fresh = v_start.map(|v| v + restart_cost(md, &sv.req, &s).0);
        let (Some(v), Some(b)) = (sv.val(key), sv.best_of(key)) else { break };
        if is_goal(md, &s) || b < 0 {
            break;
        }
        let mv = &moves[b as usize];
        let Some((dist, q, _, _)) = move_dist(md, sv, &s, mv) else { break };
        // Why this move: the next best moves' expected cost to finish (and a new base's).
        let alts: Vec<Alt> = choices(md, sv, moves, &s).into_iter().filter(|c| c.mv != b).take(3).map(|c| Alt { label: c.label, q: c.q, bound: c.bound }).collect();
        // Where it lands, grouped by what comes next.
        let mut groups: Vec<Outcome> = vec![];
        let mut states: Vec<Vec<(String, f64)>> = vec![];
        let (mut forward, mut next, mut next_p) = (0.0, None, 0.0);
        for (k2, p) in dist {
            if p <= 0.0 {
                continue;
            }
            let (Some(v2), Some(nb)) = (sv.val(k2), sv.best_of(k2)) else { continue };
            let s2 = unkey(md, k2);
            let (kind, then) = if k2 == key {
                ("same", mv.label.clone())
            } else if is_goal(md, &s2) {
                ("done", "Done".to_string())
            } else if nb == -1 {
                ("bricked", restart_label(md, &sv.req).into())
            } else if nb >= 0 && moves[nb as usize].kind == Kind::Annul && v2 >= v - 1e-12 {
                ("bricked", moves[nb as usize].label.clone())
            } else if nb >= 0 {
                (if v2 < v - 1e-12 { "forward" } else { "no closer" }, moves[nb as usize].label.clone())
            } else {
                ("no closer", "?".into())
            };
            if v2 < v - 1e-12 {
                forward += p;
                if p > next_p {
                    next_p = p;
                    next = Some(k2);
                }
            }
            let gi = match groups.iter().position(|g| g.kind == kind && g.then == then) {
                Some(i) => i,
                None => {
                    groups.push(Outcome { kind, then, p: 0.0, lo: f64::INFINITY, hi: 0.0, states: vec![], more: 0 });
                    states.push(vec![]);
                    groups.len() - 1
                }
            };
            let g = &mut groups[gi];
            g.p += p;
            g.lo = g.lo.min(v2);
            g.hi = g.hi.max(v2);
            let label = state_label(md, &sv.req, &s2);
            match states[gi].iter_mut().find(|x| x.0 == label) {
                Some(x) => x.1 += p,
                None => states[gi].push((label, p)),
            }
        }
        for (g, mut st) in groups.iter_mut().zip(states) {
            st.sort_by(|a, b| b.1.total_cmp(&a.1));
            g.more = st.len().saturating_sub(2);
            g.states = st.into_iter().take(2).map(|x| x.0).collect();
        }
        groups.sort_by(|a, b| b.p.total_cmp(&a.p));
        rows.push(RouteRow { state: state_label(md, &sv.req, &s), step: step_label(&sv.req, &s), value: v, mv: mv.label.clone(), cost: mv.price, q, alts, fresh, forward, outcomes: groups });
        match next {
            Some(k) => key = k,
            None => break,
        }
    }
    rows
}

/// One situation of the playbook: the item as the solver sees it, the move, and per finished item
/// how often you're there and what it costs.
#[derive(Clone, Debug, Serialize)]
pub struct PlayRow {
    pub state: String,
    #[serde(rename = "move")]
    pub mv: String,
    /// Uses per finished item (expected).
    pub times: f64,
    /// Divine per finished item spent here (the move's cost incl. Echoes, bases).
    pub spend: f64,
    /// Expected divine to finish from here (the range over the states merged into the row).
    pub lo: f64,
    pub hi: f64,
}
/// The policy as a playbook: every situation good play passes through from an item (or a new base),
/// with how often (expected visits until finished, restarts included) and the spend there.
#[derive(Clone, Debug, Serialize)]
pub struct Playbook {
    pub rows: Vec<PlayRow>,
    /// Situations not listed (beyond `max`), and their spend.
    pub more: usize,
    pub more_spend: f64,
    /// Total spend per finished item (= the expected cost to finish from the root) and bases bought.
    pub spend: f64,
    /// The same in divine and in clicks (spend = div + the click price × clicks; the root's own
    /// base not included, like `spend`).
    pub div: f64,
    pub clicks: f64,
    pub bases: f64,
    pub states: usize,
    /// Not every state was followed (`cap`) or the visits didn't settle: the numbers are partial.
    pub partial: bool,
    /// The craft by what's locked in: fractured targets can't be lost until a new base.
    pub milestones: Vec<Milestone>,
    pub edges: Vec<MilestoneEdge>,
    /// The items good play starts over on (the likeliest first), lumped by the targets on them: what a
    /// brick could be sold as instead.
    pub bricks: Vec<Brick>,
    /// Divine per finished item got back by selling items given up on (`Req::salvage`), or by taking
    /// Astrid's Creativity out of them with an Orb of Extraction; `div` is net of it.
    pub sold: f64,
    /// The part of `sold` that's Astrid's Creativity extracted (net of the Orbs).
    pub extracted: f64,
    /// The plan in steps: the item by progress only (rarity, targets at a wanted tier, quality, the
    /// crafted max-quality mod, Astrid's), what's used there and where it goes next (`plan_steps`).
    pub steps: Vec<PlanStep>,
}
#[derive(Clone, Debug, Serialize)]
pub struct PlanStep {
    /// "Rare · no target yet · 34% Sibilant quality", "Rare · Spirit ✓ (fractured)", "Done".
    pub label: String,
    pub done: bool,
    /// Times reached per finished item, and moves used while here per finished item.
    pub entries: f64,
    pub uses: f64,
    /// The moves used here (most used first) with their share of the uses.
    pub moves: Vec<(String, f64)>,
    /// Where it goes: (step index, or None = start over; share of the times it leaves).
    pub exits: Vec<(Option<usize>, f64)>,
}
/// Items the plan gives up on, by the targets they carry at a wanted tier (fractured or not).
#[derive(Clone, Debug, Serialize)]
pub struct Brick {
    /// Target indices on the item at a wanted tier, and those of them fractured.
    pub targets: Vec<usize>,
    pub fractured: Vec<usize>,
    /// The likeliest such item's label.
    pub label: String,
    /// Times per finished item (each one a start-over).
    pub times: f64,
    /// The milestone it's given up in.
    pub stage: usize,
}
/// A stage of the craft: the mods fractured so far (only a new base takes them away), or done.
#[derive(Clone, Debug, Serialize)]
pub struct Milestone {
    /// "Nothing fractured yet", "Spirit fractured", "Done".
    pub label: String,
    /// Fractured mods (the layer in the graph); `done` = finished.
    pub locked: usize,
    pub done: bool,
    /// Only targets fractured (else an unwanted mod, or one in a target's slot: dead).
    pub good: bool,
    /// A mod fractured in a target's slot: the target can't land (start over).
    pub dead: bool,
    /// Times reached per finished item (a new base each attempt).
    pub entries: f64,
    /// Divine per finished item spent while here (a new base bought after a brick here included).
    pub spend: f64,
    /// Expected divine to finish on arrival (the average over the items it's reached as).
    pub value: f64,
    /// The chance of finishing from arrival without starting over.
    pub clean: f64,
    /// What the player uses here (in the order first used): uses per finished item and spend.
    pub uses: Vec<MilestoneUse>,
    /// What to do here, as "if the item is like this, use that" (met on ≥ 2% of passes, the `RULES`
    /// most, ordered by how far along the item is); the rest counted.
    pub rules: Vec<Rule>,
    pub rules_more: usize,
    pub rules_more_times: f64,
    /// Targets fractured at a wanted tier in this stage (target indices).
    pub fractured: Vec<usize>,
    /// Progress within the stage: the item by the targets on it at a wanted tier (fractured or not), how
    /// often it comes to have just those, what's left to pay then and the chance of finishing without a
    /// new base (sets reached on ≥ 1% of the stage's arrivals, `RUNGS` at most, fewest targets first).
    pub rungs: Vec<Rung>,
}
#[derive(Clone, Debug, Serialize)]
pub struct Rung {
    pub targets: Vec<usize>,
    pub fractured: Vec<usize>,
    /// Times per finished item the item comes to carry just these targets.
    pub entries: f64,
    pub value: f64,
    pub clean: f64,
    /// The chance of finishing without losing any of these targets first (nor starting over), on
    /// arrival: how firmly good play holds them (side-locked rerolls keep a finished side).
    pub hold: f64,
}
/// Rungs listed per stage.
const RUNGS: usize = 8;
#[derive(Clone, Debug, Serialize)]
pub struct MilestoneUse {
    #[serde(rename = "move")]
    pub mv: String,
    /// Per finished item (÷ the stage's arrivals = per pass through it).
    pub times: f64,
    pub spend: f64,
}
/// One line of a stage's decision table: the item as a player reads it (`pattern_label`), how many
/// times per finished item it's met, the moves used then with their share, and when more than one,
/// the visible detail that decides (`split`) if one does; the full situations behind it.
#[derive(Clone, Debug, Serialize)]
pub struct Rule {
    pub when: String,
    pub times: f64,
    pub moves: Vec<(String, f64)>,
    pub split: Option<Split>,
    /// (situation, its move, times), the most frequent first (`DETAIL`); `detail_more` others.
    pub detail: Vec<(String, String, f64)>,
    pub detail_more: usize,
}
/// "If <test>: <yes>, else <no>", right for `agree` of the pattern's visits.
#[derive(Clone, Debug, Serialize)]
pub struct Split {
    pub test: String,
    pub yes: String,
    pub no: String,
    pub agree: f64,
}
const RULES: usize = 30;
const DETAIL: usize = 6;
/// Times per finished item the craft moves from one milestone to another (`to` None = bricked:
/// start over, on a new base or another starting item).
#[derive(Clone, Debug, Serialize)]
pub struct MilestoneEdge {
    pub from: usize,
    pub to: Option<usize>,
    pub flow: f64,
}

fn playbook(md: &mut Model, sv: &Solved, moves: &[Move], from: Option<St>, max: usize, cap: usize) -> Playbook {
    // `start` = what a start-over buys (a new base, or another starting item); the root defaults to a new base.
    let (rst, _) = restart_of(md, &sv.req);
    let start = key_num(md, &rst);
    let root = from.as_ref().map(|s| key_num(md, s)).unwrap_or_else(|| key_num(md, &fresh()));
    let mut keys = vec![root];
    let mut at: HashMap<u128, usize> = HashMap::from([(root, 0)]);
    // Per state: out edges (normalised, self-loop apart), self-loop chance, move, spend per visit.
    let mut edges: Vec<Vec<(usize, f64)>> = vec![];
    let mut selfp: Vec<f64> = vec![];
    let mut mv_of: Vec<i16> = vec![];
    let mut cost: Vec<f64> = vec![];
    // The same split into divine and clicks (cost = divine + the click price × clicks).
    let mut div: Vec<f64> = vec![];
    let mut clk: Vec<f64> = vec![];
    // Divine a start-over gets back by selling the item (`Req::salvage`).
    let (mut sold_v, mut ext_v): (Vec<f64>, Vec<f64>) = (vec![], vec![]);
    let rdiv = restart_div(md, &sv.req);
    let mut partial = false;
    let mut i = 0;
    while i < keys.len() {
        let k = keys[i];
        let s = unkey(md, k);
        let (mut e, mut sp, mut m, mut c, mut dv, mut ck, mut so, mut ex) = (vec![], 0.0, -2i16, 0.0, 0.0, 0.0, 0.0, 0.0);
        if !is_goal(md, &s) && sv.val(k).is_some() {
            match sv.best_of(k) {
                Some(-1) => {
                    m = -1;
                    let (rc, rd) = restart_cost(md, &sv.req, &s);
                    c = rc;
                    (dv, ck) = (rd, start_over_clicks(md, &sv.req, &s));
                    so = rdiv - rd;
                    if start_over_div(md, &sv.req, &s).1 {
                        ex = so;
                    }
                    let j = *at.entry(start).or_insert_with(|| {
                        keys.push(start);
                        keys.len() - 1
                    });
                    e.push((j, 1.0));
                }
                Some(b) if b >= 0 => {
                    if let Some((dist, q, _, thrown)) = move_dist(md, sv, &s, &moves[b as usize]) {
                        m = b;
                        let tot: f64 = dist.iter().map(|x| x.1).sum();
                        let mut ev = 0.0;
                        for (k2, p) in dist {
                            let p = p / tot;
                            if p <= 0.0 {
                                continue;
                            }
                            if k2 == k {
                                sp += p;
                                continue;
                            }
                            ev += p * sv.val(k2).unwrap_or(0.0);
                            let j = match at.get(&k2) {
                                Some(&j) => j,
                                None if keys.len() < cap => {
                                    keys.push(k2);
                                    at.insert(k2, keys.len() - 1);
                                    keys.len() - 1
                                }
                                None => {
                                    partial = true;
                                    continue;
                                }
                            };
                            e.push((j, p));
                        }
                        // Spend per visit: what the move costs on average (Echoes included) = its
                        // expected cost to finish less what's left after it.
                        c = (q * (1.0 - sp) - ev).max(0.0);
                        // Echoes' throw-backs per visit (a click each; no divine: the omen is in the price).
                        let mv = &moves[b as usize];
                        dv = mv.price + thrown * mv.echo_price.unwrap_or(0.0);
                        ck = mv.clicks + thrown;
                    }
                }
                _ => {}
            }
        }
        edges.push(e);
        selfp.push(sp);
        mv_of.push(m);
        cost.push(c);
        div.push(dv);
        clk.push(ck);
        sold_v.push(so);
        ext_v.push(ex);
        i += 1;
    }
    // Expected visits until finished. Restarts are taken out of the chain: one attempt (from a
    // source until it finishes or starts over) is solved component by component (`scc_solve` on the
    // transposed chain, each state's self-loop exactly), else by Gauss-Seidel in the order states
    // were met; the number of attempts is then 1 / P(an attempt finishes). Gauss-Seidel alone takes
    // ~14k sweeps (~7 s) on a 67k-state ring.
    let n = keys.len();
    let mut rev: Vec<Vec<(usize, f64)>> = vec![vec![]; n];
    for (i, e) in edges.iter().enumerate() {
        if mv_of[i] == -1 {
            continue; // a start-over ends the attempt
        }
        for &(j, p) in e {
            rev[j].push((i, p));
        }
    }
    let t_visits = Instant::now();
    let mut settled = true;
    // x_j = [j = src] / (1 − self_j) + Σ_i x_i p_ij / (1 − self_j): rows from `rev`.
    let mut vptr = vec![0usize; n + 1];
    let (mut vcols, mut vps): (Vec<u32>, Vec<f64>) = (vec![], vec![]);
    for j in 0..n {
        let dj = (1.0 - selfp[j]).max(1e-12);
        for &(i, p) in &rev[j] {
            vcols.push(i as u32);
            vps.push(p / dj);
        }
        vptr[j + 1] = vcols.len();
    }
    let (vcomp, vnc) = sccs(&vptr, &vcols);
    let mut attempt = |src: usize| -> Vec<f64> {
        let mut c = vec![0.0; n];
        c[src] = 1.0 / (1.0 - selfp[src]).max(1e-12);
        let mut x = vec![0.0; n];
        if scc_solve_with(&vptr, &vcols, &vps, &vcomp, vnc, &c, &mut x, 1e-12, 1000, 300, false).is_some() {
            return x;
        }
        x.iter_mut().for_each(|v| *v = 0.0);
        for _ in 0..100_000 {
            let mut d: f64 = 0.0;
            for j in 0..n {
                let inflow: f64 = (if j == src { 1.0 } else { 0.0 }) + rev[j].iter().map(|&(i, p)| x[i] * p).sum::<f64>();
                let v = inflow / (1.0 - selfp[j]).max(1e-12);
                d = d.max((v - x[j]).abs() / v.max(1e-9));
                x[j] = v;
            }
            if d < 1e-11 {
                return x;
            }
            if t_visits.elapsed().as_secs() > 20 {
                break;
            }
        }
        settled = false;
        x
    };
    let restarts = |x: &[f64]| (0..n).filter(|&i| mv_of[i] == -1).map(|i| x[i]).sum::<f64>();
    let x_root = attempt(0);
    let mut x = x_root.clone();
    let mut bases = if root == start { 1.0 } else { 0.0 };
    let r_root = restarts(&x_root);
    if r_root > 0.0 {
        // Start over: attempts from a new base until one finishes.
        let si = *at.get(&start).expect("a start-over leads to a new base");
        let (x_start, r_start) = if si == 0 {
            (x_root.clone(), r_root)
        } else {
            let xs = attempt(si);
            let r = restarts(&xs);
            (xs, r)
        };
        let attempts = 1.0 / (1.0 - r_start).max(1e-12);
        if si == 0 {
            // From a new base: every attempt alike.
            for j in 0..n {
                x[j] = x_root[j] * attempts;
            }
            bases = attempts;
        } else {
            for j in 0..n {
                x[j] = x_root[j] + r_root * attempts * x_start[j];
            }
            bases = r_root * attempts;
        }
    }
    let spend: f64 = (0..n).map(|i| x[i] * cost[i]).sum();
    let div_total: f64 = (0..n).map(|i| x[i] * div[i]).sum();
    let clicks: f64 = (0..n).map(|i| x[i] * clk[i]).sum();
    let sold: f64 = (0..n).map(|i| x[i] * sold_v[i]).sum();
    let extracted: f64 = (0..n).map(|i| x[i] * ext_v[i]).sum();
    let (steps, step_rank) = plan_steps(md, sv, moves, &keys, &edges, &mv_of, &x, root);
    let (milestones, ms_edges, bricks) = milestones(md, sv, moves, &keys, &edges, &selfp, &mv_of, &cost, &x, root, &step_rank);
    let mut rows: Vec<PlayRow> = vec![];
    let mut at_row: HashMap<(String, i16), usize> = HashMap::new();
    for i in 0..n {
        if mv_of[i] == -2 || x[i] < 1e-12 {
            continue;
        }
        let label = state_label(md, &sv.req, &unkey(md, keys[i]));
        let v = sv.val(keys[i]).unwrap_or(0.0);
        let r = *at_row.entry((label.clone(), mv_of[i])).or_insert_with(|| {
            rows.push(PlayRow { state: label, mv: if mv_of[i] == -1 { restart_label(md, &sv.req).into() } else { moves[mv_of[i] as usize].label.clone() }, times: 0.0, spend: 0.0, lo: f64::INFINITY, hi: 0.0 });
            rows.len() - 1
        });
        rows[r].times += x[i];
        rows[r].spend += x[i] * cost[i];
        rows[r].lo = rows[r].lo.min(v);
        rows[r].hi = rows[r].hi.max(v);
    }
    rows.sort_by(|a, b| b.spend.total_cmp(&a.spend).then(b.times.total_cmp(&a.times)));
    let more = rows.len().saturating_sub(max);
    let more_spend = rows.iter().skip(max).map(|r| r.spend).sum();
    rows.truncate(max);
    Playbook { rows, more, more_spend, spend, div: div_total, clicks, bases, states: n, partial: partial || !settled, milestones, edges: ms_edges, bricks, sold, extracted, steps }
}

/// The playbook's chain lumped by progress only (`PlanStep`): rarity, targets at a wanted tier (and which
/// are fractured), quality toward the goal, the crafted max-quality mod and Astrid's; the unwanted mods
/// aren't part of it, so "Chaos until a target lands" is one step. Steps are in the order the likeliest
/// play reaches them (from the root, the busiest exits first); a start-over is an exit of its own.
/// Also each state's step position (`usize::MAX` = a step the plan doesn't reach), which orders the
/// milestones' decision tables the same way: a setup move (Essence of the Breach, then the catalysts)
/// comes before the loop it sets up, which no ranking by the item's own properties can say.
#[allow(clippy::too_many_arguments)]
/// A state's step in the plan in steps (`plan_steps`): by progress only (rarity, targets at a wanted
/// tier and which are fractured, quality, the crafted max-quality mod, Astrid's). Not for a finished item.
fn step_label(req: &Req, s: &St) -> String {
    if s.r == 0 {
        return "a new base".into();
    }
    let mut parts = vec![if s.r == 1 { "Magic".to_string() } else { "Rare".to_string() }];
    let mut ok: Vec<&Mod> = s.mods.iter().filter(|m| m.k == K_OK).collect();
    ok.sort_by_key(|m| m.i);
    if ok.is_empty() && s.r == 2 {
        parts.push("no target yet".into());
    }
    for m in ok {
        parts.push(format!("{} ✓{}", short_text(&req.targets[m.i as usize].text), if m.fl & FR != 0 { " (fractured)" } else { "" }));
    }
    parts.extend(quality_parts(req, s));
    if s.ast {
        parts.push("Astrid's Creativity".into());
    }
    parts.join(" · ")
}
fn plan_steps(md: &Model, sv: &Solved, moves: &[Move], keys: &[u128], edges: &[Vec<(usize, f64)>], mv_of: &[i16], x: &[f64], root: u128) -> (Vec<PlanStep>, Vec<usize>) {
    let n = keys.len();
    let sts: Vec<St> = keys.iter().map(|&k| unkey(md, k)).collect();
    type PKey = (u8, Vec<(usize, bool)>, u8, bool, bool, bool);
    let pkey = |s: &St| -> PKey {
        let mut ok: Vec<(usize, bool)> = s.mods.iter().filter(|m| m.k == K_OK).map(|m| (m.i as usize, m.fl & FR != 0)).collect();
        ok.sort();
        if is_goal(md, s) {
            return (0, vec![], 0, false, false, true); // one Done
        }
        (s.r, ok, s.q, s.mq, s.ast, false)
    };
    let label_of = |s: &St, done: bool| -> String { if done { "Done".into() } else { step_label(&sv.req, s) } };
    let mut ids: HashMap<PKey, usize> = HashMap::new();
    let mut node_of = vec![0usize; n];
    let mut labels: Vec<(String, bool)> = vec![];
    for i in 0..n {
        let k = pkey(&sts[i]);
        let done = k.5;
        let id = *ids.entry(k).or_insert_with(|| {
            labels.push((label_of(&sts[i], done), done));
            labels.len() - 1
        });
        node_of[i] = id;
    }
    let m = labels.len();
    let start = key_num(md, &restart_of(md, &sv.req).0);
    let si = keys.iter().position(|&k| k == start);
    let ri = keys.iter().position(|&k| k == root).unwrap_or(0);
    let (mut entries, mut uses) = (vec![0.0; m], vec![0.0; m]);
    let mut mvs: Vec<HashMap<i16, f64>> = vec![HashMap::new(); m];
    let mut flow: Vec<HashMap<Option<usize>, f64>> = vec![HashMap::new(); m];
    entries[node_of[ri]] += 1.0;
    for i in 0..n {
        if x[i] < 1e-15 || mv_of[i] == -2 {
            continue;
        }
        let a = node_of[i];
        uses[a] += x[i];
        *mvs[a].entry(mv_of[i]).or_default() += x[i];
        if mv_of[i] == -1 {
            *flow[a].entry(None).or_default() += x[i];
            if let Some(si) = si {
                entries[node_of[si]] += x[i];
            }
            continue;
        }
        for &(j, p) in &edges[i] {
            let b = node_of[j];
            if b != a {
                *flow[a].entry(Some(b)).or_default() += x[i] * p;
                entries[b] += x[i] * p;
            }
        }
    }
    // Order: by the chance of the likeliest path from the root's step (the product of exit shares along
    // it), so the main line comes first and a rare early branch doesn't jump ahead of it; Done last.
    let mut best = vec![0.0f64; m];
    let mut depth = vec![usize::MAX; m];
    best[node_of[ri]] = 1.0;
    depth[node_of[ri]] = 0;
    for _ in 0..m {
        let mut changed = false;
        for a in 0..m {
            if best[a] == 0.0 {
                continue;
            }
            let tot: f64 = flow[a].values().sum();
            for (b, f) in &flow[a] {
                // A start-over leads to the start-over item's step.
                let Some(b) = b.or(si.map(|si| node_of[si])) else { continue };
                let v = best[a] * f / tot.max(1e-300);
                // Likelier, or as likely and fewer steps from the start.
                if v > best[b] * (1.0 + 1e-9) || (v >= best[b] * (1.0 - 1e-9) && depth[a] + 1 < depth[b]) {
                    best[b] = v;
                    depth[b] = depth[a] + 1;
                    changed = true;
                }
            }
        }
        if !changed {
            break;
        }
    }
    let mut order: Vec<usize> = (0..m).filter(|&a| best[a] > 0.0 || a == node_of[ri]).collect();
    let close = |p: usize, q: usize| (best[p] - best[q]).abs() <= 1e-9 * best[p].max(best[q]);
    order.sort_by(|&p, &q| labels[p].1.cmp(&labels[q].1).then(if close(p, q) { depth[p].cmp(&depth[q]) } else { best[q].total_cmp(&best[p]) }).then(entries[q].total_cmp(&entries[p])));
    let pos: HashMap<usize, usize> = order.iter().enumerate().map(|(p, &a)| (a, p)).collect();
    let label = |mi: i16| if mi == -1 { restart_label(md, &sv.req).to_string() } else { moves[mi as usize].label.clone() };
    let rank: Vec<usize> = node_of.iter().map(|a| pos.get(a).copied().unwrap_or(usize::MAX)).collect();
    let steps = order
        .iter()
        .map(|&a| {
            let tot: f64 = flow[a].values().sum();
            let mut exits: Vec<(Option<usize>, f64)> = flow[a].iter().map(|(b, f)| (b.and_then(|b| pos.get(&b).copied()), f / tot.max(1e-300))).collect();
            exits.sort_by(|p, q| q.1.total_cmp(&p.1));
            let mut ms: Vec<(String, f64)> = mvs[a].iter().map(|(mi, t)| (label(*mi), t / uses[a].max(1e-300))).collect();
            ms.sort_by(|p, q| q.1.total_cmp(&p.1));
            PlanStep { label: labels[a].0.clone(), done: labels[a].1, entries: entries[a], uses: uses[a], moves: ms, exits }
        })
        .collect();
    (steps, rank)
}
/// The playbook's chain lumped by what's locked in (the set of fractured targets: within an attempt
/// it only grows), with the flows between the stages, each stage's spend and its chance of
/// finishing without a new base. The stages' spend adds up to the playbook's.
#[allow(clippy::too_many_arguments)]
fn milestones(md: &mut Model, sv: &Solved, moves: &[Move], keys: &[u128], edges: &[Vec<(usize, f64)>], selfp: &[f64], mv_of: &[i16], cost: &[f64], x: &[f64], root: u128, step_rank: &[usize]) -> (Vec<Milestone>, Vec<MilestoneEdge>, Vec<Brick>) {
    let n = keys.len();
    let sts: Vec<St> = keys.iter().map(|&k| unkey(md, k)).collect();
    let goal: Vec<bool> = sts.iter().map(|s| is_goal(md, s)).collect();
    const DONE: u32 = STAGE_DONE;
    let mask: Vec<u32> = sts.iter().map(|s| stage_mask(md, s)).collect();
    // The targets on each item at a wanted tier, (index, fractured), sorted: its rung in the stage.
    let oks: Vec<Vec<(usize, bool)>> = sts
        .iter()
        .map(|s| {
            let mut t: Vec<(usize, bool)> = s.mods.iter().filter(|m| m.k == K_OK).map(|m| (m.i as usize, m.fl & FR != 0)).collect();
            t.sort();
            t
        })
        .collect();
    // The chance of finishing before a start-over, per state: within one attempt.
    let open: Vec<bool> = (0..n).map(|i| !goal[i] && mv_of[i] >= 0).collect();
    let fcomp = finish_sccs(&open, edges);
    let f = finish_chance(&open, &goal, edges, selfp, &fcomp);
    let mut order: Vec<u32> = vec![];
    let at = |m: u32, order: &mut Vec<u32>| match order.iter().position(|&o| o == m) {
        Some(p) => p,
        None => {
            order.push(m);
            order.len() - 1
        }
    };
    let start = key_num(md, &restart_of(md, &sv.req).0);
    let ri = keys.iter().position(|&k| k == root).unwrap_or(0);
    let r0 = at(mask[ri], &mut order);
    // Arrivals: (node, divine to finish × flow, clean × flow, flow); flows between nodes.
    let mut arr: HashMap<usize, (f64, f64, f64)> = HashMap::new();
    let mut flows: HashMap<(usize, Option<usize>), f64> = HashMap::new();
    let val = |k: u128| sv.val(k).unwrap_or(0.0);
    let arrive = |arr: &mut HashMap<usize, (f64, f64, f64)>, node: usize, j: usize, w: f64| {
        let e = arr.entry(node).or_insert((0.0, 0.0, 0.0));
        e.0 += w * val(keys[j]);
        e.1 += w * f[j];
        e.2 += w;
    };
    arrive(&mut arr, r0, ri, 1.0);
    // Rungs: arrivals by (stage, targets on the item) = (divine to finish × flow, clean × flow, flow).
    // (and the arrivals themselves, for the hold chance).
    let mut rung: HashMap<(usize, Vec<(usize, bool)>), (f64, f64, f64, Vec<(usize, f64)>)> = HashMap::new();
    let step = |rung: &mut HashMap<(usize, Vec<(usize, bool)>), (f64, f64, f64, Vec<(usize, f64)>)>, node: usize, j: usize, w: f64| {
        let e = rung.entry((node, oks[j].clone())).or_insert((0.0, 0.0, 0.0, vec![]));
        e.0 += w * val(keys[j]);
        e.1 += w * f[j];
        e.2 += w;
        e.3.push((j, w));
    };
    step(&mut rung, r0, ri, 1.0);
    let mut spend: HashMap<usize, f64> = HashMap::new();
    // Per stage and move: (first met, times, spend).
    let mut steps: HashMap<(usize, i16), (usize, f64, f64)> = HashMap::new();
    // Per stage and pattern: first met, and its states as (hidden details, move, times, situation).
    type Vis = Vec<([u8; 6], i16, f64, usize)>;
    let mut pats: HashMap<(usize, String), (usize, Vis)> = HashMap::new();
    // Start-overs by the targets on the item: (times, the likeliest state's times, it, its stage).
    let mut bricks: HashMap<Vec<(usize, bool)>, (f64, f64, usize, usize)> = HashMap::new();
    for i in 0..n {
        if x[i] < 1e-15 {
            continue;
        }
        let a = at(mask[i], &mut order);
        *spend.entry(a).or_default() += x[i] * cost[i];
        if mv_of[i] == -2 {
            continue;
        }
        // Each move listed at the earliest plan step it's used in (then first met).
        let st = steps.entry((a, mv_of[i])).or_insert((i, 0.0, 0.0));
        if step_rank[i] < step_rank[st.0] {
            st.0 = i;
        }
        st.1 += x[i];
        st.2 += x[i] * cost[i];
        let pe = pats.entry((a, pattern_label(md, &sv.req, &sts[i]))).or_insert_with(|| (i, vec![]));
        pe.1.push((hidden(md, &sts[i]), mv_of[i], x[i], i));
        if mv_of[i] == -1 {
            let mut t: Vec<(usize, bool)> = sts[i].mods.iter().filter(|m| m.k == K_OK).map(|m| (m.i as usize, m.fl & FR != 0)).collect();
            t.sort();
            let b = bricks.entry(t).or_insert((0.0, 0.0, i, a));
            b.0 += x[i];
            if x[i] > b.1 {
                (b.1, b.2, b.3) = (x[i], i, a);
            }
            *flows.entry((a, None)).or_default() += x[i];
            let si = keys.iter().position(|&k| k == start).unwrap_or(0);
            let b = at(mask[si], &mut order);
            arrive(&mut arr, b, si, x[i]);
            step(&mut rung, b, si, x[i]);
            continue;
        }
        for &(j, p) in &edges[i] {
            if mask[j] != mask[i] {
                let b = at(mask[j], &mut order);
                *flows.entry((a, Some(b))).or_default() += x[i] * p;
                arrive(&mut arr, b, j, x[i] * p);
                step(&mut rung, b, j, x[i] * p);
            } else if oks[j] != oks[i] {
                step(&mut rung, a, j, x[i] * p);
            }
        }
    }
    let names = |m: u32| stage_name(md, &sv.req, m);
    let mut out: Vec<Milestone> = order
        .iter()
        .enumerate()
        .map(|(a, &m)| {
            let (vw, cw, w) = arr.get(&a).copied().unwrap_or((0.0, 0.0, 0.0));
            let label = |m: i16| if m == -1 { restart_label(md, &sv.req).to_string() } else { moves[m as usize].label.clone() };
            let mut us: Vec<(usize, MilestoneUse)> = steps.iter().filter(|((b, _), _)| *b == a).map(|((_, mv), (o, t, sp))| (*o, MilestoneUse { mv: label(*mv), times: *t, spend: *sp })).collect();
            us.sort_by_key(|x| (step_rank[x.0], x.0));
            let mut rs: Vec<(usize, Rule)> = pats
                .iter()
                .filter(|((b, _), _)| *b == a)
                .map(|((_, pat), (o, vis))| {
                    let tot: f64 = vis.iter().map(|v| v.2).sum();
                    let mut by: HashMap<i16, f64> = HashMap::new();
                    for v in vis {
                        *by.entry(v.1).or_default() += v.2;
                    }
                    let mut mvs: Vec<(String, f64)> = by.iter().map(|(m, t)| (label(*m), t / tot)).collect();
                    mvs.sort_by(|p, q| q.1.total_cmp(&p.1));
                    let split = if mvs.len() > 1 { best_split(&vis.iter().map(|v| (v.0, v.1, v.2)).collect::<Vec<_>>(), &label) } else { None };
                    let mut fine: HashMap<(String, i16), f64> = HashMap::new();
                    for v in vis {
                        *fine.entry((state_label(md, &sv.req, &sts[v.3]), v.1)).or_default() += v.2;
                    }
                    let mut detail: Vec<(String, String, f64)> = fine.into_iter().map(|((st, m), t)| (st, label(m), t)).collect();
                    detail.sort_by(|p, q| q.2.total_cmp(&p.2));
                    let detail_more = detail.len().saturating_sub(DETAIL);
                    detail.truncate(DETAIL);
                    // The pattern's earliest plan step stands for it.
                    let o = vis.iter().map(|v| v.3).min_by_key(|&j| (step_rank[j], j)).unwrap_or(*o);
                    (o, Rule { when: pat.clone(), times: tot, moves: mvs, split, detail, detail_more })
                })
                .collect();
            // The lines met on at least 2% of passes (the `RULES` most), in the order the plan reaches
            // them (its steps, `plan_steps`), then as an item progresses: rarity, targets in place,
            // mods, targets' slots taken.
            rs.sort_by(|p, q| q.1.times.total_cmp(&p.1.times));
            let keep = rs.iter().take(RULES).take_while(|r| r.1.times >= 0.02 * w.max(1e-12)).count();
            let rules_more = rs.len() - keep;
            let rules_more_times = rs.iter().skip(keep).map(|r| r.1.times).sum();
            rs.truncate(keep);
            let prog = |st: &St| (st.r, st.mods.iter().filter(|m| m.k == K_OK).count(), st.mods.len(), st.mods.iter().filter(|m| m.k == K_BLK).count());
            rs.sort_by(|p, q| step_rank[p.0].cmp(&step_rank[q.0]).then(prog(&sts[p.0]).cmp(&prog(&sts[q.0]))).then(q.1.times.total_cmp(&p.1.times)));
            Milestone { label: names(m), locked: if m == DONE { usize::MAX } else { m.count_ones() as usize }, done: m == DONE, good: m != DONE && m & !ST_OK_BITS == 0, dead: stage_dead(md, m), entries: w, spend: spend.get(&a).copied().unwrap_or(0.0), value: if w > 0.0 { vw / w } else { 0.0 }, clean: if w > 0.0 { cw / w } else { 0.0 }, uses: us.into_iter().map(|x| x.1).collect(), rules: rs.into_iter().map(|x| x.1).collect(), rules_more, rules_more_times, fractured: if m == DONE { vec![] } else { (0..md.k).filter(|&i| m & (1 << i) != 0).collect() }, rungs: if m == DONE { vec![] } else { rungs_of(&rung, a, w, &|t: &[usize]| hold_of(t, &oks, &goal, &open, edges, selfp, &fcomp)) } }
        })
        .collect();
    for o in &mut out {
        if o.done {
            o.locked = out_max_locked(&order) + 1;
        }
    }
    let mut es: Vec<MilestoneEdge> = flows.into_iter().filter(|(_, v)| *v > 1e-12).map(|((a, b), flow)| MilestoneEdge { from: a, to: b, flow }).collect();
    es.sort_by(|p, q| q.flow.total_cmp(&p.flow));
    let mut bs: Vec<Brick> = bricks
        .into_iter()
        .map(|(t, (times, _, i, a))| Brick { targets: t.iter().map(|x| x.0).collect(), fractured: t.iter().filter(|x| x.1).map(|x| x.0).collect(), label: state_label(md, &sv.req, &sts[i]), times, stage: a })
        .collect();
    bs.sort_by(|p, q| q.times.total_cmp(&p.times));
    bs.truncate(BRICKS);
    (out, es, bs)
}
/// A stage's rungs (`Milestone::rungs`) from the arrivals by (stage, targets on the item).
type RungArr = HashMap<(usize, Vec<(usize, bool)>), (f64, f64, f64, Vec<(usize, f64)>)>;
fn rungs_of(rung: &RungArr, a: usize, w: f64, hold: &dyn Fn(&[usize]) -> Vec<f64>) -> Vec<Rung> {
    let mut rs: Vec<(Rung, &Vec<(usize, f64)>)> = rung
        .iter()
        .filter(|((b, _), e)| *b == a && e.2 >= 0.01 * w.max(1e-12))
        .map(|((_, t), e)| (Rung { targets: t.iter().map(|x| x.0).collect(), fractured: t.iter().filter(|x| x.1).map(|x| x.0).collect(), entries: e.2, value: e.0 / e.2, clean: e.1 / e.2, hold: 0.0 }, &e.3))
        .collect();
    rs.sort_by(|p, q| q.0.entries.total_cmp(&p.0.entries));
    rs.truncate(RUNGS);
    // The hold chance only for the rungs listed (one pass over the chain each).
    let mut rs: Vec<Rung> = rs
        .into_iter()
        .map(|(mut r, arr)| {
            if !r.targets.is_empty() {
                let h = hold(&r.targets);
                r.hold = arr.iter().map(|&(j, x)| x * h[j]).sum::<f64>() / r.entries.max(1e-300);
            }
            r
        })
        .collect();
    rs.sort_by(|p, q| p.targets.len().cmp(&q.targets.len()).then(q.entries.total_cmp(&p.entries)));
    rs
}
/// Per state, the chance good play finishes without first losing any of `t` (from the item) or starting
/// over: 1 when finished, 0 once one of them is gone or on a start-over; within an attempt, settled like
/// the clean-finish chance.
fn hold_of(t: &[usize], oks: &[Vec<(usize, bool)>], goal: &[bool], open: &[bool], edges: &[Vec<(usize, f64)>], selfp: &[f64], comp: &(Vec<u32>, usize)) -> Vec<f64> {
    let held: Vec<bool> = (0..oks.len()).map(|j| open[j] && t.iter().all(|i| oks[j].iter().any(|x| x.0 == *i))).collect();
    finish_chance(&held, goal, edges, selfp, comp)
}
/// The components of the chain among `open` states (`sccs`), shared by every `finish_chance` on a
/// subset of them: a subset's components refine these, so their order still puts successors first.
fn finish_sccs(open: &[bool], edges: &[Vec<(usize, f64)>]) -> (Vec<u32>, usize) {
    let mut ptr = vec![0usize; open.len() + 1];
    let mut cols: Vec<u32> = vec![];
    for i in 0..open.len() {
        if open[i] {
            cols.extend(edges[i].iter().map(|&(j, _)| j as u32));
        }
        ptr[i + 1] = cols.len();
    }
    sccs(&ptr, &cols)
}
/// Per state, the chance of reaching a goal: 1 on a goal, 0 on a state not `open`, else
/// Σ p·h / (1 − self). Solved component by component (`scc_solve`; `comp` from `finish_sccs` over
/// these or more states), else by Gauss-Seidel, later states first (they were met from earlier ones).
/// Gauss-Seidel alone takes ~16k sweeps (~6 s) per call on a 67k-state ring.
fn finish_chance(open: &[bool], goal: &[bool], edges: &[Vec<(usize, f64)>], selfp: &[f64], comp: &(Vec<u32>, usize)) -> Vec<f64> {
    let n = open.len();
    let init: Vec<f64> = goal.iter().map(|&g| if g { 1.0 } else { 0.0 }).collect();
    let mut ptr = vec![0usize; n + 1];
    let (mut cols, mut ps): (Vec<u32>, Vec<f64>) = (vec![], vec![]);
    for i in 0..n {
        if open[i] {
            let d = (1.0 - selfp[i]).max(1e-12);
            for &(j, p) in &edges[i] {
                cols.push(j as u32);
                ps.push(p / d);
            }
        }
        ptr[i + 1] = cols.len();
    }
    let c: Vec<f64> = (0..n).map(|i| if open[i] { 0.0 } else { init[i] }).collect();
    let mut h = vec![0.0; n];
    if scc_solve(&ptr, &cols, &ps, &comp.0, comp.1, &c, &mut h, 1e-12, 1000, 300).is_some() {
        return h;
    }
    let mut h = init;
    for _ in 0..100_000 {
        let mut d: f64 = 0.0;
        for j in (0..n).rev() {
            if !open[j] {
                continue;
            }
            let v = ptr_row(&ptr, &cols, &ps, j, &h);
            d = d.max((v - h[j]).abs());
            h[j] = v;
        }
        if d < 1e-12 {
            break;
        }
    }
    h
}
fn ptr_row(ptr: &[usize], cols: &[u32], ps: &[f64], j: usize, h: &[f64]) -> f64 {
    (ptr[j]..ptr[j + 1]).map(|k| ps[k] * h[cols[k] as usize]).sum()
}
/// Brick kinds listed (`Playbook::bricks`).
const BRICKS: usize = 8;
fn out_max_locked(order: &[u32]) -> usize {
    order.iter().filter(|&&m| m != u32::MAX).map(|m| m.count_ones() as usize).max().unwrap_or(0)
}

fn choices(md: &mut Model, sv: &Solved, moves: &[Move], s: &St) -> Vec<Choice> {
    let key = key_num(md, s);
    if sv.val(key).is_none() || is_goal(md, s) {
        return vec![];
    }
    let (rst, _) = restart_of(md, &sv.req);
    let start = key_num(md, &rst);
    let mut out = vec![];
    if key != start {
        if let Some(v0) = sv.val(start) {
            let (rc, rd) = restart_cost(md, &sv.req, s);
            out.push(Choice { label: restart_label(md, &sv.req).into(), mv: -1, q: rc + v0, cost: rd, bound: false });
        }
    }
    for (mi, mv) in moves.iter().enumerate() {
        if let Some((_, q, bound, _)) = move_dist(md, sv, s, mv) {
            out.push(Choice { label: mv.label.clone(), mv: mi as i16, q, cost: mv.price, bound });
        }
    }
    out.sort_by(|a, b| a.q.total_cmp(&b.q));
    out
}

/// Whole playbooks (every row) of kept solves by (solve, root): the Solver, the emulator's guide and
/// the Crafts view ask for the same one again with another `max` (the pasted-item panel twice per
/// change). A solve's playbook doesn't change while it's kept.
fn kept_playbook(id: u64, root: u128, f: impl FnOnce() -> Playbook) -> std::sync::Arc<Playbook> {
    type Kept = Vec<(u64, u128, std::sync::Arc<Playbook>)>;
    static PLAYBOOKS: std::sync::Mutex<Kept> = std::sync::Mutex::new(Vec::new());
    if let Some(p) = PLAYBOOKS.lock().unwrap_or_else(|e| e.into_inner()).iter().find(|e| e.0 == id && e.1 == root) {
        return p.2.clone();
    }
    let p = std::sync::Arc::new(f());
    let mut kept = PLAYBOOKS.lock().unwrap_or_else(|e| e.into_inner());
    kept.retain(|e| !(e.0 == id && e.1 == root));
    kept.push((id, root, p.clone()));
    if kept.len() > 6 {
        kept.remove(0);
    }
    p
}
impl Playbook {
    /// The first `max` rows; the rest counted in `more` / `more_spend`.
    fn trimmed(&self, max: usize) -> Playbook {
        let n = self.rows.len().min(max);
        Playbook {
            rows: self.rows[..n].to_vec(),
            more: self.more + (self.rows.len() - n),
            more_spend: self.more_spend + self.rows[n..].iter().map(|r| r.spend).sum::<f64>(),
            spend: self.spend,
            div: self.div,
            clicks: self.clicks,
            bases: self.bases,
            states: self.states,
            partial: self.partial,
            milestones: self.milestones.clone(),
            edges: self.edges.clone(),
            bricks: self.bricks.clone(),
            sold: self.sold,
            extracted: self.extracted,
            steps: self.steps.clone(),
        }
    }
}

/// Answers about a kept solve.
pub fn query(id: u64, q: &Query) -> Result<QueryOut> {
    let sv = kept(id)?;
    let mut md = build(&sv.pool, &sv.req)?;
    let (moves, _) = move_list(&md, &sv.req);
    let mut out = QueryOut { answers: q.items.iter().map(|it| answer(&mut md, &sv, it)).collect(), ..Default::default() };
    if let Some(r) = &q.route {
        let from = match &r.from {
            Some(it) => match classify(&md, &sv.req, it) {
                Ok((s, None)) => Some(s),
                _ => None,
            },
            None => None,
        };
        out.route = Some(if r.from.is_some() && from.is_none() { vec![] } else { route(&mut md, &sv, &moves, from, r.max.unwrap_or(16)) });
    }
    if let Some(r) = &q.playbook {
        let from = r.from.as_ref().and_then(|it| match classify(&md, &sv.req, it) {
            Ok((s, None)) => Some(s),
            _ => None,
        });
        if r.from.is_none() || from.is_some() {
            let root = from.as_ref().map(|s| key_num(&md, s)).unwrap_or_else(|| key_num(&md, &fresh()));
            let full = kept_playbook(id, root, || playbook(&mut md, &sv, &moves, from, usize::MAX, 300_000));
            out.playbook = Some(full.trimmed(r.max.unwrap_or(14)));
        }
    }
    if let Some(it) = &q.choices {
        out.choices = Some(match classify(&md, &sv.req, it) {
            Ok((s, None)) => choices(&mut md, &sv, &moves, &s),
            _ => vec![],
        });
    }
    Ok(out)
}

/// A request's pool: inline, else by id from the crafting data.
pub fn run(req: &Req, cancel: &dyn Fn() -> bool) -> Result<Out> {
    run_with(req, cancel, &|_| {})
}
/// `run` reporting progress.
pub fn run_with(req: &Req, cancel: &dyn Fn() -> bool, progress: &dyn Fn(&Progress)) -> Result<Out> {
    if let Some(p) = &req.pool {
        return solve_with(p, req, cancel, progress);
    }
    let id = req.pool_id.as_deref().ok_or_else(|| anyhow::anyhow!("no pool in the request"))?;
    let d = super::data()?.ok_or_else(|| anyhow::anyhow!("Download the crafting data first (Craft tab)."))?;
    let p = d.pools.get(id).ok_or_else(|| anyhow::anyhow!("no base \"{id}\" in the crafting data"))?;
    solve_with(p, req, cancel, progress)
}
