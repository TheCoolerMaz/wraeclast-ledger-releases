// Craft tab, "Solve" view: the item you want in, the crafting route out. Pick a base, base type and item level, then the target mods; the solver
// (src/craftPlanner.ts, panel in CraftPlanPanel.tsx) gives the expected cost from a new base, the
// route step by step and the currency used per finished item. "Craft it in the emulator" opens the
// emulator on that base, guided by the solve (CraftGuide).
// Picks are view preferences (localStorage `solver.pool`, `solver.base`, `solver.ilvl`).
// Pasting items (read by src/craftPaste.ts): the item you want → its base type and its mods
// as the targets (each at its tier or better, kept in the targets preference like a pick); the
// item you start from → base type, item level, and the route / emulator runs start from it. Pasted
// texts live only while the app runs (the tab stays mounted); nothing is stored, except in a solve
// the user saves.
// Saved solves (a Save button with a name; craft::saved): listed on the Crafts view;
// opening one here (`openReq`) picks its base, item level and starting item and shows its result and
// emulator check without solving (at the prices it was solved at; "Re-solve at today's prices").
import { Help } from "../../../components/Help";
import { ItemCard, CardSection, CardLine, RARITY_BY_INDEX } from "../../../components/ItemCard";
import { CraftItemCard } from "../Craft";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api } from "../../../api";
import { divPrices, type MarketRow } from "../../../api/market";
import { prefs } from "../../../lib/prefs";
import type { CraftStatus, TradeGoal } from "../../../api/craft";
import { CraftPlanner } from "./CraftPlanPanel";
import type { Liquidity } from "../CraftPremade";
import type { Guide } from "./CraftGuide";
import type { Played } from "./craftCheck";
import type { PriceFocus } from "../recipes/craftRecipes";
import {
  anointOf,
  baseNotables,
  notablePicks as notablePicksOf,
  withNotables,
  grantedName,
  grantedOf,
  grantedSkills,
  itemText,
  limit,
  modLines,
  mulberry32,
  newItem,
  withGranted,
  type BaseGroup,
  type BaseItem,
  type Item,
  type ItemMod,
  type Pool,
  type PoolMod,
} from "../craftSim";
import { NotablePicks } from "../AnointPicker";
import { BaseSelect, TypeSelect } from "../BaseTypeSelect";
import { findBase, readItem, targetsOf, type ReadItem } from "../craftPaste";
import type { SavedOpen, Target } from "./craftPlanner";
import type { PlanReq } from "../recipes/recipeGoal";

export function Solver({
  league,
  refreshKey = 0,
  onPriceCheck,
  onCraft,
  openReq,
  planReq,
  liquidity,
}: {
  league: string;
  /** Bumped after each sync (prices re-read). */
  refreshKey?: number;
  onPriceCheck: (text: string, focus?: PriceFocus | null) => void;
  /** "Craft it in the emulator": the emulator guided by this solve. */
  onCraft: (g: Guide) => void;
  /** A saved solve to open (from the Crafts view), once per `n`. */
  openReq?: { name: string; n: number } | null;
  /** A recipe to solve (the Crafts view's "Solve it in the Solver"), once per `n`. */
  planReq?: PlanReq | null;
  /** Thin / fast-moving prices, flagged in the currency table. */
  liquidity?: Map<string, Liquidity>;
}) {
  const [status, setStatus] = useState<CraftStatus | null>(null);
  const [groups, setGroups] = useState<BaseGroup[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [poolId, setPoolId] = useState(() => prefs.getStr("solver.pool") ?? "");
  const [baseName, setBaseName] = useState(() => prefs.getStr("solver.base") ?? "");
  const [ilvl, setIlvl] = useState(() => prefs.get("solver.ilvl", 82));
  const [pool, setPool] = useState<Pool | null>(null);
  const [prices, setPrices] = useState<Map<string, number>>(new Map());
  const [wantText, setWantText] = useState("");
  // Hosts in the left column for the panel's goal block and its costs / options / Solve.
  const [goalHost, setGoalHost] = useState<HTMLDivElement | null>(null);
  const [optionsHost, setOptionsHost] = useState<HTMLDivElement | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [startText, setStartText] = useState("");
  // A pasted wanted item's mods, until the panel takes them as its targets.
  const [incoming, setIncoming] = useState<Target[] | null>(null);
  // A pasted wanted amulet's anointment, handed to the panel with its targets.
  const [incomingAnoint, setIncomingAnoint] = useState<string | null>(null);
  const taken = useCallback(() => setIncoming(null), []);
  const [opened, setOpened] = useState<SavedOpen<Played> | null>(null);
  const [savedErr, setSavedErr] = useState<string | null>(null);
  const openedTaken = useCallback(() => setOpened(null), []);
  const seenReq = useRef(0);
  useEffect(() => {
    if (!openReq || openReq.n === seenReq.current) return;
    seenReq.current = openReq.n;
    setSavedErr(null);
    api
      .craftSolveOpen(openReq.name)
      .then((o) => {
        const v = o.view;
        setPoolId(v.poolId);
        if (v.base) setBaseName(v.base);
        setIlvl(v.ilvl);
        setStartText(v.startText ?? "");
        setGrantedPick(v.granted ?? null);
        // The [base] effect re-reads the pick from the pref once the base settles: write it first, or
        // it resets the solve's skill (and with it the base price and the saved result).
        if (v.base) prefs.setStr(`solver.granted.${v.base}`, v.granted ?? "");
        setNotablePicks(v.notables ?? []);
        if (v.base) prefs.setJson(`solver.notables.${v.base}`, v.notables ?? []);
        setOpened(o);
      })
      .catch((e) => setSavedErr(String(e)));
  }, [openReq]);
  // A recipe planned: its base, item level and starting item here, its targets and prices to the panel
  // (which solves at once).
  const seenPlan = useRef(0);
  const [panelPlan, setPanelPlan] = useState<PlanReq | null>(null);
  useEffect(() => {
    if (!planReq || planReq.n === seenPlan.current) return;
    seenPlan.current = planReq.n;
    setPoolId(planReq.poolId);
    setBaseName(planReq.base);
    setIlvl(planReq.ilvl);
    setWantText("");
    setStartText(planReq.startText);
    setIncoming(planReq.targets);
    setPanelPlan(planReq);
  }, [planReq]);

  useEffect(() => {
    (async () => {
      const st = await api.craftStatus();
      setStatus(st);
      if (st.present) setGroups(await api.craftBases());
    })().catch((e) => setErr(String(e)));
  }, []);
  useEffect(() => {
    if (!league) return;
    let live = true;
    api
      .market(league, "Divine Orb")
      .then((rows: MarketRow[]) => live && setPrices(divPrices(rows)))
      .catch(() => live && setPrices(new Map()));
    return () => {
      live = false;
    };
  }, [league, refreshKey]);
  useEffect(() => {
    if (!groups) return;
    const known = groups.some((g) => g.bases.some((b) => b.id === poolId));
    const id = known ? poolId : groups[0]?.bases[0]?.id;
    if (!id) return;
    if (id !== poolId) setPoolId(id);
    let live = true;
    api.craftPool(id).then(
      (p) => live && setPool(p),
      (e) => live && setErr(String(e)),
    );
    return () => {
      live = false;
    };
  }, [groups, poolId]);
  useEffect(() => {
    if (poolId) prefs.setStr("solver.pool", poolId);
  }, [poolId]);
  useEffect(() => prefs.set("solver.ilvl", ilvl), [ilvl]);
  const base = useMemo(() => {
    if (!pool || pool.base.id !== poolId) return null;
    const items = pool.base.items;
    return items.find((i) => i.name === baseName) ?? [...items].sort((a, b) => b.drop_level - a.drop_level)[0] ?? null;
  }, [pool, poolId, baseName]);
  useEffect(() => {
    if (base) prefs.setStr("solver.base", base.name);
  }, [base]);
  // The skill the base grants where it grants one of a list (Lament / Portent / Absent Amulets): fixed
  // on the item, so not part of the solve, but the base, the finished item and every stage are priced
  // with it (on an Absent Amulet it changes the price a lot). Picked per base
  // (pref solver.granted.<base>, "" = any); a starting item's own line wins.
  const grantOpts = useMemo(() => (base ? grantedSkills(base) : []), [base]);
  const [grantedPick, setGrantedPick] = useState<string | null>(null);
  useEffect(() => {
    if (base) setGrantedPick(prefs.getStr(`solver.granted.${base.name}`) || null);
  }, [base]);
  // A Twisted / Distorted Amulet's two notables (it drops with them at random): the same
  // treatment, picked per base (pref solver.notables.<base>, JSON, "" = any); a starting item's own win.
  const notableN = baseNotables(base);
  const [notablePicks, setNotablePicks] = useState<string[]>([]);
  useEffect(() => {
    if (!base) return;
    setNotablePicks(prefs.getJson<string[]>(`solver.notables.${base.name}`, []));
  }, [base]);

  // A pasted item: its base type picks the pool and base (the starting item's wins), the starting
  // item sets the item level (the wanted one only when there's no starting item).
  const takePaste = (which: "want" | "start", text: string) => {
    (which === "want" ? setWantText : setStartText)(text);
    if (which === "want" && text.trim()) (setGoalText(""), setGoal(null));
    if (!text.trim() || !groups) return;
    const f = findBase(text, groups);
    if ("error" in f) return;
    if (f.poolId !== poolId) setPoolId(f.poolId);
    if (which === "start" || !startText.trim()) setBaseName(f.baseName);
    if (f.ilvl && (which === "start" || !startText.trim())) setIlvl(f.ilvl);
  };
  const readOf = (text: string): ReadItem | { error: string } | null => {
    if (!text.trim() || !groups || !pool || pool.base.id !== poolId) return null;
    const f = findBase(text, groups);
    if ("error" in f) return f;
    if (f.poolId !== pool.base.id)
      return { error: `That's a ${f.baseName}: pick its type (or paste it again) to use it here.` };
    const b = pool.base.items.find((i) => i.name === f.baseName);
    return b ? readItem(text, pool, b, ilvl) : { error: `${f.baseName} isn't in this pool.` };
  };
  const wantRead = useMemo(() => readOf(wantText), [wantText, groups, pool, poolId, ilvl]); // eslint-disable-line react-hooks/exhaustive-deps
  const startRead = useMemo(() => readOf(startText), [startText, groups, pool, poolId, ilvl]); // eslint-disable-line react-hooks/exhaustive-deps
  // The wanted item's mods become the targets once per pasted text (later edits in the panel stay).
  const applied = useRef("");
  useEffect(() => {
    if (!wantRead || !("item" in wantRead) || !pool) return;
    const sig = `${pool.base.id}\n${wantText}`;
    if (applied.current === sig) return;
    applied.current = sig;
    setIncomingAnoint(wantRead.item.anoint ?? null);
    setIncoming(targetsOf(wantRead.item));
  }, [wantRead, pool, wantText]);
  const startGranted =
    base && grantOpts.length
      ? (startText
          .split(/\r?\n/)
          .map((l) => grantedOf(base, l.trim()))
          .find((g) => g) ?? null)
      : null;
  const granted = grantOpts.length
    ? (startGranted ?? (grantedPick && grantOpts.includes(grantedPick) ? grantedPick : null))
    : null;
  const pickGranted = (g: string | null) => {
    setGrantedPick(g);
    if (base) prefs.setStr(`solver.granted.${base.name}`, g ?? "");
    // The starting item's line follows (it's the same item with the other skill).
    if (g && startGranted)
      setStartText(
        startText.replace(/^(\s*)Grants Skill:.*?(\s*\(implicit\))?\s*$/m, (_, a, m) => `${a}${g}${m ?? ""}`),
      );
  };
  // A pasted wanted item's granted skill is the pick (once per pasted text, like its targets).
  const grantedApplied = useRef("");
  useEffect(() => {
    if (!base || !grantOpts.length || !wantText.trim() || grantedApplied.current === wantText) return;
    grantedApplied.current = wantText;
    const g = wantText
      .split(/\r?\n/)
      .map((l) => grantedOf(base, l.trim()))
      .find((x) => x);
    if (g) (setGrantedPick(g), prefs.setStr(`solver.granted.${base.name}`, g));
  }, [base, grantOpts, wantText]);
  // The notables named in a pasted text (lines the pool knows), in order.
  const allocIn = (text: string) =>
    pool && notableN
      ? text
          .split(/\r?\n/)
          .map((l) => anointOf(pool, l))
          .filter((n): n is string => !!n)
      : [];
  const startNotables = allocIn(startText).slice(0, notableN);
  const notables: (string | null)[] =
    pool && notableN
      ? startNotables.length >= notableN
        ? startNotables
        : notablePicksOf(pool, base, notablePicks)
      : [];
  const pickNotable = (i: number, n: string) => {
    const next = Array.from({ length: notableN }, (_, j) => (j === i ? n : (notables[j] ?? "")));
    setNotablePicks(next);
    if (base) prefs.setJson(`solver.notables.${base.name}`, next);
  };
  // A pasted wanted item's notables are the picks (once per pasted text, like its targets).
  const notablesApplied = useRef("");
  useEffect(() => {
    if (!base || !notableN || !wantText.trim() || notablesApplied.current === wantText) return;
    notablesApplied.current = wantText;
    const w = allocIn(wantText).slice(0, notableN);
    if (w.length) (setNotablePicks(w), prefs.setJson(`solver.notables.${base.name}`, w));
  }, [base, notableN, wantText]); // eslint-disable-line react-hooks/exhaustive-deps
  const rawStart = startRead && "item" in startRead ? startRead.item : null;
  const startItem0 = rawStart && granted && !startGranted ? withGranted(rawStart, granted) : rawStart;
  const startItem =
    startItem0 && pool && startNotables.length < notableN ? withNotables(pool, startItem0, notables) : startItem0;

  // A trade search as the goal (craft::trade_goal): its base type picks the pool and base, its item
  // level the item level (unless a starting item has one), its stat filters become the targets once
  // the pool is loaded. A pasted wanted item is cleared: one goal at a time.
  const [goalText, setGoalText] = useState("");
  const [goal, setGoal] = useState<TradeGoal | { error: string } | null>(null);
  const [goalPending, setGoalPending] = useState<TradeGoal | null>(null);
  const takeGoal = (text: string) => {
    setGoalText(text);
    if (!text.trim()) return setGoal(null);
    api.craftTradeGoal(text, poolId || null).then(
      (g) => {
        setGoal(g);
        setWantText("");
        if (g.poolId !== poolId) setPoolId(g.poolId);
        if (g.base) setBaseName(g.base);
        else if (g.poolId !== poolId) setBaseName("");
        if (g.ilvl && !startText.trim()) setIlvl(g.ilvl);
        if (g.granted && g.base) (setGrantedPick(g.granted), prefs.setStr(`solver.granted.${g.base}`, g.granted));
        setGoalPending(g);
      },
      (e) => setGoal({ error: String(e) }),
    );
  };
  useEffect(() => {
    if (!goalPending || !pool || pool.base.id !== goalPending.poolId) return;
    setIncoming(goalPending.targets);
    setGoalPending(null);
  }, [goalPending, pool]);

  // An imported goal (a pasted item, a trade search) stays visible: its box opens.
  useEffect(() => {
    if (wantText.trim() || goalText.trim()) setImportOpen(true);
  }, [wantText, goalText]);

  if (err)
    return (
      <main className="solver-empty">
        <div className="error">{err}</div>
      </main>
    );
  if (status && !status.present)
    return (
      <main className="solver-empty">
        <div className="empty">
          The solver uses the crafting data (poe2db's mod pools): download it on the Craft tab first.
        </div>
      </main>
    );
  if (!groups || !pool || pool.base.id !== poolId) return <main className="solver-empty muted">Loading…</main>;

  return (
    <main className="solver">
      <section className="solver-left">
        {/* The setup top to bottom, in the order it's decided: the item you want
            (base, then its mods: the panel's goal block renders into goalHost), what it starts from, what a
            new base costs (the panel's costs, options and Solve render into optionsHost). */}
        <div className="sv-step">
          <div className="sv-step-head">
            <span className="sv-n">1</span>Item you want
          </div>
          <div className="fields">
            <label className="field">
              <span className="field-label">Type</span>
              <TypeSelect groups={groups} poolId={poolId} onPick={(id) => (setPoolId(id), setBaseName(""))} />
            </label>
            <label className="field">
              <span className="field-label">Base</span>
              <BaseSelect
                groups={groups}
                poolId={poolId}
                items={pool.base.items}
                value={base?.name ?? ""}
                order="desc"
                onPick={(id, name) => (setPoolId(id), setBaseName(name))}
              />
            </label>
            {grantOpts.length > 0 && (
              <label
                className="field"
                title="Which skill this base grants. It doesn't change the craft, only the prices."
              >
                <span className="field-label">Grants</span>
                <select value={granted ?? ""} onChange={(e) => pickGranted(e.target.value || null)}>
                  <option value="">any skill (not priced by it)</option>
                  {grantOpts.map((g) => (
                    <option key={g} value={g}>
                      {grantedName(g)}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {notableN > 0 && pool?.anoints?.length ? (
              <div
                className="field"
                title="This base comes with two random notables. They don't change the craft, only the prices (blank = any)."
              >
                <span className="field-label">Allocates</span>
                <NotablePicks anoints={pool.anoints} values={notables} onPick={pickNotable} allowAny />
              </div>
            ) : null}
            <label className="field">
              <span className="field-label">Item level</span>
              <input
                type="number"
                min={1}
                max={100}
                value={ilvl}
                onChange={(e) => setIlvl(Math.max(1, Math.min(100, Number(e.target.value) || 1)))}
                style={{ width: 72 }}
              />
            </label>
          </div>
          <div ref={setGoalHost} />
          <details
            className="sv-import"
            open={importOpen}
            onToggle={(e) => setImportOpen((e.currentTarget as HTMLDetailsElement).open)}
          >
            <summary>Import the goal from an item or a trade search</summary>
            <PasteBox
              label="The item you want"
              hint="Copy the item in game with Ctrl+Alt+C (or a listing, or the Craft tab's text) and paste it: its base type and mods become the targets, each at its tier or better."
              text={wantText}
              read={wantRead}
              onText={(t) => takePaste("want", t)}
            />
            <TradeGoalBox text={goalText} goal={goal} onText={takeGoal} />
            <Help id="solver.goal" summary="How to set the goal">
              Pick the mods you want and the tier each needs; the solver works out the cheapest way to get there when
              you choose the best move after every roll, and the route it takes. When only some of them are needed ("any
              2 of these 3 resistances"), press "Need only some of these…" under the mods, or set a mod's "Needed" to a
              group, then pick how many of the group the item needs.
            </Help>
          </details>
        </div>
        <div className="sv-step">
          <div className="sv-step-head">
            <span className="sv-n">2</span>What it starts from
          </div>
          {base && (
            <StartFrom
              pool={pool}
              base={base}
              ilvl={ilvl}
              granted={granted}
              text={startText}
              read={startRead}
              onText={(t) => takePaste("start", t)}
            />
          )}
        </div>
        <div className="sv-step sv-step-last">
          <div className="sv-step-head">
            <span className="sv-n">3</span>What a new base costs
          </div>
          <div ref={setOptionsHost} />
        </div>
        {savedErr && <div className="error">{savedErr}</div>}
      </section>
      <section className="solver-right">
        <CraftPlanner
          key={`${poolId}|${ilvl}`}
          liquidity={liquidity}
          incomingTargets={incoming}
          incomingAnoint={incomingAnoint}
          onTargetsTaken={taken}
          incomingPlan={
            panelPlan && panelPlan.poolId === poolId
              ? {
                  n: panelPlan.n,
                  poolId: panelPlan.poolId,
                  basePrice: panelPlan.basePrice,
                  restartPrice: panelPlan.restartPrice,
                  recipe: panelPlan.recipe,
                  quality: panelPlan.quality,
                  targets: panelPlan.targets,
                }
              : null
          }
          pool={pool}
          base={base}
          ilvl={ilvl}
          item={startItem}
          opened={opened}
          onOpenedTaken={openedTaken}
          startText={startText}
          granted={granted}
          notables={notables}
          goalHost={goalHost}
          optionsHost={optionsHost}
          prices={prices}
          league={league}
          onPriceCheck={onPriceCheck}
          onCraft={onCraft}
        />
      </section>
    </main>
  );
}

/** A paste box and what was read from it: the mods with side and tier, lines not read, notes. */
function PasteBox({
  label,
  hint,
  text,
  read,
  onText,
}: {
  label: string;
  hint: string;
  text: string;
  read: ReadItem | { error: string } | null;
  onText: (t: string) => void;
}) {
  return (
    <div className="sv-paste">
      <div className="cr-row">
        <b>{label}</b>
        {text && (
          <button className="linkbtn" onClick={() => onText("")}>
            clear
          </button>
        )}
      </div>
      <textarea
        className="rc-paste"
        rows={text ? 3 : 2}
        placeholder={hint}
        value={text}
        onChange={(e) => onText(e.target.value)}
        spellCheck={false}
      />
      {read && "error" in read && <div className="error">{read.error}</div>}
      {read && "item" in read && (
        <div className="small-label">
          <CraftItemCard
            item={read.item}
            size="compact"
            meta={[
              "read from your text",
              `item level ${read.item.ilvl}`,
              read.item.corrupted ? "corrupted" : null,
              read.item.sanctified ? "sanctified" : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          />
          {read.unmatched.map((l) => (
            <div key={l} className="muted" title="No mod this base can roll reads as this line: it's left off">
              not read: {l}
            </div>
          ))}
          {read.notes.map((n) => (
            <div key={n} className="muted">
              {n}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** A trade search as the goal: the link or its JSON, what each stat filter became, what's left out. */
function TradeGoalBox({
  text,
  goal,
  onText,
}: {
  text: string;
  goal: TradeGoal | { error: string } | null;
  onText: (t: string) => void;
}) {
  const hint = "Paste a trade search link: its base and mods become your targets";
  const url = /^https?:\/\//.test(text.trim()) ? text.trim() : null;
  return (
    <div className="sv-paste sv-goalbox">
      <div className="cr-row">
        <b>Or a trade search</b>
        {url && goal && !("error" in goal) && (
          <button
            className="linkbtn"
            onClick={() => openUrl(url).catch(() => {})}
            title="Open the search in your browser, to see what such items sell for"
          >
            open it ↗
          </button>
        )}
        {text && (
          <button className="linkbtn" onClick={() => onText("")}>
            clear
          </button>
        )}
      </div>
      <textarea
        className="rc-paste"
        rows={text ? 3 : 2}
        placeholder={hint}
        value={text}
        onChange={(e) => onText(e.target.value)}
        spellCheck={false}
      />
      {goal && "error" in goal && <div className="error">{goal.error}</div>}
      {goal && !("error" in goal) && (
        <div className="small-label sv-goal">
          <div className="muted">
            {goal.base ?? "No base type named"}
            {goal.ilvl ? `, item level ${goal.ilvl}+` : ""}: {goal.targets.length} target
            {goal.targets.length === 1 ? "" : "s"}
          </div>
          {goal.read.map((r, i) => (
            <div key={i} className={r.used ? "" : "muted"} title={r.became}>
              {r.used ? "✓" : "–"} {r.filter}
              <span className="muted"> → {r.became}</span>
            </div>
          ))}
          {goal.leftOut.length > 0 && <div className="muted">Not part of the goal: {goal.leftOut.join(" · ")}</div>}
          {goal.notes.map((n) => (
            <div key={n} className="muted">
              {n}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** What the craft starts from: a new base, or an item you have (some crafts start from a base with a
 * specific mod, like + skills), built
 * here mod by mod (each at its tier's lowest roll, fractured or not) or pasted. Both end as item text
 * (`text`, the same path as a paste), so the solve, the route, the emulator runs, starting over on
 * another one and saved solves treat them alike. */
function StartFrom({
  pool,
  base,
  ilvl,
  granted,
  text,
  read,
  onText,
}: {
  pool: Pool;
  base: BaseItem;
  ilvl: number;
  granted: string | null;
  text: string;
  read: ReadItem | { error: string } | null;
  onText: (t: string) => void;
}) {
  const [mode, setMode] = useState<"new" | "item">(text.trim() ? "item" : "new");
  useEffect(() => {
    if (text.trim()) setMode("item");
  }, [text]);
  const [pick, setPick] = useState("");
  const [tier, setTier] = useState(1);
  const [fractured, setFractured] = useState(true);
  const [rarity, setRarity] = useState<1 | 2>(2);
  const item = read && "item" in read ? read.item : null;
  // Mods this base can roll at this item level, one row per (side, text), and their tiers.
  const options = useMemo(() => {
    const by = new Map<string, PoolMod[]>();
    for (const m of pool.mods) {
      if ((m.affix !== "prefix" && m.affix !== "suffix") || m.level > ilvl) continue;
      const k = `${m.affix}|${m.text}`;
      by.set(k, [...(by.get(k) ?? []), m]);
    }
    return [...by.entries()]
      .map(([k, ts]) => ({
        k,
        affix: ts[0].affix as "prefix" | "suffix",
        text: ts[0].text,
        tiers: ts.sort((a, b) => a.tier - b.tier),
      }))
      .sort((a, b) => a.affix.localeCompare(b.affix) || a.text.localeCompare(b.text));
  }, [pool, ilvl]);
  const opt = options.find((o) => o.k === pick);
  const tierMod = opt ? (opt.tiers.find((t) => t.tier >= tier) ?? opt.tiers[opt.tiers.length - 1]) : null;
  // A new base built here carries no granted skill or notables unless picked: `newItem` rolls them at
  // random, and the item's text is read back as the pick, so a random roll would become the pick.
  const bare = (it: Item): Item => {
    const out: Item = granted
      ? it
      : { ...it, implicits: it.implicits.filter((m) => !m.text.startsWith("Grants Skill:")) };
    if (out.notables) delete out.notables;
    return out;
  };
  const start = (): Item =>
    item ? withGranted(item, granted) : bare(newItem(pool, base, ilvl, mulberry32(1), granted));
  const write = (it: Item) => onText(it.mods.length || it.rarity > 0 ? itemText(it) : "");
  const modOf = (m: PoolMod, fr: boolean): ItemMod => ({
    ...(m.adds?.length ? { adds: m.adds } : {}),
    id: m.id,
    text: m.text,
    affix: m.affix as "prefix" | "suffix",
    families: m.families,
    tags: m.tags,
    level: m.level,
    tier: m.tier,
    ranges: m.ranges,
    rolls: m.ranges.map(() => 0),
    ...(fr ? { fractured: true } : {}),
  });
  // Why the picked mod can't go on (the same group already there, or no room on its side).
  const cur = start();
  const withRarity: Item = { ...cur, rarity: cur.rarity === 0 ? rarity : cur.rarity };
  const blocked = !tierMod
    ? null
    : cur.mods.some((m) => m.families.some((f) => tierMod.families.includes(f)))
      ? "It already has a mod of that group."
      : cur.mods.filter((m) => m.affix === tierMod.affix).length >=
          limit({ ...withRarity, rarity: 2 }, tierMod.affix as "prefix" | "suffix")
        ? `No room for another ${tierMod.affix}.`
        : null;
  const add = () => {
    if (!tierMod || blocked) return;
    const it = start();
    const mods = [...it.mods, modOf(tierMod, fractured)];
    // A magic item that would go over its limits becomes rare.
    let r: 0 | 1 | 2 = it.rarity === 0 ? rarity : it.rarity;
    if (
      r === 1 &&
      (["prefix", "suffix"] as const).some(
        (s) => mods.filter((m) => m.affix === s).length > limit({ ...it, rarity: 1 }, s),
      )
    )
      r = 2;
    write({ ...it, rarity: r, mods });
    setPick("");
  };
  const remove = (i: number) => item && write({ ...item, mods: item.mods.filter((_, j) => j !== i) });
  const toggleFr = (i: number) =>
    item &&
    write({ ...item, mods: item.mods.map((m, j) => (j === i ? { ...m, fractured: !m.fractured || undefined } : m)) });
  const setItemRarity = (r: 1 | 2) => {
    setRarity(r);
    if (item && item.rarity > 0) write({ ...item, rarity: r });
  };
  const magicFits =
    !item ||
    (["prefix", "suffix"] as const).every(
      (s) => item.mods.filter((m) => m.affix === s).length <= limit({ ...item, rarity: 1 }, s),
    );
  return (
    <div className="sv-start">
      <div className="seg">
        <button
          className={mode === "new" ? "on" : ""}
          onClick={() => (setMode("new"), onText(""))}
          title="A plain normal base off the market"
        >
          A new base
        </button>
        <button
          className={mode === "item" ? "on" : ""}
          onClick={() => setMode("item")}
          title="An item that already has mods (e.g. a bought base with a fractured mod)"
        >
          An item with mods
        </button>
      </div>
      {mode === "new" && (
        <ItemCard
          size="compact"
          rarity="normal"
          base={base.name}
          meta={`a new base · item level ${ilvl}`}
          copy={() => itemText(start())}
        >
          {granted && (
            <CardSection kind="skill">
              <CardLine>Grants Skill: {grantedName(granted)}</CardLine>
            </CardSection>
          )}
          <CardSection>
            <CardLine kind="placeholder">No mods</CardLine>
          </CardSection>
        </ItemCard>
      )}
      {mode === "item" && (
        <>
          {read && "error" in read && <div className="error">{read.error}</div>}
          <div className="sv-start-item">
            {item && item.rarity > 0 && (
              <div className="cr-row">
                <span className="seg small">
                  <button
                    className={item.rarity === 1 ? "on" : ""}
                    disabled={!magicFits}
                    onClick={() => setItemRarity(1)}
                    title={magicFits ? "Magic" : "Too many mods for a magic item"}
                  >
                    magic
                  </button>
                  <button className={item.rarity === 2 ? "on" : ""} onClick={() => setItemRarity(2)}>
                    rare
                  </button>
                </span>
              </div>
            )}
            <ItemCard
              size="compact"
              rarity={RARITY_BY_INDEX[item?.rarity ?? 0]}
              base={item?.baseName ?? base.name}
              meta={`item level ${item?.ilvl ?? ilvl}`}
              copy={() => itemText(start())}
            >
              <CardSection tags>
                {(!item || !item.mods.length) && (
                  <CardLine kind="placeholder">No mods yet: add the ones it starts with</CardLine>
                )}
                {item?.mods.map((m, i) => (
                  <CardLine
                    key={i}
                    kind={m.fractured ? "fractured" : m.desecrated ? "desecrated" : m.essence ? "crafted" : "explicit"}
                    tag={`${m.affix === "prefix" ? "P" : "S"}${m.tier}`}
                    title={
                      [m.desecrated ? "desecrated" : null, m.essence ? `from ${m.essence}` : null]
                        .filter(Boolean)
                        .join(", ") || undefined
                    }
                    extra={
                      <>
                        <label className="check" title="Fractured: no currency can remove or change it">
                          <input type="checkbox" checked={!!m.fractured} onChange={() => toggleFr(i)} /> fractured
                        </label>
                        <button className="linkbtn" onClick={() => remove(i)} title="Take this mod off">
                          ×
                        </button>
                      </>
                    }
                  >
                    {modLines(m).join(", ")}
                  </CardLine>
                ))}
              </CardSection>
            </ItemCard>
            {read &&
              "item" in read &&
              read.unmatched.map((l) => (
                <div
                  key={l}
                  className="muted small-label"
                  title="No mod this base can roll reads as this line: it's left off"
                >
                  not read: {l}
                </div>
              ))}
            {read &&
              "item" in read &&
              read.notes.map((n) => (
                <div key={n} className="muted small-label">
                  {n}
                </div>
              ))}
          </div>
          <div className="sv-start-add">
            <select value={pick} onChange={(e) => (setPick(e.target.value), setTier(1))}>
              <option value="">Add a mod it starts with…</option>
              {(["prefix", "suffix"] as const).map((side) => (
                <optgroup key={side} label={side === "prefix" ? "Prefixes" : "Suffixes"}>
                  {options
                    .filter((o) => o.affix === side)
                    .map((o) => (
                      <option key={o.k} value={o.k}>
                        {o.text}
                      </option>
                    ))}
                </optgroup>
              ))}
            </select>
            {opt && (
              <div className="cr-row">
                <select
                  value={tierMod?.tier ?? 1}
                  onChange={(e) => setTier(Number(e.target.value))}
                  title="Its tier (lowest roll of it)"
                >
                  {opt.tiers.map((t) => (
                    <option key={t.tier} value={t.tier}>
                      T{t.tier} ({modLines({ text: t.text, ranges: t.ranges, rolls: t.ranges.map(() => 0) }).join(", ")}
                      )
                    </option>
                  ))}
                </select>
                <label className="check" title="Fractured: no currency can remove or change it">
                  <input type="checkbox" checked={fractured} onChange={(e) => setFractured(e.target.checked)} />{" "}
                  fractured
                </label>
                {(!item || item.rarity === 0) && (
                  <span className="seg small">
                    <button className={rarity === 1 ? "on" : ""} onClick={() => setRarity(1)}>
                      magic
                    </button>
                    <button className={rarity === 2 ? "on" : ""} onClick={() => setRarity(2)}>
                      rare
                    </button>
                  </span>
                )}
                <button onClick={add} disabled={!!blocked} title={blocked ?? "Put it on the starting item"}>
                  Add
                </button>
                {blocked && <span className="muted small-label">{blocked}</span>}
              </div>
            )}
          </div>
          <PasteBox
            label="Or paste it"
            hint="Copy the item you have in game with Ctrl+Alt+C (or a listing) and paste it: the solve, the route and the emulator runs start from it."
            text={text}
            read={null}
            onText={onText}
          />
        </>
      )}
    </div>
  );
}
