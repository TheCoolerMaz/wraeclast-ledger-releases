// A recipe (the Craft of Exile import) as a goal the solver can plan: the item the recipe makes (its best outcome class's typical finished item, from the
// simulation) read as targets, each of its key mods (`Recipe.keyMods`, else its T1–T2 mods) at its
// tier or better; the recipe's base, item level and starting item; starting over buys another starting
// item at the recipe's price when it starts from more than a plain base. The Solver then solves it and
// "Craft it in the emulator" guides the emulator by that plan, with the recipe's cost shown beside it.
import { MAX_TARGETS, type QualityGoal, type Target } from "../solver/craftPlanner";
import { goalShare, type Recipe, type SimResult } from "./craftRecipes";
import { itemText, mulberry32, type Pool } from "../craftSim";

export interface PlanReq {
  /** A new request each time (the Solver takes each once). */
  n: number;
  poolId: string;
  base: string;
  ilvl: number;
  targets: Target[];
  /** The starting item as item text ("" = a new base). */
  startText: string;
  /** The new base's price; unset = the Solver's own for that base. */
  basePrice?: number;
  restartPrice?: number;
  /** The recipe, for the comparison line. */
  recipe?: RecipeCmp;
  /** The quality goal to solve with (null = none); unset = keep the one set on the Solver for that base.
   * Setting it keeps an earlier goal (Sibilant for a caster amulet) from riding along. */
  quality?: QualityGoal | null;
}

/**
 * A recipe's cost set against a plan for the same targets: what the recipe spends per finished item that
 * meets them (`perFinished` ÷ `share`; null when none do or it never finishes). The recipe's own cost per
 * finished item counts items of every outcome, and the goal is only its best one's.
 */
export interface RecipeCmp {
  name: string;
  /** Divine per finished item meeting the targets. */
  cost: number | null;
  /** Share of its finished items meeting the targets. */
  share: number;
  /** Divine per finished item of any outcome. */
  perFinished: number | null;
  /** The recipe slams with Omen of Catalysing Exaltation, which the solver doesn't offer. */
  catalysing: boolean;
}

export function recipeGoal(
  recipe: Recipe,
  pool: Pool,
  poolId: string,
  sim: SimResult,
  basePrice: number,
): Omit<PlanReq, "n"> | { error: string } {
  const cls = sim.classes[0];
  const ex = cls?.example;
  if (!ex) return { error: "The recipe never finishes in the simulation, so there's no finished item to plan for." };
  const mods = ex.mods.filter((m) => !m.unrevealed && m.text);
  const targets: Target[] = [];
  const seen = new Set<string>();
  const add = (t: Target) => {
    const k = `${t.affix}|${t.text}`;
    if (seen.has(k) || targets.length >= MAX_TARGETS) return;
    seen.add(k);
    targets.push(t);
  };
  if (recipe.keyMods) {
    // Each key-mod pattern as the recipe accepts it: the finished item's matching mods, and when the
    // pattern matches other mods on the same side too, "at least N of" all of them (N = how many the
    // finished item has), from the pattern's floor tier if it names one, else the item's loosest tier.
    let group = 0;
    for (const k of recipe.keyMods) {
      const hit = mods.filter((m) => k.re.test(m.text));
      if (!hit.length) continue;
      const sides = new Set<string>(hit.map((m) => m.affix));
      const tier = k.floorTier ?? Math.max(...hit.map((m) => m.tier));
      const texts = [
        ...new Map(
          pool.mods
            .filter((m) => sides.has(m.affix) && m.level <= recipe.ilvl && k.re.test(m.text))
            .map((m) => [`${m.affix}|${m.text}`, m]),
        ).values(),
      ];
      if (texts.length <= hit.length) {
        for (const m of hit)
          add({ text: m.text, affix: m.affix as "prefix" | "suffix", maxTier: k.floorTier ?? m.tier });
        continue;
      }
      group++;
      const from = targets.length;
      for (const m of texts)
        add({
          text: m.text,
          affix: m.affix as "prefix" | "suffix",
          maxTier: tier,
          group: 1000 + group,
          need: hit.length,
        });
      // Members an earlier pattern already took aren't in this group: it can't need more than it holds.
      const mine = targets.slice(from);
      for (const t of mine) t.need = Math.min(hit.length, mine.length);
      if (!mine.length) group--;
    }
  } else {
    for (const m of mods.filter((m) => m.tier <= 2))
      add({ text: m.text, affix: m.affix as "prefix" | "suffix", maxTier: m.tier });
  }
  if (!targets.length) return { error: "None of the finished item's mods are the recipe's key mods." };
  const start = recipe.start(pool, mulberry32(1));
  const fromItem = start.rarity > 0 || start.mods.length > 0;
  return {
    poolId,
    base: recipe.baseItem,
    ilvl: recipe.ilvl,
    targets,
    startText: fromItem ? itemText(start) : "",
    basePrice,
    ...(fromItem ? { restartPrice: basePrice } : {}),
    recipe: recipeCmp(recipe, sim, targets),
  };
}

/** The comparison figures for a recipe against these targets (see `RecipeCmp`). */
export function recipeCmp(recipe: Recipe, sim: SimResult, targets: Target[]): RecipeCmp {
  const share = goalShare(sim, targets);
  return {
    name: recipe.name,
    cost: sim.perFinished != null && share > 0 ? sim.perFinished / share : null,
    share,
    perFinished: sim.perFinished,
    catalysing: !!recipe.settings?.includes("catalysingFactor"),
  };
}
