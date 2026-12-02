// "Find best" for a slot (src-tauri/src/trade/find_best.rs, pob/findbest.lua; a port of Path of
// Building's Trader "Find best"): what each stat that can roll on the slot's item is worth on your
// build, and a weighted-sum search for listings that beat your item. The trade site refuses
// weighted sums anonymously, so the search opens on the trade site in the browser (signed in
// there); the app sends nothing. All local: PoB runs on this machine.
import { useState } from "react";
import { api } from "../../api";
import { prefs } from "../../lib/prefs";
import type { CharacterView } from "../../api/characters";
import type { FindBestOut, FindBestRequest, PobBuild } from "../../api/pob";
import { DpsSkillSelect } from "../character/DpsSkill";
import { Help } from "../../components/Help";

const SLOTS = [
  "Weapon 1",
  "Weapon 2",
  "Helmet",
  "Body Armour",
  "Gloves",
  "Boots",
  "Amulet",
  "Ring 1",
  "Ring 2",
  "Belt",
];
/** The equipment slots offered: the second weapon set's too when it holds something. */
function slotsOf(build: PobBuild): string[] {
  const swap = ["Weapon 1 Swap", "Weapon 2 Swap"].filter((s) => build.items.some((i) => i.slot === s));
  return [...SLOTS.slice(0, 2), ...swap, ...SLOTS.slice(2)];
}

interface Opts {
  dps: number;
  ehp: number;
  /** One more stat with a weight (a PoB stat id), "" = none. */
  extra: string;
  extraWeight: number;
  resistances: boolean;
  attributes: boolean;
  corrupted: boolean;
  runes: boolean;
  minPct: number;
}
const DEFAULT_OPTS: Opts = {
  dps: 1,
  ehp: 1,
  extra: "",
  extraWeight: 1,
  resistances: true,
  attributes: true,
  corrupted: false,
  runes: false,
  minPct: 100,
};

function loadOpts(): Opts {
  return { ...DEFAULT_OPTS, ...prefs.getJson<Partial<Opts>>("trade.find.opts", {}) };
}

export function request(slot: string, o: Opts, dpsSkill?: string | null): FindBestRequest {
  const weights = [
    { stat: "dps", weight: o.dps },
    { stat: "TotalEHP", weight: o.ehp },
    ...(o.extra ? [{ stat: o.extra, weight: o.extraWeight }] : []),
  ].filter((w) => Number.isFinite(w.weight) && w.weight !== 0);
  return {
    slot,
    weights,
    resistances: o.resistances,
    attributes: o.attributes,
    corrupted: o.corrupted,
    runes: o.runes,
    min_pct: o.minPct,
    dps_skill: dpsSkill ?? null,
  };
}

/** Left-panel row under the build: slot, Find best, its settings folded. */
export function FindBestPanel({
  build,
  character,
  onFound,
  onError,
  onDpsSkill,
}: {
  build: PobBuild;
  character: CharacterView | null;
  onFound: (o: FindBestOut) => void;
  onError: (e: string) => void;
  /** The character's DPS skill changed: reload the build. */
  onDpsSkill: () => void;
}) {
  const [pickedSlot, setSlot] = useState(() => prefs.getStr("trade.find.slot") ?? "Weapon 1");
  // The saved slot only if this build has it (else a build without a second weapon set would show
  // "Weapon 1" while "Weapon 1 Swap" is sent).
  const offered = slotsOf(build);
  const slot = offered.includes(pickedSlot) ? pickedSlot : (offered[0] ?? pickedSlot);
  const [open, setOpen] = useState(false);
  // The DPS counted is the character's DPS skill (Character tab; the build is loaded with it as the
  // main skill). It's sent too, so a chosen skill with no DPS on its own isn't swapped for another.
  const chosen = build.dps_skill_chosen ? (character?.dps_skill ?? null) : null;
  const [opts, setOptsState] = useState<Opts>(loadOpts);
  const [busy, setBusy] = useState(false);
  const setOpts = (p: Partial<Opts>) => {
    const o = { ...opts, ...p };
    setOptsState(o);
    prefs.setJson("trade.find.opts", o);
  };
  const itemIn = (s: string) => build.items.find((i) => i.slot === s);
  const run = async () => {
    setBusy(true);
    try {
      onFound(await api.tradeFindBest(request(slot, opts, chosen)));
    } catch (e) {
      onError(String(e));
    } finally {
      setBusy(false);
    }
  };
  const noWeights = request(slot, opts).weights.length === 0;
  const num = (v: number, on: (n: number) => void, title: string) => (
    <input
      className="tf-num"
      type="number"
      step="any"
      value={Number.isFinite(v) ? v : ""}
      title={title}
      onChange={(e) => on(e.target.value === "" ? 0 : Number(e.target.value))}
    />
  );
  return (
    <div className="tp-find field-group">
      <div className="field">
        <span
          className="field-label"
          title="Equal weights: +10% of one stat counts as much as +10% of another (ratios, as the Tree tab's)"
        >
          Upgrade
        </span>
        <select
          value={slot}
          onChange={(e) => {
            setSlot(e.target.value);
            prefs.setStr("trade.find.slot", e.target.value);
          }}
          title="The slot to find an upgrade for"
        >
          {slotsOf(build).map((s) => {
            const it = itemIn(s);
            return (
              <option key={s} value={s}>
                {s}
                {it ? ` · ${it.name}` : " · empty"}
              </option>
            );
          })}
        </select>
        <span className="field-actions">
          <button
            onClick={run}
            disabled={busy || noWeights}
            title="Work out which stats help your build most in this slot and build a search for them (a second or two)"
          >
            {busy ? "Weighing…" : "Find best"}
          </button>
          <button
            className="linkbtn"
            onClick={() => setOpen(!open)}
            title="What the weights count and the search's floors"
          >
            {open ? "hide settings" : "settings"}
          </button>
        </span>
      </div>
      {open && (
        <div className="tp-find-opts">
          {/* grouped: what's weighed, which skill's DPS, the floors, the threshold */}
          <div className="row">
            <span className="field-label">Weigh</span>
            <label className="row" title="How much damage counts">
              DPS × {num(opts.dps, (n) => setOpts({ dps: n }), "DPS weight")}
            </label>
            <label className="row" title="Weight of Effective Hit Pool">
              EHP × {num(opts.ehp, (n) => setOpts({ ehp: n }), "EHP weight")}
            </label>
          </div>
          <div className="row" title="One more stat to weigh (PoB's numbers)">
            <span className="field-label" />
            <select value={opts.extra} onChange={(e) => setOpts({ extra: e.target.value })}>
              <option value="">+ another stat</option>
              {build.stats
                .filter((s) => s.stat !== build.dps_stat && s.stat !== "TotalEHP")
                .map((s) => (
                  <option key={s.stat} value={s.stat}>
                    {s.label}
                  </option>
                ))}
            </select>
            {opts.extra && <> × {num(opts.extraWeight, (n) => setOpts({ extraWeight: n }), "weight")}</>}
          </div>
          {character && <DpsSkillSelect build={build} character={character} onChanged={onDpsSkill} disabled={busy} />}
          <div className="tp-find-checks">
            <label className="check" title="Require the resistances your current item gives, so you stay capped">
              <input
                type="checkbox"
                checked={opts.resistances}
                onChange={(e) => setOpts({ resistances: e.target.checked })}
              />{" "}
              keep resistances
            </label>
            <label
              className="check"
              title="Require the Strength / Dexterity / Intelligence your item supplies for gear and gem requirements"
            >
              <input
                type="checkbox"
                checked={opts.attributes}
                onChange={(e) => setOpts({ attributes: e.target.checked })}
              />{" "}
              keep attributes
            </label>
            <label className="check" title="Also weigh Vaal (corrupted) implicits">
              <input
                type="checkbox"
                checked={opts.corrupted}
                onChange={(e) => setOpts({ corrupted: e.target.checked })}
              />{" "}
              corrupted implicits
            </label>
            <label className="check" title="Also weigh rune / soul core stats in the item's sockets">
              <input type="checkbox" checked={opts.runes} onChange={(e) => setOpts({ runes: e.target.checked })} /> rune
              stats
            </label>
          </div>
          <label className="row" title="How good a listing must be, compared with your item (100 = at least as good)">
            <span className="field-label">Sum ≥</span>
            {num(opts.minPct, (n) => setOpts({ minPct: n }), "percent of your item's sum")}% of yours
          </label>
        </div>
      )}
    </div>
  );
}

/** Same as trade/find_best.rs FLAT_BELOW. */
const FLAT_BELOW = 0.75;
const fmt = (v: number, d = 1) => (Math.abs(v) >= 100 ? Math.round(v).toLocaleString() : v.toFixed(d));
const signed = (v: number, unit: string) =>
  Math.abs(v) < 0.05 ? "" : `${v > 0 ? "+" : "−"}${fmt(Math.abs(v))}${unit}`;

/** Right panel while no search result shows: the weights, what they rest on, the trade site button. */
export function FindBestTable({
  out,
  onOpen,
  onClose,
  league,
}: {
  out: FindBestOut;
  onOpen: () => void;
  onClose: () => void;
  league: string;
}) {
  const f = out.find;
  const shown = f.stats;
  const unit = (stat: string) => (/Resist$/.test(stat) ? " pts" : "%");
  const cs = out.current_sum;
  return (
    <div className="tr-find">
      <div className="tr-find-head">
        <b>
          {f.slot}: {f.base}
        </b>
        <span className="muted">{f.replaces ? `replacing ${f.replaces}` : "empty slot"}</span>
        <span className="spacer" />
        <button
          className="primary"
          onClick={onOpen}
          disabled={!league}
          title="Open the search in your browser (weighted searches need you signed in there)"
        >
          Open on trade site ↗
        </button>
        <button className="linkbtn" onClick={onClose}>
          close
        </button>
      </div>
      <p className="muted small">
        Searches for items scoring at least <b>{fmt(out.min)}</b>
        {cs ? " (your item's score)" : f.replaces ? " (your item's worth)" : " (empty slot: anything with these stats)"}
        . {out.ticked} stats sent; the rest are listed unticked on the left.
      </p>
      <Help id="find-best-how" summary="How the weights are worked out">
        Each stat that can roll on this base ({f.base}) was put alone on a blank one, at the middle of its range, and
        your build recalculated in Path of Building ({f.tested} stats, {(f.ms / 1000).toFixed(1)} s). <b>Worth</b> = Σ
        weight × ln(stat ÷ stat with the blank base) × 100, so a stat that adds 10% DPS at DPS × 1 is worth about 9.5;
        the trade weight is worth per point.{" "}
        {cs
          ? `The minimum is your item's own weighted sum (${fmt(cs.sum)}, ${cs.counted} of its ${cs.lines} lines weighted).`
          : f.replaces
            ? `The minimum is Path of Building's worth of your item (${out.current_note ?? "its stats couldn't be read"}).`
            : ""}{" "}
        Only {out.ticked} stats fit the trade site's complexity limit. A sum treats stats as adding up; stats of one
        pool (two kinds of added damage) overlap, so the sum rates items with several of them a little high. Uniques
        aren't searched.
      </Help>
      {f.floors.length > 0 && (
        <div className="small">
          Floors (required):{" "}
          {f.floors.map((fl) => (
            <span key={fl.id} className="tr-find-floor" title={fl.why}>
              {fl.label} ≥ {fl.min}
            </span>
          ))}
        </div>
      )}
      {f.mods.some((m) => m.linearity != null && m.linearity < FLAT_BELOW) && (
        <div className="small tr-find-warn">
          ⚠ Worth the same at a high roll as at the middle one (a requirement or condition met at some value, not per
          point):{" "}
          {f.mods
            .filter((m) => m.linearity != null && m.linearity < FLAT_BELOW)
            .map((m) => `${m.text} (${m.value}: ${fmt(m.worth)}, ${m.top}: ${fmt(m.top_worth ?? m.worth)})`)
            .join(" · ")}
          . Their weights overrate items with a lot of them; untick or lower them on the left if that matters.
        </div>
      )}
      {cs && cs.unweighted.length > 0 && (
        <div className="muted small" title={cs.unweighted.join("\n")}>
          {cs.unweighted.length} line{cs.unweighted.length > 1 ? "s" : ""} on your item count
          {cs.unweighted.length > 1 ? "" : "s"} nothing here (hover to see)
        </div>
      )}
      <table className="tr-find-table">
        <thead>
          <tr>
            <th />
            <th>Stat</th>
            <th>tried at</th>
            {shown.map((s) => (
              <th key={s.stat} title={s.weighted ? `weight ${s.weight}` : "not weighted, shown for reference"}>
                {s.label}
                {s.weighted ? "" : " *"}
              </th>
            ))}
            <th title="Σ weight × ln(stat ÷ blank) × 100">worth</th>
            <th title="What one point of the stat adds to the weighted sum (sent rounded to 4 digits)">per point</th>
          </tr>
        </thead>
        <tbody>
          {f.mods.map((m, i) => (
            <tr key={m.id} className={i < out.ticked ? "" : "unticked"}>
              <td>{i < out.ticked ? "✓" : ""}</td>
              <td
                title={`${m.line}\n${m.id}${m.min != null && m.max != null ? `\nrange on this slot ${m.min}–${m.max}` : ""}`}
              >
                {m.section !== "explicit" && <span className="tf-sec">{m.section}</span>}
                {m.text}
              </td>
              <td className="num">{m.value}</td>
              {shown.map((s) => (
                <td key={s.stat} className="num">
                  {signed(m.changes[s.stat] ?? 0, unit(s.stat))}
                </td>
              ))}
              <td className="num">
                {fmt(m.worth)}
                {m.linearity != null && m.linearity < FLAT_BELOW && (
                  <span
                    className="tr-find-flat"
                    title={`High rolls of this aren't worth more (at ${m.top}: ${fmt(m.top_worth ?? m.worth)}, not ${fmt(m.weight * (m.top ?? m.value))}), so the search overrates them`}
                  >
                    {" "}
                    ⚠
                  </span>
                )}
              </td>
              <td className="num">{m.weight >= 1 ? m.weight.toFixed(2) : m.weight.toPrecision(3)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="muted small">
        {shown.some((s) => !s.weighted) && "* not weighted, shown for reference. "}Changes are against a blank {f.base}{" "}
        in the slot, not your current item. DPS from {f.dps_skill ?? "PoB's main skill"}.
      </p>
    </div>
  );
}
