// The crafting solver's panel on the Craft tab's Solve view (the solve and every answer are Rust's:
// src/craftPlanner.ts): target mods in, the expected cost from a new base, how it decides, the
// milestones with their decision tables, what to do when, the likeliest way through, currency used
// per finished item (the policy simulated on the emulator), Save…, and "Craft it in the emulator"
// (the emulator guided by this solve: CraftGuide). `item` is a pasted starting item: the route and the
// simulated runs start from it (bought already, so not counted).
// Targets per base and the settings are view preferences (localStorage).
import { useEffect, useMemo, useRef, useState } from "react";
import { solveName } from "./solveName";
import { createPortal } from "react-dom";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, fmtPrice, prefs } from "./api";
import { guideOf, type Guide } from "./CraftGuide";
import { useIcons } from "./icons";
import { goalFit, goalOf, MAX_TARGETS, WHITTLE_EDGES, planItem, PLANNER_ASSUMPTIONS, type QualityGoal, rustReq, type PlanAllow, type PlanInput, type Playbook, type SavedOpen, type SavedView, type RouteRow, type SolveOut, type SolveProgress, type Target, type Salvage, SOLVE_RENAMED, type SolveRenamed } from "./craftPlanner";
import { ASTRID, EXTRACTED_USE, playCheck, RESTART_ITEM_USE, SOLD_USE, type Ask, type CheckJob, type CheckProgress, type Played } from "./craftCheck";
import type { FromWorker, ToWorker } from "./craftPlanWorker";
import { AnointPicker, anointCost } from "./AnointPicker";
import { ComboBox } from "./ComboBox";
import { affixDelta, notablePicks, CATALYSTS, grantedName, grantedSkills, itemText, mulberry32, newItem, qualityBreakpoint, WEIGHT_FLAG_TEXT, type BaseItem, type Item, type Pool, type RevealOption, type Step, type WeightFlag } from "./craftSim";
import type { PriceFocus } from "./craftRecipes";
import { applyFocus } from "./priceFocus";
import { QuickPrice } from "./QuickPrice";
import { grantedKeep, notablesKeep } from "./stageCheck";
import { Help } from "./Help";
import { SolveProgressView } from "./SolveProgress";
import { BudgetChanceView } from "./BudgetChanceView";
import { finishedOf, fmt, ItemPrice, pctOf, PlanSteps, stageCount, WhatToDo, type CheckCtx } from "./SolverViews";
import { Answer, UsesTable, type Liquidity } from "./CraftPremade";
import type { RecipeCmp } from "./recipeGoal";

/** Moves only a rare takes (or that make a magic item rare): off while the craft stays magic. */
const RARE_ONLY = new Set<keyof PlanAllow>(["essences", "whittling", "fracture", "bones"]);
const DEFAULT_ALLOW: PlanAllow = { greater: true, perfect: true, omens: true, essences: true, whittling: true, fracture: true, bones: true };
const modKey = (m: { text: string; affix: string }) => `${m.affix}|${m.text}`;
/** A click count: whole clicks from 10 up. */
const fmtClicks = (n: number) => (n >= 10 || Number.isInteger(n) ? Math.round(n).toLocaleString("en-US") : n.toFixed(1));

/** A new base's price, set by the user (none until then: starting over isn't free). */
const readBase = (id: string): number | null => {
  const v = prefs.getStr(`craft.plan.base.${id}`);
  const n = v == null || v === "" ? NaN : Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
};

type ResultTab = "plan" | "stages" | "uses";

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
  incomingPlan?: { n: number; poolId: string; basePrice?: number; restartPrice?: number; recipe?: RecipeCmp; quality?: QualityGoal | null; targets: Target[] } | null;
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
  // Starting over buys a new base: its price comes from the market (the buttons below), never a
  // free default. Typed as text so an empty box stays empty.
  // Per pool, and per granted skill where the base grants one of a list (an Archmage Absent Amulet and a
  // Rhoa Mount one aren't the same price).
  // Picked notables (Twisted / Distorted Amulets) likewise.
  const notablesOn = notablePicks(pool, base, notables).filter((n): n is string => !!n);
  const baseKey = [pool.base.id, ...(granted ? [grantedName(granted)] : []), ...notablesOn].join(".");
  const [baseText, setBaseText] = useState(() => readBase(baseKey)?.toString() ?? "");
  useEffect(() => setBaseText(readBase(baseKey)?.toString() ?? ""), [baseKey]);
  const baseNum = baseText.trim() === "" ? NaN : Number(baseText.replace(",", "."));
  const basePrice = Number.isFinite(baseNum) && baseNum >= 0 ? baseNum : null;
  // With a pasted starting item: starting over can buy another one of it (its price typed here; empty =
  // a new base). Not stored, like the pasted text.
  const [restartText, setRestartText] = useState("");
  const restartNum = restartText.trim() === "" ? NaN : Number(restartText.replace(",", "."));
  const restartPrice = item && Number.isFinite(restartNum) && restartNum >= 0 ? restartNum : null;
  // Clicks: the solve can weigh each click (an item used, a reveal pick, an Echoes throw-back) at a
  // divine price, and a start over at its own number of clicks. Empty / 0 = divine only; the clicks
  // are reported either way.
  const [clickText, setClickText] = useState(() => prefs.getStr("craft.plan.clickPrice") ?? "");
  useEffect(() => prefs.setStr("craft.plan.clickPrice", clickText.trim()), [clickText]);
  const clickNum = Number(clickText.replace(",", "."));
  const clickPrice = clickText.trim() !== "" && Number.isFinite(clickNum) && clickNum > 0 ? clickNum : 0;
  const [restartClicksText, setRestartClicksText] = useState(() => prefs.getStr("craft.plan.restartClicks") || "1");
  useEffect(() => prefs.setStr("craft.plan.restartClicks", restartClicksText.trim()), [restartClicksText]);
  const rcNum = Number(restartClicksText.replace(",", "."));
  const restartClicks = restartClicksText.trim() !== "" && Number.isFinite(rcNum) && rcNum >= 0 ? rcNum : 1;
  const [checkErr, setCheckErr] = useState<string | null>(null);
  const grantedOn = !!(granted && base && grantedSkills(base).includes(granted));
  /** "Absent Amulet granting Archmage" (or just the base). */
  const baseLabel = `${base?.name ?? pool.base.name}${grantedOn ? ` granting ${grantedName(granted!)}` : ""}${notablesOn.length ? ` allocating ${notablesOn.join(" + ")}` : ""}`;
  // A normal base of this type at the item level, as the trade search sees it.
  const baseCheck = (): { text: string; focus: PriceFocus } | null => {
    if (!base) return null;
    const it = newItem(pool, base, ilvl, mulberry32(1), granted);
    if (it.notables) notablesOn.length ? (it.notables = notablesOn) : delete it.notables;
    return { text: itemText(it), focus: { keep: [...grantedKeep(base, granted), ...notablesKeep(pool, base, notablesOn)], anyOf: [], base: base.name, rarity: "normal", ilvl, fractured: false, note: `Solver: a new ${baseLabel} (normal, item level ${ilvl} or more) to start over on` } };
  };
  const onSite = () => {
    const g = baseCheck();
    if (!g) return;
    setCheckErr(null);
    (async () => {
      const pc = await api.tradePriceCheck(g.text, league);
      await openUrl(await api.tradeLink(league, applyFocus(pc.state, g.focus).state));
    })().catch((e) => setCheckErr(String(e)));
  };
  const open = true;

  // Mods to pick from: one row per (side, text), with the tiers this item level allows.
  const options = useMemo(() => {
    const m = new Map<string, { text: string; affix: "prefix" | "suffix"; tiers: number[] }>();
    for (const x of pool.mods) {
      if (x.level > ilvl || (x.affix !== "prefix" && x.affix !== "suffix")) continue;
      const k = modKey(x);
      const e = m.get(k) ?? { text: x.text, affix: x.affix, tiers: [] };
      e.tiers.push(x.tier);
      m.set(k, e);
    }
    return [...m.values()].map((e) => ({ ...e, tiers: e.tiers.sort((a, b) => a - b) })).sort((a, b) => a.affix.localeCompare(b.affix) || a.text.localeCompare(b.text));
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
    return { pool, ilvl, ...goalOf(targets), prices: pr, basePrice, allow, desecratedWeight, ...(base ? { base: base.name } : {}), ...(qgoal ? { quality: qgoal } : {}), ...(restartPrice != null ? { restartPrice } : {}), ...(clickPrice > 0 ? { clickPrice } : {}), ...(restartClicks !== 1 ? { restartClicks } : {}), ...(salvage?.length ? { salvage } : {}) };
  }, [pool, ilvl, targets, prices, basePrice, allow, desecratedWeight, base, qgoal, restartPrice, clickPrice, restartClicks, salvage]);
  // The Solver tab's pasted starting item is part of what's solved (its route and emulator runs).
  const startSig = item ? JSON.stringify(planItem(item)) : "";
  const inputSig = useMemo(() => (input ? JSON.stringify([pool.base.id, base?.name, ilvl, targets, basePrice, allow, prices.size, desecratedWeight, startSig, qgoal, restartPrice, clickPrice, restartClicks, salvage]) : ""), [input, pool.base.id, base, ilvl, targets, basePrice, allow, prices.size, startSig, qgoal, restartPrice, clickPrice, restartClicks, salvage]);
  // The craft without the prices: a saved solve stays shown while this is unchanged (it was solved
  // at its own day's prices).
  const coreOf = (poolId: string, b: string | null | undefined, lv: number, t: Target[], bp: number | null, al: PlanAllow, ss: string, qg: QualityGoal | null | undefined, rp: number | null | undefined, cp: number | undefined, rc: number | undefined, sv: Salvage[] | null | undefined) =>
    JSON.stringify([poolId, b ?? null, lv, t, bp, al, ss, qg ?? null, rp ?? null, cp ?? 0, rc ?? 1, sv?.length ? sv : null]);
  const coreSig = coreOf(pool.base.id, base?.name, ilvl, targets, basePrice, allow, startSig, qgoal, restartPrice, clickPrice, restartClicks, salvage);

  const [done, setDone] = useState<{ sig: string; core: string; saved?: { name: string; at: number }; d: { job: number; out?: SolveOut; error?: string; play?: Played; playError?: string; fromItem?: boolean }; input: PlanInput } | null>(null);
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
        if (p.estimate != null) setTrail((t) => (t.length && t[t.length - 1].ms === p.ms ? t : [...t.slice(-299), { ms: p.ms, est: p.estimate! }]));
      })
      .then((f) => (off = f), () => {});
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
        setDone({ sig: inputSig, core: coreSig, d: { job: id, out, fromItem }, input });
        setBusy(false);
        if (base && out.converged && out.startValue != null)
          play(id, out.id, { pool, base, ilvl, basePrice: input.basePrice, moves: out.moves, runs: 300, seed: id, desecratedWeight, restartClicks: input.restartClicks ?? 1, ...(fromItem && item ? { start: item } : {}), ...(fromItem && input.restartPrice != null ? { restartPrice: input.restartPrice } : {}) });
      })
      .catch((e) => {
        if (id !== job.current) return;
        setDone({ sig: inputSig, core: coreSig, d: { job: id, error: String(e) }, input });
        setBusy(false);
      });
  };
  const play = (id: number, solveId: number, j: CheckJob) => {
    setPlaying(true);
    const fin = (p: { play?: Played; error?: string }) => {
      if (id !== job.current) return;
      setPlaying(false);
      setDone((d) => (d && d.d.job === id ? { ...d, d: { ...d.d, play: p.play, ...(p.error ? { playError: p.error } : {}) } } : d));
    };
    const ask: Ask = {
      items: async (items) => (await api.craftPlanQuery(solveId, { items })).answers,
      choices: async (item) => (await api.craftPlanQuery(solveId, { choices: item })).choices ?? [],
    };
    if (typeof Worker === "undefined") {
      // No worker (the UI harness): run on the page.
      playCheck(j, ask, (p) => id === job.current && setCheck(p)).then((play) => fin({ play }), (e) => fin({ error: String(e) }));
      return;
    }
    const w = new Worker(new URL("./craftPlanWorker.ts", import.meta.url), { type: "module" });
    worker.current = w;
    w.onmessage = (e: MessageEvent<FromWorker>) => {
      const m = e.data;
      if ("done" in m) return fin(m);
      if ("progress" in m) return void (id === job.current && setCheck(m.progress));
      const q = m.items ? ask.items(m.items) : ask.choices(m.choices!);
      q.then((result) => w.postMessage({ answer: m.ask, result } satisfies ToWorker), (err) => w.postMessage({ answer: m.ask, error: String(err) } satisfies ToWorker));
    };
    w.onerror = (e) => fin({ error: e.message || "the emulator check failed" });
    w.postMessage({ job: j } satisfies ToWorker);
  };
  const stop = () => {
    api.craftSolveStop().catch(() => {});
  };

  // A saved solve opened: its settings in, its result shown without solving.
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
      core: coreOf(v.poolId, v.base, v.ilvl, v.targets, v.basePrice, v.allow, v.startSig, v.quality, v.restartPrice, v.clickPrice, v.restartClicks, v.salvage),
      saved: { name: opened.name, at: opened.saved },
      d: { job: ++job.current, out: opened.out, play: opened.check ?? undefined, fromItem: v.fromItem },
      input: { pool, ilvl: v.ilvl, ...goalOf(v.targets), prices: v.prices, basePrice: v.basePrice, allow: v.allow, desecratedWeight: v.desecratedWeight, ...(v.base ? { base: v.base } : {}), ...(v.quality ? { quality: v.quality } : {}), ...(v.restartPrice != null ? { restartPrice: v.restartPrice } : {}), ...(v.clickPrice ? { clickPrice: v.clickPrice } : {}), ...(v.restartClicks != null ? { restartClicks: v.restartClicks } : {}), ...(v.salvage?.length ? { salvage: v.salvage } : {}) },
    });
    onOpenedTaken?.();
  }, [opened, pool]); // eslint-disable-line react-hooks/exhaustive-deps
  const current = !!done && (done.saved ? done.core === coreSig : done.sig === inputSig);
  const result = done && !done.d.error && current ? (done.d.out ?? null) : null;
  // Saving: a name (the base and targets by default), then the solve, its summary, these settings
  // and the emulator check go to disk.
  const [saveName, setSaveName] = useState<string | null>(null);
  const [saveMsg, setSaveMsg] = useState<string | null>(null);
  const summaryOf = (bp: number, fromItem: boolean) => `${baseLabel}, item level ${ilvl} · ${targetsText(targets)}${qgoal ? ` · ${qgoal.min}% ${qgoal.catalyst} quality` : ""}${anointPick ? ` · anointed ${anointPick.name}` : ""} · base ${fmtPrice(bp)} div${fromItem ? " · from a starting item" : ""}`;
  const defaultName = () => solveName(base?.name ?? pool.base.name, targets);
  const save = () => {
    if (!done || !result || saveName == null || !saveName.trim()) return;
    const inp = done.input;
    const view: SavedView = {
      summary: summaryOf(inp.basePrice, !!done.d.fromItem),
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
      ...(done.d.fromItem && inp.restartPrice != null && item ? { restartPrice: inp.restartPrice, restartItem: item } : {}),
      ...(done.d.fromItem && item ? { startItem: item } : {}),
      ...(inp.clickPrice ? { clickPrice: inp.clickPrice } : {}),
      ...(inp.clickPrice && freshPb ? { startDiv: freshPb.div } : {}),
      ...(inp.restartClicks != null ? { restartClicks: inp.restartClicks } : {}),
      ...(inp.salvage?.length ? { salvage: inp.salvage } : {}),
      ...(grantedOn ? { granted: granted! } : {}), ...(notablesOn.length ? { notables: notablePicks(pool, base, notables).map((n) => n ?? "") } : {}),
      ...(anointPick ? { anoint: anointPick.name } : {}),
    };
    const name = saveName.trim();
    setSaveMsg("Saving…");
    api
      .craftSolveSave(result.id, name, result, view, done.d.play ?? null)
      .then(() => {
        setDone((d) => (d && d.d.job === done.d.job ? { ...d, saved: { name, at: Math.floor(Date.now() / 1000) } } : d));
        setSaveName(null);
        setSaveMsg(null);
        onSaved?.();
      })
      .catch((e) => setSaveMsg(String(e)));
  };
  // What Rust says about the item in hand (and, on the Solver tab, the route): asked whenever the
  // solve or the item changes.
  type Here =
    | { error: string }
    | { reveal: { o: RevealOption; v: number | null }[] | null }
    | { key: string; goal: boolean; value: number | null; choices: { label: string; step: Step | null; q: number; cost: number; bound: boolean; move?: { lord: string | null; fracture?: boolean } }[] };
  const [view, setView] = useState<{ id: number; here: Here | null; route: RouteRow[]; fromItem: boolean; playbook: Playbook | null; freshPb: Playbook | null; step: RouteRow | null } | null>(null);
  useEffect(() => {
    if (!result) return setView(null);
    let alive = true;
    const id = result.id;
    (async () => {
      const pi = item ? planItem(item) : null;
      // The Solver tab: the route and the playbook from the pasted item (else a new base); the
      // emulator: the item's best move explained (a one-step route).
      const from = pi ? { from: pi } : {};
      const q = await api.craftPlanQuery(id, { ...(pi ? { items: [pi], choices: pi } : {}), route: from, playbook: from });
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
              return { label: c.label, step: mv ? mv.step : null, q: c.q, cost: c.cost, bound: c.bound, ...(mv ? { move: { lord: mv.lord, fracture: mv.fracture } } : {}) };
            }),
          };
      }
      // The result line's divine / clicks split is from a new base.
      const freshPb = fromItem ? ((await api.craftPlanQuery(id, { playbook: { max: 0 } })).playbook ?? null) : playbook;
      if (alive) setView({ id, here, route, fromItem, playbook, freshPb, step: fromItem ? step : null });
    })().catch((e) => alive && setView({ id, here: { error: String(e) }, route: [], fromItem: false, playbook: null, freshPb: null, step: null }));
    return () => {
      alive = false;
    };
  }, [result?.id, item]); // eslint-disable-line react-hooks/exhaustive-deps
  const here = view && result && view.id === result.id ? view.here : null;
  const fresh = result ? result.startValue : null;
  const stale = done && !current;
  const route = view && result && view.id === result.id ? view.route : [];
  const fromItem = !!view?.fromItem;
  const playbook = view && result && view.id === result.id ? view.playbook : null;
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
        granted: grantedOn ? granted : null,
        notables: notablePicks(pool, base, notables),
        anoint: anointPick ? { name: anointPick.name, cost: anointDiv } : null,
        freshCost: result?.startValue != null ? result.startValue + done.input.basePrice : null,
        onCount: (list) => {
          setSalvage(list.length ? list : null);
          setRunAfter(true);
        },
      }
    : null;
  // A recipe planned in the Solver: its prices in, solved once the targets are in; its cost kept for
  // the comparison line while the targets are the recipe's (by text and side).
  // (tiers and groups too: the recipe's share was counted against exactly these targets).
  const tKey = (ts: Target[]) => JSON.stringify(ts.map((t) => [t.text, t.affix, t.maxTier, t.need ?? 1, t.group != null]).sort());
  const [recipeCmp, setRecipeCmp] = useState<(RecipeCmp & { key: string }) | null>(null);
  const seenPlan = useRef(0);
  // The plan is kept pending until the panel has settled on it: the base price key moves as the starting
  // item and its granted skill arrive (which reset the base price), and the targets arrive after the plan.
  // Applied and solved at once, both prices would be blank and nothing solved.
  const [pendingPlan, setPendingPlan] = useState<NonNullable<typeof incomingPlan> | null>(null);
  useEffect(() => {
    if (!incomingPlan || incomingPlan.n === seenPlan.current) return;
    seenPlan.current = incomingPlan.n;
    setRecipeCmp(incomingPlan.recipe ? { ...incomingPlan.recipe, key: tKey(incomingPlan.targets) } : null);
    setPendingPlan(incomingPlan);
  }, [incomingPlan]); // eslint-disable-line react-hooks/exhaustive-deps
  // A plan's quality goal (null = none) replaces this base's; a plan without one keeps it. Applied once the
  // panel is on the plan's pool (its pool can arrive after the plan, and switching reads that base's goal).
  useEffect(() => {
    if (pendingPlan && pendingPlan.quality !== undefined && pool.base.id === pendingPlan.poolId) setQuality(pendingPlan.quality);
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
    if (!pendingPlan || !input || tKey(targets) !== tKey(pendingPlan.targets) || (pendingPlan.restartPrice != null && restartPrice == null)) return;
    // Not before the plan's quality goal is in (else it solves with the base's old one).
    if (pendingPlan.quality !== undefined && JSON.stringify(quality ?? null) !== JSON.stringify(pendingPlan.quality ?? null)) return;
    setPendingPlan(null);
    run();
  }, [pendingPlan, input]); // eslint-disable-line react-hooks/exhaustive-deps
  // "Re-solve counting these sales": solve once the new sale list is in the input.
  useEffect(() => {
    if (!runAfter) return;
    setRunAfter(false);
    run();
  }, [runAfter, input]); // eslint-disable-line react-hooks/exhaustive-deps
  const freshPb = view && result && view.id === result.id ? view.freshPb : null;
  // As solved (a saved solve opened keeps its own).
  const solvedClick = done?.input.clickPrice ?? 0;
  const solvedRc = done?.input.restartClicks ?? 1;
  const icons = useIcons();
  const moveItems = useMemo(() => new Map((result?.moves ?? []).map((m) => [m.label, m.items ?? []])), [result]);
  const playedFrom = done?.d.play && done.d.fromItem ? "your item" : "a new base";
  // What one finished item uses (the emulator's uses are per run: scaled by runs / finished), priced as
  // solved; the Crafts view's table (`UsesTable`).
  const uses = useMemo(() => {
    const play = done?.d.play;
    if (!play?.uses) return [];
    const per = play.finished > 0 ? play.runs / play.finished : 1;
    return Object.entries(play.uses)
      .map(([name, n]) => {
        const base = name.endsWith(" (base)");
        // A sale's price varies by item: the runs' average sale per use (negative: money back).
        if (name === SOLD_USE) return { name, n: n * per, price: play.sold != null && n > 0 ? -play.sold / n : null, note: "as solved" };
        // Astrid's back: minus its price (the Orb of Extraction is priced as itself).
        const astrid = done?.input.prices[ASTRID] ?? prices.get(ASTRID);
        if (name === EXTRACTED_USE) return { name, n: n * per, price: astrid == null ? null : -astrid };
        const p = base ? (done?.input.basePrice ?? 0) : name === RESTART_ITEM_USE ? (done?.input.restartPrice ?? null) : (done?.input.prices[name] ?? prices.get(name) ?? null);
        return { name, n: n * per, price: p };
      })
      .sort((a, b) => (b.price ?? 0) * b.n - (a.price ?? 0) * a.n || b.n - a.n);
  }, [done, prices]);

  const add = (key: string) => {
    const o = options.find((x) => modKey(x) === key);
    if (!o || targets.some((t) => modKey(t) === key)) return;
    setTargets([...picked, { text: o.text, affix: o.affix, maxTier: o.tiers[0] }]);
  };
  // "At least N of these" groups: members share a `group` id and carry the group's `need`.
  const groupName = (n: number) => String.fromCharCode(65 + n);
  // "any 2 of these 3" / "all 3 of these": the group's need as a phrase, not a bare number.
  const needText = (k: number, m: number) => (k === m ? (m === 2 ? "both of these" : `all ${m} of these`) : `any ${k} of these ${m}`);
  const groupIds = [...new Set(targets.flatMap((t) => (t.group != null ? [t.group] : [])))];
  const setGroup = (i: number, v: string) => {
    const t = picked[i];
    if (v === "") return setTargets(picked.map((x, j) => (j === i ? { text: x.text, affix: x.affix, maxTier: x.maxTier } : x)));
    const g = v === "new" ? Math.max(-1, ...groupIds) + 1 : Number(v);
    const need = targets.find((x) => x.group === g)?.need ?? 1;
    setTargets(picked.map((x, j) => (j === i ? { ...t, group: g, need } : x)));
  };
  const setNeed = (g: number, n: number) => setTargets(picked.map((x) => (x.group === g ? { ...x, need: n } : x)));
  const ungroup = (g: number) => setTargets(picked.map((x) => (x.group === g ? { text: x.text, affix: x.affix, maxTier: x.maxTier } : x)));
  // "Any N of these": every required target into one new group, needing all but one.
  const loose = targets.filter((t) => t.group == null);
  const groupLoose = () => {
    const g = Math.max(-1, ...groupIds) + 1;
    setTargets(picked.map((x) => (x.group == null ? { ...x, group: g, need: loose.length - 1 } : x)));
  };
  const fit = targets.length ? goalFit(targets, Math.max(1, Math.floor(pool.base.max_affix / 2)), base ? affixDelta(base.implicits) : [0, 0], base?.name ?? pool.base.name, !!allow.magicOnly) : null;
  // A target whose own weight no source gives (poe2db's placeholder 1, a desecrated mod's setting):
  // the plan's cost for it rests on a guess, so it is flagged.
  const weightFlag = (t: Target): WeightFlag | null => {
    const k = modKey(t);
    const ms = pool.mods.filter((m) => modKey(m) === k && m.weight > 0);
    if (ms.length) return ms.every((m) => m.unweighted) ? "placeholder" : null;
    return pool.desecrated.some((m) => modKey(m) === k) ? "desecrated" : null;
  };
  const flagged = targets.filter((t) => weightFlag(t));
  const targetRow = (t: Target, i: number) => {
    const o = options.find((x) => modKey(x) === modKey(t));
    const wf = weightFlag(t);
    return (
      <tr key={modKey(t)} className={t.group != null ? "cp-member" : undefined}>
        <td className="muted">{t.affix === "prefix" ? "P" : "S"}</td>
        <td title={wf ? WEIGHT_FLAG_TEXT[wf] : undefined}>
          {t.text}
          {wf && <span className="cr-wflag"> weight ?</span>}
        </td>
        <td>
          <select value={t.maxTier} onChange={(e) => setTargets(picked.map((x, j) => (j === i ? { ...x, maxTier: Number(e.target.value) } : x)))} title="This tier or better (T2+ = T2 or T1)">
            {(o?.tiers ?? [t.maxTier]).map((n) => (
              <option key={n} value={n}>
                {n === 1 ? "T1" : `T${n}+`}
              </option>
            ))}
          </select>
        </td>
        <td>
          <select className="cp-group-pick" value={t.group ?? ""} onChange={(e) => setGroup(i, e.target.value)} title="Always: every finished item has it. In a group: only some of the group's mods are needed.">
            <option value="">always</option>
            {groupIds.map((g, n) => (
              <option key={g} value={g}>
                in group {groupName(n)}
              </option>
            ))}
            {!(t.group != null && targets.filter((x) => x.group === t.group).length === 1) && <option value="new">in a new group</option>}
          </select>
        </td>
        <td>
          <button className="linkbtn" onClick={() => setTargets(picked.filter((_, j) => j !== i))} title="Remove">
            ×
          </button>
        </td>
      </tr>
    );
  };

  // The setup (goal mods; costs, options and Solve) renders into the Solver's left column when it gives
  // hosts, so the goal and Solve sit together in one column; the state stays here. Without hosts (no
  // Solver) it renders in place.
  const setupGoal = <div className="cp-body cp-setup">
          <div className="cr-label">Target mods</div>
          <table className="cp-targets">
            {targets.length > 0 && (
              <thead>
                <tr>
                  <th />
                  <th>Mod</th>
                  <th>Tier</th>
                  <th>Needed</th>
                  <th />
                </tr>
              </thead>
            )}
            <tbody>
              {targets.map((t, i) => (t.group == null ? targetRow(t, i) : null))}
              {groupIds.map((g, n) => {
                const members = targets.flatMap((t, i) => (t.group === g ? [{ t, i }] : []));
                const need = Math.min(Math.max(1, members[0]?.t.need ?? 1), members.length);
                return [
                  <tr key={`g${g}`} className="cp-group">
                    <td colSpan={5}>
                      <div className="cp-group-head">
                        <b>Group {groupName(n)}</b>
                        <span>needs</span>
                        <select className="cp-need" value={need} onChange={(e) => setNeed(g, Number(e.target.value))} title="How many of this group's mods the finished item needs; which ones doesn't matter">
                          {members.map((_, k) => (
                            <option key={k} value={k + 1}>
                              {needText(k + 1, members.length)}
                            </option>
                          ))}
                        </select>
                        <button className="linkbtn" onClick={() => ungroup(g)} title="Each of these mods needed on every item again">
                          split up
                        </button>
                      </div>
                      <div className="muted cp-group-hint">
                        {members.length < 2
                          ? "One mod alone is just needed: put another mod in this group to make it a choice."
                          : need === members.length
                            ? "Every mod below is needed, the same as \"always\"."
                            : `${need === 1 ? "Any one" : `Any ${need}`} of the ${members.length} mods below will do.`}
                      </div>
                    </td>
                  </tr>,
                  ...members.map(({ t, i }) => targetRow(t, i)),
                ];
              })}
            </tbody>
          </table>
          {targets.length < MAX_TARGETS && (
            <div className="cr-row">
              <ComboBox
                className="cp-add"
                placeholder="Add a target mod… (type to search)"
                empty="No mod on this base at this item level matches"
                options={options
                  .filter((o) => !targets.some((t) => modKey(t) === modKey(o)))
                  .map((o) => ({ key: modKey(o), text: o.text, tag: o.affix === "prefix" ? "P" : "S", title: o.affix === "prefix" ? "Prefix" : "Suffix" }))}
                onPick={add}
              />
              {loose.length >= 2 && (
                <button onClick={groupLoose} title={`Allow any few of these ${loose.length} mods instead of all of them (pick how many on the group's line)`}>
                  Need only some of these…
                </button>
              )}
            </div>
          )}
          <div className="cr-row cp-settings">
            <label className="numin" title="Magic: never makes it rare; only Transmutation, Augmentation and Annulment are used. Targets must fit one prefix and one suffix.">
              Finished item is{" "}
              <select value={allow.magicOnly ? "magic" : "rare"} onChange={(e) => setAllow({ ...allow, magicOnly: e.target.value === "magic" })}>
                <option value="rare">magic or rare</option>
                <option value="magic">magic (never goes rare)</option>
              </select>
            </label>
          </div>
          {fit && <div className="cp-fit">{fit}</div>}
          {flagged.length > 0 && (
            <div className="cr-wflag small-label">
              {flagged.map((t) => t.text).join(", ")}: weight not confirmed ({flagged.map((t) => (weightFlag(t) === "placeholder" ? "poe2db's placeholder 1" : "the desecrated weight setting")).filter((x, i, a) => a.indexOf(x) === i).join(", ")}), so the solve's cost for {flagged.length === 1 ? "it" : "them"} is a guess.
            </div>
          )}
          {jewellery && <QualityRow pool={pool} targets={targets} quality={quality} onChange={setQuality} />}
          {(pool.anoints?.length ?? 0) > 0 && (
            <div className="cp-anoint">
              <div className="cr-label cp-section" title="Added after the craft, so it doesn't change the solve; its cost is added to the finished amulet's.">
                Anoint the finished amulet
              </div>
              <AnointPicker anoints={pool.anoints!} value={anointText} onChange={setAnointText} prices={prices} placeholder="none (any anointment)" />
            </div>
          )}
  </div>;
  const setupOptions = <div className="cp-body cp-setup">
          <div className="cr-row cp-settings">
            <label className="numin" title="What a new base costs on the market (starting over buys one)">
              New {baseLabel}{" "}
              <input
                type="text"
                inputMode="decimal"
                placeholder="price"
                value={baseText}
                onChange={(e) => {
                  setBaseText(e.target.value);
                  prefs.setStr(`craft.plan.base.${baseKey}`, e.target.value.trim());
                }}
                style={{ width: 70 }}
              />{" "}
              div
            </label>
            <span className="rc-check">
              <button disabled={!base} onClick={onSite} title={`Open the search for a normal ${baseLabel}, item level ${ilvl}+, in your browser`}>
                Trade site ↗
              </button>
              <button
                disabled={!base}
                onClick={() => {
                  const g = baseCheck();
                  if (g) onPriceCheck(g.text, g.focus);
                }}
                title={`Fill the Trade tab's filters for a normal ${baseLabel} of item level ${ilvl}+. Nothing is searched until you press Search there.`}
              >
                Trade tab
              </button>
            </span>
            {base && (
              <QuickPrice
                league={league}
                what={`a normal ${baseLabel} of item level ${ilvl}+`}
                get={baseCheck}
                onPrice={(v) => {
                  setBaseText(String(v));
                  prefs.setStr(`craft.plan.base.${baseKey}`, String(v));
                }}
              />
            )}
            {item && (
              <label className="numin" title="Start over on another item like the one you start from (priced on the market), instead of a new base. Empty = a new base.">
                Start over on another starting item{" "}
                <input type="text" inputMode="decimal" placeholder="price" value={restartText} onChange={(e) => setRestartText(e.target.value)} style={{ width: 70 }} /> div
              </label>
            )}
          </div>
          {checkErr && <div className="error">{checkErr}</div>}
          <details className="sv-options" open={optionsOpen} onToggle={(e) => { const o = (e.currentTarget as HTMLDetailsElement).open; setOptionsOpen(o); prefs.set("solver.options", o ? 1 : 0); }}>
            <summary>Options: moves it may use, what a click costs</summary>
          <div className="cr-label cp-section">Clicks</div>
          <div className="cr-row cp-settings">
            <label className="numin" title="Value your time: each orb, omen or reveal also costs this much. Empty = only divine counts.">
              Each click costs{" "}
              <input type="text" inputMode="decimal" placeholder="0" value={clickText} onChange={(e) => setClickText(e.target.value)} style={{ width: 70 }} /> div
            </label>
            <label className="numin" title="Clicks a start over takes: buying another base (or starting item) and putting it in place">
              Starting over takes{" "}
              <input type="text" inputMode="decimal" value={restartClicksText} onChange={(e) => setRestartClicksText(e.target.value)} style={{ width: 50 }} /> clicks
            </label>
          </div>
          <div className="cr-label cp-section">Moves it may use</div>
          <div className="cr-row cp-settings">
            {(
              [
                ["greater", "Greater orbs", "Greater orbs"],
                ["perfect", "Perfect orbs", "Perfect orbs"],
                ["omens", "Omens", "Side omens and Omen of Greater Exaltation"],
                ["essences", "Essences", "Essences with one mod on this base"],
                ["whittling", "Whittling", "Chaos Orb + Omen of Whittling (tracks every mod's level: more states)"],
                ["fracture", "Fracturing", "Fracturing Orb"],
                ["bones", "Bones", "Bones with side, lord and Echoes omens, Omen of Light"],
              ] as const
            ).map(([k, label, title]) => (
              <label key={k} className="check" title={allow.magicOnly && RARE_ONLY.has(k) ? `${title}: not on a magic item (the finished item is set to stay magic)` : title}>
                <input type="checkbox" checked={!!allow[k]} disabled={allow.magicOnly && RARE_ONLY.has(k)} onChange={(e) => setAllow({ ...allow, [k]: e.target.checked })} /> {label}
              </label>
            ))}
            {allow.whittling && !allow.magicOnly && (
              <label className="check" title={`Slower and uses more memory; usually the same answer.\n\nOff, mod levels are grouped at ${WHITTLE_EDGES} of your targets' levels: its moves stay safe, its cost may be slightly high.`}>
                <input type="checkbox" checked={!!allow.exactWhittle} onChange={(e) => setAllow({ ...allow, exactWhittle: e.target.checked })} /> exact Whittling levels
              </label>
            )}
          </div>
          </details>
          <div className="cr-row cp-solve-row">
            <button className="primary" onClick={run} disabled={!input || busy}>
              {busy ? "Solving…" : stale ? "Solve again" : "Solve"}
            </button>
            {busy && (
              <button className="linkbtn" onClick={stop}>
                Stop
              </button>
            )}

            {!targets.length && <span className="muted">Add the mods you want.</span>}
            {targets.length > 0 && basePrice == null && <span className="muted">Set what a new base costs (check its price above): starting over buys one.</span>}
            {stale && !busy && <span className="muted">Settings changed since the last solve.</span>}
          </div>
  </div>;
  const multiStage = !!playbook && stageCount(playbook) >= 2;
  const tabs: [ResultTab, string, string, boolean][] = [
    ["plan", "Steps", "The craft in steps: what to use at each and where it leads; the likeliest way through opens to why", true],
    ["stages", multiStage ? "Milestones" : "What to do", multiStage ? "The stages an item passes through (what's fractured), what to do in each, what items there are worth, and the bricks" : "What to do in each situation, what items on the way are worth, and the bricks", !!playbook && (playbook.milestones.length > 1 || playbook.bricks.length > 0 || playbook.rows.length > 0)],
    ["uses", "Currency used", "What one finished item uses, from the emulator's runs", uses.length > 0 && !!done?.d.play],
  ];
  const shownTab = tabs.find((t) => t[0] === resultTab && t[3]) ? resultTab : "plan";
  return (
    <>
      {goalHost ? createPortal(setupGoal, goalHost) : null}
      {optionsHost ? createPortal(setupOptions, optionsHost) : null}
    <div className="cp cp-solver">
      {open && (
        <div className="cp-body">
          {!goalHost && setupGoal}
          {!optionsHost && setupOptions}
          {!result && !busy && !playing && goalHost && (
            <div className="cp-empty">
              <div className="cp-empty-title">The cheapest way to craft it</div>
              <ol>
                <li>Pick the base and the mods you want (left), or import them from an item or a trade search.</li>
                <li>Say what it starts from: a new base, or an item that already has mods.</li>
                <li>Set what a new base costs (Check price fills it in), then <b>Solve</b>.</li>
              </ol>
              <div className="muted">You get the expected cost per finished item, the craft in steps, its milestones (with what items on the way are worth), and a guided run in the emulator.</div>
            </div>
          )}
          {(busy || playing) && <SolveProgressView busy={busy} prog={prog} trail={trail} playing={playing} check={check} />}
          {done?.d.error && done.sig === inputSig && <div className="error">{done.d.error}</div>}
          {result && fresh != null && (
            <div className="cp-result">
              {(() => {
                // The answer (the Crafts view's shape): divine per finished item from a new base, bases and a
                // priced anointment included; profit once the finished item has a price (typed or checked).
                const bp = done?.input.basePrice ?? 0;
                const divCost = (solvedClick > 0 && freshPb ? freshPb.div : fresh) + bp + (anointPick && anointDiv != null ? anointDiv : 0);
                const t = itemPrices.done?.trim().replace(",", ".") ?? "";
                const sale = t !== "" && Number.isFinite(Number(t)) ? Number(t) : null;
                const play = done?.d.play;
                return (
                  <Answer
                    cost={divCost}
                    costTitle={`Expected spend per finished item from a new ${base?.name ?? "base"}, every new base it buys included: the break-even sale price`}
                    sales={sale}
                    salesTitle="What one finished item sells for: check it or type it under the answer"
                    profit={sale != null ? sale - divCost : null}
                    profitTitle="The sale price less the cost per finished item"
                    facts={
                      <>
                        {!result.converged && <span className="warn-text" title="The solve stopped early: costs are lower bounds">⚠ at least this</span>}
                        <span>from a new {base?.name ?? "base"}{bp > 0 ? `, bases at ${fmtPrice(bp)} div included` : ""}</span>
                        {solvedClick > 0 && freshPb ? (
                          <span title="What the solve minimised: divine plus each click at the click price">
                            and about {fmtClicks(freshPb.clicks + solvedRc)} clicks; with clicks at {fmtPrice(solvedClick)} div {fmt(fresh + bp + solvedClick * solvedRc)}
                          </span>
                        ) : freshPb ? (
                          <span>about {fmtClicks(freshPb.clicks + solvedRc)} clicks</span>
                        ) : null}
                        {freshPb && freshPb.sold - (freshPb.extracted ?? 0) > 1e-9 && <span title="Starting over sells the item given up on at the prices you counted (What the bricks are)">{fmtPrice(freshPb.sold - (freshPb.extracted ?? 0))} div back from selling bricks</span>}
                        {freshPb && (freshPb.extracted ?? 0) > 1e-9 && <span title="Before starting over, Astrid's Creativity is taken back out with an Orb of Extraction">{fmtPrice(freshPb.extracted)} div of Astrid's taken out of bricks</span>}
                        {anointPick && <span title={`Instilled after the craft: ${anointPick.emotions.join(" + ")} at the exchange valuation`}>{anointDiv != null ? `anointing ${anointPick.name} ${fmtPrice(anointDiv)} div included` : `anointing ${anointPick.name} not included (emotions not all priced)`}</span>}
                        {play && (
                          <span title={`The solve played ${play.runs} times on the emulator ${playedFrom === "your item" ? "from your item" : "from a new base"}: ${play.finished} finished.${play.refused ? ` ${play.refused} moves weren't allowed and the next best was played.` : ""}`}>
                            played {play.runs} times{playedFrom === "your item" ? " from your item" : ""}: {fmtPrice(play.mean)} ± {fmtPrice(2 * play.se)} div{play.clicks != null ? `, ${fmtClicks(play.clicks)} clicks` : ""}
                            {play.finished < play.runs || play.refused ? <span className="warn-text"> ⚠</span> : null}
                          </span>
                        )}
                      </>
                    }
                    actions={
                      <>
                  {onCraft && (
                  <button
                    className="primary"
                    onClick={() => done && onCraft(guideOf(result.id, done.saved?.name ?? null, { poolId: pool.base.id, base: base?.name ?? null, ilvl, basePrice: done.input.basePrice, desecratedWeight: done.input.desecratedWeight, ...(done.input.clickPrice && freshPb ? { startDiv: freshPb.div } : {}), summary: summaryOf(done.input.basePrice, !!done.d.fromItem), ...(grantedOn ? { granted: granted! } : {}), ...(notablesOn.length ? { notables: notablePicks(pool, base, notables).map((n) => n ?? "") } : {}), ...(done.d.fromItem && item ? { startItem: item } : {}), ...(done.d.fromItem && done.input.restartPrice != null && item ? { restartPrice: done.input.restartPrice, restartItem: item } : {}) }, result.moves, result.startValue))}
                    title="Craft it in the emulator, with the next move shown and done for you"
                  >
                    Craft it in the emulator
                  </button>
                  )}
                  {onCraft && done?.d.fromItem && <span className="muted small-label">{done.input.restartPrice != null ? "on your starting item (starting over buys another)" : "on your starting item (starting over buys a new base)"}</span>}
                      </>
                    }
                    aside={
                      play?.costs?.length ? (
                        <div className="rc-aside">
                          <BudgetChanceView play={play} fromItem={playedFrom === "your item"} />
                        </div>
                      ) : undefined
                    }
                  />
                );
              })()}
              {checkCtx && (
                <div className="row rc-settings cp-sell">
                  <span className="muted">The finished item</span>
                  <ItemPrice ctx={checkCtx} get={() => finishedOf(checkCtx)} what={`the finished item (every target from its wanted tier's lowest roll${checkCtx.anoint ? `, anointed with ${checkCtx.anoint.name}` : ""})`} price={itemPrices.done ?? ""} onPrice={checkCtx.setPrice("done")} />
                </div>
              )}
                {recipeCmp && recipeCmp.key === tKey(targets) && (
                  <div className="cp-recipe-cmp">
                    <span className="muted">The recipe, {recipeCmp.name}: </span>
                    {recipeCmp.cost != null ? (
                      <>
                        <b>{fmtPrice(recipeCmp.cost)} div</b>
                        <span className="muted" title={`The emulator played its steps (starting items included): ${recipeCmp.perFinished != null ? `${fmtPrice(recipeCmp.perFinished)} div per finished item of any outcome, ` : ""}${pctOf(recipeCmp.share)} of which meet these targets`}>
                          {" "}per item meeting these targets ({pctOf(recipeCmp.share)} of its finished items do)
                        </span>
                      </>
                    ) : (
                      <span className="muted">{recipeCmp.perFinished == null ? "never finishes" : "none of its finished items meet these targets"}</span>
                    )}
                    {recipeCmp.catalysing && (
                      <span className="warn-text" title="Omen of Catalysing Exaltation (catalyst-weighted slams) isn't a solver move: this solve does without the recipe's catalysed slams">
                        {" "}⚠ the solve can't use its catalysed slams
                      </span>
                    )}
                    {(() => {
                      const plan = fromItem && playbook ? playbook.spend + (done?.input.restartPrice ?? done?.input.basePrice ?? 0) : fresh != null ? fresh + (done?.input.basePrice ?? 0) : null;
                      if (plan == null || recipeCmp.cost == null) return null;
                      const d = recipeCmp.cost - plan;
                      return (
                        <span className={d > 0 ? "cp-kind-done" : "muted"}>
                          {" "}
                          · this solve {fmtPrice(plan)} div{d > 0 ? `: ${fmtPrice(d)} cheaper (${pctOf(d / recipeCmp.cost)})` : d < 0 ? `: ${fmtPrice(-d)} dearer` : ""}
                        </span>
                      );
                    })()}
                  </div>
                )}
              {!busy && (
            <div className="cr-row cp-save">
              {done?.saved ? (
                <span className="muted small-label">
                  Saved as <b>{done.saved.name}</b>, solved {ageOf(done.saved.at)} at that day's prices.
                </span>
              ) : (
                <span className="muted small-label">Not saved.</span>
              )}
              {saveName == null ? (
                <>
                  <button className="linkbtn" onClick={() => (setSaveName(done?.saved?.name ?? defaultName()), setSaveMsg(null))} disabled={playing} title={playing ? "After the emulator check (it's saved with the solve)" : "Keep this solve on disk under a name, to open it again without solving"}>
                    {done?.saved ? "Save as…" : "Save…"}
                  </button>
                  {done?.saved && (
                    <button className="linkbtn" onClick={run} disabled={!input} title="Solve this craft again at today's prices">
                      Re-solve at today's prices
                    </button>
                  )}
                </>
              ) : (
                <>
                  <input className="cp-save-name" value={saveName} onChange={(e) => setSaveName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && save()} autoFocus />
                  <button onClick={save} disabled={!saveName.trim()}>
                    Save
                  </button>
                  <button className="linkbtn" onClick={() => (setSaveName(null), setSaveMsg(null))}>
                    cancel
                  </button>
                  <span className="muted small-label">a solve saved under the same name is replaced</span>
                </>
              )}
              {saveMsg && <span className={saveMsg === "Saving…" ? "muted small-label" : "error"}>{saveMsg}</span>}
            </div>
              )}
              {solvedClick > 0 && <div className="muted small-label">The costs to finish below count each click at {fmtPrice(solvedClick)} div (a start over at {fmtClicks(solvedRc)} {solvedRc === 1 ? "click" : "clicks"}).</div>}
              {result.levelEdges != null && (
                <div className="muted" title="Solved with a simpler Whittling model to fit in memory. Its moves are safe; its cost may be slightly high.">
                  Simplified Whittling: the exact solve was too big, so mod levels were grouped coarser ({result.levelEdges} level edges). Its moves are safe; its cost may be a little high.
                </div>
              )}
              {result.lazy && (
                <div className="muted" title="Solved a slower, leaner way to fit in memory. Same answer.">
                  Solved with lazy moves to fit in memory: the same answer.
                </div>
              )}
              {done?.d.playError && <div className="muted">The emulator check failed: {done.d.playError}</div>}
              {here && "error" in here && <div className="muted">Your item: {here.error}</div>}
              {here && "reveal" in here && (
                <div>
                  {here.reveal ? (
                    <>
                      <span className="muted">Reveal: take </span>
                      {here.reveal.map((r, i) => (
                        <span key={i} className={i === 0 ? "cp-best" : "muted"}>
                          {i > 0 && " · "}
                          {i === 0 ? <b>{r.o.m.text}</b> : r.o.m.text} {r.v != null ? `(${fmt(r.v)} to finish)` : ""}
                        </span>
                      ))}
                    </>
                  ) : (
                    <span className="muted">Draw the reveal options (Reveal) and the solver ranks them.</span>
                  )}
                </div>
              )}
              {here && "key" in here && !here.goal && here.value == null && (
                <div className="muted">
                  Your item is off the route the solve worked out.{" "}
                  <button className="linkbtn" onClick={run} disabled={busy}>
                    Solve for this item
                  </button>
                </div>
              )}
              {here && "key" in here && here.goal && <div className="cp-done">Your item has every target.</div>}
              {here && "key" in here && !here.goal && here.value != null && (
                <>
                  <div>
                    <span className="muted">Your item: </span>
                    <b>{fmt(here.value)}</b>
                    <span className="muted"> to finish</span>
                  </div>
                  {(() => {
                    // Bricked: the best move only takes mods off (annul back down) or starts over.
                    const top = here.choices[0];
                    if (!top || (top.step && top.step.kind !== "annul")) return null;
                    const annul = here.choices.find((c) => c.step?.kind === "annul");
                    const fresh = here.choices.find((c) => !c.step);
                    return (
                      <div className="cp-bricked" title="Rolling on costs more than recovering: annul mods off it, or start on a new base">
                        <b>Bricked.</b> {annul && <>Annul back down: {fmt(annul.q)} to finish{annul.bound ? " or more" : ""}</>}
                        {annul && fresh && " · "}
                        {fresh && <>new base: {fmt(fresh.q)}</>}
                      </div>
                    );
                  })()}
                  <table className="cp-moves">
                    <tbody>
                      {here.choices.map((c, i) => (
                        <tr key={c.label} className={i === 0 ? "cp-best" : ""}>
                          <td>{i === 0 ? "Best" : ""}</td>
                          <td>{c.label}</td>
                          <td className="num muted" title="This move's own cost">
                            {fmtPrice(c.cost)}
                          </td>
                          <td className="num" title="Expected divine to finish after this move, playing the best move from then on">
                            {fmt(c.q)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </>
              )}
              {route.length > 0 && (
                <>
                  <nav className="cp-tabs">
                    {tabs
                      .filter((t) => t[3])
                      .map(([k, label, title]) => (
                        <button key={k} type="button" className={"subnav-item" + (k === shownTab ? " on" : "")} title={title} onClick={() => (setResultTab(k), prefs.setStr("solver.tab", k))}>
                          {label}
                        </button>
                      ))}
                  </nav>
                  {/* every view stays mounted (prices typed on Milestones survive a tab switch), the others hidden */}
                  <div className="cp-tab" hidden={shownTab !== "plan"}>
                    {playbook && <PlanSteps pb={playbook} fromItem={fromItem} items={moveItems} icons={icons} route={route} />}
                    <Help id="solver-decides" className="cp-howto" summary="How the solver decides">
                      Every move is scored by its <b>expected cost to finish</b>: its own price, plus for each way it can land the chance × what's left to pay from there (playing the best move again after every roll). The move with the lowest score is the one to use. Carry on while that's below a new base and everything after it ({route[0]?.fresh != null ? fmt(route[0].fresh) : "the start-over cost"}); when recovering beats rolling on, the item is <b>bricked</b>: annul back down or start over.
                      {" "}Items are described the way the solver sees them: <b>✓</b> = a target at a wanted tier, <b>too low</b> = a lower tier of the target holds its place (it has to go before the wanted tier can land), <b>blocked</b> = the same, or another mod that can't sit beside it (a hybrid in its group, a wand's other element), <b>unwanted</b> = mods you don't need; <b>fractured</b> = can't be removed until you start over; "below the lowest wanted" = unwanted mods Whittling takes before your wanted ones; <b>crafted</b> = an essence's or alloy's mod.
                    </Help>
                  </div>
                  <div className="cp-tab" hidden={shownTab !== "stages"}>
                    {playbook && <WhatToDo pb={playbook} fromItem={fromItem} items={moveItems} icons={icons} ctx={checkCtx} />}
                  </div>
                  <div className="cp-tab" hidden={shownTab !== "uses"}>
                    {uses.length > 0 && done?.d.play && (
                      <>
                        <div className="cr-label">Currency used per finished item</div>
                        <div className="muted small-label">The solve played {done.d.play.runs} times on the emulator, from {playedFrom} each time{playedFrom === "your item" ? " (it isn't counted; starting over buys new bases)" : ""}, at the prices it was solved at.</div>
                        <UsesTable rows={uses} liquidity={liquidity} per="Per finished item" totalTitle={`${done.d.play.finished} of ${done.d.play.runs} runs finished; uses per finished item`} />
                      </>
                    )}
                  </div>
                </>
              )}
              {result.unpriced.length > 0 && (
                <details className="muted small-label">
                  <summary>{result.unpriced.length} items have no exchange price, so moves using them aren't offered</summary>
                  {result.unpriced.join(", ")}.
                </details>
              )}
              <div className="muted small-label">
                {result.states} states, {result.moves.length} moves, solved in {result.ms} ms{result.merged.length ? ` (${result.merged.length} set${result.merged.length > 1 ? "s" : ""} of interchangeable targets merged)` : ""}{result.converged ? "" : " (stopped early: costs are lower bounds)"}.
              </div>
            </div>
          )}
          <details className="muted small-label">
            <summary>How it's worked out</summary>
            <ul>
              {PLANNER_ASSUMPTIONS.map((a) => (
                <li key={a}>{a}</li>
              ))}
            </ul>
          </details>
        </div>
      )}
    </div>
    </>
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
      parts.push(`${groups[t.group].need} of (${ts.filter((x) => x.group === t.group).map(one).join(" / ")})`);
    }
  }
  return parts.join(" + ");
}
function shortMod(t: string) {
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

/** The quality goal (rings / amulets): a catalyst type and the least quality %, with each target's
 * next breakpoint under that catalyst (its wanted tier's lowest value, rounded down after quality:
 * +3 to Level of all Spell Skills needs 34% for +4). Above 20% the solve brings in Essence of the
 * Breach (+20% maximum quality), puts the catalysts on, then takes the essence's mod off again. */
function QualityRow({ pool, targets, quality, onChange }: { pool: Pool; targets: Target[]; quality: QualityGoal | null; onChange: (q: QualityGoal | null) => void }) {
  const lowest = (t: Target) => pool.mods.find((m) => m.text === t.text && m.affix === t.affix && m.tier === t.maxTier);
  // Targets a catalyst type can raise, and the quality for their next whole value.
  const hints = Object.entries(CATALYSTS)
    .flatMap(([name, tags]) =>
      targets.flatMap((t) => {
        const m = lowest(t);
        const v = m?.ranges[0]?.[0];
        if (!m || v == null || !m.tags.some((x) => tags.includes(x))) return [];
        const q = qualityBreakpoint(v);
        return q <= 40 ? [{ name, t, v, q, to: Math.floor(v * (1 + q / 100) + 1e-9) }] : [];
      }),
    )
    .sort((a, b) => a.q - b.q);
  // How many targets each catalyst type scales (by the mods' tags). The default when the goal is ticked:
  // the catalyst scaling the most targets, ties to the one reaching a new whole value at the lowest quality;
  // the hints list in that order too.
  const touchN = (name: string) => targets.filter((t) => lowest(t)?.tags.some((x) => (CATALYSTS[name] ?? []).includes(x))).length;
  const firstQ = (name: string) => hints.find((h) => h.name === name)?.q ?? Infinity;
  const ranked = Object.keys(CATALYSTS)
    .filter((n) => touchN(n) > 0)
    .sort((a, b) => touchN(b) - touchN(a) || firstQ(a) - firstQ(b));
  const best = ranked[0] ?? null;
  // The quality that lifts every target it scales to its next value without Essence of the Breach (≤ 20%),
  // else its lowest breakpoint, else 20%.
  const goalFor = (name: string): QualityGoal => {
    const qs = hints.filter((h) => h.name === name).map((h) => h.q);
    const plain = qs.filter((q) => q <= 20);
    return { catalyst: name, min: plain.length ? Math.max(...plain) : qs.length ? Math.min(...qs) : 20 };
  };
  const shown = [...hints].sort((a, b) => touchN(b.name) - touchN(a.name) || a.q - b.q);
  // A goal whose catalyst touches none of the targets (left from another goal on this base: Sibilant
  // after switching a caster amulet to melee skills) only adds catalysts: said, with the fixes.
  const stray = !!quality && quality.min > 0 && targets.length > 0 && touchN(quality.catalyst) === 0;
  return (
    <div className="cr-row cp-settings cp-quality">
      <label className="numin" title="Catalyst quality the finished item needs; the solve adds the catalysts.">
        <input type="checkbox" checked={!!quality && quality.min > 0} onChange={(e) => onChange(e.target.checked ? goalFor(best ?? "Sibilant") : null)} /> Quality goal
      </label>
      {quality && quality.min > 0 && (
        <>
          <select value={quality.catalyst} onChange={(e) => onChange({ ...quality, catalyst: e.target.value })}>
            {Object.entries(CATALYSTS).map(([n, tags]) => (
              <option key={n} value={n}>
                {n} ({tags.join(", ")}){touchN(n) ? ` · ${touchN(n)} target${touchN(n) === 1 ? "" : "s"}` : ""}
              </option>
            ))}
          </select>
          <label className="numin">
            at least <input type="number" min={1} max={40} value={quality.min} onChange={(e) => onChange({ ...quality, min: Math.max(1, Math.min(40, Number(e.target.value) || 1)) })} style={{ width: 52 }} />%
          </label>
        </>
      )}
      {stray && (
        <span className="small-label">
          <span className="warn-text" title={`${quality!.catalyst} quality (${(CATALYSTS[quality!.catalyst] ?? []).join(", ")}) scales none of the target mods: the solve pays for catalysts that change nothing it asks for`}>
            ⚠ raises none of these targets
          </span>{" "}
          {best && (
            <>
              <button className="linkbtn" onClick={() => onChange(goalFor(best))} title={`${best} scales ${touchN(best)} of the targets`}>
                use {best}
              </button>
              {" · "}
            </>
          )}
          <button className="linkbtn" onClick={() => onChange(null)}>
            turn it off
          </button>
        </span>
      )}
      {hints.length > 0 && (
        <span className="muted small-label">
          {shown.slice(0, 3).map((h, k) => (
            <span key={k}>
              {k > 0 ? " · " : ""}
              <button className="linkbtn" onClick={() => onChange({ catalyst: h.name, min: h.q })} title={`At ${h.q}% ${h.name} quality, ${h.t.text} goes from ${h.v} to ${h.to}`}>
                {h.name} {h.q}%: {shortMod(h.t.text)} {h.v} → {h.to}
              </button>
            </span>
          ))}
          {shown.slice(0, 3).some((h) => h.q > 20) && " (over 20% needs Essence of the Breach)"}
        </span>
      )}
    </div>
  );
}
