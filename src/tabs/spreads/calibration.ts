/**
 * Display calibration: what the Spreads tab shows is the engine's prediction scaled by what its
 * picks delivered out of sample in a backtest over the stored history. The engine (src/strategy.ts)
 * picks each market's strategies and steady/fishing on raw values, and the backtest scores raw
 * predictions (no circularity). The Simple view's sort and alternatives and the backtest's
 * fishing gate (fishing counted when it beats steady 1.5×) use these displayed values, so what
 * a card reads is what was sorted on. The backtest scores fills on each side's own order, caps
 * loops' take, posts the same orders as the engine and clips scored hours to the crowd levels.
 *
 * Calibrated: div/h (rate), fill times, a flip's round trip and a loop's cycle (both via the time
 * factors). Not calibrated: per-trip profit and margin, gold per trip and the div-per-1M-gold
 * filter (per trip, not rates), reach / hit rates. Per-trip profit is what the orders exchange
 * (flips: the matched units × (ask − bid) × the cheap item's value; loops: the part of the order
 * that goes all the way round × gain), so it is not inflated by the cross-market valuation.
 *
 * Factors are realised ÷ predicted (div/h: sums over the picks shown as cards) or median
 * observed ÷ predicted (times), per order size (rows) × check interval (columns), interpolated
 * linearly in log(order) and log(check) between them and clamped outside. Every cell has
 * n ≥ 100 picks / orders, so none uses the pooled fallback (undercut and crowd-price orders are
 * one fill factor: they measured alike, and crowd orders alone were too few at short checks).
 * Holdout (factors from the first 81 as-of hours, scored on the last 81), realised ÷ calibrated:
 * steady flips 0.89–1.06, steady loops 0.70–1.11, fills 0.86–1.11 (43–53% on time), flip round
 * trips 0.68–1.18 (43–63% on time), loop cycles rebuilt from calibrated legs 1.00 (51–59% on
 * time). Measured on 30 days of Forbidden Rites with flip div/h from the re-posted throughput
 * (`Fill.rateDivH`). The app uses the 5, 240 and 480 min columns (playing, away ~4 h, away
 * ~8 h). Fishing cells are kept for the backtest's gate only.
 */
import { cycleH, type LoopStrategy, type RangeStrategy, type Settings } from "./strategy";

export const CALIBRATION = {
  generated: "2026-11-25",
  command: "scripts/backtest.sh OUT --calibrate",
  league: "Forbidden Rites",
  dataTo: "2026-11-19",
  asOfHours: 162,
  basis: "top",
  checksMin: [5, 15, 30, 60, 120, 240, 480],
  ordersDiv: [5, 10, 50, 200],
  // n = [1944, 1944, 1944, 1944, 1944, 1944, 1944] [1944, 1944, 1944, 1944, 1944, 1944, 1944] [1944, 1944, 1944, 1944, 1944, 1944, 1944] [1944, 1944, 1944, 1944, 1944, 1944, 1944]
  flipDivH: [
    [0.63, 0.59, 0.58, 0.6, 0.57, 0.65, 0.68],
    [0.67, 0.62, 0.6, 0.59, 0.55, 0.64, 0.68],
    [0.68, 0.7, 0.69, 0.68, 0.6, 0.65, 0.68],
    [0.67, 0.7, 0.72, 0.74, 0.66, 0.69, 0.69],
  ],
  // n = [972, 972, 972, 972, 972, 972, 972] [972, 972, 972, 972, 972, 972, 972] [972, 972, 972, 972, 972, 972, 972] [972, 972, 972, 972, 972, 972, 972]
  flipFishingDivH: [
    [0.37, 0.39, 0.38, 0.4, 0.36, 0.38, 0.45],
    [0.36, 0.37, 0.39, 0.42, 0.35, 0.39, 0.42],
    [0.33, 0.36, 0.39, 0.44, 0.38, 0.42, 0.46],
    [0.32, 0.34, 0.37, 0.42, 0.37, 0.39, 0.47],
  ],
  // n = [1944, 1944, 1944, 1944, 1944, 1944, 1944] [1944, 1944, 1944, 1944, 1944, 1944, 1944] [1944, 1944, 1944, 1944, 1944, 1944, 1944] [1944, 1944, 1944, 1944, 1944, 1944, 1944]
  loopDivH: [
    [0.59, 0.49, 0.46, 0.46, 0.52, 0.68, 0.67],
    [0.6, 0.5, 0.46, 0.46, 0.55, 0.67, 0.68],
    [0.62, 0.56, 0.51, 0.5, 0.6, 0.67, 0.68],
    [0.62, 0.58, 0.55, 0.57, 0.65, 0.71, 0.67],
  ],
  // n = [970, 970, 970, 971, 970, 969, 971] [971, 972, 972, 972, 972, 970, 970] [967, 965, 969, 971, 970, 966, 970] [965, 965, 966, 967, 967, 962, 968]
  loopFishingDivH: [
    [0.75, 0.49, 0.41, 0.38, 0.39, 0.39, 0.46],
    [0.68, 0.49, 0.41, 0.39, 0.4, 0.42, 0.44],
    [0.54, 0.47, 0.44, 0.44, 0.45, 0.43, 0.45],
    [0.54, 0.48, 0.47, 0.49, 0.51, 0.49, 0.5],
  ],
  // n = [6906, 6813, 6805, 6728, 6667, 6680, 6743] [7026, 6869, 6829, 6756, 6668, 6671, 6744] [7475, 7305, 7140, 7008, 6911, 6927, 7052] [7792, 7716, 7622, 7391, 7146, 7145, 7392]
  fill: [
    [0.93, 1.13, 1.28, 1.55, 1.51, 1.44, 1.38],
    [1.09, 1.19, 1.34, 1.54, 1.46, 1.44, 1.36],
    [0.97, 1.25, 1.48, 1.58, 1.5, 1.47, 1.38],
    [1.09, 1.15, 1.29, 1.54, 1.54, 1.42, 1.36],
  ],
  // n = [1944, 1944, 1944, 1944, 1944, 1944, 1944] [1944, 1944, 1944, 1944, 1944, 1944, 1944] [1944, 1944, 1944, 1944, 1944, 1944, 1944] [1944, 1944, 1944, 1944, 1944, 1944, 1944]
  flipTrip: [
    [1.43, 1.67, 1.88, 2.14, 2.11, 2.11, 1.94],
    [1.44, 1.64, 1.94, 2.13, 2.05, 1.99, 1.84],
    [1.22, 1.63, 2.0, 2.09, 1.86, 1.76, 1.6],
    [1.32, 1.35, 1.5, 1.82, 1.73, 1.58, 1.45],
  ],
};

/**
 * A league's first days (`Spreads.league_age_h` ≤ `LAUNCH_AGE_H`): the same factors measured on
 * Forbidden Rites' first 10 days (as-of hours +8 h … +228 h from its first digest; the engine with
 * the shorter first-day window). Against the table above the top cards deliver less of the
 * prediction while playing (10 div / 5 min 0.47 vs 0.66) and loops somewhat less (0.32–0.66,
 * lowest at 10–200 div); order sizes go down to 0.2 div (an early-league order of ~10–15
 * Exalted). Measured with `MAX_POST_OVER_MARKET` (without it, loops posting 2 Exalted for a
 * Divine dominate the loop cells) and flip div/h from the re-posted throughput. Holdout (factors
 * from as-of hours 1–26, scored on 27–53), realised ÷ calibrated: steady flips 0.73–1.15, steady
 * loops 0.84–1.64. One league's launch.
 */
export const CALIBRATION_LAUNCH: Calibration = {
  generated: "2026-11-25",
  command: "scripts/backtest.sh OUT --calibrate --warmup 8 --cal-orders 0.2,1,5,10,50,200",
  league: "Forbidden Rites",
  dataTo: "2026-09-14",
  asOfHours: 53,
  basis: "top",
  checksMin: [5, 15, 30, 60, 120, 240, 480],
  ordersDiv: [0.2, 1, 5, 10, 50, 200],
  // n = [636, 636, 636, 636, 636, 636, 636] [636, 636, 636, 636, 636, 636, 636] [636, 636, 636, 636, 636, 636, 636] [636, 636, 636, 636, 636, 636, 636] [636, 636, 636, 636, 636, 636, 636] [632, 632, 632, 632, 632, 632, 632]
  flipDivH: [
    [0.57, 0.6, 0.63, 0.69, 0.62, 0.71, 0.77],
    [0.5, 0.56, 0.59, 0.64, 0.55, 0.63, 0.69],
    [0.44, 0.51, 0.54, 0.6, 0.51, 0.57, 0.63],
    [0.47, 0.49, 0.54, 0.58, 0.5, 0.57, 0.63],
    [0.55, 0.57, 0.55, 0.6, 0.53, 0.59, 0.61],
    [0.61, 0.66, 0.7, 0.71, 0.63, 0.63, 0.61],
  ],
  // n = [317, 317, 317, 317, 317, 317, 317] [318, 318, 318, 318, 318, 318, 318] [318, 318, 318, 318, 318, 318, 318] [318, 318, 318, 318, 318, 318, 318] [314, 314, 315, 314, 314, 314, 314] [312, 312, 312, 312, 312, 312, 312]
  flipFishingDivH: [
    [0.29, 0.3, 0.31, 0.37, 0.29, 0.3, 0.32],
    [0.29, 0.31, 0.33, 0.33, 0.27, 0.25, 0.28],
    [0.26, 0.27, 0.31, 0.32, 0.27, 0.26, 0.24],
    [0.24, 0.28, 0.3, 0.33, 0.27, 0.26, 0.24],
    [0.29, 0.29, 0.32, 0.33, 0.27, 0.25, 0.26],
    [0.29, 0.34, 0.36, 0.37, 0.32, 0.32, 0.3],
  ],
  // n = [405, 405, 405, 405, 405, 405, 405] [625, 625, 625, 625, 625, 625, 625] [624, 624, 624, 624, 624, 624, 624] [622, 622, 622, 622, 622, 622, 622] [605, 605, 605, 605, 605, 605, 605] [557, 557, 557, 557, 557, 557, 557]
  loopDivH: [
    [0.65, 0.48, 0.44, 0.4, 0.47, 0.57, 0.62],
    [0.57, 0.46, 0.44, 0.4, 0.48, 0.57, 0.64],
    [0.51, 0.42, 0.4, 0.37, 0.44, 0.51, 0.58],
    [0.46, 0.41, 0.38, 0.35, 0.41, 0.49, 0.54],
    [0.39, 0.37, 0.36, 0.32, 0.37, 0.41, 0.43],
    [0.35, 0.36, 0.36, 0.36, 0.38, 0.39, 0.41],
  ],
  // n = [263, 249, 241, 243, 245, 251, 257] [308, 307, 305, 307, 307, 307, 307] [308, 307, 305, 306, 307, 307, 307] [308, 307, 307, 307, 307, 307, 307] [307, 307, 307, 307, 307, 307, 307] [284, 288, 284, 287, 287, 289, 292]
  loopFishingDivH: [
    [0.68, 0.38, 0.27, 0.25, 0.27, 0.21, 0.28],
    [0.92, 0.44, 0.31, 0.27, 0.28, 0.32, 0.36],
    [0.73, 0.46, 0.31, 0.25, 0.27, 0.29, 0.31],
    [0.59, 0.44, 0.33, 0.26, 0.27, 0.31, 0.32],
    [0.32, 0.29, 0.26, 0.23, 0.27, 0.27, 0.28],
    [0.19, 0.2, 0.19, 0.2, 0.21, 0.23, 0.26],
  ],
  // n = [2048, 2054, 2053, 2049, 2028, 2020, 2043] [2369, 2405, 2416, 2395, 2350, 2316, 2312] [2449, 2422, 2391, 2350, 2317, 2287, 2300] [2476, 2466, 2431, 2369, 2324, 2307, 2303] [2581, 2558, 2520, 2430, 2351, 2311, 2325] [2496, 2484, 2474, 2417, 2312, 2269, 2321]
  fill: [
    [0.7, 1.1, 1.47, 1.99, 1.75, 1.61, 1.57],
    [0.76, 1.13, 1.45, 1.89, 1.62, 1.4, 1.35],
    [0.9, 1.07, 1.37, 1.59, 1.43, 1.28, 1.17],
    [0.94, 1.07, 1.27, 1.5, 1.37, 1.22, 1.17],
    [1.03, 1.15, 1.16, 1.27, 1.28, 1.16, 1.11],
    [0.98, 1.08, 1.18, 1.25, 1.19, 1.15, 1.11],
  ],
  // n = [636, 636, 636, 636, 636, 636, 636] [636, 636, 636, 636, 636, 636, 636] [636, 636, 636, 636, 636, 636, 636] [636, 636, 636, 636, 636, 636, 636] [636, 636, 636, 636, 636, 636, 636] [632, 632, 632, 632, 632, 632, 632]
  flipTrip: [
    [1.38, 1.83, 2.02, 2.23, 2.18, 1.96, 1.77],
    [1.51, 1.78, 2.13, 2.19, 2.21, 1.86, 1.67],
    [1.61, 1.75, 1.83, 1.94, 2.18, 1.87, 1.7],
    [1.61, 1.78, 1.85, 1.86, 1.92, 1.79, 1.57],
    [1.27, 1.44, 1.44, 1.43, 1.56, 1.54, 1.42],
    [1.1, 1.15, 1.28, 1.26, 1.31, 1.31, 1.35],
  ],
};

/** The launch table applies up to this league age (the span it was measured on). */
export const LAUNCH_AGE_H = 240;

type Grid = readonly (readonly number[])[];
type Calibration = Omit<typeof CALIBRATION, "ordersDiv" | "checksMin"> & { ordersDiv: number[]; checksMin: number[] };

/** The table in use: the launch one while the league shown is young (set by the Spreads tab). */
let active: Calibration = CALIBRATION;
export function setLeagueAge(ageH: number | null | undefined) {
  active = ageH != null && ageH <= LAUNCH_AGE_H ? CALIBRATION_LAUNCH : CALIBRATION;
}
export const activeCalibration = () => active;

/** Position of `x` in an ascending axis, in log space: [lower index, weight of the upper]. */
function axisPos(axis: readonly number[], x: number): [number, number] {
  if (!(x > axis[0])) return [0, 0];
  const last = axis.length - 1;
  if (x >= axis[last]) return [last, 0];
  let i = 0;
  while (axis[i + 1] < x) i++;
  return [i, Math.log(x / axis[i]) / Math.log(axis[i + 1] / axis[i])];
}

/** A grid's factor at an order size (div) and check interval (h): bilinear in log space. */
export function factorAt(grid: Grid, orderDiv: number, checkH: number, cal: Calibration = active): number {
  const [i, wi] = axisPos(cal.ordersDiv, orderDiv);
  const [j, wj] = axisPos(cal.checksMin, checkH * 60);
  const row = (r: readonly number[]) => r[j] + (wj ? wj * (r[j + 1] - r[j]) : 0);
  const a = row(grid[i]);
  return wi ? a + wi * (row(grid[i + 1]) - a) : a;
}

interface CalFlip {
  divH: number;
  bidFillH: number;
  askFillH: number;
  roundTripH: number;
  /** Round trip in whole check intervals. */
  cycleH: number;
}

/** What a flip shows: backtested div/h and times. */
export function calFlip(x: RangeStrategy, s: Settings): CalFlip {
  const C = active;
  const f = (g: Grid) => factorAt(g, s.orderDiv, s.checkH);
  const fill = f(C.fill);
  const bidFillH = x.bidFill.fillH * fill;
  const askFillH = x.askFill.fillH * fill;
  // Measured directly; never shorter than either side shown.
  const roundTripH = Math.max(x.roundTripH * f(C.flipTrip), bidFillH, askFillH);
  return {
    divH: x.netDivH * f(x.steady ? C.flipDivH : C.flipFishingDivH),
    bidFillH,
    askFillH,
    roundTripH,
    cycleH: cycleH(roundTripH, s.checkH),
  };
}

interface CalLoop {
  divH: number;
  /** Per leg: calibrated fill time of a posted leg, 0 for an instant one. */
  legFillH: number[];
  roundTripH: number;
  /** Posted legs one after another, each in whole check intervals (as the engine). */
  cycleH: number;
}

/** What a loop shows: backtested div/h, leg fills and cycle (rebuilt from the legs). */
export function calLoop(x: LoopStrategy, s: Settings): CalLoop {
  const C = active;
  const fill = factorAt(C.fill, s.orderDiv, s.checkH);
  const legFillH = x.legs.map((l) => (l.mode === "post" ? l.fillH * fill : 0));
  const posted = legFillH.filter((_, i) => x.legs[i].mode === "post");
  return {
    divH: x.netDivH * factorAt(x.steady ? C.loopDivH : C.loopFishingDivH, s.orderDiv, s.checkH),
    legFillH,
    roundTripH: posted.reduce((t, h) => t + h, 0),
    cycleH: posted.length ? posted.reduce((t, h) => t + cycleH(h, s.checkH), 0) : s.checkH,
  };
}

/** One line for help text: where the numbers come from. */
export const calSource = () =>
  `${active.asOfHours} as-of hours of ${active.league} up to ${active.dataTo}${active === CALIBRATION_LAUNCH ? " (its first 10 days: this league is new)" : ""}`;
