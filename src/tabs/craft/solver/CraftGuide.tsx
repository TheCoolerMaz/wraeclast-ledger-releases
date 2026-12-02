// The Craft tab emulator's right-hand panel. It follows one solve (from Solve's
// "Craft it in the emulator" or a saved solve): for the item in hand the next recommended action as a
// button that applies it (a bone's reveal picked by what's left to pay, Abyssal Echoes thrown back
// when it pays), "Play on" to keep going until a target lands or the stage changes, and the current stage's decision
// table with the item's line marked. Rust answers every item (craft_plan_query on the kept solve; a
// saved solve is opened again if Rust no longer keeps it).
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../../api";
import { fmtPrice } from "../../../lib/format";
import {
  playPolicy,
  rankReveal,
  RESTART_ITEM_LABEL,
  RESTART_ITEM_USE,
  SOLD_USE,
  type PolicyEnd,
  type PolicyEnv,
} from "./craftCheck";
import { planItem, type Answer, type Milestone, type PlanMove, type Playbook, type SavedInfo } from "./craftPlanner";
import {
  DEFAULT_SETTINGS,
  modLines,
  reveal,
  revealOptions,
  type BaseItem,
  type Item,
  type Lord,
  type Pool,
  type RevealOption,
  type Settings,
} from "../craftSim";
import { MoveIcons, useIcons } from "../../../components/icons";
import { RuleWhen, SIDE_TITLE } from "./stateLabel";
import { fmt, groupRules, pctOf, RuleUse } from "./solverShared";
import type { Recipe } from "../recipes/craftRecipes";
import { playRecipe } from "../recipes/recipePlay";
import { Help } from "../../../components/Help";
import { typeLabel } from "../baseTypes";

/** A solve the emulator follows: Rust's kept solve `id` and what it was solved for. */
export interface Guide {
  id: number;
  /** The saved solve's name (reopened by it when Rust no longer keeps `id`), else null. */
  name: string | null;
  poolId: string;
  base: string | null;
  ilvl: number;
  basePrice: number;
  /** Start over buys another of this item at this price (a solve with `restartPrice`): the guided
   * emulator starts on it and restarts on it. */
  restart?: { item: Item; price: number };
  /** The solve's starting item (a solve from an item): the first attempt starts on it, not counted
   * (the solve's cost from it doesn't include it); starting over buys `restart`'s item, else a new base.
   * `startText` = its item text, read on the emulator's pool when an older saved solve has no item. */
  start?: Item;
  startText?: string;
  /** The skill the base grants (one of a list): new bases get it. */
  granted?: string;
  /** A Twisted / Distorted Amulet's notables the solve was priced with ("" = any): new bases get them. */
  notables?: string[];
  /** The desecrated mod weight the solve assumed (Rust's default 1000 when none): guided reveals draw
   *  with it, not the emulator's own setting. */
  desecratedWeight?: number;
  moves: PlanMove[];
  /** Expected divine from a new base, bases included. */
  total: number | null;
  summary: string;
}
/** A step the panel took (Craft's history entry: the item before, a label, the items used). */
export interface GuideEntry {
  before: Item;
  label: string;
  used: string[];
  /** A sale of the item given up on: its price, negative (it varies by item, so it rides on the entry). */
  sold?: number;
  /** What a new base / starting item cost when bought (stays priced after the guide is stopped). */
  price?: number;
}

const times = (n: number) => (n >= 10 ? n.toFixed(0) : n >= 0.995 ? n.toFixed(1) : n.toFixed(2));

export function CraftGuide({
  guide,
  pool,
  base,
  ilvl,
  item,
  cfg: emuCfg,
  revealOpts,
  onDraw,
  onReveal,
  onApply,
  onPickCraft,
  onStop,
  onSwitch,
  tried,
  onStopTried,
  onNewAttempt,
}: {
  guide: Guide | null;
  pool: Pool;
  base: BaseItem | null;
  ilvl: number;
  item: Item | null;
  cfg: Settings;
  /** Craft's drawn reveal options (when picking by hand), drawing them, taking one. */
  revealOpts: RevealOption[] | null;
  onDraw: () => void;
  onReveal: (o: RevealOption) => void;
  /** The item the panel's steps ended on, and the steps (Craft's history and spend). */
  onApply: (it: Item, entries: GuideEntry[]) => void;
  /** Pick a craft to follow: the Crafts view, its list filtered to this base ("Craft it in the emulator"
   * there follows it here). */
  onPickCraft: () => void;
  /** Stop following. */
  onStop: () => void;
  /** Put the emulator on the guide's base, base type and item level. */
  onSwitch: () => void;
  /** A recipe (the Craft of Exile import) followed on the emulator: its script played step by step (recipePlay.ts). */
  tried?: { recipe: Recipe; seed: number; n: number } | null;
  onStopTried?: () => void;
  onNewAttempt?: () => void;
}) {
  // A followed solve's reveals draw with the weight it was solved at; otherwise the emulator's.
  const cfg = guide?.desecratedWeight != null ? { ...emuCfg, desecratedWeight: guide.desecratedWeight } : emuCfg;
  const icons = useIcons();
  const [saved, setSaved] = useState<SavedInfo[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (guide) return;
    let live = true;
    api.craftSolves().then(
      (l) => live && setSaved(l),
      (e) => live && setErr(String(e)),
    );
    return () => {
      live = false;
    };
  }, [guide]);

  // Rust's kept solve (reopened by name when it's no longer kept).
  const idRef = useRef(guide?.id ?? 0);
  useEffect(() => {
    idRef.current = guide?.id ?? 0;
  }, [guide]);
  const query = async <T,>(f: (id: number) => Promise<T>): Promise<T> => {
    try {
      return await f(idRef.current);
    } catch (e) {
      if (!guide?.name || !String(e).includes("no longer kept")) throw e;
      const o = await api.craftSolveOpen(guide.name);
      idRef.current = o.out.id;
      return f(idRef.current);
    }
  };
  const ask = async (items: Item[], lord?: string | null): Promise<Answer[]> =>
    (await query((id) => api.craftPlanQuery(id, { items: items.map((it) => planItem(it, lord ?? undefined)) })))
      .answers;

  const [autoPick, setAutoPick] = useState(true);
  const [here, setHere] = useState<Answer | null>(null);
  const [playbook, setPlaybook] = useState<Playbook | null>(null);
  const matches =
    !!guide &&
    guide.poolId === pool.base.id &&
    (guide.base == null || guide.base === base?.name) &&
    guide.ilvl === ilvl;
  useEffect(() => {
    setPlaybook(null);
    if (!guide || !matches) return;
    let alive = true;
    query((id) => api.craftPlanQuery(id, { playbook: { max: 1 } }))
      .then((q) => alive && setPlaybook(q.playbook ?? null))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [guide, matches]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    setHere(null);
    if (!guide || !matches || !item) return;
    let alive = true;
    ask([item])
      .then((a) => alive && setHere(a[0]))
      .catch((e) => alive && setHere({ error: String(e), goal: false }));
    return () => {
      alive = false;
    };
  }, [guide, matches, item]); // eslint-disable-line react-hooks/exhaustive-deps
  // Picking a bone's reveal by hand ("pick reveals for me" off): the options drawn with the move's
  // lord omen (paid with the move), one throw-back when the move carries Abyssal Echoes.
  const [manual, setManual] = useState<{
    lord: Lord | undefined;
    echoes: boolean;
    opts: RevealOption[];
    rerolled: boolean;
  } | null>(null);
  useEffect(() => {
    if (!item?.mods.some((m) => m.unrevealed)) setManual(null);
  }, [item]);
  // A drawn reveal ranked by what's left to pay after each option.
  const opts = manual?.opts ?? revealOpts;
  const [ranked, setRanked] = useState<{ o: RevealOption; v: number | null }[] | null>(null);
  useEffect(() => {
    setRanked(null);
    if (!item || !opts?.length || !guide) return;
    let alive = true;
    rankReveal(async (p) => (await query((id) => api.craftPlanQuery(id, { items: [p] }))).answers[0], item, opts)
      .then((r) => alive && setRanked(r))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [item, opts, guide]); // eslint-disable-line react-hooks/exhaustive-deps
  const take = (o: RevealOption) => {
    if (!item) return;
    if (!manual) return onReveal(o);
    onApply(reveal(item, o, Math.random), [
      { before: item, label: `Reveal: ${revealText(o)}${manual.rerolled ? " (after Abyssal Echoes)" : ""}`, used: [] },
    ]);
    setManual(null);
  };
  const throwBack = () => {
    if (!item || !manual || manual.rerolled) return;
    onApply(item, [{ before: item, label: "Abyssal Echoes: three new options", used: [] }]); // the omen was paid with the bone
    setManual({ ...manual, opts: revealOptions(pool, item, Math.random, cfg, manual.lord), rerolled: true });
  };

  // Playing: one move (and its reveal), or on until a target lands or the stage changes (a stage can
  // run for thousands of moves, e.g. a ring that never fractures). A landing = a target at a wanted tier the last item didn't
  // have, leaving the item with one it didn't start this run with (a target lost and won back, e.g.
  // after a new base, doesn't stop).
  const [running, setRunning] = useState<{ n: number; stage: string } | null>(null);
  const stopRef = useRef(false);
  const [note, setNote] = useState<string | null>(null);
  const play = async (until: "one" | "stage") => {
    if (!guide || !item || !base) return;
    stopRef.current = false;
    setNote(null);
    const entries: GuideEntry[] = [];
    let first: string | null = null;
    let start: string[] = [];
    let prev: string[] = [];
    setRunning({ n: 0, stage: here?.stage ?? "" });
    const env: PolicyEnv = {
      pool,
      base,
      ilvl,
      basePrice: guide.basePrice,
      ...(guide.restart ? { restart: guide.restart } : {}),
      granted: guide.granted ?? null,
      notables: guide.notables ?? null,
      moves: guide.moves,
      cfg,
      rnd: Math.random,
      get: async (p) => (await query((id) => api.craftPlanQuery(id, { items: [p] }))).answers[0],
      choices: async (p) => (await query((id) => api.craftPlanQuery(id, { choices: p }))).choices ?? [],
    };
    let end: PolicyEnd | null = null;
    let err: string | null = null;
    try {
      end = await playPolicy(env, item, {
        maxSteps: 20000,
        pickReveals: autoPick,
        // One move (and its reveal or a new base): stop at the next item; else at another stage. `n`
        // counts moves made: a refused essence is retried, not counted, so a click never ends with nothing done.
        stop: (a, n) => {
          const held = a.held ?? [];
          if (n === 0) {
            first = a.stage ?? null;
            start = held;
          }
          const landed = held.filter((t) => !prev.includes(t));
          prev = held;
          if (stopRef.current) return "Stopped.";
          if (n > 0 && until === "one") return "";
          if (n > 0 && a.stage !== first) return `Stage changed: ${a.stage}.`;
          if (n > 0 && !a.goal && landed.length && held.some((t) => !start.includes(t)))
            return `${landed.join(" + ")} in place: ${held.length} target${held.length === 1 ? "" : "s"} on the item.`;
          return null;
        },
        onStep: (st) => {
          entries.push({
            before: st.before,
            label: st.label,
            used: st.used,
            ...(st.used[0] === SOLD_USE ? { sold: st.cost } : {}),
            ...(st.used[0] === RESTART_ITEM_USE || st.used[0]?.endsWith(" (base)") ? { price: st.cost } : {}),
          });
          if (entries.length % 25 === 0) setRunning({ n: entries.length, stage: first ?? "" });
        },
      });
    } catch (e) {
      err = String(e);
    }
    setRunning(null);
    const last = end?.item ?? entries[entries.length - 1]?.before ?? item;
    if (entries.length) onApply(end?.item ?? last, entries);
    if (end?.manual)
      setManual({
        lord: end.manual.lord,
        echoes: end.manual.echoes,
        opts: revealOptions(pool, end.item, Math.random, cfg, end.manual.lord),
        rerolled: false,
      });
    const bases = entries.filter((e) => e.label.startsWith("Start over")).length;
    const why =
      err ??
      (end?.why === "goal"
        ? "Done: the item has every target you asked for."
        : end?.why === "max"
          ? `Stopped after ${entries.length} steps.`
          : (end?.note ?? ""));
    const extra = bases
      ? ` ${bases} ${guide.restart ? "starting item" : "new base"}${bases === 1 ? "" : "s"} bought on the way.`
      : "";
    if (until === "stage" || (why && end?.why !== "stop")) setNote((why + extra).trim() || null);
  };

  if (!guide && tried)
    return (
      <RecipeFollow
        tried={tried}
        pool={pool}
        cfg={cfg}
        item={item}
        icons={icons}
        onApply={onApply}
        onStop={onStopTried}
        onNewAttempt={onNewAttempt}
      />
    );
  if (!guide)
    return (
      <div className="cg">
        <div className="cr-label">Follow a craft</div>
        <Help id="craft-follow" summary="Next move for the item in hand, played for you">
          Pick a craft and this panel tells you the next move for the item in hand, does it for you, and shows where you
          are in the craft's milestones. Pick a saved solve in the Crafts view and press Craft it in the emulator, or
          solve one (a preset, or your own goal) on the Solver view and press it there.
        </Help>
        {err && <div className="error">{err}</div>}
        <div className="row">
          <button
            onClick={onPickCraft}
            title={`The Crafts view, listing only the crafts for a ${typeLabel(pool.base.name)}`}
          >
            Pick a craft for this base
          </button>
          {saved && (
            <span className="muted small-label">{forBase(saved.filter((x) => x.poolId === pool.base.id).length)}</span>
          )}
        </div>
      </div>
    );

  const mv = here && here.best != null && here.best >= 0 ? guide.moves[here.best] : null;
  const stage = playbook?.milestones.find((m) => m.label === here?.stage) ?? null;
  return (
    <div className="cg">
      <div className="cg-head">
        <div>
          <span className="muted small-label">Following </span>
          <b>{guide.name ?? "the current solve"}</b>
          <div className="muted small-label">{guide.summary}</div>
        </div>
        <button className="linkbtn" onClick={onStop} title="Stop following this solve (pick another)">
          change
        </button>
      </div>
      {!matches ? (
        <div className="cg-mismatch">
          <div>
            This solve is for a {guide.base ?? "base"} at item level {guide.ilvl}; the emulator has{" "}
            {base?.name ?? pool.base.name} at {ilvl}.
          </div>
          <button className="primary" onClick={onSwitch}>
            Switch the emulator to it
          </button>
        </div>
      ) : !item ? null : (
        <>
          <div className="cg-status">
            {here?.error ? (
              <span className="error">{here.error}</span>
            ) : here?.goal ? (
              <span className="cp-kind-done">Done: the item has every target you asked for.</span>
            ) : (
              <>
                <span className="muted">Stage: </span>
                <b>{here?.stage ?? "…"}</b>
                {here?.v != null && (
                  <span className="muted">
                    {" "}
                    · {fmt(here.v)} left to pay
                    {guide.total != null && ` (a new base: ${fmt(guide.total)})`}
                  </span>
                )}
              </>
            )}
          </div>
          {here?.pending ? (
            <div className="cg-reveal">
              <div className="cr-label">Reveal the desecrated mod</div>
              {!opts ? (
                <button className="primary" onClick={onDraw}>
                  Reveal (draw three)
                </button>
              ) : (
                <div className="cg-opts">
                  {manual?.echoes && !manual.rerolled && (
                    <button
                      className="linkbtn"
                      onClick={throwBack}
                      title="Omen of Abyssal Echoes: throw these three back once for three new ones"
                    >
                      throw back (Abyssal Echoes)
                    </button>
                  )}
                  {(ranked ?? opts.map((o) => ({ o, v: null }))).map((r, k) => (
                    <button
                      key={k}
                      className={k === 0 && ranked ? "cg-opt cg-best" : "cg-opt"}
                      onClick={() => take(r.o)}
                    >
                      <span>{revealText(r.o)}</span>
                      <span className="muted small-label">{r.v != null ? `${fmt(r.v)} left` : ""}</span>
                      {k === 0 && ranked && <span className="badge">take this</span>}
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : mv || here?.best === -1 ? (
            <div className="cg-next">
              <div className="cr-label">Next recommended action</div>
              {mv ? (
                <button className="cg-do" onClick={() => play("one")} disabled={!!running}>
                  <MoveIcons items={mv.items} icons={icons} size={28} />
                  <span className="cg-do-label">{mv.label}</span>
                  <span className="muted small-label">{fmtPrice(mv.cost)} div</span>
                </button>
              ) : (
                <>
                  <button className="cg-do cg-brick" onClick={() => play("one")} disabled={!!running}>
                    <span className="cg-do-label">
                      {here?.extract
                        ? "Take Astrid's Creativity out (Orb of Extraction), then start over"
                        : here?.salvage
                          ? "Sell it, then start over"
                          : "Start over"}{" "}
                      on {guide.restart ? "another starting item" : `a new ${guide.base ?? "base"}`}
                    </span>
                    <span className="muted small-label">
                      {fmtPrice(guide.restart?.price ?? guide.basePrice)} div
                      {here?.salvage
                        ? `, ${fmtPrice(here.salvage)} back from ${here.extract ? "Astrid's, less the Orb" : "the sale"}`
                        : ""}
                    </span>
                  </button>
                  <div className="muted small-label">
                    Bricked: saving this item costs more than {guide.restart ? "another starting item" : "a new base"}{" "}
                    and everything after it
                    {here?.extract
                      ? " (an Orb of Extraction gets Astrid's Creativity back first)"
                      : here?.salvage
                        ? " (the solve counts selling it at the price you gave)"
                        : ""}
                    .
                  </div>
                </>
              )}
              <div className="cr-row cg-play">
                {running ? (
                  <>
                    <span className="muted small-label">
                      Playing… {running.n} moves ({running.stage})
                    </span>
                    <button className="linkbtn" onClick={() => (stopRef.current = true)}>
                      Stop
                    </button>
                  </>
                ) : (
                  <button
                    onClick={() => play("stage")}
                    title="Keep playing the recommended move until a wanted mod lands, the item finishes or needs you"
                  >
                    Play on until the next target
                  </button>
                )}
                <label className="small-label" title="Pick the best of a bone's three mods for you">
                  <input type="checkbox" checked={autoPick} onChange={(e) => setAutoPick(e.target.checked)} /> pick
                  reveals for me
                </label>
              </div>
            </div>
          ) : null}
          {note && <div className="muted small-label cg-note">{note}</div>}
          {stage && !here?.goal && !stage.done && (
            <StageTable
              m={stage}
              pattern={here?.pattern ?? null}
              actual={
                mv
                  ? mv.label
                  : here?.best === -1
                    ? guide.restart
                      ? RESTART_ITEM_LABEL
                      : "Start over on a new base"
                    : null
              }
              moves={guide.moves}
              icons={icons}
            />
          )}
        </>
      )}
    </div>
  );
}

/** "2 saved solves for it", "none for it yet". */
function forBase(solves: number) {
  return solves ? `${solves} saved solve${solves === 1 ? "" : "s"} for it` : "none for it yet";
}
function revealText(o: RevealOption) {
  return `${o.m.affix === "prefix" ? "P" : "S"}${o.m.tier} ${modLines({ ...o.m, rolls: o.m.ranges.map(() => 0.5) }).join(", ")}`;
}

/** The current stage's decision table, the item's line marked. */
function StageTable({
  m,
  pattern,
  actual,
  moves,
  icons,
}: {
  m: Milestone;
  pattern: string | null;
  actual: string | null;
  moves: PlanMove[];
  icons: Record<string, string>;
}) {
  const per = (t: number) => t / Math.max(m.entries, 1e-12);
  const items = useMemo(() => new Map(moves.map((x) => [x.label, x.items ?? []])), [moves]);
  const mine = m.rules.findIndex((r) => r.when === pattern);
  // The line's moves as shown; the item's own move outside them = an exception to the line.
  const r0 = mine >= 0 ? m.rules[mine] : null;
  const shown = !r0
    ? []
    : r0.moves.length === 1 || r0.moves[0][1] >= 0.98
      ? [r0.moves[0][0]]
      : r0.split
        ? [r0.split.yes, r0.split.no]
        : r0.moves.map((x) => x[0]);
  const exception = !!r0 && !!actual && !shown.includes(actual);
  return (
    <div className="cg-stage">
      <div className="cr-label">What to do in this stage</div>
      <div className="small-label muted">
        {m.label} · {pctOf(m.clean)} finish from here without a new base
      </div>
      <div className="cp-rules">
        <div className="cg-rule cg-rule-head small-label muted">
          <span>When the item is</span>
          <span className="sl-h" title={SIDE_TITLE}>
            unwanted prefixes
          </span>
          <span className="sl-h" title={SIDE_TITLE}>
            unwanted suffixes
          </span>
          <span>times</span>
        </div>
        {groupRules(m.rules).map((g, k) => (
          <div key={k} className="cp-use-group">
            <div className="cp-use-head">
              <RuleUse rules={g.rules.map(([r]) => r)} items={items} icons={icons} />
              {g.rules.length > 1 && <span className="cp-ms-times">×{times(per(g.times))}</span>}
            </div>
            {g.rules.map(([r, i]) => (
              <div key={i} className={`cg-rule${i === mine ? " cg-here" : ""}`}>
                <RuleWhen when={r.when} mark={i === mine} />
                <span className="cp-ms-times">×{times(per(r.times))}</span>
              </div>
            ))}
          </div>
        ))}
        {mine < 0 && pattern && (
          <div className="small-label muted">Your item ({pattern}) is one of the rarer situations here.</div>
        )}
        {exception && r0 && (
          <div className="small-label cp-ms-mixed">
            Your item is an exception to the marked line: it takes {actual} (the line's rule fits{" "}
            {pctOf(r0.split?.agree ?? r0.moves[0][1])} of items like it; the next move above is the one for yours).
          </div>
        )}
      </div>
    </div>
  );
}

/** A guide from a solve and what it was solved for (a saved solve's view, or the Solve view's). */
export function guideOf(
  id: number,
  name: string | null,
  v: {
    poolId: string;
    base: string | null;
    ilvl: number;
    basePrice: number;
    summary: string;
    restartPrice?: number;
    restartItem?: Item;
    startItem?: Item;
    startText?: string;
    granted?: string;
    notables?: string[];
    startDiv?: number;
    desecratedWeight?: number;
  },
  moves: PlanMove[],
  startValue: number | null,
): Guide {
  const restart = v.restartPrice != null && v.restartItem ? { item: v.restartItem, price: v.restartPrice } : undefined;
  const start = v.startItem ?? v.restartItem;
  return {
    id,
    name,
    poolId: v.poolId,
    base: v.base,
    ilvl: v.ilvl,
    basePrice: v.basePrice,
    ...(restart ? { restart } : {}),
    ...(start ? { start } : v.startText ? { startText: v.startText } : {}),
    ...(v.granted ? { granted: v.granted } : {}),
    ...(v.notables?.some((n) => n) ? { notables: v.notables } : {}),
    moves,
    desecratedWeight: v.desecratedWeight ?? DEFAULT_SETTINGS.desecratedWeight,
    total: (v.startDiv ?? startValue) != null ? (v.startDiv ?? startValue)! + v.basePrice : null,
    summary: v.summary,
  };
}

/**
 * A recipe (the Craft of Exile import) followed on the emulator: the recipe's own script decides each action
 * (recipePlay.ts replays the attempt from its seed), the panel shows the next one with its currency and
 * plays it: one action, the rest of the recipe's step, or the whole attempt. The recipe's steps are
 * listed with the current one marked; when the attempt ends (finished, or the recipe's own reason it
 * failed) another one starts on a new starting item. A move made by hand takes the item off the script.
 */
function RecipeFollow({
  tried,
  pool,
  cfg,
  item,
  icons,
  onApply,
  onStop,
  onNewAttempt,
}: {
  tried: { recipe: Recipe; seed: number; n: number };
  pool: Pool;
  cfg: Settings;
  item: Item | null;
  icons: Record<string, string>;
  onApply: (it: Item, entries: GuideEntry[]) => void;
  onStop?: () => void;
  onNewAttempt?: () => void;
}) {
  const r = tried.recipe;
  // Actions played this attempt, and the item the panel last left the emulator on (a different item
  // means a move by hand).
  const [done, setDone] = useState(0);
  const [mine, setMine] = useState<Item | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setDone(0);
    setMine(null);
  }, [tried.seed]);
  const next = useMemo(() => playRecipe(r, pool, cfg, tried.seed, done, "next"), [r, pool, cfg, tried.seed, done]);
  const nextAction = next.actions.length > done ? next.actions[done] : null;
  const ended = !nextAction ? next.end : null;
  const offScript = mine != null && item !== mine;
  const current = nextAction?.step ?? next.step;
  const play = (until: "next" | "step" | "end") => {
    setBusy(true);
    // Let the button show busy before a long replay.
    setTimeout(() => {
      const res = until === "next" ? next : playRecipe(r, pool, cfg, tried.seed, done, until);
      const fresh = res.actions.slice(done);
      if (fresh.length) {
        onApply(
          res.item,
          fresh.map((a) => ({ before: a.before, label: a.label, used: a.used })),
        );
        setMine(res.item);
        setDone(res.actions.length);
      }
      setBusy(false);
    }, 0);
  };
  const usedIcons = (used: string[]) => [...new Set(used)];
  return (
    <div className="cg">
      <div className="cg-head">
        <div>
          <span className="muted small-label">Following the recipe's steps </span>
          <b>{r.name}</b>
          <div className="muted small-label">
            attempt {tried.n} · {done} action{done === 1 ? "" : "s"} so far. For the cheapest way to the same item,
            "Solve it in the Solver" on the Crafts view.
          </div>
        </div>
        {onStop && (
          <button className="linkbtn" onClick={onStop} title="Stop following the recipe">
            stop
          </button>
        )}
      </div>
      {offScript ? (
        <div className="cg-next">
          <div className="muted">
            The item changed outside the recipe (a move made by hand or undone), so its script can't continue from here.
          </div>
          <button className="cg-do" onClick={onNewAttempt}>
            <span className="cg-do-label">Start the recipe again on a new starting item</span>
          </button>
        </div>
      ) : nextAction ? (
        <div className="cg-next">
          <div className="cr-label">Next action{current >= 0 ? ` (step ${current + 1})` : ""}</div>
          <button className="cg-do" onClick={() => play("next")} disabled={busy}>
            <MoveIcons items={usedIcons(nextAction.used)} icons={icons} size={28} />
            <span className="cg-do-label">{nextAction.label}</span>
          </button>
          <div className="cr-row cg-play">
            <button
              onClick={() => play("step")}
              disabled={busy}
              title="Play the recipe's actions until its next step starts"
            >
              Play this step
            </button>
            <button
              onClick={() => play("end")}
              disabled={busy}
              title="Play the recipe to the end of this attempt (finished or failed)"
            >
              Play to the end
            </button>
            {busy && <span className="muted small-label">playing…</span>}
          </div>
        </div>
      ) : (
        <div className="cg-next">
          <div className={next.finished ? "cp-kind-done" : "cp-kind-bricked"}>
            {next.finished ? (ended === "done" ? "Finished." : `Finished: ${ended}.`) : `The attempt failed: ${ended}`}
          </div>
          <button className="cg-do" onClick={onNewAttempt}>
            <span className="cg-do-label">Start another attempt (a new starting item)</span>
          </button>
        </div>
      )}
      <div className="cr-label">The recipe's steps</div>
      <ol className="cg-tried">
        {r.steps.map((x, i) => (
          <li key={i} className={i < current ? "cg-tried-done" : i === current && !ended ? "cg-tried-now" : ""}>
            {i < current ? "✓ " : i === current && !ended ? "▶ " : ""}
            {x}
          </li>
        ))}
      </ol>
    </div>
  );
}
