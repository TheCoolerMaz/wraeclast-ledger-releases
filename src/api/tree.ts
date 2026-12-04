// Passive tree (Tree view; `src-tauri/pob/tree.lua`) and the game's Build Planner export: PoB headless, local only.
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { LevelAt } from "./characters";

/** A passive node as PoB places it (tree units, y down). */
export interface TreeNode {
  id: number;
  /** Name (attribute nodes: "Attribute" until allocated, then the chosen one). */
  n: string;
  /** PoB node type: Normal | Notable | Keystone | Socket | ClassStart | AscendClassStart. */
  t: string;
  x: number;
  y: number;
  /** Stat lines. */
  sd: string[];
  /** Ascendancy it belongs to. */
  asc?: string;
  /** +5 to any Attribute (Str / Dex / Int chosen on allocation). */
  attr?: boolean;
  /** Class start: the classes starting here. */
  cls?: string[];
  /** Usable only while these nodes are allocated (e.g. Oracle's Unseen Path). */
  lock?: number[];
  /** Linked to nothing in the data. */
  iso?: boolean;
}

interface TreeClass {
  id: number;
  name: string;
  start: number;
  asc: { id: number; name: string; start: number }[];
}

/** `tree_data`: the saved build's tree (or PoB's default). Edge = [a, b] or [a, b, cx, cy, r] (arc). */
export interface TreeData {
  version: string;
  class: string;
  class_id: number;
  ascendancy: string | null;
  start: number;
  classes: TreeClass[];
  nodes: TreeNode[];
  edges: number[][];
  /** Allocated node ids (all: start, ascendancy, weapon sets). */
  alloc: number[];
  /** Weapon-set points: id → set (kept as in the build). */
  weapon: Record<string, number>;
  /** Allocated but not connected to the start through a jewel the optimiser can't use (kept). */
  floating: number[];
  /** Nodes a socketed jewel lets be allocated without a connection (From Nothing's keystone radius,
   * Intuitive Leap-likes): the optimiser may take or refund them on their own. */
  free?: number[];
  /** Allocated main-tree points the optimiser may move. */
  points: number;
  /** Main-tree points the character has at its level as PoB counts them: level − 1 + quest_points (the
   * quests whose zone level it has reached) + extra_points ("grants N passive skill points") −
   * weapon_points (the larger weapon set). */
  available: number;
  level: number;
  quest_points: number;
  extra_points: number;
  weapon_points: number;
  /** The game's gold per refunded point at this level (PoB's goldRespecPrices). */
  gold_per_refund?: number;
  /** Weapon-set points the level allows (its quest points + PoB's PassivePointsToWeaponSetPoints). */
  weapon_allowed?: number;
  /** Quest points by level: [zone level, points by then], ascending (PoB's quest data). */
  quest_levels?: [number, number][];
  bounds: [number, number, number, number];
}

/** The part of `TreeData` that depends only on the tree version (745 KB; `tree_data` sends it only
 * when the UI doesn't have that version's). */
export type TreeStatic = Pick<TreeData, "version" | "classes" | "nodes" | "edges" | "bounds">;

/** `tree_data`'s answer: the build's part (~0.4–5 KB), `overrides` = its nodes that draw differently
 * from the static ones (attribute choices …), and the static part when asked without it. */
export type TreePart = Omit<TreeData, "classes" | "nodes" | "edges" | "bounds"> & {
  overrides: TreeNode[];
  static?: TreeStatic;
};

/** A build's part put into its static part: the whole tree, as PoB exports it at once. */
export function joinTree(st: TreeStatic, part: TreePart): TreeData {
  const { overrides, static: _static, ...rest } = part;
  const by = new Map(overrides.map((n) => [n.id, n]));
  return {
    ...rest,
    classes: st.classes,
    nodes: st.nodes.map((n) => by.get(n.id) ?? n),
    edges: st.edges,
    bounds: st.bounds,
  };
}

/** The static tree last sent (kept while the app runs). */
let treeStatic: TreeStatic | null = null;

async function treeData(): Promise<TreeData> {
  // the static part this call can use: one kept meanwhile by a later call may be another version's
  const have = treeStatic;
  const part = await invoke<TreePart>("tree_data", { have: have?.version ?? null });
  const st = part.static ?? have;
  if (!st || st.version !== part.version) throw new Error(`no static tree for version ${part.version}`);
  if (part.static) treeStatic = part.static;
  return joinTree(st, part);
}

export interface TreeWeight {
  /** A PoB output stat, or "dps" = the build's DPS stat. */
  stat: string;
  weight: number;
}

export interface TreeFloor {
  stat: string;
  min: number;
}

/** `tree_skills`: the build's skill groups and PoB's DPS for each as the main skill. */
export interface TreeSkills {
  /** The build's main skill (socket group index, 1-based). */
  main: number;
  /** "FullDPS" when skills are ticked "Include in Full DPS" (the main skill doesn't matter then). */
  dps_stat: string;
  /** `needs_level`: the character level its gems need, when above the build's (it can't use it). */
  list: {
    index: number;
    label: string;
    dps: number;
    full_dps: boolean;
    slot?: string;
    source?: string;
    needs_level?: number;
  }[];
}

export interface OptimiseReq {
  mode: "improve" | "scratch";
  /** Socket group to count as the main skill for the run (default: the build's). */
  main_skill?: number;
  /** Points, or "available" = what the character has at its level. */
  budget?: number | "available";
  weights: TreeWeight[];
  floors: TreeFloor[];
  attributes: boolean;
  required: number[];
  avoid: number[];
  /** CPU seconds after which the run stops with the best so far; omitted (the Tree tab): it runs until no branch cut helps. */
  max_seconds?: number;
  /** Stats that mustn't end below the build's own value ("dps" = the DPS stat): the goal presets. */
  keep?: string[];
  /** My tree: each refund must raise the score by at least this many % (default 0: refunds are free). */
  refund_min_pct?: number;
  /** My tree: at most this many refunds. */
  max_refunds?: number;
  /** Next points: every current main-tree node required (nothing refunded); the budget's extra points only added. */
  keep_tree?: boolean;
}

export interface TreeProgress {
  phase: string;
  points: number;
  budget: number;
  score: number;
  evals: number;
  seconds: number;
}

export interface OptimiseResult {
  mode: "improve" | "scratch";
  /** The optimised main-tree points. */
  nodes: number[];
  added: number[];
  removed: number[];
  points: number;
  budget: number;
  current_points: number;
  unspent: number;
  /** Σ weight × ln(stat ÷ the build's stat) minus floor penalties; the build itself scores objective_before. */
  objective: number;
  objective_before: number;
  objective_search: number;
  dps_stat: string;
  before: Record<string, number>;
  after: Record<string, number>;
  /** `keep`: a goal's "at least what you have now". */
  floors: { stat: string; min: number; before?: number; after?: number; met: boolean; keep?: boolean }[];
  attributes_met: boolean;
  /** Option the added attribute nodes took. */
  attribute?: string;
  evals: number;
  seconds: number;
  eval_ms?: number;
  stopped: boolean;
  /** Only with a `max_seconds` request (CLI / tests): the Tree tab sends none. */
  timed_out: boolean;
  /** Stopped with the best so far because PoB's memory passed 3 GB (`mem_stop_mb`). */
  memory_stopped?: boolean;
  passes: number;
  /** Branch cuts tried after the single-point swaps (cut a node and what's behind it, regrow), and how many were kept. */
  reworks?: number;
  rework_wins?: number;
  /** The build with this tree, as a PoB build code. */
  code: string;
  connect_points: number;
  /** The skill whose DPS was optimised (the main skill for the run; the code keeps it). */
  main_skill?: string;
  /** Nodes PoB didn't keep when the tree was applied (its pathing rules); should be empty. */
  dropped: number[];
  /** Sockets kept because their jewel holds other nodes in place (From Nothing, Voices …). */
  held_sockets?: { id: number; jewel: string; nodes: number }[];
  /** Main-tree points refunded, the game's gold per refund at the character's level (PoB's
   * goldRespecPrices) and their product. */
  refunds?: number;
  gold_per_refund?: number;
  refund_gold?: number;
  /** The character's level and its main-tree points there (as PoB counts them). */
  level?: number;
  available?: number;
  quest_levels?: [number, number][];
  /** A Next points run (nothing refunded). */
  keep_tree?: boolean;
  /** Worker processes the branch rework ran on (Thorough runs). */
  workers?: number;
}

/** What the planner export takes (`tree.lua` "planner"). */
interface PlannerReq {
  name?: string;
  description?: string;
  /** Node ids listed as refunds in the description (the planner itself only marks what to take). */
  refund?: number[];
  notes?: boolean;
  /** A levelling order: node id → the level it's taken at (the planner's level_interval [level, 100]
   * and "Level N · step K" in its hover text) and → its step number. */
  levels?: Record<string, number>;
  order?: Record<string, number>;
}

/** A Build Planner Build object (GGG developer docs, "Build Planner", version 1). */
export interface PlannerBuild {
  name: string;
  author?: string;
  description?: string;
  ascendancy?: string;
  passives: ({ id: string; weapon_set?: number; additional_text?: string } | string)[];
  skills?: {
    id: string;
    support_skills?: ({ id: string; additional_text?: string } | string)[];
    additional_text?: string;
  }[];
}

/** The tree commands (one wrapper per Tauri command; `api` in index.ts joins every area's). */
export const treeCommands = {
  /** The static part comes once per tree version (`TreePart`). */
  treeData,
  /** `at`: a run on the character at another level (else the active build). */
  treeOptimise: (req: OptimiseReq, at?: LevelAt | null) =>
    invoke<OptimiseResult>("tree_optimise", { req, at: at ?? null }),
  treeStop: () => invoke<void>("tree_stop"),
  treeSkills: () => invoke<TreeSkills>("tree_skills"),
  /** The game's Build Planner JSON for a build code (an optimiser result's) or the saved build. */
  plannerBuild: (code: string | null, req: PlannerReq) => invoke<PlannerBuild>("planner_build", { code, req }),
  /** The game's BuildPlanner folder where it usually is (Windows Documents / Steam's Proton prefix). */
  plannerDir: () => invoke<string | null>("planner_dir"),
  /** Writes the build into the BuildPlanner folder (one file, replaced by the next send); the path written. */
  plannerSend: (dir: string, build: PlannerBuild, owner?: string) =>
    invoke<string>("planner_send", { dir, build, owner: owner ?? null }),
  onTreeProgress: (f: (p: TreeProgress) => void): Promise<UnlistenFn> =>
    listen<TreeProgress>("tree-progress", (e) => f(e.payload)),
};
