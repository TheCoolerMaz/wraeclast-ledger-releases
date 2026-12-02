// The Craft tab's views (Emulator / Solver / Crafts / Search strings) and what passes between them: the solve
// or recipe the emulator follows, a saved solve or a recipe to open in the Solver, the Crafts list's base.
import { useEffect, useState } from "react";
import { prefs } from "../../lib/prefs";
import { SOLVE } from "./recipes/CraftLibrary";
import type { PlanReq } from "./recipes/recipeGoal";
import type { Recipe } from "./recipes/craftRecipes";
import { SOLVE_RENAMED, type SolveRenamed } from "./solver/craftPlanner";
import type { Guide } from "./solver/CraftGuide";

export type CraftView = "emulator" | "solve" | "crafts" | "search";

/** The view shown (pref craft.view; the retired values "solved" and "recipes" open Crafts, on the newest
 * solve and on the recipe picked before, and "tablets" opens Search strings), and which views have been
 * opened: the Emulator, the Solver and Crafts stay mounted (hidden) once opened, so a followed recipe's
 * progress, a guided bone's paid omens, a solve and the Crafts' simulations (seconds for the long ones)
 * survive a look elsewhere. */
export function useCraftView() {
  const [view, setView] = useState<CraftView>(() => {
    const v = prefs.getStr("craft.view");
    if (v === "solved") prefs.setStr("craft.recipe", SOLVE);
    return v === "recipes" || v === "solved" || v === "crafts"
      ? "crafts"
      : v === "solve" || v === "search"
        ? v
        : v === "tablets"
          ? "search"
          : "emulator";
  });
  useEffect(() => prefs.setStr("craft.view", view), [view]);
  const [emuSeen, setEmuSeen] = useState(view === "emulator");
  useEffect(() => {
    if (view === "emulator") setEmuSeen(true);
  }, [view]);
  const [solveSeen, setSolveSeen] = useState(view === "solve");
  useEffect(() => {
    if (view === "solve") setSolveSeen(true);
  }, [view]);
  const [craftsSeen, setCraftsSeen] = useState(view === "crafts");
  useEffect(() => {
    if (view === "crafts") setCraftsSeen(true);
  }, [view]);
  return { view, setView, emuSeen, solveSeen, craftsSeen };
}

/** A recipe (the Craft of Exile import) followed on the emulator (recipePlay.ts): its script replayed from
 * the attempt's seed; `n` = the attempt (1, 2, …). */
export type Tried = {
  recipe: Recipe;
  poolId: string;
  base: string;
  seed: number;
  n: number;
  basePrice: number;
};

/** What the views hand each other: the solve the emulator follows (CraftGuide; from Solve's or the Crafts
 * view's "Craft it in the emulator", or picked in the panel; not stored, renamed with its saved solve), the
 * recipe it follows, a saved solve to open on the Solve view, a recipe planned in the Solver, and the Crafts
 * list filtered to a base (the emulator guide's "Pick a craft for this base") until "show all". */
export function useCraftLinks() {
  const [guide, setGuide] = useState<Guide | null>(null);
  useEffect(() => {
    const f = (e: Event) => {
      const { from, to } = (e as SolveRenamed).detail;
      setGuide((g) => (g?.name === from ? { ...g, name: to } : g));
    };
    window.addEventListener(SOLVE_RENAMED, f);
    return () => window.removeEventListener(SOLVE_RENAMED, f);
  }, []);
  const [tried, setTried] = useState<Tried | null>(null);
  const [openReq, setOpenReq] = useState<{ name: string; n: number } | null>(null);
  const [planReq, setPlanReq] = useState<PlanReq | null>(null);
  const [craftsBase, setCraftsBase] = useState<{ id: string; name: string } | null>(null);
  return { guide, setGuide, tried, setTried, openReq, setOpenReq, planReq, setPlanReq, craftsBase, setCraftsBase };
}
