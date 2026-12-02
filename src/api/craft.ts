// Crafting (Rust `craft/`): data files, the solver and saved solves, Craft of Exile imports.
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { BaseGroup, Pool } from "../tabs/craft/craftSim";
import type { CoeImport } from "../tabs/craft/recipes/craftImport";
import type { SearchData } from "../tabs/craft/search/searchKinds";
import type { Played } from "../tabs/craft/solver/craftCheck";
import type {
  Query,
  QueryOut,
  SavedInfo,
  SavedOpen,
  SavedView,
  SolveOut,
  SolveProgress,
  SolveReq,
} from "../tabs/craft/solver/craftPlanner";

/** Crafting data files (craft::Status): poe2db's pages + base list, or Craft of Exile's file. */
export interface CraftStatus {
  present: boolean;
  /** Age of the oldest file. */
  age_days: number | null;
  /** Missing or a week old: the download button is offered. */
  can_refresh: boolean;
  /** Craft of Exile's file: when it last changed (HTTP Last-Modified). */
  last_modified: string | null;
  source: string;
  /** Files missing or a week old, of `total`. */
  due: number;
  total: number;
}

/** A trade search read as the Solver's goal (Rust craft::trade_goal). */
export interface TradeGoal {
  poolId: string;
  /** The search's base type (null: it names none). */
  base: string | null;
  ilvl: number | null;
  /** In the Solver panel's form: a shared `group` id with `need` on each member. */
  targets: { text: string; affix: "prefix" | "suffix"; maxTier: number; group?: number; need?: number }[];
  /** The base's granted skill the search asks for (its implicit line, "Grants Skill: Level 12 Archmage"). */
  granted?: string | null;
  /** What each stat filter became; `used` = part of the goal. */
  read: { filter: string; became: string; used: boolean }[];
  leftOut: string[];
  notes: string[];
}

/** The craft commands (one wrapper per Tauri command; `api` in index.ts joins every area's). */
export const craftCommands = {
  craftStatus: () => invoke<CraftStatus>("craft_status"),
  /** Downloads the poe2db pages that are missing or a week old, 5 s apart (one click). */
  craftRefresh: () => invoke<CraftStatus>("craft_refresh"),
  onCraftProgress: (f: (p: { done: number; total: number; name: string }) => void): Promise<UnlistenFn> =>
    listen<{ done: number; total: number; name: string }>("craft-progress", (e) => f(e.payload)),
  /** Craft of Exile's file, needed only to read its simulator exports. */
  craftCoeStatus: () => invoke<CraftStatus>("craft_coe_status"),
  craftCoeRefresh: () => invoke<CraftStatus>("craft_coe_refresh"),
  craftBases: () => invoke<BaseGroup[] | null>("craft_bases"),
  craftPool: (id: string) => invoke<Pool | null>("craft_pool", { id }),
  /** What the in-game search box can match (cached poe2db pages; local). */
  craftSearchData: () => invoke<SearchData>("craft_search_data"),
  /** A Craft of Exile simulator export read against the crafting data (local). */
  craftImport: (text: string) => invoke<CoeImport>("craft_import", { text }),
  craftTradeGoal: (text: string, pool: string | null) => invoke<TradeGoal>("craft_trade_goal", { text, pool }),
  /** The crafting solver (Rust); a new solve or `craftSolveStop` stops the one running. */
  craftSolve: (req: SolveReq) => invoke<SolveOut>("craft_solve", { req }),
  craftSolveStop: () => invoke<void>("craft_solve_stop"),
  /** Answers about a kept solve: items, the route, the moves from an item. */
  craftPlanQuery: (id: number, q: Query) => invoke<QueryOut>("craft_plan_query", { id, q }),
  /** Saved solves (on disk, named; a name saved again is replaced). */
  craftSolveSave: (id: number, name: string, out: SolveOut, view: SavedView, check: Played | null) =>
    invoke<SavedInfo>("craft_solve_save", { id, name, out, view, check }),
  craftSolves: () => invoke<SavedInfo[]>("craft_solves"),
  craftSolveOpen: (name: string) => invoke<SavedOpen<Played>>("craft_solve_open", { name }),
  /** A saved solve's summary, view and check, its states not loaded (`out.id` is stale). */
  craftSolveMeta: (name: string) => invoke<SavedOpen<Played>>("craft_solve_meta", { name }),
  craftSolveRename: (from: string, to: string) => invoke<SavedInfo>("craft_solve_rename", { from, to }),
  craftSolveDelete: (name: string) => invoke<void>("craft_solve_delete", { name }),
  onSolveProgress: (f: (p: SolveProgress) => void): Promise<UnlistenFn> =>
    listen<SolveProgress>("solve-progress", (e) => f(e.payload)),
};
