import { Help } from "./Help";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, fmtCompact, fmtHourUtc, fmtPct, prefs, type Flips as FlipsData, type LoopRow, type RangeRow } from "./api";
import { LoopDetail, RangeDetail } from "./FlipDetail";
import { SimpleFlips } from "./SimpleFlips";
import { SubNav } from "./SubNav";
import { choose, loopStrategies, rangeStrategies, type LoopStrategy, type RangeStrategy, type Settings } from "./strategy";
import { useSort } from "./useSort";
import { CalNote, CheckSelect, FeeUnknownNote, OrderSize, orderDivOf, type OrderEntry, MAX_ORDER_OVER_SIZE, snapCheckMin, dataAgeMin, fmtWait, loopKey, modelTip, rangeKey, trendRisk, type LoopChoices, type RangeChoices } from "./flipShared";
import { calFlip, calLoop, setLeagueAge } from "./calibration";

type RKey = "pair" | "margin" | "spread" | "vol" | "lowVol" | "highVol" | "held" | "adverse" | "depth" | "trip" | "net";
type LKey = "path" | "gain" | "worst" | "best" | "held" | "thin" | "trip" | "net";
type Sel = { kind: "range"; row: RangeRow } | { kind: "loop"; row: LoopRow } | null;

function NumInput(props: { label: string; title: string; value: number; step: number; min: number; max?: number; suffix?: string; onChange: (v: number) => void }) {
  return (
    <label className="numin" title={props.title}>
      {props.label}
      <input
        type="number"
        value={props.value}
        step={props.step}
        min={props.min}
        max={props.max}
        onChange={(e) => {
          const v = Number(e.target.value);
          if (Number.isFinite(v)) props.onChange(v);
        }}
      />
      {props.suffix}
    </label>
  );
}

const usePref = (key: string, fallback: number) => {
  const [v, setV] = useState(() => prefs.get(key, fallback));
  useEffect(() => prefs.set(key, v), [key, v]);
  return [v, setV] as const;
};

export function Flips({ league, refreshKey }: { league: string; refreshKey: number }) {
  const [data, setData] = useState<FlipsData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [orderDiv, setOrderDiv] = usePref("flips.orderDiv", 10);
  const [rawCheckMin, setCheckMin] = usePref("flips.checkMin", 5);
  const checkMin = snapCheckMin(rawCheckMin);
  const [minDivPerMGold, setMinDivPerMGold] = usePref("flips.minDivPerMGold", 0);
  const [minHeld, setMinHeld] = usePref("flips.minHeldPct", 0);
  const [hideTrend, setHideTrend] = usePref("flips.hideTrendRisk", 0);
  // All markets: one table at a time, each with filters on its own columns; days held is a count
  // of days (ranges), the paid share of windows a percentage (loops).
  const [advTable, setAdvTable] = usePref("flips.adv.table", 0);
  const [minSpread, setMinSpread] = usePref("flips.adv.minSpread", 0);
  const [minVol, setMinVol] = usePref("flips.adv.minVol", 0);
  const [minDepth, setMinDepth] = usePref("flips.adv.minDepth", 0);
  const [minDays, setMinDays] = usePref("flips.adv.minDays", 0);
  const [minThin, setMinThin] = usePref("flips.adv.minThin", 0);
  const [advanced, setAdvanced] = usePref("flips.advanced", 0);
  // 0 flips, 1 loops (any other stored value shows flips).
  const [rawSimpleView, setSimpleView] = usePref("flips.simple.view", 0);
  const simpleView = rawSimpleView === 1 ? 1 : 0;
  const [category, setCategory] = useState("");
  const [sel, setSel] = useState<Sel>(null);
  // What the selected Simple card shows (its orders may be a filtered/sorted or faster/wider
  // pick rather than the best by div/h); the panel describes that, the Advanced view the best.
  const [shown, setShown] = useState<{ key: string | null; s: RangeStrategy | LoopStrategy | null }>({ key: null, s: null });
  // A selection from another league's data would point at the wrong markets.
  useEffect(() => setSel(null), [league]);
  const onShown = useCallback((key: string | null, s: RangeStrategy | LoopStrategy | null) => setShown({ key, s }), []);

  useEffect(() => {
    if (!league) return;
    setLoading(true);
    let live = true;
    api.flips(league).then(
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

  // Which backtest table scales the displayed numbers: the launch one in a league's first days.
  setLeagueAge(data?.league_age_h);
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
  const settings: Settings = { orderDiv: effOrderDiv, checkH: Math.max(checkMin, 1) / 60, minDivPerMGold: Math.max(minDivPerMGold, 0) };
  const name = (id: number) => data?.names[id] ?? `#${id}`;

  // The strategy engine: steady strategies per market and loop.
  const { rangeChoices, loopChoices } = useMemo(() => {
    const rangeChoices: RangeChoices = new Map();
    const loopChoices: LoopChoices = new Map();
    if (!data) return { rangeChoices, loopChoices };
    const v = (id: number) => data.value_div[id] ?? 0;
    const g = (id: number) => (v(id) > 0 ? (data.gold_fee[id] ?? 0) / v(id) : 0);
    for (const r of data.ranges) {
      const lad = data.ladders[rangeKey(r)];
      if (!lad) continue;
      const all = rangeStrategies(lad, { gPricey: g(lad.pricey), gCheap: g(lad.cheap), priceyDiv: v(lad.pricey), cheapDiv: v(lad.cheap) }, settings).filter(
        (x) => x.orderValueDiv <= settings.orderDiv * MAX_ORDER_OVER_SIZE,
      );
      rangeChoices.set(rangeKey(r), { steady: choose(all.filter((x) => x.steady)) });
    }
    for (const l of data.loops) {
      const all = loopStrategies(l, data.ladders, settings, data.value_div[l.path[0]] ?? 0, data.value_div);
      loopChoices.set(loopKey(l), { steady: choose(all.filter((x) => x.steady)) });
    }
    return { rangeChoices, loopChoices };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, effOrderDiv, checkMin, minDivPerMGold]);

  const best = (r: RangeRow) => rangeChoices.get(rangeKey(r))?.steady?.best ?? null;
  const bestLoop = (l: LoopRow) => loopChoices.get(loopKey(l))?.steady?.best ?? null;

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
        .filter((l) => l.windows_active === 0 || !l.instant.every(Boolean) || (l.worst_windows_held / l.windows_active) * 100 >= minHeld)
        .filter((l) => l.min_leg_div_h >= minThin),
    [data, category, minHeld, minThin],
  );

  const ranges = useSort<RangeRow, RKey>(rangeRows, "net", (r, k) => {
    const s = best(r);
    switch (k) {
      case "pair": return name(r.a) + name(r.b);
      case "margin": return s?.marginPct ?? null;
      case "spread": return r.median_range_pct;
      case "vol": return r.vol_div_h;
      case "lowVol": return r.vol_div_h * (1 - r.high_end_share);
      case "highVol": return r.vol_div_h * r.high_end_share;
      case "held": return r.days_total ? r.days_held / r.days_total : null;
      case "adverse": return r.drift_24h_pct == null ? null : Math.abs(Math.log1p(r.drift_24h_pct / 100));
      case "depth": return r.depth_div;
      case "trip": return s ? -s.roundTripH : null;
      case "net": return s?.netDivH ?? null;
    }
  });
  const loops = useSort<LoopRow, LKey>(loopRows, "net", (l, k) => {
    const s = bestLoop(l);
    switch (k) {
      case "path": return l.path.map(name).join();
      case "gain": return l.gain_pct;
      case "worst": return l.worst_gain_pct;
      case "best": return s?.gainPct ?? null;
      case "held": return l.windows_active && l.instant.every(Boolean) ? l.worst_windows_held / l.windows_active : null;
      case "thin": return l.min_leg_div_h;
      case "trip": return s ? -s.cycleH : null;
      case "net": return s?.netDivH ?? null;
    }
  });

  const nav = (
    <SubNav
      items={[
        ["flips", "Spreads", "Two orders in one market: buy low, sell high, with the orders to place"],
        ["loops", "Arbitrage", "Three markets in a row that end with more than they started with"],
        ["advanced", "Screener", "Every spread and arbitrage route with all the numbers, in sortable tables"],
      ]}
      value={advanced ? "advanced" : simpleView === 1 ? "loops" : "flips"}
      onChange={(v) => {
        setAdvanced(v === "advanced" ? 1 : 0);
        if (v !== "advanced") setSimpleView(v === "loops" ? 1 : 0);
      }}
    >
      {data ? (
        <span title="The newest hour of exchange data these numbers are built from">
          Market data to {fmtHourUtc(data.latest)}
          {loading ? " · refreshing…" : ""}
        </span>
      ) : loading ? (
        "refreshing…"
      ) : null}
    </SubNav>
  );
  if (error)
    return (
      <>
        {nav}
        <div className="error">{error}</div>
      </>
    );
  if (!data)
    return (
      <>
        {nav}
        <div className="empty">{loading ? "Computing spreads…" : "No data yet. Press Sync."}</div>
      </>
    );

  const selKey = sel ? (sel.kind === "range" ? rangeKey(sel.row) : loopKey(sel.row)) : null;
  const shownS = !advanced && shown.key === selKey ? shown.s : null;
  const aside = sel && (
    <aside className="flip-detail">
      <button className="close" onClick={() => setSel(null)} title="Close">
        ×
      </button>
      {sel.kind === "range" ? (
        <RangeDetail
          row={sel.row}
          league={league}
          name={name}
          choices={rangeChoices.get(rangeKey(sel.row)) ?? null}
          shown={shownS && "bid" in shownS ? shownS : null}
          ladder={data.ladders[rangeKey(sel.row)] ?? null}
          ageMin={dataAgeMin(data.latest)}
          settings={settings}
          priceyDiv={data.value_div[data.ladders[rangeKey(sel.row)]?.pricey ?? sel.row.tod_item] ?? 0}
          cheapDiv={data.value_div[data.ladders[rangeKey(sel.row)]?.cheap ?? -1] ?? 0}
          refreshKey={refreshKey}
        />
      ) : (
        <LoopDetail
          row={sel.row}
          name={name}
          choices={loopChoices.get(loopKey(sel.row)) ?? null}
          shown={shownS && "legs" in shownS ? shownS : null}
          settings={settings}
          valueDiv={data.value_div}
        />
      )}
    </aside>
  );

  if (!advanced) {
    return (
      <>
      {nav}
      <main className={"flips flips-simple" + (sel ? " with-detail" : "")}>
        <div className="simple-wrap">
          <SimpleFlips
            view={simpleView}
            onShown={onShown}
            data={data}
            name={name}
            settings={settings}
            rangeChoices={rangeChoices}
            loopChoices={loopChoices}
            order={order}
            checkMin={checkMin}
            setCheckMin={setCheckMin}
            minDivPerMGold={minDivPerMGold}
            setMinDivPerMGold={setMinDivPerMGold}
            selected={sel?.kind === "range" ? rangeKey(sel.row) : sel?.kind === "loop" ? loopKey(sel.row) : null}
            onSelect={(r) => setSel({ kind: "range", row: r })}
            onSelectLoop={(l) => setSel({ kind: "loop", row: l })}
          />
        </div>
        {aside}
      </main>
      </>
    );
  }

  const isSel = (kind: "range" | "loop", key: string) =>
    sel?.kind === kind && (kind === "range" ? rangeKey(sel.row as RangeRow) : loopKey(sel.row as LoopRow)) === key;

  return (
    <>
    {nav}
    <main className={"flips" + (sel ? " with-detail" : "")}>
      <div className="flip-controls adv-controls">
        <div className="row">
          <div className="seg" role="tablist">
            <button className={advTable === 0 ? "on" : ""} onClick={() => setAdvTable(0)} title="Two orders in one market: buy low, sell high">
              Spreads ({ranges.sorted.length})
            </button>
            <button className={advTable === 1 ? "on" : ""} onClick={() => setAdvTable(1)} title="Three markets in a row that end with more than they started with">
              Arbitrage ({loops.sorted.length})
            </button>
          </div>
          <span className="ctl-sep muted">Your orders</span>
          <select value={category} onChange={(e) => setCategory(e.target.value)} title="Filter by exchange category">
            <option value="">All categories</option>
            {data.categories.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
          <OrderSize o={order} />
          <CheckSelect value={checkMin} onChange={setCheckMin} />
        </div>
        <div className="row">
          <span className="muted adv-show">Show only</span>
          {advTable === 0 ? (
            <>
              <NumInput label="Spread ≥" suffix="%" title="Median hourly spread (highest ÷ lowest fill − 1): the Spread column" value={minSpread} step={1} min={0} onChange={setMinSpread} />
              <NumInput label="Volume ≥" suffix="div/h" title="Divine traded per hour in the market: the Vol/h column" value={minVol} step={1} min={0} onChange={setMinVol} />
              <NumInput label="Depth ≥" suffix="div" title="Divine listed on the thinner side now: the Depth column" value={minDepth} step={5} min={0} onChange={setMinDepth} />
              <NumInput label="Spread held ≥" suffix="of 14 days" title="Days the spread held (both prices reached), of the last 14: the Days held column" value={minDays} step={1} min={0} max={14} onChange={setMinDays} />
              <label className="row" title="The Trend column: hide markets whose price moved by more than the margin in 24h (either way)">
                Trend
                <select value={hideTrend ? 1 : 0} onChange={(e) => setHideTrend(Number(e.target.value))}>
                  <option value={0}>any</option>
                  <option value={1}>moved less than the margin</option>
                </select>
              </label>
            </>
          ) : (
            <>
              <NumInput label="Thinnest leg ≥" suffix="div/h" title="Divine per hour traded on the route's thinnest leg: the Thin leg/h column" value={minThin} step={5} min={0} onChange={setMinThin} />
              <NumInput label="Paid in ≥" suffix="% of windows" title="Share of past 6-hour windows where taking every leg instantly paid (the Paid in column)" value={minHeld} step={10} min={0} max={100} onChange={setMinHeld} />
            </>
          )}
          <NumInput label="Gold ≥" suffix="div per 1M" title="Hide options that earn less than this many Divine per 1M gold of fees. 0 shows all" value={minDivPerMGold} step={5} min={0} onChange={setMinDivPerMGold} />
        </div>
      </div>
      <div className="flip-tables">
        {advTable === 0 && (
        <section>
          <FeeUnknownNote names={data.fee_unknown} />
          <Help id="flips.adv.ranges" summary="What the columns mean">
            Margin, round trip and Net/h are for the best steady prices to post at your order size and playing / away setting
            (click a row for every option). Spread and the two end volumes describe the market itself.{" "}
            <CalNote settings={settings} />
          </Help>
          <div className="tablewrap">
            <table>
              <thead>
                <tr>
                  {ranges.th("pair", "Market")}
                  {ranges.th("margin", "Margin", { num: true, title: "Margin of the best steady prices to post" })}
                  {ranges.th("spread", "Spread", { num: true, title: "Median hourly spread: highest ÷ lowest fill − 1" })}
                  {ranges.th("vol", "Vol/h", { num: true })}
                  {ranges.th("lowVol", "Low end/h", { num: true, title: "Divine per hour filled at the low end (where you buy)" })}
                  {ranges.th("highVol", "High end/h", { num: true, title: "Divine per hour filled at the high end (where you sell)" })}
                  {ranges.th("held", "Days held", { num: true, title: "Days of the last 14 on which the spread held (both prices reached)" })}
                  {ranges.th("adverse", "Trend", { num: true, title: "24h price move (sorted by its size, either way)" })}
                  {ranges.th("depth", "Depth", { num: true })}
                  {ranges.th("trip", "Round trip", { num: true, title: "Expected time for both orders to fill" })}
                  {ranges.th("net", "Net/h", { num: true })}
                </tr>
              </thead>
              <tbody>
                {ranges.sorted.length === 0 && (
                  <tr className="empty-row">
                    <td colSpan={11}>No spreads pass these settings: loosen a "Show only" filter, or change the order size or playing / away.</td>
                  </tr>
                )}
                {ranges.sorted.slice(0, 300).map((r) => {
                  const key = rangeKey(r);
                  const s = best(r);
                  const c = s && calFlip(s, settings);
                  const risk = trendRisk(r, s?.marginPct ?? r.p25_range_pct);
                  return (
                    <tr key={key} className={isSel("range", key) ? "sel" : ""} onClick={() => setSel({ kind: "range", row: r })}>
                      <td>
                        {name(r.a)} <span className="muted">↔</span> {name(r.b)}
                      </td>
                      <td className="num">{s ? `${s.marginPct.toFixed(1)}%` : "–"}</td>
                      <td className="num muted">{r.median_range_pct.toFixed(1)}%</td>
                      <td className="num">{fmtCompact(r.vol_div_h)}</td>
                      <td className="num">{fmtCompact(r.vol_div_h * (1 - r.high_end_share))}</td>
                      <td className="num">{fmtCompact(r.vol_div_h * r.high_end_share)}</td>
                      <td className="num">
                        {r.days_held}/{r.days_total}
                      </td>
                      <td className={"num " + (risk ? "down" : "")}>
                        {risk ? "⚠ " : ""}
                        {fmtPct(r.drift_24h_pct)}
                      </td>
                      <td className="num">{fmtCompact(r.depth_div)}</td>
                      <td className="num" title={s ? modelTip(fmtWait(s.roundTripH)) : undefined}>
                        {c ? fmtWait(c.roundTripH) : "–"}
                      </td>
                      <td className={"num " + (s && s.netDivH > 0 ? "up" : "muted")} title={s ? modelTip(s.netDivH.toFixed(2)) : undefined}>
                        {c ? c.divH.toFixed(2) : "–"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
        )}
        {advTable === 1 && (
        <section>
          <FeeUnknownNote names={data.fee_unknown} />
          <Help id="flips.adv.loops" summary="What the columns mean">
            Avg = at average rates; Worst = every leg taken instantly at the bad end of its range. Best = the best mix of
            instant and posted legs for your settings. Held is for all legs taken instantly, so it's blank when a leg
            can't be. <CalNote settings={settings} loops />
          </Help>
          <div className="tablewrap">
            <table>
              <thead>
                <tr>
                  {loops.th("path", "Route")}
                  {loops.th("gain", "Avg", { num: true })}
                  {loops.th("worst", "Worst", { num: true })}
                  {loops.th("best", "Best", { num: true, title: "Gain of the best steady mix of instant and posted legs" })}
                  {loops.th("held", "Paid in", { num: true, title: "Earlier 6h windows in which it paid with every leg taken instantly (blank: a leg can't be)" })}
                  {loops.th("thin", "Thin leg/h", { num: true })}
                  {loops.th("trip", "Cycle", { num: true, title: "Time to go round once, in whole check intervals" })}
                  {loops.th("net", "Net/h", { num: true })}
                </tr>
              </thead>
              <tbody>
                {loops.sorted.length === 0 && (
                  <tr className="empty-row">
                    <td colSpan={8}>No arbitrage routes pass these settings: loosen a "Show only" filter, or change the order size or playing / away.</td>
                  </tr>
                )}
                {loops.sorted.slice(0, 300).map((l) => {
                  const key = loopKey(l);
                  const s = bestLoop(l);
                  const c = s && calLoop(s, settings);
                  const allInstant = l.instant.every(Boolean);
                  return (
                    <tr key={key} className={isSel("loop", key) ? "sel" : ""} onClick={() => setSel({ kind: "loop", row: l })}>
                      <td>
                        {name(l.path[0])} → {name(l.path[1])} → {name(l.path[2])}
                      </td>
                      <td className="num muted">{fmtPct(l.gain_pct)}</td>
                      <td className={"num " + (l.worst_gain_pct > 0 ? "up" : "down")}>{fmtPct(l.worst_gain_pct)}</td>
                      <td className="num">{s ? fmtPct(s.gainPct) : "–"}</td>
                      <td className="num" title={allInstant ? undefined : "A leg can't be taken instantly, so the all-instant history doesn't apply"}>
                        {allInstant ? `${l.worst_windows_held}/${l.windows_active}` : "–"}
                      </td>
                      <td className="num">{fmtCompact(l.min_leg_div_h)}</td>
                      <td className="num" title={s ? modelTip(fmtWait(s.cycleH)) : undefined}>
                        {c ? fmtWait(c.cycleH) : "–"}
                      </td>
                      <td className={"num " + (s && s.netDivH > 0 ? "up" : "muted")} title={s ? modelTip(s.netDivH.toFixed(2)) : undefined}>
                        {c ? c.divH.toFixed(2) : "–"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
        )}
      </div>
      {aside}
    </main>
    </>
  );
}
