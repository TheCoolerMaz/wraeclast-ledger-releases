/**
 * Strategy engine: picks the prices to post, given how fast each price fills.
 *
 * Each market has a ladder of candidate buy (bid) and sell (ask) prices, with the volume per
 * hour that would have reached an order at that price: as the best price ("better", first in
 * line) or at the crowd's price ("tie"). At the crowd's price you wait behind what's already
 * listed: your share of tie volume is order / (order + queue), queue = listed stock on that
 * side (same expected wait for first-come and pro-rata matching). Undercutting skips it.
 *
 * Expected time for an order of size S to fill at a level reached in a share p of hours with
 * average flow F (div/h):   wait for a reaching hour + volume time = (1 - p) / p + S / F.
 *
 * You re-post only at a check (`checkH`: 5 min while playing, the time away otherwise).
 * Range flip: buy and sell orders up at once; the first round trip takes the checks needed for
 * the slower side (the time shown). Its div/h is profit per trip × the slower side's re-posted
 * throughput: per reached hour the smaller of that hour's flow and what one order turns over in
 * it (order ÷ check, one order per hour from hourly checks up), at most one order per check.
 * Loop: legs run one after another, one loop per cycle of whole checks; instant legs (taking
 * listed orders at the worst recent price) cost no wait, posted legs wait for their fill.
 *
 * Every price must straddle the market as it is now: ladder levels are built around the
 * ladder's anchor (median VWAP of the last 3 traded hours) and "steady" also needs the price
 * to have been reached in the last few hours; an instant leg must be evidenced as takeable
 * (two-sided hours, `LoopRow.instant`), have depth on the side taken, and be no better than
 * the leg's current price.
 */
import type { Ladder, Level, LoopRow } from "../../api/spreads";

export interface Settings {
  /** Size of one order, in Divine. */
  orderDiv: number;
  /** How often you check the exchange and re-post, in hours. */
  checkH: number;
  /** Drop options earning less than this many Divine per 1M gold spent on fees (0 = keep all). */
  minDivPerMGold: number;
  /** Tuning overrides (backtest only; the UI leaves them unset): `STEADY_REACH`,
   *  `STEADY_RECENT_REACH`, `MIN_REACH_HOURS`. */
  steadyReach?: number;
  steadyRecentReach?: number;
  minReachHours?: number;
  /** Backtest variant only: per-trip profit and gold as order value × margin (flips) or
   *  order size × gain (loops), instead of what the orders actually exchange (default). */
  orderValueProfit?: boolean;
  /** Override of `MAX_ORDER_OVER_SIZE` for loop legs (backtest only; Infinity = no cap). */
  maxLegOverSize?: number;
  /** Override of `MIN_BID_VALUE_SHARE` (backtest only). */
  minBidValueShare?: number;
  /** Override of `MIN_SQUEEZE_MARGIN_PCT` (backtest only; 0 = off). */
  minSqueezeMarginPct?: number;
  /** Override of `MAX_POST_OVER_MARKET` (backtest only; Infinity = no cap). */
  maxPostOverMarket?: number;
  /** Backtest variant only: flip div/h as one round trip per cycle (the round trip rounded
   *  up to whole checks), instead of the re-posted throughput (`Fill.rateDivH`, default). */
  cycleFill?: boolean;
  /** Backtest variant only: fills worked out for the typed order size, not the whole-unit order
   *  each side actually posts (up to 2× it). */
  nominalFill?: boolean;
  /** Backtest variant only: no cap on how often a loop's instant legs can be taken in an hour
   *  (uncapped, an all-instant loop runs once per check against one order's listed depth). */
  noTakeCap?: boolean;
  /** Backtest only: score on raw hour extremes instead of clipping them to the crowd levels. */
  rawExtremes?: boolean;
  /** Backtest variant only: flip trips per hour = the slower side's orders per hour, whatever each
   *  order's size. */
  minTripUnits?: boolean;
  /** Backtest variant only, bits of the alternative loop sizing: 1 = instant legs in fractions
   *  of a unit, 4 = the take depth checked and capped against the start's value. */
  oldLoopSizing?: number;
  /** Backtest variant only: size loop legs (fill pace, the 2× cap, take depth) at their own items'
   *  values instead of through the loop's rates from path[0]. Not the default: top-12 loops realised
   *  7–12% less away and ~10% less at 1 div playing in backtests. */
  ownLegValues?: boolean;
}

export interface Fill {
  flowDivH: number;
  /** Divine per hour one order re-posted at every check takes at this price: each reached hour's
   *  capture capped at what the order can turn over in it (order ÷ check, one order per hour from
   *  hourly checks up), and at one order per check overall. */
  rateDivH: number;
  fillH: number;
  /** Share of window hours in which this price was reached. */
  reach: number;
  /** The same over the ladder's recent hours (`Ladder.recent_h`). */
  recentReach: number;
}

/** A strategy is "steady" if every posted price was reached in at least this share of hours;
 *  otherwise it's "fishing" (rare fills at extreme prices: big margin, unreliable). */
const STEADY_REACH = 0.5;
/** …and in at least this share of the recent hours (`Ladder.recent_h`, 6): a price the market
 *  has drifted away from can still show a high 24h reach. */
const STEADY_RECENT_REACH = 0.5;

const isSteady = (fills: { reach: number; recentReach: number }[], s: Settings) =>
  fills.every(
    (f) => f.reach >= (s.steadyReach ?? STEADY_REACH) && f.recentReach >= (s.steadyRecentReach ?? STEADY_RECENT_REACH),
  );
/** A level must be reached in at least this many hours of the window to be considered. */
const MIN_REACH_HOURS = 4;
/** Simple view: suggest a market only if its spread held on at least this share of days
 *  (`RangeRow.days_held / days_total`). In the backtest, 0.5 beat 0.7 by 6–9%
 *  realised top-12 div/h at every setting tried (5 min … 8 h checks), on 2–8x
 *  more as-of hours than it lost; 0.4 is the same, 0.6 about half the gain. */
export const MIN_HELD_SHARE = 0.5;
/** A bid must pay at least this share of the pricey item's value (bid × cheap value ≥ share ×
 *  pricey value), else the pair is not offered: markets that trade an item far below its
 *  cross-market valuation (Kaom's Madness <> Exalted: bid 2 Ex for an item valued at ~1400 Ex,
 *  share 0.0014). With profit valued on what changes hands their div/h isn't overstated (steady
 *  picks under 0.25 realised 0.83–1.09× predicted at ≤ 100 div orders) and they
 *  never reach the top 12, but their fills are: they completed a round trip within 2× the
 *  predicted time 0–9% of the time (all picks 47–62%). The floor changes no top-12 pick at any of
 *  five settings and keeps them out of the lists. */
export const MIN_BID_VALUE_SHARE = 0.25;
/** A loop leg posted as an order may ask at most this many times the leg's current market rate
 *  (the ladder's anchor). The flips' floor above has no counterpart in loops otherwise: an hour's
 *  low is sometimes an absurd fill (a Divine sold for 2 Exalted while the market is ~128), a
 *  crowd level when it recurs, and a leg posted there makes a loop "+5000%". 4 = the same quarter
 *  of the market as `MIN_BID_VALUE_SHARE`. */
export const MAX_POST_OVER_MARKET = 4;
/** A pair squeezed inside one whole-number step (both prices within n … n+1 of the ratio, at least
 *  one of them a fraction: 8 / 8.5, 8.5 / 9, 3 / 3.5) is offered only if its margin reaches this
 *  many percent: half-step orders fill when they are reasonable, but a spread inside one whole
 *  number isn't worth the squeeze. A half-step inside one step
 *  is worth about 1 / (2 × price), so 10 = no squeezing from a price of about 5 upward (1.5 / 2 is
 *  33%, 3 / 3.5 17%, 8 / 8.5 6%). Wider pairs with a half-step on one side (7.5 / 9) are untouched. */
export const MIN_SQUEEZE_MARGIN_PCT = 10;

/** Both prices inside one whole-number step of the ratio, not both whole. Prices under 1 (one cheap unit
 *  buys several pricey ones, e.g. 2:3) are read inverted, where their whole numbers are; a pair
 *  straddling 1 spans a step boundary and is not a squeeze. */
export function squeezedInOneStep(bid: number, ask: number): boolean {
  let lo = bid,
    hi = ask;
  if (ask <= 1) [lo, hi] = [1 / ask, 1 / bid];
  else if (bid < 1) return false;
  const eps = 1e-9 * hi;
  const n = Math.floor(lo + eps);
  if (hi > n + 1 + eps) return false;
  const whole = (x: number) => Math.abs(x - Math.round(x)) <= eps;
  return !(whole(lo) && whole(hi));
}

/** Strategies slower than this are not considered at all. */
export const MAX_ROUND_TRIP_H = 48;

export function levelFill(
  l: Level,
  windowH: number,
  s0: Settings,
  queueDiv: number,
  recentH = 6,
  orderDiv = s0.orderDiv,
): Fill {
  // The order this level actually posts (whole units), not the size typed in.
  const s = orderDiv === s0.orderDiv ? s0 : { ...s0, orderDiv };
  const tieShare = s.orderDiv / (s.orderDiv + Math.max(queueDiv, 0));
  const flow = l.better_div_h + tieShare * l.tie_div_h;
  if (flow <= 0 || l.hours < (s.minReachHours ?? MIN_REACH_HOURS))
    return { flowDivH: 0, rateDivH: 0, fillH: Infinity, reach: 0, recentReach: 0 };
  // Capture per hour of each type: first in line, or your share of the crowd's queue.
  const perBetterHour = l.better_hours ? (l.better_div_h * windowH) / l.better_hours : 0;
  const perTieHour = l.tie_hours ? (tieShare * l.tie_div_h * windowH) / l.tie_hours : 0;
  // Hours in which your order would fill outright; reach counts only hours where you'd get
  // something meaningful (a queue position that captures < 10% of an order doesn't count).
  const fillHours = (perBetterHour >= s.orderDiv ? l.better_hours : 0) + (perTieHour >= s.orderDiv ? l.tie_hours : 0);
  const tieUseful = perTieHour >= 0.1 * s.orderDiv;
  const useful = l.better_hours + (tieUseful ? l.tie_hours : 0);
  const reach = useful / windowH;
  const recentReach = ((l.recent_better_hours ?? 0) + (tieUseful ? (l.recent_tie_hours ?? 0) : 0)) / recentH;
  let fillH: number;
  if (fillHours > 0) {
    // Wait for an hour that fills it, then the time within that hour.
    const p = fillHours / windowH;
    fillH = (1 - p) / p + s.orderDiv / Math.max(perBetterHour, perTieHour);
  } else {
    // No single hour fills it: accumulate over hours at the average rate.
    fillH = s.orderDiv / flow;
  }
  const perHourCap = s.orderDiv / Math.min(s.checkH, 1);
  const rateDivH = Math.min(
    s.orderDiv / s.checkH,
    (l.better_hours * Math.min(perBetterHour, perHourCap) + l.tie_hours * Math.min(perTieHour, perHourCap)) / windowH,
  );
  return { flowDivH: flow, rateDivH, fillH, reach, recentReach };
}

/** Whole check intervals needed for something taking `h` hours (at least one). */
export function cycleH(h: number, checkH: number): number {
  if (!Number.isFinite(h)) return Infinity;
  return Math.max(1, Math.ceil(h / checkH - 1e-9)) * checkH;
}

/** Scale a level's ratio to whole units worth about `orderDiv`. */
export function scaleOrder(l: { cheap: number; pricey: number }, priceyDiv: number, orderDiv: number) {
  const k = Math.max(1, Math.round(orderDiv / (l.pricey * priceyDiv)));
  return { cheap: l.cheap * k, pricey: l.pricey * k, valueDiv: l.pricey * k * priceyDiv };
}

export interface RangeStrategy {
  bid: Level;
  ask: Level;
  bidFill: Fill;
  askFill: Fill;
  marginPct: number;
  /** Both orders up at once: the slower side. */
  roundTripH: number;
  /** Round trip rounded up to whole check intervals. */
  cycleH: number;
  /** Round trips per hour behind the div/h figures: the slower side's re-posted throughput
   *  (`Fill.rateDivH`) ÷ order size. */
  tripsH: number;
  /** Actual order value after rounding to whole units: the larger of the buy and sell orders'
   *  pricey units × valuation. Sizing only (the 2× cap, "Min order"). */
  orderValueDiv: number;
  /** Pricey units bought and sold per round trip: the smaller of the two whole-unit orders (the
   *  buy and sell orders round separately when their ratios differ, e.g. 7:2 vs 4:1). */
  tripUnits: number;
  /** What a round trip gains, valued in the cheap item: tripUnits × (ask − bid) × cheap value. */
  perTripDiv: number;
  goldPerTrip: number;
  profitDivH: number;
  goldH: number;
  netDivH: number;
  netPerTripDiv: number;
  /** Lowest reach of the two prices. */
  reach: number;
  /** Lowest recent reach of the two prices. */
  recentReach: number;
  /** reach ≥ STEADY_REACH and recentReach ≥ STEADY_RECENT_REACH; else fishing. */
  steady: boolean;
}

interface GoldInfo {
  /** Gold per Divine's worth received, for the pricey and cheap item. */
  gPricey: number;
  gCheap: number;
  priceyDiv: number;
  /** Divine value of one cheap unit. */
  cheapDiv: number;
}

/** Gold efficiency filter: Divine profit per 1M gold of fees must reach the user's minimum. */
const goldOk = (perTripDiv: number, goldPerTrip: number, s: Settings) =>
  s.minDivPerMGold <= 0 || goldPerTrip <= 0 || (perTripDiv / goldPerTrip) * 1e6 >= s.minDivPerMGold;

export function rangeStrategies(ladder: Ladder, g: GoldInfo, s: Settings): RangeStrategy[] {
  const out: RangeStrategy[] = [];
  // Each side's fill for the whole-unit order it posts (a 19 div unit on a 10 div setting is a 19 div
  // order: it fills at 19 div's pace, and the trips per hour are counted in those orders).
  const side = (l: Level, q: number) => {
    const order = scaleOrder(l, g.priceyDiv, s.orderDiv);
    const val = s.nominalFill || !(order.valueDiv > 0) ? s.orderDiv : order.valueDiv;
    return { l, order, val, f: levelFill(l, ladder.window_h, s, q, ladder.recent_h, val) };
  };
  const bids = ladder.bids.map((l) => side(l, ladder.bid_queue_div)).filter((x) => x.f.flowDivH > 0);
  const asks = ladder.asks.map((l) => side(l, ladder.ask_queue_div)).filter((x) => x.f.flowDivH > 0);
  const minShare = s.minBidValueShare ?? MIN_BID_VALUE_SHARE;
  for (const b of bids) {
    if (g.cheapDiv > 0 && g.priceyDiv > 0 && b.l.price * g.cheapDiv < minShare * g.priceyDiv) continue;
    const bidOrder = b.order;
    for (const a of asks) {
      if (a.l.price <= b.l.price) continue;
      const m = a.l.price / b.l.price - 1;
      if (m * 100 < (s.minSqueezeMarginPct ?? MIN_SQUEEZE_MARGIN_PCT) && squeezedInOneStep(b.l.price, a.l.price))
        continue;
      const roundTrip = Math.max(b.f.fillH, a.f.fillH);
      const cyc = cycleH(roundTrip, s.checkH);
      const size = bidOrder.valueDiv;
      const units = Math.min(bidOrder.pricey, a.order.pricey);
      // What a round trip exchanges: buy `units` pricey for units × bid cheap, sell them for
      // units × ask. The gain is (ask − bid) cheap per unit, worth the cheap item's value; the
      // pricey item's cross-market valuation doesn't enter (order value × margin overstates it:
      // ~1.2× at the median, 700× on Kaom's Madness <> Exalted).
      const perTrip = s.orderValueProfit ? size * m : units * (a.l.price - b.l.price) * g.cheapDiv;
      // Gold per unit received: the bought pricey units and the cheap units the sale brings in.
      const goldPerTrip = s.orderValueProfit
        ? size * (g.gPricey + (1 + m) * g.gCheap)
        : units * (g.priceyDiv * g.gPricey + a.l.price * g.cheapDiv * g.gCheap);
      if (!goldOk(perTrip, goldPerTrip, s)) continue;
      const netPerTrip = perTrip;
      // Round trips per hour: the slower side's throughput with the order re-posted at every
      // check. One trip per cycle (`cycleFill`) charges every trip the wait for an hour that
      // reaches the price, so a small order never fills twice in one hour and div/h rises almost
      // in proportion to order size at fast checks.
      // Each side's orders per hour (its throughput ÷ the order it posts); the slower one sets the pace.
      // Counted in pricey units: when the two orders round to different sizes (buy 2, sell 1), the
      // slower side's orders per hour × the smaller order understates what changes hands, up to 2×
      // (`minTripUnits` = that count).
      const ordersH = (x: typeof b) => x.f.rateDivH / x.val;
      const tripsH = s.cycleFill
        ? 1 / cyc
        : s.minTripUnits
          ? Math.min(ordersH(b), ordersH(a))
          : Math.min(ordersH(b) * bidOrder.pricey, ordersH(a) * a.order.pricey) / units;
      out.push({
        bid: b.l,
        ask: a.l,
        bidFill: b.f,
        askFill: a.f,
        marginPct: m * 100,
        roundTripH: roundTrip,
        cycleH: cyc,
        tripsH,
        // The larger of the two orders: what the 2× order cap and the "Min order" badge must check
        // (the buy order alone would let a 30 div sell order through on a 10 div setting).
        orderValueDiv: Math.max(size, a.order.valueDiv),
        tripUnits: units,
        perTripDiv: perTrip,
        goldPerTrip,
        profitDivH: perTrip * tripsH,
        goldH: goldPerTrip * tripsH,
        netDivH: netPerTrip * tripsH,
        netPerTripDiv: netPerTrip,
        reach: Math.min(b.f.reach, a.f.reach),
        recentReach: Math.min(b.f.recentReach, a.f.recentReach),
        steady: isSteady([b.f, a.f], s),
      });
    }
  }
  return out;
}

export interface Choice<T> {
  best: T;
  /** Noticeably faster alternative (if any pays). */
  faster?: T;
  /** Noticeably wider-margin alternative (if any pays). */
  wider?: T;
  all: T[];
}

export function choose<T extends { netDivH: number; roundTripH: number; marginPct: number }>(
  all: T[],
): Choice<T> | null {
  const paying = all.filter((x) => x.netDivH > 0 && x.roundTripH <= MAX_ROUND_TRIP_H);
  if (!paying.length) return null;
  const byNet = (a: T, b: T) => b.netDivH - a.netDivH;
  const best = [...paying].sort(byNet)[0];
  const faster = paying.filter((x) => x.roundTripH < best.roundTripH * 0.6).sort(byNet)[0];
  const wider = paying.filter((x) => x.marginPct > best.marginPct * 1.3).sort(byNet)[0];
  return { best, faster, wider, all: paying.sort(byNet) };
}

// ---------------------------------------------------------------- loops

export interface LegOption {
  mode: "instant" | "post";
  reach: number;
  recentReach: number;
  /** Units of the next item received per unit given. */
  rate: number;
  fillH: number;
  level?: Level;
  /** For "instant": the listed Divine of the item received (`take_depth_div`): what an hour can give. */
  depthDiv?: number;
  /** For "post": this level's fill for an order of a given Divine value (the leg's own whole-unit
   *  order, known once the loop's legs are chosen). */
  fillAt?: (orderDiv: number) => Fill;
  /** For "post": whether you are buying the pricey item of that market (bid) or selling it. */
  side?: "bid" | "ask";
}

export interface LoopStrategy {
  legs: LegOption[];
  gainPct: number;
  /** Gain with every leg at its current price (ladder anchor): the part of gainPct that is the
   *  markets disagreeing (often gold-gated, e.g. routes through Exalted), not spread capture. */
  fairGainPct: number;
  /** Per leg: the market's current price as a rate (units received per unit given, from the
   *  ladder anchor). */
  fairRates: number[];
  cycleH: number;
  roundTripH: number;
  marginPct: number;
  /** The posted / taken amounts per leg for your order size (`loopOrders`). */
  orders: LegAmount[];
  /** Units of path[0] that go all the way round: the smallest leg's order expressed in start
   *  units (whole-unit rounding makes legs differ; the rest is left over or topped up). */
  startUnits: number;
  /** startUnits in Divine (path[0]'s value). */
  startDiv: number;
  /** The largest leg order in Divine (its give in start units × path[0]'s value): the 2× cap. Whole-unit
   *  rounding can make one leg much bigger than the order size. */
  maxLegDiv: number;
  /** The same at each leg's own item's value (what the "Largest step" badge shows): after a gap
   *  between markets a later leg is worth more than the loop's rates say. */
  largestLegDiv: number;
  /** What a loop gains: startDiv × gain. */
  perTripDiv: number;
  netPerTripDiv: number;
  goldPerTrip: number;
  netDivH: number;
  reach: number;
  recentReach: number;
  steady: boolean;
}

/** A flip or loop is not offered when its smallest whole-unit order is worth more than this ×
 *  the user's order size (the order size says how much they'll commit).
 *  Spreads apply it where strategies are collected; loops apply it per leg in `loopStrategies`. */
export const MAX_ORDER_OVER_SIZE = 2;

interface LegAmount {
  give: number;
  get: number;
}

/** Orders for each leg of a loop starting with `start` units of path[0], chained: a posted leg
 *  rounds to whole units of its ratio, an instant take to whole units of its pricier side (at least
 *  one: "get ≈0.76" of an item worth ~19 div can't be taken), and the next leg starts from exactly
 *  what that leg delivers. `fractionalTakes` = instant legs as what you have × the rate (backtest). */
export function loopOrders(legs: LegOption[], start: number, fractionalTakes = false): LegAmount[] {
  const out: LegAmount[] = [];
  let amount = start;
  for (const o of legs) {
    if (o.mode === "instant") {
      if (fractionalTakes || !(o.rate > 0)) out.push({ give: amount, get: amount * o.rate });
      // Whole units of the pricier side of the take (fewer, dearer units), the other at the rate.
      else if (o.rate >= 1) {
        const give = Math.max(1, Math.round(amount));
        out.push({ give, get: give * o.rate });
      } else {
        const get = Math.max(1, Math.round(amount * o.rate));
        out.push({ give: get / o.rate, get });
      }
    } else {
      const lv = o.level!;
      // Bid: buying the pricey item with the cheap one. Ask: selling the pricey one.
      const [giveUnit, getUnit] = o.side === "bid" ? [lv.cheap, lv.pricey] : [lv.pricey, lv.cheap];
      const k = Math.max(1, Math.round(amount / giveUnit));
      out.push({ give: k * giveUnit, get: k * getUnit });
    }
    amount = out[out.length - 1].get;
  }
  return out;
}

/** `startValueDiv` = Divine value of one unit of path[0] (0 = unknown: profit falls back to
 *  order size × gain). `values` = every item's Divine value (`Spreads.value_div`): each leg's orders are
 *  valued at their own items' values; without it (or for an item without one), through the loop's
 *  rates from path[0]'s value, which undervalues the legs after the markets' disagreement (a 17.8 div
 *  leg read as 10.1). */
export function loopStrategies(
  loop: LoopRow,
  ladders: Record<string, Ladder>,
  s: Settings,
  startValueDiv = 0,
  values?: Record<number, number>,
): LoopStrategy[] {
  const options: LegOption[][] = [];
  let fairGain = 1;
  const fairRates: number[] = [];
  for (let i = 0; i < 3; i++) {
    const x = loop.path[i];
    const y = loop.path[(i + 1) % 3];
    const opts: LegOption[] = [];
    const lad = ladders[`${Math.min(x, y)}-${Math.max(x, y)}`];
    if (lad) {
      // Current price of this leg as a rate (units of y per x), from the ladder's anchor.
      const fair = y === lad.pricey ? 1 / lad.anchor : lad.anchor;
      fairGain *= fair;
      fairRates.push(fair);
      // Instant: take listed orders at the taker's end of the recent range. Only when that end
      // is evidenced by two-sided hours, the side taken has depth, and it is no better than
      // the current price (a taker pays through the market; a better rate is stale).
      const rate = loop.worst_rates[i];
      const depth = loop.take_depth_div?.[i] ?? loop.depth_div;
      // Depth against the leg's own take is checked once the orders are known (variant bit 4: the order size).
      if (
        (loop.instant?.[i] ?? false) &&
        (!((s.oldLoopSizing ?? 0) & 4) || depth >= s.orderDiv) &&
        rate <= fair * (1 + 1e-9)
      )
        opts.push({ mode: "instant", rate, fillH: 0, reach: 1, recentReach: 1, depthDiv: depth });
      const post = (l: Level, side: "bid" | "ask") => {
        const f = levelFill(l, lad.window_h, s, side === "bid" ? lad.bid_queue_div : lad.ask_queue_div, lad.recent_h);
        // Bid: buying the pricey item with the cheap one, rate = pricey per cheap = 1/P.
        // Ask: selling the pricey item for the cheap one, rate = cheap per pricey = P.
        const rate = side === "bid" ? 1 / l.price : l.price;
        if (rate > fair * (s.maxPostOverMarket ?? MAX_POST_OVER_MARKET)) return;
        const fillAt = (d: number) =>
          levelFill(l, lad.window_h, s, side === "bid" ? lad.bid_queue_div : lad.ask_queue_div, lad.recent_h, d);
        if (f.flowDivH > 0)
          opts.push({
            mode: "post",
            rate,
            fillH: f.fillH,
            reach: f.reach,
            recentReach: f.recentReach,
            level: l,
            side,
            fillAt,
          });
      };
      if (y === lad.pricey) lad.bids.forEach((l) => post(l, "bid"));
      else lad.asks.forEach((l) => post(l, "ask"));
    }
    if (!opts.length) return [];
    options.push(opts);
  }
  const out: LoopStrategy[] = [];
  const v0 = startValueDiv > 0 ? startValueDiv : 0;
  for (const o0 of options[0])
    for (const o1 of options[1])
      for (const o2 of options[2]) {
        const legs0 = [o0, o1, o2];
        const gain = o0.rate * o1.rate * o2.rate - 1;
        const start = v0 > 0 ? s.orderDiv / v0 : 0;
        const old = s.oldLoopSizing ?? 0;
        const orders = loopOrders(legs0, start, !!(old & 1));
        // Each leg's items in Divine: their own values, else through the loop's rates from path[0].
        const chained: number[] = [];
        {
          let rb = 1;
          for (let i = 0; i < 3; i++) {
            chained.push(v0 / rb);
            rb *= legs0[i].rate;
          }
        }
        // Legs are sized through the loop's rates (ranking and caps; own values did worse in backtests,
        // `ownLegValues`); the "Largest step" shown uses the legs' own items' values.
        const ownValue = (i: number) => {
          const own = values?.[loop.path[i % 3]] ?? 0;
          return own > 0 ? own : chained[i % 3];
        };
        const valueAt = (i: number) => (s.ownLegValues ? ownValue(i) : chained[i % 3]);
        const giveDiv = orders.map((o, i) => o.give * valueAt(i));
        const getDiv = orders.map((o, i) => o.get * valueAt(i + 1));
        const largestOwn = v0 > 0 ? Math.max(...orders.map((o, i) => o.give * ownValue(i))) : s.orderDiv;
        // An instant leg takes from what's listed: the listing must cover what this leg receives.
        if (!(old & 4) && legs0.some((l, i) => l.mode === "instant" && v0 > 0 && (l.depthDiv ?? 0) < getDiv[i]))
          continue;
        // Each posted leg fills at its own whole-unit order's pace, in
        // the pricey units its ladder's flow is counted in: a bid receives them, an ask gives them.
        const legs = legs0.map((l, i) => {
          const legDiv = s.ownLegValues && l.side === "bid" ? getDiv[i] : giveDiv[i];
          if (l.mode !== "post" || !l.fillAt || s.nominalFill || !(legDiv > 0)) return l;
          const f = l.fillAt(legDiv);
          return { ...l, fillH: f.fillH, reach: f.reach, recentReach: f.recentReach };
        });
        if (legs.some((l) => !Number.isFinite(l.fillH))) continue;
        const posted = legs.filter((l) => l.mode === "post");
        // Posted legs each take whole check intervals; an all-instant loop runs once per check.
        const cyc = posted.length ? posted.reduce((t, l) => t + cycleH(l.fillH, s.checkH), 0) : s.checkH;
        const roundTrip = posted.reduce((t, l) => t + l.fillH, 0);
        // Profit on what goes all the way round: each leg's order in start units (its give ÷ the
        // rates before it); the smallest one completes the loop.
        let r = 1;
        let units = Infinity;
        legs.forEach((l, i) => {
          units = Math.min(units, orders[i].give / r);
          r *= l.rate;
        });
        const maxLegDiv = v0 > 0 ? Math.max(...giveDiv) : s.orderDiv;
        if (maxLegDiv > s.orderDiv * (s.maxLegOverSize ?? MAX_ORDER_OVER_SIZE)) continue;
        const startDiv = s.orderValueProfit || !(v0 > 0) ? s.orderDiv : units * v0;
        const perTrip = startDiv * gain;
        const goldPerTrip = startDiv * loop.gold_per_div;
        if (!goldOk(perTrip, goldPerTrip, s)) continue;
        const netPerTrip = perTrip;
        out.push({
          legs,
          gainPct: gain * 100,
          fairGainPct: (fairGain - 1) * 100,
          fairRates,
          cycleH: cyc,
          roundTripH: roundTrip,
          marginPct: gain * 100,
          orders,
          startUnits: v0 > 0 ? startDiv / v0 : 0,
          startDiv,
          maxLegDiv,
          largestLegDiv: largestOwn,
          perTripDiv: perTrip,
          netPerTripDiv: netPerTrip,
          goldPerTrip,
          netDivH: netPerTrip * loopsH(legs, cyc, old & 4 ? [startDiv, startDiv, startDiv] : getDiv, s),
          reach: Math.min(...legs.map((l) => l.reach)),
          recentReach: Math.min(...legs.map((l) => l.recentReach)),
          steady: isSteady(legs, s),
        });
      }
  return out;
}

/** Loops per hour: one per cycle, but an instant leg takes from what's listed, which an hour refills
 *  once at most (the backtest shares each hour's stock between repeat takes): at most depth ÷ what
 *  the leg receives per loop (`takeDiv[i]`, Divine). All-instant loops cycle once a check (12 an
 *  hour while playing). */
function loopsH(legs: LegOption[], cyc: number, takeDiv: number[], s: Settings): number {
  let r = 1 / cyc;
  if (s.noTakeCap) return r;
  legs.forEach((l, i) => {
    if (l.mode === "instant" && l.depthDiv != null && takeDiv[i] > 0)
      r = Math.min(r, Math.max(1, Math.floor(l.depthDiv / takeDiv[i])));
  });
  return r;
}

interface LegEdge {
  /** The market's current price vs the two items' values across all markets (`value_div`):
   *  units this market gives ÷ what the values say, − 1, in %. null when a value is missing. */
  marketPct: number | null;
  /** Your rate vs the market's current price, in %: posting earns spread (> 0), taking listed
   *  orders pays it (≤ 0). */
  execPct: number;
  /** The leg's share of the loop's profit from each part, in Divine (null as marketPct). */
  marketDiv: number | null;
  execDiv: number;
  /** Rates (units of the next item per unit given): market now, by the values, yours. */
  fairRate: number;
  valueRate: number | null;
  rate: number;
}

export interface LoopEdge {
  legs: LegEdge[];
  /** Profit from the markets disagreeing (every leg at its current price), from posted legs'
   *  better prices and lost to taken legs, in Divine; they add up to `perTripDiv`. */
  gapDiv: number;
  postDiv: number;
  takeDiv: number;
}

/** Where a loop's profit comes from. Going round at the markets' current prices gains
 *  Π fairRate (`fairGainPct`); the values imply rates whose product is exactly 1, so that gap
 *  splits per leg into market ÷ values, and each leg's own rate ÷ market price is what posting
 *  earns or taking costs. The loop's gain is the product of all six factors; profit is shared out
 *  in proportion to their logs, so the parts add up to `perTripDiv` exactly. */
export function loopEdge(
  path: readonly number[],
  s: LoopStrategy,
  valueDiv: Record<string | number, number>,
): LoopEdge {
  const v = (id: number) => valueDiv[id] ?? 0;
  const haveValues = path.every((id) => v(id) > 0);
  const total = Math.log1p(s.gainPct / 100);
  const k = total > 0 ? s.perTripDiv / total : 0;
  const legs = s.legs.map((o, i) => {
    const fairRate = s.fairRates[i];
    const valueRate = haveValues ? v(path[i]) / v(path[(i + 1) % 3]) : null;
    const m = valueRate ? Math.log(fairRate / valueRate) : null;
    const e = Math.log(o.rate / fairRate);
    return {
      marketPct: m == null ? null : Math.expm1(m) * 100,
      execPct: Math.expm1(e) * 100,
      marketDiv: m == null ? null : m * k,
      execDiv: e * k,
      fairRate,
      valueRate,
      rate: o.rate,
    };
  });
  const gapDiv = Math.log1p(s.fairGainPct / 100) * k;
  const sum = (mode: LegOption["mode"]) => legs.reduce((t, l, i) => t + (s.legs[i].mode === mode ? l.execDiv : 0), 0);
  return { legs, gapDiv, postDiv: sum("post"), takeDiv: sum("instant") };
}
