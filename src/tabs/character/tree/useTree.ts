// Character tab, Tree view state: the active character's tree state (settings, marks, DPS skill, the last
// result; kept with the character), the optimiser's run and its progress, and the reloads when the
// character changes.
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../../api";
import { prefs } from "../../../lib/prefs";
import type { CharacterView } from "../../../api/characters";
import type { OptimiseReq, TreeData, TreeFloor, TreeProgress, TreeSkills, TreeWeight } from "../../../api/tree";
import type { PobStatus } from "../../../api/pob";
import {
  defaultDpsSkill,
  normaliseDps,
  marksKey,
  parseSavedResult,
  RESULT_KEY,
  parseMarks,
  type Marks,
  type SavedResult,
} from "./treeView";
import { type Settings, type Goal, GOALS, goalReq, quickLimit } from "./treeShared";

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
export interface TreeBlob {
  settings?: Settings;
  marks?: Marks;
  /** Label of the skill DPS is taken from. */
  dpsSkill?: string | null;
  result?: SavedResult | null;
}

function parseSettings(v: unknown): Settings | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const weights: TreeWeight[] = Array.isArray(o.weights)
    ? o.weights.filter((w: TreeWeight) => typeof w?.stat === "string" && Number.isFinite(w.weight))
    : DEFAULTS.weights;
  const floors: TreeFloor[] = Array.isArray(o.floors)
    ? o.floors.filter((f: TreeFloor) => typeof f?.stat === "string" && Number.isFinite(f.min))
    : [];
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
function treeState(
  c: CharacterView,
  cls: string,
): { settings: Settings; marks: Marks; dpsSkill: string | null; saved: SavedResult | null } {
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

/** Under 1180 px the rail is a short strip above the view (character.css): the planning stays in the panel. */
export function useNarrow() {
  const [narrow, setNarrow] = useState(() => window.matchMedia?.("(max-width: 1180px)").matches ?? false);
  useEffect(() => {
    const mq = window.matchMedia?.("(max-width: 1180px)");
    if (!mq) return;
    const on = () => setNarrow(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return narrow;
}

/** PoB's status, the tree data and the active character's tree state: settings, marks, DPS skill and the
 *  last result, loaded with the character (`load`) and written back to it when they change. The settings
 *  last used are also the default for a character that has none yet. */
export function useTreeCharacter() {
  const [status, setStatus] = useState<PobStatus | null>(null);
  // The tree data and the character it was loaded for (null: no character, the plain build)
  const [loaded, setLoaded] = useState<{ data: TreeData; for: string | null } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [settings, setSettings] = useState<Settings>(loadSettings);
  useEffect(() => prefs.setJson("tree.settings", settings), [settings]);
  const [marks, setMarks] = useState<Marks>({ required: [], avoid: [] });
  // the last result stays (across tabs and restarts) until cleared or replaced by the next run's
  const [saved, setSaved] = useState<SavedResult | null>(null);
  const [showResult, setShowResult] = useState(true);
  const [skills, setSkills] = useState<TreeSkills | null>(null);
  const [dpsSkill, setDpsSkill] = useState<number | null>(null);
  const [dpsLabel, setDpsLabel] = useState<string | null>(null);
  const character = status?.character ?? null;
  // Only a tree loaded for the character shown drives the view and the optimiser: while another one's
  // loads (or after its load failed) there is none.
  const data = loaded && loaded.for === (character?.id ?? null) ? loaded.data : null;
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
    if (st.problem) {
      setLoaded(null);
      return;
    }
    stateFor.current = null;
    let label: string | null = null;
    try {
      const t = await api.treeData();
      if (stale()) return;
      const c = st.character;
      setLoaded({ data: t, for: c?.id ?? null });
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
      setLoaded(null);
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
          return JSON.stringify(n) === JSON.stringify({ weights: cur.weights, floors: cur.floors })
            ? cur
            : { ...cur, ...n };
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
      if (character)
        api.characterSetDpsSkill(character.id, g.label).catch((e) => setErr(`Couldn't save the DPS skill: ${e}`));
    }
  };
  // PoB's DPS for the skill being optimised (the build's main skill until the skill list loads)
  const fullDps = skills?.dps_stat === "FullDPS";
  const dpsNow =
    fullDps || !skills
      ? status?.build
        ? (status.build.base[status.build.dps_stat] ?? 0)
        : 0
      : (skills.list.find((g) => g.index === dpsSkill)?.dps ?? 0);
  useEffect(() => {
    load();
  }, [load]);
  return {
    status,
    setStatus,
    character,
    build: status?.build ?? null,
    data,
    err,
    setErr,
    settings,
    setSettings,
    marks,
    setMarks,
    saved,
    setSaved,
    result: saved?.result ?? null,
    showResult,
    setShowResult,
    skills,
    dpsSkill,
    dpsLabel,
    pickDps,
    fullDps,
    dpsNow,
    load,
  };
}
export type TreeCharacter = ReturnType<typeof useTreeCharacter>;

/** Another character or tree picked in the rail (`charKey`; the rail is locked during a run), or, back on
 *  the tab (`active`), a character or build changed meanwhile: the tree is loaded again. Not mid-run: then
 *  once the run ends, if the tab is still shown, so the next run's result never goes into the previous
 *  character's state. */
export function useReloadOnChange(
  t: TreeCharacter,
  { charKey, active, running, onReload }: { charKey?: string; active: boolean; running: boolean; onReload: () => void },
) {
  const { status, setStatus, load } = t;
  const lastKey = useRef(charKey);
  useEffect(() => {
    if (charKey === lastKey.current || running) return;
    lastKey.current = charKey;
    onReload();
    load();
  }, [charKey]); // eslint-disable-line react-hooks/exhaustive-deps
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
          JSON.stringify([a?.problem, a?.error, a?.build, a?.character?.key]) ===
          JSON.stringify([b.problem, b.error, b.build, b.character?.key]);
        if (!same(status, st)) load();
        // renamed / a variant saved elsewhere: the names only
        else if (st.character) setStatus((cur) => (cur ? { ...cur, character: st.character } : cur));
      })
      .catch(() => {});
    return () => {
      gone = true;
    };
  }, [active, running]); // eslint-disable-line react-hooks/exhaustive-deps
}

/** The best score seen in the run going: progress reports the tree being worked on, which only passes the
 *  best when it becomes the best (a new run starts over: its calc count goes back down). */
export type RunBest = { score: number; at: number; first: number; evals: number };

/** Optimise: the best tree at `level`, from the tree in use (every node kept, the points up to the level
 *  spent) or from the class start (a whole tree). A level above the tree's runs on the build at that level
 *  (its skill gem levels and life: the numbers a tree saved there shows). Stop keeps the best so far. */
export function useOptimiseRun(
  t: TreeCharacter,
  { level, atLevel, onStart }: { level: number; atLevel: number; onStart: () => void },
) {
  const [running, setRunning] = useState(false);
  /** The run's time limit in seconds (Quick), for the status line. */
  const [runLimit, setRunLimit] = useState<number | undefined>(undefined);
  const [progress, setProgress] = useState<TreeProgress | null>(null);
  // the level the run going plans for, when it isn't the tree's own
  const [bp, setBp] = useState<{ level: number } | null>(null);
  const [best, setBest] = useState<RunBest | null>(null);
  useEffect(() => {
    if (!progress) return setBest(null);
    setBest((b) => {
      if (!b || progress.evals < b.evals)
        return { score: progress.score, at: progress.seconds, first: progress.score, evals: progress.evals };
      if (progress.score > b.score + 1e-9)
        return { ...b, score: progress.score, at: progress.seconds, evals: progress.evals };
      return { ...b, evals: progress.evals };
    });
  }, [progress]);
  useEffect(() => {
    const un = api.onTreeProgress(setProgress);
    return () => {
      un.then((f) => f());
    };
  }, []);

  const { data, character, settings, marks, skills, dpsSkill, fullDps, setErr } = t;
  const scratch = settings.mode === "scratch";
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
  const run = async () => {
    if (!data) return;
    setErr(null);
    onStart();
    setRunning(true);
    const limit = settings.search === "quick" ? quickLimit(scratch, data.level, level) : undefined;
    setRunLimit(limit);
    setBp(level !== data.level ? { level } : null);
    setProgress(null);
    try {
      const req: OptimiseReq = scratch
        ? { ...makeReq(), mode: "scratch", budget: atLevel, max_seconds: limit }
        : { ...makeReq(), mode: "improve", budget: atLevel, keep_tree: true, max_seconds: limit };
      const at =
        character && level !== data.level ? { id: character.id, level, tree_from: null, from_active: true } : null;
      const r = await api.treeOptimise(req, at);
      t.setSaved({ result: r, alloc: data.alloc, build: character?.key ?? "" });
      t.setShowResult(true);
    } catch (e) {
      setErr(String(e));
    } finally {
      setRunning(false);
      setBp(null);
    }
  };
  return { running, runLimit, progress, bp, best, run };
}
export type OptimiseRun = ReturnType<typeof useOptimiseRun>;
