// Character tab: the user's characters (src-tauri/src/characters.rs), each a Path of Building build
// with named tree variants, kept until deleted; the active one (and its active variant) is what the
// Tree and Trade tabs use. Re-pasting a character replaces its build, no history. Plans (copies, or
// builds from a gear template in src-tauri/pob/plans.lua) also take a level and items in slots.
// PoB runs headless on this machine; characters come from pasted PoB codes.
import { useState } from "react";
import { Help } from "../../components/Help";
import { SubNav } from "../../components/SubNav";
import { Tree } from "./tree/Tree";
import { Skills } from "./CharacterSkills";
import { CURRENT_VARIANT, type Archetypes, type CharacterView, type TemplateSpec } from "../../api/characters";
import { ageOf } from "./characterShared";
export { unusableSkillsText } from "./characterShared";
import { Gear } from "./CharacterGear";
import { CharacterTrees, RailStats } from "./CharacterRail";
import { CharacterActs, CharacterDrawers, CharacterPicker } from "./CharacterBar";
import { NewCharacter } from "./CharacterNew";
import { useCharacterActions, useCharacterView, useCharacters, type CharacterActions, type View } from "./useCharacter";
export { copyText } from "./CharacterGear";
export type { PlanGear } from "./characterShared";
export { Changes } from "./CharacterBar";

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
  return [
    s.ascendancy ?? s.class ?? "Unknown class",
    s.level != null && !noLevel ? `level ${s.level}` : null,
    `${s.nodes} passives`,
  ]
    .filter(Boolean)
    .join(" · ");
}

const UPDATING = "Pasting a newer PoB code for a character replaces its build and keeps its trees.";

/** "Template: Spark: wand + focus, energy shield · rares two tiers below the best". */
function templateLine(t: TemplateSpec, arch: Archetypes | null): string {
  const a = arch?.archetypes.find((x) => x.id === t.archetype);
  const mode = arch?.modes.find((m) => m.id === (t.mods ?? "rare-2"))?.label ?? t.mods ?? "rare-2";
  return `Template: ${a?.name ?? t.archetype} · ${mode.charAt(0).toLowerCase() + mode.slice(1)}`;
}

/** `active`: the tab is shown. The tab stays mounted once opened (App), so the Tree view's run carries
 * on in the background; coming back re-reads the active character (Trade may have picked another). */
export function Character({ onTrade, active = true }: { onTrade: () => void; active?: boolean }) {
  const { views, setView, treeOpened } = useCharacterView();
  const [treeRunning, setTreeRunning] = useState(false);
  const characters = useCharacters(active);
  const { status, list, reload } = characters;
  const a = useCharacterActions(characters);
  const { showNew, none, busy } = a;
  const c = status?.character ?? null;
  const b = status?.build ?? null;

  const view: View = showNew || !c ? "items" : views;
  // the right panel's host: the views render their detail into it (the picked item, gem advice)
  const [sideHost, setSideHost] = useState<HTMLDivElement | null>(null);
  // the Tree view's immediate planning goes into the rail (Tree portals it here)
  const [railHost, setRailHost] = useState<HTMLDivElement | null>(null);
  const warnSkills = (b?.unusable_skills?.length ?? 0) > 0;
  const locked = busy || treeRunning;

  return (
    <main className={"character ch-shell" + (showNew || !c ? " ch-noplan" : "")}>
      <CharacterPicker list={list} c={c} a={a} locked={locked} treeRunning={treeRunning} />
      <SubNav
        className="ch-nav ch-top"
        items={
          showNew || !c
            ? [["items", none ? "Add a character" : "New character or plan"]]
            : [
                ["items", "Items", "Gear and the stats Path of Building gives it"],
                ["tree", "Tree", "The passive tree and its optimiser"],
                [
                  "skills",
                  <>Skills{warnSkills ? " ⚠" : ""}</>,
                  warnSkills
                    ? "Some skills need a higher level than the character's"
                    : "Skill gems and supports, and the DPS each gives",
                ],
              ]
        }
        value={view}
        onChange={(v) => setView(v as View)}
      />
      <CharacterActs c={c} a={a} locked={locked} />
      <CharacterDrawers c={c} b={b} status={status} a={a} setView={setView} />
      <aside className="ch-rail">
        {c && !showNew && <CharacterWho c={c} a={a} locked={locked} treeRunning={treeRunning} />}
        {c && !showNew && (
          <>
            {/* the Tree view reads left to right: Optimise here, the trees in its right panel */}
            {view === "tree" ? (
              <div className="ch-rail-host" ref={setRailHost} />
            ) : (
              <CharacterTrees c={c} disabled={locked} onPick={(v) => a.activate(c.id, v)} />
            )}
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
            side={<CharacterTrees c={c} disabled={locked} onPick={(v) => a.activate(c.id, v)} />}
          />
        </div>
      )}
      {view !== "tree" && (
        <>
          <section className="ch-panel">
            {!status ? (
              <div className="muted">Starting Path of Building…</div>
            ) : status.problem ? (
              <div
                className="note warn"
                title="Build-aware results run Path of Building (PoE2) headless on this machine"
              >
                Path of Building can't run: {status.problem}
              </div>
            ) : null}
            {showNew && <NewCharacter a={a} list={list} />}
            {none && !showNew && (
              <div className="muted">No characters yet: Trade listings aren't compared with your character.</div>
            )}
            {c && b && !showNew && view === "items" && <Gear b={b} plan={a.plan} host={sideHost} />}
            {c && b && !showNew && view === "skills" && (
              <Skills b={b} c={c} treeRunning={treeRunning} onChanged={reload} host={sideHost} />
            )}
          </section>
          {c && !showNew && (
            <aside className="ch-side">
              <div className="ch-side-host" ref={setSideHost} />
              {view === "items" && c.kind === "plan" && <PlanNotes c={c} arch={a.arch} />}
              <Help id="characters" summary="What characters are for">
                Your builds from Path of Building, each kept on this computer until you delete it. The one picked on the
                left, at the level or tree picked there, is what Items, Tree and Skills show and what the{" "}
                <button className="linkbtn" onClick={onTrade}>
                  Trade
                </button>{" "}
                tab compares listings with ("vs your build"); its DPS skill is the skill whose DPS counts everywhere.{" "}
                {UPDATING} Path of Building runs locally.
              </Help>
            </aside>
          )}
        </>
      )}
    </main>
  );
}

/** The rail's head: the character's class, level and passives, when its build was last updated, and a
 *  plan's level. */
function CharacterWho({
  c,
  a,
  locked,
  treeRunning,
}: {
  c: CharacterView;
  a: CharacterActions;
  locked: boolean;
  treeRunning: boolean;
}) {
  const { level, lvlNum, busy } = a;
  return (
    <div className="ch-who">
      <div className="ch-who-line">
        {c.kind === "plan" && <span className="badge plan">plan</span>}
        <span className="ch-summary muted">{summaryLine(c, c.kind === "plan")}</span>
      </div>
      {!c.template && c.base_updated != null && (
        <span
          className="ch-age"
          title={`The build was last pasted, imported or updated ${new Date(c.base_updated * 1000).toLocaleString()}`}
        >
          Updated {ageOf(c.base_updated)}
        </span>
      )}
      {c.kind === "plan" && (
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            a.setPlanLevel();
          }}
          title={
            c.template
              ? "A new level rebuilds the template's gear and gems for it; your own items and the tree stay"
              : "Skill gems follow the level; gear stays as it is"
          }
        >
          <label className="field-label" htmlFor="ch-level">
            Level
          </label>
          <input
            id="ch-level"
            className="num"
            value={level}
            disabled={treeRunning}
            onChange={(e) => a.setLevel(e.target.value.replace(/[^0-9]/g, ""))}
          />
          {String(c.summary?.level ?? "") !== level && (
            <button type="submit" disabled={locked || !(lvlNum >= 1 && lvlNum <= 100)}>
              {busy ? "Rebuilding…" : `Set level ${level}`}
            </button>
          )}
        </form>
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
        Click a slot to put an item in it (paste its text), or use "Put on a plan" on the Craft tab and "put on" under a
        Trade listing.
        {c.template
          ? " Template items are rares at each value's midpoint: compare trees and levels on them, not real gear."
          : ""}
      </div>
    </div>
  );
}
