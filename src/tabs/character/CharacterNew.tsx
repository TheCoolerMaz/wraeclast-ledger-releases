// Character tab, a new character or plan: where its build comes from, and that source's form.
import type { CharacterList } from "../../api/characters";
import { TemplateForm } from "./CharacterForms";
import type { CharacterActions } from "./useCharacter";

/** The switch between the sources a build can come from, and the picked source's form. */
export function NewCharacter(props: { a: CharacterActions; list: CharacterList | null }) {
  const { a } = props;
  const { newFrom, none, busy } = a;
  return (
    <>
      <div className="seg small ch-new-seg">
        <button className={newFrom === "paste" ? "on" : ""} onClick={() => a.pickNew("paste")}>
          From a PoB code
        </button>
        <button
          className={newFrom === "template" ? "on" : ""}
          onClick={() => a.pickNew("template")}
          title="A character that doesn't exist yet, on template gear"
        >
          Plan from a template
        </button>
      </div>
      {newFrom === "template" && (
        <TemplateForm
          arch={a.arch}
          busy={busy}
          onCreate={a.newPlan}
          onCancel={none ? undefined : () => a.setEdit(null)}
        />
      )}
      {newFrom === "paste" && (
        <form
          className="ch-edit"
          onSubmit={(e) => {
            e.preventDefault();
            a.add();
          }}
        >
          <label className="small-label muted" htmlFor="ch-code">
            Build code (Path of Building: Import/Export Build → Generate, or a pobb.in code)
          </label>
          <textarea
            id="ch-code"
            autoFocus={!none}
            rows={5}
            placeholder="Paste a Path of Building build code"
            value={a.code}
            onChange={(e) => a.setCode(e.target.value)}
          />
          <div className="ch-actions">
            <input
              className="ch-name-input"
              placeholder="Name (default: ascendancy and level)"
              value={a.name}
              maxLength={60}
              onChange={(e) => a.setName(e.target.value)}
            />
            <button type="submit" disabled={busy || !a.code.trim()}>
              {busy ? "Loading in PoB…" : "Add character"}
            </button>
            {!none && (
              <button type="button" onClick={() => a.setEdit(null)} disabled={busy}>
                Cancel
              </button>
            )}
          </div>
        </form>
      )}
    </>
  );
}
