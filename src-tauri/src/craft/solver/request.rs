//! What the page sends (`Request`: the base, targets, allowed currencies, prices) and what a solve returns (`Solution`).

use super::*;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Target {
    pub text: String,
    pub affix: String,
    #[serde(rename = "maxTier")]
    pub max_tier: u32,
    /// "At least N of these": the index of its group in `Request::groups` (none = a group of its own:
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
pub fn goal_groups(req: &Request) -> Result<Vec<(Vec<usize>, usize)>> {
    let mut out: Vec<(Vec<usize>, usize)> = vec![];
    let mut at: HashMap<u8, usize> = HashMap::new();
    for (i, t) in req.targets.iter().enumerate() {
        match t.group {
            None => out.push((vec![i], 1)),
            Some(g) => {
                let Some(gr) = req.groups.get(g as usize) else {
                    bail!(
                        "\"{}\" names group {}, but the request has {} groups.",
                        t.text,
                        g,
                        req.groups.len()
                    )
                };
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
            bail!(
                "A group of {} targets needs between 1 and {} of them (it asks for {}).",
                ms.len(),
                ms.len(),
                need
            );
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
pub struct Request {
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
/// The craft stays magic (`Request::max_rarity` 1 or 0).
pub fn magic_only(req: &Request) -> bool {
    req.max_rarity.is_some_and(|r| r < 2)
}
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Salvage {
    pub targets: Vec<usize>,
    #[serde(default)]
    pub fractured: Vec<usize>,
    pub price: f64,
}
pub(super) fn is_zero(x: &f64) -> bool {
    *x == 0.0
}
/// Clicks a start over takes (`Request::restart_clicks`).
pub(super) fn restart_clicks(req: &Request) -> f64 {
    req.restart_clicks.unwrap_or(1.0).max(0.0)
}
pub(super) fn click_price(req: &Request) -> f64 {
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
    /// The emulator's step (src/tabs/craft/craftSim.ts `Step`): what "Use" and the emulator check apply.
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
pub struct Solution {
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
    /// Solved with lazy moves to fit the state / entry limits (the same answer; `Request::lazy`). Defaulted:
    /// the page sends the summary back on Save, and solves saved before it lack it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub lazy: bool,
}
