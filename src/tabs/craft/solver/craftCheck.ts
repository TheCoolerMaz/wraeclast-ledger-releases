// The emulator check: the Rust solve's policy played on the emulator (src/craftSim.ts,
// the rules' own implementation) from a new base or a given item, `runs` times: average divine per
// finished item, its standard error, what was used. The runs advance together and ask Rust about
// the items they meet in batches (`Ask.items`, answers cached by item), so a check of hundreds of
// thousands of steps is a few hundred round trips. A bone's reveal takes the option Rust values
// most; on a bone carrying Omen of Abyssal Echoes (paid with the bone) the three are thrown back when
// the best is worse than a fresh three (Rust's `e0`) plus a click at the click price. A move the emulator keeps refusing (the model missed why) is replaced
// by the next best after `REFUSALS` tries in a row, and counted. `playPolicy` is the one way the
// policy is played: the check's runs and the Craft tab's guided emulator (CraftGuide) both use it, so
// what the emulator plays for you is what the check measured.
import {
  applyStep,
  DEFAULT_SETTINGS,
  LORD_OMEN,
  modLines,
  mulberry32,
  newItem,
  reveal,
  revealOptions,
  stepItems,
  type BaseItem,
  type Item,
  type Lord,
  type Pool,
  type RevealOption,
  type Settings,
} from "../craftSim";
import { planItem, type Answer, type Choice, type PlanItem, type PlanMove } from "./craftPlanner";

export interface Played {
  mean: number;
  se: number;
  finished: number;
  outside: number;
  runs: number;
  /** Average uses per run (= per finished item when every run finishes), by item name; bases included. */
  uses: Record<string, number>;
  /** Times the emulator kept refusing the solver's move and the next best was played. */
  refused: number;
  /** Average clicks per run (`PolicyStep.clicks`; the first base included when bought). */
  clicks?: number;
  /** Its standard error. */
  clicksSe?: number;
  /** Average divine per run got back by selling items given up on (the solve's `salvage`; off `mean`). */
  sold?: number;
  /** Average divine per run got back by taking Astrid's Creativity out with an Orb of Extraction (off `mean`). */
  extracted?: number;
  /** Each run's spend (the first base included when bought), null for a run that didn't finish; cheapest
   * first, unfinished last (`budgetChance`). Absent from older saved solves. */
  costs?: (number | null)[];
}
/** The check so far (`playCheck`'s `onProgress`, at most every 150 ms). */
export interface CheckProgress {
  runs: number;
  /** Runs ended (finished or not), and finished. */
  done: number;
  finished: number;
  steps: number;
  /** Batches asked of Rust, and items answered. */
  asks: number;
  answered: number;
  /** Average cost of the runs ended so far. */
  mean: number | null;
}
export interface CheckJob {
  pool: Pool;
  base: BaseItem;
  ilvl: number;
  basePrice: number;
  moves: PlanMove[];
  runs: number;
  seed: number;
  /** Play from this item (already paid for) instead of a new base. */
  start?: Item;
  /** Start over buys another `start` item at this price (the solve's `restartPrice`), not a new base. */
  restartPrice?: number;
  /** Clicks a start over takes (the solve's `restartClicks`, default 1). */
  restartClicks?: number;
  desecratedWeight?: number;
  maxSteps?: number;
}
/** Rust's answers (craft_plan_query): about items, and every move from an item (the fallback). */
export interface Ask {
  items: (items: PlanItem[]) => Promise<Answer[]>;
  choices: (item: PlanItem) => Promise<Choice[]>;
}

/** Start over on another starting item (a solve with `restartPrice`): the step's label and its use. */
export const RESTART_ITEM_LABEL = "Start over on another starting item";
export const RESTART_ITEM_USE = "Starting item (bought)";
/** A start-over that sells the item given up on (the solve's `salvage`): the step's use. */
export const SOLD_USE = "Item given up on (sold)";
/** Astrid's Creativity taken out of an item given up on by an Orb of Extraction: its use, priced at
 * minus Astrid's price (the Orb is its own use). */
export const EXTRACTED_USE = "Astrid's Creativity (extracted, back)";
export const ASTRID = "Astrid's Creativity";
const EXTRACTION = "Orb of Extraction";
/** Refusals of one move in a row before the check plays the next best instead. */
const REFUSALS = 50;

/** Answers by item, asked in one batch once every run is waiting. */
function batcher(ask: Ask, onAsk?: (n: number) => void) {
  const cache = new Map<string, Answer>();
  let queue: { sig: string; item: PlanItem; done: (a: Answer) => void; fail: (e: unknown) => void }[] = [];
  let scheduled = false;
  const flush = () => {
    scheduled = false;
    const q = queue;
    queue = [];
    const uniq = new Map<string, PlanItem>();
    for (const x of q) if (!cache.has(x.sig)) uniq.set(x.sig, x.item);
    onAsk?.(uniq.size);
    ask.items([...uniq.values()]).then(
      (ans) => {
        [...uniq.keys()].forEach((s, i) => cache.set(s, ans[i]));
        for (const x of q) x.done(cache.get(x.sig)!);
      },
      (e) => q.forEach((x) => x.fail(e)),
    );
  };
  return (item: PlanItem): Answer | Promise<Answer> => {
    const sig = JSON.stringify(item);
    const c = cache.get(sig);
    if (c) return c;
    return new Promise((done, fail) => {
      queue.push({ sig, item, done, fail });
      if (!scheduled) ((scheduled = true), setTimeout(flush, 0));
    });
  };
}

/** One step of the policy: the item before it, what it was, the items it used and their cost at the
 * solve's prices (a move's Rust cost, Abyssal Echoes' price, the base price). */
interface PolicyStep {
  before: Item;
  label: string;
  used: string[];
  cost: number;
  /** Clicks, as the solve counts them: one per item used (a bone's reveal pick on the bone's step), one
   * per Echoes throw-back, the solve's `restartClicks` per start over. */
  clicks: number;
}
/** What the policy plays with: the solve's moves and base, the emulator's settings and randomness,
 * and Rust's answers. */
export interface PolicyEnv {
  pool: Pool;
  base: BaseItem;
  ilvl: number;
  basePrice: number;
  /** Start over on another of this item at `price` (the solve's `restartPrice`) instead of a new base. */
  restart?: { item: Item; price: number };
  /** Clicks a start over takes (default 1). */
  restartClicks?: number;
  /** The skill a new base grants (one of a list), else one at random. */
  granted?: string | null;
  /** A Twisted / Distorted Amulet's notables ("" = random). */
  notables?: string[] | null;
  moves: PlanMove[];
  cfg: Settings;
  rnd: () => number;
  get: (it: PlanItem) => Answer | Promise<Answer>;
  choices: (it: PlanItem) => Promise<Choice[]>;
}
/** How a play ended: finished ("goal"), told to stop, a reveal left to the player ("pending", with the
 * bone's lord omen and Echoes), off the solve ("outside", with why), or out of moves. */
export interface PolicyEnd {
  item: Item;
  why: "goal" | "stop" | "pending" | "outside" | "max";
  note?: string;
  refused: number;
  manual?: { lord?: Lord; echoes: boolean };
}
const revealLabel = (o: RevealOption) =>
  `${o.m.affix === "prefix" ? "P" : "S"}${o.m.tier} ${modLines({ ...o.m, rolls: o.m.ranges.map(() => 0.5) }).join(", ")}`;
/** Plays the solve's policy from `start`: the best move after every roll, a new base when bricked, a
 * bone's reveal by Rust's values (Echoes thrown back when it pays) unless `pickReveals` is false (then
 * it stops after the bone). `stop` is asked before each move with the number of moves made so far (a
 * refused move isn't one: it's retried); every step goes to `onStep`. */
export async function playPolicy(
  env: PolicyEnv,
  start: Item,
  opts: {
    maxSteps: number;
    pickReveals?: boolean;
    stop?: (a: Answer, n: number) => string | null;
    onStep: (s: PolicyStep) => void;
  },
): Promise<PolicyEnd> {
  const { pool, base, ilvl, basePrice, moves, cfg, rnd, get } = env;
  let item = start;
  let refusedRun = 0,
    refused = 0,
    made = 0;
  const ask = async (it: PlanItem) => {
    const a = get(it);
    return a instanceof Promise ? await a : a;
  };
  for (let n = 0; n < opts.maxSteps; n++) {
    const a = await ask(planItem(item));
    if (a.error) return { item, why: "outside", note: a.error, refused };
    if (a.pending) return { item, why: "pending", note: "A desecrated mod is waiting to be revealed.", refused };
    if (a.goal) return { item, why: "goal", refused };
    const halt = opts.stop?.(a, made);
    if (halt != null) return { item, why: "stop", note: halt, refused };
    if (a.best === -1) {
      // Sold first when the solve counts a sale for it (its price comes off the spend).
      if (a.salvage && a.extract)
        opts.onStep({
          before: item,
          label: `${EXTRACTION}: take ${ASTRID} out`,
          used: [EXTRACTION, EXTRACTED_USE],
          cost: -a.salvage,
          clicks: 1,
        });
      else if (a.salvage)
        opts.onStep({
          before: item,
          label: "Sell the item given up on",
          used: [SOLD_USE],
          cost: -a.salvage,
          clicks: 0,
        });
      if (env.restart) {
        opts.onStep({
          before: item,
          label: RESTART_ITEM_LABEL,
          used: [RESTART_ITEM_USE],
          cost: env.restart.price,
          clicks: env.restartClicks ?? 1,
        });
        item = JSON.parse(JSON.stringify(env.restart.item)) as Item;
      } else {
        const fresh = newItem(pool, base, ilvl, rnd, env.granted, env.notables);
        opts.onStep({
          before: item,
          label: `Start over on a new ${base.name}`,
          used: [`${base.name} (base)`],
          cost: basePrice,
          clicks: env.restartClicks ?? 1,
        });
        item = fresh;
      }
      made++;
      continue;
    }
    if (a.best == null || a.best < 0)
      return { item, why: "outside", note: "The solve doesn't cover this item.", refused };
    let mv = moves[a.best];
    if (refusedRun >= REFUSALS) {
      // Refused every time (the model and the rules disagree here): the next best that applies.
      const cs = await env.choices(planItem(item));
      const alt = cs.find(
        (c) =>
          c.move >= 0 &&
          moves[c.move] !== mv &&
          !("error" in applyStep(pool, item, moves[c.move].step, mulberry32(n), cfg)),
      );
      if (!alt) return { item, why: "outside", note: `The emulator refuses ${mv.label} here.`, refused };
      refused++;
      refusedRun = 0;
      mv = moves[alt.move];
    }
    const done = applyStep(pool, item, mv.step, rnd, cfg);
    if ("error" in done) {
      refusedRun++; // nothing used, as in the emulator (an essence's removal may land elsewhere next time)
      continue;
    }
    refusedRun = 0;
    made++;
    let next = done.item;
    if (mv.fracture) {
      // A Fracturing Orb before the reveal (the unrevealed mod counts, it can't be fractured).
      const f = applyStep(pool, next, { kind: "fracture" }, rnd, cfg);
      if ("error" in f) return { item, why: "outside", note: f.error, refused };
      next = f.item;
    }
    const used = mv.items?.length
      ? mv.items
      : [
          ...stepItems(mv.step),
          ...(mv.lord ? [LORD_OMEN[mv.lord as Lord]] : []),
          ...(mv.fracture ? ["Fracturing Orb"] : []),
        ];
    opts.onStep({
      before: item,
      label: mv.label,
      used,
      cost: mv.cost,
      clicks: mv.clicks ?? used.length + (mv.step.kind === "desecrate" ? 1 : 0),
    });
    item = next;
    if (mv.step.kind !== "desecrate") continue;
    const lord = (mv.lord ?? undefined) as Lord | undefined;
    if (opts.pickReveals === false)
      return {
        item,
        why: "pending",
        note: "Pick the revealed mod.",
        refused,
        manual: { lord, echoes: mv.echoes != null },
      };
    let best = (await rankReveal(ask, item, revealOptions(pool, item, rnd, cfg, lord)))[0];
    if (mv.echoes != null && best) {
      const p = await ask(planItem(item, mv.lord));
      // The omen was paid with the bone; the throw-back as the solve weighed it (a click at the click price).
      if (p.e0 != null && (best.v ?? 1e12) > (mv.echoesQ ?? mv.echoes) + p.e0) {
        opts.onStep({ before: item, label: "Abyssal Echoes: three new options", used: [], cost: mv.echoes, clicks: 1 });
        best = (await rankReveal(ask, item, revealOptions(pool, item, rnd, cfg, lord)))[0] ?? best;
      }
    }
    if (!best) return { item, why: "outside", note: "No mod fits the revealed slot.", refused };
    const r = reveal(item, best.o, rnd);
    opts.onStep({ before: item, label: `Reveal: ${revealLabel(best.o)}`, used: [], cost: 0, clicks: 0 });
    item = r;
  }
  return { item, why: "max", refused };
}

/** A drawn reveal's options, best first: the value of the item each leaves (null: not worked out). */
export async function rankReveal(
  get: (it: PlanItem) => Answer | Promise<Answer>,
  item: Item,
  options: RevealOption[],
): Promise<{ o: RevealOption; v: number | null }[]> {
  const ans = await Promise.all(options.map((o) => get(planItem(reveal(item, o, mulberry32(1))))));
  return options.map((o, i) => ({ o, v: ans[i].v ?? null })).sort((a, b) => (a.v ?? 1e15) - (b.v ?? 1e15));
}

export async function playCheck(j: CheckJob, ask: Ask, onProgress?: (p: CheckProgress) => void): Promise<Played> {
  let asks = 0,
    answered = 0,
    steps = 0,
    ended = 0,
    sum = 0,
    last = 0;
  const report = (force = false) => {
    if (!onProgress || (!force && Date.now() - last < 150)) return;
    last = Date.now();
    onProgress({ runs: j.runs, done: ended, finished, steps, asks, answered, mean: ended ? sum / ended : null });
  };
  const get = batcher(ask, (n) => {
    asks++;
    answered += n;
    report();
  });
  const cfg = { ...DEFAULT_SETTINGS, desecratedWeight: j.desecratedWeight ?? DEFAULT_SETTINGS.desecratedWeight };
  const maxSteps = j.maxSteps ?? 500_000;
  const uses: Record<string, number> = {};
  const tally = (n: string) => (uses[n] = (uses[n] ?? 0) + 1 / j.runs);
  let finished = 0,
    outside = 0,
    refused = 0,
    soldSum = 0,
    extractedSum = 0;
  const runClicks: number[] = new Array(j.runs).fill(0);
  const runDone: boolean[] = new Array(j.runs).fill(false);
  const one = async (r: number): Promise<number> => {
    // Each run its own stream, so the result doesn't depend on how the runs interleave.
    const rnd = mulberry32(j.seed * 7919 + r + 1);
    const item = j.start ? (JSON.parse(JSON.stringify(j.start)) as Item) : newItem(j.pool, j.base, j.ilvl, rnd);
    let spent = j.start ? 0 : j.basePrice;
    if (!j.start) {
      tally(`${j.base.name} (base)`);
      runClicks[r] += j.restartClicks ?? 1;
    }
    const env: PolicyEnv = {
      pool: j.pool,
      base: j.base,
      ilvl: j.ilvl,
      basePrice: j.basePrice,
      ...(j.restartClicks != null ? { restartClicks: j.restartClicks } : {}),
      moves: j.moves,
      cfg,
      rnd,
      get,
      choices: ask.choices,
      ...(j.start && j.restartPrice != null ? { restart: { item: j.start, price: j.restartPrice } } : {}),
    };
    const end = await playPolicy(env, item, {
      maxSteps,
      onStep: (st) => {
        steps++;
        spent += st.cost;
        if (st.used[0] === SOLD_USE) soldSum += -st.cost / j.runs;
        if (st.used.includes(EXTRACTED_USE)) extractedSum += -st.cost / j.runs;
        runClicks[r] += st.clicks;
        for (const u of st.used) tally(u);
      },
    });
    if (end.why === "goal") finished++;
    else outside++;
    refused += end.refused;
    runDone[r] = end.why === "goal";
    return spent;
  };
  const costs = await Promise.all(
    Array.from({ length: j.runs }, (_, r) =>
      one(r).then((c) => {
        ended++;
        sum += c;
        report();
        return c;
      }),
    ),
  );
  report(true);
  const mean = costs.reduce((a, b) => a + b, 0) / costs.length;
  const v = costs.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, costs.length - 1);
  const clicks = runClicks.reduce((a, b) => a + b, 0) / j.runs;
  const cv = runClicks.reduce((a, b) => a + (b - clicks) ** 2, 0) / Math.max(1, j.runs - 1);
  const byRun = costs.map((c, r) => (runDone[r] ? c : null)).sort((a, b) => (a == null ? 1 : b == null ? -1 : a - b));
  return {
    mean,
    se: Math.sqrt(v / costs.length),
    finished,
    outside,
    runs: j.runs,
    uses,
    refused,
    clicks,
    costs: byRun,
    clicksSe: Math.sqrt(cv / j.runs),
    ...(soldSum > 0 ? { sold: soldSum } : {}),
    ...(extractedSum > 0 ? { extracted: extractedSum } : {}),
  };
}
