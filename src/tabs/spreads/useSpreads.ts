// Spreads tab state: the exchange data, the settings kept in prefs (`flips.*`), the strategy engine's
// picks per market and arbitrage route, and the Screener's filtered, sortable tables.
import { useEffect, useMemo, useState } from "react";
import { api } from "../../api";
import { prefs } from "../../lib/prefs";
import type { Spreads as SpreadsData, LoopRow, RangeRow } from "../../api/spreads";
import { useSort } from "../../components/useSort";
import { choose, loopStrategies, rangeStrategies, type Settings } from "./strategy";
import {
  MAX_ORDER_OVER_SIZE,
  loopKey,
  orderDivOf,
  rangeKey,
  snapCheckMin,
  trendRisk,
  type LoopChoices,
  type OrderEntry,
  type RangeChoices,
} from "./spreadsShared";

export type RKey =
  "pair" | "margin" | "spread" | "vol" | "lowVol" | "highVol" | "held" | "adverse" | "depth" | "trip" | "net";
export type LKey = "path" | "gain" | "worst" | "best" | "held" | "thin" | "trip" | "net";
/** The market or arbitrage route whose detail panel is open. */
export type Sel = { kind: "range"; row: RangeRow } | { kind: "loop"; row: LoopRow } | null;

/** A number kept in prefs under `key`. */
export const usePref = (key: string, fallback: number) => {
  const [v, setV] = useState(() => prefs.get(key, fallback));
  useEffect(() => prefs.set(key, v), [key, v]);
  return [v, setV] as const;
};

/** The league's spreads data, read again on every refresh; an answer for a league left meanwhile is dropped. */
export function useSpreadsData(league: string, refreshKey: number) {
  const [data, setData] = useState<SpreadsData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    if (!league) return;
    setLoading(true);
    let live = true;
    api.spreads(league).then(
      (d) => {
        if (!live) return;
        setData(d);
        setError(null);
        setLoading(false);
      },
      (e) => {
        if (!live) return;
        setError(String(e));
        setLoading(false);
      },
    );
    return () => {
      live = false;
    };
  }, [league, refreshKey]);
  return { data, error, loading };
}

/** The engine's settings: the order size (in Divine, Exalted or Chaos), the check interval (playing / away)
 *  and the gold floor. */
export function useSpreadsSettings(data: SpreadsData | null) {
  const [orderDiv, setOrderDiv] = usePref("flips.orderDiv", 10);
  const [rawCheckMin, setCheckMin] = usePref("flips.checkMin", 5);
  const checkMin = snapCheckMin(rawCheckMin);
  const [minDivPerMGold, setMinDivPerMGold] = usePref("flips.minDivPerMGold", 0);
  const [orderUnit, setOrderUnit] = usePref("flips.orderUnit", 0);
  const [orderEx, setOrderEx] = usePref("flips.orderEx", 50);
  const [orderChaos, setOrderChaos] = usePref("flips.orderChaos", 100);
  const valueOf = (item: string) => {
    const id = data && Object.keys(data.names).find((k) => data.names[k] === item);
    return (id != null && data?.value_div[id]) || 0;
  };
  const exDiv = useMemo(() => valueOf("Exalted Orb"), [data]);
  const chaosDiv = useMemo(() => valueOf("Chaos Orb"), [data]);
  const order: OrderEntry = {
    unit: orderUnit,
    div: orderDiv,
    ex: orderEx,
    chaos: orderChaos,
    exDiv,
    chaosDiv,
    setUnit: setOrderUnit,
    setDiv: setOrderDiv,
    setEx: setOrderEx,
    setChaos: setOrderChaos,
  };
  const effOrderDiv = orderDivOf(order);
  const settings: Settings = {
    orderDiv: effOrderDiv,
    checkH: Math.max(checkMin, 1) / 60,
    minDivPerMGold: Math.max(minDivPerMGold, 0),
  };
  return { order, settings, effOrderDiv, checkMin, setCheckMin, minDivPerMGold, setMinDivPerMGold };
}
export type FlipSettings = ReturnType<typeof useSpreadsSettings>;

/** The strategy engine: the steady strategies per market and per arbitrage route, and the best of each. */
export function useStrategyChoices(data: SpreadsData | null, fs: FlipSettings) {
  const { settings } = fs;
  const { rangeChoices, loopChoices } = useMemo(() => {
    const rangeChoices: RangeChoices = new Map();
    const loopChoices: LoopChoices = new Map();
    if (!data) return { rangeChoices, loopChoices };
    const v = (id: number) => data.value_div[id] ?? 0;
    const g = (id: number) => (v(id) > 0 ? (data.gold_fee[id] ?? 0) / v(id) : 0);
    for (const r of data.ranges) {
      const lad = data.ladders[rangeKey(r)];
      if (!lad) continue;
      const all = rangeStrategies(
        lad,
        { gPricey: g(lad.pricey), gCheap: g(lad.cheap), priceyDiv: v(lad.pricey), cheapDiv: v(lad.cheap) },
        settings,
      ).filter((x) => x.orderValueDiv <= settings.orderDiv * MAX_ORDER_OVER_SIZE);
      rangeChoices.set(rangeKey(r), { steady: choose(all.filter((x) => x.steady)) });
    }
    for (const l of data.loops) {
      const all = loopStrategies(l, data.ladders, settings, data.value_div[l.path[0]] ?? 0, data.value_div);
      loopChoices.set(loopKey(l), { steady: choose(all.filter((x) => x.steady)) });
    }
    return { rangeChoices, loopChoices };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, fs.effOrderDiv, fs.checkMin, fs.minDivPerMGold]);

  const best = (r: RangeRow) => rangeChoices.get(rangeKey(r))?.steady?.best ?? null;
  const bestLoop = (l: LoopRow) => loopChoices.get(loopKey(l))?.steady?.best ?? null;
  return { rangeChoices, loopChoices, best, bestLoop };
}
export type StrategyChoices = ReturnType<typeof useStrategyChoices>;

/** The Screener: which table shows and its "Show only" filters. Days held is a count of days (spreads),
 *  the paid share of windows a percentage (arbitrage routes). */
export function useScreenerFilters() {
  const [minHeld, setMinHeld] = usePref("flips.minHeldPct", 0);
  const [hideTrend, setHideTrend] = usePref("flips.hideTrendRisk", 0);
  const [advTable, setAdvTable] = usePref("flips.adv.table", 0);
  const [minSpread, setMinSpread] = usePref("flips.adv.minSpread", 0);
  const [minVol, setMinVol] = usePref("flips.adv.minVol", 0);
  const [minDepth, setMinDepth] = usePref("flips.adv.minDepth", 0);
  const [minDays, setMinDays] = usePref("flips.adv.minDays", 0);
  const [minThin, setMinThin] = usePref("flips.adv.minThin", 0);
  return {
    advTable,
    setAdvTable,
    minHeld,
    setMinHeld,
    hideTrend,
    setHideTrend,
    minSpread,
    setMinSpread,
    minVol,
    setMinVol,
    minDepth,
    setMinDepth,
    minDays,
    setMinDays,
    minThin,
    setMinThin,
  };
}
export type ScreenerFilters = ReturnType<typeof useScreenerFilters>;

/** The Screener's rows: the markets and routes that pass the category and the filters, sortable by column. */
export function useScreenerRows(
  data: SpreadsData | null,
  category: string,
  f: ScreenerFilters,
  choices: StrategyChoices,
  name: (id: number) => string,
) {
  const { best, bestLoop, rangeChoices } = choices;
  const { minDays, minSpread, minVol, minDepth, hideTrend, minHeld, minThin } = f;
  const rangeRows = useMemo(
    () =>
      (data?.ranges ?? [])
        .filter((r) => !category || r.categories.includes(category))
        .filter((r) => r.days_total === 0 || r.days_held >= minDays)
        .filter((r) => r.median_range_pct >= minSpread && r.vol_div_h >= minVol && r.depth_div >= minDepth)
        .filter((r) => !hideTrend || !trendRisk(r, best(r)?.marginPct ?? r.p25_range_pct)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [data, category, minDays, minSpread, minVol, minDepth, hideTrend, rangeChoices],
  );
  const loopRows = useMemo(
    () =>
      (data?.loops ?? [])
        .filter((l) => !category || l.categories.includes(category))
        // Held = all-instant history: unknown (kept) when a leg can't be taken instantly.
        .filter(
          (l) =>
            l.windows_active === 0 ||
            !l.instant.every(Boolean) ||
            (l.worst_windows_held / l.windows_active) * 100 >= minHeld,
        )
        .filter((l) => l.min_leg_div_h >= minThin),
    [data, category, minHeld, minThin],
  );

  const ranges = useSort<RangeRow, RKey>(rangeRows, "net", (r, k) => {
    const s = best(r);
    switch (k) {
      case "pair":
        return name(r.a) + name(r.b);
      case "margin":
        return s?.marginPct ?? null;
      case "spread":
        return r.median_range_pct;
      case "vol":
        return r.vol_div_h;
      case "lowVol":
        return r.vol_div_h * (1 - r.high_end_share);
      case "highVol":
        return r.vol_div_h * r.high_end_share;
      case "held":
        return r.days_total ? r.days_held / r.days_total : null;
      case "adverse":
        return r.drift_24h_pct == null ? null : Math.abs(Math.log1p(r.drift_24h_pct / 100));
      case "depth":
        return r.depth_div;
      case "trip":
        return s ? -s.roundTripH : null;
      case "net":
        return s?.netDivH ?? null;
    }
  });
  const loops = useSort<LoopRow, LKey>(loopRows, "net", (l, k) => {
    const s = bestLoop(l);
    switch (k) {
      case "path":
        return l.path.map(name).join();
      case "gain":
        return l.gain_pct;
      case "worst":
        return l.worst_gain_pct;
      case "best":
        return s?.gainPct ?? null;
      case "held":
        return l.windows_active && l.instant.every(Boolean) ? l.worst_windows_held / l.windows_active : null;
      case "thin":
        return l.min_leg_div_h;
      case "trip":
        return s ? -s.cycleH : null;
      case "net":
        return s?.netDivH ?? null;
    }
  });
  return { ranges, loops };
}
export type ScreenerRows = ReturnType<typeof useScreenerRows>;
