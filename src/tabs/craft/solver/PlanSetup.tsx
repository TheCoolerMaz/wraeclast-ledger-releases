// The solver panel's setup: the goal (target mods with their tiers and groups, magic or rare, the quality
// goal, the anointment) and the costs, options and Solve. The Solver renders them in its left column.
import { prefs } from "../../../lib/prefs";
import { AnointPicker } from "../AnointPicker";
import { ComboBox } from "../../../components/ComboBox";
import { QuickPrice } from "../../trade/QuickPrice";
import {
  affixDelta,
  CATALYSTS,
  qualityBreakpoint,
  WEIGHT_FLAG_TEXT,
  type BaseItem,
  type Item,
  type Pool,
  type WeightFlag,
} from "../craftSim";
import type { PriceFocus } from "../recipes/craftRecipes";
import { goalFit, MAX_TARGETS, WHITTLE_EDGES, type PlanAllow, type QualityGoal, type Target } from "./craftPlanner";
import { modKey, type PlanGoal } from "./usePlanGoal";
import type { PlanCosts } from "./usePlanCosts";
import type { Solve } from "./useSolve";
import { shortMod } from "./planRecord";

/** Moves only a rare takes (or that make a magic item rare): off while the craft stays magic. */
const RARE_ONLY = new Set<keyof PlanAllow>(["essences", "whittling", "fracture", "bones"]);

/** The goal: target mods (tiers, "at least N of these" groups), magic or rare, the quality goal, the
 * finished amulet's anointment. */
export function PlanGoalSetup({
  goal,
  pool,
  base,
  prices,
}: {
  goal: PlanGoal;
  pool: Pool;
  base: BaseItem | null;
  prices: Map<string, number>;
}) {
  const {
    picked,
    setTargets,
    targets,
    options,
    allow,
    setAllow,
    jewellery,
    quality,
    setQuality,
    anointText,
    setAnointText,
  } = goal;
  const add = (key: string) => {
    const o = options.find((x) => modKey(x) === key);
    if (!o || targets.some((t) => modKey(t) === key)) return;
    setTargets([...picked, { text: o.text, affix: o.affix, maxTier: o.tiers[0] }]);
  };
  // "At least N of these" groups: members share a `group` id and carry the group's `need`.
  const groupName = (n: number) => String.fromCharCode(65 + n);
  // "any 2 of these 3" / "all 3 of these": the group's need as a phrase, not a bare number.
  const needText = (k: number, m: number) =>
    k === m ? (m === 2 ? "both of these" : `all ${m} of these`) : `any ${k} of these ${m}`;
  const groupIds = [...new Set(targets.flatMap((t) => (t.group != null ? [t.group] : [])))];
  const setGroup = (i: number, v: string) => {
    const t = picked[i];
    if (v === "")
      return setTargets(picked.map((x, j) => (j === i ? { text: x.text, affix: x.affix, maxTier: x.maxTier } : x)));
    const g = v === "new" ? Math.max(-1, ...groupIds) + 1 : Number(v);
    const need = targets.find((x) => x.group === g)?.need ?? 1;
    setTargets(picked.map((x, j) => (j === i ? { ...t, group: g, need } : x)));
  };
  const setNeed = (g: number, n: number) => setTargets(picked.map((x) => (x.group === g ? { ...x, need: n } : x)));
  const ungroup = (g: number) =>
    setTargets(picked.map((x) => (x.group === g ? { text: x.text, affix: x.affix, maxTier: x.maxTier } : x)));
  // "Any N of these": every required target into one new group, needing all but one.
  const loose = targets.filter((t) => t.group == null);
  const groupLoose = () => {
    const g = Math.max(-1, ...groupIds) + 1;
    setTargets(picked.map((x) => (x.group == null ? { ...x, group: g, need: loose.length - 1 } : x)));
  };
  const fit = targets.length
    ? goalFit(
        targets,
        Math.max(1, Math.floor(pool.base.max_affix / 2)),
        base ? affixDelta(base.implicits) : [0, 0],
        base?.name ?? pool.base.name,
        !!allow.magicOnly,
      )
    : null;
  // A target whose own weight no source gives (poe2db's placeholder 1, a desecrated mod's setting):
  // the plan's cost for it rests on a guess, so it is flagged.
  const weightFlag = (t: Target): WeightFlag | null => {
    const k = modKey(t);
    const ms = pool.mods.filter((m) => modKey(m) === k && m.weight > 0);
    if (ms.length) return ms.every((m) => m.unweighted) ? "placeholder" : null;
    return pool.desecrated.some((m) => modKey(m) === k) ? "desecrated" : null;
  };
  const flagged = targets.filter((t) => weightFlag(t));
  const targetRow = (t: Target, i: number) => {
    const o = options.find((x) => modKey(x) === modKey(t));
    const wf = weightFlag(t);
    return (
      <tr key={modKey(t)} className={t.group != null ? "cp-member" : undefined}>
        <td className="muted">{t.affix === "prefix" ? "P" : "S"}</td>
        <td title={wf ? WEIGHT_FLAG_TEXT[wf] : undefined}>
          {t.text}
          {wf && <span className="cr-wflag"> weight ?</span>}
        </td>
        <td>
          <select
            value={t.maxTier}
            onChange={(e) =>
              setTargets(picked.map((x, j) => (j === i ? { ...x, maxTier: Number(e.target.value) } : x)))
            }
            title="This tier or better (T2+ = T2 or T1)"
          >
            {(o?.tiers ?? [t.maxTier]).map((n) => (
              <option key={n} value={n}>
                {n === 1 ? "T1" : `T${n}+`}
              </option>
            ))}
          </select>
        </td>
        <td>
          <select
            className="cp-group-pick"
            value={t.group ?? ""}
            onChange={(e) => setGroup(i, e.target.value)}
            title="Always: every finished item has it. In a group: only some of the group's mods are needed."
          >
            <option value="">always</option>
            {groupIds.map((g, n) => (
              <option key={g} value={g}>
                in group {groupName(n)}
              </option>
            ))}
            {!(t.group != null && targets.filter((x) => x.group === t.group).length === 1) && (
              <option value="new">in a new group</option>
            )}
          </select>
        </td>
        <td>
          <button className="linkbtn" onClick={() => setTargets(picked.filter((_, j) => j !== i))} title="Remove">
            ×
          </button>
        </td>
      </tr>
    );
  };

  return (
    <div className="cp-body cp-setup">
      <div className="cr-label">Target mods</div>
      <table className="cp-targets">
        {targets.length > 0 && (
          <thead>
            <tr>
              <th />
              <th>Mod</th>
              <th>Tier</th>
              <th>Needed</th>
              <th />
            </tr>
          </thead>
        )}
        <tbody>
          {targets.map((t, i) => (t.group == null ? targetRow(t, i) : null))}
          {groupIds.map((g, n) => {
            const members = targets.flatMap((t, i) => (t.group === g ? [{ t, i }] : []));
            const need = Math.min(Math.max(1, members[0]?.t.need ?? 1), members.length);
            return [
              <tr key={`g${g}`} className="cp-group">
                <td colSpan={5}>
                  <div className="cp-group-head">
                    <b>Group {groupName(n)}</b>
                    <span>needs</span>
                    <select
                      className="cp-need"
                      value={need}
                      onChange={(e) => setNeed(g, Number(e.target.value))}
                      title="How many of this group's mods the finished item needs; which ones doesn't matter"
                    >
                      {members.map((_, k) => (
                        <option key={k} value={k + 1}>
                          {needText(k + 1, members.length)}
                        </option>
                      ))}
                    </select>
                    <button
                      className="linkbtn"
                      onClick={() => ungroup(g)}
                      title="Each of these mods needed on every item again"
                    >
                      split up
                    </button>
                  </div>
                  <div className="muted cp-group-hint">
                    {members.length < 2
                      ? "One mod alone is just needed: put another mod in this group to make it a choice."
                      : need === members.length
                        ? 'Every mod below is needed, the same as "always".'
                        : `${need === 1 ? "Any one" : `Any ${need}`} of the ${members.length} mods below will do.`}
                  </div>
                </td>
              </tr>,
              ...members.map(({ t, i }) => targetRow(t, i)),
            ];
          })}
        </tbody>
      </table>
      {targets.length < MAX_TARGETS && (
        <div className="cr-row">
          <ComboBox
            className="cp-add"
            placeholder="Add a target mod… (type to search)"
            empty="No mod on this base at this item level matches"
            options={options
              .filter((o) => !targets.some((t) => modKey(t) === modKey(o)))
              .map((o) => ({
                key: modKey(o),
                text: o.text,
                tag: o.affix === "prefix" ? "P" : "S",
                title: o.affix === "prefix" ? "Prefix" : "Suffix",
              }))}
            onPick={add}
          />
          {loose.length >= 2 && (
            <button
              onClick={groupLoose}
              title={`Allow any few of these ${loose.length} mods instead of all of them (pick how many on the group's line)`}
            >
              Need only some of these…
            </button>
          )}
        </div>
      )}
      <div className="cr-row cp-settings">
        <label
          className="numin"
          title="Magic: never makes it rare; only Transmutation, Augmentation and Annulment are used. Targets must fit one prefix and one suffix."
        >
          Finished item is{" "}
          <select
            value={allow.magicOnly ? "magic" : "rare"}
            onChange={(e) => setAllow({ ...allow, magicOnly: e.target.value === "magic" })}
          >
            <option value="rare">magic or rare</option>
            <option value="magic">magic (never goes rare)</option>
          </select>
        </label>
      </div>
      {fit && <div className="cp-fit">{fit}</div>}
      {flagged.length > 0 && (
        <div className="cr-wflag small-label">
          {flagged.map((t) => t.text).join(", ")}: weight not confirmed (
          {flagged
            .map((t) => (weightFlag(t) === "placeholder" ? "poe2db's placeholder 1" : "the desecrated weight setting"))
            .filter((x, i, a) => a.indexOf(x) === i)
            .join(", ")}
          ), so the solve's cost for {flagged.length === 1 ? "it" : "them"} is a guess.
        </div>
      )}
      {jewellery && <QualityRow pool={pool} targets={targets} quality={quality} onChange={setQuality} />}
      {(pool.anoints?.length ?? 0) > 0 && (
        <div className="cp-anoint">
          <div
            className="cr-label cp-section"
            title="Added after the craft, so it doesn't change the solve; its cost is added to the finished amulet's."
          >
            Anoint the finished amulet
          </div>
          <AnointPicker
            anoints={pool.anoints!}
            value={anointText}
            onChange={setAnointText}
            prices={prices}
            placeholder="none (any anointment)"
          />
        </div>
      )}
    </div>
  );
}

/** The costs (a new base, a start over on another starting item), the options (clicks, the moves it may
 * use) and Solve. */
export function PlanOptionsSetup({
  goal,
  costs,
  base,
  ilvl,
  item,
  league,
  onPriceCheck,
  optionsOpen,
  setOptionsOpen,
  solve,
  canSolve,
  stale,
  repriced,
}: {
  goal: PlanGoal;
  costs: PlanCosts;
  base: BaseItem | null;
  ilvl: number;
  item: Item | null;
  league: string;
  onPriceCheck: (text: string, focus?: PriceFocus | null) => void;
  optionsOpen: boolean;
  setOptionsOpen: (open: boolean) => void;
  solve: Solve;
  /** The request is complete (targets and a base price). */
  canSolve: boolean;
  /** Settings changed since the shown solve. */
  stale: boolean;
  /** Solved at prices that have moved since (the result is still shown). */
  repriced?: boolean;
}) {
  const { targets, allow, setAllow } = goal;
  const {
    baseLabel,
    baseKey,
    baseText,
    setBaseText,
    basePrice,
    restartText,
    setRestartText,
    clickText,
    setClickText,
    restartClicksText,
    setRestartClicksText,
    checkErr,
    baseCheck,
    onSite,
  } = costs;
  const { busy, run, stop } = solve;
  return (
    <div className="cp-body cp-setup">
      <div className="cr-row cp-settings">
        <label className="numin" title="What a new base costs on the market (starting over buys one)">
          New {baseLabel}{" "}
          <input
            type="text"
            inputMode="decimal"
            placeholder="price"
            value={baseText}
            onChange={(e) => {
              setBaseText(e.target.value);
              prefs.setStr(`craft.plan.base.${baseKey}`, e.target.value.trim());
            }}
            style={{ width: 70 }}
          />{" "}
          div
        </label>
        <span className="rc-check">
          <button
            disabled={!base}
            onClick={onSite}
            title={`Open the search for a normal ${baseLabel}, item level ${ilvl}+, in your browser`}
          >
            Trade site ↗
          </button>
          <button
            disabled={!base}
            onClick={() => {
              const g = baseCheck();
              if (g) onPriceCheck(g.text, g.focus);
            }}
            title={`Fill the Trade tab's filters for a normal ${baseLabel} of item level ${ilvl}+. Nothing is searched until you press Search there.`}
          >
            Trade tab
          </button>
        </span>
        {base && (
          <QuickPrice
            league={league}
            what={`a normal ${baseLabel} of item level ${ilvl}+`}
            get={baseCheck}
            onPrice={(v) => {
              setBaseText(String(v));
              prefs.setStr(`craft.plan.base.${baseKey}`, String(v));
            }}
          />
        )}
        {item && (
          <label
            className="numin"
            title="Start over on another item like the one you start from (priced on the market), instead of a new base. Empty = a new base."
          >
            Start over on another starting item{" "}
            <input
              type="text"
              inputMode="decimal"
              placeholder="price"
              value={restartText}
              onChange={(e) => setRestartText(e.target.value)}
              style={{ width: 70 }}
            />{" "}
            div
          </label>
        )}
      </div>
      {checkErr && <div className="error">{checkErr}</div>}
      <details
        className="sv-options"
        open={optionsOpen}
        onToggle={(e) => {
          const o = (e.currentTarget as HTMLDetailsElement).open;
          setOptionsOpen(o);
          prefs.set("solver.options", o ? 1 : 0);
        }}
      >
        <summary>Options: moves it may use, what a click costs</summary>
        <div className="cr-label cp-section">Clicks</div>
        <div className="cr-row cp-settings">
          <label
            className="numin"
            title="Value your time: each orb, omen or reveal also costs this much. Empty = only divine counts."
          >
            Each click costs{" "}
            <input
              type="text"
              inputMode="decimal"
              placeholder="0"
              value={clickText}
              onChange={(e) => setClickText(e.target.value)}
              style={{ width: 70 }}
            />{" "}
            div
          </label>
          <label
            className="numin"
            title="Clicks a start over takes: buying another base (or starting item) and putting it in place"
          >
            Starting over takes{" "}
            <input
              type="text"
              inputMode="decimal"
              value={restartClicksText}
              onChange={(e) => setRestartClicksText(e.target.value)}
              style={{ width: 50 }}
            />{" "}
            clicks
          </label>
        </div>
        <div className="cr-label cp-section">Moves it may use</div>
        <div className="cr-row cp-settings">
          {(
            [
              ["greater", "Greater orbs", "Greater orbs"],
              ["perfect", "Perfect orbs", "Perfect orbs"],
              ["omens", "Omens", "Side omens and Omen of Greater Exaltation"],
              ["essences", "Essences", "Essences with one mod on this base"],
              ["whittling", "Whittling", "Chaos Orb + Omen of Whittling (tracks every mod's level: more states)"],
              ["fracture", "Fracturing", "Fracturing Orb"],
              ["bones", "Bones", "Bones with side, lord and Echoes omens, Omen of Light"],
            ] as const
          ).map(([k, label, title]) => (
            <label
              key={k}
              className="check"
              title={
                allow.magicOnly && RARE_ONLY.has(k)
                  ? `${title}: not on a magic item (the finished item is set to stay magic)`
                  : title
              }
            >
              <input
                type="checkbox"
                checked={!!allow[k]}
                disabled={allow.magicOnly && RARE_ONLY.has(k)}
                onChange={(e) => setAllow({ ...allow, [k]: e.target.checked })}
              />{" "}
              {label}
            </label>
          ))}
          {allow.whittling && !allow.magicOnly && (
            <label
              className="check"
              title={`Slower and uses more memory; usually the same answer.\n\nOff, mod levels are grouped at ${WHITTLE_EDGES} of your targets' levels: its moves stay safe, its cost may be slightly high.`}
            >
              <input
                type="checkbox"
                checked={!!allow.exactWhittle}
                onChange={(e) => setAllow({ ...allow, exactWhittle: e.target.checked })}
              />{" "}
              exact Whittling levels
            </label>
          )}
        </div>
      </details>
      <div className="cr-row cp-solve-row">
        <button className="primary" onClick={run} disabled={!canSolve || busy}>
          {busy ? "Solving…" : stale || repriced ? "Solve again" : "Solve"}
        </button>
        {busy && (
          <button className="linkbtn" onClick={stop}>
            Stop
          </button>
        )}

        {!targets.length && <span className="muted">Add the mods you want.</span>}
        {targets.length > 0 && basePrice == null && (
          <span className="muted">Set what a new base costs (check its price above): starting over buys one.</span>
        )}
        {stale && !busy && <span className="muted">Settings changed since the last solve.</span>}
        {repriced && !busy && (
          <span className="muted">Prices have moved since this solve: its costs and route use the old ones.</span>
        )}
      </div>
    </div>
  );
}

/** The quality goal (rings / amulets): a catalyst type and the least quality %, with each target's
 * next breakpoint under that catalyst (its wanted tier's lowest value, rounded down after quality:
 * +3 to Level of all Spell Skills needs 34% for +4). Above 20% the solve brings in Essence of the
 * Breach (+20% maximum quality), puts the catalysts on, then takes the essence's mod off again. */
function QualityRow({
  pool,
  targets,
  quality,
  onChange,
}: {
  pool: Pool;
  targets: Target[];
  quality: QualityGoal | null;
  onChange: (q: QualityGoal | null) => void;
}) {
  const lowest = (t: Target) => pool.mods.find((m) => m.text === t.text && m.affix === t.affix && m.tier === t.maxTier);
  // Targets a catalyst type can raise, and the quality for their next whole value.
  const hints = Object.entries(CATALYSTS)
    .flatMap(([name, tags]) =>
      targets.flatMap((t) => {
        const m = lowest(t);
        const v = m?.ranges[0]?.[0];
        if (!m || v == null || !m.tags.some((x) => tags.includes(x))) return [];
        const q = qualityBreakpoint(v);
        return q <= 40 ? [{ name, t, v, q, to: Math.floor(v * (1 + q / 100) + 1e-9) }] : [];
      }),
    )
    .sort((a, b) => a.q - b.q);
  // How many targets each catalyst type scales (by the mods' tags). The default when the goal is ticked:
  // the catalyst scaling the most targets, ties to the one reaching a new whole value at the lowest quality;
  // the hints list in that order too.
  const touchN = (name: string) =>
    targets.filter((t) => lowest(t)?.tags.some((x) => (CATALYSTS[name] ?? []).includes(x))).length;
  const firstQ = (name: string) => hints.find((h) => h.name === name)?.q ?? Infinity;
  const ranked = Object.keys(CATALYSTS)
    .filter((n) => touchN(n) > 0)
    .sort((a, b) => touchN(b) - touchN(a) || firstQ(a) - firstQ(b));
  const best = ranked[0] ?? null;
  // The quality that lifts every target it scales to its next value without Essence of the Breach (≤ 20%),
  // else its lowest breakpoint, else 20%.
  const goalFor = (name: string): QualityGoal => {
    const qs = hints.filter((h) => h.name === name).map((h) => h.q);
    const plain = qs.filter((q) => q <= 20);
    return { catalyst: name, min: plain.length ? Math.max(...plain) : qs.length ? Math.min(...qs) : 20 };
  };
  const shown = [...hints].sort((a, b) => touchN(b.name) - touchN(a.name) || a.q - b.q);
  // A goal whose catalyst touches none of the targets (left from another goal on this base: Sibilant
  // after switching a caster amulet to melee skills) only adds catalysts: said, with the fixes.
  const stray = !!quality && quality.min > 0 && targets.length > 0 && touchN(quality.catalyst) === 0;
  return (
    <div className="cr-row cp-settings cp-quality">
      <label className="numin" title="Catalyst quality the finished item needs; the solve adds the catalysts.">
        <input
          type="checkbox"
          checked={!!quality && quality.min > 0}
          onChange={(e) => onChange(e.target.checked ? goalFor(best ?? "Sibilant") : null)}
        />{" "}
        Quality goal
      </label>
      {quality && quality.min > 0 && (
        <>
          <select value={quality.catalyst} onChange={(e) => onChange({ ...quality, catalyst: e.target.value })}>
            {Object.entries(CATALYSTS).map(([n, tags]) => (
              <option key={n} value={n}>
                {n} ({tags.join(", ")}){touchN(n) ? ` · ${touchN(n)} target${touchN(n) === 1 ? "" : "s"}` : ""}
              </option>
            ))}
          </select>
          <label className="numin">
            at least{" "}
            <input
              type="number"
              min={1}
              max={40}
              value={quality.min}
              onChange={(e) => onChange({ ...quality, min: Math.max(1, Math.min(40, Number(e.target.value) || 1)) })}
              style={{ width: 52 }}
            />
            %
          </label>
        </>
      )}
      {stray && (
        <span className="small-label">
          <span
            className="warn-text"
            title={`${quality!.catalyst} quality (${(CATALYSTS[quality!.catalyst] ?? []).join(", ")}) scales none of the target mods: the solve pays for catalysts that change nothing it asks for`}
          >
            ⚠ raises none of these targets
          </span>{" "}
          {best && (
            <>
              <button
                className="linkbtn"
                onClick={() => onChange(goalFor(best))}
                title={`${best} scales ${touchN(best)} of the targets`}
              >
                use {best}
              </button>
              {" · "}
            </>
          )}
          <button className="linkbtn" onClick={() => onChange(null)}>
            turn it off
          </button>
        </span>
      )}
      {hints.length > 0 && (
        <span className="muted small-label">
          {shown.slice(0, 3).map((h, k) => (
            <span key={k}>
              {k > 0 ? " · " : ""}
              <button
                className="linkbtn"
                onClick={() => onChange({ catalyst: h.name, min: h.q })}
                title={`At ${h.q}% ${h.name} quality, ${h.t.text} goes from ${h.v} to ${h.to}`}
              >
                {h.name} {h.q}%: {shortMod(h.t.text)} {h.v} → {h.to}
              </button>
            </span>
          ))}
          {shown.slice(0, 3).some((h) => h.q > 20) && " (over 20% needs Essence of the Breach)"}
        </span>
      )}
    </div>
  );
}
