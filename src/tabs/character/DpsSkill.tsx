// The character's DPS skill: the skill group whose DPS counts wherever its build is loaded (the
// Character tab, Trade's "vs your build", Find best, the Tree tab's "DPS from"). Stored on the
// character (characters.rs `dps_skill`); without a choice, PoB's main skill, or the strongest when
// PoB's has no DPS (PoB's import makes the group with the most gems the main skill).
import { useState } from "react";
import { api } from "../../api";
import type { CharacterView } from "../../api/characters";
import type { PobBuild } from "../../api/pob";

export function DpsSkillSelect({
  build,
  character,
  onChanged,
  disabled,
}: {
  build: PobBuild;
  character: CharacterView;
  onChanged: () => void;
  disabled?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  if (build.dps_stat === "FullDPS")
    return (
      <span
        className="muted small"
        title='Skills ticked "Include in Full DPS" in Path of Building count together, so the main skill doesn&apos;t decide the DPS'
      >
        DPS: Full DPS
      </span>
    );
  const groups = build.skill_groups ?? [];
  const chosen = build.dps_skill_chosen ? (character.dps_skill ?? "") : "";
  const auto = build.dps_skill_chosen
    ? "PoB's main skill, or the strongest"
    : build.pob_main_skill
      ? `${build.main_skill}: the strongest, PoB's ${build.pob_main_skill} has no DPS`
      : `${build.main_skill ?? "none"}: PoB's main skill`;
  const pick = async (v: string) => {
    setBusy(true);
    setErr(null);
    try {
      await api.characterSetDpsSkill(character.id, v || null);
      onChanged();
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className="dps-skill">
      <label className="row" title="The skill whose damage counts for this character, everywhere in the app">
        <span className="field-label">DPS skill</span>
        <select value={chosen} disabled={busy || disabled} onChange={(e) => pick(e.target.value)}>
          <option value="">auto ({auto})</option>
          {groups.map((g) => (
            <option key={g.index} value={g.label} disabled={g.needs_level != null}>
              {g.label}
              {g.needs_level != null ? ` (needs level ${g.needs_level})` : ""}
            </option>
          ))}
        </select>
      </label>
      {build.dps_skill_missing && (
        <span className="warn-text small">
          {" "}
          {build.dps_skill_missing} isn't usable in this build: auto counts instead
        </span>
      )}
      {err && <span className="error inline"> {err}</span>}
    </span>
  );
}
