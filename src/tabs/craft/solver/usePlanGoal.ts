// The solver panel's goal: the target mods and the quality goal (per base), the finished amulet's
// anointment (per pool) and the moves the solve may use, kept as view preferences; the mods to pick from.
import { useEffect, useMemo, useState } from "react";
import { prefs } from "../../../lib/prefs";
import { anointCost } from "../AnointPicker";
import type { Pool } from "../craftSim";
import type { PlanAllow, QualityGoal, Target } from "./craftPlanner";

const DEFAULT_ALLOW: PlanAllow = {
  greater: true,
  perfect: true,
  omens: true,
  essences: true,
  whittling: true,
  fracture: true,
  bones: true,
};
export const modKey = (m: { text: string; affix: string }) => `${m.affix}|${m.text}`;

/** A mod to pick as a target: one per (side, text), with the tiers the item level allows. */
export type ModOption = { text: string; affix: "prefix" | "suffix"; tiers: number[] };

export function usePlanGoal({
  pool,
  ilvl,
  prices,
  incomingTargets,
  incomingAnoint,
  onTargetsTaken,
}: {
  pool: Pool;
  ilvl: number;
  prices: Map<string, number>;
  incomingTargets?: Target[] | null;
  incomingAnoint: string | null;
  onTargetsTaken?: () => void;
}) {
  const tkey = `craft.plan.${pool.base.id}`;
  // The targets as picked; `targets` (below) is what the item level allows of them.
  const [picked, setTargets] = useState<Target[]>(() => prefs.getJson(tkey, []));
  useEffect(() => setTargets(prefs.getJson(tkey, [])), [tkey]);
  useEffect(() => prefs.setJson(tkey, picked), [tkey, picked]);
  useEffect(() => {
    if (!incomingTargets) return;
    setTargets(incomingTargets);
    onTargetsTaken?.();
  }, [incomingTargets, onTargetsTaken]);
  // A quality goal (rings / amulets):
  // at least `min`% of one catalyst type on the finished item; per base like the targets.
  const qkey = `craft.plan.quality.${pool.base.id}`;
  const jewellery = pool.base.item_class === "Rings" || pool.base.item_class === "Amulets";
  const [quality, setQuality] = useState<QualityGoal | null>(() => prefs.getJson(qkey, null));
  useEffect(() => setQuality(prefs.getJson(qkey, null)), [qkey]);
  useEffect(() => prefs.setJson(qkey, quality), [qkey, quality]);
  const qgoal = jewellery && quality && quality.min > 0 ? quality : null;
  // The finished amulet's anointment: picked
  // per pool (pref craft.plan.anoint.<pool id>), instilled after the craft, so not part of the solve: its
  // three Distilled Emotions are added to the cost and the finished item's price check requires it.
  const akey = `craft.plan.anoint.${pool.base.id}`;
  const [anointText, setAnointText] = useState(() => prefs.getStr(akey) ?? "");
  useEffect(() => setAnointText(prefs.getStr(akey) ?? ""), [akey]);
  useEffect(() => prefs.setStr(akey, anointText), [akey, anointText]);
  useEffect(() => {
    if (incomingTargets && incomingAnoint) setAnointText(incomingAnoint);
  }, [incomingTargets]); // eslint-disable-line react-hooks/exhaustive-deps
  const anointPick = pool.anoints?.find((a) => a.name.toLowerCase() === anointText.trim().toLowerCase()) ?? null;
  const anointDiv = anointPick ? anointCost(anointPick, prices) : null;
  const [allow, setAllow] = useState<PlanAllow>(() => ({ ...DEFAULT_ALLOW, ...prefs.getJson("craft.plan.allow", {}) }));
  useEffect(() => prefs.setJson("craft.plan.allow", allow), [allow]);

  // Mods to pick from: one row per (side, text), with the tiers this item level allows.
  const options = useMemo(() => {
    const m = new Map<string, ModOption>();
    for (const x of pool.mods) {
      if (x.level > ilvl || (x.affix !== "prefix" && x.affix !== "suffix")) continue;
      const k = modKey(x);
      const e = m.get(k) ?? { text: x.text, affix: x.affix, tiers: [] };
      e.tiers.push(x.tier);
      m.set(k, e);
    }
    return [...m.values()]
      .map((e) => ({ ...e, tiers: e.tiers.sort((a, b) => a - b) }))
      .sort((a, b) => a.affix.localeCompare(b.affix) || a.text.localeCompare(b.text));
  }, [pool, ilvl]);
  // Each target at the best tier this item level can roll when its pick is higher (T1 chaos res
  // needs level 81: at 80 it's "T2 or better"); the pick is kept, so raising the item level brings
  // it back. A mod that can't roll at all here is left as picked (the solve says so).
  const targets = useMemo(
    () =>
      picked.map((t) => {
        const best = options.find((x) => modKey(x) === modKey(t))?.tiers[0];
        return best != null && t.maxTier < best ? { ...t, maxTier: best } : t;
      }),
    [picked, options],
  );
  return {
    picked,
    setTargets,
    targets,
    options,
    jewellery,
    quality,
    setQuality,
    qkey,
    qgoal,
    anointText,
    setAnointText,
    anointPick,
    anointDiv,
    allow,
    setAllow,
  };
}
export type PlanGoal = ReturnType<typeof usePlanGoal>;
