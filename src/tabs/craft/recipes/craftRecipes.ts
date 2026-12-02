/**
 * The recipe engine: a recipe is a script over the emulator (src/craftSim.ts) that one craft follows
 * step by step, including "repeat until" steps and what it settles for. `simulate` runs it
 * thousands of times and prices what each run used at the exchange valuation, so a recipe's
 * expected cost and spread can be compared with what the finished item sells for (Trade tab).
 *
 * The only recipe is the Craft of Exile import (src/craftImport.ts). Nothing about the user's own
 * crafts is stored.
 */
import {
  applyStep,
  LORD_OMEN,
  mulberry32,
  itemText,
  newItem,
  reveal,
  revealOptions,
  splitLines,
  stepItems,
  values,
  type Item,
  type ItemMod,
  type Lord,
  type Pool,
  type PoolMod,
  type RevealOption,
  type Rnd,
  type Settings,
  type Side,
  type Step,
  usedOf,
} from "../craftSim";
import type { StepStat } from "./craftImport";

/** Thrown inside a recipe to end the run as a failure with this reason. */
export class Stop extends Error {}

export class Ctx {
  item: Item;
  readonly used = new Map<string, number>();
  /** Starting items bought (a restart buys another). */
  bases = 1;
  constructor(
    readonly pool: Pool,
    start: Item,
    readonly rnd: Rnd,
    readonly cfg: Settings,
  ) {
    this.item = start;
  }
  /** Starts over on a new starting item (bought: the base price is paid again). */
  restart(start: Item) {
    this.item = start;
    this.bases++;
  }
  tally(name: string, n = 1) {
    this.used.set(name, (this.used.get(name) ?? 0) + n);
  }
  /** Applies a step, counting what it uses; false (nothing used) if it can't apply. */
  try(s: Step): boolean {
    const r = applyStep(this.pool, this.item, s, this.rnd, this.cfg);
    if ("error" in r) return false;
    for (const n of usedOf(r, s)) this.tally(n);
    this.item = r.item;
    return true;
  }
  /** Applies a step that must apply (a recipe bug or an unexpected state otherwise). */
  use(s: Step, why = "") {
    const r = applyStep(this.pool, this.item, s, this.rnd, this.cfg);
    if ("error" in r) throw new Stop(`${why || stepItems(s).join(" + ")}: ${r.error}`);
    for (const n of usedOf(r, s)) this.tally(n);
    this.item = r.item;
  }
  /**
   * Reveals the unrevealed desecrated mod: `pick` chooses from the options (null = none good);
   * with `echoes`, an Omen of Abyssal Echoes draws three more when the first three have nothing.
   * The omen has to be active before the reveal, so it's used whether or not it rerolls.
   * Returns whether the taken option was a good one (else `fallback` chose it).
   */
  reveal(
    pick: (o: RevealOption[]) => RevealOption | null,
    echoes: boolean,
    fallback: (o: RevealOption[]) => RevealOption,
    lord?: Lord,
  ): boolean {
    // A lord omen ("will guarantee a random <lord> modifier") is used up by the desecration's reveal.
    if (lord) this.tally(LORD_OMEN[lord]);
    if (echoes) this.tally("Omen of Abyssal Echoes");
    let opts = revealOptions(this.pool, this.item, this.rnd, this.cfg, lord);
    let got = pick(opts);
    if (!got && echoes) {
      opts = revealOptions(this.pool, this.item, this.rnd, this.cfg, lord);
      got = pick(opts);
    }
    const good = !!got;
    if (!got) got = fallback(opts);
    if (!got) throw new Stop("No reveal options.");
    this.item = reveal(this.item, got, this.rnd);
    return good;
  }
  mods(side?: Side): ItemMod[] {
    return this.item.mods.filter((m) => !side || m.affix === side);
  }
  /** Marks which of the recipe's `steps` (0-based) the script is in: the emulator's recipe player
   * highlights it (src/recipePlay.ts); nothing in a simulation. */
  at(i: number): void {
    void i;
  }
}

export interface Recipe {
  id: string;
  name: string;
  source: { label: string; url: string };
  /** One or two sentences: what it makes and how. */
  summary: string;
  /** Base pool name (`Pool.base.name`: "Ring", "Body Armour (DEX/INT)", "Wand"). */
  poolName: string;
  baseItem: string;
  ilvl: number;
  /** What the starting item costs to buy, in Divine (editable in the UI). */
  basePriceDiv: number;
  baseNote: string;
  /** The steps as the source describes them, for the reader. */
  steps: string[];
  /** Choices the source leaves open and how the recipe makes them. */
  assumptions: string[];
  /** Emulator settings the result depends on, shown as inputs with the recipe. */
  settings?: "catalysingFactor"[];
  /** Simulated attempts (fewer for long crafts: hundreds of Chaos / Whittlings per attempt). */
  runs?: number;
  start(pool: Pool, rnd: Rnd): Item;
  /** Runs one craft on `ctx`; returns how it ended ("done" or a named partial result). Throw Stop to fail. */
  run(ctx: Ctx): string;
  /**
   * The outcome class of a finished item, for pricing what the craft makes (not just its median):
   * a label that tells items of different value apart. Default: how many T1 mods it has.
   */
  grade?(item: Item): string;
  /**
   * The mods the price rests on (a wand priced "on the suffixes only"). A price check of a finished item ticks only
   * these; `floorTier` searches from that tier's lower bound (the class's floor) instead of the
   * item's own tier.
   */
  keyMods?: { re: RegExp; floorTier?: number }[];
  /** Search the base type too (its price depends on it: Spellslinger / exceptional bases). */
  searchBase?: boolean;
  /**
   * What the starting item must have, to check `basePriceDiv` on the trade site: rarity, item
   * level, and its mods from a tier up (several texts = any one of them). `also` = what the
   * source asks for that a search can't express.
   */
  buy?: Buy;
  /** Per-step counts across a simulation (imported crafts: `src/craftImport.ts`). */
  stats?: { reset(): void; read(runs: number): StepStat[] };
}
export interface Buy {
  rarity: "normal" | "magic" | "rare";
  ilvl?: number;
  mods: { texts: string[]; tier: number; fractured?: boolean }[];
  also?: string;
}

/** What a price check of a recipe's item searches: the key mod lines with their minimums, maybe the base. */
export interface PriceFocus {
  /** Base check (`buyCheck`): the item's rarity and minimum item level, every other non-stat filter unticked. */
  rarity?: Buy["rarity"];
  ilvl?: number;
  /** Base check: require a fractured item (true) or one without (false); unset = either. */
  fractured?: boolean;
  /**
   * An item a solved craft makes or passes through, priced as a sale: what a buyer weighs is its
   * mods and their totals, not which of them is fractured. A line the price check counts in a ticked
   * total (elemental resistance, life, …) is searched through that total (an "at least N of" set of
   * such lines too: the total less the largest members beyond N); fractured lines as plain mods.
   */
  totals?: boolean;
  /** Lines of which any one will do (one "at least 1" group each), with their minimums. */
  anyOf?: { line: string; min: number | null }[][];
  /** How many of each `anyOf` set are needed (default 1): a solver goal's "at least N of these". */
  anyOfNeed?: number[];
  /**
   * Line templates ("+# to Level of all Spell Skills"), the minimum to search from, and the
   * item's own tier and value for the line (two mods can share a line: rarity as prefix and suffix).
   * `enchant`: the line is an enchantment to require (an amulet's anointment, "Allocates X"); only
   * enchant rows match it, and enchant rows match nothing else.
   */
  keep: { line: string; min: number | null; tier: number; value: number | null; enchant?: boolean }[];
  base: string | null;
  note: string;
}
/** A tier's lowest value for one line of a mod (the trade site averages "Adds # to #"). */
const lineMin = (m: PoolMod) => {
  const lows = m.ranges.map((r) => Math.min(r[0], r[1]));
  return lows.length ? lows.reduce((a, b) => a + b, 0) / lows.length : null;
};

/** A buy spec's mods as short lines: "T1 +# to Level of all Spell Skills", "T3+ Adds # to # Fire / Cold / Lightning damage to Attacks". */
export function buyLines(buy: Buy): string[] {
  return buy.mods.map((m) => {
    const t = `T${m.tier}${m.tier > 1 ? "+" : ""}`;
    let text = m.texts[0];
    if (m.texts.length > 1) {
      // The words every alternative shares, the differing word(s) joined: "Fire / Cold / Lightning".
      const ws = m.texts.map((x) => x.split(" "));
      let a = 0;
      while (ws.every((w) => w[a] === ws[0][a]) && a < ws[0].length) a++;
      let b = 0;
      while (ws.every((w) => w[w.length - 1 - b] === ws[0][ws[0].length - 1 - b]) && b < ws[0].length - a) b++;
      const mid = ws.map((w) => w.slice(a, w.length - b).join(" ")).join(" / ");
      text = [...ws[0].slice(0, a), mid, ...ws[0].slice(ws[0].length - b)].join(" ");
    }
    return `${t} ${text}${m.fractured ? " (fractured)" : ""}`;
  });
}

/**
 * The trade search for a recipe's starting item: an item carrying every listed mod at its tier's
 * lowest roll (as item text for the price-check parser, which finds the stat ids), and a focus that
 * requires the single mods, "at least 1" of each set of alternatives, the rarity, item level and
 * base type, and unticks the rest.
 */
export function buyCheck(recipe: Recipe, pool: Pool): { text: string; focus: PriceFocus } | null {
  const buy = recipe.buy;
  if (!buy) return null;
  const rnd = mulberry32(1);
  const ilvl = buy.ilvl ?? recipe.ilvl;
  const mods = buy.mods.flatMap((m) => m.texts.map((t) => ({ m: tierN(pool, t, m.tier), fractured: !!m.fractured })));
  let item: Item;
  if (buy.rarity === "normal") {
    const b = pool.base.items.find((i) => i.name === recipe.baseItem);
    if (!b) return null;
    item = newItem(pool, b, ilvl, rnd);
  } else {
    item = rareWith(
      pool,
      recipe.baseItem,
      ilvl,
      mods.map((x) => x.m),
      rnd,
    );
    item.mods = item.mods.map((m, i) => ({
      ...m,
      rolls: m.ranges.map(() => 0),
      fractured: mods[i].fractured || undefined,
    }));
  }
  const keep: PriceFocus["keep"] = [];
  const anyOf: NonNullable<PriceFocus["anyOf"]> = [];
  for (const m of buy.mods) {
    const tiers = m.texts.map((t) => tierN(pool, t, m.tier));
    if (tiers.length === 1)
      keep.push({ line: tiers[0].text, min: lineMin(tiers[0]), tier: tiers[0].tier, value: lineMin(tiers[0]) });
    else anyOf.push(tiers.map((t) => ({ line: t.text, min: lineMin(t) })));
  }
  return {
    text: itemText(item),
    focus: {
      keep,
      anyOf,
      base: recipe.baseItem,
      rarity: buy.rarity,
      ilvl: buy.ilvl,
      fractured: buy.mods.some((m) => m.fractured),
      note: `${recipe.name}: the starting item (${buy.rarity} ${recipe.baseItem}${buy.mods.length ? ` with ${buyLines(buy).join(", ")}` : ""})${buy.also ? `; not searched: ${buy.also}` : ""}`,
    },
  };
}

export function priceFocus(recipe: Recipe, pool: Pool, item: Item): PriceFocus | null {
  if (!recipe.keyMods?.length) return null;
  const keep: PriceFocus["keep"] = [];
  for (const m of item.mods) {
    if (m.unrevealed) continue;
    const k = recipe.keyMods.find((x) => x.re.test(m.text));
    if (!k) continue;
    // Search from the class floor's lower bound when the item's tier is at least that good.
    const floor =
      k.floorTier != null && m.tier <= k.floorTier
        ? pool.mods.find((t) => t.text === m.text && t.affix === m.affix && t.tier === k.floorTier)
        : undefined;
    const ranges = floor?.ranges ?? m.ranges;
    const vals = values(m);
    let i = 0;
    for (const line of splitLines(m.text)) {
      const n = (line.match(/#/g) ?? []).length;
      const lows = ranges.slice(i, i + n).map((r) => Math.min(r[0], r[1]));
      const vs = vals.slice(i, i + n);
      i += n;
      // The trade site compares a line's numbers averaged ("Adds # to #").
      const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
      keep.push({ line, min: avg(lows), tier: m.tier, value: avg(vs) });
    }
  }
  if (!keep.length) return null;
  return {
    keep,
    base: recipe.searchBase ? item.baseName : null,
    note: `${recipe.name}: searching only the mods its price rests on${recipe.searchBase ? `, on ${item.baseName}` : ""}`,
  };
}

/** Default outcome class: the number of tier-1 mods, not counting crafted ones (the same on every item). */
const t1Grade = (item: Item) => {
  const n = item.mods.filter((m) => !m.unrevealed && !m.crafted && m.tier === 1).length;
  return `${n} T1 mod${n === 1 ? "" : "s"}`;
};
/** Mean roll of an item's mods (0..1): where it sits within its tiers. */
const meanRoll = (item: Item) => {
  const r = item.mods.flatMap((m) => m.rolls);
  return r.length ? r.reduce((a, b) => a + b, 0) / r.length : 0;
};

/** The pool tier of a mod by exact text (first `#` form) and level. */
export function tierOf(pool: Pool, text: string, level: number): PoolMod {
  const m = pool.mods.find((t) => t.text === text && t.level === level);
  if (!m) throw new Error(`no "${text}" at level ${level} in ${pool.base.name}`);
  return m;
}

/** A rare base item carrying these mods (rolled values). */
export function rareWith(pool: Pool, baseName: string, ilvl: number, mods: PoolMod[], rnd: Rnd): Item {
  const b = pool.base.items.find((i) => i.name === baseName);
  if (!b) throw new Error(`no base ${baseName} in ${pool.base.name}`);
  const item = newItem(pool, b, ilvl, rnd);
  item.rarity = 2;
  item.mods = mods.map((m) => ({
    ...(m.adds?.length ? { adds: m.adds } : {}),
    id: m.id,
    text: m.text,
    affix: m.affix as Side,
    families: m.families,
    tags: m.tags,
    level: m.level,
    tier: m.tier,
    ranges: m.ranges,
    rolls: m.ranges.map(() => rnd()),
  }));
  return item;
}

/** The pool tier of a mod by exact text and tier number (1 = highest). */
export function tierN(pool: Pool, text: string, tier: number): PoolMod {
  const ts = pool.mods.filter((t) => t.text === text).sort((a, b) => a.tier - b.tier);
  if (!ts.length) throw new Error(`no "${text}" in ${pool.base.name}`);
  return ts[Math.min(ts.length, tier) - 1];
}
/** A magic base item carrying these (at most one prefix and one suffix). */
export function magicWith(pool: Pool, baseName: string, ilvl: number, mods: PoolMod[], rnd: Rnd): Item {
  const item = rareWith(pool, baseName, ilvl, mods, rnd);
  item.rarity = 1;
  return item;
}

// ------------------------------------------------------------------ simulation

/** An ending that leaves a complete item ("done", or "finished, …" when only the last target missed). */
export const isFinished = (end: string) => end === "done" || end.startsWith("finished");

/**
 * A simulation without prices: no recipe decision reads a price (`Ctx` has none), so the runs depend only
 * on the recipe, the pool and the emulator settings, and pricing them (`priceSim`) is arithmetic on each
 * run's counts. A price refresh or a new starting-item price re-costs a result instead of re-running it.
 */
export interface SimRuns {
  runs: number;
  /** Runs that left a complete item (`isFinished`). */
  finished: number;
  /** End → number of runs; "done" = finished. */
  ends: [string, number][];
  /** Per-step uses and passes per attempt (imported crafts). */
  steps?: StepStat[];
  /** Items used, and per run (run-major) how many of each: `counts[run * names.length + i]`. */
  names: string[];
  counts: number[];
  /** Starting items each run bought, in run order (1 unless a step restarts). */
  runBases: number[];
  /** A finished item from the run closest to the median cost at the prices it was simulated with (tests, scripts). */
  typical: Item | null;
  /** Finished items' prefix/suffix lines tallied: mod text → share of finished runs. */
  outcomes: { text: string; affix: Side; share: number }[];
  /**
   * Finished items by outcome class (`Recipe.grade`), best first: share of finished items, an
   * example (median roll within the class) and the best-rolled one.
   */
  classes: OutcomeClass[];
  /**
   * Every finished item's revealed mods as indices into `keys` ("prefix|text|tier"): enough to count the
   * finished items meeting a goal (`goalShare`: a solver plan's targets) without keeping the items.
   */
  finishedMods: { keys: string[]; items: number[][] };
}

export interface SimResult extends SimRuns {
  /** The starting item's price included in `costs` / `mean` / `perFinished`. */
  base: number;
  /** Mean count per run of each item used (all runs). */
  usage: { name: string; perRun: number; price: number | null }[];
  /** Divine per run (currency + base), sorted ascending. */
  costs: number[];
  /** Starting items each of those runs bought (1 unless a step restarts), same order. */
  bases: number[];
  mean: number;
  /** All spending ÷ finished items: what one finished item costs, failures included. */
  perFinished: number | null;
  missing: string[];
}
interface OutcomeClass {
  grade: string;
  n: number;
  /** Share of finished items. */
  share: number;
  example: Item;
  best: Item;
}

/** Classes in value order: by leading count, then by share. */
function orderClasses(cs: OutcomeClass[]): OutcomeClass[] {
  const lead = (g: string) => Number(/^(\d+)/.exec(g)?.[1] ?? NaN);
  return cs.sort((a, b) => (lead(b.grade) || 0) - (lead(a.grade) || 0) || b.share - a.share);
}

/**
 * Expected sale value of what a recipe makes, from a sale price per class (null = not priced).
 * Per finished item and per attempt, the profit, and each class's part of the sales.
 */
export function salesValue(s: SimResult, price: (grade: string) => number | null) {
  let sales = 0;
  let pricedShare = 0;
  const parts: { grade: string; share: number; price: number | null; contrib: number; profitable: boolean }[] = [];
  for (const c of s.classes) {
    const p = price(c.grade);
    const contrib = p != null ? c.share * p : 0;
    if (p != null) pricedShare += c.share;
    sales += contrib;
    parts.push({
      grade: c.grade,
      share: c.share,
      price: p,
      contrib,
      profitable: p != null && s.perFinished != null && p > s.perFinished,
    });
  }
  const perFinished = s.perFinished ?? 0;
  const finishedRate = s.finished / s.runs;
  return {
    /** Expected sale per finished item (unpriced classes count as 0). */
    sales,
    pricedShare,
    profitPerFinished: sales - perFinished,
    /** Per attempt: finished share × sales − mean spend. */
    profitPerAttempt: finishedRate * sales - s.mean,
    parts,
    /** Share of the sales from classes that sell above the cost per finished item. */
    fromProfitable: sales > 0 ? parts.filter((p) => p.profitable).reduce((a, p) => a + p.contrib, 0) / sales : 0,
  };
}

export function simulate(
  recipe: Recipe,
  pool: Pool,
  prices: Map<string, number>,
  cfg: Settings,
  basePriceDiv = recipe.basePriceDiv,
  runs = 2000,
  seed = 1,
): SimResult {
  return priceSim(simulateRuns(recipe, pool, cfg, runs, seed, prices), prices, basePriceDiv);
}

/** The runs of a recipe, unpriced (`SimRuns`); `typicalPrices` only picks `typical`. */
export function simulateRuns(
  recipe: Recipe,
  pool: Pool,
  cfg: Settings,
  runs = 2000,
  seed = 1,
  typicalPrices: Map<string, number> = new Map(),
): SimRuns {
  const rnd = mulberry32(seed);
  const ends = new Map<string, number>();
  const names: string[] = [];
  const nameIx = new Map<string, number>();
  const perRun: [number, number][][] = [];
  const runBases: number[] = [];
  const done: { cost: number; item: Item }[] = [];
  const keys: string[] = [];
  const keyIx = new Map<string, number>();
  const finishedItems: number[][] = [];
  recipe.stats?.reset();
  const mods = new Map<string, { text: string; affix: Side; n: number }>();
  const byGrade = new Map<string, Item[]>();
  const grade = recipe.grade ?? t1Grade;
  for (let r = 0; r < runs; r++) {
    const ctx = new Ctx(pool, recipe.start(pool, rnd), rnd, cfg);
    let end: string;
    try {
      end = recipe.run(ctx);
    } catch (e) {
      if (!(e instanceof Stop)) throw e;
      end = e.message;
    }
    ends.set(end, (ends.get(end) ?? 0) + 1);
    const row: [number, number][] = [];
    let cost = 0;
    for (const [n, c] of ctx.used) {
      let i = nameIx.get(n);
      if (i == null) nameIx.set(n, (i = names.push(n) - 1));
      row.push([i, c]);
      cost += (typicalPrices.get(n) ?? 0) * c;
    }
    perRun.push(row);
    runBases.push(ctx.bases);
    // A finished item: "done", or a named ending starting "finished" (complete, but it missed the
    // last target, e.g. a jawbone that found nothing good). Failures are thrown Stops.
    if (isFinished(end)) {
      done.push({ cost, item: ctx.item });
      const g = grade(ctx.item);
      const list = byGrade.get(g) ?? [];
      list.push(ctx.item);
      byGrade.set(g, list);
      const ix: number[] = [];
      for (const m of ctx.item.mods) {
        const k = `${m.affix}|${m.text}`;
        const e = mods.get(k) ?? { text: m.text, affix: m.affix, n: 0 };
        e.n++;
        mods.set(k, e);
        if (m.unrevealed) continue;
        const kt = `${k}|${m.tier}`;
        let i = keyIx.get(kt);
        if (i == null) keyIx.set(kt, (i = keys.push(kt) - 1));
        ix.push(i);
      }
      finishedItems.push(ix);
    }
  }
  const counts = new Array<number>(runs * names.length).fill(0);
  perRun.forEach((row, r) => row.forEach(([i, c]) => (counts[r * names.length + i] = c)));
  done.sort((a, b) => a.cost - b.cost);
  return {
    runs,
    finished: done.length,
    ends: [...ends.entries()].sort((a, b) => b[1] - a[1]),
    steps: recipe.stats?.read(runs),
    names,
    counts,
    runBases,
    typical: done.length ? done[Math.floor(done.length / 2)].item : null,
    outcomes: [...mods.values()]
      .map((m) => ({ text: m.text, affix: m.affix, share: m.n / Math.max(1, done.length) }))
      .sort((a, b) => (a.affix === b.affix ? b.share - a.share : a.affix === "prefix" ? -1 : 1)),
    classes: orderClasses(
      [...byGrade].map(([g, items]) => {
        const byRoll = [...items].sort((a, b) => meanRoll(a) - meanRoll(b));
        return {
          grade: g,
          n: items.length,
          share: items.length / done.length,
          example: byRoll[Math.floor(byRoll.length / 2)],
          best: byRoll[byRoll.length - 1],
        };
      }),
    ),
    finishedMods: { keys, items: finishedItems },
  };
}

/** Prices a simulation's runs: each run's spend = its starting items × `base` + its uses at `prices`. */
export function priceSim(raw: SimRuns, prices: Map<string, number>, base: number): SimResult {
  const k = raw.names.length;
  const price = raw.names.map((n) => prices.get(n) ?? null);
  const totals = new Array<number>(k).fill(0);
  const pairs: { cost: number; bases: number }[] = [];
  let sum = 0;
  for (let r = 0; r < raw.runs; r++) {
    let cost = base * raw.runBases[r];
    for (let i = 0; i < k; i++) {
      const c = raw.counts[r * k + i];
      if (!c) continue;
      totals[i] += c;
      if (price[i] != null) cost += price[i]! * c;
    }
    sum += cost;
    pairs.push({ cost, bases: raw.runBases[r] });
  }
  pairs.sort((a, b) => a.cost - b.cost);
  return {
    ...raw,
    base,
    usage: raw.names
      .map((name, i) => ({ name, perRun: totals[i] / raw.runs, price: price[i] }))
      .sort((a, b) => (b.price ?? 0) * b.perRun - (a.price ?? 0) * a.perRun),
    costs: pairs.map((p) => p.cost),
    bases: pairs.map((p) => p.bases),
    mean: sum / raw.runs,
    perFinished: raw.finished ? sum / raw.finished : null,
    missing: raw.names.filter((_, i) => price[i] == null),
  };
}

/**
 * The share of a simulation's finished items that meet a goal: every group has at least `need` of its
 * targets at their tier or better (a target without a group is a group of one, as in the solver).
 */
export function goalShare(
  raw: SimRuns,
  targets: { text: string; affix: string; maxTier: number; group?: number; need?: number }[],
): number {
  if (!raw.finished) return 0;
  const parsed = raw.finishedMods.keys.map((k) => {
    const i = k.lastIndexOf("|");
    return { side: k.slice(0, k.indexOf("|")), text: k.slice(k.indexOf("|") + 1, i), tier: Number(k.slice(i + 1)) };
  });
  const groups = new Map<string, { need: number; members: typeof targets }>();
  targets.forEach((t, i) => {
    const g = t.group != null ? `g${t.group}` : `t${i}`;
    const e = groups.get(g) ?? { need: t.need ?? 1, members: [] };
    e.members.push(t);
    groups.set(g, e);
  });
  let hit = 0;
  for (const ix of raw.finishedMods.items) {
    const ok = [...groups.values()].every(
      (g) =>
        g.members.filter((t) =>
          ix.some((j) => parsed[j].side === t.affix && parsed[j].text === t.text && parsed[j].tier <= t.maxTier),
        ).length >= g.need,
    );
    if (ok) hit++;
  }
  return hit / raw.finished;
}

/** The value at quantile q of sorted numbers. */
/** The same result with another starting-item price (every attempt buys one base). */
export function rebase(s: SimResult, base: number): SimResult {
  const d = base - s.base;
  if (!d) return s;
  // Each run bought `bases[i]` starting items (more than one when the craft restarts).
  const pairs = s.costs
    .map((c, i) => ({ cost: c + d * (s.bases[i] ?? 1), bases: s.bases[i] ?? 1 }))
    .sort((a, b) => a.cost - b.cost);
  const bought = s.bases.reduce((a, b) => a + b, 0) || s.runs;
  return {
    ...s,
    base,
    costs: pairs.map((p) => p.cost),
    bases: pairs.map((p) => p.bases),
    mean: s.mean + (d * bought) / s.runs,
    perFinished: s.finished ? s.perFinished! + (d * bought) / s.finished : null,
  };
}

export const quantile = (sorted: number[], q: number) =>
  sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : 0;
