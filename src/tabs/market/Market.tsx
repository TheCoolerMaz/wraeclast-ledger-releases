import { useEffect, useMemo, useState } from "react";
import { api } from "../../api";
import { fmtCompact, fmtPrice } from "../../lib/format";
import { prefs } from "../../lib/prefs";
import type { MarketRow, Series } from "../../api/market";
import { PriceChart } from "./PriceChart";
import { Help } from "../../components/Help";
import { useSort } from "../../components/useSort";

const RANGES: [string, number][] = [
  ["24h", 24],
  ["3d", 72],
  ["7d", 168],
  ["14d", 336],
  ["30d", 720],
];
/** Items traded in fewer hours than this are hidden by default: their 24h % is mostly noise. */
const MIN_LIQUID_HOURS = 12;
/** Hours loaded for the chart when the league's first stored hour isn't known; otherwise everything
 *  stored (30 days, or back to the main league's start: ingest::history_floor). The range buttons
 *  pick how much is visible; "All" appears once more than 30 days are stored. */
const HISTORY_H = 720;
type Key = "name" | "value" | "change_pct" | "vol_24h" | "pairs" | "stock";
/** What prices are shown in (pref "market.unit"). */
const UNITS = ["Divine Orb", "Exalted Orb", "Chaos Orb"];

export function Market({
  league,
  firstHour,
  refreshKey,
}: {
  league: string;
  firstHour: number | null;
  refreshKey: number;
}) {
  const [unit, setUnit] = useState(() => {
    const u = prefs.getStr("market.unit");
    return u && UNITS.includes(u) ? u : UNITS[0];
  });
  useEffect(() => prefs.setStr("market.unit", unit), [unit]);
  const [rows, setRows] = useState<MarketRow[]>([]);
  const [filter, setFilter] = useState("");
  const [liquidOnly, setLiquidOnly] = useState(true);
  const [category, setCategory] = useState("");
  const [sel, setSel] = useState<MarketRow | null>(null);
  const [range, setRange] = useState(168);
  /** Bumped by every range click, so the one already picked also jumps back to the latest hours. */
  const [jump, setJump] = useState(0);
  const [series, setSeries] = useState<Series>({ points: [], via: null });
  const [error, setError] = useState<string | null>(null);
  const unitShort = unit.replace(" Orb", "");

  useEffect(() => {
    if (!league) return;
    let live = true;
    api.market(league, unit).then(
      (r) => {
        if (!live) return;
        setRows(r);
        setError(null);
        // Open on a chart, not an empty pane: the busiest item not priced in itself.
        setSel((s) =>
          s
            ? (r.find((x) => x.item === s.item) ?? null)
            : (r.find((x) => Math.abs(x.value - 1) > 1e-9) ?? r[0] ?? null),
        );
      },
      (e) => {
        if (!live) return;
        // Not another league's rows under the error (a click would chart that item in this league).
        setRows([]);
        setSel(null);
        setError(String(e));
      },
    );
    return () => {
      live = false;
    };
  }, [league, unit, refreshKey]);

  useEffect(() => {
    if (!sel || !league) return setSeries({ points: [], via: null });
    const to = Math.floor(Date.now() / 1000);
    let live = true;
    api.series(league, sel.item, unit, firstHour ?? to - HISTORY_H * 3600, to).then(
      (x) => live && setSeries(x),
      (e) => live && setError(String(e)),
    );
    return () => {
      live = false;
    };
  }, [sel, league, unit, firstHour, refreshKey]);
  // Everything stored, when that's more than the 30-day button.
  const storedH = firstHour != null ? Math.ceil((Date.now() / 1000 - firstHour) / 3600) : 0;
  const ranges: [string, number][] = storedH > 720 + 24 ? [...RANGES, ["All", storedH]] : RANGES;
  const storedLabel = storedH > 720 + 24 ? `${Math.round(storedH / 24)} days` : "30 days";

  const filtered = useMemo(() => {
    const f = filter.trim().toLowerCase();
    return rows.filter(
      (x) =>
        (!f || x.name.toLowerCase().includes(f)) &&
        (!liquidOnly || x.hours_traded_24h >= MIN_LIQUID_HOURS) &&
        (!category || x.category === category),
    );
  }, [rows, filter, liquidOnly, category]);
  const categories = useMemo(
    () => [...new Set(rows.map((r) => r.category).filter((c): c is string => !!c))].sort(),
    [rows],
  );
  const { sorted, th } = useSort<MarketRow, Key>(filtered, "vol_24h", (r, k) => r[k]);

  return (
    <main className="split">
      <section className="board">
        <div className="board-tools">
          <input placeholder="Filter items…" value={filter} onChange={(e) => setFilter(e.target.value)} />
          <select value={category} onChange={(e) => setCategory(e.target.value)} title="Filter by exchange category">
            <option value="">All categories</option>
            {categories.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
          <label title={`Hide items traded in fewer than ${MIN_LIQUID_HOURS} of the last 24 hours`}>
            <input type="checkbox" checked={liquidOnly} onChange={(e) => setLiquidOnly(e.target.checked)} />
            Liquid only
          </label>
          <span className="muted">
            {sorted.length}/{rows.length}
          </span>
          <span className="muted">Prices in</span>
          <div className="seg" title="Show values, volumes and charts in this currency">
            {UNITS.map((u) => (
              <button key={u} className={u === unit ? "on" : ""} onClick={() => setUnit(u)}>
                {u.replace(" Orb", "")}
              </button>
            ))}
          </div>
        </div>
        {error && <div className="error">{error}</div>}
        <div className="tablewrap">
          <table>
            <thead>
              <tr>
                {th("name", "Item")}
                {th("value", `Value (${unitShort})`, { num: true })}
                {th("change_pct", "24h", { num: true })}
                {th("vol_24h", "Vol 24h", { num: true, title: `Traded across all markets, in ${unit}` })}
                {th("pairs", "Mkts", { num: true, title: "Number of exchange markets this item traded in" })}
                {th("stock", "Stock", { num: true, title: "Units on the books across all markets, latest hour" })}
              </tr>
            </thead>
            <tbody>
              {sorted.map((r) => (
                <tr key={r.item} className={sel?.item === r.item ? "sel" : ""} onClick={() => setSel(r)}>
                  <td title={`${r.category ?? ""} · ${r.meta}`}>{r.name}</td>
                  <td className="num">{fmtPrice(r.value)}</td>
                  <td className={"num " + (r.change_pct == null ? "" : r.change_pct >= 0 ? "up" : "down")}>
                    {r.change_pct == null ? "–" : `${r.change_pct >= 0 ? "+" : ""}${r.change_pct.toFixed(1)}%`}
                  </td>
                  <td className="num">{fmtCompact(r.vol_24h)}</td>
                  <td className="num">{r.pairs}</td>
                  <td className="num">{fmtCompact(r.stock)}</td>
                </tr>
              ))}
              {sorted.length === 0 && (
                <tr>
                  <td colSpan={6} className="empty">
                    {rows.length ? "Nothing matches." : "No data yet. Press Sync."}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
      <section className="detail">
        {sel ? (
          <>
            <div className="detail-head">
              <h2>{sel.name}</h2>
              <span className="muted">
                {fmtPrice(sel.value)} {unitShort} · {sel.hours_traded_24h}/24 hours traded · {sel.pairs} markets
              </span>
              <span className="spacer" />
              <div className="seg">
                {ranges.map(([label, h]) => (
                  <button
                    key={label}
                    className={h === range ? "on" : ""}
                    title={`Show ${label}; scroll or drag the chart to move through the last ${storedLabel}, Ctrl + scroll to zoom`}
                    onClick={() => {
                      setRange(h);
                      setJump((j) => j + 1);
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            {(() => {
              // The chart pages by data point, so "24h" on a pair that last traded days ago shows a day
              // ending then: say how old its newest point is.
              const last = series.points[series.points.length - 1];
              const h = last ? Math.floor((Date.now() / 1000 - last.hour) / 3600) - 1 : 0;
              return h >= 3 ? (
                <div className="note warn">
                  Newest trade here {h < 48 ? `${h} h` : `${Math.round(h / 24)} days`} ago: the chart ends then.
                </div>
              ) : null;
            })()}
            {series.via && (
              <div className="note">
                No direct {unit} market: charted through {series.via}. The band shows the {sel.name} / {series.via} leg
                only.
              </div>
            )}
            {series.points.length ? (
              <PriceChart points={series.points} quoteName={unit} windowH={range} jump={jump} />
            ) : (
              <div className="empty">
                {sel?.name === unit
                  ? `${unit} in ${unit} is always 1: pick another unit to chart it.`
                  : `No trades in the last ${storedLabel}.`}
              </div>
            )}
            <Help id="market-chart" summary="Scroll to move through time, Ctrl + scroll to zoom">
              The line is each hour's average rate, the faint lines that hour's range of fills, the bars the volume in{" "}
              {unit}. The buttons set how many hours show and jump back to the latest. Board values combine every market
              the item trades in, weighted toward the deepest ones. Data: GGG's Currency Exchange, hourly; the current
              hour isn't in it yet.
            </Help>
          </>
        ) : (
          <div className="empty">Select an item to chart it.</div>
        )}
      </section>
    </main>
  );
}
