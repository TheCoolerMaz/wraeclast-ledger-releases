// The crafting solver's panel on the Craft tab's Solve view (the solve and every answer are Rust's:
// src/craftPlanner.ts): target mods in, the expected cost from a new base, how it decides, the
// milestones with their decision tables, what to do when, the likeliest way through, currency used
// per finished item (the policy simulated on the emulator), Save…, and "Craft it in the emulator"
// (the emulator guided by this solve: CraftGuide). `item` is a pasted starting item: the route and the
// simulated runs start from it (bought already, so not counted).
// Targets per base and the settings are view preferences (localStorage).
// The state by concern: the goal (usePlanGoal.ts), the costs (usePlanCosts.ts), the request, the solve, a
// saved solve opened and saving (useSolve.ts), what's shown of the solve and a recipe planned in the Solver
// (useSolveView.ts); the setup renders from PlanSetup.tsx, the result from PlanResult.tsx.
import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { solveName } from "./solveName";
import { prefs } from "../../../lib/prefs";
import { useIcons } from "../../../components/icons";
import { notablePicks, type BaseItem, type Item, type Pool } from "../craftSim";
import type { PriceFocus } from "../recipes/craftRecipes";
import type { Guide } from "./CraftGuide";
import type { SavedOpen, Target } from "./craftPlanner";
import type { Played } from "./craftCheck";
import type { CheckCtx } from "./solverShared";
import type { Liquidity } from "../CraftPremade";
import { SolveProgressView } from "./SolveProgress";
import { usePlanGoal } from "./usePlanGoal";
import { usePlanCosts } from "./usePlanCosts";
import { useOpenedSolve, usePlanInput, useSaveSolve, useSolve } from "./useSolve";
import { tKey, useIncomingPlan, useSolveView, type IncomingPlan } from "./useSolveView";
import { guideFor, savedViewOf, type PlanNow } from "./planRecord";
import { PlanGoalSetup, PlanOptionsSetup } from "./PlanSetup";
import {
  FinishedPrice,
  ItemHere,
  PlannerAssumptions,
  RecipeComparison,
  ResultTabs,
  SaveRow,
  SolveAnswer,
  SolveNotes,
  SolverIntro,
  SolveStats,
  usesPerFinished,
  type ResultTab,
} from "./PlanResult";

export { ageOf } from "./planRecord";

const NO_LIQUIDITY = new Map<string, Liquidity>();
export function CraftPlanner({
  liquidity = NO_LIQUIDITY,
  pool,
  base,
  ilvl,
  item,
  prices,
  league,
  onPriceCheck,
  onCraft,
  desecratedWeight,
  incomingTargets,
  incomingAnoint = null,
  onTargetsTaken,
  incomingPlan,
  opened,
  onOpenedTaken,
  onSaved,
  startText = "",
  granted = null,
  notables = [],
  goalHost = null,
  optionsHost = null,
}: {
  pool: Pool;
  base: BaseItem | null;
  ilvl: number;
  item: Item | null;
  prices: Map<string, number>;
  league: string;
  onPriceCheck: (text: string, focus?: PriceFocus | null) => void;
  /** Thin / fast-moving prices flagged in the currency table. */
  liquidity?: Map<string, Liquidity>;
  /** Solver tab: open this base, item level and targets in the Craft tab's emulator. */
  onCraft?: (g: Guide) => void;
  /** Emulator: the desecrated weight setting (reveals use it). */
  desecratedWeight?: number;
  /** Solver tab: targets read from a pasted item, taken once (`onTargetsTaken` clears them). */
  incomingTargets?: Target[] | null;
  /** …and the pasted item's anointment, taken with them (null = leave the pick as it is). */
  incomingAnoint?: string | null;
  onTargetsTaken?: () => void;
  /** Solver tab: a recipe to solve ("Solve it in the Solver"): its base / start-over prices, solved at
   * once, the recipe's cost shown beside the solve's; a plan may bring neither prices nor a recipe. Taken once per `n`. */
  incomingPlan?: IncomingPlan | null;
  /** Solver tab: a saved solve to show (its pool, base and item level already picked), taken once. */
  opened?: SavedOpen<Played> | null;
  onOpenedTaken?: () => void;
  /** Solver tab: a solve was saved (the list refreshes); the pasted starting item's text to keep. */
  onSaved?: () => void;
  startText?: string;
  /** The skill the base grants (Absent Amulets and the like: one of a list), as its implicit line; null =
   * any / the base has no choice. Not part of the solve: the base and the items are priced with it. */
  granted?: string | null;
  /** A Twisted / Distorted Amulet's notables (it drops with two at random; null = any): like `granted`,
   * not part of the solve, only of what the base and the items are priced as. */
  notables?: (string | null)[];
  /** Solver: where the goal (target mods, quality) and the costs / options / Solve render (its left
   *  column); null = in this panel. */
  goalHost?: HTMLElement | null;
  optionsHost?: HTMLElement | null;
}) {
  // The result's tab (pref solver.tab; the retired "What to do when" opens Milestones, "Step by step" Steps).
  const [resultTab, setResultTab] = useState<ResultTab>(() => {
    const v = prefs.getStr("solver.tab");
    return v === "stages" || v === "when" ? "stages" : v === "uses" ? "uses" : "plan";
  });
  const [optionsOpen, setOptionsOpen] = useState(() => prefs.get("solver.options", 0) === 1);
  // The hooks' order is their effects' order: a saved solve opened (useOpenedSolve) and a recipe planned
  // (useIncomingPlan) set the goal and the costs after those read their per-base preferences.
  const goal = usePlanGoal({ pool, ilvl, prices, incomingTargets, incomingAnoint, onTargetsTaken });
  const costs = usePlanCosts({ pool, base, ilvl, item, league, granted, notables });
  const request = usePlanInput({ pool, base, ilvl, item, prices, desecratedWeight, goal, costs });
  const solve = useSolve({ pool, base, ilvl, item, desecratedWeight, request });
  useOpenedSolve({ opened, onOpenedTaken, pool, goal, costs, request, solve });
  const { targets, anointPick, anointDiv } = goal;
  const {
    input,
    inputSig,
    coreSig,
    pricesSig,
    startSig,
    itemPrices,
    setItemPrices,
    setSalvage,
    runAfter,
    setRunAfter,
  } = request;
  const { done, busy, playing, run } = solve;
  const current = !!done && (done.saved ? done.core === coreSig : done.sig === inputSig);
  const result = done && !done.d.error && current ? (done.d.out ?? null) : null;
  const { here, route, fromItem, playbook, freshPb } = useSolveView(result, item);
  const fresh = result ? result.startValue : null;
  const stale = done && !current;
  // An unsaved solve whose prices have moved since: still shown, flagged, and offered again.
  const repriced = !!done && !done.saved && current && !!done.prices && done.prices !== pricesSig;
  // The settings the shown solve is saved or followed with.
  const now: PlanNow = { pool, base, ilvl, item, goal, costs, granted, notables, freshPb };
  const saving = useSaveSolve({
    done,
    setDone: solve.setDone,
    result,
    viewOf: (d) => savedViewOf(now, d, startText, startSig),
    onSaved,
  });
  const defaultName = () => solveName(base?.name ?? pool.base.name, targets);
  // Pricing items the craft passes through (stages, the finished item, bricks): the solved request.
  const checkCtx: CheckCtx | null = done
    ? {
        league,
        pool: done.input.pool,
        input: done.input,
        onPriceCheck,
        prices: itemPrices,
        setPrice: (k) => (v) => setItemPrices((p) => ({ ...p, [k]: v })),
        counted: done.input.salvage ?? [],
        merged: done.d.out?.merged ?? [],
        granted: costs.grantedOn ? granted : null,
        notables: notablePicks(pool, base, notables),
        anoint: anointPick ? { name: anointPick.name, cost: anointDiv } : null,
        freshCost: result?.startValue != null ? result.startValue + done.input.basePrice : null,
        onCount: (list) => {
          setSalvage(list.length ? list : null);
          setRunAfter(true);
        },
      }
    : null;
  const recipeCmp = useIncomingPlan({
    incomingPlan,
    pool,
    qkey: goal.qkey,
    quality: goal.quality,
    setQuality: goal.setQuality,
    targets,
    baseKey: costs.baseKey,
    setBaseText: costs.setBaseText,
    setRestartText: costs.setRestartText,
    restartPrice: costs.restartPrice,
    input,
    run,
  });
  // "Re-solve counting these sales": solve once the new sale list is in the input.
  useEffect(() => {
    if (!runAfter) return;
    setRunAfter(false);
    run();
  }, [runAfter, input]); // eslint-disable-line react-hooks/exhaustive-deps
  const icons = useIcons();
  const moveItems = useMemo(() => new Map((result?.moves ?? []).map((m) => [m.label, m.items ?? []])), [result]);
  const uses = useMemo(() => usesPerFinished(done, prices), [done, prices]);

  // The setup (goal mods; costs, options and Solve) renders into the Solver's left column when it gives
  // hosts, so the goal and Solve sit together in one column; the state stays here. Without hosts (no
  // Solver) it renders in place.
  const setupGoal = <PlanGoalSetup goal={goal} pool={pool} base={base} prices={prices} />;
  const setupOptions = (
    <PlanOptionsSetup
      goal={goal}
      costs={costs}
      base={base}
      ilvl={ilvl}
      item={item}
      league={league}
      onPriceCheck={onPriceCheck}
      optionsOpen={optionsOpen}
      setOptionsOpen={setOptionsOpen}
      solve={solve}
      canSolve={!!input}
      stale={!!stale}
      repriced={repriced}
    />
  );
  return (
    <>
      {goalHost ? createPortal(setupGoal, goalHost) : null}
      {optionsHost ? createPortal(setupOptions, optionsHost) : null}
      <div className="cp cp-solver">
        <div className="cp-body">
          {!goalHost && setupGoal}
          {!optionsHost && setupOptions}
          {!result && !busy && !playing && goalHost && <SolverIntro />}
          {(busy || playing) && (
            <SolveProgressView
              busy={busy}
              prog={solve.prog}
              trail={solve.trail}
              playing={playing}
              check={solve.check}
            />
          )}
          {done?.d.error && done.sig === inputSig && <div className="error">{done.d.error}</div>}
          {result && fresh != null && (
            <div className="cp-result">
              <SolveAnswer
                result={result}
                fresh={fresh}
                done={done}
                freshPb={freshPb}
                anointPick={anointPick}
                anointDiv={anointDiv}
                salePrice={itemPrices.done}
                baseName={base?.name}
                onCraftIt={onCraft ? () => done && onCraft(guideFor(now, done, result)) : undefined}
              />
              {checkCtx && <FinishedPrice ctx={checkCtx} price={itemPrices.done} />}
              {recipeCmp && recipeCmp.key === tKey(targets) && (
                <RecipeComparison
                  recipeCmp={recipeCmp}
                  fromItem={fromItem}
                  playbook={playbook}
                  fresh={fresh}
                  done={done}
                />
              )}
              {!busy && (
                <SaveRow
                  done={done}
                  playing={playing}
                  canSolve={!!input}
                  run={run}
                  saving={saving}
                  defaultName={defaultName}
                />
              )}
              <SolveNotes result={result} done={done} />
              <ItemHere here={here} busy={busy} run={run} />
              {route.length > 0 && (
                <ResultTabs
                  resultTab={resultTab}
                  setResultTab={setResultTab}
                  route={route}
                  playbook={playbook}
                  fromItem={fromItem}
                  moveItems={moveItems}
                  icons={icons}
                  checkCtx={checkCtx}
                  uses={uses}
                  done={done}
                  liquidity={liquidity}
                />
              )}
              <SolveStats result={result} />
            </div>
          )}
          <PlannerAssumptions />
        </div>
      </div>
    </>
  );
}
