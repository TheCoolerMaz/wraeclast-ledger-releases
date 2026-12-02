// Characters (Rust `characters.rs`): builds the user keeps, each with tree variants.
import { invoke } from "@tauri-apps/api/core";
import type { PobBuild, TreeCheck } from "./pob";
import type { PlannerBuild } from "./tree";

export const CURRENT_VARIANT = "current";

interface CharacterSummary {
  class: string | null;
  ascendancy: string | null;
  level: number | null;
  nodes: number;
  main_skill: string | null;
}

interface VariantView {
  id: string;
  name: string;
  /** Main-tree points. */
  nodes: number;
  /** Nodes that don't connect on the character's current base. */
  dropped: number[];
  /** A tree saved for another level: the character level it is for. */
  level: number | null;
}

/** A plan's gear template (src-tauri/pob/plans.lua archetypes). */
export interface TemplateSpec {
  archetype: string;
  class?: string | null;
  ascendancy?: string | null;
  /** "rare-2" (default) | "rare" | "bare". */
  mods?: string | null;
}

interface Archetype {
  id: string;
  name: string;
  class: string;
  ascendancy: string;
  defence: string;
  attr: string;
  weapons: string[];
  skills: string[];
}

export interface Archetypes {
  archetypes: Archetype[];
  classes: { name: string; ascendancies: string[] }[];
  modes: { id: string; label: string }[];
}

export interface CharacterView {
  id: string;
  name: string;
  kind: "real" | "plan";
  summary: CharacterSummary | null;
  template: TemplateSpec | null;
  /** Slots of a template plan holding the user's own item (or emptied). */
  own_slots: string[];
  /** What the template assumed or couldn't do. */
  notes: string[];
  variants: VariantView[];
  /** CURRENT_VARIANT or a variant id. */
  active: string;
  /** The Tree tab's state for this character (marks, settings, DPS skill, last result). */
  tree: unknown;
  /** The skill whose DPS counts (a skill group's label; null = PoB's main skill, or the strongest). */
  dps_skill?: string | null;
  /** Imported from the old single build: the old tree state is still to be moved in. */
  legacy: boolean;
  updated: number;
  /** When its base build was last pasted, imported or updated (unix seconds). */
  base_updated?: number | null;
  /** Character, variant and build: tells a result run on another tree apart. */
  key: string;
  /** The game character the base was imported from (PoB's lastCharacterHash = sha1 of its name). */
  game_hash: string | null;
}

/** One of a character's trees (`character_stops`): its own (CURRENT_VARIANT) or a saved one. */
export interface CharacterStop {
  id: string;
  level: number | null;
  nodes: number;
  dps_stat: string;
  base: Record<string, number>;
  main_skill: string | null;
}

export interface CharacterList {
  active: string | null;
  characters: CharacterView[];
}

/** A run at another level: the character at `level`, starting from the tree of `tree_from` (a build code). */
export interface LevelAt {
  id: string;
  level: number;
  tree_from?: string | null;
  /** Without tree_from: start from the tree in use (a picked saved tree), else the character's own. */
  from_active?: boolean;
}

/** "Current" or the variant's name. */
export function variantName(c: CharacterView, id = c.active): string {
  return c.variants.find((v) => v.id === id)?.name ?? "Current";
}

/** The characters commands (one wrapper per Tauri command; `api` in index.ts joins every area's). */
export const charactersCommands = {
  /** The character's base now and what a newer build does to its saved trees. */
  characterUpdateCheck: (id: string, code: string) =>
    invoke<{ now: PobBuild; trees: TreeCheck[] }>("character_update_check", { id, code }),
  charactersList: () => invoke<CharacterList>("characters_list"),
  characterAdd: (code: string, name?: string) => invoke<CharacterView>("character_add", { code, name: name ?? null }),
  /** `gameName`: the code came from the game; an app-made character name becomes it. */
  characterUpdate: (id: string, code: string, gameName?: string) =>
    invoke<CharacterView>("character_update", { id, code, gameName: gameName ?? null }),
  characterRename: (id: string, name: string) => invoke<CharacterView>("character_rename", { id, name }),
  characterSetDpsSkill: (id: string, skill: string | null) =>
    invoke<CharacterView>("character_set_dps_skill", { id, skill }),
  characterDelete: (id: string) => invoke<void>("character_delete", { id }),
  characterActivate: (id: string, variant?: string) =>
    invoke<CharacterView>("character_activate", { id, variant: variant ?? null }),
  characterSetTree: (id: string, tree: unknown) => invoke<CharacterView>("character_set_tree", { id, tree }),
  /** Saves the tree of a build code (an optimiser result's) as a variant of the character;
   * `level` = a tree for that level (an Optimise at a later level; a real character: above its own). */
  variantSave: (id: string, name: string, code: string, level?: number | null) =>
    invoke<CharacterView>("variant_save", { id, name, code, level: level ?? null }),
  /** Now and every saved tree: level and PoB's stats with the character's DPS skill (a load each). */
  characterStops: (id: string) => invoke<CharacterStop[]>("character_stops", { id }),
  /** The character's Build Planner file: the tree in use. */
  characterSend: (id: string, name?: string) => invoke<PlannerBuild>("character_send", { id, name: name ?? null }),
  characterCopyPlan: (id: string, name?: string) =>
    invoke<CharacterView>("character_copy_plan", { id, name: name ?? null }),
  characterNewPlan: (spec: TemplateSpec, level: number, name?: string) =>
    invoke<CharacterView>("character_new_plan", { spec, level, name: name ?? null }),
  characterSetLevel: (id: string, level: number) => invoke<CharacterView>("character_set_level", { id, level }),
  /** An item into a plan's slot: item text, or a fetched Trade listing's id; neither empties it. */
  characterEquip: (id: string, slot: string, item: { text?: string; listing?: string } | null) =>
    invoke<CharacterView>("character_equip", { id, slot, text: item?.text ?? null, listing: item?.listing ?? null }),
  characterResetSlot: (id: string, slot: string) => invoke<CharacterView>("character_reset_slot", { id, slot }),
  planArchetypes: () => invoke<Archetypes>("plan_archetypes"),
  variantRename: (id: string, variant: string, name: string) =>
    invoke<CharacterView>("variant_rename", { id, variant, name }),
  variantDelete: (id: string, variant: string) => invoke<CharacterView>("variant_delete", { id, variant }),
  /** Makes the tree of a build code the character's own tree (gear and the rest kept). */
  characterApplyTree: (id: string, code: string) => invoke<CharacterView>("character_apply_tree", { id, code }),
};
