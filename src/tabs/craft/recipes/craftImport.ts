/**
 * Craft of Exile simulator exports run on the emulator. The export is read in Rust
 * (`craft_import`, src-tauri/src/craft/coe.rs: ids → names, anything unread listed as a problem);
 * this turns its steps into a `Recipe` whose `run` follows them as Craft of Exile's simulator
 * would: apply the step, check its filters (or pass it outright), then go to the next step, repeat
 * this one, or start again on a new base.
 *
 * How the export is read (worked out from a sample export; see coe.rs):
 * - A mod condition's `treshold` is a tier: the item has that mod at tier ≤ the number (1 = T1).
 *   Checked against the export's own counts. On a
 *   Fracturing Orb step the condition asks for the mod fractured (its counts again).
 * - An omen step activates the omen; the next currency of its kind uses it up (the game's rule).
 *   A step that repeats ("loop") repeats without it.
 * - "restart" buys a new base: each attempt pays the base price once per start.
 * - A bone's desecrated mod is revealed at once: an option matching the step's filter if there is
 *   one (Abyssal Echoes, if active, rerolls once when none does), else one of the three at random.
 * - A step that can't apply (an Exalted Orb on a full item) ends the attempt unfinished.
 */
import { Ctx, Stop, type Recipe } from "./craftRecipes";
import {
  LORD_OMEN,
  OMEN_NAMES,
  newItem,
  stepLabel,
  type Item,
  type Lord,
  type Pool,
  type RevealOption,
  type Step,
} from "../craftSim";

interface CoeCond {
  id: string;
  text: string | null;
  affix: string | null;
  threshold: number | null;
}
interface CoeFilter {
  kind: string;
  threshold: number | null;
  conds: CoeCond[];
}
type CoeDoes =
  | { kind: "currency"; currency: string; tier: number }
  | { kind: "omen"; name: string }
  | { kind: "essence"; name: string }
  | { kind: "bone"; name: string }
  | { kind: "catalyst"; name: string }
  | { kind: "end" }
  | { kind: "unknown" };
interface CoeStep {
  n: number;
  method: string[];
  does: CoeDoes;
  autopass: boolean;
  filters: CoeFilter[];
  win: string;
  fail: string;
  coe: [number, number] | null;
}
export interface CoeImport {
  base_id: string;
  pool: string;
  base_item: string;
  ilvl: number;
  rarity: string;
  quality: number;
  steps: CoeStep[];
  problems: string[];
}

export const IMPORT_ID = "coe-import";
/** Gives up on an attempt after this many step uses (a filter that never passes). */
const MAX_USES = 100_000;
const JEWELLERY = ["Rings", "Amulets"];

/** What an omen does in the emulator: the step kind it changes and how. */
type OmenUse =
  | { kind: "side"; step: string; omen: string }
  | { kind: "catalysing" }
  | { kind: "putrefaction" }
  | { kind: "echoes" }
  | { kind: "lord"; lord: Lord }
  | { kind: "sanctify" };
const OMENS: Map<string, OmenUse> = new Map([
  ...Object.entries(OMEN_NAMES).flatMap(([step, os]) =>
    Object.entries(os).map(([omen, name]) => [name, { kind: "side", step, omen }] as [string, OmenUse]),
  ),
  ["Omen of Catalysing Exaltation", { kind: "catalysing" }],
  ["Omen of Putrefaction", { kind: "putrefaction" }],
  ["Omen of Abyssal Echoes", { kind: "echoes" }],
  ["Omen of Sanctification", { kind: "sanctify" }],
  ...(Object.entries(LORD_OMEN) as [Lord, string][]).map(
    ([lord, name]) => [name, { kind: "lord", lord }] as [string, OmenUse],
  ),
]);
/** Craft of Exile currency names → emulator step kinds. */
const CURRENCY: Record<string, Step["kind"]> = {
  transmute: "transmute",
  transmutation: "transmute",
  augment: "augment",
  augmentation: "augment",
  regal: "regal",
  alchemy: "alchemy",
  exalted: "exalt",
  exalt: "exalt",
  chaos: "chaos",
  annul: "annul",
  annulment: "annul",
  fracturing: "fracture",
  fracture: "fracture",
  divine: "divine",
  vaal: "vaal",
};

/** The step an import line applies, given the active omens; null for omen / end lines. */
function toStep(d: CoeDoes, omens: Set<string>, need: (name: string) => void): Step | null {
  const side = (step: string) => {
    const hits = [...omens]
      .map((o) => OMENS.get(o))
      .filter((u): u is Extract<OmenUse, { kind: "side" }> => u?.kind === "side" && u.step === step);
    if (hits.length > 1)
      throw new Stop(`two omens on one ${step} (${hits.map((h) => h.omen).join(" + ")}): the emulator takes one`);
    for (const o of omens)
      if (OMENS.get(o)?.kind === "side" && (OMENS.get(o) as { step: string }).step === step) need(o);
    return hits[0]?.omen;
  };
  const flag = (k: OmenUse["kind"]) => {
    for (const o of omens)
      if (OMENS.get(o)?.kind === k) {
        need(o);
        return true;
      }
    return false;
  };
  switch (d.kind) {
    case "currency": {
      const kind = CURRENCY[d.currency];
      const tier = Math.min(2, Math.max(0, d.tier)) as 0 | 1 | 2;
      switch (kind) {
        case "transmute":
        case "augment":
          return { kind, tier };
        case "regal":
          return { kind, tier, omen: side("regal") as "sinistral" | "dextral" | undefined };
        case "alchemy":
          return { kind, omen: side("alchemy") as "sinistral" | "dextral" | undefined };
        case "exalt":
          return {
            kind,
            tier,
            omen: side("exalt") as "sinistral" | "dextral" | "greater" | undefined,
            catalysing: flag("catalysing") || undefined,
          };
        case "chaos":
          return { kind, tier, omen: side("chaos") as "whittling" | "sinistral" | "dextral" | undefined };
        case "annul":
          return { kind, omen: side("annul") as "greater" | "sinistral" | "dextral" | "light" | undefined };
        case "fracture":
          return { kind };
        case "divine":
          // Omen of the Blessed rides on a Divine (implicits only).
          return flag("sanctify") ? { kind: "sanctify" } : { kind, omen: side("divine") as "blessed" | undefined };
        case "vaal":
          return { kind, omen: side("vaal") as "corruption" | undefined };
      }
      throw new Stop(`currency "${d.currency}" isn't in the emulator`);
    }
    case "essence":
      return { kind: "essence", essence: d.name, omen: side("essence") as "sinistral" | "dextral" | undefined };
    case "bone":
      return {
        kind: "desecrate",
        bone: d.name,
        omen: side("desecrate") as "sinistral" | "dextral" | undefined,
        putrefaction: flag("putrefaction") || undefined,
      };
    case "catalyst":
      return { kind: "catalyst", catalyst: d.name, n: 1 };
    default:
      return null;
  }
}

/**
 * Does the item meet one condition: the mod at tier ≤ threshold (any tier without one), or the
 * quality. After a Fracturing Orb only fractured mods count: Craft of Exile's run failed its
 * fracture step's spirit condition 2 of 3 times with spirit on the item every time.
 */
export function condHolds(c: CoeCond, item: Item, fracturedOnly = false): boolean {
  if (c.id === "quality") {
    const q = JEWELLERY.includes(item.itemClass) ? (item.catalyst?.quality ?? 0) : (item.quality ?? 0);
    return q >= (c.threshold ?? 0);
  }
  return item.mods.some(
    (m) =>
      !m.unrevealed &&
      (!fracturedOnly || m.fractured) &&
      m.id === c.id &&
      (c.threshold == null || m.tier <= c.threshold),
  );
}
export function filtersPass(fs: CoeFilter[], item: Item, fracturedOnly = false): boolean {
  return fs.every((f) => {
    const n = f.conds.filter((c) => condHolds(c, item, fracturedOnly)).length;
    switch (f.kind) {
      case "or":
        return f.conds.length === 0 || n > 0;
      case "not":
        return n === 0;
      case "count":
        return n >= (f.threshold ?? f.conds.length);
      default:
        return n === f.conds.length;
    }
  });
}

const condLabel = (c: CoeCond) =>
  c.id === "quality"
    ? `quality ${c.threshold ?? 0}%+`
    : `${c.text ?? c.id}${c.threshold != null ? ` T${c.threshold}${c.threshold > 1 ? " or better" : ""}` : ""}`;
const filterLabel = (f: CoeFilter) => {
  const cs = f.conds.map(condLabel);
  if (f.kind === "or") return cs.join(" or ");
  if (f.kind === "not") return `none of ${cs.join(", ")}`;
  if (f.kind === "count") return `${f.threshold ?? cs.length} of ${cs.join(", ")}`;
  return cs.join(" and ");
};
/** One line per step, as the recipe's step list shows it. */
export function stepText(s: CoeStep): string {
  const d = s.does;
  let what: string;
  if (d.kind === "omen") what = `${d.name} (for the next use)`;
  else if (d.kind === "end") what = "Done";
  else if (d.kind === "unknown") what = `(not read: ${s.method.join(" / ")})`;
  else {
    let st: Step | null = null;
    try {
      st = toStep(d, new Set(), () => {});
    } catch {
      st = null;
    }
    what = st ? stepLabel(st) : d.kind;
  }
  if (d.kind === "end" || s.autopass || !s.filters.some((f) => f.conds.length)) return what;
  const want = s.filters
    .filter((f) => f.conds.length)
    .map(filterLabel)
    .join("; ");
  const fail =
    s.fail === "loop" ? "repeat until" : s.fail === "restart" ? "start again on a new base unless" : `${s.fail} unless`;
  return `${what}: ${fail} ${want}`;
}

export interface StepStat {
  n: number;
  label: string;
  /** Uses per attempt and passes per attempt in this simulation. */
  uses: number;
  passes: number;
  /** Craft of Exile's own run: [uses, passes]. */
  coe: [number, number] | null;
}

/** An import as a recipe (null + problems when it can't run). */
export function importRecipe(imp: CoeImport): { recipe: Recipe | null; problems: string[] } {
  const problems = [...imp.problems];
  const steps = imp.steps;
  for (const s of steps) {
    if (s.does.kind === "omen" && !OMENS.has(s.does.name))
      problems.push(`step ${s.n}: ${s.does.name} isn't in the emulator`);
    if (s.does.kind === "currency" && !CURRENCY[s.does.currency])
      problems.push(`step ${s.n}: currency "${s.does.currency}" isn't in the emulator`);
  }
  if (problems.length) return { recipe: null, problems };
  const uses = steps.map(() => 0);
  const passes = steps.map(() => 0);
  const coePasses = steps.map((s) => s.coe);
  const recipe: Recipe = {
    id: IMPORT_ID,
    name: `${imp.base_item}: imported from Craft of Exile`,
    source: { label: "Craft of Exile — your simulator export", url: "https://www.craftofexile.com/?game=poe2" },
    summary: `Your Craft of Exile simulator setup (${steps.filter((s) => s.does.kind !== "end").length} steps on a normal ${imp.base_item}, item level ${imp.ilvl}), run on this app's emulator and priced at the Currency Exchange.`,
    poolName: imp.pool,
    baseItem: imp.base_item,
    ilvl: imp.ilvl,
    basePriceDiv: 0,
    baseNote: "What a normal base costs (not in the export): check it with the buttons. A restart buys another.",
    buy: { rarity: "normal", ilvl: imp.ilvl, mods: [] },
    steps: steps.map(stepText),
    assumptions: [
      "A mod condition's number is read as a tier: the mod at that tier or better (1 = T1 only).",
      "A Fracturing Orb step's mod condition asks for that mod fractured.",
      "An omen step activates the omen for the next currency of its kind, which uses it up; a step that repeats repeats without it.",
      "A restart buys a new base (the base price is paid again).",
      "A bone's mod is revealed at once: an option matching the step's condition if offered (Abyssal Echoes rerolls once if active), else one of the three at random.",
      "A step that can't apply (e.g. an Exalted Orb on a full item) ends the attempt unfinished; so does a step still failing after 100,000 uses.",
    ],
    settings: steps.some((s) => s.does.kind === "omen" && s.does.name === "Omen of Catalysing Exaltation")
      ? ["catalysingFactor"]
      : undefined,
    runs: 300,
    start(pool: Pool, rnd) {
      const b = pool.base.items.find((i) => i.name === imp.base_item);
      if (!b) throw new Stop(`${imp.base_item} isn't a base of ${pool.base.name}`);
      const item = newItem(pool, b, imp.ilvl, rnd);
      if (imp.quality > 0 && !JEWELLERY.includes(item.itemClass)) item.quality = Math.min(20, imp.quality);
      return item;
    },
    run(ctx: Ctx) {
      const omens = new Set<string>();
      let pc = 0;
      let total = 0;
      for (;;) {
        const s = steps[pc];
        if (!s || s.does.kind === "end") return "done";
        if (++total > MAX_USES)
          throw new Stop(`gave up: step ${s.n} still failing after ${MAX_USES.toLocaleString("en")} uses`);
        uses[pc]++;
        if (s.does.kind === "omen") {
          omens.add(s.does.name);
        } else {
          const used: string[] = [];
          const st = toStep(s.does, omens, (o) => used.push(o));
          if (!st) throw new Stop(`step ${s.n} can't be run`);
          if (!ctx.try(st)) {
            // Why it can't apply, for the ending's name.
            throw new Stop(`stuck at step ${s.n} (${stepLabel(st)}): it can't apply`);
          }
          for (const o of used) omens.delete(o);
          if (ctx.item.mods.some((m) => m.unrevealed)) revealAll(ctx, s, omens);
        }
        const ok =
          s.autopass ||
          filtersPass(s.filters, ctx.item, s.does.kind === "currency" && CURRENCY[s.does.currency] === "fracture");
        if (ok) passes[pc]++;
        const act = ok ? s.win : s.fail;
        if (act === "next") pc++;
        else if (act === "restart") {
          ctx.restart(recipe.start(ctx.pool, ctx.rnd));
          omens.clear();
          pc = 0;
        } else if (act !== "loop") throw new Stop(`step ${s.n}: action "${act}" isn't read`);
      }
    },
    stats: {
      reset() {
        uses.fill(0);
        passes.fill(0);
      },
      read(runs: number): StepStat[] {
        return steps
          .map((s, i) => ({ s, i }))
          .filter(({ s }) => s.does.kind !== "end")
          .map(({ s, i }) => ({
            n: s.n,
            label: stepText(s),
            uses: uses[i] / runs,
            passes: passes[i] / runs,
            coe: coePasses[i],
          }));
      },
    },
  };
  return { recipe, problems: [] };
}

function revealAll(ctx: Ctx, s: CoeStep, omens: Set<string>) {
  // An option a positive condition takes at its tier, never one a "not" filter avoids (Echoes rerolls
  // must not hunt the avoided mod).
  const wantConds = s.filters.filter((f) => f.kind !== "not").flatMap((f) => f.conds);
  const avoid = new Set(s.filters.filter((f) => f.kind === "not").flatMap((f) => f.conds.map((c) => c.id)));
  const wanted = (x: RevealOption) =>
    !avoid.has(x.m.id) && wantConds.some((c) => c.id === x.m.id && (c.threshold == null || x.m.tier <= c.threshold));
  const lordName = [...omens].find((o) => OMENS.get(o)?.kind === "lord");
  const lord = lordName ? (OMENS.get(lordName) as { lord: Lord }).lord : undefined;
  const echoes = [...omens].some((o) => OMENS.get(o)?.kind === "echoes");
  const pick = (o: RevealOption[]) => o.find(wanted) ?? null;
  const random = (o: RevealOption[]) => {
    const ok = o.filter((x) => !avoid.has(x.m.id));
    const from = ok.length ? ok : o;
    return from[Math.floor(ctx.rnd() * from.length)];
  };
  let first = true;
  while (ctx.item.mods.some((m) => m.unrevealed)) {
    ctx.reveal(pick, echoes && first, random, first ? lord : undefined);
    first = false;
  }
  for (const o of [...omens]) if (["lord", "echoes"].includes(OMENS.get(o)!.kind)) omens.delete(o);
}
