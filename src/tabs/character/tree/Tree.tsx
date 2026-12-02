// Character tab, Tree view: the passive tree of the character picked in its bar, drawn from Path of Building's
// own tree data, with nodes to require / avoid and an optimiser that searches for the allocation
// scoring best on a weighted objective, every candidate scored by PoB's calculation
// (src-tauri/pob/tree.lua, search in treeopt.lua). Local only: nothing goes to the network.
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { TreeNode } from "../../../api/tree";
import { markBlock, nodeStates, searchNodes, toggleMark, type NodeState } from "./treeView";
import { availableAt } from "./treeShared";
import { TreeCanvas } from "./TreeCanvas";
import { TreePlanning } from "./TreePlanning";
import { useNarrow, useOptimiseRun, useReloadOnChange, useTreeCharacter } from "./useTree";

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
  const narrow = useNarrow();
  const rail = narrow ? null : railHost;
  const t = useTreeCharacter();
  const { status, data, settings, marks, result, saved, showResult } = t;
  const [note, setNote] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [confirmUse, setConfirmUse] = useState(false);
  const [focus, setFocus] = useState<{ id: number; n: number } | null>(null);

  const byId = useMemo(() => new Map((data?.nodes ?? []).map((n) => [n.id, n])), [data]);
  const states = useMemo(() => {
    if (!data) return new Map<number, NodeState>();
    return nodeStates(data, result, showResult, saved?.alloc);
  }, [data, result, showResult, saved]);
  // the level Optimise plans for (the one set, at least the tree's own; default the tree's own) and the
  // points the run places: from your tree what that level has that the tree doesn't use, from scratch all
  const scratch = settings.mode === "scratch";
  const level = data
    ? Math.min(settings.level != null && settings.level >= data.level ? settings.level : data.level, 100)
    : 100;
  const atLevel = data ? availableAt(data.available, data.level, level, data.quest_levels) : 0;
  const points = data ? (scratch ? atLevel : Math.max(atLevel - data.points, 0)) : 0;
  const matches = useMemo(() => (data ? searchNodes(data.nodes, query) : []), [data, query]);

  const opt = useOptimiseRun(t, { level, atLevel, onStart: () => setConfirmUse(false) });
  useEffect(() => onRunning?.(opt.running), [opt.running]); // eslint-disable-line react-hooks/exhaustive-deps
  useReloadOnChange(t, { charKey, active, running: opt.running, onReload: () => setConfirmUse(false) });

  const mark = (n: TreeNode, kind: "required" | "avoid") => {
    if (!data) return;
    const why = markBlock(n, data);
    if (why) {
      setNote(`${n.n}: ${why}`);
      return;
    }
    setNote(null);
    t.setMarks(toggleMark(marks, n.id, kind));
  };

  if (status?.problem) {
    return (
      <div className="tree-main">
        <div className="note warn tree-msg">Path of Building can't run: {status.problem}</div>
      </div>
    );
  }

  // the optimiser (the rail, read first): the tree in use, Optimise and its result
  const planning = (
    <TreePlanning
      t={t}
      opt={opt}
      byId={byId}
      note={note}
      setNote={setNote}
      onLocate={(id) => setFocus({ id, n: Date.now() })}
      confirmUse={confirmUse}
      setConfirmUse={setConfirmUse}
      level={level}
      points={points}
      onCharacterChanged={onCharacterChanged}
    />
  );

  return (
    <div className="tree-main">
      <div className="tree-canvas-wrap">
        {data ? (
          <TreeCanvas data={data} states={states} marks={marks} matches={matches} focus={focus} onMark={mark} />
        ) : (
          <div className="muted tree-msg">{t.err ? "" : "Loading the passive tree from Path of Building…"}</div>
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
          {query && (
            <span className="muted small">
              {matches.length} found{matches.length ? " · Enter to step through" : ""}
            </span>
          )}
        </div>
        <TreeLegend changes={!!result && showResult} />
      </div>
      {rail ? createPortal(<div className="tree-panel tree-panel-rail">{planning}</div>, rail) : null}
      <aside className="tree-panel">
        {!rail && planning}
        {side}
      </aside>
    </div>
  );
}

/** What the node colours mean (with the result's added / removed when it's drawn), and the mouse. */
function TreeLegend({ changes }: { changes: boolean }) {
  return (
    <div className="tree-legend small">
      <span>
        <i className="lg kept" /> {changes ? "kept" : "allocated"}
      </span>
      {changes && (
        <>
          <span>
            <i className="lg added" /> added
          </span>
          <span>
            <i className="lg removed" /> removed
          </span>
        </>
      )}
      <span>
        <i className="lg req" /> required
      </span>
      <span>
        <i className="lg avoid" /> avoid
      </span>
      <span className="muted">click: require · right-click: avoid · drag: move · wheel: zoom</span>
    </div>
  );
}
