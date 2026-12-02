// Character tab: the gear-template form.
import { useEffect, useState } from "react";
import type { Archetypes, TemplateSpec } from "../../api/characters";

export function TemplateForm({
  arch,
  busy,
  onCreate,
  onCancel,
}: {
  arch: Archetypes | null;
  busy: boolean;
  onCreate: (spec: TemplateSpec, level: number, name: string) => void;
  onCancel?: () => void;
}) {
  const [id, setId] = useState("");
  const [cls, setCls] = useState("");
  const [asc, setAsc] = useState("");
  const [lvl, setLvl] = useState("60");
  const [mods, setMods] = useState("rare-2");
  const [name, setName] = useState("");
  const a = arch?.archetypes.find((x) => x.id === id) ?? arch?.archetypes[0] ?? null;
  useEffect(() => {
    if (!a) return;
    if (!id) setId(a.id);
    setCls(a.class);
    setAsc(a.ascendancy);
  }, [a?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!arch) return <div className="muted">Reading the templates from Path of Building…</div>;
  const ascs = arch.classes.find((c) => c.name === cls)?.ascendancies ?? [];
  const n = parseInt(lvl, 10);
  return (
    <form
      className="ch-edit ch-template"
      onSubmit={(e) => {
        e.preventDefault();
        if (a) onCreate({ archetype: a.id, class: cls, ascendancy: asc || null, mods }, n, name);
      }}
    >
      <div className="ch-actions">
        <label className="small-label muted">
          Template
          <select value={a?.id ?? ""} onChange={(e) => setId(e.target.value)}>
            {arch.archetypes.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
          </select>
        </label>
        <label className="small-label muted">
          Class
          <select value={cls} onChange={(e) => (setCls(e.target.value), setAsc(""))}>
            {arch.classes.map((c) => (
              <option key={c.name}>{c.name}</option>
            ))}
          </select>
        </label>
        <label className="small-label muted">
          Ascendancy
          <select value={asc} onChange={(e) => setAsc(e.target.value)}>
            <option value="">none</option>
            {ascs.map((x) => (
              <option key={x}>{x}</option>
            ))}
          </select>
        </label>
        <label className="small-label muted">
          Level
          <input className="num" value={lvl} onChange={(e) => setLvl(e.target.value.replace(/[^0-9]/g, ""))} />
        </label>
        <label className="small-label muted">
          Gear
          <select value={mods} onChange={(e) => setMods(e.target.value)}>
            {arch.modes.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      {a && (
        <div
          className="muted small"
          title="The best bases the level allows, the template's mods at the tier chosen (middle rolls), gems at the highest level allowed. No flasks, charms, jewels or ascendancy points."
        >
          {a.weapons.join(" + ")} · {a.defence} armour · {a.skills.join("; ")}
        </div>
      )}
      <div className="ch-actions">
        <input
          className="ch-name-input"
          placeholder="Name (default: ascendancy and level)"
          value={name}
          maxLength={60}
          onChange={(e) => setName(e.target.value)}
        />
        <button type="submit" disabled={busy || !a || !(n >= 1 && n <= 100)}>
          {busy ? "Building in PoB…" : "Create plan"}
        </button>
        {onCancel && (
          <button type="button" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}
