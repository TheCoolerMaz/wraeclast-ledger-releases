// Character tab, the bar over the views: the character switcher, the active character's actions (update,
// rename, copy as plan, delete) and the drawers they open under it.
import { Menu } from "../../components/Menu";
import { CURRENT_VARIANT, variantName, type CharacterList, type CharacterView } from "../../api/characters";
import type { PobBuild, PobStatus, TreeCheck } from "../../api/pob";
import { buildChanges } from "./characterShared";
import type { CharacterActions, View } from "./useCharacter";

/** The character switcher, with "+ New character or plan…" last. */
export function CharacterPicker({
  list,
  c,
  a,
  locked,
  treeRunning,
}: {
  list: CharacterList | null;
  c: CharacterView | null;
  a: CharacterActions;
  locked: boolean;
  treeRunning: boolean;
}) {
  return (
    <div className="ch-top ch-top-who">
      {list && (
        // the name shows as the switcher's face (sized to it); the select over it takes the clicks
        <label className="ch-pick-wrap">
          <span className="ch-pick-face" aria-hidden>
            {a.showNew || !c ? (a.none ? "Add a character" : "New character or plan") : c.name}
          </span>
          <select
            className="ch-pick"
            value={a.showNew ? "new" : (c?.id ?? "new")}
            disabled={locked}
            title={
              treeRunning
                ? "Stop the tree run to pick another character"
                : "The character the Items, Tree and Skills views (and Trade's comparisons) use"
            }
            onChange={(e) => {
              const v = e.target.value;
              if (v === "new") return a.pickNew(a.defaultFrom);
              if (a.edit?.kind === "new") a.setEdit(null);
              if (v !== c?.id) a.activate(v);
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
  );
}

/** The active character's actions: its update and the More menu. */
export function CharacterActs({ c, a, locked }: { c: CharacterView | null; a: CharacterActions; locked: boolean }) {
  return (
    <div className="ch-top ch-top-acts">
      {c && !a.showNew && (
        <span className="ch-acts">
          {a.edit?.kind !== "update" && !c.template && !(c.game_hash && a.hasGame) && (
            <button
              disabled={locked}
              onClick={() => a.setEdit({ kind: "update", preview: null })}
              title="Paste a newer Path of Building code for this character. Saved trees are kept."
            >
              Update from a PoB code
            </button>
          )}
          <Menu
            label={`More actions for ${c.name}`}
            disabled={locked}
            items={[
              { label: "Rename…", onClick: () => a.setRenaming(c.name), disabled: a.renaming != null },
              {
                label: "Copy as plan",
                onClick: a.copyPlan,
                title: "A plan with the same build and trees: change its level and gear without touching this one",
              },
              { label: "Delete…", onClick: () => a.setConfirmDelete(true), danger: true },
            ]}
          />
        </span>
      )}
    </div>
  );
}

/** What opens under the bar: rename, confirm delete, the update form, what to do after an update, and
 *  the last error. */
export function CharacterDrawers({
  c,
  b,
  status,
  a,
  setView,
}: {
  c: CharacterView | null;
  b: PobBuild | null;
  status: PobStatus | null;
  a: CharacterActions;
  setView: (v: View) => void;
}) {
  const { renaming, setRenaming, busy } = a;
  return (
    <div className="ch-drawers">
      {renaming != null && c && (
        <form
          className="row ch-drawer"
          onSubmit={(e) => {
            e.preventDefault();
            a.rename();
          }}
        >
          <input
            className="ch-name-input"
            autoFocus
            value={renaming}
            maxLength={60}
            onChange={(e) => setRenaming(e.target.value)}
          />
          <button type="submit" disabled={busy || !renaming.trim()}>
            Rename
          </button>
          <button type="button" onClick={() => setRenaming(null)}>
            Cancel
          </button>
        </form>
      )}
      {c && !a.showNew && a.confirmDelete && (
        <div className="row ch-drawer ch-confirm">
          <span className="small">
            Delete {c.name} and its {c.variants.length + 1} tree{c.variants.length ? "s" : ""}? This can't be undone.
          </span>
          <button className="danger" disabled={busy} onClick={a.remove}>
            Delete
          </button>
          <button onClick={() => a.setConfirmDelete(false)}>Keep</button>
        </div>
      )}
      {c && !a.showNew && a.edit?.kind === "update" && <UpdateDrawer c={c} b={b} a={a} />}
      {c && a.updated && !a.edit && (
        <div className="ch-drawer row small ch-updated">
          <span>Updated {a.updated}. Next:</span>
          <button
            className="linkbtn strong"
            onClick={() => {
              setView("tree");
              a.setUpdated(null);
            }}
            title="The Tree view's Optimise: the best tree for the new build"
          >
            optimise its tree
          </button>
          <button
            className="linkbtn"
            onClick={() => {
              setView("skills");
              a.setUpdated(null);
            }}
            title="The Skills view: supports that would add DPS to the DPS skill, its next level and quality"
          >
            check its gems
          </button>
          <button className="linkbtn" onClick={() => a.setUpdated(null)}>
            dismiss
          </button>
        </div>
      )}
      {(a.err || status?.error) && (
        <div className="error inline ch-err">
          {a.err ?? `${c ? c.name : "The saved build"} didn't load: ${status?.error}`}
        </div>
      )}
    </div>
  );
}

/** Updating a character: a newer PoB code pasted (or the build fetched from the game), then what changes. */
function UpdateDrawer({ c, b, a }: { c: CharacterView; b: PobBuild | null; a: CharacterActions }) {
  const { edit, code, busy } = a;
  return (
    <div className="ch-drawer">
      {edit?.kind === "update" && (
        <form
          className="ch-edit"
          onSubmit={(e) => {
            e.preventDefault();
            if (edit.preview) a.update();
            else a.check();
          }}
        >
          {!edit.game && (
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
                  a.setCode(e.target.value);
                  if (edit.preview) a.setEdit({ kind: "update", preview: null, id: c.id });
                }}
              />
            </>
          )}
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
                a.setEdit(null);
                a.setCode("");
              }}
              disabled={busy}
            >
              Cancel
            </button>
          </div>
        </form>
      )}
    </div>
  );
}

export function Changes({
  now,
  next,
  variant,
  keeps,
  trees,
}: {
  now: PobBuild;
  next: PobBuild;
  variant: string | null;
  keeps: number;
  trees: TreeCheck[] | null;
}) {
  // the shown build is the active variant's: compare the tree count with the character's own
  const lines = buildChanges(now, next);
  return (
    <div className="note ch-changes">
      {lines.length ? (
        <>
          <div>What changes{variant ? ` (stats and passives compared with the "${variant}" tree)` : ""}:</div>
          <ul>
            {lines.map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
        </>
      ) : (
        <div>Nothing PoB shows changes.</div>
      )}
      {trees
        ? trees.length > 0 && (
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
        : keeps > 0 && (
            <div className="muted small">
              {keeps} tree variant{keeps > 1 ? "s are" : " is"} re-applied to the new build.
            </div>
          )}
    </div>
  );
}
