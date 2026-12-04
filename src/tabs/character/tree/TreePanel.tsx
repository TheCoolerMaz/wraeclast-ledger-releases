// Tree tab: the panels' pieces (build line, saved tree in use, marks, result, Send to game).
import { useEffect, useState } from "react";
import { api } from "../../../api";
import { CURRENT_VARIANT, variantName, type CharacterView } from "../../../api/characters";
import { prefs } from "../../../lib/prefs";
import type { OptimiseResult, PlannerBuild, TreeData, TreeNode } from "../../../api/tree";
import type { PobBuild } from "../../../api/pob";
import { copyText } from "../../../lib/clipboard";
import { change } from "./treeView";
import { shownStats, fmt, fmtGold, resultHeadline } from "./treeShared";

export function TreeBuildLine({
  build,
  data,
  error,
  dpsNow,
  skillsLoaded,
  character,
  running,
  onPicked,
  onChanged,
  onError,
}: {
  build: PobBuild | null;
  data: TreeData | null;
  error: string | null;
  dpsNow: number;
  skillsLoaded: boolean;
  character: CharacterView | null;
  running: boolean;
  /** The saved tree in use deleted: reload. */
  onPicked: () => void;
  /** The character changed without changing the build (a tree renamed). */
  onChanged: (c: CharacterView) => void;
  onError: (e: string | null) => void;
}) {
  const picker = character && (
    <VariantRow character={character} running={running} onPicked={onPicked} onChanged={onChanged} onError={onError} />
  );
  if (error)
    return (
      <>
        {picker}
        <div className="error inline">
          {character ? `${character.name} (${variantName(character)})` : "The saved build"} didn't load: {error}
        </div>
      </>
    );
  if (!build)
    return (
      <div className="note small">
        No build: the tree is Path of Building's default. Add a character above to optimise its tree.
      </div>
    );
  return (
    <div className="small tree-buildline">
      {picker}
      {dpsNow <= 0 && (
        <div className="note warn small">
          {skillsLoaded
            ? "None of the build's skills does damage in Path of Building, so DPS can't be optimised. Check the skill setup in PoB (gems, weapon), export again and update the character."
            : `Path of Building gives this build 0 DPS (${build.main_skill ? `main skill ${build.main_skill}` : "no main skill"}): pick the DPS skill above (or under "DPS from" below).`}
        </div>
      )}
      {build.items.length === 0 && (
        <div className="note warn small">
          No gear in this build, so its numbers leave out your items. Update the character from the game, or re-export
          it from Path of Building with "Items and Skills" ticked.
        </div>
      )}
      <span className="muted">
        {[
          // a saved tree for another level is the character at that level: say so
          data &&
          character &&
          character.active !== CURRENT_VARIANT &&
          character.variants.find((v) => v.id === character.active)?.level != null &&
          data.level !== character.summary?.level
            ? `level ${data.level} tree (${character.name} is level ${character.summary?.level ?? "?"})`
            : data
              ? `level ${data.level}`
              : null,
          data
            ? data.available > data.points
              ? `${data.points} of ${data.available} points spent`
              : `${data.points} points on the tree`
            : null,
          data ? `tree ${data.version.replace("_", ".")}` : null,
        ]
          .filter(Boolean)
          .join(" · ")}
      </span>
    </div>
  );
}

/** The saved tree in use (picked in the Trees list): rename / delete. */
function VariantRow({
  character: c,
  running,
  onPicked,
  onChanged,
  onError,
}: {
  character: CharacterView;
  running: boolean;
  onPicked: () => void;
  onChanged: (c: CharacterView) => void;
  onError: (e: string | null) => void;
}) {
  const [renaming, setRenaming] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  useEffect(() => {
    setRenaming(null);
    setConfirmDelete(false);
  }, [c.id, c.active]);
  const own = c.active !== CURRENT_VARIANT;
  const name = variantName(c);
  const rename = async () => {
    if (renaming == null) return;
    onError(null);
    try {
      onChanged(await api.variantRename(c.id, c.active, renaming));
      setRenaming(null);
    } catch (e) {
      onError(String(e));
    }
  };
  const remove = async () => {
    onError(null);
    try {
      await api.variantDelete(c.id, c.active);
      onPicked();
    } catch (e) {
      onError(String(e));
    }
  };
  const dropped = c.variants.find((v) => v.id === c.active)?.dropped.length ?? 0;
  return (
    <div className="tree-variant">
      {own && renaming == null && !confirmDelete && (
        <div className="tree-row small">
          <span className="muted">Tree "{name}"</span>
          <button className="linkbtn small" disabled={running} onClick={() => setRenaming(name)}>
            rename
          </button>
          <button className="linkbtn small del" disabled={running} onClick={() => setConfirmDelete(true)}>
            delete
          </button>
        </div>
      )}
      {renaming != null && (
        <form
          className="tree-row"
          onSubmit={(e) => {
            e.preventDefault();
            rename();
          }}
        >
          <input autoFocus value={renaming} maxLength={60} onChange={(e) => setRenaming(e.target.value)} />
          <button type="submit" disabled={!renaming.trim()}>
            Rename
          </button>
          <button type="button" onClick={() => setRenaming(null)}>
            Cancel
          </button>
        </form>
      )}
      {confirmDelete && (
        <div className="tree-row small">
          Delete the "{name}" tree of {c.name}? This can't be undone.
          <button onClick={remove}>Delete</button>
          <button onClick={() => setConfirmDelete(false)}>Keep</button>
        </div>
      )}
      {dropped > 0 && (
        <div className="note warn small">
          {dropped} of this tree's nodes don't connect on {c.name}'s current build (a weapon-set point or jewel it
          relied on changed), so Path of Building left them out.
        </div>
      )}
    </div>
  );
}

export function MarkList({
  title,
  ids,
  byId,
  onRemove,
  onLocate,
}: {
  title: string;
  ids: number[];
  byId: Map<number, TreeNode>;
  onRemove: (id: number) => void;
  onLocate: (id: number) => void;
}) {
  if (!ids.length) return null;
  return (
    <div className="tree-marks">
      <h4>
        {title} ({ids.length})
      </h4>
      {ids.map((id) => (
        <div key={id} className="tree-mark">
          <button className="linkbtn" onClick={() => onLocate(id)} title="Show on the tree">
            {byId.get(id)?.n ?? `node ${id} (not in this tree)`}
          </button>
          <button className="linkbtn muted" onClick={() => onRemove(id)} title="Unmark">
            ×
          </button>
        </div>
      ))}
    </div>
  );
}

export function ResultPanel({
  r,
  build,
  showResult,
  setShowResult,
  confirmUse,
  setConfirmUse,
  stale,
  onClear,
  character,
  onSave,
  onApply,
}: {
  r: OptimiseResult;
  build: PobBuild | null;
  showResult: boolean;
  setShowResult: (b: boolean) => void;
  confirmUse: boolean;
  /** Run against a build other than the saved one (replaced on the Character tab, or this result used). */
  stale: boolean;
  onClear: () => void;
  setConfirmUse: (b: boolean) => void;
  character: CharacterView | null;
  /** Save the result's tree as a named tree of the character (for the result's level); true if saved. */
  onSave: (name: string) => Promise<boolean>;
  /** Make the result's tree the character's own tree. */
  onApply: () => void;
}) {
  const [naming, setNaming] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const label = (s: string) => build?.stats.find((d) => d.stat === s)?.label ?? s;
  const rows = shownStats(r.dps_stat).filter(
    (s) => (r.before[s] ?? 0) !== 0 || (r.after[s] ?? 0) !== 0 || /Resist$/.test(s),
  );
  const unmet = r.floors.filter((f) => !f.met);
  const kept = r.floors.filter((f) => f.keep && f.met).map((f) => (f.stat === r.dps_stat ? "DPS" : label(f.stat)));
  const own = character?.summary?.level ?? null;
  // a tree for a later level is saved for it; only one at the character's own level can become its tree
  const later = r.level != null && own != null && r.level !== own;
  const changed = r.added.length > 0 || r.removed.length > 0;
  const act = !!character && !stale && changed && naming == null && !confirmUse;
  return (
    <div className="tree-result">
      <div className="tree-row">
        <h4>Result</h4>
        <div className="seg">
          <button className={showResult ? "on" : ""} onClick={() => setShowResult(true)}>
            Result
          </button>
          <button className={!showResult ? "on" : ""} onClick={() => setShowResult(false)}>
            Your tree
          </button>
        </div>
      </div>
      {stale && (
        <div className="note small">
          This result is from an earlier tree or build. Optimise again for the one in use.
        </div>
      )}
      <div className="tree-headline">{resultHeadline(r, own ?? undefined)}</div>
      {r.timed_out && (
        <div className="muted small">
          Quick search: the best tree found in ~{Math.round(r.seconds)} s. Thorough keeps looking until nothing helps
          (minutes on a big tree).
        </div>
      )}
      <div className="tree-row">
        {act && character && !later && (
          <button
            className="primary"
            onClick={() => setConfirmUse(true)}
            title={`Make this ${character.name}'s own tree (gear, skills and the rest of the build stay)`}
          >
            Apply to {character.name}
          </button>
        )}
        {act && character && (
          <button
            className={later ? "primary" : ""}
            onClick={() => setNaming(later ? `Level ${r.level}` : `Optimised ${r.points} pts`)}
            title={`Keep this tree as a named tree of ${character.name}${later ? ` for level ${r.level}` : ""}, next to its own; pick it under Trees to use it (Send to game sends the tree in use)`}
          >
            {later ? `Save as level ${r.level} tree…` : "Save as tree…"}
          </button>
        )}
        {changed && (
          <button onClick={() => copyText(r.code)} title="Your build with this tree, to import in Path of Building">
            Copy build code
          </button>
        )}
        <button
          className="linkbtn small"
          onClick={onClear}
          title="Remove this result (it's otherwise kept until the next run)"
        >
          clear
        </button>
      </div>
      {naming != null && character && (
        <form
          className="tree-row"
          onSubmit={async (e) => {
            e.preventDefault();
            setSaving(true);
            const ok = await onSave(naming.trim());
            setSaving(false);
            if (ok) setNaming(null);
          }}
        >
          <input
            autoFocus
            value={naming}
            maxLength={60}
            onChange={(e) => setNaming(e.target.value)}
            aria-label="Tree name"
          />
          <button type="submit" disabled={saving || !naming.trim()}>
            {saving ? "Saving…" : "Save"}
          </button>
          <button type="button" onClick={() => setNaming(null)}>
            Cancel
          </button>
        </form>
      )}
      {confirmUse && character && (
        <div className="tree-row small">
          Replace {character.name}&apos;s own tree with this one?
          {r.removed.length ? ` ${r.removed.length} of its nodes are refunded; its` : " Its"} current tree is gone
          unless it&apos;s saved as a tree first (Copy build code keeps a copy too); saved trees stay.
          <button onClick={onApply}>Apply</button>
          <button onClick={() => setConfirmUse(false)}>Cancel</button>
        </div>
      )}
      {unmet.length > 0 && (
        <div className="note warn small">
          {unmet.some((f) => f.keep) ? "Couldn't keep " : "Floors not met: "}
          {unmet
            .map(
              (f) => `${f.stat === r.dps_stat ? "DPS" : label(f.stat)} ${fmt(f.stat, f.after)} < ${fmt(f.stat, f.min)}`,
            )
            .join(", ")}
        </div>
      )}
      {!changed && (
        <div className="note small">
          Nothing on the tree changed the score: no node raises a weighted stat (or helps a floor) for this build. Check
          the weights; a stat your build has at 0 (marked "0 now") may not be raised by any node.
        </div>
      )}
      {r.dropped?.length > 0 && (
        <div className="note warn small">
          Path of Building didn&apos;t keep {r.dropped.length} of the chosen nodes when the tree was applied (its
          pathing rules); the stats and code below are what it kept.
        </div>
      )}
      {Math.abs(r.objective - r.objective_search) > 1e-3 * Math.max(1, Math.abs(r.objective)) && (
        <div className="note warn small">
          The search scored this tree {r.objective_search.toFixed(3)}, Path of Building&apos;s full recalculation{" "}
          {r.objective.toFixed(3)}: something on this build isn&apos;t scored the way PoB applies it, so the result may
          not be an improvement.
        </div>
      )}
      {(r.held_sockets?.length ?? 0) > 0 && (
        <div className="note small">
          Kept:{" "}
          {r
            .held_sockets!.map((h) => `${h.jewel}'s socket (holds ${h.nodes} node${h.nodes === 1 ? "" : "s"})`)
            .join(", ")}
          . Refunding it drops what it holds.
        </div>
      )}
      {!r.attributes_met && (
        <div className="note warn small">
          Attribute requirements not met with this tree (see Str / Dex / Int below).
        </div>
      )}
      <table className="tree-stats">
        <thead>
          <tr>
            <th />
            <th
              title={
                later
                  ? `Your tree at level ${r.level} (its skill gem levels and life), so each change is the passives' own`
                  : undefined
              }
            >
              {later ? `yours at ${r.level}` : "now"}
            </th>
            <th>result</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((s) => {
            const c = change(r.before[s], r.after[s]);
            const lower = build?.stats.find((d) => d.stat === s)?.lower_better;
            const good = lower ? c.abs < 0 : c.abs > 0;
            return (
              <tr key={s}>
                <td>{label(s)}</td>
                <td className="num">{fmt(s, r.before[s])}</td>
                <td className="num">{fmt(s, r.after[s])}</td>
                <td className={"num " + (c.abs === 0 ? "muted" : good ? "up" : "down")}>
                  {c.abs === 0
                    ? ""
                    : c.pct != null && !/Resist$/.test(s)
                      ? `${c.pct > 0 ? "+" : ""}${c.pct.toFixed(1)}%`
                      : `${c.abs > 0 ? "+" : ""}${fmt(s, c.abs)}`}
                </td>
              </tr>
            );
          })}
          {(["Str", "Dex", "Int"] as const)
            .filter((a) => r.after[`Req${a}`])
            .map((a) => (
              <tr key={`req${a}`} className="muted">
                <td>{label(a)} required</td>
                <td className="num">{fmt(a, r.before[`Req${a}`])}</td>
                <td className="num">{fmt(a, r.after[`Req${a}`])}</td>
                <td />
              </tr>
            ))}
        </tbody>
      </table>
      <details className="tree-fold small">
        <summary>Run details</summary>
        <div className="muted small">
          {r.points}/{r.budget} points{r.unspent > 0 ? ` (${r.unspent} unspent: nothing left that helps)` : ""} ·{" "}
          {r.added.length} added, {r.removed.length} removed
          {(r.refunds ?? 0) > 0 && r.refund_gold != null ? ` · refunds ${fmtGold(r.refund_gold)}` : ""} · score{" "}
          {r.objective_before.toFixed(3)} → {r.objective.toFixed(3)}
          {kept.length > 0 && unmet.length === 0 ? ` · ${kept.join(" and ")} kept at least as now` : ""}
        </div>
        <div className="muted small">
          {r.evals.toLocaleString()} PoB calcs ({r.eval_ms?.toFixed(1) ?? "?"} ms each), {r.seconds.toFixed(0)} s
          {r.reworks ? ` · ${r.reworks} branch cuts tried, ${r.rework_wins ?? 0} kept` : ""}
          {r.workers ? ` on ${r.workers + 1} PoB processes` : ""}
          {r.stopped ? " · stopped: best so far" : ""}
          {r.memory_stopped ? " · stopped at the memory limit (3 GB): best so far" : ""}
          {r.attribute ? ` · added attribute nodes: ${r.attribute}` : ""}
          {r.main_skill ? ` · DPS from ${r.main_skill}` : ""}
        </div>
      </details>
    </div>
  );
}

const PLANNER_DIR_KEY = "tree.plannerDir";

/** Send to game / Copy .build / the BuildPlanner folder, for any Build Planner file `make` builds. */
export function PlannerSend({
  make,
  owner,
  name,
  what,
  note,
  label = "Send to game",
}: {
  make: () => Promise<PlannerBuild>;
  /** The character the file belongs to: each character's sends replace only its own file. */
  owner?: string;
  name?: string;
  what: string;
  note?: string;
  label?: string;
}) {
  const [dir, setDir] = useState<string>(() => prefs.getStr(PLANNER_DIR_KEY) ?? "");
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string; path?: string } | null>(null);
  useEffect(() => {
    if (dir) return;
    api
      .plannerDir()
      .then((d) => d && setDir(d))
      .catch(() => {});
  }, [dir]);
  const send = async () => {
    if (!dir) {
      setEditing(true);
      setMsg({ ok: false, text: "Set the game's BuildPlanner folder first." });
      return;
    }
    setBusy(true);
    setMsg(null);
    try {
      const path = await api.plannerSend(dir, await make(), owner);
      setMsg({
        ok: true,
        text: `Sent: in game it shows on the passive tree as "${name ?? "Wraeclast Ledger"}". The next send replaces it.`,
        path,
      });
    } catch (e) {
      setMsg({ ok: false, text: String(e) });
    } finally {
      setBusy(false);
    }
  };
  const copy = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const ok = await copyText(JSON.stringify(await make(), null, 1));
      setMsg(
        ok
          ? { ok: true, text: "Copied: save it as a .build file to upload at pathofexile2.com/my-account/builds." }
          : { ok: false, text: "Couldn't write the clipboard." },
      );
    } catch (e) {
      setMsg({ ok: false, text: String(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="tree-game">
      {note && <div className="muted small">{note}</div>}
      <div className="tree-row">
        <button onClick={send} disabled={busy} title={what}>
          {busy ? "Working…" : label}
        </button>
        <button onClick={copy} disabled={busy} title="The same Build Planner JSON, for the website's build upload">
          Copy .build
        </button>
        <button className="linkbtn small" onClick={() => setEditing((e) => !e)} title={dir || "No folder set"}>
          folder
        </button>
      </div>
      {editing && (
        <div className="tree-row">
          <input
            className="tree-dir"
            value={dir}
            placeholder=".../Documents/My Games/Path of Exile 2/BuildPlanner"
            onChange={(e) => {
              setDir(e.target.value);
              prefs.setStr(PLANNER_DIR_KEY, e.target.value);
            }}
          />
        </div>
      )}
      {msg && (
        <div className={`note small${msg.ok ? "" : " warn"}`} title={msg.path ? `Written to ${msg.path}` : undefined}>
          {msg.text}
        </div>
      )}
    </div>
  );
}
