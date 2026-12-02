// Build-aware trade (src-tauri/src/pob.rs): the user's PoB build (one code, kept until replaced
// or cleared), the "vs your build" line on each listing card, and sorting by a PoB stat. All
// local: scoring runs in a Path of Building process on this machine, never on the network.
import { variantName } from "../../api/characters";
import type { ListingRow } from "../../api/trade";
import type { PobBuild, PobScore, PobStatDef, PobStatus } from "../../api/pob";
import { CharacterSelect } from "../character/CharacterSelect";

/** Sort choice: "price" = the site's order (cheapest first), else a PoB stat id. */
export const PRICE_SORT = "price";
export type SortMode = "gain" | "perdiv";

/** One stat's change with the item in a slot. `better` is signed so that > 0 is an improvement:
 *  percent for most stats; points for resistances and stats the build has none of now. */
export interface Delta {
  stat: string;
  label: string;
  value: number;
  unit: "%" | "pts" | "abs";
  better: number;
}

export function delta(build: PobBuild, def: PobStatDef, v: number | undefined): Delta | null {
  if (v == null || !Number.isFinite(v)) return null;
  const b = build.base[def.stat] ?? 0;
  const res = /Resist$/.test(def.stat);
  if (res || Math.abs(b) < 1e-9) {
    const d = v - b;
    return { stat: def.stat, label: def.label, value: d, unit: res ? "pts" : "abs", better: def.lower_better ? -d : d };
  }
  const p = (v / b - 1) * 100;
  return { stat: def.stat, label: def.label, value: p, unit: "%", better: def.lower_better ? -p : p };
}

function statDef(build: PobBuild, stat: string): PobStatDef {
  return build.stats.find((s) => s.stat === stat) ?? { stat, label: stat, lower_better: false };
}

/** The slot where the item does most for `stat` (rings: Ring 1 or Ring 2). Slots equal on it
 *  (within NOISE) are told apart by Effective Hit Pool, then the build's DPS, so a ring that
 *  doesn't change DPS goes in the slot where it costs no defence. */
export function bestSlot(score: PobScore, build: PobBuild, stat: string) {
  const defs = [stat, "TotalEHP", build.dps_stat].map((s) => statDef(build, s));
  let best: { slot: PobScore["slots"][number]; d: Delta | null; keys: number[] } | null = null;
  for (const s of score.slots) {
    const keys = defs.map((def) => delta(build, def, s.stats[def.stat])?.better ?? -Infinity);
    const wins = () => {
      for (let i = 0; i < keys.length; i++) {
        if (Math.abs(keys[i] - best!.keys[i]) > NOISE || (keys[i] === -Infinity) !== (best!.keys[i] === -Infinity))
          return keys[i] > best!.keys[i];
      }
      return false;
    };
    if (!best || wins()) best = { slot: s, d: delta(build, defs[0], s.stats[stat]), keys };
  }
  return best;
}

/** Rows in display order: the site's order, or by the stat's gain (best slot), or gain per
 *  Divine of asking price (only gains > 0 rank by it; the rest follow by gain). Unscored rows
 *  keep their order at the end. */
export function sortRows(
  rows: ListingRow[],
  scores: Record<string, PobScore>,
  build: PobBuild | null,
  stat: string,
  mode: SortMode,
): ListingRow[] {
  if (!build || stat === PRICE_SORT) return rows;
  const key = (r: ListingRow): [number, number] => {
    const s = scores[r.id];
    const g = s ? bestSlot(s, build, stat)?.d?.better : undefined;
    if (g == null) return [0, 0];
    if (mode === "perdiv" && g > 0 && r.price_div != null && r.price_div > 0) return [3, g / r.price_div];
    return [g > 0 ? 2 : 1, g];
  };
  return rows
    .map((r, i) => ({ r, i, k: key(r) }))
    .sort((a, b) => b.k[0] - a.k[0] || b.k[1] - a.k[1] || a.i - b.i)
    .map((x) => x.r);
}

function fmtDelta(d: Delta): string {
  const sign = d.value > 0 ? "+" : d.value < 0 ? "−" : "±";
  const a = Math.abs(d.value);
  const n =
    d.unit === "%"
      ? `${a.toFixed(a < 10 ? 1 : 0)}%`
      : a >= 100
        ? Math.round(a).toLocaleString()
        : a.toFixed(a < 10 ? 1 : 0).replace(/\.0$/, "");
  return `${sign}${n}${d.unit === "pts" ? " pts" : ""} ${d.label}`;
}

/** Stats every card line considers after the sort stat (non-zero ones only). */
function headline(build: PobBuild): string[] {
  return [
    build.dps_stat,
    "TotalEHP",
    "Life",
    "EnergyShield",
    "Spirit",
    "FireResist",
    "ColdResist",
    "LightningResist",
    "ChaosResist",
    "EffectiveMovementSpeedMod",
  ];
}
const MAX_CHIPS = 5;
/** Changes smaller than this (in their unit) aren't shown. */
const NOISE = 0.05;

/** "vs your build" line on a listing card. */
/** "put on <plan>": the listing into one of the slots it fits, when the active character is a plan. */
export interface PutOn {
  plan: string;
  busy: boolean;
  onPut: (slot: string) => void;
}

export function ScoreLine({
  score,
  build,
  stat,
  put,
}: {
  score: PobScore | undefined;
  build: PobBuild;
  stat: string;
  put?: PutOn;
}) {
  if (!score) return <div className="tr-build muted">Scoring in Path of Building…</div>;
  if (score.error)
    return (
      <div className="tr-build muted" title={score.text ?? undefined}>
        vs your build: {score.error}
      </div>
    );
  const sortStat = stat === PRICE_SORT ? build.dps_stat : stat;
  const best = bestSlot(score, build, sortStat);
  if (!best) return null;
  const chips: Delta[] = [];
  const add = (s: string) => {
    if (chips.length >= MAX_CHIPS || chips.some((c) => c.stat === s)) return;
    const d = delta(build, statDef(build, s), best.slot.stats[s]);
    if (d && (s === sortStat || Math.abs(d.value) >= NOISE)) chips.push(d);
  };
  add(sortStat);
  headline(build).forEach(add);
  const others = score.slots.filter((s) => s !== best.slot);
  const def = statDef(build, sortStat);
  return (
    <div
      className="tr-build"
      title="What this item does for your build (Path of Building's numbers), in the slot where it helps most"
    >
      <span className="muted">
        {best.slot.slot}
        {best.slot.replaces ? ` (replaces ${best.slot.replaces})` : " (empty)"}:
      </span>
      {chips.map((d) => (
        <span key={d.stat} className={d.better > NOISE ? "up" : d.better < -NOISE ? "down" : "muted"}>
          {fmtDelta(d)}
        </span>
      ))}
      {chips.length === 1 && Math.abs(chips[0].value) < NOISE && (
        <span className="muted">no change to the headline stats</span>
      )}
      {others.map((s) => {
        const d = delta(build, def, s.stats[sortStat]);
        return d ? (
          <span key={s.slot} className="muted">
            · {s.slot}: {fmtDelta(d)}
          </span>
        ) : null;
      })}
      {put && (
        <span className="tr-put">
          put on {put.plan}:{" "}
          {[best.slot, ...others].map((s) => (
            <button
              key={s.slot}
              className="linkbtn"
              disabled={put.busy}
              onClick={() => put.onPut(s.slot)}
              title={`Try it in ${put.plan}'s ${s.slot} (nothing is bought)`}
            >
              {s.slot}
            </button>
          ))}
        </span>
      )}
    </div>
  );
}

/** Left-panel row: the build listings are compared with (set on the Character tab). */
export function BuildLine({
  status,
  onCharacter,
  onPicked,
}: {
  status: PobStatus | null;
  onCharacter: () => void;
  onPicked: () => void;
}) {
  const b = status?.build;
  const c = status?.character ?? null;
  return (
    <div className="tp-build-wrap field-group">
      {/* label | control | link on the shared field grid, the build's summary on its own line under the
          control (beside the select it would be cut off) */}
      <div className="field">
        <span className="field-label">Build</span>
        {!status ? (
          <span className="muted">starting Path of Building…</span>
        ) : status.problem ? (
          <span className="muted" title={status.problem}>
            Path of Building can't run
          </span>
        ) : c ? (
          <CharacterSelect active={c} onChanged={onPicked} />
        ) : (
          <span className="muted" title="Listings aren't compared with your character">
            none
          </span>
        )}
        <span className="field-actions">
          <button
            className="linkbtn"
            onClick={onCharacter}
            title="Add, update or delete characters on the Character tab"
          >
            {c ? "Character tab" : "add on Character tab"}
          </button>
        </span>
        {c && b && (
          <span
            className="field-sub"
            title={[
              b.pob_main_skill
                ? `PoB's main skill, ${b.pob_main_skill}, has no DPS: ${b.main_skill} (the strongest) counts instead`
                : null,
              ...b.items.map((i) => `${i.slot}: ${i.name}`),
            ]
              .filter(Boolean)
              .join("\n")}
          >
            {[b.ascendancy ?? b.class, b.level != null ? `level ${b.level}` : null, b.main_skill]
              .filter(Boolean)
              .join(" · ")}
          </span>
        )}
      </div>
      {status?.error && (
        <div className="error inline">
          {c ? `${c.name} (${variantName(c)})` : "The saved build"} didn't load: {status.error}
        </div>
      )}
    </div>
  );
}

/** Right-panel header controls: sort by a PoB stat, by gain or gain per Divine. */
export function SortPicker({
  build,
  stat,
  mode,
  onStat,
  onMode,
}: {
  build: PobBuild;
  stat: string;
  mode: SortMode;
  onStat: (s: string) => void;
  onMode: (m: SortMode) => void;
}) {
  return (
    <span className="tr-sort">
      <span className="muted small-label">Sort</span>
      <select
        value={stat}
        onChange={(e) => onStat(e.target.value)}
        title="Sort the listings by what they do for your build"
      >
        <option value={PRICE_SORT}>Cheapest (site order)</option>
        {build.stats.map((s) => (
          <option key={s.stat} value={s.stat}>
            {s.label}
            {s.stat === build.dps_stat ? " (your DPS)" : ""}
          </option>
        ))}
      </select>
      {stat !== PRICE_SORT && (
        <select
          value={mode}
          onChange={(e) => onMode(e.target.value as SortMode)}
          title="Gain per Divine: the improvement divided by the price"
        >
          <option value="gain">most gain</option>
          <option value="perdiv">gain per div</option>
        </select>
      )}
    </span>
  );
}
