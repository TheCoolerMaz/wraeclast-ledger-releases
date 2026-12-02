// What the solver panel shows of a solve: Rust's answer about the item in hand and the route and playbook
// (from the pasted item, else a new base), asked whenever the solve or the item changes; and a recipe
// planned in the Solver ("Solve it in the Solver"), applied once the panel has settled on it.
import { useEffect, useRef, useState } from "react";
import { api } from "../../../api";
import { prefs } from "../../../lib/prefs";
import type { Item, Pool, RevealOption, Step } from "../craftSim";
import type { RecipeCmp } from "../recipes/recipeGoal";
import {
  planItem,
  type PlanInput,
  type Playbook,
  type QualityGoal,
  type RouteRow,
  type SolveOut,
  type Target,
} from "./craftPlanner";
import { readBase } from "./usePlanCosts";

/** What Rust says about the item in hand: an error, a reveal to draw, or its value and best moves. */
export type Here =
  | { error: string }
  | { reveal: { o: RevealOption; v: number | null }[] | null }
  | {
      key: string;
      goal: boolean;
      value: number | null;
      choices: {
        label: string;
        step: Step | null;
        q: number;
        cost: number;
        bound: boolean;
        move?: { lord: string | null; fracture?: boolean };
      }[];
    };

export function useSolveView(result: SolveOut | null, item: Item | null) {
  const [view, setView] = useState<{
    id: number;
    here: Here | null;
    route: RouteRow[];
    fromItem: boolean;
    playbook: Playbook | null;
    freshPb: Playbook | null;
    step: RouteRow | null;
  } | null>(null);
  useEffect(() => {
    if (!result) return setView(null);
    let alive = true;
    const id = result.id;
    (async () => {
      const pi = item ? planItem(item) : null;
      // The Solver tab: the route and the playbook from the pasted item (else a new base); the
      // emulator: the item's best move explained (a one-step route).
      const from = pi ? { from: pi } : {};
      const q = await api.craftPlanQuery(id, {
        ...(pi ? { items: [pi], choices: pi } : {}),
        route: from,
        playbook: from,
      });
      let route = q.route ?? [];
      const step = route[0] ?? null;
      let playbook = q.playbook ?? null;
      const fromItem = !!pi && route.length > 0;
      if (pi && !route.length) {
        const q2 = await api.craftPlanQuery(id, { route: {}, playbook: {} });
        route = q2.route ?? [];
        playbook = q2.playbook ?? null;
      }
      let here: Here | null = null;
      const a = q.answers[0];
      if (pi && a) {
        if (a.error) here = { error: a.error };
        else if (a.pending) here = { reveal: null };
        else
          here = {
            key: a.label ?? "",
            goal: a.goal,
            value: a.v ?? null,
            choices: (q.choices ?? []).slice(0, 5).map((c) => {
              const mv = c.move >= 0 ? result.moves[c.move] : null;
              return {
                label: c.label,
                step: mv ? mv.step : null,
                q: c.q,
                cost: c.cost,
                bound: c.bound,
                ...(mv ? { move: { lord: mv.lord, fracture: mv.fracture } } : {}),
              };
            }),
          };
      }
      // The result line's divine / clicks split is from a new base.
      const freshPb = fromItem ? ((await api.craftPlanQuery(id, { playbook: { max: 0 } })).playbook ?? null) : playbook;
      if (alive) setView({ id, here, route, fromItem, playbook, freshPb, step: fromItem ? step : null });
    })().catch(
      (e) =>
        alive &&
        setView({
          id,
          here: { error: String(e) },
          route: [],
          fromItem: false,
          playbook: null,
          freshPb: null,
          step: null,
        }),
    );
    return () => {
      alive = false;
    };
  }, [result?.id, item]); // eslint-disable-line react-hooks/exhaustive-deps
  const shown = view && result && view.id === result.id ? view : null;
  return {
    here: shown ? shown.here : null,
    route: shown ? shown.route : [],
    fromItem: !!view?.fromItem,
    playbook: shown ? shown.playbook : null,
    freshPb: shown ? shown.freshPb : null,
  };
}

/** Targets as a recipe comparison keys them: by text and side, tiers and groups too (the recipe's share
 * was counted against exactly these targets). */
export const tKey = (ts: Target[]) =>
  JSON.stringify(ts.map((t) => [t.text, t.affix, t.maxTier, t.need ?? 1, t.group != null]).sort());

/** A recipe to solve ("Solve it in the Solver"): its base / start-over prices, solved at once; the recipe's
 * cost shown beside the solve's; a plan may bring neither prices nor a recipe. Taken once per `n`. */
export type IncomingPlan = {
  n: number;
  poolId: string;
  basePrice?: number;
  restartPrice?: number;
  recipe?: RecipeCmp;
  quality?: QualityGoal | null;
  targets: Target[];
};

/** A recipe planned in the Solver: its prices in, solved once the targets are in; its cost kept for the
 * comparison line (`recipeCmp`, keyed by `tKey` of the recipe's targets). */
export function useIncomingPlan({
  incomingPlan,
  pool,
  qkey,
  quality,
  setQuality,
  targets,
  baseKey,
  setBaseText,
  setRestartText,
  restartPrice,
  input,
  run,
}: {
  incomingPlan?: IncomingPlan | null;
  pool: Pool;
  qkey: string;
  quality: QualityGoal | null;
  setQuality: (q: QualityGoal | null) => void;
  targets: Target[];
  baseKey: string;
  setBaseText: (t: string) => void;
  setRestartText: (t: string) => void;
  restartPrice: number | null;
  input: PlanInput | null;
  run: () => void;
}) {
  const [recipeCmp, setRecipeCmp] = useState<(RecipeCmp & { key: string }) | null>(null);
  const seenPlan = useRef(0);
  // The plan is kept pending until the panel has settled on it: the base price key moves as the starting
  // item and its granted skill arrive (which reset the base price), and the targets arrive after the plan.
  // Applied and solved at once, both prices would be blank and nothing solved.
  const [pendingPlan, setPendingPlan] = useState<IncomingPlan | null>(null);
  useEffect(() => {
    if (!incomingPlan || incomingPlan.n === seenPlan.current) return;
    seenPlan.current = incomingPlan.n;
    setRecipeCmp(incomingPlan.recipe ? { ...incomingPlan.recipe, key: tKey(incomingPlan.targets) } : null);
    setPendingPlan(incomingPlan);
  }, [incomingPlan]); // eslint-disable-line react-hooks/exhaustive-deps
  // A plan's quality goal (null = none) replaces this base's; a plan without one keeps it. Applied once the
  // panel is on the plan's pool (its pool can arrive after the plan, and switching reads that base's goal).
  useEffect(() => {
    if (pendingPlan && pendingPlan.quality !== undefined && pool.base.id === pendingPlan.poolId)
      setQuality(pendingPlan.quality);
  }, [pendingPlan, qkey]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!pendingPlan) return;
    // A plan without prices: the base keeps the one set here (none yet = typed before it solves).
    if (pendingPlan.basePrice == null) return setRestartText("");
    // A recipe from a plain base: its price is the base's. From an item (a fractured T1 ring at
    // 65 div): that's the start-over price only; the plain base keeps its own (saved, it would be the
    // base's price for every later solve), the recipe's used only if there's none.
    if (pendingPlan.restartPrice == null) {
      setBaseText(String(pendingPlan.basePrice));
      prefs.setStr(`craft.plan.base.${baseKey}`, String(pendingPlan.basePrice));
    } else if (!((readBase(baseKey) ?? 0) > 0)) setBaseText(String(pendingPlan.basePrice));
    setRestartText(pendingPlan.restartPrice != null ? String(pendingPlan.restartPrice) : "");
  }, [pendingPlan, baseKey]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (
      !pendingPlan ||
      !input ||
      tKey(targets) !== tKey(pendingPlan.targets) ||
      (pendingPlan.restartPrice != null && restartPrice == null)
    )
      return;
    // Not before the plan's quality goal is in (else it solves with the base's old one).
    if (
      pendingPlan.quality !== undefined &&
      JSON.stringify(quality ?? null) !== JSON.stringify(pendingPlan.quality ?? null)
    )
      return;
    setPendingPlan(null);
    run();
  }, [pendingPlan, input]); // eslint-disable-line react-hooks/exhaustive-deps
  return recipeCmp;
}
