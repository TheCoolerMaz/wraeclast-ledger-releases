// Tree tab: the settings, point counts and stat formatting shared by the tab and its panels.
import type { OptimiseResult, TreeFloor, TreeWeight } from "../../../api/tree";

/** What the optimiser aims for: three presets in plain words, or the weights and floors set by hand. */
export type Goal = "balanced" | "damage" | "defence" | "custom";

export const GOALS: { id: Goal; label: string; text: string }[] = [
  { id: "balanced", label: "Balanced", text: "More DPS and more EHP together; neither ends below what you have now." },
  { id: "damage", label: "Damage", text: "As much DPS as it can find; EHP stays at least what you have now." },
  { id: "defence", label: "Defence", text: "As much EHP as it can find; DPS stays at least what you have now." },
  { id: "custom", label: "Custom", text: "Your own weights and floors (Advanced)." },
];

/** The weights and kept stats a goal sends; Custom sends the settings' own weights and nothing kept. */
export function goalReq(s: Settings): { weights: TreeWeight[]; keep: string[] } {
  switch (s.goal) {
    case "balanced":
      return {
        weights: [
          { stat: "dps", weight: 1 },
          { stat: "TotalEHP", weight: 1 },
        ],
        keep: ["dps", "TotalEHP"],
      };
    case "damage":
      return { weights: [{ stat: "dps", weight: 1 }], keep: ["TotalEHP"] };
    case "defence":
      return { weights: [{ stat: "TotalEHP", weight: 1 }], keep: ["dps"] };
    default:
      return { weights: s.weights.filter((w) => w.weight !== 0), keep: [] };
  }
}

export interface Settings {
  /** The aim (presets) or "custom" = `weights` / `floors` below. Floors apply with every goal. */
  goal: Goal;
  /** "quick" = a time limit (QUICK_SECONDS) keeping the best so far; "thorough" = until no change helps. */
  search: "quick" | "thorough";
  /** What Optimise starts from: "improve" = your tree (every node kept, the points up to the level
   * added), "scratch" = the class start (the best whole tree at the level). */
  mode: "improve" | "scratch";
  weights: TreeWeight[];
  floors: TreeFloor[];
  attributes: boolean;
  /** The level Optimise plans the tree for (null = the tree's own level). */
  level: number | null;
}

/** Quest points by `level` from [zone level, points by then] (none = 0). */
export function questAt(levels: [number, number][] | undefined, level: number): number {
  let n = 0;
  for (const [l, p] of levels ?? []) if (l <= level) n = p;
  return n;
}

/** Main-tree points at level `to`, from `available` at `level`: a point a level plus the quest points
 * reached on the way (without the quest table, a point a level). */
export function availableAt(available: number, level: number, to: number, quests?: [number, number][]): number {
  return available + (to - level) + (quests ? questAt(quests, to) - questAt(quests, level) : 0);
}

/** "77,376 gold" */
export function fmtGold(g: number): string {
  return `${Math.round(g).toLocaleString()} gold`;
}

/** Stats in the result table (missing / zero-everywhere ones left out). */
export function shownStats(dps: string): string[] {
  return [
    dps,
    "TotalEHP",
    "Life",
    "EnergyShield",
    "Mana",
    "Spirit",
    "Armour",
    "Evasion",
    "FireResist",
    "ColdResist",
    "LightningResist",
    "ChaosResist",
    "Str",
    "Dex",
    "Int",
    "EffectiveMovementSpeedMod",
  ];
}

export function fmt(stat: string, v: number | undefined): string {
  if (v == null || !Number.isFinite(v)) return "–";
  if (/Resist$|Chance$/.test(stat)) return `${Math.round(v)}%`;
  if (stat === "EffectiveMovementSpeedMod") return `${Math.round(v * 100)}%`;
  return Math.abs(v) >= 100
    ? Math.round(v).toLocaleString()
    : v.toFixed(Math.abs(v) < 10 ? 2 : 1).replace(/\.?0+$/, "");
}

/** Quick's time limit for a run at level `to` from the tree's level `from`: From scratch a whole tree's
 * (QUICK_SECONDS); from your tree NEXT_QUICK_SECONDS per 10 levels (only the new points are searched),
 * at most QUICK_SECONDS. */
export function quickLimit(scratch: boolean, from: number, to: number): number {
  if (scratch) return QUICK_SECONDS;
  return Math.min(QUICK_SECONDS, NEXT_QUICK_SECONDS * Math.max(1, Math.ceil((to - from) / 10)));
}

/** "Quick": CPU seconds after which a run stops and keeps the best tree so far. A whole-tree rework on
 * a level 92 Witchhunter (115 points): best 0.901 at 37 s, 0.936 at 179 s, 1.048 at 807 s,
 * 1.185 at 1,298 s and still improving at the 25-minute cap, so 60 s gets ~76% of that combined gain
 * (e^0.90 vs e^1.18); the level 14 Huntress finishes in ~22 s. Next points (only new points searched):
 * best at 12 s (Witchhunter, 15 points, a 68 s run) and 2.4 s (Huntress, 10 points, 12 s). */
export const QUICK_SECONDS = 60;
/** From your tree (a keep-tree run), per 10 levels: a level 15 Huntress to level 40 (35 points)
 * scored 1.0845 at 20 s and at 60 s. */
export const NEXT_QUICK_SECONDS = 20;

/** "+12.3%" / "−4.0%" / "±0%": a stat's change, or null without both values. */
function pctChange(before?: number, after?: number): string | null {
  if (before == null || after == null || !(before > 0)) return null;
  const p = (after / before - 1) * 100;
  if (Math.abs(p) < 0.05) return "±0%";
  return `${p > 0 ? "+" : "−"}${Math.abs(p).toFixed(1)}%`;
}

/** The result in one sentence: what it does and what that does to DPS / EHP. `treeLevel`: the level of the
 * tree it was run from (a result at another level says so). */
export function resultHeadline(r: OptimiseResult, treeLevel?: number): string {
  const d = pctChange(r.before[r.dps_stat], r.after[r.dps_stat]);
  const e = pctChange(r.before.TotalEHP, r.after.TotalEHP);
  const effect = [d && `DPS ${d}`, e && `EHP ${e}`].filter(Boolean).join(", ");
  const added = r.added.length;
  const refunds = r.refunds ?? r.removed.length;
  const pts = (n: number) => `${n} point${n === 1 ? "" : "s"}`;
  const at = r.level != null && treeLevel != null && r.level !== treeLevel ? `At level ${r.level}: ` : "";
  if (!added && !refunds) return `${at}nothing on the tree raises this goal for your build: no change.`;
  if (r.keep_tree) return `${at}${at ? "t" : "T"}ake ${pts(added)}: ${effect}.`;
  if (r.mode === "scratch")
    return `${at}${at ? "a" : "A"} fresh ${r.points}-point tree: ${effect} against yours; ${refunds} of your points refunded.`;
  if (refunds) return `${at}${at ? "r" : "R"}espec: refund ${pts(refunds)} and take ${added}: ${effect}.`;
  return `${at}${at ? "s" : "S"}pend ${pts(added)}: ${effect}.`;
}
