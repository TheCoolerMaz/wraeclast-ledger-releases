// The emulator's currency: the picked currency and its options (tier, omen, essence, bone, catalyst, …) as
// the step it applies, what it would do (Hinekora's Lock), whether it can be used on the item and what it
// costs; the odds of the next use (or of the reveal).
import { useDeferredValue, useEffect, useMemo, useState } from "react";
import { prefs } from "../../lib/prefs";
import {
  ALTERED_BONE,
  applyStep,
  BONE_TIERS,
  boneKind,
  infuserFor,
  JEWEL_CLASSES,
  mulberry32,
  qualityCurrency,
  revealOdds,
  sacrificeOrbFor,
  stepItems,
  stepOdds,
  type FluxTo,
  type Item,
  type Lord,
  type Pool,
  type Settings,
  type Step,
  type Tier,
} from "./craftSim";

export type Kind = Step["kind"];

export function useCurrencyPick(pool: Pool | null, item: Item | null) {
  const [kind, setKind] = useState<Kind>("transmute");
  const [tier, setTier] = useState<Tier>(0);
  const [omen, setOmen] = useState<Partial<Record<Kind, string>>>({});
  const [essence, setEssence] = useState("");
  const [boneTier, setBoneTier] = useState(1);
  const [catalysing, setCatalysing] = useState(false);
  const [catalystName, setCatalystName] = useState("Xoph's");
  const [catalystN, setCatalystN] = useState(20);
  const [qualityN, setQualityN] = useState(20);
  const [liquidName, setLiquidName] = useState("Potent Liquid Contempt");
  const [fluxTo, setFluxTo] = useState<FluxTo>("chaos");
  const [anointName, setAnointName] = useState(() => prefs.getStr("craft.anoint") ?? "");
  useEffect(() => prefs.setStr("craft.anoint", anointName), [anointName]);

  const essenceNames = useMemo(() => {
    if (!pool) return [];
    return [...new Set(pool.essences.map((e) => e.essence))].sort((a, b) => {
      const rank = (n: string) =>
        n.startsWith("Lesser ") ? 0 : n.startsWith("Greater ") ? 2 : n.startsWith("Perfect ") ? 3 : 1;
      const core = (n: string) => n.replace(/^(Lesser|Greater|Perfect) /, "");
      return core(a).localeCompare(core(b)) || rank(a) - rank(b);
    });
  }, [pool]);
  useEffect(() => {
    if (essenceNames.length && !essenceNames.includes(essence)) setEssence(essenceNames[0]);
  }, [essenceNames, essence]);

  const bone = pool ? boneKind(pool.base.item_class) : null;
  // "Altered" is a Collarbone only: on another bone it'd silently mean Ancient with no button lit.
  useEffect(() => {
    if (bone !== "Collarbone" && boneTier >= BONE_TIERS.length) setBoneTier(1);
  }, [bone, boneTier]);
  const itemClass = pool?.base.item_class ?? "";
  const step: Step | null = useMemo(() => {
    const o = omen[kind] || undefined;
    switch (kind) {
      case "transmute":
      case "augment":
        return { kind, tier };
      case "regal":
        return { kind, tier, omen: o as "sinistral" | "dextral" | undefined };
      case "exalt":
        return {
          kind,
          tier,
          omen: o as "sinistral" | "dextral" | "greater" | undefined,
          ...(catalysing ? { catalysing } : {}),
        };
      case "liquid":
        return { kind, liquid: liquidName };
      case "instill": {
        const a = pool?.anoints?.find((x) => x.name.toLowerCase() === anointName.trim().toLowerCase());
        return a ? { kind, anoint: a.name, emotions: a.emotions } : null;
      }
      case "catalyst":
        return {
          kind,
          catalyst: catalystName,
          n: catalystN,
          ...(JEWEL_CLASSES.includes(itemClass) ? { refined: true } : {}),
        };
      case "flux":
        return fluxTo === "chaos" ? { kind } : { kind, to: fluxTo };
      case "divine":
        return o === "blessed" ? { kind, omen: "blessed" } : { kind };
      case "quality": {
        const c = qualityCurrency(itemClass);
        return c ? { kind, currency: c, n: qualityN } : null;
      }
      case "infuser": {
        const c = infuserFor(itemClass);
        return c ? { kind, infuser: c } : null;
      }
      case "sacrifice": {
        const c = sacrificeOrbFor(itemClass);
        return c ? { kind, orb: c } : null;
      }
      case "vaal":
        return o === "corruption" ? { kind, omen: "corruption" } : { kind };
      case "chaos":
        return { kind, tier, omen: o as "whittling" | "sinistral" | "dextral" | undefined };
      case "alchemy":
        return { kind, omen: o as "sinistral" | "dextral" | undefined };
      case "annul":
        return { kind, omen: o as "greater" | "sinistral" | "dextral" | "light" | undefined };
      case "essence":
        return essence ? { kind, essence, omen: o as "sinistral" | "dextral" | undefined } : null;
      case "desecrate":
        if (!bone) return null;
        {
          const name =
            boneTier === BONE_TIERS.length && bone === "Collarbone"
              ? ALTERED_BONE
              : `${BONE_TIERS[Math.min(boneTier, BONE_TIERS.length - 1)]} ${bone}`;
          return o === "putrefaction"
            ? { kind, bone: name, putrefaction: true }
            : { kind, bone: name, omen: o as "sinistral" | "dextral" | undefined };
        }
      default:
        return { kind } as Step;
    }
  }, [
    kind,
    tier,
    omen,
    essence,
    bone,
    boneTier,
    catalysing,
    catalystName,
    catalystN,
    qualityN,
    itemClass,
    liquidName,
    fluxTo,
    anointName,
    pool,
  ]);
  // The picked currency follows the item's rarity when it changes (a recipe's rare starting item, a
  // guided step): a normal-only orb on a magic or rare item moves to the one that item takes next.
  useEffect(() => {
    const r = item?.rarity;
    if (r == null) return;
    const next: Record<number, Kind> = { 0: "transmute", 1: "augment", 2: "exalt" };
    const fits: Partial<Record<Kind, number[]>> = {
      transmute: [0],
      alchemy: [0],
      augment: [1],
      regal: [1],
      exalt: [2],
      chaos: [2],
    };
    const f = fits[kind];
    if (f && !f.includes(r)) setKind(next[r] ?? kind);
  }, [item?.rarity]); // eslint-disable-line react-hooks/exhaustive-deps
  return {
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
  };
}
export type CurrencyPick = ReturnType<typeof useCurrencyPick>;

/** The picked currency on the item: what it will do under Hinekora's Lock (`foreseen`), why it can't be used
 * (`stepBlock`: every one of 8 seeded tries refused; a refusal that depends on the roll, e.g. an essence
 * whose removal leaves no room, stays usable) and what it costs (`stepCost`, null = unpriced). */
export function useStepCheck({
  pool,
  item,
  step,
  cfg,
  prices,
}: {
  pool: Pool | null;
  item: Item | null;
  step: Step | null;
  cfg: Settings;
  prices: Map<string, number>;
}) {
  // Hinekora's Lock: the locked item's outcome for the selected currency is fixed, so show it.
  const foreseen = useMemo(
    () =>
      pool && item?.lock != null && step && step.kind !== "lock" ? applyStep(pool, item, step, Math.random, cfg) : null,
    [pool, item, step, cfg],
  );
  const unrevealed = item?.mods.some((m) => m.unrevealed) ?? false;
  const stepBlock = useMemo(() => {
    if (!pool || !item || !step || unrevealed) return null;
    let why: string | null = null;
    for (let seed = 1; seed <= 8; seed++) {
      const r = applyStep(pool, item, step, mulberry32(seed), cfg);
      if (!("error" in r)) return null;
      why = r.error;
    }
    return why;
  }, [pool, item, step, cfg, unrevealed]);
  const stepCost = useMemo(() => {
    if (!step) return null;
    const ps = stepItems(step).map((n) => prices.get(n));
    return ps.every((p) => p != null) ? ps.reduce((s, p) => s + p!, 0) : null;
  }, [step, prices]);
  return { foreseen, unrevealed, stepBlock, stepCost };
}
export type StepCheck = ReturnType<typeof useStepCheck>;

/** The odds of the next use (or, with a desecrated mod unrevealed, of the reveal's options), filtered by the
 * odds table's search box. They follow a click in a deferred render: some are 4000 simulated uses (Alchemy
 * on a ring ~85 ms in Chromium), which held up the click's own redraw; `oddsStale` while they catch up. */
export function useOdds({
  pool,
  item,
  step,
  cfg,
  lord,
}: {
  pool: Pool | null;
  item: Item | null;
  step: Step | null;
  cfg: Settings;
  lord: Lord | "";
}) {
  const [oddsFilter, setOddsFilter] = useState("");
  const dItem = useDeferredValue(item);
  const dStep = useDeferredValue(step);
  const dCfg = useDeferredValue(cfg);
  const dLord = useDeferredValue(lord);
  const oddsStale = dItem !== item || dStep !== step || dCfg !== cfg || dLord !== lord;
  const odds = useMemo(() => {
    if (!pool || !dItem) return null;
    if (dItem.mods.some((m) => m.unrevealed))
      return { rows: revealOdds(pool, dItem, dCfg, dLord || undefined), exact: false, applies: 1, reveal: true };
    if (!dStep) return null;
    return { ...stepOdds(pool, dItem, dStep, dCfg), reveal: false };
  }, [pool, dItem, dStep, dCfg, dLord]);
  const oddsRows = useMemo(() => {
    const q = oddsFilter.trim().toLowerCase();
    return (odds?.rows ?? []).filter((r) => !q || r.text.toLowerCase().includes(q));
  }, [odds, oddsFilter]);
  return { odds, oddsRows, oddsStale, oddsFilter, setOddsFilter };
}
export type Odds = ReturnType<typeof useOdds>;
