// The shown solve as it's saved (SavedView) or followed in the emulator (Guide), with its one-line summary,
// from the solver panel's settings.
import { fmtPrice } from "../../../lib/format";
import { notablePicks, type BaseItem, type Item, type Pool } from "../craftSim";
import { goalOf, type Playbook, type SavedView, type SolveOut, type Target } from "./craftPlanner";
import { guideOf, type Guide } from "./CraftGuide";
import type { PlanGoal } from "./usePlanGoal";
import type { PlanCosts } from "./usePlanCosts";
import type { Done } from "./useSolve";

/** The panel's settings the saved or followed solve takes along. */
export type PlanNow = {
  pool: Pool;
  base: BaseItem | null;
  ilvl: number;
  item: Item | null;
  goal: PlanGoal;
  costs: PlanCosts;
  granted: string | null;
  notables: (string | null)[];
  /** The playbook from a new base (its divine / clicks split). */
  freshPb: Playbook | null;
};

/** "Gold Ring, item level 82 · T1 maximum Life + … · base 1.5 div" with the quality goal, the anointment and
 * whether it starts from an item. */
export function summaryOf(now: PlanNow, bp: number, fromItem: boolean) {
  const { qgoal, anointPick, targets } = now.goal;
  return `${now.costs.baseLabel}, item level ${now.ilvl} · ${targetsText(targets)}${qgoal ? ` · ${qgoal.min}% ${qgoal.catalyst} quality` : ""}${anointPick ? ` · anointed ${anointPick.name}` : ""} · base ${fmtPrice(bp)} div${fromItem ? " · from a starting item" : ""}`;
}

/** The settings saved with the shown solve (`startText` / `startSig`: the pasted starting item). */
export function savedViewOf(now: PlanNow, done: Done, startText: string, startSig: string): SavedView {
  const { pool, base, ilvl, item, freshPb, granted, notables } = now;
  const { targets, allow, qgoal, anointPick } = now.goal;
  const { grantedOn, notablesOn } = now.costs;
  const inp = done.input;
  return {
    summary: summaryOf(now, inp.basePrice, !!done.d.fromItem),
    poolId: pool.base.id,
    base: base?.name ?? null,
    ilvl,
    targets,
    allow,
    basePrice: inp.basePrice,
    quality: qgoal,
    ...(inp.desecratedWeight != null ? { desecratedWeight: inp.desecratedWeight } : {}),
    prices: inp.prices,
    startText: done.d.fromItem ? startText : "",
    startSig: done.d.fromItem ? startSig : "",
    fromItem: !!done.d.fromItem,
    ...(done.d.fromItem && inp.restartPrice != null && item
      ? { restartPrice: inp.restartPrice, restartItem: item }
      : {}),
    ...(done.d.fromItem && item ? { startItem: item } : {}),
    ...(inp.clickPrice ? { clickPrice: inp.clickPrice } : {}),
    ...(inp.clickPrice && freshPb ? { startDiv: freshPb.div } : {}),
    ...(inp.restartClicks != null ? { restartClicks: inp.restartClicks } : {}),
    ...(inp.salvage?.length ? { salvage: inp.salvage } : {}),
    ...(grantedOn ? { granted: granted! } : {}),
    ...(notablesOn.length ? { notables: notablePicks(pool, base, notables).map((n) => n ?? "") } : {}),
    ...(anointPick ? { anoint: anointPick.name } : {}),
  };
}

/** The shown solve for the emulator to follow ("Craft it in the emulator"). */
export function guideFor(now: PlanNow, done: Done, result: SolveOut): Guide {
  const { pool, base, ilvl, item, freshPb, granted, notables } = now;
  const { grantedOn, notablesOn } = now.costs;
  return guideOf(
    result.id,
    done.saved?.name ?? null,
    {
      poolId: pool.base.id,
      base: base?.name ?? null,
      ilvl,
      basePrice: done.input.basePrice,
      desecratedWeight: done.input.desecratedWeight,
      ...(done.input.clickPrice && freshPb ? { startDiv: freshPb.div } : {}),
      summary: summaryOf(now, done.input.basePrice, !!done.d.fromItem),
      ...(grantedOn ? { granted: granted! } : {}),
      ...(notablesOn.length ? { notables: notablePicks(pool, base, notables).map((n) => n ?? "") } : {}),
      ...(done.d.fromItem && item ? { startItem: item } : {}),
      ...(done.d.fromItem && done.input.restartPrice != null && item
        ? { restartPrice: done.input.restartPrice, restartItem: item }
        : {}),
    },
    result.moves,
    result.startValue,
  );
}

/** "T2 maximum Life + 2 of (T2 Fire Resistance / T2 Cold Resistance / T2 Lightning Resistance)". */
function targetsText(targets: Target[]) {
  const one = (t: Target) => `T${t.maxTier} ${shortMod(t.text)}`;
  const { targets: ts, groups } = goalOf(targets);
  const seen = new Set<number>();
  const parts: string[] = [];
  for (const t of ts) {
    if (t.group == null) parts.push(one(t));
    else if (!seen.has(t.group)) {
      seen.add(t.group);
      parts.push(
        `${groups[t.group].need} of (${ts
          .filter((x) => x.group === t.group)
          .map(one)
          .join(" / ")})`,
      );
    }
  }
  return parts.join(" + ");
}
export function shortMod(t: string) {
  return t.replace(/^\+?#%? ?(to )?/, "").replace(/#%?/g, "#");
}
/** "just now", "5 min ago", "3 h ago", "2 days ago". */
export function ageOf(unix: number) {
  const s = Date.now() / 1000 - unix;
  if (s < 90) return "just now";
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}
