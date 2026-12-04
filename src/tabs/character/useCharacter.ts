// Character tab state: the view picked, the characters and the active one's build, and the forms and
// actions that change them (add, update, rename, delete, plans).
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../api";
import { prefs } from "../../lib/prefs";
import type { Archetypes, CharacterList, TemplateSpec } from "../../api/characters";
import type { PobBuild, PobStatus, TreeCheck } from "../../api/pob";
import type { PlanGear } from "./characterShared";

export type View = "items" | "tree" | "skills";
const VIEWS: View[] = ["items", "tree", "skills"];

/** Where a new character's build comes from. */
export type NewFrom = "paste" | "template";

/** The character's base as it is now and what a newer build does to its saved trees. */
type UpdateCheck = { now: PobBuild; trees: TreeCheck[] };

export type Edit =
  | { kind: "new"; from: NewFrom }
  | {
      kind: "update";
      preview: PobBuild | null;
      /** The character's name in game when the new build came from there (no code pasted). */
      game?: string;
      /** The character it was fetched for. */ id?: string;
      /** The build code the preview shows: what Update sends. */
      code?: string;
      /** The character's base as it is now and what the new build does to its saved trees (null: the
       *  check failed; the change list then compares with the build shown). */
      check?: UpdateCheck | null;
    }
  | null;

/** The view picked (kept in prefs), and whether the Tree view was opened: it stays mounted once it is, so
 *  a run, its progress and result survive the other views. */
export function useCharacterView() {
  const [views, setViewState] = useState<View>(() => {
    const v = prefs.getStr("character.view") as View | null;
    return v && VIEWS.includes(v) ? v : "items";
  });
  const setView = (v: View) => {
    setViewState(v);
    prefs.setStr("character.view", v);
  };
  const [treeOpened, setTreeOpened] = useState(views === "tree");
  useEffect(() => {
    if (views === "tree") setTreeOpened(true);
  }, [views]);
  return { views, setView, treeOpened };
}

/** PoB's status (the active character and its build) and the saved characters, read again whenever the
 *  tab is shown (`active`). */
export function useCharacters(active: boolean) {
  const [status, setStatus] = useState<PobStatus | null>(null);
  const [list, setList] = useState<CharacterList | null>(null);
  const reload = useCallback(async () => {
    const [st, l] = await Promise.all([
      api.pobStatus().catch((e) => ({ problem: null, build: null, error: String(e) }) as PobStatus),
      api.charactersList().catch(() => null),
    ]);
    setStatus(st);
    setList(l);
  }, []);
  useEffect(() => {
    if (active) reload();
  }, [reload, active]);
  return { status, list, reload };
}

/** The forms over the character (new, update, rename, delete, a plan's level) and the actions behind them.
 *  One action runs at a time (`busy`); a failed one leaves its message in `err`. */
export function useCharacterActions(characters: ReturnType<typeof useCharacters>) {
  const { status, list, reload } = characters;
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [edit, setEdit] = useState<Edit>(null);
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [renaming, setRenaming] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [level, setLevel] = useState("");
  const [arch, setArch] = useState<Archetypes | null>(null);
  const c = status?.character ?? null;
  const none = !!list && list.characters.length === 0;
  const showNew = !!status && !status.problem && (edit?.kind === "new" || none);
  const hasGame = false;
  const defaultFrom: NewFrom = "paste";
  const newFrom = edit?.kind === "new" ? edit.from : defaultFrom;
  useEffect(() => setLevel(c?.summary?.level != null ? String(c.summary.level) : ""), [c?.id, c?.summary?.level]);
  // the templates (for "New plan" and a template plan's line), read once from PoB
  const wantArch = (showNew && newFrom === "template") || !!c?.template;
  useEffect(() => {
    if (wantArch && !arch) api.planArchetypes().then(setArch, (e) => setErr(String(e)));
  }, [wantArch, arch]);

  const run = async (f: () => Promise<unknown>) => {
    setBusy(true);
    setErr(null);
    try {
      await f();
      return true;
    } catch (e) {
      setErr(String(e));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const done = async () => {
    setEdit(null);
    setCode("");
    setName("");
    setConfirmDelete(false);
    await reload();
  };
  /** Runs a change and, if it worked, closes the forms and reloads. */
  const act = async (f: () => Promise<unknown>, after?: () => void) => {
    if (await run(f)) {
      after?.();
      await done();
    }
  };
  const add = () => act(() => api.characterAdd(code, name.trim() || undefined));
  // The active character now, for answers that arrive after a switch.
  const activeId = useRef(c?.id);
  activeId.current = c?.id;
  useEffect(() => {
    if (edit?.kind === "update" && edit.id && edit.id !== c?.id) setEdit(null);
  }, [c?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  // what a newer build changes: against the character's own base (not a tree variant in use), and
  // which saved trees lose nodes on it
  const updateCheck = (id: string, next: string) => api.characterUpdateCheck(id, next).catch(() => null);
  // The code in the input now, so an answer for a code edited meanwhile is dropped.
  const codeNow = useRef(code);
  codeNow.current = code;
  const check = () =>
    run(async () => {
      if (!c) return;
      const id = c.id;
      const checked = code;
      const p = await api.pobPreview(checked);
      const chk = await updateCheck(id, checked);
      if (activeId.current !== id || codeNow.current !== checked) return;
      setEdit({ kind: "update", preview: p, id, check: chk, code: checked });
    });
  // after an update: what to do next with the newer build (cleared on another character or action)
  const [updated, setUpdated] = useState<string | null>(null);
  useEffect(() => setUpdated(null), [c?.id]);
  useEffect(() => {
    if (edit) setUpdated(null);
  }, [edit]);
  // The update goes to the character it was fetched or checked for, never one picked meanwhile.
  // It sends the code the preview was made from, never the input as edited since.
  const update = () => {
    if (!c || edit?.kind !== "update" || !edit.preview || edit.code == null) return;
    if (edit.id !== c.id) {
      setErr("Another character was picked meanwhile: fetch or check its update again.");
      setEdit(null);
      return;
    }
    const name = c.name;
    const next = edit.code;
    const gameName = edit.game;
    return act(
      () => api.characterUpdate(c.id, next, gameName),
      () => setUpdated(name),
    );
  };
  const pickNew = (from: NewFrom) => {
    setEdit({ kind: "new", from });
  };
  const activate = (id: string, variant?: string) => act(() => api.characterActivate(id, variant));
  const rename = () =>
    c &&
    renaming != null &&
    act(
      () => api.characterRename(c.id, renaming),
      () => setRenaming(null),
    );
  const remove = () => c && act(() => api.characterDelete(c.id));
  const copyPlan = () => c && act(() => api.characterCopyPlan(c.id));
  const newPlan = (spec: TemplateSpec, lvl: number, nm: string) =>
    act(() => api.characterNewPlan(spec, lvl, nm.trim() || undefined));
  const lvlNum = parseInt(level, 10);
  const setPlanLevel = () => c && Number.isFinite(lvlNum) && act(() => api.characterSetLevel(c.id, lvlNum));
  const plan: PlanGear | undefined =
    c?.kind === "plan"
      ? {
          own: new Set(c.own_slots),
          template: !!c.template,
          busy,
          onEquip: (slot, text) =>
            run(async () => {
              await api.characterEquip(c.id, slot, { text });
              await reload();
            }),
          onEmpty: (slot) => act(() => api.characterEquip(c.id, slot, null)),
          onReset: (slot) => act(() => api.characterResetSlot(c.id, slot)),
        }
      : undefined;

  const actions = {
    busy,
    err,
    edit,
    setEdit,
    code,
    setCode,
    name,
    setName,
    renaming,
    setRenaming,
    confirmDelete,
    setConfirmDelete,
    level,
    setLevel,
    lvlNum,
    arch,
    updated,
    setUpdated,
    none,
    showNew,
    hasGame,
    defaultFrom,
    newFrom,
    add,
    check,
    update,
    pickNew,
    activate,
    rename,
    remove,
    copyPlan,
    newPlan,
    setPlanLevel,
    plan,
  };
  return actions;
}
export type CharacterActions = ReturnType<typeof useCharacterActions>;
