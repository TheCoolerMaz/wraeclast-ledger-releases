// Gold model (Gold tab, src/Gold.tsx): buy an item on the exchange, sell it to a vendor, optionally with an
// Omen of Bartering active. Everything here rests on unverified assumptions, exposed as settings:
// - `vendor_gold` is GoldBaseTypePrices.Cost; a vendor pays 11% of it per unit and a stack its
//   units × that (`VENDOR_SHARE`, the default of the `vendorShare` setting; in-game readings:
//   An Audience with the King sells for 2,200 (Cost 20,000), a stack of 20 Exalted Orbs for 600 (30 each, Cost 273)).
// - The Omen's multiplier (`OMEN_DIST`): a sale pays x or 1/x times the price, each about half
//   the time, x evenly 1–11, so 1/11–11× overall, mean 3.137. Half the sales pay less than selling
//   without. The halves are an in-game observation; the top of 11× and the 1/x low side are
//   readings from recorded sales: Saga stacks of 10 (plain 22,000)
//   at 198k / 220k / 242k = 9 / 10 / 11×, Call of the Shadows stacks of 5 (plain 11,000) at 33k–110k
//   and 120k (≈ 11×), and lows at 2,750 and 2,200 (1/4, 1/5); a Gwennen rare (plain 3,500) at 875
//   and 437 (1/4, 1/8). Not a counted sample: the recordings show mostly the good rolls.
// - Buy back: a bad roll can be bought back from the vendor for what it paid,
//   so it costs only the Omen, and the item is sold again with a fresh one. Seen for fractions;
//   assumed for every roll, so the best plan keeps a sale only at or above a threshold multiplier
//   and re-rolls below it. The threshold is chosen per item for the most gold per Divine.
// - The Omen multiplies the whole stack (`omenStack`, default): the 242k on a stack of 10
//   Sagas = 11 × 10 × 2,200. One unit is still offered as a setting.
// Buying costs the item's cross-market value (not a bid on one market) plus the exchange's gold
// fee per unit received, once per sale; each Omen used costs its value plus its own fee.
import type { GoldRow } from "../../api/market";

/** Share of Cost a vendor pays per unit; mirrors `query::VENDOR_SHARE` (Rust). */
export const VENDOR_SHARE = 0.11;

export const OMEN_META = "Metadata/Items/Currency/OmenSellVendorRandomise";

/** Largest multiplier (and the low side's smallest, 1/OMEN_MAX). */
export const OMEN_MAX = 11;
/** Omen outcomes [multiplier, probability]: 1/x or x, half each, x = 1..11 (1× occurs twice). */
export const OMEN_DIST: [number, number][] = Array.from({ length: OMEN_MAX }, (_, i) => i + 1)
  .flatMap((x) => [[1 / x, 1 / (2 * OMEN_MAX)] as [number, number], [x, 1 / (2 * OMEN_MAX)] as [number, number]])
  .sort((a, b) => a[0] - b[0]);
export const OMEN_MEAN = OMEN_DIST.reduce((s, [m, p]) => s + m * p, 0);

export interface GoldSettings {
  /** Share of `vendor_gold` a vendor pays per unit (1 = all of it). */
  vendorShare: number;
  useOmen: boolean;
  /** Buy back rolls below the threshold and re-roll them with a fresh Omen. */
  buyback: boolean;
  /** The Omen multiplies the whole stack sold (else only one unit's worth). */
  omenStack: boolean;
}

export interface OmenCost {
  valueDiv: number;
  fee: number;
}

/** One Omen plan for a sale: keep rolls ≥ keepFrom (the lowest outcome = keep every roll). */
interface OmenPlan {
  keepFrom: number;
  /** Expected Omens per kept sale (1 / chance a roll is kept). */
  omensPerSale: number;
  /** Expected multiplier of the kept roll. */
  avgKept: number;
  /** Expected gold per sale, net of the item's and the Omens' exchange fees. */
  gold: number;
  /** Expected Divine per sale: the item once, plus the Omens. */
  div: number;
}

export interface GoldCalc {
  /** Net gold per unit without an Omen: vendor gold − exchange fee. */
  unitNet: number;
  /** Gold per Divine spent, without an Omen. */
  plainPerDiv: number;
  /** Units sold per Omen sale (a full stack when the Omen covers the stack, else 1). */
  omenUnits: number;
  /** Best Omen plan under the settings (null: no Omen price or nothing to sell). */
  omen: OmenPlan | null;
  /** Gold per Divine of that plan. */
  omenPerDiv: number | null;
  /** The current rate uses the Omen: it is on, priced, and beats selling without it. */
  usesOmen: boolean;
  /** Gold per Divine under the current settings: with the Omen only where it pays. */
  perDiv: number;
  /** Divine for 1M gold under the current settings (Infinity when it loses gold). */
  divPerM: number;
  /** Gold (millions) from buying the market's whole 24h volume and selling it this way. */
  mGold24h: number;
}

/** Best plan for one sale of gold value `sale` (before the multiplier), bought for `buyDiv` + `buyFee`. */
export function omenPlan(
  sale: number,
  buyDiv: number,
  buyFee: number,
  omen: OmenCost,
  buyback: boolean,
): OmenPlan | null {
  if (sale <= 0 || buyDiv <= 0) return null;
  const levels = buyback ? [...new Set(OMEN_DIST.map(([m]) => m))].sort((a, b) => a - b) : [OMEN_DIST[0][0]];
  let best: OmenPlan | null = null;
  for (const t of levels) {
    let p = 0;
    let mp = 0;
    for (const [m, w] of OMEN_DIST)
      if (m >= t) {
        p += w;
        mp += m * w;
      }
    const k = 1 / p;
    const plan = {
      keepFrom: t,
      omensPerSale: k,
      avgKept: mp / p,
      gold: sale * (mp / p) - buyFee - k * omen.fee,
      div: buyDiv + k * omen.valueDiv,
    };
    if (!best || plan.gold / plan.div > best.gold / best.div) best = plan;
  }
  return best;
}

export function calcGold(r: GoldRow, s: GoldSettings, omen: OmenCost | null): GoldCalc {
  const v = r.value_div;
  const fee = r.gold_fee ?? 0;
  const sell = r.vendor_gold * s.vendorShare;
  const unitNet = sell - fee;
  const plainPerDiv = v > 0 ? unitNet / v : 0;
  const n = s.omenStack ? Math.max(1, r.stack_size ?? 1) : 1;
  const plan = omen && v > 0 ? omenPlan(n * sell, n * v, n * fee, omen, s.buyback) : null;
  const omenPerDiv = plan ? plan.gold / plan.div : null;
  const usesOmen = s.useOmen && omenPerDiv != null && omenPerDiv > plainPerDiv;
  const perDiv = usesOmen ? omenPerDiv! : plainPerDiv;
  // Sales the 24h volume allows (n units each) × gold per sale; plain: units × net per unit.
  const goldPerUnit = usesOmen ? plan!.gold / n : unitNet;
  return {
    unitNet,
    plainPerDiv,
    omenUnits: n,
    omen: plan,
    omenPerDiv,
    usesOmen,
    perDiv,
    divPerM: perDiv > 0 ? 1e6 / perDiv : Infinity,
    mGold24h: v > 0 ? Math.max(0, goldPerUnit) * (r.vol_24h / v) * 1e-6 : 0,
  };
}

/** The Omen's own price from the rows (null when it has no valuation). */
export function omenCost(rows: GoldRow[]): OmenCost | null {
  const o = rows.find((r) => r.meta === OMEN_META);
  return o && o.value_div > 0 && o.gold_fee != null ? { valueDiv: o.value_div, fee: o.gold_fee } : null;
}
