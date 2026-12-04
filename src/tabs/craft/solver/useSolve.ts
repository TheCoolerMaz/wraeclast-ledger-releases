// The solver panel's solve: the request from the goal and the costs (and the sales counted), the solve in
// Rust with its live progress, the emulator check of its policy in a worker, a saved solve opened, saving.
import { useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { api } from "../../../api";
import type { BaseItem, Item, Pool } from "../craftSim";
import {
  goalOf,
  planItem,
  rustReq,
  type PlanAllow,
  type PlanInput,
  type QualityGoal,
  type Salvage,
  type SavedOpen,
  type SavedView,
  type SolveOut,
  type SolveProgress,
  type Target,
  SOLVE_RENAMED,
  type SolveRenamed,
} from "./craftPlanner";
import { playCheck, type Ask, type CheckJob, type CheckProgress, type Played } from "./craftCheck";
import type { FromWorker, ToWorker } from "./craftPlanWorker";
import type { PlanGoal } from "./usePlanGoal";
import type { PlanCosts } from "./usePlanCosts";

/** The last solve: the request's signatures (`sig` with which prices there are, `core` without, `prices`
 * the prices themselves), the name it's saved under, its answer or error and the emulator check of it, and
 * the request it answered. */
export type Done = {
  sig: string;
  core: string;
  prices?: string;
  saved?: { name: string; at: number };
  d: { job: number; out?: SolveOut; error?: string; play?: Played; playError?: string; fromItem?: boolean };
  input: PlanInput;
};

// The craft without the prices: a saved solve stays shown while this is unchanged (it was solved
// at its own day's prices).
export const coreOf = (
  poolId: string,
  b: string | null | undefined,
  lv: number,
  t: Target[],
  bp: number | null,
  al: PlanAllow,
  ss: string,
  qg: QualityGoal | null | undefined,
  rp: number | null | undefined,
  cp: number | undefined,
  rc: number | undefined,
  sv: Salvage[] | null | undefined,
) =>
  JSON.stringify([
    poolId,
    b ?? null,
    lv,
    t,
    bp,
    al,
    ss,
    qg ?? null,
    rp ?? null,
    cp ?? 0,
    rc ?? 1,
    sv?.length ? sv : null,
  ]);

/** The solve's request from the goal and the costs, with its signatures; the item prices typed or checked
 * along the way and the sales the solve counts. */
export function usePlanInput({
  pool,
  base,
  ilvl,
  item,
  prices,
  desecratedWeight,
  goal,
  costs,
}: {
  pool: Pool;
  base: BaseItem | null;
  ilvl: number;
  item: Item | null;
  prices: Map<string, number>;
  desecratedWeight?: number;
  goal: PlanGoal;
  costs: PlanCosts;
}) {
  const { targets, allow, qgoal } = goal;
  const { basePrice, restartPrice, clickPrice, restartClicks } = costs;
  // Prices typed or checked for items the craft passes through (the finished item "done", a stage's
  // item "s:<fractured>", a brick "b:<targets>|<fractured>"), for the milestone and brick views; kept
  // while the targets are unchanged, never stored. `salvage` = the ones the solve counts, snapshotted
  // by "Re-solve counting these sales" (typing alone doesn't re-solve).
  const [itemPrices, setItemPrices] = useState<Record<string, string>>({});
  const [salvage, setSalvage] = useState<Salvage[] | null>(null);
  const [runAfter, setRunAfter] = useState(false);
  const targetsKey = JSON.stringify(targets.map((t) => [t.text, t.affix, t.maxTier, t.group ?? null, t.need ?? null]));
  useEffect(() => {
    setItemPrices({});
    setSalvage(null);
  }, [targetsKey]);
  const input: PlanInput | null = useMemo(() => {
    if (!targets.length || basePrice == null) return null;
    const pr: Record<string, number> = {};
    for (const [k, v] of prices) pr[k] = v;
    // The base type sets the affix limits (an Absent Amulet holds 2 + 2).
    return {
      pool,
      ilvl,
      ...goalOf(targets),
      prices: pr,
      basePrice,
      allow,
      desecratedWeight,
      ...(base ? { base: base.name } : {}),
      ...(qgoal ? { quality: qgoal } : {}),
      ...(restartPrice != null ? { restartPrice } : {}),
      ...(clickPrice > 0 ? { clickPrice } : {}),
      ...(restartClicks !== 1 ? { restartClicks } : {}),
      ...(salvage?.length ? { salvage } : {}),
    };
  }, [
    pool,
    ilvl,
    targets,
    prices,
    basePrice,
    allow,
    desecratedWeight,
    base,
    qgoal,
    restartPrice,
    clickPrice,
    restartClicks,
    salvage,
  ]);
  // The Solver tab's pasted starting item is part of what's solved (its route and emulator runs).
  const startSig = item ? JSON.stringify(planItem(item)) : "";
  // The prices solved at, by name: when they move (a sync, a price changed), the solve is still shown but
  // flagged as solved at other prices.
  const pricesSig = useMemo(
    () => JSON.stringify([...prices].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    [prices],
  );
  const inputSig = useMemo(
    () =>
      input
        ? JSON.stringify([
            pool.base.id,
            base?.name,
            ilvl,
            targets,
            basePrice,
            allow,
            prices.size,
            desecratedWeight,
            startSig,
            qgoal,
            restartPrice,
            clickPrice,
            restartClicks,
            salvage,
          ])
        : "",
    [
      input,
      pool.base.id,
      base,
      ilvl,
      targets,
      basePrice,
      allow,
      prices.size,
      startSig,
      qgoal,
      restartPrice,
      clickPrice,
      restartClicks,
      salvage,
    ],
  );
  const coreSig = coreOf(
    pool.base.id,
    base?.name,
    ilvl,
    targets,
    basePrice,
    allow,
    startSig,
    qgoal,
    restartPrice,
    clickPrice,
    restartClicks,
    salvage,
  );
  return {
    itemPrices,
    setItemPrices,
    salvage,
    setSalvage,
    runAfter,
    setRunAfter,
    input,
    startSig,
    inputSig,
    pricesSig,
    coreSig,
  };
}
export type PlanRequest = ReturnType<typeof usePlanInput>;

/** Solving: the solve runs in Rust (craft::solver; a new one stops the last), then its policy is played on
 * the emulator in a worker, asking Rust about each item it meets. Live progress from both. */
export function useSolve({
  pool,
  base,
  ilvl,
  item,
  desecratedWeight,
  request,
}: {
  pool: Pool;
  base: BaseItem | null;
  ilvl: number;
  item: Item | null;
  desecratedWeight?: number;
  request: PlanRequest;
}) {
  const { input, inputSig, coreSig, pricesSig } = request;
  const [done, setDone] = useState<Done | null>(null);
  useEffect(() => {
    const f = (e: Event) => {
      const { from, to } = (e as SolveRenamed).detail;
      setDone((d) => (d?.saved?.name === from ? { ...d, saved: { ...d.saved, name: to } } : d));
    };
    window.addEventListener(SOLVE_RENAMED, f);
    return () => window.removeEventListener(SOLVE_RENAMED, f);
  }, []);
  const [busy, setBusy] = useState(false);
  // Live progress: the Rust solve's events (mapping / planning) and the emulator check's.
  const [prog, setProg] = useState<SolveProgress | null>(null);
  const [trail, setTrail] = useState<{ ms: number; est: number }[]>([]);
  const [check, setCheck] = useState<CheckProgress | null>(null);
  const busyRef = useRef(false);
  busyRef.current = busy;
  useEffect(() => {
    let off: (() => void) | undefined;
    api
      .onSolveProgress((p) => {
        if (!busyRef.current) return; // another panel's solve, or a late event
        setProg(p);
        if (p.estimate != null)
          setTrail((t) =>
            t.length && t[t.length - 1].ms === p.ms ? t : [...t.slice(-299), { ms: p.ms, est: p.estimate! }],
          );
      })
      .then(
        (f) => (off = f),
        () => {},
      );
    return () => off?.();
  }, []);
  const [playing, setPlaying] = useState(false);
  const worker = useRef<Worker | null>(null);
  const job = useRef(0);
  useEffect(() => () => worker.current?.terminate(), []);
  const run = () => {
    if (!input) return;
    // The solver works out only the states good play reaches: the item in hand is a second start.
    const start = item ? [item] : [];
    // The solve runs in Rust (craft::solver; a new one stops the last), then the Solver tab plays
    // its policy on the emulator in a worker, asking Rust about each item it meets.
    const id = ++job.current;
    setBusy(true);
    setProg(null);
    setTrail([]);
    setCheck(null);
    setPlaying(false);
    worker.current?.terminate();
    worker.current = null;
    api
      .craftSolve(rustReq(input, start, pool.base.id))
      .then((out) => {
        if (id !== job.current) return;
        const fromItem = !!item;
        setDone({ sig: inputSig, core: coreSig, prices: pricesSig, d: { job: id, out, fromItem }, input });
        setBusy(false);
        if (base && out.converged && out.startValue != null)
          play(id, out.id, {
            pool,
            base,
            ilvl,
            basePrice: input.basePrice,
            moves: out.moves,
            runs: 300,
            seed: id,
            desecratedWeight,
            restartClicks: input.restartClicks ?? 1,
            ...(fromItem && item ? { start: item } : {}),
            ...(fromItem && input.restartPrice != null ? { restartPrice: input.restartPrice } : {}),
          });
      })
      .catch((e) => {
        if (id !== job.current) return;
        setDone({ sig: inputSig, core: coreSig, prices: pricesSig, d: { job: id, error: String(e) }, input });
        setBusy(false);
      });
  };
  const play = (id: number, solveId: number, j: CheckJob) => {
    setPlaying(true);
    const fin = (p: { play?: Played; error?: string }) => {
      if (id !== job.current) return;
      setPlaying(false);
      setDone((d) =>
        d && d.d.job === id ? { ...d, d: { ...d.d, play: p.play, ...(p.error ? { playError: p.error } : {}) } } : d,
      );
    };
    const ask: Ask = {
      items: async (items) => (await api.craftPlanQuery(solveId, { items })).answers,
      choices: async (item) => (await api.craftPlanQuery(solveId, { choices: item })).choices ?? [],
    };
    if (typeof Worker === "undefined") {
      // No worker (the UI harness): run on the page.
      playCheck(j, ask, (p) => id === job.current && setCheck(p)).then(
        (play) => fin({ play }),
        (e) => fin({ error: String(e) }),
      );
      return;
    }
    const w = new Worker(new URL("./craftPlanWorker.ts", import.meta.url), { type: "module" });
    worker.current = w;
    w.onmessage = (e: MessageEvent<FromWorker>) => {
      const m = e.data;
      if ("done" in m) return fin(m);
      if ("progress" in m) return void (id === job.current && setCheck(m.progress));
      const q = m.items ? ask.items(m.items) : ask.choices(m.choices!);
      q.then(
        (result) => w.postMessage({ answer: m.ask, result } satisfies ToWorker),
        (err) => w.postMessage({ answer: m.ask, error: String(err) } satisfies ToWorker),
      );
    };
    w.onerror = (e) => fin({ error: e.message || "the emulator check failed" });
    w.postMessage({ job: j } satisfies ToWorker);
  };
  const stop = () => {
    api.craftSolveStop().catch(() => {});
  };
  return { done, setDone, busy, setBusy, prog, trail, check, playing, setPlaying, worker, job, run, stop };
}
export type Solve = ReturnType<typeof useSolve>;

/** A saved solve opened: its settings in, its result shown without solving. */
export function useOpenedSolve({
  opened,
  onOpenedTaken,
  pool,
  goal,
  costs,
  request,
  solve,
}: {
  opened?: SavedOpen<Played> | null;
  onOpenedTaken?: () => void;
  pool: Pool;
  goal: PlanGoal;
  costs: PlanCosts;
  request: PlanRequest;
  solve: Solve;
}) {
  const { setTargets, setAllow, setQuality, setAnointText } = goal;
  const { setBaseText, setRestartText, setClickText, setRestartClicksText } = costs;
  const { setSalvage } = request;
  const { worker, job, setBusy, setPlaying, setDone } = solve;
  useEffect(() => {
    if (!opened || opened.view.poolId !== pool.base.id) return;
    const v = opened.view;
    setTargets(v.targets);
    setAllow(v.allow);
    setQuality(v.quality ?? null);
    setAnointText(v.anoint ?? "");
    setBaseText(String(v.basePrice));
    setRestartText(v.restartPrice != null ? String(v.restartPrice) : "");
    setClickText(v.clickPrice ? String(v.clickPrice) : "");
    setRestartClicksText(String(v.restartClicks ?? 1));
    // After the targets' reset of the sale prices (that effect runs first on the same change).
    setTimeout(() => setSalvage(v.salvage?.length ? v.salvage : null), 0);
    worker.current?.terminate();
    worker.current = null;
    setBusy(false);
    setPlaying(false);
    setDone({
      sig: "",
      core: coreOf(
        v.poolId,
        v.base,
        v.ilvl,
        v.targets,
        v.basePrice,
        v.allow,
        v.startSig,
        v.quality,
        v.restartPrice,
        v.clickPrice,
        v.restartClicks,
        v.salvage,
      ),
      saved: { name: opened.name, at: opened.saved },
      d: { job: ++job.current, out: opened.out, play: opened.check ?? undefined, fromItem: v.fromItem },
      input: {
        pool,
        ilvl: v.ilvl,
        ...goalOf(v.targets),
        prices: v.prices,
        basePrice: v.basePrice,
        allow: v.allow,
        desecratedWeight: v.desecratedWeight,
        ...(v.base ? { base: v.base } : {}),
        ...(v.quality ? { quality: v.quality } : {}),
        ...(v.restartPrice != null ? { restartPrice: v.restartPrice } : {}),
        ...(v.clickPrice ? { clickPrice: v.clickPrice } : {}),
        ...(v.restartClicks != null ? { restartClicks: v.restartClicks } : {}),
        ...(v.salvage?.length ? { salvage: v.salvage } : {}),
      },
    });
    onOpenedTaken?.();
  }, [opened, pool]); // eslint-disable-line react-hooks/exhaustive-deps
}

/** Saving: a name (the base and targets by default), then the solve, its summary, these settings and the
 * emulator check go to disk. `viewOf` gives the settings to save with the shown solve. */
export function useSaveSolve({
  done,
  setDone,
  result,
  viewOf,
  onSaved,
}: {
  done: Done | null;
  setDone: Dispatch<SetStateAction<Done | null>>;
  result: SolveOut | null;
  viewOf: (done: Done) => SavedView;
  onSaved?: () => void;
}) {
  const [saveName, setSaveName] = useState<string | null>(null);
  const [saveMsg, setSaveMsg] = useState<string | null>(null);
  const save = () => {
    if (!done || !result || saveName == null || !saveName.trim()) return;
    const view = viewOf(done);
    const name = saveName.trim();
    setSaveMsg("Saving…");
    api
      .craftSolveSave(result.id, name, result, view, done.d.play ?? null)
      .then(() => {
        setDone((d) =>
          d && d.d.job === done.d.job ? { ...d, saved: { name, at: Math.floor(Date.now() / 1000) } } : d,
        );
        setSaveName(null);
        setSaveMsg(null);
        onSaved?.();
      })
      .catch((e) => setSaveMsg(String(e)));
  };
  return { saveName, setSaveName, saveMsg, setSaveMsg, save };
}
export type SaveSolve = ReturnType<typeof useSaveSolve>;
