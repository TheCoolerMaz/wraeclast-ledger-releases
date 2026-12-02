/**
 * Crafting solver, the page's side. The solver itself is Rust
 * (`src-tauri/src/craft/solver.rs`): for a base, an item level and target mods (each "this tier or
 * better") it works out the expected currency to finish when you play the best move after every
 * roll, and keeps the result. The page sends items and reads answers (`craft_plan_query`): an
 * item's value and best move, a pending reveal's advice, the route, the moves from an item. This
 * file holds the request and answer shapes and turns emulator items into what Rust reads; the
 * emulator check (the policy played on src/craftSim.ts, the rules' independent implementation)
 * is src/craftCheck.ts.
 */
import type { Item, Pool, Step } from "../craftSim";

export interface Target {
  text: string;
  affix: "prefix" | "suffix";
  /** Wanted: this tier number or better (1 = the highest). */
  maxTier: number;
  /** "At least N of these": in a PlanInput, the index into `groups`; in the panel's list (and its
   * preference, saved views), any id shared by the group's members, with `need` on each. */
  group?: number;
  need?: number;
}
/** Most targets a request takes, group members included (Rust `MAX_TARGETS`). */
export const MAX_TARGETS = 15;
/** The panel's targets as the request's: groups of two or more members numbered in order of their
 * first member (need clamped to 1 … members), the rest each on its own; `need` left out. */
export function goalOf(list: Target[]): { targets: Target[]; groups: { need: number }[] } {
  const size = new Map<number, number>();
  for (const t of list) if (t.group != null) size.set(t.group, (size.get(t.group) ?? 0) + 1);
  const at = new Map<number, number>();
  const groups: { need: number }[] = [];
  const targets = list.map(({ group, need, ...t }) => {
    if (group == null || (size.get(group) ?? 0) < 2) return t;
    let g = at.get(group);
    if (g == null) {
      g = groups.length;
      at.set(group, g);
      groups.push({ need: Math.min(Math.max(1, Math.round(need ?? 1)), size.get(group)!) });
    }
    return { ...t, group: g };
  });
  return { targets, groups };
}
/**
 * Why a goal can't fit on a rare of this base (Rust `build`'s refusal, worked out before solving),
 * else null. `half` = the pool's rare limit per side, `delta` = the base's affix-limit implicits;
 * `magic` = the craft stays magic (1 per side, a "−N" taking it lower, as Rust's `mlim`).
 * Each group needs at least need − (its members on the other side) on a side.
 */
export function goalFit(
  list: Target[],
  half: number,
  delta: [number, number],
  baseName: string,
  magic = false,
): string | null {
  const { targets, groups } = goalOf(list);
  const lim = magic
    ? [Math.max(0, 1 + Math.min(0, delta[0])), Math.max(0, 1 + Math.min(0, delta[1]))]
    : [Math.max(0, half + delta[0]), Math.max(0, half + delta[1])];
  const gs: { sides: number[]; need: number }[] = groups.map((g) => ({ sides: [], need: g.need }));
  for (const t of targets) {
    const side = t.affix === "prefix" ? 0 : 1;
    if (t.group == null) gs.push({ sides: [side], need: 1 });
    else gs[t.group].sides.push(side);
  }
  const total = gs.reduce((s, g) => s + g.need, 0);
  const holds = `A ${magic ? "magic" : "rare"} ${baseName} holds ${lim[0]} prefix${lim[0] === 1 ? "" : "es"} and ${lim[1]} suffix${lim[1] === 1 ? "" : "es"}`;
  if (total > lim[0] + lim[1]) return `${holds}: this goal needs ${total} mods.`;
  for (const si of [0, 1]) {
    const n = gs.reduce((s, g) => s + Math.max(0, g.need - g.sides.filter((x) => x !== si).length), 0);
    if (n > lim[si]) return `${holds}: this goal needs at least ${n} ${si === 0 ? "prefixes" : "suffixes"}.`;
  }
  return null;
}
export interface PlanAllow {
  greater: boolean;
  perfect: boolean;
  omens: boolean;
  essences: boolean;
  /** Chaos Orb + Omen of Whittling (and the level bands it needs). */
  whittling?: boolean;
  /** Whittling with a level band per distinct target level; off = at most `WHITTLE_EDGES` of them (the
   * default: the same answer on every bench craft, in half the time). */
  exactWhittle?: boolean;
  fracture?: boolean;
  bones?: boolean;
  /** The craft stays magic: Transmutation, Augmentation and Annulment only, the goal on a magic item
   * (Rust `maxRarity` 1; e.g. slamming Dueling Wands for +spell skills without ever going rare). */
  magicOnly?: boolean;
}
export interface PlanInput {
  pool: Pool;
  ilvl: number;
  targets: Target[];
  /** "At least N of these" groups, named by the targets' `group` (`goalOf`). */
  groups?: { need: number }[];
  /** Divine per item name (exchange valuation); a move with an unpriced item isn't offered. */
  prices: Record<string, number>;
  /** Price of a new base (start over). */
  basePrice: number;
  /** Start over buys another of the first starting item at this price instead of a new base. */
  restartPrice?: number;
  /** Divine per click: the solve minimises expected divine + this × expected clicks (0 / absent =
   * divine only). A click = one item used, a bone's reveal pick, an Echoes throw-back. */
  clickPrice?: number;
  /** Clicks a start over takes (buying another base or starting item); Rust's default 1. */
  restartClicks?: number;
  allow: PlanAllow;
  /** Spawn weight of each desecrated mod in a reveal (the emulator's setting). */
  desecratedWeight?: number;
  /** The base type (its "±N Modifier(s) allowed" implicit changes the rare limits); none = half the pool's total. */
  base?: string;
  /** Catalyst quality the finished item needs (rings / amulets). */
  quality?: QualityGoal | null;
  /** What items given up on sell for: starting over from an item with an entry's targets credits it. */
  salvage?: Salvage[];
}
/** A sale price for items given up on (Rust `Salvage`): those carrying `targets` at a wanted tier,
 * `fractured` of them fractured (indices into the request's targets). */
export interface Salvage {
  targets: number[];
  fractured: number[];
  price: number;
}
/** At least `min`% quality of this catalyst type ("Sibilant": its item is "Sibilant Catalyst"). */
export interface QualityGoal {
  catalyst: string;
  min: number;
}

export const PLANNER_ASSUMPTIONS = [
  "Crafted targets (a mod only an essence or an Alloy gives) come from that essence or Alloy (Alloys act like Perfect essences: a random mod removed first). An item holds one crafted mod; two need Astrid's Creativity, a move on a rare (counted before the essence's own removal, as the emulator does).",
  "Quality goal (rings / amulets): catalysts fill to the goal in one move (one type; the cap is 20%, 40% while Essence of the Breach's crafted \"+20% to Maximum Quality\" is on the item). Quality stays when that mod is removed and through every other move. Catalyst quality raises matching mods' values × (1 + quality %), rounded down (+3 spell skills is +4 from 34%). A pasted item's quality of the goal's type counts as reached, 20%, or none.",
  "The odds of every move are the emulator's: the same pool weights, minimum mod levels (with the top-tier exception), tag exclusivity, magic 1 + 1 (less a base's \"−N allowed\": an Absent Amulet holds nothing while magic), uniform removal, bones and their reveal, fracturing.",
  "Mods that aren't targets aren't tracked one by one: each takes its group's expected weight (Σw² / Σw over that side's other groups) out of the next draw, and their tags don't block anything. A fractured one remembers whether it's in an essence's group (that essence can't apply again).",
  "Whittling: each other mod carries a level band, how many of the targets' wanted levels its own level is at or above (each target at its lowest wanted tier's level, so the solver only whittles when the real item is safe too), set when it lands and never changed. Whittling takes the lowest-band mod below the lowest wanted mod (ties at random), else the lowest wanted mod. By default the bands use at most 2 of the targets' levels (a band that straddles a line counts as not below it, so the plan stays safe; on the bench crafts the same answer in about half the time); \"exact Whittling levels\" uses all of them.",
  "Sale prices you count for items given up on (What the bricks are): starting over from an item carrying a priced set of targets sells it for the dearest price that matches, at most a new base's price back. Finished items aren't sold: the cost is per finished item you keep.",
  "A bone's reveal keeps whichever of its three options leaves the least to pay; the three are treated as independent draws (the game draws three of different groups). A lord omen makes one of them that lord's; Omen of Abyssal Echoes is a bone variant of its own, paid on every use (it must be active before the reveal), and throws the three back once when the best is worse than a fresh three.",
  "A mod that shares a group with a target blocks it until it's removed; one that blocks two targets counts as blocking the first.",
  "Essences with one mod on the base are moves (one crafted mod per item). An essence whose mod would block a target isn't offered.",
  'A base type\'s "±N Prefix / Suffix Modifier(s) allowed" implicit changes the rare limits.',
  '"At least N of these" groups: done when every group has N of its members at a wanted tier (a target on its own is a group of one). A member at a wanted tier counts as a wanted mod everywhere, beyond N too: Whittling\'s line is the lowest of them, and a filler below it goes first.',
  "Starting over from an item with Astrid's Creativity in it uses an Orb of Extraction first when Astrid's is worth more than the Orb (game data: it \"Destroys an Equipment item, returning any non Socket-Bound Augments socketed in it\"; Astrid's isn't socket-bound): Astrid's price back, less the Orb's.",
  "Not modelled: corruption, runes other than Astrid's Creativity, the Abyss mark. Costs are the Currency Exchange valuation; a move with an unpriced item isn't offered. Start over = buy a new base at its price.",
];

/** What Rust reads of an emulator item (craft::solver::PlanItem): rarity, item level, flags, mods. */
export interface PlanItem {
  rarity: number;
  ilvl: number;
  corrupted?: boolean;
  sanctified?: boolean;
  craftedLimit?: number;
  mods: {
    text: string;
    affix: string;
    tier: number;
    level: number;
    families: string[];
    fractured?: boolean;
    desecrated?: boolean;
    crafted?: boolean;
    unrevealed?: boolean;
  }[];
  /** For a pending reveal: the lord omen the bone carried. */
  lord?: string | null;
  /** Catalyst quality (rings / amulets). */
  catalyst?: { name: string; quality: number };
}
export const planItem = (it: Item, lord?: string | null): PlanItem => ({
  rarity: it.rarity,
  ilvl: it.ilvl,
  ...(it.corrupted ? { corrupted: true } : {}),
  ...(it.sanctified ? { sanctified: true } : {}),
  ...(it.craftedLimit ? { craftedLimit: it.craftedLimit } : {}),
  ...(it.catalyst ? { catalyst: it.catalyst } : {}),
  mods: it.mods.map((m) => ({
    text: m.text,
    affix: m.affix,
    tier: m.tier,
    level: m.level,
    families: m.families,
    ...(m.fractured ? { fractured: true } : {}),
    ...(m.desecrated ? { desecrated: true } : {}),
    ...(m.crafted ? { crafted: true } : {}),
    ...(m.unrevealed ? { unrevealed: true } : {}),
  })),
  ...(lord ? { lord } : {}),
});

/** A move as Rust offers it: the emulator step to apply, its lord omen and Echoes price (bones). */
export interface PlanMove {
  label: string;
  cost: number;
  step: Step;
  lord: string | null;
  echoes: number | null;
  /** A bone with a Fracturing Orb before the reveal. */
  fracture?: boolean;
  /** The items one use takes (for icons and the spend tally). */
  items?: string[];
  /** Clicks per use (one per item, + a bone's reveal pick). */
  clicks?: number;
  /** Echoes' throw-back price as the solve weighs it (+ a click at the click price). */
  echoesQ?: number;
}
/** A finished solve (craft::solver::Out); `id` names it for `craft_plan_query`. */
export interface SolveOut {
  id: number;
  /** Expected divine to finish from a new base, the base not included (null: no route). */
  startValue: number | null;
  converged: boolean;
  sweeps: number;
  ms: number;
  expanded: number;
  states: number;
  moves: PlanMove[];
  unpriced: string[];
  merged: number[][];
  /** Set when the exact solve was too big and Whittling's level bands were cut to this many edges. */
  levelEdges?: number;
  /** Solved with lazy moves to fit the entry limit (the same answer, slower; Rust `Out.lazy`). */
  lazy?: boolean;
}
export interface Answer {
  error?: string;
  /** Expected divine to finish (absent: off what the solve worked out). */
  v?: number;
  /** The best move's index; -1 = start over; -3 = not worked out. */
  best?: number;
  goal: boolean;
  label?: string;
  /** The item as the milestones' decision tables name it, and its milestone. */
  pattern?: string;
  stage?: string;
  /** The targets on the item at a wanted tier, by short name, sorted (Rust `Answer::held`). */
  held?: string[];
  /** A bone's mod waiting to be revealed; `e0` = a fresh three's expected value (Echoes compares with it). */
  pending?: { side: "prefix" | "suffix"; floor: number };
  e0?: number;
  /** Divine starting over from this item gets back by selling it (the request's `salvage`), or with
   * `extract` by taking Astrid's Creativity out with an Orb of Extraction (net of the Orb). */
  salvage?: number;
  extract?: boolean;
}
/** Where a move can land, grouped by what to do next (craft::solver::Outcome). */
export interface Outcome {
  /** forward = less left to pay; done; same = nothing changed (the move again); "no closer" = as much
   * or more left (carry on); bricked = recovering beats rolling on (annul back down or start over). */
  kind: "forward" | "done" | "same" | "no closer" | "bricked";
  /** The best move from there. */
  then: string;
  p: number;
  /** Expected divine to finish from there (range over the group's states). */
  lo: number;
  hi: number;
  states: string[];
  more: number;
}
/** One step of the likeliest way through: the item, the move, why it won, where it lands. */
export interface RouteRow {
  state: string;
  /** Expected divine to finish from this item. */
  value: number;
  move: string;
  cost: number;
  q: number;
  /** The next best moves (and a new base) with their expected cost to finish. */
  alts: { label: string; q: number; bound: boolean }[];
  /** A new base and everything after it (its price included). */
  fresh: number | null;
  forward: number;
  outcomes: Outcome[];
  /** The item's step in the plan in steps (a `Playbook.steps` label): Steps shows the row under it. */
  step: string;
}
/** Every situation good play passes through, its move, uses and spend per finished item. */
export interface Playbook {
  rows: { state: string; move: string; times: number; spend: number; lo: number; hi: number }[];
  more: number;
  more_spend: number;
  spend: number;
  /** `spend` in divine and in clicks (spend = div + the click price × clicks; the root's base not included). */
  div: number;
  clicks: number;
  bases: number;
  states: number;
  partial: boolean;
  /** The craft by what's fractured (fractured mods: only a new base takes them away). */
  milestones: Milestone[];
  /** Times per finished item the craft moves between milestones (`to` null = bricked: a new base). */
  edges: { from: number; to: number | null; flow: number }[];
  /** The items good play starts over on, likeliest first, lumped by the targets on them (indices into
   * the request's targets, and those of them fractured): what a brick could be sold as. */
  bricks: { targets: number[]; fractured: number[]; label: string; times: number; stage: number }[];
  /** Divine per finished item got back by selling items given up on, or by taking Astrid's Creativity
   * out of them with an Orb of Extraction (`div` is net of it). */
  sold: number;
  /** The part of `sold` that's Astrid's Creativity extracted (net of the Orbs). */
  extracted: number;
  /** The plan in steps: the item by progress only (rarity, targets in place, quality, crafted max-quality
   * mod), what's used there and where it goes (exit = step index, null = start over, and its share). */
  steps: {
    label: string;
    done: boolean;
    entries: number;
    uses: number;
    moves: [string, number][];
    exits: [number | null, number][];
  }[];
}
export interface Milestone {
  label: string;
  /** Fractured mods (the graph's layer); done = finished (one layer past the rest). */
  locked: number;
  done: boolean;
  /** Only targets fractured (else an unwanted mod or one in a target's slot). */
  good: boolean;
  /** A mod fractured in a target's slot: that target can't land. */
  dead: boolean;
  /** Times reached per finished item. */
  entries: number;
  /** Divine per finished item spent here (the new base after a brick here included). */
  spend: number;
  /** Expected divine to finish on arrival. */
  value: number;
  /** The chance of finishing from arrival without starting over. */
  clean: number;
  /** What the player uses here (in the order first used): per finished item and spend. */
  uses: { move: string; times: number; spend: number }[];
  /** What to do here: if the item is like this (`when`), the moves used (share) and, when more
   * than one, the visible detail that decides if one does; the exact situations behind it. */
  rules: {
    when: string;
    times: number;
    moves: [string, number][];
    split: { test: string; yes: string; no: string; agree: number } | null;
    detail: [string, string, number][];
    detail_more: number;
  }[];
  rules_more: number;
  rules_more_times: number;
  /** Targets fractured at a wanted tier in this stage (indices into the request's targets). */
  fractured: number[];
  /** Progress within the stage: the item by the targets on it (fractured or not), times it comes to carry
   * just those per finished item, divine left to pay then, the chance of finishing without a new base. */
  rungs: { targets: number[]; fractured: number[]; entries: number; value: number; clean: number; hold: number }[];
}
export interface Choice {
  label: string;
  /** The move's index; -1 = start over on a new base. */
  move: number;
  q: number;
  cost: number;
  bound: boolean;
}
export interface Query {
  items?: PlanItem[];
  route?: { from?: PlanItem; max?: number };
  choices?: PlanItem;
  playbook?: { from?: PlanItem; max?: number };
}
export interface QueryOut {
  answers: Answer[];
  route?: RouteRow[];
  choices?: Choice[];
  playbook?: Playbook;
}

/** The solve's request (craft::solver::Req): the pool by id from the app's crafting data, or inline. */
/**
 * Whittling's level band edges by default: exact bands gain little for a large performance cost. Exact bands vs 2 edges:
 * ring T1 life + T1 fire and the Absent Amulet identical (2 target levels: 2 edges are exact), bow 4
 * targets 1783.0809 both (149k → 101k states, 16.7 → 12.4 s), bow 5 targets 3006.7537 both (255k → 195k,
 * ~44 → 22.9 s); 1 edge was +1.1% / +4.7% on the bows.
 */
export const WHITTLE_EDGES = 2;
export function rustReq(input: PlanInput, start: Item[] = [], poolId?: string) {
  const { pool, ...rest } = input;
  // Limits: 15 minutes, 3 M states, 600 M transition entries (normal-move equivalents, ~7.2 GB at
  // most). The six-target Dueling Wand with Whittling converges inside them: 1,309,501 states,
  // 360 s, 4 GB peak; the Rust defaults (5 min, 150 M entries) refuse it.
  // Whittling's level bands: at most `WHITTLE_EDGES` edges unless exact ones are asked for (Rust
  // `levelEdges`; a band straddling the line counts as not below it, so the plan stays safe).
  const edges =
    rest.allow.whittling && !rest.allow.exactWhittle && !rest.allow.magicOnly ? { levelEdges: WHITTLE_EDGES } : {};
  const rarity = rest.allow.magicOnly ? { maxRarity: 1 } : {};
  return {
    ...rest,
    ...edges,
    ...rarity,
    ...(poolId ? { poolId } : { pool }),
    start: start.map((it) => planItem(it)),
    timeMs: 900_000,
    maxStates: 3_000_000,
    maxEntries: 600_000_000,
  };
}
export type SolveReq = ReturnType<typeof rustReq>;
/** A running solve (craft::solver::Progress, "solve-progress" events at most every 150 ms). */
export interface SolveProgress {
  /** "mapping": a pass over good play working out the states it reaches; "planning": settling values. */
  phase: "mapping" | "planning";
  states: number;
  expanded: number;
  entries: number;
  passes: number;
  sweeps: number;
  /** Planning: the largest relative change in the last sweep (settled below 1e-7). */
  delta: number | null;
  /** Expected cost from a new base so far (a lower bound until the end). */
  estimate: number | null;
  ms: number;
}

/** What the Solver tab saves next to a solve (craft::saved keeps it as is) to show it again. */
export interface SavedView {
  /** One line for the list: base, item level, targets, base price. */
  summary: string;
  poolId: string;
  base: string | null;
  ilvl: number;
  targets: Target[];
  allow: PlanAllow;
  basePrice: number;
  /** With a click price: the divine part of the solve's cost from a new base (`Playbook.div`, base not
   *  included); `startValue` is divine + click price × clicks. */
  startDiv?: number;
  desecratedWeight?: number;
  quality?: QualityGoal | null;
  /** The prices it was solved at (the currency table is priced with them). */
  prices: Record<string, number>;
  /** The pasted starting item ("" = from a new base), and its signature as solved. */
  startText: string;
  startSig: string;
  fromItem: boolean;
  /** Start over bought another starting item at this price (the solve's `restartPrice`), and that item. */
  restartPrice?: number;
  restartItem?: Item;
  /** The starting item as solved (a solve from an item; older saves have only `startText`). */
  startItem?: Item;
  /** The click price and start-over clicks it was solved with (absent: 0 / 1). */
  clickPrice?: number;
  restartClicks?: number;
  /** Sale prices the solve counted (`PlanInput.salvage`). */
  salvage?: Salvage[];
  /** The skill the base grants (Lament / Portent / Absent Amulets: one of a list, as its implicit line);
   * not part of the solve (no currency changes it), only of what the base and the items are priced as. */
  granted?: string;
  /** The amulet's anointment the finished item gets (instilled after the craft; not part of the solve). */
  anoint?: string;
  /** A Twisted / Distorted Amulet's notables (it drops with two at random; "" = any): what the base and
   * the items are priced with, not part of the solve. */
  notables?: string[];
}
/** Sent on window after a saved solve is renamed ({from, to}): views holding it by name follow. */
export const SOLVE_RENAMED = "wl-solve-renamed";
export type SolveRenamed = CustomEvent<{ from: string; to: string }>;
/** A saved solve in the list (craft::saved::Info). */
export interface SavedInfo {
  name: string;
  /** Unix seconds. */
  saved: number;
  startValue: number | null;
  states: number;
  /** From a new base, bases included. */
  total: number | null;
  summary: string | null;
  bytes: number;
  /** The base's pool and base name (the view's `poolId` / `base`): the Crafts list's base filter. */
  poolId: string | null;
  base: string | null;
}
/** A saved solve opened: kept again in Rust (`out.id` is new), with its view and emulator check. */
export interface SavedOpen<P = unknown> {
  name: string;
  saved: number;
  out: SolveOut;
  view: SavedView;
  check: P | null;
}
