// Build-aware trade (Rust `pob.rs`): Path of Building headless, local only.
import { invoke } from "@tauri-apps/api/core";
import type { CharacterView } from "./characters";
import type { FilterState } from "./trade";

/** A stat listings can be sorted by (PoB's power stat list + resistances). */
export interface PobStatDef {
  stat: string;
  label: string;
  /** "Taken X damage": lower is better. */
  lower_better: boolean;
}

/** An equipped item (PoB's view: current variant, rolls applied). */
export interface PobItem {
  slot: string;
  name: string;
  /** Rare / unique name without the base. */
  title?: string;
  base?: string;
  rarity?: "normal" | "magic" | "rare" | "unique";
  quality?: number;
  ilvl?: number;
  corrupted?: boolean;
  /** Weapon set (1 / 2) of weapon slots and their jewel sockets. */
  set?: number;
  /** A tree jewel socket whose node isn't allocated. */
  inactive?: boolean;
  lines?: { t: string; k: string; unsupported?: boolean }[];
  /** The item as the game's plain Ctrl+C text. */
  text?: string;
}

/** A gem of a skill group as Path of Building has it. */
export interface SkillGem {
  name: string;
  level?: number | null;
  quality?: number | null;
  support?: boolean | null;
  /** Switched off in PoB. */
  disabled?: boolean | null;
  /** Not in PoB's gem data. */
  unknown?: boolean | null;
}
/** An enabled skill group of the build (gems, the level it needs when above the character's, main skill). */
export interface SkillGroup {
  index: number;
  label: string;
  needs_level?: number | null;
  main?: boolean | null;
  /** What grants a skill that isn't a gem: an item's name, a passive, "the weapon's default attack". */
  from?: string | null;
  gems?: SkillGem[];
}

/** An allocated passive (sidecar `summary`). */
interface PobPassive {
  id: number;
  name: string;
  kind: "keystone" | "notable" | "small";
  asc?: boolean;
}

/** Gem advice for the DPS skill (pob/gems.lua): PoB's DPS change in % for each. */
export interface GemAdvice {
  skill: string;
  group: number;
  dps_stat: string;
  dps: number;
  /** The skill gem's next level the character allows and 20% quality (not for item-granted skills). */
  active?: {
    name: string;
    level: number;
    quality: number;
    level_to?: number;
    level_pct?: number;
    quality_pct?: number;
  } | null;
  /** The group's supports: the DPS lost without each. */
  supports: { name: string; level?: number; pct?: number | null; disabled?: boolean }[];
  /** The enabled support worth the least. */
  weakest?: string | null;
  /** Support gems that would add DPS, best first, one per gem family. */
  candidates: {
    name: string;
    level: number;
    /** Added to the group (as if a socket were free). */
    add_pct?: number | null;
    /** A support of the same family the group has: tried in its place. */
    replaces?: string | null;
    replace_pct?: number | null;
    /** In place of the weakest support. */
    swap_pct?: number | null;
    /** Another skill group uses it. */
    used_by?: string | null;
    /** A lineage support (a unique gem). */
    lineage?: boolean | null;
  }[];
  tried: number;
  seconds: number;
}

/** A saved tree on a newer build of the character (before updating). */
export interface TreeCheck {
  id: string;
  name: string;
  nodes: number;
  dropped: number;
  at_level: boolean;
}

export interface PobBuild {
  class: string | null;
  ascendancy: string | null;
  level: number | null;
  nodes: number;
  passives?: PobPassive[];
  main_skill: string | null;
  /** PoB's own main skill when another is the main skill here: the character's chosen DPS skill, or the
   *  strongest when PoB's has no DPS. */
  pob_main_skill?: string | null;
  /** The character's chosen DPS skill is the main skill. */
  dps_skill_chosen?: boolean;
  /** The chosen DPS skill isn't usable in this build (auto counts instead). */
  dps_skill_missing?: string | null;
  /** Enabled skill groups with gems (the DPS skill picker). */
  skill_groups?: SkillGroup[];
  items: PobItem[];
  /** The weapon set PoB calculates with. */
  weapon_set?: number;
  /** "FullDPS" when a skill is ticked "Include in Full DPS" in PoB, else "CombinedDPS". */
  dps_stat: string;
  stats: PobStatDef[];
  /** Output with the equipped items. */
  base: Record<string, number>;
  /** Enabled skill groups whose gems need a higher level than the character's (usually another
   *  character's skills kept by PoB's import). */
  unusable_skills?: { label: string; needs_level: number }[];
}

interface PobSlotScore {
  slot: string;
  replaces: string | null;
  stats: Record<string, number>;
}

export interface PobScore {
  id: string;
  /** PoB item text the listing became. */
  text: string | null;
  slots: PobSlotScore[];
  error: string | null;
}

/** "Find best" for a slot (trade/find_best.rs, pob/findbest.lua). */
export interface FindBestRequest {
  slot: string;
  /** stat "dps" = the build's DPS stat. */
  weights: { stat: string; weight: number }[];
  resistances: boolean;
  attributes: boolean;
  corrupted: boolean;
  runes: boolean;
  /** Weighted-sum minimum as a percentage of the slot's item's own sum. */
  min_pct: number;
  /** Skill group whose DPS counts (Tree tab's "DPS from"); omitted = PoB's main skill. */
  main_skill?: number;
  /** Without main_skill: the skill with this label if usable (the Tree tab's pick), else PoB's main
   *  skill when it has DPS, else the strongest. */
  dps_skill?: string | null;
}

interface FindBestMod {
  id: string;
  /** Trade stat text ("#% increased Attack Speed"). */
  text: string;
  section: string;
  /** The line PoB was given, at `value` (the middle of the stat's range for the slot). */
  line: string;
  value: number;
  min: number | null;
  max: number | null;
  /** Σ weight × ln(stat ÷ stat on the blank base) × 100 with the mod alone at `value`. */
  worth: number;
  /** Per point of the stat (the trade weight before rounding). */
  weight: number;
  /** Shown stats' change from the blank base: percent, or points for resistances / stats at 0. */
  changes: Record<string, number>;
  /** At the top of its range: the roll, its worth, and that ÷ the per-point prediction (< 0.75 = a threshold). */
  top?: number | null;
  top_worth?: number | null;
  linearity?: number | null;
}

interface FindBest {
  slot: string;
  base: string;
  replaces: string | null;
  category: string;
  category_key: string;
  level: number | null;
  dps_skill: string | null;
  current: number;
  current_changes: Record<string, number> | null;
  stats: { stat: string; label: string; weighted: boolean; weight: number | null }[];
  dps_stat: string;
  mods: FindBestMod[];
  floors: { stat: string; id: string; label: string; min: number; why: string }[];
  tested: number;
  calcs: number;
  ms: number;
  current_text: string | null;
}

export interface FindBestOut {
  find: FindBest;
  /** The filter state (weighted-sum group + floors): for the Trade site ↗ link. */
  state: FilterState;
  ticked: number;
  min: number;
  current_sum: { sum: number; counted: number; read: number; lines: number; unweighted: string[] } | null;
  current_note: string | null;
}

export interface PobStatus {
  /** luajit or the PoB source missing. */
  problem: string | null;
  build: PobBuild | null;
  /** The saved build didn't load. */
  error: string | null;
  /** The active character (its active variant is `build`). */
  character?: CharacterView | null;
}

/** The pob commands (one wrapper per Tauri command; `api` in index.ts joins every area's). */
export const pobCommands = {
  pobStatus: () => invoke<PobStatus>("pob_status"),
  /** Loads a build code without saving it (to show what an update changes). */
  pobPreview: (code: string) => invoke<PobBuild>("pob_preview", { code }),
  pobGems: () => invoke<GemAdvice>("pob_gems"),
  /** Scores fetched listings (by id) against the saved build. Local only. */
  pobScore: (ids: string[]) => invoke<PobScore[]>("pob_score", { ids }),
  /** Copied items' text scored against the active character (`[id, text]`). */
  tradeFindBest: (req: FindBestRequest) => invoke<FindBestOut>("trade_find_best", { req }),
};
