// Character tab: the user's characters (src-tauri/src/characters.rs), each a Path of Building build
// with named tree variants, kept until deleted; the active one (and its active variant) is what the
// Tree and Trade tabs use. Re-pasting a character replaces its build, no history. Plans (copies, or
// builds from a gear template in src-tauri/pob/plans.lua) also take a level and items in slots.
// PoB runs headless on this machine; characters come from pasted PoB codes.
import { useCallback, useEffect, useState, useRef } from "react";
import { Menu } from "./Menu";
import { Help } from "./Help";
import { SubNav } from "./SubNav";
import { Tree } from "./Tree";
import { Skills } from "./CharacterSkills";
import {
  api,
  prefs,
  CURRENT_VARIANT,
  variantName,
  type Archetypes,
  type CharacterList,
  type CharacterView,
  type PobBuild,
  type PobStatus,
  type TemplateSpec,
  type TreeCheck,
} from "./api";
import { type PlanGear, buildChanges, ageOf } from "./characterShared";
export { unusableSkillsText } from "./characterShared";
import { TemplateForm } from "./CharacterForms";
import { Gear } from "./CharacterGear";
import { CharacterTrees, RailStats } from "./CharacterRail";
export { copyText } from "./CharacterGear";
export type { PlanGear } from "./characterShared";

/** What the rail's stats are for: now, the plan's own level, or the saved tree in use. */
function stopTitle(c: CharacterView): string {
  if (c.active === CURRENT_VARIANT) return c.kind === "plan" ? `At level ${c.summary?.level ?? "?"}` : "Now";
  const v = c.variants.find((x) => x.id === c.active);
  if (!v) return "Stats";
  return v.level != null ? `At level ${v.level}` : `With "${v.name}"`;
}

/** "Witchhunter · level 92 · 57 passives". */
/** `noLevel`: a plan, whose level has its own field beside the line. */
function summaryLine(c: CharacterView, noLevel = false): string {
  const s = c.summary;
  if (!s) return "not loaded";
  return [s.ascendancy ?? s.class ?? "Unknown class", s.level != null && !noLevel ? `level ${s.level}` : null, `${s.nodes} passives`].filter(Boolean).join(" · ");
}

type Edit =
  | { kind: "new"; from: "paste" | "template" }
  | {
      kind: "update";
      preview: PobBuild | null;
      /** The character it was fetched for. */ id?: string;
      /** The character's base as it is now and what the new build does to its saved trees (null: the
       *  check failed; the change list then compares with the build shown). */
      check?: { now: PobBuild; trees: TreeCheck[] } | null;
    }
  | null;

/** "Template: Spark: wand + focus, energy shield · rares two tiers below the best". */
function templateLine(t: TemplateSpec, arch: Archetypes | null): string {
  const a = arch?.archetypes.find((x) => x.id === t.archetype);
  const mode = arch?.modes.find((m) => m.id === (t.mods ?? "rare-2"))?.label ?? t.mods ?? "rare-2";
  return `Template: ${a?.name ?? t.archetype} · ${mode.charAt(0).toLowerCase() + mode.slice(1)}`;
}

type View = "items" | "tree" | "skills";
const VIEWS: View[] = ["items", "tree", "skills"];

/** `active`: the tab is shown. The tab stays mounted once opened (App), so the Tree view's run carries
 * on in the background; coming back re-reads the active character (Trade may have picked another). */
export function Character({ onTrade, active = true }: { onTrade: () => void; active?: boolean }) {
  const [views, setViewState] = useState<View>(() => {
    const v = prefs.getStr("character.view") as View | null;
    return v && VIEWS.includes(v) ? v : "items";
  });
  const setView = (v: View) => {
    setViewState(v);
    prefs.setStr("character.view", v);
  };
  // the Tree view stays mounted once opened, so a run, its progress and result survive the other views
  const [treeOpened, setTreeOpened] = useState(views === "tree");
  useEffect(() => {
    if (views === "tree") setTreeOpened(true);
  }, [views]);
  const [treeRunning, setTreeRunning] = useState(false);
  const [status, setStatus] = useState<PobStatus | null>(null);
  const [list, setList] = useState<CharacterList | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [edit, setEdit] = useState<Edit>(null);
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [renaming, setRenaming] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [level, setLevel] = useState("");
  const [arch, setArch] = useState<Archetypes | null>(null);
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
  const c = status?.character ?? null;
  const b = status?.build ?? null;
  const none = !!list && list.characters.length === 0;
  const showNew = !!status && !status.problem && (edit?.kind === "new" || none);
  const newFrom = edit?.kind === "new" ? edit.from : "paste";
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
  const check = () =>
    run(async () => {
      if (!c) return;
      const p = await api.pobPreview(code);
      const chk = await updateCheck(c.id, code);
      setEdit({ kind: "update", preview: p, id: c.id, check: chk });
    });
  // after an update: what to do next with the newer build (cleared on another character or action)
  const [updated, setUpdated] = useState<string | null>(null);
  useEffect(() => setUpdated(null), [c?.id]);
  useEffect(() => {
    if (edit) setUpdated(null);
  }, [edit]);
  // The update goes to the character it was fetched or checked for, never one picked meanwhile.
  const update = () => {
    if (!c) return;
    if (edit?.kind === "update" && edit.id && edit.id !== c.id) {
      setErr("Another character was picked meanwhile: fetch or check its update again.");
      setEdit(null);
      return;
    }
    const name = c.name;
    return act(() => api.characterUpdate(c.id, code), () => setUpdated(name));
  };
  const pickNew = (from: "paste" | "template") => {
    setEdit({ kind: "new", from });
  };
  const activate = (id: string, variant?: string) => act(() => api.characterActivate(id, variant));
  const rename = () => c && renaming != null && act(() => api.characterRename(c.id, renaming), () => setRenaming(null));
  const remove = () => c && act(() => api.characterDelete(c.id));
  const copyPlan = () => c && act(() => api.characterCopyPlan(c.id));
  const newPlan = (spec: TemplateSpec, lvl: number, nm: string) => act(() => api.characterNewPlan(spec, lvl, nm.trim() || undefined));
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

  const view: View = showNew || !c ? "items" : views;
  // the right panel's host: the views render their detail into it (the picked item, gem advice)
  const [sideHost, setSideHost] = useState<HTMLDivElement | null>(null);
  // the Tree view's immediate planning goes into the rail (Tree portals it here)
  const [railHost, setRailHost] = useState<HTMLDivElement | null>(null);
  const warnSkills = (b?.unusable_skills?.length ?? 0) > 0;
  const locked = busy || treeRunning;

  return (
    <main className={"character ch-shell" + (showNew || !c ? " ch-noplan" : "")}>
      <div className="ch-top ch-top-who">
        {list && (
            // the name shows as the switcher's face (sized to it); the select over it takes the clicks
            <label className="ch-pick-wrap">
              <span className="ch-pick-face" aria-hidden>
                {showNew || !c ? (none ? "Add a character" : "New character or plan") : c.name}
              </span>
              <select
                className="ch-pick"
                value={showNew ? "new" : (c?.id ?? "new")}
                disabled={locked}
                title={treeRunning ? "Stop the tree run to pick another character" : "The character the Items, Tree and Skills views (and Trade's comparisons) use"}
                onChange={(e) => {
                  const v = e.target.value;
                  if (v === "new") return pickNew("paste");
                  if (edit?.kind === "new") setEdit(null);
                  if (v !== c?.id) activate(v);
                }}
              >
                {list.characters.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.name}
                    {x.kind === "plan" && !/\bplan\b/i.test(x.name) ? " (plan)" : ""}
                  </option>
                ))}
                <option value="new">+ New character or plan…</option>
              </select>
            </label>
        )}
      </div>
      <SubNav
        className="ch-nav ch-top"
        items={
          showNew || !c
            ? [["items", none ? "Add a character" : "New character or plan"]]
            : [
                ["items", "Items", "Gear and the stats Path of Building gives it"],
                ["tree", "Tree", "The passive tree and its optimiser"],
                ["skills", <>Skills{warnSkills ? " ⚠" : ""}</>, warnSkills ? "Some skills need a higher level than the character's" : "Skill gems and supports, and the DPS each gives"],
              ]
        }
        value={view}
        onChange={(v) => setView(v as View)}
      />
      <div className="ch-top ch-top-acts">
        {c && !showNew && (
          <>
            {(
              <span className="ch-acts">
                {edit?.kind !== "update" && !c.template && (
                  <button disabled={locked} onClick={() => setEdit({ kind: "update", preview: null })} title="Paste a newer Path of Building code for this character. Saved trees are kept.">
                    Update from a PoB code
                  </button>
                )}
                <Menu
                  label={`More actions for ${c.name}`}
                  disabled={locked}
                  items={[
                    { label: "Rename…", onClick: () => setRenaming(c.name), disabled: renaming != null },
                    { label: "Copy as plan", onClick: copyPlan, title: "A plan with the same build and trees: change its level and gear without touching this one" },
                    { label: "Delete…", onClick: () => setConfirmDelete(true), danger: true },
                  ]}
                />
              </span>
            )}
          </>
        )}
      </div>
      <div className="ch-drawers">
      {renaming != null && c && (
        <form
            className="row ch-drawer"
            onSubmit={(e) => {
              e.preventDefault();
              rename();
            }}
          >
            <input className="ch-name-input" autoFocus value={renaming} maxLength={60} onChange={(e) => setRenaming(e.target.value)} />
            <button type="submit" disabled={busy || !renaming.trim()}>
              Rename
            </button>
            <button type="button" onClick={() => setRenaming(null)}>
              Cancel
            </button>
          </form>
      )}
      {c && !showNew && confirmDelete && (
              <div className="row ch-drawer ch-confirm">
                <span className="small">
                  Delete {c.name} and its {c.variants.length + 1} tree{c.variants.length ? "s" : ""}? This can't be undone.
                </span>
                <button className="danger" disabled={busy} onClick={remove}>
                  Delete
                </button>
                <button onClick={() => setConfirmDelete(false)}>Keep</button>
              </div>
      )}
      {c && !showNew && edit?.kind === "update" && (
        <div className="ch-drawer">
          {edit?.kind === "update" && (
            <form
              className="ch-edit"
              onSubmit={(e) => {
                e.preventDefault();
                if (edit.preview) update();
                else check();
              }}
            >
                <>
                  <label className="small-label muted" htmlFor="ch-upd">
                    A newer build code of {c.name}
                  </label>
                  <textarea
                    id="ch-upd"
                    autoFocus
                    rows={4}
                    placeholder="Paste the character's current Path of Building code"
                    value={code}
                    onChange={(e) => {
                      setCode(e.target.value);
                      if (edit.preview) setEdit({ kind: "update", preview: null, id: c.id });
                    }}
                  />
                </>
              {edit.preview && (edit.check?.now ?? b) && (
                <Changes
                  now={edit.check?.now ?? b!}
                  next={edit.preview}
                  variant={!edit.check && c.active !== CURRENT_VARIANT ? variantName(c) : null}
                  keeps={c.variants.length}
                  trees={edit.check?.trees ?? null}
                />
              )}
              <div className="ch-actions">
                <button type="submit" disabled={busy || !code.trim()}>
                  {busy ? "Loading in PoB…" : edit.preview ? `Update ${c.name}` : "Check what changes"}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setEdit(null);
                    setCode("");
                  }}
                  disabled={busy}
                >
                  Cancel
                </button>
              </div>
            </form>
          )}
        </div>
      )}
      {c && updated && !edit && (
        <div className="ch-drawer row small ch-updated">
          <span>Updated {updated}. Next:</span>
          <button
            className="linkbtn strong"
            onClick={() => {
              setView("tree");
              setUpdated(null);
            }}
            title="The Tree view's Optimise: the best tree for the new build"
          >
            optimise its tree
          </button>
          <button
            className="linkbtn"
            onClick={() => {
              setView("skills");
              setUpdated(null);
            }}
            title="The Skills view: supports that would add DPS to the DPS skill, its next level and quality"
          >
            check its gems
          </button>
          <button className="linkbtn" onClick={() => setUpdated(null)}>
            dismiss
          </button>
        </div>
      )}
      {(err || status?.error) && <div className="error inline ch-err">{err ?? `${c ? c.name : "The saved build"} didn't load: ${status?.error}`}</div>}
      </div>
      <aside className="ch-rail">
        {c && !showNew && (
          <div className="ch-who">
            <div className="ch-who-line">
              {c.kind === "plan" && <span className="badge plan">plan</span>}
              <span className="ch-summary muted">{summaryLine(c, c.kind === "plan")}</span>
            </div>
            {!c.template && c.base_updated != null && (
              <span className="ch-age" title={`The build was last pasted, imported or updated ${new Date(c.base_updated * 1000).toLocaleString()}`}>
                Updated {ageOf(c.base_updated)}
              </span>
            )}
            {c.kind === "plan" && (
              <form
                className="row"
                onSubmit={(e) => {
                  e.preventDefault();
                  setPlanLevel();
                }}
                title={c.template ? "A new level rebuilds the template's gear and gems for it; your own items and the tree stay" : "Skill gems follow the level; gear stays as it is"}
              >
                <label className="field-label" htmlFor="ch-level">
                  Level
                </label>
                <input id="ch-level" className="num" value={level} disabled={treeRunning} onChange={(e) => setLevel(e.target.value.replace(/[^0-9]/g, ""))} />
                {String(c.summary?.level ?? "") !== level && (
                  <button type="submit" disabled={locked || !(lvlNum >= 1 && lvlNum <= 100)}>
                    {busy ? "Rebuilding…" : `Set level ${level}`}
                  </button>
                )}
              </form>
            )}
          </div>
        )}
      {c && !showNew && (
        <>
          {/* the Tree view reads left to right: Optimise here, the trees in its right panel */}
          {view === "tree" ? <div className="ch-rail-host" ref={setRailHost} /> : <CharacterTrees c={c} disabled={locked} onPick={(v) => activate(c.id, v)} />}
          {b && <RailStats b={b} title={stopTitle(c)} />}
        </>
      )}
      </aside>
      {treeOpened && c && !showNew && (
        <div className="tab-keep ch-tree" hidden={view !== "tree"}>
          <Tree
            active={active && view === "tree"}
            charKey={`${c.id}|${c.active}|${c.key}`}
            onRunning={setTreeRunning}
            onCharacterChanged={reload}
            railHost={view === "tree" ? railHost : null}
            side={<CharacterTrees c={c} disabled={locked} onPick={(v) => activate(c.id, v)} />}
          />
        </div>
      )}
      {view !== "tree" && (
        <>
        <section className="ch-panel">
          {!status ? (
            <div className="muted">Starting Path of Building…</div>
          ) : status.problem ? (
            <div className="note warn" title="Build-aware results run Path of Building (PoE2) headless on this machine">
              Path of Building can't run: {status.problem}
            </div>
          ) : null}
          {showNew && (
            <div className="seg small ch-new-seg">
              <button className={newFrom === "paste" ? "on" : ""} onClick={() => pickNew("paste")}>
                From a PoB code
              </button>
              <button className={newFrom === "template" ? "on" : ""} onClick={() => pickNew("template")} title="A character that doesn't exist yet, on template gear">
                Plan from a template
              </button>
            </div>
          )}
          {showNew && newFrom === "template" && (
            <TemplateForm arch={arch} busy={busy} onCreate={newPlan} onCancel={none ? undefined : () => setEdit(null)} />
          )}
          {showNew && newFrom === "paste" && (
            <form
              className="ch-edit"
              onSubmit={(e) => {
                e.preventDefault();
                add();
              }}
            >
              <label className="small-label muted" htmlFor="ch-code">
                Build code (Path of Building: Import/Export Build → Generate, or a pobb.in code)
              </label>
              <textarea id="ch-code" autoFocus={!none} rows={5} placeholder="Paste a Path of Building build code" value={code} onChange={(e) => setCode(e.target.value)} />
              <div className="ch-actions">
                <input className="ch-name-input" placeholder="Name (default: ascendancy and level)" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
                <button type="submit" disabled={busy || !code.trim()}>
                  {busy ? "Loading in PoB…" : "Add character"}
                </button>
                {!none && (
                  <button type="button" onClick={() => setEdit(null)} disabled={busy}>
                    Cancel
                  </button>
                )}
              </div>
            </form>
          )}
          {none && !showNew && <div className="muted">No characters yet: Trade listings aren't compared with your character.</div>}
          {c && b && !showNew && view === "items" && <Gear b={b} plan={plan} host={sideHost} />}
          {c && b && !showNew && view === "skills" && <Skills b={b} c={c} treeRunning={treeRunning} onChanged={reload} host={sideHost} />}
        </section>
        {c && !showNew && (
          <aside className="ch-side">
            <div className="ch-side-host" ref={setSideHost} />
            {view === "items" && c.kind === "plan" && <PlanNotes c={c} arch={arch} />}
          <Help id="characters" summary="What characters are for">
            Your builds from Path of Building, each kept on this computer until you delete it. The one picked on the left, at the level or tree picked there, is what Items, Tree and Skills show and what the{" "}
            <button className="linkbtn" onClick={onTrade}>
              Trade
            </button>{" "}
            tab compares listings with ("vs your build"); its DPS skill is the skill whose DPS counts everywhere. Pasting a newer PoB code for a character replaces its build
            and keeps its trees. Path of Building runs locally.
          </Help>
          </aside>
        )}
        </>
      )}
    </main>
  );
}

export function Changes({ now, next, variant, keeps, trees }: { now: PobBuild; next: PobBuild; variant: string | null; keeps: number; trees: TreeCheck[] | null }) {
  // the shown build is the active variant's: compare the tree count with the character's own
  const lines = buildChanges(now, next);
  return (
    <div className="note ch-changes">
      {lines.length ? (
        <>
          <div>
            What changes{variant ? ` (stats and passives compared with the "${variant}" tree)` : ""}:
          </div>
          <ul>
            {lines.map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
        </>
      ) : (
        <div>Nothing PoB shows changes.</div>
      )}
      {trees ? (
        trees.length > 0 && (
          <ul className="small ch-tree-checks">
            {trees.map((t) => (
              <li key={t.id} className={t.dropped ? "warn-text" : "muted"}>
                Tree "{t.name}":{" "}
                {t.at_level
                  ? "rebuilt at its level"
                  : t.dropped
                    ? `${t.dropped} of its ${t.nodes} passives don't connect on the new build and will be left out`
                    : "kept as it is"}
              </li>
            ))}
          </ul>
        )
      ) : (
        keeps > 0 && (
          <div className="muted small">
            {keeps} tree variant{keeps > 1 ? "s are" : " is"} re-applied to the new build.
          </div>
        )
      )}
    </div>
  );
}

/** A plan's template and its notes, over its gear. */
function PlanNotes({ c, arch }: { c: CharacterView; arch: Archetypes | null }) {
  return (
    <div className="ch-plan">
      {c.template && <div className="muted small">{templateLine(c.template, arch)}</div>}
      {c.notes.length > 0 && (
        <details className="small">
          <summary className="muted">
            {c.notes.length} template note{c.notes.length > 1 ? "s" : ""}
          </summary>
          <ul>
            {c.notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        </details>
      )}
      <div className="muted small">
        Click a slot to put an item in it (paste its text), or use "Put on a plan" on the Craft tab and "put on" under a Trade listing.
        {c.template ? " Template items are rares at each value's midpoint: compare trees and levels on them, not real gear." : ""}
      </div>
    </div>
  );
}
