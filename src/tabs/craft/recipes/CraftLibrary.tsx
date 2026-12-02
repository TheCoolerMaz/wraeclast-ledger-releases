// Craft tab, "Crafts" view: list left / detail right. One list: the solves you saved
// (Solver view, "Save…") and the Craft of Exile import. A solve's and the import's detail share the
// headline row (cost per finished item, expected sale, profit), the starting item and what it makes with
// price checks, what it uses, and "Craft it in the emulator". Nothing is saved here except view preferences (the selection, typed sale prices); solves
// are saved on the Solver view.
import { useEffect, useMemo, useState } from "react";
import { displaySolveName } from "../solver/solveName";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api } from "../../../api";
import { fmtPrice } from "../../../lib/format";
import { prefs } from "../../../lib/prefs";
import { ageOf } from "../solver/CraftPlanPanel";
import { CraftItemCard } from "../Craft";
import { ItemCard, CardSection, CardLine } from "../../../components/ItemCard";
import { readItem } from "../craftPaste";
import {
  Answer,
  CheckPrice,
  ImportBox,
  RecipePane,
  recipeFigure,
  signed,
  UsesTable,
  useRecipeSims,
  type LibFig,
  type Liquidity,
  type OnPriceCheck,
  type OnSite,
} from "../CraftPremade";
import { Help } from "../../../components/Help";
import { BudgetChanceView } from "../solver/BudgetChanceView";
import { ASTRID, EXTRACTED_USE, RESTART_ITEM_USE, SOLD_USE, type Played } from "../solver/craftCheck";
import { importRecipe, IMPORT_ID } from "./craftImport";
import type { SavedInfo, SavedOpen } from "../solver/craftPlanner";
import type { PriceFocus, Recipe } from "./craftRecipes";
import {
  anointLine,
  notablePicks,
  grantedName,
  itemText,
  mulberry32,
  newItem,
  type BaseGroup,
  type Pool,
  type Settings,
} from "../craftSim";
import { applyFocus } from "../../trade/priceFocus";
import { anointCost } from "../AnointPicker";
import { baseOf, finishedCheck, goalGroups, grantedKeep, notablesKeep } from "../solver/stageCheck";
import { recipeGoal, type PlanReq } from "./recipeGoal";
import { QuickPrice, type KeptCheck } from "../../trade/QuickPrice";
import { SOLVE_RENAMED } from "../solver/craftPlanner";
import { typeLabel } from "../baseTypes";

/** The list entry that opens the import box (not a recipe). */
const PASTE_ID = "coe-paste";
/** Selection pref: IMPORT_ID, PASTE_ID or SOLVE + a solve's name ("" = the
 * newest). Any other id reads as the newest solve. */
const PICK_KEY = "craft.recipe";
export const SOLVE = "solve:";
/** The default pick: the newest solve (an empty state when there's none). */
const FIRST = SOLVE;
/** A saved solve's view preferences: its typed sale price and its last sale price check. */
const sellKey = (name: string) => `craft.solve.${name}.sell`;
const checkKey = (name: string) => `craft.solve.${name}.check`;
function keptCheck(name: string): KeptCheck | null {
  const v = prefs.getJson<KeptCheck | null>(checkKey(name), null);
  return v && typeof v.at === "number" && v.out ? v : null;
}

export function CraftLibrary({
  active,
  league,
  groups,
  prices,
  liquidity,
  cfg,
  onPriceCheck,
  onOpenPlan,
  onCraftSaved,
  onTry,
  onPlan,
  baseFilter = null,
  onClearBase,
}: {
  /** Shown: the view stays mounted while hidden, so the saved solves are re-read each time it's shown. */
  active: boolean;
  league: string;
  groups: BaseGroup[];
  prices: Map<string, number>;
  liquidity: Map<string, Liquidity>;
  cfg: Settings;
  onPriceCheck: OnPriceCheck;
  onOpenPlan: (name: string) => void;
  onCraftSaved: (name: string) => void;
  onTry: (recipe: Recipe, pool: Pool, basePrice?: number) => void;
  /** "Solve it in the Solver": the import's goal (`recipeGoal`) solved there. */
  onPlan: (req: Omit<PlanReq, "n">) => void;
  /** List only the crafts for this base (the emulator's "Pick a craft for this base"); cleared by "show all". */
  baseFilter?: { id: string; name: string } | null;
  onClearBase?: () => void;
}) {
  const [pick, setPick] = useState(() => prefs.getStr(PICK_KEY) ?? FIRST);
  useEffect(() => prefs.setStr(PICK_KEY, pick), [pick]);
  const [solves, setSolves] = useState<SavedInfo[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const loadSolves = () => api.craftSolves().then(setSolves, (e) => setErr(String(e)));
  useEffect(() => {
    if (active) void loadSolves();
  }, [active]);

  const solveName = pick.startsWith(SOLVE) ? pick.slice(SOLVE.length) || solves?.[0]?.name || null : null;
  const solve = solveName != null ? (solves?.find((x) => x.name === solveName) ?? null) : null;
  const pasting = pick === PASTE_ID;
  const rs = useRecipeSims({ groups, prices, cfg, shownId: pick === IMPORT_ID ? pick : null });
  const recipe = pick === IMPORT_ID ? (rs.all.find((r) => r.id === pick) ?? null) : null;
  // A solve that's gone (deleted), a cleared import, or any other id: back to the
  // newest solve (an empty state when none is saved).
  const known = pick.startsWith(SOLVE) || pasting || (pick === IMPORT_ID && rs.imported != null);
  useEffect(() => {
    if (!known || (pick.startsWith(SOLVE) && solves && !solve)) setPick(FIRST);
  }, [known, pick, solves, solve]);

  // The trade site in the browser: the item text parsed locally into filters, the focus applied,
  // turned into a trade2 search link. The app sends no request.
  const onSite: OnSite = (text, focus) => {
    setErr(null);
    (async () => {
      const pc = await api.tradePriceCheck(text, league);
      const st = focus ? applyFocus(pc.state, focus).state : pc.state;
      await openUrl(await api.tradeLink(league, st));
    })().catch((e) => setErr(String(e)));
  };

  // Typed sale prices live in prefs: a change in the detail re-reads the list's figures.
  const [, bumpSales] = useState(0);
  const onSales = () => bumpSales((n) => n + 1);
  // Deleting from the list: the row's × (shown on hover, focus or the
  // picked row) or Delete / Backspace on a focused row asks first, inline under the row; Delete there removes it
  // (a solve's file, or the import), Keep or Escape doesn't.
  const [deleting, setDeleting] = useState<string | null>(null);
  const remove = (id: string) => {
    setDeleting(null);
    if (id === IMPORT_ID) {
      rs.saveImport(null);
      if (pick === IMPORT_ID) setPick(FIRST);
      return;
    }
    const name = id.slice(SOLVE.length);
    api.craftSolveDelete(name).then(
      () => {
        if (solve?.name === name) setPick(FIRST);
        return loadSolves();
      },
      (e) => setErr(String(e)),
    );
  };
  const entry = (id: string, name: string, sub: string, fig: LibFig, title?: string) => (
    <div key={id} className={`rc-row${deleting === id ? " deleting" : ""}`}>
      <button
        className={`rc-pick${pick === id || (solve && id === SOLVE + solve.name) ? " on" : ""}`}
        onClick={() => setPick(id)}
        onKeyDown={(e) => {
          if (e.key === "Delete" || e.key === "Backspace") (e.preventDefault(), setDeleting(id));
        }}
        title={title}
      >
        <span className="rc-pick-name">{name}</span>
        {fig.text && (
          <span
            className={`rc-pick-fig${fig.kind === "profit" && fig.v != null ? (fig.v < 0 ? " down" : " up") : ""}${fig.kind === "cost" ? " cost" : ""}`}
            title={
              fig.partial ??
              (fig.kind === "cost"
                ? "What one finished item costs (no sale price yet)"
                : fig.kind === "profit"
                  ? "Profit per finished item"
                  : undefined)
            }
          >
            {fig.partial ? "≈ " : ""}
            {fig.kind === "cost" && <span className="rc-pick-costword">costs </span>}
            {fig.text}
          </span>
        )}
        <span className="rc-pick-meta">
          <span className="rc-pick-sub">{sub}</span>
          {(fig.basis || fig.warn) && (
            <span className="rc-pick-kind" title={[fig.basisTitle, fig.warn].filter(Boolean).join("\n\n") || undefined}>
              {fig.basis}
              {fig.warn && <span className="warn-text"> ⚠</span>}
            </span>
          )}
        </span>
      </button>
      <button
        className="rc-row-x"
        onClick={() => setDeleting(id)}
        title={`Delete ${name}`}
        aria-label={`Delete ${name}`}
      >
        ×
      </button>
      {deleting === id && (
        <div className="rc-row-confirm small-label" onKeyDown={(e) => e.key === "Escape" && setDeleting(null)}>
          <span>{id === IMPORT_ID ? "Delete the import?" : "Delete this solve?"}</span>
          <button className="linkbtn del-now" autoFocus onClick={() => remove(id)}>
            Delete
          </button>
          <button className="linkbtn" onClick={() => setDeleting(null)}>
            Keep
          </button>
        </div>
      )}
    </div>
  );
  const solveFig = (x: SavedInfo): LibFig => {
    if (x.total == null) return { text: "no route", kind: "", v: null, cost: null };
    const t = prefs.getStr(sellKey(x.name));
    const sell = t != null && t.trim() !== "" && Number.isFinite(Number(t)) ? Number(t) : null;
    return sell != null
      ? {
          text: signed(sell - x.total),
          kind: "profit",
          v: sell - x.total,
          cost: x.total,
          basis: "your price",
          basisTitle: "Profit at the sale price you typed, against the cost at the prices it was solved at",
        }
      : {
          text: fmtPrice(x.total),
          kind: "cost",
          v: x.total,
          cost: x.total,
          basis: "no sale price yet",
          basisTitle:
            "What one finished item costs at the prices it was solved at; type a sale price in its detail for its profit",
        };
  };
  const imp = rs.all.find((r) => r.id === IMPORT_ID && (!baseFilter || r.poolName === baseFilter.name));
  const shownSolves = solves && baseFilter ? solves.filter((x) => x.poolId === baseFilter.id) : solves;
  // Filtered to a base: the first craft for it picked when the one shown isn't.
  useEffect(() => {
    if (!baseFilter || !shownSolves) return;
    const ids = [...shownSolves.map((x) => SOLVE + x.name), ...(imp ? [imp.id] : [])];
    const cur = solve ? SOLVE + solve.name : pick;
    if (ids.length && !ids.includes(cur)) setPick(ids[0]);
  }, [baseFilter, shownSolves?.length]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <section className="rc">
      <nav className="rc-list">
        <div className="rc-list-top">
          <span className="rc-list-unit">Div per finished item</span>
        </div>
        {baseFilter && (
          <div className="rc-list-filter small-label">
            <span>
              Crafts for a <b>{typeLabel(baseFilter.name)}</b>
            </span>
            <button className="linkbtn" onClick={onClearBase}>
              show all
            </button>
          </div>
        )}
        <div className="rc-list-head">
          <span className="cr-label">Your solves</span>
        </div>
        {shownSolves &&
          shownSolves.map((x) =>
            entry(
              SOLVE + x.name,
              displaySolveName(x.name),
              `solved ${ageOf(x.saved)}`,
              solveFig(x),
              x.summary ?? undefined,
            ),
          )}
        {shownSolves && shownSolves.length === 0 && (
          <p className="muted small-label rc-list-empty">
            {baseFilter && solves?.length ? "None for this base." : "None saved yet."}
          </p>
        )}
        <div className="rc-list-head">
          <span className="cr-label">Craft of Exile</span>
        </div>
        {imp && entry(imp.id, imp.name, "imported simulator export", recipeFigure(rs, imp))}
        <button
          className={`rc-import${pasting ? " on" : ""}`}
          onClick={() => setPick(PASTE_ID)}
          title="Paste a Craft of Exile simulator export: its steps run on this app's emulator"
        >
          {imported(rs) ? "Replace the import…" : "Import from Craft of Exile…"}
        </button>
        <Help id="craft.library" summary="What these are" className="rc-list-help">
          <p>Solves are the cheapest plan the solver found, at the prices of the day they were solved.</p>
          <p>
            The Craft of Exile import is your simulator export's steps run on this app's emulator, at the Currency
            Exchange (24 h).
          </p>
          <p>
            Each solve and the import show their profit per finished item once they have a sale price, else what one
            costs.
          </p>
        </Help>
      </nav>
      <div className="rc-detail">
        {(err || rs.err) && <div className="error">{err ?? rs.err}</div>}
        {pasting ? (
          <ImportBox
            imported={rs.imported}
            problems={rs.imp?.problems ?? []}
            onImport={(x) => {
              rs.saveImport(x);
              if (!importRecipe(x).problems.length) setPick(IMPORT_ID);
            }}
            onClear={() => rs.saveImport(null)}
          />
        ) : solve ? (
          <SolveDetail
            key={solve.name + solve.saved}
            info={solve}
            league={league}
            groups={groups}
            prices={prices}
            liquidity={liquidity}
            onPriceCheck={onPriceCheck}
            onSite={onSite}
            onOpenPlan={onOpenPlan}
            onCraft={onCraftSaved}
            onSales={onSales}
            onRename={(from, to) =>
              api.craftSolveRename(from, to).then(async (x) => {
                // Its view preferences go with it.
                for (const k of [sellKey, checkKey]) {
                  const v = prefs.getStr(k(from));
                  if (v != null && x.name !== from) (prefs.setStr(k(x.name), v), prefs.remove(k(from)));
                }
                window.dispatchEvent(new CustomEvent(SOLVE_RENAMED, { detail: { from, to: x.name } }));
                await loadSolves();
                setPick(SOLVE + x.name);
              })
            }
          />
        ) : recipe ? (
          <RecipePane
            rs={rs}
            recipe={recipe}
            prices={prices}
            liquidity={liquidity}
            league={league}
            onPriceCheck={onPriceCheck}
            onSite={onSite}
            onTry={onTry}
            onSales={onSales}
            onPlan={(r, pool) => {
              const s = rs.sims.get(r.id);
              const b = groups.flatMap((g) => g.bases).find((x) => x.name === r.poolName);
              if (typeof s !== "object" || !b) return setErr("The recipe's simulation isn't ready yet.");
              const g = recipeGoal(r, pool, b.id, s, rs.basePrices[r.id] ?? r.basePriceDiv);
              if ("error" in g) return setErr(g.error);
              setErr(null);
              onPlan(g);
            }}
          />
        ) : solves && pick.startsWith(SOLVE) ? (
          <div className="empty">
            No crafts yet. Solve one on the Solver view and save it (Save… under its result), or import a Craft of Exile
            simulator export: each lands in this list with what one finished item costs.
          </div>
        ) : (
          <div className="muted">Loading…</div>
        )}
      </div>
    </section>
  );
}
const imported = (rs: ReturnType<typeof useRecipeSims>) => rs.imported != null;

/** A saved solve's detail: the same headline, starting item, output and uses as a recipe's, from its summary and emulator check. */
function SolveDetail({
  info,
  league,
  groups,
  prices,
  liquidity,
  onPriceCheck,
  onSite,
  onOpenPlan,
  onCraft,
  onRename,
  onSales,
}: {
  info: SavedInfo;
  league: string;
  groups: BaseGroup[];
  prices: Map<string, number>;
  liquidity: Map<string, Liquidity>;
  onPriceCheck: OnPriceCheck;
  onSite: OnSite;
  onOpenPlan: (name: string) => void;
  onCraft: (name: string) => void;
  /** Rejects with the reason (e.g. the name is taken). */
  onRename: (from: string, to: string) => Promise<void>;
  onSales: () => void;
}) {
  const [meta, setMeta] = useState<SavedOpen<Played> | null>(null);
  const [pool, setPool] = useState<Pool | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameErr, setRenameErr] = useState<string | null>(null);
  const doRename = () => {
    if (renaming == null) return;
    const to = renaming.trim();
    if (!to || to === info.name || to === displaySolveName(info.name)) return setRenaming(null);
    onRename(info.name, to).then(
      () => setRenaming(null),
      (e) => setRenameErr(String(e)),
    );
  };
  useEffect(() => {
    let live = true;
    api.craftSolveMeta(info.name).then(
      (m) => live && setMeta(m),
      (e) => live && setErr(String(e)),
    );
    return () => {
      live = false;
    };
  }, [info.name]);
  const view = meta?.view;
  useEffect(() => {
    if (!view?.poolId || !groups.some((g) => g.bases.some((b) => b.id === view.poolId))) return;
    let live = true;
    api.craftPool(view.poolId).then(
      (p) => live && setPool(p),
      (e) => live && setErr(String(e)),
    );
    return () => {
      live = false;
    };
  }, [view?.poolId, groups]);
  // The typed sale price (a view preference, like a recipe's class prices).
  const [sellText, setSellText] = useState(() => prefs.getStr(sellKey(info.name)) ?? "");
  const setSell = (t: string) => {
    setSellText(t);
    prefs.setStr(sellKey(info.name), t);
    onSales();
  };
  const sell = sellText.trim() !== "" && Number.isFinite(Number(sellText)) ? Number(sellText) : null;
  const check = meta?.check ?? null;
  // The emulator's uses per finished item, priced today (bases at the solve's base price).
  const uses = useMemo(() => {
    if (!check || !view || !check.finished) return null;
    const per = check.runs / check.finished;
    const rows = Object.entries(check.uses).map(([name, n]) => {
      const base = name.endsWith(" (base)");
      // Money back: a brick's sale (the runs' average per use, as solved) and Astrid's out of a brick.
      if (name === SOLD_USE) {
        const p = check.sold != null && n > 0 ? -check.sold / n : null;
        return { name, n: n * per, price: p, then: p, note: "as solved" };
      }
      if (name === EXTRACTED_USE) {
        const now = prices.get(ASTRID),
          was = view.prices[ASTRID];
        return { name, n: n * per, price: now == null ? null : -now, then: was == null ? null : -was, note: undefined };
      }
      const today = base
        ? view.basePrice
        : name === RESTART_ITEM_USE
          ? (view.restartPrice ?? null)
          : (prices.get(name) ?? null);
      return {
        name,
        n: n * per,
        price: today,
        then: base
          ? view.basePrice
          : name === RESTART_ITEM_USE
            ? (view.restartPrice ?? null)
            : (view.prices[name] ?? null),
        note: base || name === RESTART_ITEM_USE ? "as solved" : undefined,
      };
    });
    rows.sort((a, b) => (b.price ?? 0) * b.n - (a.price ?? 0) * a.n || b.n - a.n);
    // Today's prices against the solve's on the same uses (the solve's cost scaled by that ratio).
    const today = rows.reduce((a, r) => a + (r.price ?? r.then ?? 0) * r.n, 0);
    const then = rows.reduce((a, r) => a + (r.then ?? r.price ?? 0) * r.n, 0);
    const ratio = then > 0 ? today / then : 1;
    const unpricedToday = rows.filter((r) => r.price == null).map((r) => r.name);
    return { rows, ratio, unpricedToday };
  }, [check, view, prices]);
  // An anointed amulet: the solve's cost + its three emotions at today's prices (instilled after the craft).
  const anoint = view?.anoint && pool ? (pool.anoints?.find((a) => a.name === view.anoint) ?? null) : null;
  const anointDiv = anoint ? anointCost(anoint, prices) : null;
  const cost = info.total != null && anoint && anointDiv != null ? info.total + anointDiv : info.total;
  const startCheck = (): { text: string; focus: PriceFocus | null } | null => {
    if (!view) return null;
    if (view.fromItem && view.startText) return { text: view.startText, focus: null };
    if (!pool) return null;
    const b = baseOf(view, pool);
    if (!b) return null;
    const it = newItem(pool, b, view.ilvl, mulberry32(1), view.granted);
    const nb = notablePicks(pool, b, view.notables).filter((n): n is string => !!n);
    if (it.notables) nb.length ? (it.notables = nb) : delete it.notables;
    return b
      ? {
          text: itemText(it),
          focus: {
            keep: [...grantedKeep(b, view.granted), ...notablesKeep(pool, b, nb)],
            anyOf: [],
            base: b.name,
            rarity: "normal",
            ilvl: view.ilvl,
            fractured: false,
            note: `${info.name}: a new ${b.name}${view.granted ? ` granting ${grantedName(view.granted)}` : ""} (normal, item level ${view.ilvl} or more)`,
          },
        }
      : null;
  };
  const goal = view ? goalGroups(view.targets) : [];
  // A pasted starting item read back for its card (the same reading the Solver uses); a new base otherwise.
  const startItem = useMemo(() => {
    if (!view?.fromItem || !view.startText || !pool) return null;
    const b = baseOf(view, pool);
    if (!b) return null;
    const r = readItem(view.startText, pool, b, view.ilvl);
    return "item" in r ? r.item : null;
  }, [view, pool]);
  const today = uses && cost != null && Math.abs(uses.ratio - 1) > 0.02 ? cost * uses.ratio : null;
  return (
    <div className="rc-body">
      <div className="rc-head">
        {renaming != null ? (
          <form
            className="row rc-rename"
            onSubmit={(e) => {
              e.preventDefault();
              doRename();
            }}
          >
            <input
              className="rc-rename-name"
              autoFocus
              value={renaming}
              onChange={(e) => (setRenaming(e.target.value), setRenameErr(null))}
              onKeyDown={(e) => e.key === "Escape" && setRenaming(null)}
              aria-label="New name"
            />
            <button type="submit" className="primary" disabled={!renaming.trim()}>
              Rename
            </button>
            <button type="button" className="linkbtn" onClick={() => (setRenaming(null), setRenameErr(null))}>
              cancel
            </button>
            {renameErr && <span className="qp-err">{renameErr}</span>}
          </form>
        ) : (
          <h2 className="rc-title">
            {displaySolveName(info.name)}{" "}
            <button className="linkbtn rc-rename-btn" onClick={() => setRenaming(displaySolveName(info.name))}>
              rename
            </button>
          </h2>
        )}
        <div
          className="muted small-label"
          title={`${info.states.toLocaleString("en")} item states, ${(info.bytes / 1e6).toFixed(info.bytes < 1e7 ? 1 : 0)} MB on disk`}
        >
          Your solve, saved {ageOf(info.saved)} at that day's prices
        </div>
      </div>
      {err && <div className="error">{err}</div>}
      <Answer
        cost={cost}
        costTitle="The solve's expected spend from a new base, every base bought included (at the prices it was solved at): the break-even sale price"
        sales={sell}
        salesTitle="What one finished item sells for: type it under the answer"
        profit={sell != null && cost != null ? sell - cost : null}
        profitTitle="Your sale price less the cost per finished item"
        facts={
          <>
            <span>from a new base, bases included</span>
            {anoint && (
              <span>
                {anointDiv != null
                  ? `anointing ${anoint.name} ${fmtPrice(anointDiv)} div included`
                  : `anointing ${anoint.name} not included (emotions unpriced)`}
              </span>
            )}
          </>
        }
        actions={
          <>
            <button
              className="primary"
              onClick={() => onCraft(info.name)}
              title="Craft it in the emulator, with the next move shown and done for you"
            >
              Craft it in the emulator
            </button>
            <button
              onClick={() => onOpenPlan(info.name)}
              title="Its steps, milestones and bricks on the Solver view (re-solve at today's prices there)"
            >
              Open in the Solver
            </button>
          </>
        }
        aside={
          view && (
            <div className="rc-aside">
              <div className="cr-label">The solve</div>
              <ul className="rc-steps rc-facts">
                <li title="A different price changes the solve: open it in the Solver and re-solve">
                  Starts from {view.fromItem ? "your pasted item" : `a new ${view.base ?? "base"}`} at{" "}
                  <b>{fmtPrice(view.basePrice)} div</b>
                  {view.fromItem && view.restartPrice != null && (
                    <>, starting over buys another at {fmtPrice(view.restartPrice)} div</>
                  )}
                </li>
                {check && (
                  <li>
                    Played {check.runs} times on the emulator when solved:{" "}
                    <b>
                      {fmtPrice(check.mean)} ± {fmtPrice(check.se)} div
                    </b>
                  </li>
                )}
                {today != null && (
                  <li title="The emulator's uses priced today against at the solve's prices">
                    At today's prices about <b>{fmtPrice(today)} div</b> ({uses!.ratio > 1 ? "+" : ""}
                    {Math.round((uses!.ratio - 1) * 100)}%): open it in the Solver and re-solve
                  </li>
                )}
                {meta && !check && (
                  <li className="muted">
                    Saved without its emulator check, so what it uses isn't known: open it in the Solver and re-solve.
                  </li>
                )}
              </ul>
              {check?.costs?.length ? <BudgetChanceView play={check} fromItem={!!view.fromItem} /> : null}
            </div>
          )
        }
      />

      <div className="row rc-settings">
        <label
          className="numin"
          title="What one finished item sells for: type it, or Check price fills the cheapest listing"
        >
          Finished item sells for
          <input type="number" min={0} placeholder="–" value={sellText} onChange={(e) => setSell(e.target.value)} /> div
        </label>
        {view && pool && (
          <QuickPrice
            league={league}
            primary={false}
            what="the finished item"
            get={() => finishedCheck(view, pool)}
            onPrice={(v) => setSell(String(v))}
            kept={keptCheck(info.name)}
            onResult={(o) => prefs.setJson(checkKey(info.name), { out: o, at: Math.floor(Date.now() / 1000) })}
          />
        )}
      </div>

      {view && (
        <div className="rc-cols rc-pair">
          <div className="rc-col">
            <div className="rc-start rc-section">
              <div className="cr-label">Starting item</div>
              {startItem ? (
                <CraftItemCard
                  item={startItem}
                  size="compact"
                  className="ic-fit"
                  meta={`your pasted item · item level ${startItem.ilvl}`}
                />
              ) : (
                <ItemCard
                  size="compact"
                  className="ic-fit"
                  rarity="normal"
                  base={view.base ?? "A new base"}
                  meta={`a new base · item level ${view.ilvl}+`}
                  copy={() => startCheck()?.text}
                >
                  {view.granted && (
                    <CardSection kind="skill">
                      <CardLine>Grants Skill: {grantedName(view.granted)}</CardLine>
                    </CardSection>
                  )}
                  {view.notables?.some((n) => n) && (
                    <CardSection kind="enchant">
                      {view.notables
                        .filter((n) => n)
                        .map((n) => (
                          <CardLine key={n}>{anointLine(n)}</CardLine>
                        ))}
                    </CardSection>
                  )}
                  <CardSection>
                    <CardLine kind="placeholder">No mods</CardLine>
                  </CardSection>
                </ItemCard>
              )}
              <div className="cr-row">
                <CheckPrice
                  what={view.fromItem ? "your starting item" : "a new base"}
                  get={startCheck}
                  onPriceCheck={onPriceCheck}
                  onSite={onSite}
                />
              </div>
            </div>
            {uses && (
              <div className="rc-section">
                <UsesTable
                  rows={uses.rows}
                  liquidity={liquidity}
                  per="Per finished item"
                  totalTitle={`The solve played ${check!.runs} times on the emulator when it was solved (${check!.finished} finished), priced today${uses.unpricedToday.length ? `; at the solve's prices where today's are missing (${uses.unpricedToday.join(", ")})` : ""}`}
                />
              </div>
            )}
          </div>
          <div className="rc-col">
            <div className="rc-section">
              <div className="cr-label">What it makes</div>
              <ItemCard
                className="rc-goal ic-fit"
                size="compact"
                rarity={view.allow?.magicOnly ? "magic" : "rare"}
                name="Finished item"
                base={view.base ?? "base"}
                meta={`item level ${view.ilvl}+ · each mod at its tier or better`}
                copy={() => (pool ? finishedCheck(view, pool)?.text : null)}
              >
                {(view.anoint || view.notables?.some((n) => n)) && (
                  <CardSection kind="enchant">
                    {(view.notables ?? [])
                      .filter((n) => n)
                      .map((n) => (
                        <CardLine key={n}>{anointLine(n)}</CardLine>
                      ))}
                    {view.anoint && <CardLine>{anointLine(view.anoint)}</CardLine>}
                  </CardSection>
                )}
                <CardSection tags>
                  {goal.map((g, i) =>
                    g.members.length === 1 ? (
                      <CardLine
                        key={i}
                        kind="explicit"
                        tag={`T${g.members[0].maxTier}${g.members[0].maxTier > 1 ? "+" : ""}`}
                        extra={g.members[0].affix}
                      >
                        {g.members[0].text}
                      </CardLine>
                    ) : (
                      <div key={i} className="ic-group">
                        <CardLine kind="note">at least {g.need} of</CardLine>
                        {g.members.map((t, j) => (
                          <CardLine
                            key={j}
                            kind="explicit"
                            tag={`T${t.maxTier}${t.maxTier > 1 ? "+" : ""}`}
                            extra={t.affix}
                          >
                            {t.text}
                          </CardLine>
                        ))}
                      </div>
                    ),
                  )}
                </CardSection>
                {view.quality && (
                  <CardSection kind="property">
                    <CardLine>
                      Quality: <span className="v">{view.quality.min}%</span> ({view.quality.catalyst})
                    </CardLine>
                  </CardSection>
                )}
              </ItemCard>
              {pool && (
                <div className="cr-row">
                  <CheckPrice
                    what="the finished item (every target from its wanted tier's lowest roll; groups as at least N of these)"
                    get={() => finishedCheck(view, pool)}
                    onPriceCheck={onPriceCheck}
                    onSite={onSite}
                  />
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
