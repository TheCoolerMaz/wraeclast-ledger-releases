// 3-to-1 at the Reforging Bench: three items of a group in, one random item of the group out.
// Prices are each item's own Divine / Exalted / Chaos markets (or the exchange valuation); the outcome odds are an observed sample, so the
// expected value carries a sampling error. Also the fixed tier
// upgrades (runes, essences, distilled emotions: three of one tier, one of the next), which need
// no odds. Pure functions, no I/O.

export interface ReforgeGroup {
  id: string;
  name: string;
  /** What goes in and what comes out, in a sentence. */
  how: string;
  /** Where the odds come from; none shown when there isn't a source of their own. */
  /** What the odds rest on (plain text; the source itself is credited in THIRD_PARTY.md, not in the app). */
  source?: string;
  /** One item of the group, in a sentence ("one refined catalyst comes out"). */
  unit: string;
  /** Outcome counts from the source's reforges (odds = count / total). */
  outcomes: { name: string; count: number }[];
  notes: string[];
}

// The reforge groups live in a module of their own: the Gold tab imports this file, and module-level
// data here would stay in every bundle that does.

export interface Quote {
  valueDiv: number;
  /** Exchange gold fee per unit received. */
  fee: number | null;
  hours: number;
  /** 24h volume in Divine. */
  volDiv: number;
  changePct: number | null;
  /** Units listed across its exchange books in the latest hour (MarketRow.stock). */
  stock?: number;
  /** Its own markets against Divine / Exalted / Chaos (Rust `currency_markets`). */
  markets?: MarketQuote[];
}

/** One item's market against a currency over 24 hours; prices are the currency per item. */
export interface MarketQuote {
  currency: string;
  currency_div: number;
  currency_fee: number | null;
  hours: number;
  units: number;
  currency_units: number;
  /** Unit-weighted median of the hours' VWAPs. */
  median: number;
  /** Instant buy / sell: the median high / low end of the hours where takers paid it. */
  buy: number | null;
  buy_hours: number;
  sell: number | null;
  sell_hours: number;
  stock: number;
  currency_stock: number;
}

/**
 * What the reforge prices at: `instant` = what crossing the book costs in each market (buy at its
 * high end, sell at its low end), the cheapest market to buy in and the dearest to sell in; `median`
 * = each market's median hourly price, the same choice of markets; `valuation` = the cross-market
 * 24h valuation in Divine (sales received in Divine).
 */
export type PriceBasis = "instant" | "median" | "valuation";

/** A market counts with fills in at least this many of the 24 hours (the tab's liquidity bar). */
export const MIN_MARKET_HOURS = 12;
/** And carries at least this share of the item's units across its Divine / Exalted / Chaos markets: a side market of a few dozen units a day isn't somewhere to buy a batch or sell one. */
export const MIN_MARKET_SHARE = 0.1;
/** For an instant price, takers seen at that end in at least this many hours (as a loop leg), and the other side listed in the latest hour (selling needs currency on offer, buying needs the item). */
export const MIN_END_HOURS = 4;

/** A batch of inputs is bought only in a market that trades at least its size in a day (units over 24 h
 *  × this): the cheapest books are often thin side markets (Refined Chayula's at 2.4 chaos: 127 a day,
 *  1 listed) that can't fill hundreds at that price. */
const MAX_DAY_SHARE = 1;

/** A price in Divine, where it comes from, and the gold a sale there costs. */
export interface Priced {
  div: number;
  /** The market it's in (null = the valuation). */
  market: MarketQuote | null;
  /** The currency per item in that market. */
  inCurrency: number | null;
  /** Gold per unit sold there: the currency's fee per unit received × the currency received. */
  saleGold: number;
  /** Buying a batch: whether a day's trade where it's bought covers it (true without a batch). */
  carries: boolean;
  /** Buying a batch in a market: the order as the exchange takes it, `items` for `cur` of the currency. */
  ratio?: Ratio;
}

/** An exchange order's ratio: `items` of the item for `cur` of the currency. */
export interface Ratio {
  items: number;
  cur: number;
}

/** The most terms a batch order's pricier side uses: 90% of fills are N:1, 4.9% N:2, 1.5% N:3, 0.8%
 *  N:4 (14 days of hour extremes, see the Spreads ladder), so a cleaner ratio fills sooner. */
export const MAX_RATIO_TERM = 4;

const ratioPrice = (r: Ratio) => r.cur / r.items;

/** Clean ratios for a price `p` (currency per item): the pricier side 1 … MAX_RATIO_TERM, the other
 *  side rounded by `round`. Cleanest (smallest pricier term) first. */
function ratiosFor(p: number, round: (x: number) => number): Ratio[] {
  const out: Ratio[] = [];
  for (let t = 1; t <= MAX_RATIO_TERM; t++) {
    const r = p >= 1 ? { items: t, cur: Math.max(1, round(p * t)) } : { items: Math.max(1, round(t / p)), cur: t };
    if (!out.some((x) => x.items * r.cur === r.items * x.cur)) out.push(r);
  }
  return out;
}

/**
 * The order a batch buys with in market `m`. Instant = the sellers' ask (the market's high end), as the
 * nearest clean ratio at or above it. Patient = a bid first in line, as the Spreads ladder's clean
 * undercut: per pricier term 1 … MAX_RATIO_TERM the ratio just at or below the usual price (median), the
 * cleanest that's still above the crowd's bid (the market's low end), ties nearest the usual price; with
 * no room above the crowd's bid, the crowd's bid's own clean ratio, else the nearest at or below the usual price.
 */
function batchOrder(m: MarketQuote, basis: PriceBasis): Ratio | null {
  const p = marketPrice0(m, "buy", basis);
  if (!(p! > 0)) return null;
  const P = p!;
  const eps = 1e-9;
  if (basis === "instant") {
    // Per term the ratio just at or above the ask.
    const up = ratiosFor(P, P >= 1 ? Math.ceil : Math.floor).filter((r) => ratioPrice(r) >= P * (1 - eps));
    return up.sort((x, y) => ratioPrice(x) - ratioPrice(y))[0] ?? null;
  }
  // Per term the ratio just at or below the usual price.
  const below = ratiosFor(P, P >= 1 ? Math.floor : Math.ceil).filter((r) => ratioPrice(r) <= P * (1 + eps));
  const low = m.sell != null && m.sell > 0 && m.sell < P ? m.sell : null;
  if (low == null) return below.sort((x, y) => ratioPrice(y) - ratioPrice(x))[0] ?? null;
  const ahead = below.find((r) => ratioPrice(r) > low * (1 + eps));
  return (
    ahead ??
    below.find((r) => ratioPrice(r) >= low * (1 - eps)) ??
    below.sort((x, y) => ratioPrice(y) - ratioPrice(x))[0] ??
    null
  );
}

/** "5 for 2 div", "3 per div", "6 chaos each", "17 chaos for 2". */
export function fmtRatio(r: Ratio, currency: string): string {
  const c = CURRENCY_SHORT[currency] ?? currency;
  if (r.cur >= r.items) return r.items === 1 ? `${r.cur} ${c} each` : `${r.cur} ${c} for ${r.items}`;
  return r.cur === 1 ? `${r.items} per ${c}` : `${r.items} for ${r.cur} ${c}`;
}

/** Units a day's trade of `q` holds where `p` buys it: its market's, else every market's at the valuation. */
export function dayUnits(q: Quote, p: Priced): number {
  return p.market ? p.market.units : q.valueDiv > 0 ? q.volDiv / q.valueDiv : 0;
}

/** Why a market doesn't count for a side, or null when it does. `batchDiv` (buying) = the Divine a batch
 *  spends there: a market whose day can't hold that many units doesn't count. */
export function marketSkip(
  m: MarketQuote,
  all: MarketQuote[],
  side: "buy" | "sell",
  basis: PriceBasis,
  batchDiv?: number,
): string | null {
  const why = marketSkipOwn(m, all, side, basis);
  if (why || side !== "buy" || !(batchDiv! > 0)) return why;
  const o = batchOrder(m, basis);
  const need = batchDiv! / ((o ? ratioPrice(o) : marketPrice0(m, side, basis)!) * m.currency_div);
  return m.units < need * MAX_DAY_SHARE ? `trades ${m.units} a day, you need ${Math.round(need)}` : null;
}

function marketPrice0(m: MarketQuote, side: "buy" | "sell", basis: PriceBasis): number | null {
  return basis === "median" ? m.median : side === "buy" ? m.buy : m.sell;
}

function marketSkipOwn(m: MarketQuote, all: MarketQuote[], side: "buy" | "sell", basis: PriceBasis): string | null {
  const units = all.reduce((s, x) => s + x.units, 0);
  if (!(m.currency_div > 0)) return "no price for the currency";
  if (m.hours < MIN_MARKET_HOURS) return `traded in only ${m.hours} of 24 h`;
  if (m.units < MIN_MARKET_SHARE * units) return `only ${((m.units / units) * 100).toFixed(0)}% of its trade`;
  if (basis !== "instant") return m.median > 0 ? null : "no price";
  const v = side === "buy" ? m.buy : m.sell;
  const n = side === "buy" ? m.buy_hours : m.sell_hours;
  if (v == null || !(v > 0) || n < MIN_END_HOURS) return `instant ${side === "buy" ? "buys" : "sales"} in only ${n} h`;
  if ((side === "buy" ? m.stock : m.currency_stock) <= 0) return side === "buy" ? "none listed" : "no buyers listed";
  return null;
}

/**
 * The price to buy (cheapest market) or sell (dearest market) an item at. With no market that
 * qualifies (or `valuation`), the 24h valuation, sold for Divine.
 *
 * Buying a batch (`batchDiv` = the Divine it spends): the highest-tier currency's market (Divine, then
 * Exalted, then Chaos) whose day holds the batch, at a clean ratio there (`batchOrder`); with none,
 * the highest-tier that qualifies otherwise, marked `carries: false` (and the valuation `carries` only
 * if every market's day holds it).
 */
export function priceAt(
  q: Quote | null | undefined,
  side: "buy" | "sell",
  basis: PriceBasis,
  divineFee: number,
  batchDiv?: number,
): Priced | null {
  if (!q) return null;
  const sized = side === "buy" && batchDiv! > 0;
  let best: Priced | null = null;
  let thin: Priced | null = null;
  if (basis !== "valuation")
    for (const m of q.markets ?? []) {
      if (marketSkipOwn(m, q.markets!, side, basis)) continue;
      const ratio = sized ? batchOrder(m, basis) : null;
      const c = ratio ? ratioPrice(ratio) : marketPrice0(m, side, basis)!;
      const div = c * m.currency_div;
      const carries = !sized || !marketSkip(m, q.markets!, side, basis, batchDiv);
      const p: Priced = {
        div,
        market: m,
        inCurrency: c,
        saleGold: (m.currency_fee ?? 0) * c,
        carries,
        ...(ratio ? { ratio } : {}),
      };
      const better = (b: Priced | null) =>
        !b ||
        (sized
          ? m.currency_div > b.market!.currency_div || (m.currency_div === b.market!.currency_div && div < b.div)
          : side === "buy"
            ? div < b.div
            : div > b.div);
      if (carries) {
        if (better(best)) best = p;
      } else if (better(thin)) thin = p;
    }
  if (best || thin) return best ?? thin;
  if (!(q.valueDiv > 0)) return null;
  const v: Priced = {
    div: q.valueDiv,
    market: null,
    inCurrency: null,
    saleGold: q.valueDiv * divineFee,
    carries: true,
  };
  if (sized) v.carries = dayUnits(q, v) >= (batchDiv! / q.valueDiv) * MAX_DAY_SHARE;
  return v;
}

/** Gold to buy one unit at `p`: the item's fee per unit received, plus, in a Chaos / Exalted market,
 *  that currency's fee on the currency it costs (it has to be bought first). */
export function buyGold(p: Priced, itemFee: number | null): number {
  const cur =
    p.market && p.market.currency !== "Divine Orb" && p.inCurrency != null
      ? (p.market.currency_fee ?? 0) * p.inCurrency
      : 0;
  return (itemFee ?? 0) + cur;
}

const CURRENCY_SHORT: Record<string, string> = { "Divine Orb": "div", "Exalted Orb": "ex", "Chaos Orb": "chaos" };

/** "4.1 ex each" for a price of a currency or more, "16 per chaos" under it (how the exchange shows ratios). */
export function fmtInCurrency(p: number, currency: string): string {
  const c = CURRENCY_SHORT[currency] ?? currency;
  const r = (v: number) =>
    v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1).replace(/\.0$/, "") : v.toFixed(2).replace(/\.?0+$/, "");
  return p >= 1 ? `${r(p)} ${c} each` : `${r(1 / p)} per ${c}`;
}

export interface OutcomeRow {
  name: string;
  count: number;
  p: number;
  /** What it sells for (Divine), or null unpriced. */
  price: number | null;
  /** Where it sells (null = valuation or unpriced). */
  sale: Priced | null;
  /** Sold (worth more than an input) or reforged again (the input itself, or worth less: it replaces a purchase). */
  keep: boolean;
  /** What the outcome is worth to you: its price, or an input's price if reforged again. */
  value: number;
  contrib: number;
  quote: Quote | null;
}

interface ReforgeResult {
  input: { name: string; price: number; fee: number; buy: Priced };
  basis: PriceBasis;
  /** Three inputs at their worth: the better of their buy and their own sale. */
  cost: number;
  rows: OutcomeRow[];
  /** Expected value of one output under the keep-or-reforge rule (Divine). */
  ev: number;
  /** Standard error of `ev` from the sample size. */
  se: number;
  profit: number;
  roi: number;
  /** Inputs bought per reforge (outcomes reforged again replace a purchase). */
  bought: number;
  /** Gold per reforge: fees on inputs bought and on the currency received for outcomes sold. */
  gold: number;
  /** Profit per 1M gold spent on fees. */
  divPerMGold: number | null;
  /** The input sells for more than it costs to buy (markets disagreeing): the gap per unit and where
   *  it sells. Not part of the reforge's profit, which is measured against selling the inputs. */
  arbitrage: { perUnit: number; sale: Priced } | null;
  /** Kept outcomes priced at the valuation because no market qualifies (only for instant / median). */
  atValuation: string[];
  missing: string[];
}

/** One member as the input: its buy, the reforge with it, and the headline's profit per Divine spent
 *  on inputs (profit per reforge ÷ the Divine of inputs one reforge buys). */
interface InputChoice {
  name: string;
  buy: Priced;
  result: ReforgeResult;
  perDiv: number;
  /** Trades in enough hours to trust (the tab's liquidity bar). */
  liquid: boolean;
}

/**
 * Every priced member as the input, best first: those whose market's day holds the batch (`spendDiv`)
 * and that trade in at least `MIN_MARKET_HOURS` of 24, then the rest, each by profit per Divine spent
 * (what the headline scales). The first is the default input. Picking the cheapest buy instead chooses
 * the member whose markets disagree most (Refined Skittering at 2 chaos in a 64-a-day Chaos market,
 * selling for 0.53 div in Divine), the worst input once each is counted at its own sale.
 */
export function inputChoices(
  g: ReforgeGroup,
  quotes: Map<string, Quote>,
  divineFee: number,
  basis: PriceBasis = "valuation",
  spendDiv?: number,
): InputChoice[] {
  const out: InputChoice[] = [];
  for (const o of g.outcomes) {
    const q = quotes.get(o.name);
    const buy = priceAt(q, "buy", basis, divineFee, spendDiv);
    if (!q || !buy || out.some((c) => c.name === o.name)) continue;
    const result = evalInput(g, quotes, divineFee, o.name, buy, basis);
    const spent = result.bought * buy.div;
    out.push({
      name: o.name,
      buy,
      result,
      perDiv: spent > 0 ? result.profit / spent : -Infinity,
      liquid: q.hours >= MIN_MARKET_HOURS,
    });
  }
  const rank = (c: InputChoice) => (c.buy.carries && c.liquid ? 0 : 1);
  return out.sort((a, b) => rank(a) - rank(b) || b.perDiv - a.perDiv);
}

/**
 * One reforge in steady state. The input is `inputName` if priced, else the best of `inputChoices`;
 * `spendDiv` = the batch's spend on inputs, which decides the market it's bought in. An outcome
 * selling for less than an input costs is reforged again instead of sold, which saves buying one;
 * so each outcome is worth max(its sale price, the input's buy price).
 */
export function reforgeEV(
  g: ReforgeGroup,
  quotes: Map<string, Quote>,
  divineFee: number,
  inputName?: string,
  basis: PriceBasis = "valuation",
  spendDiv?: number,
): ReforgeResult | null {
  if (inputName) {
    const buy = priceAt(quotes.get(inputName), "buy", basis, divineFee, spendDiv);
    if (buy && g.outcomes.some((o) => o.name === inputName))
      return evalInput(g, quotes, divineFee, inputName, buy, basis);
  }
  return inputChoices(g, quotes, divineFee, basis, spendDiv)[0]?.result ?? null;
}

function evalInput(
  g: ReforgeGroup,
  quotes: Map<string, Quote>,
  divineFee: number,
  pick: string,
  buy: Priced,
  basis: PriceBasis,
): ReforgeResult {
  const total = g.outcomes.reduce((s, o) => s + o.count, 0);
  const input = { name: pick, price: buy.div, fee: quotes.get(pick)!.fee ?? 0, buy };
  // The inputs' own sale: with markets that disagree, an input bought in one sells for more in
  // another (Refined Chayula's bought at 0.156 in Chaos, sold at 0.571 in Divine). That gap needs no
  // reforge, so the reforge is measured against selling the inputs: each is worth the better of its
  // buy and its sale, and the gap is shown on its own.
  const inputSale = priceAt(quotes.get(pick), "sell", basis, divineFee);
  const worth = Math.max(buy.div, inputSale?.div ?? 0);
  const arbitrage =
    inputSale && inputSale.div > buy.div * (1 + 1e-9) ? { perUnit: inputSale.div - buy.div, sale: inputSale } : null;
  const rows: OutcomeRow[] = g.outcomes.map((o) => {
    const q = quotes.get(o.name) ?? null;
    const sale = priceAt(q, "sell", basis, divineFee);
    const price = sale?.div ?? null;
    const p = o.count / total;
    const keep = price != null && price > worth;
    // Unpriced outcomes count as an input's worth (reforged again).
    const value = keep ? price! : worth;
    return { name: o.name, count: o.count, p, price, sale, keep, value, contrib: p * value, quote: q };
  });
  const ev = rows.reduce((s, r) => s + r.contrib, 0);
  const ex2 = rows.reduce((s, r) => s + r.p * r.value * r.value, 0);
  const se = Math.sqrt(Math.max(0, ex2 - ev * ev) / total);
  const cost = 3 * worth;
  const recycled = rows.filter((r) => !r.keep).reduce((s, r) => s + r.p, 0);
  const bought = 3 - recycled;
  const saleGold = rows.filter((r) => r.keep).reduce((s, r) => s + r.p * r.sale!.saleGold, 0);
  // Buying in a Chaos / Exalted market needs that currency first: its fee per unit received too
  // (sales already paid it).
  const gold = bought * buyGold(buy, input.fee) + saleGold;
  const profit = ev - cost;
  // Outcomes no market qualifies for, priced at the valuation (a mid price) among market prices.
  const atValuation =
    basis === "valuation" ? [] : rows.filter((r) => r.keep && r.sale && !r.sale.market).map((r) => r.name);
  return {
    input,
    basis,
    cost,
    rows,
    ev,
    se,
    profit,
    roi: profit / cost,
    bought,
    gold,
    arbitrage,
    atValuation,
    divPerMGold: gold > 0 ? (profit / gold) * 1e6 : null,
    missing: rows.filter((r) => r.price == null).map((r) => r.name),
  };
}

// ---- Tier upgrades: three of one tier in, one of the next tier of the same kind out (no odds).

export interface UpgradeChain {
  family: "Runes" | "Essences" | "Distilled Emotions";
  name: string;
  /** Lowest tier first; three of tier i reforge into one of tier i + 1. */
  tiers: string[];
}

const RUNES = [
  "Desert",
  "Glacial",
  "Storm",
  "Iron",
  "Body",
  "Mind",
  "Rebirth",
  "Inspiration",
  "Stone",
  "Vision",
  "Robust",
  "Adept",
  "Resolve",
  "Tempered",
  "Ward",
  "Charging",
];
const ESSENCES = [
  "the Body",
  "the Mind",
  "Enhancement",
  "Abrasion",
  "Flames",
  "Ice",
  "Electricity",
  "Ruin",
  "Battle",
  "Sorcery",
  "Haste",
  "the Infinite",
  "Seeking",
  "Insulation",
  "Thawing",
  "Grounding",
  "Alacrity",
  "Opulence",
  "Command",
];
const EMOTIONS = [
  "Diluted Liquid Ire",
  "Diluted Liquid Guilt",
  "Diluted Liquid Greed",
  "Liquid Paranoia",
  "Liquid Envy",
  "Liquid Disgust",
  "Liquid Despair",
  "Concentrated Liquid Fear",
  "Concentrated Liquid Suffering",
  "Concentrated Liquid Isolation",
];

export const UPGRADE_CHAINS: UpgradeChain[] = [
  ...RUNES.map((t): UpgradeChain => ({
    family: "Runes",
    name: `${t} Rune`,
    tiers: [`Lesser ${t} Rune`, `${t} Rune`, `Greater ${t} Rune`],
  })),
  ...ESSENCES.map((t): UpgradeChain => ({
    family: "Essences",
    name: `Essence of ${t}`,
    tiers: [`Lesser Essence of ${t}`, `Essence of ${t}`, `Greater Essence of ${t}`],
  })),
  { family: "Distilled Emotions", name: "Distilled Emotions", tiers: EMOTIONS },
];

export interface UpgradeRow {
  chain: UpgradeChain;
  from: string;
  to: string;
  /** Tiers climbed: 3^steps inputs make one output, in (3^steps − 1) / 2 reforges. */
  steps: number;
  inputs: number;
  reforges: number;
  inPrice: number;
  outPrice: number;
  /** Where the inputs are bought and the output sold (market null = the valuation). */
  inBuy: Priced;
  outSale: Priced;
  cost: number;
  profit: number;
  roi: number;
  /** Fees on the inputs bought and on the currency received for the output. */
  gold: number;
  divPerMGold: number | null;
  inQ: Quote;
  outQ: Quote;
}

/** Every climb within a chain (one tier or several) whose two ends have an exchange price. */
export function upgrades(
  chains: UpgradeChain[],
  quotes: Map<string, Quote>,
  divineFee: number,
  basis: PriceBasis = "valuation",
): UpgradeRow[] {
  const out: UpgradeRow[] = [];
  for (const chain of chains)
    for (let i = 0; i < chain.tiers.length; i++)
      for (let j = i + 1; j < chain.tiers.length; j++) {
        const inQ = quotes.get(chain.tiers[i]);
        const outQ = quotes.get(chain.tiers[j]);
        if (!inQ || !outQ || !(inQ.valueDiv > 0) || !(outQ.valueDiv > 0)) continue;
        // In each end's own markets, as the catalysts are (the valuation alone shows Lesser Iron Rune →
        // Iron Rune +80% where the Iron Rune's instant sale is −97%).
        const inBuy = priceAt(inQ, "buy", basis, divineFee)!;
        const outSale = priceAt(outQ, "sell", basis, divineFee)!;
        const steps = j - i;
        const inputs = 3 ** steps;
        const cost = inputs * inBuy.div;
        const profit = outSale.div - cost;
        const gold = inputs * buyGold(inBuy, inQ.fee) + outSale.saleGold;
        out.push({
          chain,
          from: chain.tiers[i],
          to: chain.tiers[j],
          steps,
          inputs,
          reforges: (inputs - 1) / 2,
          inPrice: inBuy.div,
          outPrice: outSale.div,
          inBuy,
          outSale,
          cost,
          profit,
          roi: profit / cost,
          gold,
          divPerMGold: gold > 0 ? (profit / gold) * 1e6 : null,
          inQ,
          outQ,
        });
      }
  return out;
}

/** Expected count of each kept outcome in `n` reforges, against its 24h exchange volume in units. */
/** What `n` reforges put up for sale per outcome, against a day of the market it's sold in. */
interface BatchSale {
  name: string;
  /** Expected units sold, and their worth at the sale price (Divine). */
  units: number;
  div: number;
  /**
   * The last 24 hours in the market it sells in (its Divine / Exalted / Chaos market when the price
   * comes from one, else all its markets at the valuation): units, and their worth in Divine.
   */
  dayUnits: number;
  dayDiv: number;
  /** The batch's units ÷ the day's units (null: nothing traded). */
  share: number | null;
}

export function batch(r: ReforgeResult, n: number): BatchSale[] {
  return r.rows
    .filter((x) => x.keep && x.price)
    .map((x) => {
      const units = n * x.p;
      const m = x.sale?.market;
      const dayUnits = m ? m.units : x.quote && x.quote.valueDiv > 0 ? x.quote.volDiv / x.quote.valueDiv : 0;
      const dayDiv = m ? m.units * m.median * m.currency_div : (x.quote?.volDiv ?? 0);
      return {
        name: x.name,
        units,
        div: units * x.price!,
        dayUnits,
        dayDiv,
        share: dayUnits > 0 ? units / dayUnits : null,
      };
    });
}

// ---- Masterwork runes: a rune socketed into an item, a Masterwork Rune per tier up, then an Orb of
// Extraction destroys the item and returns the runes loose (no odds).

export const MASTERWORK_RUNE = "Masterwork Rune";
export const ORB_OF_EXTRACTION = "Orb of Extraction";

/** The rune chains with their Perfect tier, which only a Masterwork Rune reaches. */
export const RUNE_TIERS: UpgradeChain[] = RUNES.map((t): UpgradeChain => ({
  family: "Runes",
  name: `${t} Rune`,
  tiers: [`Lesser ${t} Rune`, `${t} Rune`, `Greater ${t} Rune`, `Perfect ${t} Rune`],
}));

interface MasterworkSettings {
  /** Runes socketed in the item one Orb of Extraction destroys (its empty augment sockets). */
  perItem: number;
  /** What that item costs you, in Divine (typed; 0 = one you have anyway). */
  itemCost: number;
  /** Sell the output at this price instead of its 24h valuation (e.g. the week's median); missing = valuation. */
  sellAt?: (name: string) => number | undefined;
}

export interface MasterworkRow {
  chain: UpgradeChain;
  from: string;
  to: string;
  /** Masterwork Runes per rune: one per tier up. */
  steps: number;
  inPrice: number;
  outPrice: number;
  /** Where the rune in is bought, and the output sold (null: sold at the week's median). */
  inBuy: Priced;
  sale: Priced | null;
  /** Per rune out: the rune in, its Masterwork Runes, a share of the Orb of Extraction and the item. */
  cost: number;
  profit: number;
  roi: number;
  /** Per rune out: fees on the rune, the Masterwork Runes and the Orb's share bought, and on the Divine received. */
  gold: number;
  divPerMGold: number | null;
  inQ: Quote;
  outQ: Quote;
}

/**
 * Every climb within a rune chain by Masterwork Runes (one tier per rune used) whose ends, the
 * Masterwork Rune and the Orb of Extraction have an exchange price. Empty when either of the two
 * isn't priced.
 */
export function masterworks(
  chains: UpgradeChain[],
  quotes: Map<string, Quote>,
  divineFee: number,
  s: MasterworkSettings,
  basis: PriceBasis = "valuation",
): MasterworkRow[] {
  const mw = quotes.get(MASTERWORK_RUNE);
  const orb = quotes.get(ORB_OF_EXTRACTION);
  if (!mw || !orb || !(mw.valueDiv > 0) || !(orb.valueDiv > 0)) return [];
  const mwBuy = priceAt(mw, "buy", basis, divineFee)!;
  const orbBuy = priceAt(orb, "buy", basis, divineFee)!;
  const per = Math.max(1, Math.floor(s.perItem));
  const share = (orbBuy.div + Math.max(0, s.itemCost)) / per;
  const out: MasterworkRow[] = [];
  for (const chain of chains)
    for (let i = 0; i < chain.tiers.length; i++)
      for (let j = i + 1; j < chain.tiers.length; j++) {
        const inQ = quotes.get(chain.tiers[i]);
        const outQ = quotes.get(chain.tiers[j]);
        if (!inQ || !outQ || !(inQ.valueDiv > 0) || !(outQ.valueDiv > 0)) continue;
        const inBuy = priceAt(inQ, "buy", basis, divineFee)!;
        const steps = j - i;
        const cost = inBuy.div + steps * mwBuy.div + share;
        // "Sell at the week's median" overrides the sale (valuation-based, sold for Divine).
        const over = s.sellAt?.(chain.tiers[j]);
        const sale = over != null ? null : priceAt(outQ, "sell", basis, divineFee)!;
        const sell = over ?? sale!.div;
        const profit = sell - cost;
        const gold =
          buyGold(inBuy, inQ.fee) +
          steps * buyGold(mwBuy, mw.fee) +
          buyGold(orbBuy, orb.fee) / per +
          (sale ? sale.saleGold : sell * divineFee);
        out.push({
          chain,
          from: chain.tiers[i],
          to: chain.tiers[j],
          steps,
          inPrice: inBuy.div,
          outPrice: sell,
          inBuy,
          sale,
          cost,
          profit,
          roi: profit / cost,
          gold,
          divPerMGold: gold > 0 ? (profit / gold) * 1e6 : null,
          inQ,
          outQ,
        });
      }
  return out;
}

// ---- How an output sells: the exchange's last week (query::Liquidity) and what's listed now.

/** query::Liquidity: an item's sales over the last `days` days and its hourly prices in Divine. */
export interface Liquidity {
  name: string;
  days: number;
  /** Hours with a sale, of days × 24. */
  hours: number;
  units: number;
  /** Divine paid for those units (today's valuation of the other side). */
  div: number;
  p25: number;
  median: number;
  p75: number;
}

export interface Sales {
  /** Units sold per day over the week, and the hours with a sale of all its hours. */
  perDay: number;
  /** Divine's worth sold per day over the week. */
  divPerDay: number;
  hours: number;
  ofHours: number;
  /** Units listed now (sellers you'd queue behind at their price or yours). */
  listed: number;
  /**
   * Hours for the week's sale rate to take the units listed now and yours: the wait if every
   * listed one sells first and the rate holds. Infinity when nothing sold.
   */
  clearH: number;
  /** Hours for that rate to take yours alone (you undercut everyone listed). */
  ownH: number;
  /** The week's hourly prices, and where today's 24h value sits: above p75 "up", below p25 "down". */
  p25: number;
  median: number;
  p75: number;
  trend: "up" | "down" | null;
}

/** How `units` of an item would sell, from its last week of sales and its listed stock. */
export function sales(l: Liquidity | undefined, q: Quote | undefined, units: number): Sales | null {
  if (!l || !q) return null;
  const ofHours = l.days * 24;
  const perHour = l.units / ofHours;
  const listed = Math.max(0, q.stock ?? 0);
  return {
    perDay: l.units / l.days,
    divPerDay: l.div / l.days,
    hours: l.hours,
    ofHours,
    listed,
    clearH: perHour > 0 ? (listed + units) / perHour : Infinity,
    ownH: perHour > 0 ? units / perHour : Infinity,
    p25: l.p25,
    median: l.median,
    p75: l.p75,
    trend: q.valueDiv > l.p75 * 1.0001 ? "up" : q.valueDiv < l.p25 * 0.9999 ? "down" : null,
  };
}
