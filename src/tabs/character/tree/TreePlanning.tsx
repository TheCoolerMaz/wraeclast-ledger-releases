// Character tab, Tree view, the optimiser's panel (the Character rail, read first; the right panel when
// narrow): the tree in use, the marks, Optimise with its settings and run, and its result.
import { api } from "../../../api";
import type { TreeNode } from "../../../api/tree";
import { Help } from "../../../components/Help";
import { toggleMark } from "./treeView";
import { TreeBuildLine, MarkList, ResultPanel } from "./TreePanel";
import { OptimiseCard, AdvancedSettings, RunStatus } from "./TreeControls";
import type { OptimiseRun, TreeBlob, TreeCharacter } from "./useTree";

export function TreePlanning({
  t,
  opt,
  byId,
  note,
  setNote,
  onLocate,
  confirmUse,
  setConfirmUse,
  level,
  points,
  onCharacterChanged,
}: {
  t: TreeCharacter;
  opt: OptimiseRun;
  byId: Map<number, TreeNode>;
  /** The last thing done or refused (a mark, a saved or applied tree); a click dismisses it. */
  note: string | null;
  setNote: (n: string | null) => void;
  /** Centres the tree on a node. */
  onLocate: (id: number) => void;
  /** Apply's confirmation is open. */
  confirmUse: boolean;
  setConfirmUse: (v: boolean) => void;
  /** The level Optimise plans for, and the points the run places. */
  level: number;
  points: number;
  onCharacterChanged?: () => void;
}) {
  const { character, data, build, status, marks, setMarks, settings, setSettings, result, saved, err, setErr } = t;
  const { running } = opt;

  /** The result's tree as a named variant of the character (the active tree stays as it is). */
  const saveVariant = async (name: string) => {
    if (!result || !character) return false;
    setErr(null);
    try {
      const v = await api.variantSave(character.id, name, result.code, result.level ?? null);
      t.setStatus((cur) => (cur ? { ...cur, character: v } : cur));
      onCharacterChanged?.();
      setNote(
        `Saved as the "${name}" tree of ${v.name}: pick it under Trees in the right panel to use it (Trade and Send to game take the tree in use).`,
      );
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
      const blob: TreeBlob = { settings, marks, dpsSkill: t.dpsLabel, result: null };
      await api.characterSetTree(v.id, blob);
      await t.load();
      setNote(`Applied: the result is now ${v.name}'s tree.`);
      onCharacterChanged?.();
    } catch (e) {
      setErr(String(e));
    }
  };
  /** A saved tree deleted here: the character's own tree is in use again. */
  const picked = () => {
    setConfirmUse(false);
    t.load();
    onCharacterChanged?.();
  };

  // the tree the Optimise card works from: the one in use (the character's own or a saved tree)
  const inUse = character?.variants.find((v) => v.id === character.active);
  const fromLabel = !character
    ? "your build"
    : !inUse
      ? `${character.name} now (level ${data?.level ?? "?"})`
      : `the "${inUse.name}" tree`;
  const resultPanel = result && data && (
    <ResultPanel
      r={result}
      build={build}
      showResult={t.showResult}
      setShowResult={t.setShowResult}
      confirmUse={confirmUse}
      stale={!!build && !!saved && saved.build !== (character?.key ?? "")}
      onClear={() => {
        t.setSaved(null);
        setConfirmUse(false);
      }}
      setConfirmUse={setConfirmUse}
      character={character}
      onSave={saveVariant}
      onApply={applyToBase}
    />
  );
  const runStatus = (
    <RunStatus progress={opt.progress} bp={opt.bp} best={opt.best} limit={opt.runLimit} onStop={() => api.treeStop()} />
  );
  return (
    <>
      <TreeBuildLine
        build={build}
        data={data}
        error={status?.error ?? null}
        dpsNow={t.dpsNow}
        skillsLoaded={!!t.skills}
        character={character}
        running={running}
        onPicked={picked}
        onChanged={(v) => {
          t.setStatus((cur) => (cur ? { ...cur, character: v } : cur));
          onCharacterChanged?.();
        }}
        onError={setErr}
      />
      {note && (
        <div className="note small" onClick={() => setNote(null)}>
          {note}
        </div>
      )}
      <MarkList
        title="Required"
        ids={marks.required}
        byId={byId}
        onRemove={(id) => setMarks(toggleMark(marks, id, "required"))}
        onLocate={onLocate}
      />
      <MarkList
        title="Avoid"
        ids={marks.avoid}
        byId={byId}
        onRemove={(id) => setMarks(toggleMark(marks, id, "avoid"))}
        onLocate={onLocate}
      />
      {(marks.required.length > 0 || marks.avoid.length > 0) && (
        <button className="linkbtn small" onClick={() => setMarks({ required: [], avoid: [] })}>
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
          status={running ? runStatus : null}
          level={level}
          points={points}
          onRun={opt.run}
          canRun={!!build && !running}
        />
      )}
      {!running && !build && !status?.error && (
        <span className="small tree-why">Needs a character: add one above.</span>
      )}
      <details className="tree-fold">
        <summary>Advanced settings</summary>
        <AdvancedSettings
          settings={settings}
          setSettings={setSettings}
          build={build}
          data={data}
          skills={t.skills}
          dpsSkill={t.dpsSkill}
          setDpsSkill={t.pickDps}
          dpsNow={t.dpsNow}
        />
      </details>
      <OptimiserHelp />
      {err && <div className="error inline">{err}</div>}
      {resultPanel}
    </>
  );
}

function OptimiserHelp() {
  return (
    <Help id="tree" className="tree-help" summary="How the optimiser works">
      <p>
        <b>Optimise</b> finds the best tree for one character level. <b>From your tree</b> keeps every node and spends
        the points you have at that level (unspent ones, then one a level and each quest&apos;s 2 points at its
        zone&apos;s level). <b>From scratch</b> places every point again from your class start. At your own level, Apply
        makes the result your tree; at a higher level it&apos;s worked out on your build at that level (skill gem
        levels, life) and saved as a tree for that level, which you can pick under Trees and send to the game.
      </p>
      <p>
        Every tree is scored by Path of Building with your gear, skills and config. <b>Aim for</b> sets what counts:
        Balanced weighs DPS and EHP alike and keeps both at least where they are; Damage / Defence push one and keep the
        other; Custom uses your own weights (score = Σ weight × ln(result ÷ now), so +10% of one stat counts like +10%
        of another) and floors. Attribute requirements of your gear and gems are met unless unticked. <b>Quick</b> stops
        after 20 s per 10 levels above the tree&apos;s from your tree (at most 60 s) or 60 s from scratch with the best
        tree found (small trees finish within it; a level 92 tree gets about three quarters of what 25 minutes find);
        Thorough keeps going until no change helps, trying branch rewrites on up to 6 more Path of Building processes at
        once (~0.4 GB each; about 5× faster on a level 92 tree, still minutes there). Either way Stop keeps the best so
        far.
      </p>
      <p>
        Kept as in your build: ascendancy, weapon-set points, jewels and the nodes they hold. A move marked &quot;only
        attributes&quot; is worth a lot because something on your gear or skills uses that attribute; it holds only
        while you keep that item. A good tree, not a proven best one.
      </p>
    </Help>
  );
}
