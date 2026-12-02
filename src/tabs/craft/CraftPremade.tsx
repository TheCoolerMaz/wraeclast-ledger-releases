// Craft tab, Crafts view: the Craft of Exile import (a recipe, src/craftRecipes.ts) run thousands of
// times on the emulator, priced at the exchange valuation. `useRecipeSims` simulates it (the library's list shows its cost); `RecipePane` is one recipe's detail: what one finished item costs (failures
// included), the spread per attempt, what it uses, what the finished item rolls, and a typical result
// to the Trade tab's price check (nothing is searched until Search there). `Answer`, `CheckPrice`
// and `UsesTable` are shared with the saved solves' detail (CraftLibrary.tsx).
import { copyText } from "../../lib/clipboard";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api } from "../../api";
import { fmtPrice } from "../../lib/format";
import { prefs } from "../../lib/prefs";
import type { CraftStatus } from "../../api/craft";
import { CraftItemCard } from "./Craft";
import { ItemCard, CardSection, CardLine } from "../../components/ItemCard";
import {
  buyCheck,
  buyLines,
  isFinished,
  priceFocus,
  priceSim,
  quantile,
  salesValue,
  simulateRuns,
  type PriceFocus,
  type Recipe,
  type SimResult,
  type SimRuns,
} from "./recipes/craftRecipes";
import { QuickPrice } from "../trade/QuickPrice";
import { Help } from "../../components/Help";
import { DEFAULT_SETTINGS, itemText, type BaseGroup, type Pool, type Settings } from "./craftSim";
import type { SimDone, SimJob } from "./craftSimWorker";
import { importRecipe, IMPORT_ID, type CoeImport } from "./recipes/craftImport";

const RUNS = 3000;
/** The one imported craft, kept until replaced or cleared (a view preference like the build code). */
const IMPORT_KEY = "craft.import";
const loadImport = () => prefs.getJson<CoeImport | null>(IMPORT_KEY, null);
export const pct = (x: number) => `${(x * 100).toFixed(x < 0.1 ? 1 : 0)}%`;

export type OnPriceCheck = (text: string, focus?: PriceFocus | null) => void;
export type OnSite = (text: string, focus: PriceFocus | null) => void;

/** Recipes that set their own (lower) `runs` are the long ones (hundreds of Chaos / Whittlings an attempt,
 * ~3 ms a run): they're simulated last, after a provisional pass of a tenth of their runs. */
const isLong = (r: Recipe) => r.runs != null && r.runs < RUNS;
const provisionalRuns = (r: Recipe) => Math.ceil((r.runs ?? RUNS) / 10);

/**
 * Every recipe (the Craft of Exile import) simulated in a Web Worker, one at a time: the shown recipe
 * first, then the quick ones, then the long ones (a provisional tenth of their runs first, so every row
 * has a figure within ~2 s; the provisional pass is the full run's first runs, same seed). Results are
 * unpriced (`SimRuns`) and kept while their pool and settings are the ones they ran on: prices and the
 * starting-item price are applied here (`priceSim`), so a sync or an edited price re-costs them at once.
 * The Crafts view stays mounted once opened, so results survive a look at the other views.
 */
export function useRecipeSims({
  groups,
  prices,
  cfg,
  shownId,
}: {
  groups: BaseGroup[];
  prices: Map<string, number>;
  cfg: Settings;
  shownId: string | null;
}) {
  const [imported, setImported] = useState<CoeImport | null>(loadImport);
  const imp = useMemo(() => (imported ? importRecipe(imported) : null), [imported]);
  const all = useMemo(() => (imp?.recipe ? [imp.recipe] : []), [imp]);

  const [pools, setPools] = useState<Map<string, Pool>>(new Map());
  const [err, setErr] = useState<string | null>(null);
  // The import's pool by its id.
  useEffect(() => {
    if (!imported || !groups.length) return;
    api.craftPool(imported.base_id).then(
      (p) => p && setPools((m) => (m.get(imported.pool) === p ? m : new Map(m).set(imported.pool, p))),
      (e) => setErr(String(e)),
    );
  }, [imported, groups]);
  const saveImport = (x: CoeImport | null) => {
    setImported(x);
    prefs.setStr(IMPORT_KEY, x ? JSON.stringify(x) : "");
    setRaw((m) => {
      const n = new Map(m);
      n.delete(IMPORT_ID);
      return n;
    });
  };

  const [basePrices, setBasePrices] = useState<Record<string, number>>(() => ({
    [IMPORT_ID]: prefs.get(`craft.recipe.${IMPORT_ID}.base`, 0),
  }));
  const setBase = (r: Recipe, v: number) => {
    setBasePrices((b) => ({ ...b, [r.id]: v }));
    prefs.set(`craft.recipe.${r.id}.base`, v);
  };

  const [factor, setFactor] = useState(() => prefs.get("craft.catalysingFactor", DEFAULT_SETTINGS.catalysingFactor));
  useEffect(() => prefs.set("craft.catalysingFactor", factor), [factor]);
  const simCfg = useMemo(() => ({ ...cfg, catalysingFactor: factor }), [cfg, factor]);

  /** Per recipe: its unpriced runs (or why it failed) and how many runs that is of how many. */
  const [raw, setRaw] = useState<Map<string, { res: SimRuns | string; runs: number; of: number }>>(new Map());
  const shown = useRef(shownId);
  shown.current = shownId;
  const inputs = useRef({ pools, simCfg, all, imported });
  inputs.current = { pools, simCfg, all, imported };
  type Job = {
    job: number;
    recipe: Recipe;
    pool: Pool;
    cfg: Settings;
    runs: number;
    finish: (res: SimRuns | string) => void;
  };
  const fresh = () => ({
    worker: null as Worker | null,
    job: 0,
    busy: null as Job | null,
    done: new Map<string, Job>(),
  });
  const runner = useRef(fresh());
  const pump = useRef(() => {});
  pump.current = () => {
    const s = runner.current;
    const { pools, simCfg, all, imported } = inputs.current;
    if (s.busy) return;
    const full = (r: Recipe) => r.runs ?? RUNS;
    /** Runs done on the current pool and settings (0 = none). */
    const have = (r: Recipe) => {
      const d = s.done.get(r.id);
      return d != null && d.recipe === r && d.pool === pools.get(r.poolName) && d.cfg === simCfg ? d.runs : 0;
    };
    const ready = all.filter((r) => pools.has(r.poolName) && have(r) < full(r));
    if (!ready.length) return;
    // What to run next: the shown recipe, then every recipe without a figure (quick ones whole, long
    // ones a tenth), then the long ones whole.
    const next = (r: Recipe) => (have(r) === 0 && isLong(r) ? provisionalRuns(r) : full(r));
    const shownR = ready.find((x) => x.id === shown.current);
    const r = shownR ?? ready.find((x) => have(x) === 0 && !isLong(x)) ?? ready.find((x) => have(x) === 0) ?? ready[0];
    const runs = next(r);
    const job: Job = {
      job: ++s.job,
      recipe: r,
      pool: pools.get(r.poolName)!,
      cfg: simCfg,
      runs,
      finish: (res) => {
        if (runner.current.busy !== job) return; // from before an unmount
        s.busy = null;
        // A failed run counts as done (it would fail again on the same inputs).
        s.done.set(r.id, typeof res === "string" ? { ...job, runs: full(r) } : job);
        setRaw((m) => new Map(m).set(r.id, { res, runs, of: full(r) }));
        pump.current();
      },
    };
    s.busy = job;
    if (!s.worker && typeof Worker !== "undefined") {
      s.worker = new Worker(new URL("./craftSimWorker.ts", import.meta.url), { type: "module" });
      s.worker.onmessage = (e: MessageEvent<SimDone>) => {
        if (s.busy?.job === e.data.job) s.busy.finish(e.data.res);
      };
    }
    if (s.worker)
      s.worker.postMessage({
        job: job.job,
        recipeId: r.id,
        pool: job.pool,
        cfg: simCfg,
        runs,
        imported: r.id === IMPORT_ID ? (imported ?? undefined) : undefined,
      } satisfies SimJob);
    else
      // No Worker (outside a browser): one recipe per tick on this thread.
      setTimeout(() => {
        let res: SimRuns | string;
        try {
          res = simulateRuns(r, job.pool, simCfg, runs);
        } catch (e) {
          res = String(e);
        }
        job.finish(res);
      }, 0);
  };
  useEffect(() => pump.current(), [pools, simCfg, all]);
  // A newly shown recipe goes next (after the one running).
  useEffect(() => pump.current(), [shownId]);
  useEffect(
    () => () => {
      runner.current.worker?.terminate();
      runner.current = fresh();
    },
    [],
  );
  const sims = useMemo(() => {
    const m = new Map<string, SimResult | string>();
    if (!prices.size) return m; // priced at nothing, every figure would be just the starting item
    for (const [id, s] of raw)
      m.set(id, typeof s.res === "string" ? s.res : priceSim(s.res, prices, basePrices[id] ?? 0));
    return m;
  }, [raw, prices, basePrices]);
  /** A figure from a provisional pass: its runs of the full run's (null when whole). */
  const partial = (id: string): { runs: number; of: number } | null => {
    const s = raw.get(id);
    return s && typeof s.res === "object" && s.runs < s.of ? { runs: s.runs, of: s.of } : null;
  };
  return { all, imported, imp, saveImport, pools, sims, partial, basePrices, setBase, factor, setFactor, err };
}
type RecipeSims = ReturnType<typeof useRecipeSims>;

/** One recipe's detail (the library's right-hand side). */
export function RecipePane({
  rs,
  recipe,
  prices,
  liquidity,
  league,
  onPriceCheck,
  onSite,
  onTry,
  onPlan,
  onSales,
}: {
  rs: RecipeSims;
  recipe: Recipe;
  prices: Map<string, number>;
  liquidity: Map<string, Liquidity>;
  league: string;
  onPriceCheck: OnPriceCheck;
  onSite: OnSite;
  onTry: (recipe: Recipe, pool: Pool, basePrice?: number) => void;
  onPlan: (recipe: Recipe, pool: Pool) => void;
  onSales?: () => void;
}) {
  const pool = rs.pools.get(recipe.poolName) ?? null;
  return (
    <Detail
      recipe={recipe}
      pool={pool}
      sim={rs.sims.get(recipe.id)}
      partial={rs.partial(recipe.id)}
      prices={prices}
      liquidity={liquidity}
      basePrice={rs.basePrices[recipe.id] ?? 0}
      setBase={(v) => rs.setBase(recipe, v)}
      onPriceCheck={onPriceCheck}
      onSite={onSite}
      onSales={onSales}
      league={league}
      actions={
        <>
          <button
            className="primary"
            disabled={!pool}
            onClick={() => pool && onTry(recipe, pool, rs.basePrices[recipe.id] ?? recipe.basePriceDiv)}
            title="Play its steps on the emulator, one action or step at a time"
          >
            Craft it in the emulator
          </button>
          <button
            disabled={!pool || typeof rs.sims.get(recipe.id) !== "object"}
            onClick={() => pool && onPlan(recipe, pool)}
            title="Find the cheapest way to craft this recipe's finished item on the Solver, compared with the recipe's"
          >
            Solve it in the Solver
          </button>
        </>
      }
      settings={
        recipe.settings?.includes("catalysingFactor") && (
          <label
            className="numin"
            title="How much Omen of Catalysing Exaltation boosts matching mods at 20% quality. Unknown; players say about 5×."
          >
            Catalysing favours matching mods
            <input
              type="number"
              min={1}
              step={0.5}
              value={rs.factor}
              onChange={(e) => rs.setFactor(Math.max(1, Number(e.target.value) || 1))}
            />
            ×
          </label>
        )
      }
      note={
        recipe.id === IMPORT_ID && (
          <div className="muted small-label">Imported craft, kept until replaced or deleted (× in the list).</div>
        )
      }
    />
  );
}

/**
 * A craft's figure in the library list: its profit per finished item once a sale price is known (signed),
 * else what one costs, else why there's no number yet; `basis` says where the sale price comes from, `warn`
 * when part of what it makes has no price (counted as 0), `partial` when it's from a provisional pass.
 */
export interface LibFig {
  text: string;
  kind: "profit" | "cost" | "";
  v: number | null;
  /** Divine per finished item (sorting by cost). */
  cost: number | null;
  basis?: string;
  basisTitle?: string;
  warn?: string;
  partial?: string;
}
export const signed = (v: number) => (v > 0 ? `+${fmtPrice(v)}` : v < 0 ? `−${fmtPrice(-v)}` : "0");
export function recipeFigure(rs: RecipeSims, r: Recipe): LibFig {
  const s = rs.sims.get(r.id);
  if (typeof s !== "object")
    return {
      text: typeof s === "string" ? "failed" : rs.pools.has(r.poolName) ? "…" : "no pool",
      kind: "",
      v: null,
      cost: null,
    };
  const pt = rs.partial(r.id);
  const partial = pt ? `From the first ${pt.runs} of ${pt.of} simulated attempts; the rest are running` : undefined;
  if (s.perFinished == null) return { text: "never finishes", kind: "", v: null, cost: null, partial };
  const v = salesValue(s, (g) => {
    const t = prefs.getStr(`craft.recipe.${r.id}.sell.${g}`);
    return t != null && t !== "" && Number.isFinite(Number(t)) ? Number(t) : null;
  });
  if (!(v.pricedShare > 0))
    return {
      text: fmtPrice(s.perFinished),
      kind: "cost",
      v: s.perFinished,
      cost: s.perFinished,
      basis: "no sale price yet",
      basisTitle: "What one finished item costs; type sale prices under What it makes for its profit",
      partial,
    };
  return {
    text: signed(v.profitPerFinished),
    kind: "profit",
    v: v.profitPerFinished,
    cost: s.perFinished,
    basis: "your prices",
    basisTitle: "Profit at the sale prices you typed, against today's costs",
    warn:
      v.pricedShare < 0.95
        ? `${pct(1 - v.pricedShare)} of finished items have no sale price and count as 0: the profit is understated`
        : undefined,
    partial,
  };
}

/**
 * The library's answer panel, the same for a recipe and a solve (the Gold answer shape): profit
 * per finished item as the big number once there's a sale price, else the cost; cost and sale under
 * it, then the facts behind them and the actions; `aside` (the recipe's steps, a solve's facts) beside it.
 */
export function Answer({
  cost,
  costTitle,
  sales,
  salesTitle,
  profit,
  profitTitle,
  facts,
  actions,
  aside,
}: {
  cost: number | null;
  costTitle: string;
  sales: number | null;
  salesTitle: string;
  profit: number | null;
  profitTitle?: string;
  facts: ReactNode;
  actions: ReactNode;
  aside?: ReactNode;
}) {
  const big = profit != null ? profit : cost;
  return (
    <div className="gold-hero rc-hero rc-verdict">
      <div className="gold-answer rc-answer">
        <div className="muted small">{profit != null ? "Profit per finished item" : "Cost per finished item"}</div>
        <div
          className={"gold-big rc-num" + (profit != null && profit < 0 ? " down" : "") + (big == null ? " none" : "")}
          title={profit != null ? profitTitle : costTitle}
        >
          {big != null ? `${fmtPrice(big)} div` : "never finishes"}
        </div>
        <div className="facts rc-sub">
          {profit != null && (
            <span title={costTitle}>
              costs <b>{cost != null ? `${fmtPrice(cost)} div` : "–"}</b>
            </span>
          )}
          <span title={salesTitle}>
            sells for {sales != null ? <b>{fmtPrice(sales)} div</b> : <span className="muted">no price yet</span>}
          </span>
        </div>
        <div className="facts muted small-label">{facts}</div>
        <div className="row rc-actions">{actions}</div>
      </div>
      {aside}
    </div>
  );
}

/** Divine to two decimals (a table's totals: the cells line up), grouped from 1,000. */
const fmtDiv2 = (v: number) =>
  Math.abs(v) >= 1000 ? v.toLocaleString(undefined, { maximumFractionDigits: 0 }) : v.toFixed(2);

/** What a craft uses (per attempt or per finished item), priced, with thin / fast-moving prices flagged; the total last. */
export function UsesTable({
  rows,
  liquidity,
  per,
  totalTitle,
}: {
  rows: { name: string; n: number; price: number | null; note?: string }[];
  liquidity: Map<string, Liquidity>;
  per: string;
  totalTitle?: string;
}) {
  const total = rows.reduce((a, u) => a + (u.price != null ? u.price * u.n : 0), 0);
  return (
    <table className="rc-table rc-uses">
      <thead>
        <tr>
          <th>Uses</th>
          <th className="num">{per}</th>
          <th className="num" title="Each at the Currency Exchange valuation (24 h)">
            Each (div)
          </th>
          <th className="num">Total (div)</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((u) => {
          const f = priceFlag(liquidity.get(u.name));
          return (
            <tr key={u.name}>
              <td>
                {u.name}
                {f && (
                  <span className="badge rc-flag" title={f.title}>
                    {f.text}
                  </span>
                )}
              </td>
              <td className="num">{u.n < 10 ? u.n.toFixed(2) : u.n.toFixed(0)}</td>
              <td className="num muted">{u.price != null ? fmtPrice(u.price) : (u.note ?? "no price")}</td>
              <td className="num">{u.price != null ? fmtDiv2(u.price * u.n) : ""}</td>
            </tr>
          );
        })}
        <tr className="rc-total" title={totalTitle}>
          <td>Total</td>
          <td />
          <td />
          <td className="num">{fmtDiv2(total)}</td>
        </tr>
      </tbody>
    </table>
  );
}

/** Paste box for a Craft of Exile simulator export: read locally (Rust), problems listed instead of guessed. */
export function ImportBox({
  imported,
  problems,
  onImport,
  onClear,
}: {
  imported: CoeImport | null;
  problems: string[];
  onImport: (x: CoeImport) => void;
  onClear: () => void;
}) {
  const [text, setText] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Craft of Exile's own data file maps the export's ids to names (its weights aren't used).
  const [coe, setCoe] = useState<CraftStatus | null>(null);
  useEffect(() => {
    api.craftCoeStatus().then(setCoe, () => setCoe(null));
  }, []);
  const getCoe = () => {
    setErr(null);
    setBusy(true);
    api
      .craftCoeRefresh()
      .then(setCoe)
      .catch((e) => setErr(String(e)))
      .finally(() => setBusy(false));
  };
  const go = () => {
    setErr(null);
    setBusy(true);
    api
      .craftImport(text)
      .then((x) => {
        onImport(x);
        setText("");
      })
      .catch((e) => setErr(String(e)))
      .finally(() => setBusy(false));
  };
  return (
    <div className="rc-body rc-import-body">
      <div className="rc-head">
        <h2 className="rc-title">Import from Craft of Exile</h2>
        <p className="rc-summary">In Craft of Exile's PoE2 simulator, export your setup and paste it here.</p>
        <Help id="craft.import" summary="What happens to it">
          <p>
            Its steps (currency, omens, essences, bones, catalysts, each with its conditions and "next / repeat / start
            again") run on this app's emulator, priced at the Currency Exchange, next to the counts from Craft of
            Exile's own run. The steps run on poe2db's pools: the export's bases and mods are matched by name.
          </p>
          <p>Read locally; nothing is sent anywhere.</p>
        </Help>
        {coe && !coe.present && (
          <p className="rc-summary">
            Reading an export needs Craft of Exile's data file, only to turn its ids into names.{" "}
            <button
              onClick={getCoe}
              disabled={busy}
              title={`One request to ${coe.source} (about 200 KB compressed); at most once a week`}
            >
              Download it
            </button>
          </p>
        )}
      </div>
      <textarea
        className="rc-paste"
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder='{"settings":{"bgroup":…},"config":[…]}'
        rows={8}
        spellCheck={false}
      />
      <div className="cr-row">
        <button className="primary" disabled={!text.trim() || busy} onClick={go}>
          {busy ? "Reading…" : "Import"}
        </button>
        {imported && <button onClick={onClear}>Clear the current import ({imported.base_item})</button>}
      </div>
      {err && <div className="error">{err}</div>}
      {imported && problems.length > 0 && (
        <div className="error">
          The import ({imported.base_item}) has parts this app can't read yet, so it isn't run:
          <ul>
            {problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/** An imported craft's steps: uses and passes per attempt here, next to Craft of Exile's own run. */
function StepCounts({ sim }: { sim: SimResult }) {
  if (!sim.steps) return null;
  const n = (x: number) => (x < 10 ? x.toFixed(2) : x.toFixed(0));
  return (
    <div>
      <div className="cr-label">Uses per step</div>
      <table className="rc-table rc-plain rc-stepcounts">
        <thead>
          <tr>
            <th>Step</th>
            <th className="num" title="Times the step was used, per attempt (restarts included)">
              Uses
            </th>
            <th className="num" title="Uses per time it passed: how many it takes">
              Per pass
            </th>
            <th
              className="num"
              title="Craft of Exile's own run of this setup, from the export: uses / passes (often only a few attempts)"
            >
              Craft of Exile's run
            </th>
          </tr>
        </thead>
        <tbody>
          {sim.steps.map((x) => (
            <tr key={x.n}>
              <td>
                {x.n}. {x.label}
              </td>
              <td className="num">{n(x.uses)}</td>
              <td className="num">{x.passes > 0 ? n(x.uses / x.passes) : "never passes"}</td>
              <td className="num muted">
                {x.coe ? `${x.coe[0]} / ${x.coe[1]}${x.coe[1] ? ` (${n(x.coe[0] / x.coe[1])})` : ""}` : ""}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** How far to trust an exchange valuation: thin (traded in few hours / little volume) or moving fast. */
export interface Liquidity {
  hours: number;
  volDiv: number;
  changePct: number | null;
}
export function priceFlag(l: Liquidity | undefined): { text: string; title: string } | null {
  if (!l) return null;
  if (l.hours < 12 || l.volDiv < 5)
    return {
      text: "thin",
      title: `Traded in ${l.hours} of the last 24 hours, ${fmtPrice(l.volDiv)} div of volume: the valuation may be off`,
    };
  if (l.changePct != null && Math.abs(l.changePct) >= 40)
    return {
      text: `${l.changePct > 0 ? "+" : ""}${Math.round(l.changePct)}% 24h`,
      title: "The price moved a lot in the last 24 hours; the recipe's cost moves with it",
    };
  return null;
}

/**
 * Sale prices per outcome class, typed in after a price check (view settings per recipe and class, localStorage). The expected sale is the
 * share-weighted sum; the median finished item is often barely worth the cost, so the margin
 * comes from the better classes.
 */
function useClassPrices(recipe: Recipe, sim: SimResult | null, onChange?: () => void) {
  const key = (g: string) => `craft.recipe.${recipe.id}.sell.${g}`;
  const [typed, setTyped] = useState<Record<string, string>>({});
  useEffect(() => {
    const t: Record<string, string> = {};
    for (const c of sim?.classes ?? []) t[c.grade] = prefs.getStr(key(c.grade)) ?? "";
    setTyped(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recipe.id, sim?.classes]);
  const price = (g: string): number | null => {
    const t = typed[g];
    return t != null && t !== "" && Number.isFinite(Number(t)) ? Number(t) : null;
  };
  const setPrice = (g: string, v: string) => {
    setTyped((t) => ({ ...t, [g]: v }));
    prefs.setStr(key(g), v);
    onChange?.();
  };
  return { typed, price, setPrice, v: sim ? salesValue(sim, price) : null };
}
type ClassPrices = ReturnType<typeof useClassPrices>;

/** "Check its price" buttons: the trade site in the browser (filters built here, nothing sent by the app) or the Trade tab's filters. */
export function CheckPrice({
  get,
  onPriceCheck,
  onSite,
  copy,
  what,
}: {
  get: () => { text: string; focus: PriceFocus | null } | null;
  onPriceCheck: OnPriceCheck;
  onSite: (text: string, focus: PriceFocus | null) => void;
  copy?: boolean;
  what: string;
}) {
  return (
    <span className="rc-check">
      <span className="muted small-label">Check its price:</span>
      <button
        title={`Open the trade search for ${what} in your browser (signed in there). The app sends nothing.`}
        onClick={() => {
          const g = get();
          if (g) onSite(g.text, g.focus);
        }}
      >
        Trade site ↗
      </button>
      <button
        title={`Fill the Trade tab's filters for ${what}. Nothing is searched until you press Search there.`}
        onClick={() => {
          const g = get();
          if (g) onPriceCheck(g.text, g.focus);
        }}
      >
        Trade tab
      </button>
      {copy && (
        <button title="Copy as item text (Ctrl+Alt+C form)" onClick={() => copyText(get()?.text ?? "")}>
          Copy item text
        </button>
      )}
    </span>
  );
}

/** What the craft makes, by outcome class, each class's share and sale price, and an example item. */
function Outcomes({
  recipe,
  pool,
  sim,
  cp,
  onPriceCheck,
  onSite,
}: {
  recipe: Recipe;
  pool: Pool | null;
  sim: SimResult;
  cp: ClassPrices;
  onPriceCheck: OnPriceCheck;
  onSite: (text: string, focus: PriceFocus | null) => void;
}) {
  const [pick, setPick] = useState<string | null>(null);
  const [showBest, setShowBest] = useState(false);
  const sel = sim.classes.find((c) => c.grade === pick) ?? sim.classes[0];
  const shownItem = showBest ? sel.best : sel.example;
  const finishedRate = sim.finished / sim.runs;
  const v = cp.v;
  return (
    <div className="rc-section">
      <div
        className="cr-label"
        title={
          recipe.grade
            ? "The source's own classes (what makes the item worth more)"
            : "Classes by how many T1 mods the finished item has"
        }
      >
        What it makes
      </div>
      <table className="rc-table rc-classes">
        <thead>
          <tr>
            <th title="Click a row for its example">Outcome</th>
            <th className="num" title="Share of finished items (hover a value for its share of attempts)">
              Share
            </th>
            <th className="num" title="What one sells for: type it after checking the example's price">
              Sells for (div)
            </th>
            <th className="num" title="Share × price: this outcome's part of the expected sale">
              Adds (div)
            </th>
          </tr>
        </thead>
        <tbody>
          {sim.classes.map((c) => {
            const p = cp.price(c.grade);
            const above = p != null && sim.perFinished != null && p > sim.perFinished;
            return (
              <tr key={c.grade} className={c.grade === sel.grade ? "sel" : ""} onClick={() => setPick(c.grade)}>
                <td>
                  {c.grade}
                  {above && (
                    <span className="badge good rc-flag" title="Sells above what one finished item costs">
                      above cost
                    </span>
                  )}
                </td>
                <td
                  className="num"
                  title={`${c.n} of ${sim.finished} finished items; ${pct(c.share * finishedRate)} of attempts`}
                >
                  {pct(c.share)}
                </td>
                <td className="num">
                  <input
                    type="number"
                    min={0}
                    placeholder="–"
                    title="Check the example's price and type what it sells for"
                    value={cp.typed[c.grade] ?? ""}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => cp.setPrice(c.grade, e.target.value)}
                  />
                </td>
                <td className="num">{p != null ? fmtDiv2(c.share * p) : ""}</td>
              </tr>
            );
          })}
          <tr
            className="rc-total"
            title="Expected sale per finished item: the outcomes' shares × their prices (unpriced ones count as 0)"
          >
            <td>Expected sale</td>
            <td />
            <td />
            <td className="num">{v && v.pricedShare > 0 ? fmtDiv2(v.sales) : "–"}</td>
          </tr>
        </tbody>
      </table>
      <div className="row rc-example-head">
        <span className="rc-example-name" title="The example below">
          {sel.grade}
        </span>
        <span className="seg">
          <button
            className={!showBest ? "on" : ""}
            onClick={() => setShowBest(false)}
            title="The median roll among this outcome's items"
          >
            Typical
          </button>
          <button
            className={showBest ? "on" : ""}
            onClick={() => setShowBest(true)}
            title="The best-rolled item of this outcome in the simulation"
          >
            Best rolled
          </button>
        </span>
      </div>
      <CraftItemCard item={shownItem} name={null} meta={`item level ${shownItem.ilvl}`} className="ic-fit" />
      <div className="cr-row">
        <CheckPrice
          what={`this item${recipe.keyMods ? " (only the mods its price rests on, from this class's floor)" : ""}`}
          get={() => ({ text: itemText(shownItem), focus: pool ? priceFocus(recipe, pool, shownItem) : null })}
          onPriceCheck={onPriceCheck}
          onSite={onSite}
          copy
        />
      </div>
    </div>
  );
}

/** What the recipe starts from (its card), with buttons to check that on the trade site. Its price is a setting (Detail). */
function StartingItem({
  recipe,
  pool,
  onPriceCheck,
  onSite,
}: {
  recipe: Recipe;
  pool: Pool | null;
  onPriceCheck: OnPriceCheck;
  onSite: (text: string, focus: PriceFocus | null) => void;
}) {
  const buy = recipe.buy;
  return (
    <div className="rc-start rc-section">
      <div className="cr-label">Starting item</div>
      <ItemCard
        size="compact"
        className="ic-fit"
        rarity={buy?.rarity ?? "normal"}
        base={recipe.baseItem}
        meta={[
          buy ? `${buy.rarity[0].toUpperCase()}${buy.rarity.slice(1)}` : "Normal",
          buy?.ilvl != null ? `item level ${buy.ilvl}+` : null,
        ]
          .filter(Boolean)
          .join(" · ")}
        copy={() => (pool ? buyCheck(recipe, pool)?.text : null)}
      >
        <CardSection tags>
          {!buy?.mods.length && <CardLine kind="placeholder">No mods</CardLine>}
          {buy?.mods.map((m, i) => {
            const [tag, ...rest] = buyLines({ ...buy, mods: [m] })[0].split(" ");
            return (
              <CardLine
                key={i}
                kind={m.fractured ? "fractured" : "explicit"}
                tag={tag}
                title={m.texts.length > 1 ? `Any one of:\n${m.texts.join("\n")}` : undefined}
              >
                {rest.join(" ").replace(/ \(fractured\)$/, "")}
              </CardLine>
            );
          })}
          {buy?.also && (
            <CardLine kind="placeholder" title="Not part of the trade search">
              also {buy.also}
            </CardLine>
          )}
        </CardSection>
      </ItemCard>
      {buy && pool && (
        <div className="cr-row">
          <CheckPrice
            what="the starting item"
            get={() => buyCheck(recipe, pool)}
            onPriceCheck={onPriceCheck}
            onSite={onSite}
          />
        </div>
      )}
    </div>
  );
}

function Detail({
  partial,
  recipe,
  pool,
  sim,
  prices,
  liquidity,
  basePrice,
  setBase,
  onPriceCheck,
  onSite,
  onSales,
  league,
  actions,
  settings,
  note,
}: {
  partial: { runs: number; of: number } | null;
  actions?: ReactNode;
  settings?: ReactNode;
  note?: ReactNode;
  league: string;
  recipe: Recipe;
  pool: Pool | null;
  sim: SimResult | string | undefined;
  prices: Map<string, number>;
  liquidity: Map<string, Liquidity>;
  basePrice: number;
  setBase: (v: number) => void;
  onPriceCheck: OnPriceCheck;
  onSite: (text: string, focus: PriceFocus | null) => void;
  onSales?: () => void;
}) {
  const s = typeof sim === "object" ? sim : null;
  const cp = useClassPrices(recipe, s, onSales);
  const done = s ? s.finished / s.runs : 0;
  const basesPer = s ? s.bases.reduce((a, b) => a + b, 0) / s.runs : 1;
  const currency = useMemo(() => (s ? s.usage.reduce((a, u) => a + (u.price ?? 0) * u.perRun, 0) : 0), [s]);
  const v = cp.v;
  const priced = v != null && v.pricedShare > 0;
  const steps = (
    <div className="rc-aside">
      <div className="cr-label">Its steps</div>
      <ol className="rc-steps">
        {recipe.steps.map((x) => (
          <li key={x}>{x}</li>
        ))}
      </ol>
    </div>
  );
  return (
    <div className="rc-body">
      <div className="rc-head">
        <h2 className="rc-title">{recipe.name}</h2>
        <div className="muted small-label">
          From{" "}
          <a href={recipe.source.url} onClick={(e) => (e.preventDefault(), openUrl(recipe.source.url).catch(() => {}))}>
            {recipe.source.label} ↗
          </a>
        </div>
        {note}
        <p className="rc-summary">{recipe.summary}</p>
      </div>

      {!prices.size && <div className="muted">Waiting for exchange prices…</div>}
      {typeof sim === "string" && <div className="error">The recipe failed: {sim}</div>}
      {prices.size > 0 && sim === undefined && <div className="muted">Simulating…</div>}
      {partial && (
        <div
          className="muted small-label"
          title="The full run uses the same rolls from the start, so its figures replace these"
        >
          Provisional: from the first {partial.runs} of {partial.of} simulated attempts; the rest are running.
        </div>
      )}
      {s ? (
        <Answer
          cost={s.perFinished}
          costTitle="All spending (failed attempts included) ÷ finished items: what one finished item costs on average, the break-even sale price"
          sales={priced ? v!.sales : null}
          salesTitle="What one finished item sells for: the outcomes' sale prices × their shares, summed (unpriced outcomes count as 0). Type prices under What it makes."
          profit={priced && s.perFinished != null ? v!.profitPerFinished : null}
          profitTitle={
            v && s.perFinished != null
              ? `${pct(v.fromProfitable)} of the sales come from outcomes that sell above the ${fmtPrice(s.perFinished)} div cost (${pct(v.parts.filter((p) => p.profitable).reduce((a, p) => a + p.share, 0))} of finished items)`
              : undefined
          }
          facts={
            <>
              <span>{pct(done)} of attempts finish</span>
              <span>
                starting item {fmtPrice(basePrice)} div{basesPer > 1.005 ? ` × ${basesPer.toFixed(2)} bought` : ""}
              </span>
              <span>currency {fmtPrice(currency)} div an attempt</span>
              {priced && <span>{fmtPrice(v!.profitPerAttempt)} div profit an attempt</span>}
              {priced && v!.pricedShare < 0.999 && (
                <span
                  className="warn-text"
                  title="Results without a sale price count as 0, so the profit is understated. Type their prices under What it makes."
                >
                  ⚠ {pct(1 - v!.pricedShare)} of finished items unpriced (as 0)
                </span>
              )}
            </>
          }
          actions={actions}
          aside={steps}
        />
      ) : (
        steps
      )}

      <div className="row rc-settings">
        <label className="numin" title={recipe.baseNote}>
          Starting item costs
          <input
            type="number"
            min={0}
            step={1}
            value={basePrice}
            onChange={(e) => setBase(Math.max(0, Number(e.target.value) || 0))}
          />{" "}
          div
        </label>
        {recipe.buy && pool && (
          <QuickPrice
            primary={false}
            league={league}
            what="the starting item"
            get={() => buyCheck(recipe, pool)}
            onPrice={setBase}
          />
        )}
        {settings}
      </div>

      <div className="rc-cols rc-pair">
        <div className="rc-col">
          <StartingItem recipe={recipe} pool={pool} onPriceCheck={onPriceCheck} onSite={onSite} />
          {s && (
            <div className="rc-section">
              <UsesTable
                rows={s.usage.map((u) => ({ name: u.name, n: u.perRun, price: u.price }))}
                liquidity={liquidity}
                per="Per attempt"
                totalTitle="Currency per attempt (the starting item not included)"
              />
              {s.missing.length > 0 && (
                <div className="muted small-label">Not priced (no exchange valuation): {s.missing.join(", ")}.</div>
              )}
            </div>
          )}
        </div>
        <div className="rc-col">
          {s && s.classes.length > 0 && (
            <Outcomes recipe={recipe} pool={pool} sim={s} cp={cp} onPriceCheck={onPriceCheck} onSite={onSite} />
          )}
        </div>
      </div>

      {s && (
        <>
          <StepCounts sim={s} />
          <Help
            id="craft.recipe.more"
            summary="How attempts end, what finished items roll, and what the recipe assumes"
            className="rc-more"
          >
            <div className="rc-cols">
              <div>
                <div className="cr-label">One attempt</div>
                <div className="facts">
                  <span>median {fmtPrice(quantile(s.costs, 0.5))} div</span>
                  <span>best tenth under {fmtPrice(quantile(s.costs, 0.1))}</span>
                  <span>1 in 10 over {fmtPrice(quantile(s.costs, 0.9))}</span>
                </div>
                <table className="rc-table rc-plain">
                  <thead>
                    <tr>
                      <th>How attempts end</th>
                      <th className="num">Share</th>
                    </tr>
                  </thead>
                  <tbody>
                    {s.ends.map(([e, n]) => (
                      <tr key={e}>
                        <td>
                          {e === "done" ? "finished" : e}
                          {e !== "done" && isFinished(e) ? <span className="muted"> (counted as finished)</span> : ""}
                        </td>
                        <td className="num">{pct(n / s.runs)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div>
                <table className="rc-table rc-plain">
                  <thead>
                    <tr>
                      <th>Side</th>
                      <th>What a finished item has</th>
                      <th className="num">Share</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(["prefix", "suffix"] as const).flatMap((side) => {
                      const rows = s.outcomes.filter((o) => o.affix === side);
                      const big = rows.filter((o) => o.share >= 0.01);
                      const rest = rows.filter((o) => o.share < 0.01);
                      return [
                        ...big.map((o) => (
                          <tr key={o.affix + o.text}>
                            <td className="muted side">{o.affix === "prefix" ? "P" : "S"}</td>
                            <td>{o.text}</td>
                            <td className="num">{pct(o.share)}</td>
                          </tr>
                        )),
                        ...(rest.length
                          ? [
                              <tr key={side + "-rest"} title={rest.map((o) => `${o.text}: ${pct(o.share)}`).join("\n")}>
                                <td className="muted side">{side === "prefix" ? "P" : "S"}</td>
                                <td className="muted">{rest.length} other mods under 1% each</td>
                                <td className="num muted">{pct(rest.reduce((a, o) => a + o.share, 0))}</td>
                              </tr>,
                            ]
                          : []),
                      ];
                    })}
                  </tbody>
                </table>
              </div>
              <div>
                <div className="cr-label">This recipe assumes</div>
                <ul className="cr-assume muted">
                  {recipe.assumptions.map((a) => (
                    <li key={a}>{a}</li>
                  ))}
                  <li>The emulator's own assumptions (Settings and assumptions, in the emulator view) apply too.</li>
                </ul>
              </div>
            </div>
          </Help>
        </>
      )}
    </div>
  );
}
