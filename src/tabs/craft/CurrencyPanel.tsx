// The emulator's Currency block: the currencies (marked where some odds aren't confirmed), the picked one's
// options, Use (with its cost, or why it can't be used), what isn't confirmed about it, what Hinekora's
// Lock foresees, and the last step's message.
import { fmtPrice } from "../../lib/format";
import { AnointPicker } from "./AnointPicker";
import {
  BONE_TIERS,
  CATALYSTS,
  FLUX_NAMES,
  infuserFor,
  JEWEL_CLASSES,
  liquidOptions,
  MAX_ITEM_QUALITY,
  modLines,
  OMEN_NAMES,
  qualityCurrency,
  sacrificeOrbFor,
  stepLabel,
  unconfirmed,
  type FluxTo,
  type Item,
  type Pool,
  type Tier,
} from "./craftSim";
import type { CurrencyPick, Kind, StepCheck } from "./useCurrencyPick";

const ACTIONS: { kind: Kind; label: string; tiered?: boolean; title: string }[] = [
  { kind: "transmute", label: "Transmutation", tiered: true, title: "Normal → magic with one mod" },
  { kind: "augment", label: "Augmentation", tiered: true, title: "Adds a mod to a magic item with an open affix" },
  { kind: "regal", label: "Regal", tiered: true, title: "Magic → rare, adds a mod" },
  { kind: "alchemy", label: "Alchemy", title: "Normal → rare with four mods" },
  { kind: "exalt", label: "Exalted", tiered: true, title: "Adds a mod to a rare" },
  { kind: "chaos", label: "Chaos", tiered: true, title: "Removes a random mod from a rare, then adds one" },
  { kind: "annul", label: "Annulment", title: "Removes a random mod" },
  {
    kind: "essence",
    label: "Essence",
    title: "Adds the essence's mod (magic → rare; Perfect ones swap a mod on a rare)",
  },
  { kind: "desecrate", label: "Bone", title: "Adds an unrevealed desecrated mod to a rare (reveal it below the item)" },
  { kind: "fracture", label: "Fracturing", title: "Locks a random mod on a rare with at least 4 mods" },
  {
    kind: "divine",
    label: "Divine",
    title: "Rerolls the values of the item's mods (Omen of the Blessed: only the implicits)",
  },
  { kind: "vaal", label: "Vaal", title: "Corrupts the item (outcome odds are a setting)" },
  {
    kind: "astrid",
    label: "Astrid's",
    title: "Socket Astrid's Creativity: the item can hold a second crafted (essence or Alloy) mod",
  },
  {
    kind: "catalyst",
    label: "Catalyst",
    title:
      "Adds catalyst quality to a ring or amulet (Refined catalysts: a jewel); used up by Omen of Catalysing Exaltation",
  },
  { kind: "flux", label: "Flux", title: "Turns resistance mods into another element (Void Flux: into chaos)" },
  { kind: "liquid", label: "Liquid", title: "Jewels: replaces a random mod with a Liquid Emotion's crafted mod" },
  {
    kind: "quality",
    label: "Quality",
    title: "Quality currency (Etcher / Whetstone / Scrap): +1% per use up to 20% (assumed)",
  },
  {
    kind: "infuser",
    label: "Infuser",
    title: "Pushes quality up to 10% past the maximum, with a growing chance to corrupt the item instead",
  },
  {
    kind: "sanctify",
    label: "Sanctify",
    title: "Divine Orb + Omen of Sanctification: each mod value × 0.80–1.20, then the item can't be modified",
  },
  {
    kind: "lock",
    label: "Hinekora's Lock",
    title: "Foresee the next currency: the Use button shows what the selected currency would do before you use it",
  },
  {
    kind: "sacrifice",
    label: "Sacrifice",
    title: "Orb of Sacrifice (corrupted rare): upgrades the corruption enchantment and removes a random mod",
  },
  {
    kind: "instill",
    label: "Instill",
    title: 'Amulets: three Distilled Emotions anoint a notable ("Allocates X", an enchantment; poe2db\'s recipes)',
  },
];
const OMENS: Partial<Record<Kind, string[]>> = {
  regal: ["sinistral", "dextral"],
  alchemy: ["sinistral", "dextral"],
  exalt: ["sinistral", "dextral", "greater"],
  chaos: ["whittling", "sinistral", "dextral"],
  annul: ["greater", "sinistral", "dextral", "light"],
  essence: ["sinistral", "dextral"],
  desecrate: ["sinistral", "dextral", "putrefaction"],
  vaal: ["corruption"],
  divine: ["blessed"],
};
/** Actions whose outcome rests on a number no source confirms (see `unconfirmed`): marked on the button. */
const UNCONFIRMED_KINDS = new Set<Kind>([
  "vaal",
  "infuser",
  "quality",
  "catalyst",
  "desecrate",
  "flux",
  "liquid",
  "sanctify",
  "sacrifice",
  "instill",
]);
const TIERS = ["Normal", "Greater", "Perfect"];

export function CurrencyPanel({
  currency,
  pool,
  item,
  prices,
  check,
  msg,
  onUse,
}: {
  currency: CurrencyPick;
  pool: Pool | null;
  item: Item | null;
  prices: Map<string, number>;
  check: StepCheck;
  /** The last step's message (a refusal, a note). */
  msg: string | null;
  onUse: () => void;
}) {
  const {
    kind,
    setKind,
    tier,
    setTier,
    omen,
    setOmen,
    essence,
    setEssence,
    essenceNames,
    bone,
    boneTier,
    setBoneTier,
    catalysing,
    setCatalysing,
    catalystName,
    setCatalystName,
    catalystN,
    setCatalystN,
    qualityN,
    setQualityN,
    liquidName,
    setLiquidName,
    fluxTo,
    setFluxTo,
    anointName,
    setAnointName,
    itemClass,
    step,
  } = currency;
  const { foreseen, unrevealed, stepBlock, stepCost } = check;
  const tiered = ACTIONS.find((a) => a.kind === kind)?.tiered;
  return (
    <div className="cr-block">
      <div className="cr-label">Currency</div>
      <div className="cr-actions">
        {ACTIONS.map((a) => (
          <button
            key={a.kind}
            className={`${kind === a.kind ? "on" : ""}${UNCONFIRMED_KINDS.has(a.kind) ? " cr-unconf" : ""}`}
            onClick={() => setKind(a.kind)}
            title={
              UNCONFIRMED_KINDS.has(a.kind)
                ? `${a.title}\n\n? Some of its odds aren't confirmed (see under Use).`
                : a.title
            }
            disabled={
              (a.kind === "desecrate" && !bone) ||
              (a.kind === "essence" && !essenceNames.length) ||
              (a.kind === "liquid" && !JEWEL_CLASSES.includes(itemClass)) ||
              (a.kind === "catalyst" && !["Rings", "Amulets", ...JEWEL_CLASSES].includes(itemClass)) ||
              (a.kind === "quality" && !qualityCurrency(itemClass)) ||
              (a.kind === "infuser" && !infuserFor(itemClass)) ||
              (a.kind === "sacrifice" && !sacrificeOrbFor(itemClass)) ||
              (a.kind === "instill" && !pool?.anoints?.length)
            }
          >
            {a.label}
          </button>
        ))}
      </div>
      {tiered && (
        <div className="seg seg-fill">
          {TIERS.map((t, i) => (
            <button
              key={t}
              className={tier === i ? "on" : ""}
              onClick={() => setTier(i as Tier)}
              title={
                i
                  ? `Only mods of level ≥ ${i === 1 ? "35 (44 for Transmutation / Augmentation)" : "50 (70)"}`
                  : undefined
              }
            >
              {t}
            </button>
          ))}
        </div>
      )}
      {kind === "essence" && (
        <select value={essence} onChange={(e) => setEssence(e.target.value)}>
          {essenceNames.map((n) => (
            <option key={n}>{n}</option>
          ))}
        </select>
      )}
      {kind === "desecrate" && bone && (
        // the tier only ("Preserved"): the bone is the base's (its name is on the Use button); equal
        // widths on one line, so picking Bone doesn't widen the column
        <div className="seg seg-fill">
          {BONE_TIERS.map((t, i) => (
            <button
              key={t}
              className={boneTier === i ? "on" : ""}
              onClick={() => setBoneTier(i)}
              title={`${t} ${bone}`}
            >
              {t}
            </button>
          ))}
          {bone === "Collarbone" && (pool?.otherworldly?.length ?? 0) > 0 && (
            <button
              className={`${boneTier === BONE_TIERS.length ? "on" : ""} cr-unconf`}
              onClick={() => setBoneTier(BONE_TIERS.length)}
              title="Altered Collarbone: can also offer otherworldly mods (how often is unknown)"
            >
              Altered
            </button>
          )}
        </div>
      )}
      {kind === "instill" && pool?.anoints?.length ? (
        <AnointPicker anoints={pool.anoints} value={anointName} onChange={setAnointName} prices={prices} />
      ) : null}
      {kind === "liquid" && (
        <select value={liquidName} onChange={(e) => setLiquidName(e.target.value)}>
          {Object.entries(pool ? liquidOptions(pool) : {}).map(([n, opts]) => (
            <option key={n} value={n}>
              {n} ({opts.map((o) => o.text.replace("#% ", "").replace("+# ", "+1 ")).join(" / ")})
            </option>
          ))}
        </select>
      )}
      {kind === "catalyst" && (
        <div className="cr-row">
          <select
            value={catalystName}
            onChange={(e) => setCatalystName(e.target.value)}
            title="Each catalyst type favours mods with its tag; a new type replaces the old quality"
          >
            {Object.entries(CATALYSTS).map(([n, tags]) => (
              <option key={n} value={n}>
                {JEWEL_CLASSES.includes(itemClass) ? "Refined " : ""}
                {n} Catalyst ({tags.join(", ")})
              </option>
            ))}
          </select>
          <label
            className="numin"
            title="Catalysts used: 1% quality each (assumed), up to 20% (40% with Essence of the Breach)"
          >
            ×
            <input
              type="number"
              min={1}
              max={40}
              value={catalystN}
              onChange={(e) => setCatalystN(Math.max(1, Math.min(40, Number(e.target.value) || 1)))}
              style={{ width: 52 }}
            />
          </label>
        </div>
      )}
      {kind === "flux" && (
        <select value={fluxTo} onChange={(e) => setFluxTo(e.target.value as FluxTo)}>
          {(Object.keys(FLUX_NAMES) as FluxTo[]).map((t) => (
            <option key={t} value={t}>
              {FLUX_NAMES[t]} (
              {t === "chaos"
                ? "fire / cold / lightning"
                : (["fire", "cold", "lightning"] as const).filter((e) => e !== t).join(" / ")}{" "}
              resistance → {t})
            </option>
          ))}
        </select>
      )}
      {kind === "quality" && (
        <label className="numin" title="Uses: 1% quality each (assumed), up to 20%">
          {qualityCurrency(itemClass)} ×
          <input
            type="number"
            min={1}
            max={MAX_ITEM_QUALITY}
            value={qualityN}
            onChange={(e) => setQualityN(Math.max(1, Math.min(MAX_ITEM_QUALITY, Number(e.target.value) || 1)))}
            style={{ width: 52 }}
          />
        </label>
      )}
      {OMENS[kind] && (
        <select value={omen[kind] ?? ""} onChange={(e) => setOmen({ ...omen, [kind]: e.target.value })}>
          <option value="">No omen</option>
          {OMENS[kind]!.map((o) => (
            <option key={o} value={o}>
              {o === "putrefaction" ? "Omen of Putrefaction (replaces every mod, corrupts)" : OMEN_NAMES[kind]![o]}
            </option>
          ))}
        </select>
      )}
      {kind === "exalt" && (
        <label
          className="cr-check"
          title="Omen of Catalysing Exaltation: the slam uses up the catalyst quality to favour mods with its tag (strength is a setting)"
        >
          <input type="checkbox" checked={catalysing} onChange={(e) => setCatalysing(e.target.checked)} />
          <span>
            Omen of Catalysing Exaltation
            {item?.catalyst ? ` (${item.catalyst.quality}% ${item.catalyst.name})` : " (no catalyst quality)"}
          </span>
        </label>
      )}
      <button
        className="cr-use"
        onClick={onUse}
        disabled={!step || !item || unrevealed || !!stepBlock}
        title={unrevealed ? "Reveal the desecrated mod first" : (stepBlock ?? undefined)}
      >
        Use {step ? stepLabel(step) : "…"}
        {stepCost != null && <span className="cr-cost"> · {fmtPrice(stepCost)} div</span>}
      </button>
      {stepBlock && <div className="cr-why">Can't use it on this item: {stepBlock}</div>}
      {step && unconfirmed(step).length > 0 && (
        <div className="cr-unconfirmed">
          <b>Not confirmed:</b>
          <ul>
            {unconfirmed(step).map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
        </div>
      )}
      {foreseen && (
        <div
          className="cr-foreseen"
          title="Hinekora's Lock: what this currency will do; using anything removes the lock"
        >
          <div className="cr-label">Foreseen with Hinekora's Lock</div>
          {"error" in foreseen ? (
            <div className="muted">{foreseen.error}</div>
          ) : (
            <>
              {foreseen.note && <div>{foreseen.note}</div>}
              {foreseen.item.mods
                .filter((m) => !m.unrevealed)
                .map((m, i) => (
                  <div key={i} className={item!.mods.includes(m) ? "muted" : ""}>
                    {m.affix === "prefix" ? "P" : "S"} {modLines(m).join(", ")}
                  </div>
                ))}
            </>
          )}
        </div>
      )}
      {msg && <div className="cr-msg">{msg}</div>}
    </div>
  );
}
