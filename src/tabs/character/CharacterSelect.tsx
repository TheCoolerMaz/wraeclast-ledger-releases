// The active character and tree variant, picked once and used by the Character, Tree and Trade
// tabs (src-tauri/src/characters.rs). A select of every character's variants; picking one makes it
// the active build and calls `onChanged` so the tab reloads its build.
import { useEffect, useState } from "react";
import { api } from "../../api";
import { CURRENT_VARIANT, type CharacterList, type CharacterView } from "../../api/characters";

export function CharacterSelect({
  active,
  onChanged,
  disabled,
  title,
}: {
  active: CharacterView | null | undefined;
  onChanged: () => void;
  disabled?: boolean;
  title?: string;
}) {
  const [list, setList] = useState<CharacterList | null>(null);
  const [err, setErr] = useState<string | null>(null);
  // the list again whenever the active build changes (renamed, a variant saved elsewhere …)
  useEffect(() => {
    let live = true;
    api.charactersList().then(
      (l) => live && setList(l),
      (e) => live && setErr(String(e)),
    );
    return () => {
      live = false;
    };
  }, [active?.key, active?.name, active?.variants.length]);
  if (!list || list.characters.length === 0) return null;
  const value = active ? `${active.id}|${active.active}` : "";
  const pick = async (v: string) => {
    const [id, variant] = v.split("|");
    setErr(null);
    try {
      await api.characterActivate(id, variant);
      onChanged();
    } catch (e) {
      setErr(String(e));
    }
  };
  return (
    <>
      <select
        className="char-select"
        value={value}
        disabled={disabled}
        title={title ?? "The character and tree variant the Character, Tree and Trade tabs use"}
        onChange={(e) => pick(e.target.value)}
      >
        {!active && <option value="">pick a character</option>}
        {list.characters.map((c) => (
          <optgroup key={c.id} label={c.name}>
            {[{ id: CURRENT_VARIANT, name: "Current", dropped: [] as number[] }, ...c.variants].map((v) => (
              <option key={v.id} value={`${c.id}|${v.id}`}>
                {c.name} · {v.name}
                {v.dropped.length ? ` (${v.dropped.length} don't connect)` : ""}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
      {err && <span className="error inline">{err}</span>}
    </>
  );
}
