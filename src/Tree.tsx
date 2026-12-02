// Character tab, Tree view: the passive tree of the character picked in its bar, drawn from Path of Building's
// own tree data, with nodes to require / avoid and an optimiser that searches for the allocation
// scoring best on a weighted objective, every candidate scored by PoB's calculation
// (src-tauri/pob/tree.lua, search in treeopt.lua). Local only: nothing goes to the network.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  api,
  prefs,
  type CharacterView,
  type OptimiseReq,
  type PobStatus,
  type TreeData,
  type TreeFloor,
  type TreeNode,
  type TreeProgress,
  type TreeSkills,
  type TreeWeight,
} from "./api";
import {
  defaultDpsSkill,
  normaliseDps,
  markBlock,
  marksKey,
  nodeStates,
  parseSavedResult,
  RESULT_KEY,
  parseMarks,
  searchNodes,
  toggleMark,
  type Marks,
  type NodeState,
  type SavedResult,
} from "./treeView";
import { Help } from "./Help";
import { type Settings, type Goal, GOALS, goalReq, availableAt, quickLimit } from "./treeShared";
import { TreeBuildLine, MarkList, ResultPanel } from "./TreePanel";
import { OptimiseCard, AdvancedSettings, RunStatus } from "./TreeControls";
import { TreeCanvas } from "./TreeCanvas";

const DEFAULTS: Settings = {
  goal: "balanced",
  search: "quick",
  mode: "improve",
  weights: [
    { stat: "dps", weight: 1 },
    { stat: "TotalEHP", weight: 1 },
  ],
  floors: [],
  attributes: true,
  level: null,
};

function loadSettings(): Settings {
  try {
    return parseSettings(prefs.getJson<unknown>("tree.settings", null)) ?? DEFAULTS;
  } catch {
    return DEFAULTS;
  }
}

/** The Tree tab's state kept per character (`CharacterView.tree`, on disk with the character). */
interface TreeBlob {
  settings?: Settings;
  marks?: Marks;
  /** Label of the skill DPS is taken from. */
  dpsSkill?: string | null;
  result?: SavedResult | null;
}

function parseSettings(v: unknown): Settings | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const weights: TreeWeight[] = Array.isArray(o.weights) ? o.weights.filter((w: TreeWeight) => typeof w?.stat === "string" && Number.isFinite(w.weight)) : DEFAULTS.weights;
  const floors: TreeFloor[] = Array.isArray(o.floors) ? o.floors.filter((f: TreeFloor) => typeof f?.stat === "string" && Number.isFinite(f.min)) : [];
  // settings saved without a goal: the default weights are "balanced", anything else "custom"
  const defaultWeights = JSON.stringify(weights) === JSON.stringify(DEFAULTS.weights);
  const goal: Goal = (GOALS.some((g) => g.id === o.goal) ? o.goal : defaultWeights ? "balanced" : "custom") as Goal;
  return {
    goal,
    search: o.search === "thorough" ? "thorough" : "quick",
    mode: o.mode === "scratch" ? "scratch" : "improve",
    weights,
    floors,
    attributes: o.attributes !== false,
    level: typeof o.level === "number" && o.level >= 1 && o.level <= 100 ? Math.floor(o.level) : null,
  };
}

/** A character's tree state; a character imported from the old single build takes the old
 *  localStorage state (marks per class, the last result, settings). */
function treeState(c: CharacterView, cls: string): { settings: Settings; marks: Marks; dpsSkill: string | null; saved: SavedResult | null } {
  const t = (c.tree && typeof c.tree === "object" ? c.tree : {}) as TreeBlob;
  if (c.legacy)
    return {
      settings: loadSettings(),
      marks: parseMarks(prefs.getStr(marksKey(cls))),
      dpsSkill: prefs.getStr("tree.dpsSkill"),
      saved: parseSavedResult(prefs.getStr(RESULT_KEY)),
    };
  return {
    settings: parseSettings(t.settings) ?? loadSettings(),
    marks: parseMarks(JSON.stringify(t.marks ?? null)),
    dpsSkill: typeof t.dpsSkill === "string" ? t.dpsSkill : null,
    saved: parseSavedResult(JSON.stringify(t.result ?? null)),
  };
}

/** `active`: the view is shown. It stays mounted once opened (Character), so a run carries on in the
 * background; coming back re-reads the active character and starts over only if it changed meanwhile.
 * `charKey` changes when the rail picks another character or tree (reloaded unless a run is
 * going: the bar is locked then, `onRunning`); `onCharacterChanged` after this view changes the
 * character (a tree saved, renamed, deleted or applied), so the bar shows it. */
export function Tree({
  active = true,
  charKey,
  onRunning,
  onCharacterChanged,
  railHost = null,
  side,
}: {
  active?: boolean;
  charKey?: string;
  onRunning?: (running: boolean) => void;
  onCharacterChanged?: () => void;
  /** The Character rail's slot: the optimiser (the tree in use, Optimise and its result) goes there,
   * read first; without one it heads the right panel. */
  railHost?: HTMLElement | null;
  /** The right panel after it: the character's trees and Send to game. */
  side?: ReactNode;
}) {
  const [status, setStatus] = useState<PobStatus | null>(null);
  const [data, setData] = useState<TreeData | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  // settings, marks, DPS skill and the last result are the active character's (persisted below);
  // the settings last used are also the default for a character that has none yet
  const [settings, setSettings] = useState<Settings>(loadSettings);
  useEffect(() => prefs.setJson("tree.settings", settings), [settings]);
  const [marks, setMarks] = useState<Marks>({ required: [], avoid: [] });
  const [running, setRunning] = useState(false);
  // under 1180 px the rail is a short strip above the view (character.css): the planning stays in the panel
  const [narrow, setNarrow] = useState(() => window.matchMedia?.("(max-width: 1180px)").matches ?? false);
  useEffect(() => {
    const mq = window.matchMedia?.("(max-width: 1180px)");
    if (!mq) return;
    const on = () => setNarrow(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  const rail = narrow ? null : railHost;
  /** The run's time limit in seconds (Quick), for the status line. */
  const [runLimit, setRunLimit] = useState<number | undefined>(undefined);
  const [progress, setProgress] = useState<TreeProgress | null>(null);
  // the last result stays (across tabs and restarts) until cleared or replaced by the next run's
  const [saved, setSaved] = useState<SavedResult | null>(null);
  const result = saved?.result ?? null;
  const keep = (s: SavedResult | null) => setSaved(s);
  const [showResult, setShowResult] = useState(true);
  const [query, setQuery] = useState("");
  const [confirmUse, setConfirmUse] = useState(false);
  const [focus, setFocus] = useState<{ id: number; n: number } | null>(null);
  const [skills, setSkills] = useState<TreeSkills | null>(null);
  const [dpsSkill, setDpsSkill] = useState<number | null>(null);
  const [dpsLabel, setDpsLabel] = useState<string | null>(null);
  // the level the run going plans for, when it isn't the tree's own
  const [bp, setBp] = useState<{ level: number } | null>(null);
  const character = status?.character ?? null;
  // the character whose state is loaded, and what was last written for it
  const stateFor = useRef<string | null>(null);
  const written = useRef<string>("");

  // Loads overlap (a quick second pick, an apply, the back-on-tab check): only the latest one's
  // answers land, so one character's status never meets another's tree.
  const loadSeq = useRef(0);
  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    const stale = () => seq !== loadSeq.current;
    setErr(null);
    const st = await api.pobStatus().catch((e) => ({ problem: null, build: null, error: String(e) }) as PobStatus);
    if (stale()) return;
    setStatus(st);
    if (st.problem) return;
    stateFor.current = null;
    let label: string | null = null;
    try {
      const t = await api.treeData();
      if (stale()) return;
      setData(t);
      const c = st.character;
      if (c) {
        const s = treeState(c, t.class);
        setSettings(s.settings);
        setMarks(s.marks);
        setSaved(s.saved);
        // the last result is drawn only on the tree it was run on: on another stop the stop's own tree shows
        setShowResult(!!s.saved && s.saved.build === c.key);
        // the character's DPS skill (Character tab), else the old Tree tab pick kept in its state
        const chosen = c.dps_skill ?? s.dpsSkill;
        setDpsLabel(chosen);
        label = chosen;
        const blob: TreeBlob = { settings: s.settings, marks: s.marks, dpsSkill: s.dpsSkill, result: s.saved };
        written.current = JSON.stringify(blob);
        if (c.legacy) {
          // the old single build's state moves into its character once
          await api.characterSetTree(c.id, blob);
          prefs.remove(RESULT_KEY);
        }
        stateFor.current = c.id;
      } else {
        setMarks({ required: [], avoid: [] });
        setSaved(null);
      }
    } catch (e) {
      if (stale()) return;
      setErr(String(e));
    }
    if (stale()) return;
    setSkills(null);
    setDpsSkill(null);
    if (st.build) {
      try {
        const sk = await api.treeSkills();
        if (stale()) return;
        setSkills(sk);
        // Full DPS / Combined DPS weights saved before mean the "DPS" entry (the picked skill's)
        setSettings((cur) => {
          const n = normaliseDps(cur.weights, cur.floors, sk.dps_stat === "FullDPS");
          return JSON.stringify(n) === JSON.stringify({ weights: cur.weights, floors: cur.floors }) ? cur : { ...cur, ...n };
        });
        setDpsSkill(defaultDpsSkill(sk, label ?? prefs.getStr("tree.dpsSkill")));
      } catch (e) {
        setErr(String(e));
      }
    }
  }, []);
  // the character's tree state, written when it changes (marks, settings, DPS skill, result)
  useEffect(() => {
    const id = stateFor.current;
    if (!id || id !== character?.id) return;
    const blob: TreeBlob = { settings, marks, dpsSkill: dpsLabel, result: saved };
    const s = JSON.stringify(blob);
    if (s === written.current) return;
    written.current = s;
    api.characterSetTree(id, blob).catch((e) => setErr(`Couldn't save the tree settings: ${e}`));
  }, [settings, marks, dpsLabel, saved, character?.id]);
  const pickDps = (i: number) => {
    setDpsSkill(i);
    const g = skills?.list.find((x) => x.index === i);
    if (g) {
      prefs.setStr("tree.dpsSkill", g.label);
      setDpsLabel(g.label);
      // the one choice for the character: Trade, Find best and the Character tab follow it
      if (character) api.characterSetDpsSkill(character.id, g.label).catch((e) => setErr(`Couldn't save the DPS skill: ${e}`));
    }
  };
  // PoB's DPS for the skill being optimised (the build's main skill until the skill list loads)
  const fullDps = skills?.dps_stat === "FullDPS";
  const dpsNow = fullDps || !skills ? (status?.build ? (status.build.base[status.build.dps_stat] ?? 0) : 0) : (skills.list.find((g) => g.index === dpsSkill)?.dps ?? 0);
  useEffect(() => {
    load();
  }, [load]);
  useEffect(() => onRunning?.(running), [running]); // eslint-disable-line react-hooks/exhaustive-deps
  // another character or tree picked in the rail (locked during a run)
  const lastKey = useRef(charKey);
  useEffect(() => {
    if (charKey === lastKey.current || running) return;
    lastKey.current = charKey;
    setConfirmUse(false);
    load();
  }, [charKey]); // eslint-disable-line react-hooks/exhaustive-deps
  // back on the tab: another character or tree picked meanwhile, or a build replaced, means a new
  // tree (not mid-run: then once the run ends, if the tab is still shown, so the next run's result
  // never goes into the previous character's state)
  const wasActive = useRef(active);
  const recheck = useRef(false);
  useEffect(() => {
    if (active && !wasActive.current) recheck.current = true;
    wasActive.current = active;
    if (!active || running || !recheck.current) return;
    recheck.current = false;
    let gone = false;
    api
      .pobStatus()
      .then((st) => {
        if (gone) return;
        const same = (a: PobStatus | null, b: PobStatus) =>
          JSON.stringify([a?.problem, a?.error, a?.build, a?.character?.key]) === JSON.stringify([b.problem, b.error, b.build, b.character?.key]);
        if (!same(status, st)) load();
        // renamed / a variant saved elsewhere: the names only
        else if (st.character) setStatus((cur) => (cur ? { ...cur, character: st.character } : cur));
      })
      .catch(() => {});
    return () => {
      gone = true;
    };
  }, [active, running]); // eslint-disable-line react-hooks/exhaustive-deps
  // the best score seen in the run going: progress reports the tree being worked on, which only
  // passes the best when it becomes the best
  // (a new run starts over: its calc count goes back down)
  const [best, setBest] = useState<{ score: number; at: number; first: number; evals: number } | null>(null);
  useEffect(() => {
    if (!progress) return setBest(null);
    setBest((b) => {
      if (!b || progress.evals < b.evals) return { score: progress.score, at: progress.seconds, first: progress.score, evals: progress.evals };
      if (progress.score > b.score + 1e-9) return { ...b, score: progress.score, at: progress.seconds, evals: progress.evals };
      return { ...b, evals: progress.evals };
    });
  }, [progress]);
  useEffect(() => {
    const un = api.onTreeProgress(setProgress);
    return () => {
      un.then((f) => f());
    };
  }, []);
  const saveMarks = (m: Marks) => setMarks(m);

  const byId = useMemo(() => new Map((data?.nodes ?? []).map((n) => [n.id, n])), [data]);
  const states = useMemo(() => {
    if (!data) return new Map<number, NodeState>();
    return nodeStates(data, result, showResult, saved?.alloc);
  }, [data, result, showResult, saved]);
  const build = status?.build ?? null;
  // the level Optimise plans for (the one set, at least the tree's own; default the tree's own) and the
  // points the run places: from your tree what that level has that the tree doesn't use, from scratch all
  const scratch = settings.mode === "scratch";
  const level = data ? Math.min(settings.level != null && settings.level >= data.level ? settings.level : data.level, 100) : 100;
  const atLevel = data ? availableAt(data.available, data.level, level, data.quest_levels) : 0;
  const points = data ? (scratch ? atLevel : Math.max(atLevel - data.points, 0)) : 0;
  const matches = useMemo(() => (data ? searchNodes(data.nodes, query) : []), [data, query]);

  const mark = (n: TreeNode, kind: "required" | "avoid") => {
    if (!data) return;
    const why = markBlock(n, data);
    if (why) {
      setNote(`${n.n}: ${why}`);
      return;
    }
    setNote(null);
    saveMarks(toggleMark(marks, n.id, kind));
  };

  /** The optimiser request from the settings and marks. */
  const makeReq = (): OptimiseReq => {
    const g = goalReq(settings);
    return {
      mode: settings.mode,
      weights: g.weights,
      keep: g.keep.length ? g.keep : undefined,
      floors: settings.floors,
      attributes: settings.attributes,
      required: marks.required,
      avoid: marks.avoid,
      main_skill: !fullDps && skills && dpsSkill != null && dpsSkill !== skills.main ? dpsSkill : undefined,
    };
  };

  /** Optimise: the best tree at `level`, from the tree in use (every node kept, the points up to the
   * level spent) or from the class start (a whole tree). A level above the tree's runs on the build at
   * that level (its skill gem levels and life: the numbers a tree saved there shows).
   * Stop keeps the best so far. */
  const run = async () => {
    if (!data) return;
    setErr(null);
    setConfirmUse(false);
    setRunning(true);
    const limit = settings.search === "quick" ? quickLimit(scratch, data.level, level) : undefined;
    setRunLimit(limit);
    setBp(level !== data.level ? { level } : null);
    setProgress(null);
    try {
      const req: OptimiseReq = scratch
        ? { ...makeReq(), mode: "scratch", budget: atLevel, max_seconds: limit }
        : { ...makeReq(), mode: "improve", budget: atLevel, keep_tree: true, max_seconds: limit };
      const at = character && level !== data.level ? { id: character.id, level, tree_from: null, from_active: true } : null;
      const r = await api.treeOptimise(req, at);
      keep({ result: r, alloc: data.alloc, build: character?.key ?? "" });
      setShowResult(true);
    } catch (e) {
      setErr(String(e));
    } finally {
      setRunning(false);
      setBp(null);
    }
  };

  /** The result's tree as a named variant of the character (the active tree stays as it is). */
  const saveVariant = async (name: string) => {
    if (!result || !character) return false;
    setErr(null);
    try {
      const v = await api.variantSave(character.id, name, result.code, result.level ?? null);
      setStatus((cur) => (cur ? { ...cur, character: v } : cur));
      onCharacterChanged?.();
      setNote(`Saved as the "${name}" tree of ${v.name}: pick it under Trees in the right panel to use it (Trade and Send to game take the tree in use).`);
      return true;
    } catch (e) {
      setErr(String(e));
      return false;
    }
  };
  /** The result's tree made the character's own tree (gear and the rest of the build kept); the result is
   * done with then (it's the tree in use), so it's cleared. */
  const applyToBase = async () => {
    if (!result || !character) return;
    setConfirmUse(false);
    setErr(null);
    try {
      const v = await api.characterApplyTree(character.id, result.code);
      const blob: TreeBlob = { settings, marks, dpsSkill: dpsLabel, result: null };
      await api.characterSetTree(v.id, blob);
      await load();
      setNote(`Applied: the result is now ${v.name}'s tree.`);
      onCharacterChanged?.();
    } catch (e) {
      setErr(String(e));
    }
  };
  /** A saved tree deleted here: the character's own tree is in use again. */
  const picked = () => {
    setConfirmUse(false);
    load();
    onCharacterChanged?.();
  };

  if (status?.problem) {
    return (
      <div className="tree-main">
        <div className="note warn tree-msg">Path of Building can't run: {status.problem}</div>
      </div>
    );
  }

  // the tree the Optimise card works from: the one in use (the character's own or a saved tree)
  const inUse = character?.variants.find((v) => v.id === character.active);
  const fromLabel = !character ? "your build" : !inUse ? `${character.name} now (level ${data?.level ?? "?"})` : `the "${inUse.name}" tree`;
  const resultPanel = result && data && (
    <ResultPanel
      r={result}
      build={build}
      showResult={showResult}
      setShowResult={setShowResult}
      confirmUse={confirmUse}
      stale={!!build && !!saved && saved.build !== (character?.key ?? "")}
      onClear={() => {
        keep(null);
        setConfirmUse(false);
      }}
      setConfirmUse={setConfirmUse}
      character={character}
      onSave={saveVariant}
      onApply={applyToBase}
    />
  );
  const status_ = (
    <RunStatus
      progress={progress}
      bp={bp}
      best={best}
      limit={runLimit}
      onStop={() => api.treeStop()}
    />
  );
  // the optimiser (the rail, read first): the tree in use, Optimise and its result
  const left = (
    <>
      <TreeBuildLine
        build={build}
        data={data}
        error={status?.error ?? null}
        dpsNow={dpsNow}
        skillsLoaded={!!skills}
        character={character}
        running={running}
        onPicked={picked}
        onChanged={(v) => {
          setStatus((cur) => (cur ? { ...cur, character: v } : cur));
          onCharacterChanged?.();
        }}
        onError={setErr}
      />
      {note && (
        <div className="note small" onClick={() => setNote(null)}>
          {note}
        </div>
      )}
      <MarkList title="Required" ids={marks.required} byId={byId} onRemove={(id) => saveMarks(toggleMark(marks, id, "required"))} onLocate={(id) => setFocus({ id, n: Date.now() })} />
      <MarkList title="Avoid" ids={marks.avoid} byId={byId} onRemove={(id) => saveMarks(toggleMark(marks, id, "avoid"))} onLocate={(id) => setFocus({ id, n: Date.now() })} />
      {(marks.required.length > 0 || marks.avoid.length > 0) && (
        <button className="linkbtn small" onClick={() => saveMarks({ required: [], avoid: [] })}>
          clear marks
        </button>
      )}
      {data && (
        <OptimiseCard
          from={fromLabel}
          data={data}
          settings={settings}
          setSettings={setSettings}
          running={running}
          status={running ? status_ : null}
          level={level}
          points={points}
          onRun={run}
          canRun={!!build && !running}
        />
      )}
      {!running && !build && !status?.error && <span className="small tree-why">Needs a character: add one above.</span>}
      <details className="tree-fold">
        <summary>Advanced settings</summary>
        <AdvancedSettings settings={settings} setSettings={setSettings} build={build} data={data} skills={skills} dpsSkill={dpsSkill} setDpsSkill={pickDps} dpsNow={dpsNow} />
      </details>
      <Help id="tree" className="tree-help" summary="How the optimiser works">
        <p>
          <b>Optimise</b> finds the best tree for one character level. <b>From your tree</b> keeps every node and spends the points you have at that level (unspent ones, then one a
          level and each quest&apos;s 2 points at its zone&apos;s level). <b>From scratch</b> places every point again from your class start. At your own level, Apply makes the result
          your tree; at a higher level it&apos;s worked out on your build at that level (skill gem levels, life) and saved as a tree for that level, which you can pick under Trees
          and send to the game.
        </p>
        <p>
          Every tree is scored by Path of Building with your gear, skills and config. <b>Aim for</b> sets what counts: Balanced weighs DPS and EHP alike and keeps both at least where they
          are; Damage / Defence push one and keep the other; Custom uses your own weights (score = Σ weight × ln(result ÷ now), so +10% of one stat counts like +10% of
          another) and floors. Attribute requirements of your gear and gems are met unless unticked. <b>Quick</b> stops after 20 s per 10 levels above the tree&apos;s from your tree (at most 60 s) or 60 s from scratch with the best tree
          found (small trees finish within it; a level 92 tree gets about three quarters of what 25 minutes find); Thorough keeps going until no change helps, trying branch rewrites on up to 6 more Path of Building processes at once (~0.4 GB each; about 5× faster on a level 92 tree, still minutes there). Either way Stop keeps the best so far.
        </p>
        <p>
          Kept as in your build: ascendancy, weapon-set points, jewels and the nodes they hold. A move marked &quot;only attributes&quot; is worth a lot because something on your gear or
          skills uses that attribute; it holds only while you keep that item. A good tree, not a proven best one.
        </p>
      </Help>
      {err && <div className="error inline">{err}</div>}
      {resultPanel}
    </>
  );

  return (
    <div className="tree-main">
      <div className="tree-canvas-wrap">
        {data ? (
          <TreeCanvas
            data={data}
            states={states}
            marks={marks}
            matches={matches}
            focus={focus}
            onMark={mark}
          />
        ) : (
          <div className="muted tree-msg">{err ? "" : "Loading the passive tree from Path of Building…"}</div>
        )}
        <div className="tree-search">
          <input
            placeholder="Find a node (name or stat)"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && matches.length) {
                const i = focus ? (matches.indexOf(focus.id) + 1) % matches.length : 0;
                setFocus({ id: matches[i], n: Date.now() });
              }
            }}
          />
          {query && <span className="muted small">{matches.length} found{matches.length ? " · Enter to step through" : ""}</span>}
        </div>
        <div className="tree-legend small">
          <span><i className="lg kept" /> {result && showResult ? "kept" : "allocated"}</span>
          {result && showResult && (
            <>
              <span><i className="lg added" /> added</span>
              <span><i className="lg removed" /> removed</span>
            </>
          )}
          <span><i className="lg req" /> required</span>
          <span><i className="lg avoid" /> avoid</span>
          <span className="muted">click: require · right-click: avoid · drag: move · wheel: zoom</span>
        </div>
      </div>
      {rail ? createPortal(<div className="tree-panel tree-panel-rail">{left}</div>, rail) : null}
      <aside className="tree-panel">
        {!rail && left}
        {side}
      </aside>
    </div>
  );
}
