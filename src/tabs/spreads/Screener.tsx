// Spreads tab, Screener view: every spread and arbitrage route in one sortable table at a time, with
// "Show only" filters on its own columns.
import { Help } from "../../components/Help";
import { fmtCompact, fmtPct } from "../../lib/format";
import type { Spreads as SpreadsData } from "../../api/spreads";
import type { Settings } from "./strategy";
import {
  CalNote,
  CheckSelect,
  FeeUnknownNote,
  OrderSize,
  fmtWait,
  loopKey,
  modelTip,
  rangeKey,
  trendRisk,
} from "./spreadsShared";
import { calFlip, calLoop } from "./calibration";
import type { FlipSettings, ScreenerFilters, ScreenerRows, Sel, StrategyChoices } from "./useSpreads";

function NumInput(props: {
  label: string;
  title: string;
  value: number;
  step: number;
  min: number;
  max?: number;
  suffix?: string;
  onChange: (v: number) => void;
}) {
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

/** The table switch, your orders (category, size, playing / away) and the shown table's filters. */
export function ScreenerControls({
  f,
  rows,
  categories,
  category,
  onCategory,
  fs,
}: {
  f: ScreenerFilters;
  rows: ScreenerRows;
  categories: string[];
  category: string;
  onCategory: (c: string) => void;
  fs: FlipSettings;
}) {
  return (
    <div className="flip-controls adv-controls">
      <div className="row">
        <div className="seg" role="tablist">
          <button
            className={f.advTable === 0 ? "on" : ""}
            onClick={() => f.setAdvTable(0)}
            title="Two orders in one market: buy low, sell high"
          >
            Spreads ({rows.ranges.sorted.length})
          </button>
          <button
            className={f.advTable === 1 ? "on" : ""}
            onClick={() => f.setAdvTable(1)}
            title="Three markets in a row that end with more than they started with"
          >
            Arbitrage ({rows.loops.sorted.length})
          </button>
        </div>
        <span className="ctl-sep muted">Your orders</span>
        <select value={category} onChange={(e) => onCategory(e.target.value)} title="Filter by exchange category">
          <option value="">All categories</option>
          {categories.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
        <OrderSize o={fs.order} />
        <CheckSelect value={fs.checkMin} onChange={fs.setCheckMin} />
      </div>
      <div className="row">
        <span className="muted adv-show">Show only</span>
        {f.advTable === 0 ? (
          <>
            <NumInput
              label="Spread ≥"
              suffix="%"
              title="Median hourly spread (highest ÷ lowest fill − 1): the Spread column"
              value={f.minSpread}
              step={1}
              min={0}
              onChange={f.setMinSpread}
            />
            <NumInput
              label="Volume ≥"
              suffix="div/h"
              title="Divine traded per hour in the market: the Vol/h column"
              value={f.minVol}
              step={1}
              min={0}
              onChange={f.setMinVol}
            />
            <NumInput
              label="Depth ≥"
              suffix="div"
              title="Divine listed on the thinner side now: the Depth column"
              value={f.minDepth}
              step={5}
              min={0}
              onChange={f.setMinDepth}
            />
            <NumInput
              label="Spread held ≥"
              suffix="of 14 days"
              title="Days the spread held (both prices reached), of the last 14: the Days held column"
              value={f.minDays}
              step={1}
              min={0}
              max={14}
              onChange={f.setMinDays}
            />
            <label
              className="row"
              title="The Trend column: hide markets whose price moved by more than the margin in 24h (either way)"
            >
              Trend
              <select value={f.hideTrend ? 1 : 0} onChange={(e) => f.setHideTrend(Number(e.target.value))}>
                <option value={0}>any</option>
                <option value={1}>moved less than the margin</option>
              </select>
            </label>
          </>
        ) : (
          <>
            <NumInput
              label="Thinnest leg ≥"
              suffix="div/h"
              title="Divine per hour traded on the route's thinnest leg: the Thin leg/h column"
              value={f.minThin}
              step={5}
              min={0}
              onChange={f.setMinThin}
            />
            <NumInput
              label="Paid in ≥"
              suffix="% of windows"
              title="Share of past 6-hour windows where taking every leg instantly paid (the Paid in column)"
              value={f.minHeld}
              step={10}
              min={0}
              max={100}
              onChange={f.setMinHeld}
            />
          </>
        )}
        <NumInput
          label="Gold ≥"
          suffix="div per 1M"
          title="Hide options that earn less than this many Divine per 1M gold of fees. 0 shows all"
          value={fs.minDivPerMGold}
          step={5}
          min={0}
          onChange={fs.setMinDivPerMGold}
        />
      </div>
    </div>
  );
}

interface TableProps {
  data: SpreadsData;
  rows: ScreenerRows;
  choices: StrategyChoices;
  name: (id: number) => string;
  settings: Settings;
  /** The open detail panel's market or route. */
  sel: Sel;
  onSelect: (sel: Sel) => void;
}

const isSel = (sel: Sel, kind: "range" | "loop", key: string) =>
  sel?.kind === kind && (sel.kind === "range" ? rangeKey(sel.row) : loopKey(sel.row)) === key;

/** The table picked in the controls: spreads or arbitrage routes. */
export function ScreenerTables({ advTable, ...p }: TableProps & { advTable: number }) {
  return (
    <div className="flip-tables">
      {advTable === 0 && <RangesTable {...p} />}
      {advTable === 1 && <LoopsTable {...p} />}
    </div>
  );
}

function RangesTable({ data, rows: { ranges }, choices: { best }, name, settings, sel, onSelect }: TableProps) {
  return (
    <section>
      <FeeUnknownNote names={data.fee_unknown} />
      <Help id="flips.adv.ranges" summary="What the columns mean">
        Margin, round trip and Net/h are for the best steady prices to post at your order size and playing / away
        setting (click a row for every option). Spread and the two end volumes describe the market itself.{" "}
        <CalNote settings={settings} />
      </Help>
      <div className="tablewrap">
        <table>
          <thead>
            <tr>
              {ranges.th("pair", "Market")}
              {ranges.th("margin", "Margin", { num: true, title: "Margin of the best steady prices to post" })}
              {ranges.th("spread", "Spread", {
                num: true,
                title: "Median hourly spread: highest ÷ lowest fill − 1",
              })}
              {ranges.th("vol", "Vol/h", { num: true })}
              {ranges.th("lowVol", "Low end/h", {
                num: true,
                title: "Divine per hour filled at the low end (where you buy)",
              })}
              {ranges.th("highVol", "High end/h", {
                num: true,
                title: "Divine per hour filled at the high end (where you sell)",
              })}
              {ranges.th("held", "Days held", {
                num: true,
                title: "Days of the last 14 on which the spread held (both prices reached)",
              })}
              {ranges.th("adverse", "Trend", {
                num: true,
                title: "24h price move (sorted by its size, either way)",
              })}
              {ranges.th("depth", "Depth", { num: true })}
              {ranges.th("trip", "Round trip", { num: true, title: "Expected time for both orders to fill" })}
              {ranges.th("net", "Net/h", { num: true })}
            </tr>
          </thead>
          <tbody>
            {ranges.sorted.length === 0 && (
              <tr className="empty-row">
                <td colSpan={11}>
                  No spreads pass these settings: loosen a "Show only" filter, or change the order size or playing /
                  away.
                </td>
              </tr>
            )}
            {ranges.sorted.slice(0, 300).map((r) => {
              const key = rangeKey(r);
              const s = best(r);
              const c = s && calFlip(s, settings);
              const risk = trendRisk(r, s?.marginPct ?? r.p25_range_pct);
              return (
                <tr
                  key={key}
                  className={isSel(sel, "range", key) ? "sel" : ""}
                  onClick={() => onSelect({ kind: "range", row: r })}
                >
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
                  <td
                    className={"num " + (s && s.netDivH > 0 ? "up" : "muted")}
                    title={s ? modelTip(s.netDivH.toFixed(2)) : undefined}
                  >
                    {c ? c.divH.toFixed(2) : "–"}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function LoopsTable({ data, rows: { loops }, choices: { bestLoop }, name, settings, sel, onSelect }: TableProps) {
  return (
    <section>
      <FeeUnknownNote names={data.fee_unknown} />
      <Help id="flips.adv.loops" summary="What the columns mean">
        Avg = at average rates; Worst = every leg taken instantly at the bad end of its range. Best = the best mix of
        instant and posted legs for your settings. Held is for all legs taken instantly, so it's blank when a leg can't
        be. <CalNote settings={settings} loops />
      </Help>
      <div className="tablewrap">
        <table>
          <thead>
            <tr>
              {loops.th("path", "Route")}
              {loops.th("gain", "Avg", { num: true })}
              {loops.th("worst", "Worst", { num: true })}
              {loops.th("best", "Best", {
                num: true,
                title: "Gain of the best steady mix of instant and posted legs",
              })}
              {loops.th("held", "Paid in", {
                num: true,
                title: "Earlier 6h windows in which it paid with every leg taken instantly (blank: a leg can't be)",
              })}
              {loops.th("thin", "Thin leg/h", { num: true })}
              {loops.th("trip", "Cycle", {
                num: true,
                title: "Time to go round once, in whole check intervals",
              })}
              {loops.th("net", "Net/h", { num: true })}
            </tr>
          </thead>
          <tbody>
            {loops.sorted.length === 0 && (
              <tr className="empty-row">
                <td colSpan={8}>
                  No arbitrage routes pass these settings: loosen a "Show only" filter, or change the order size or
                  playing / away.
                </td>
              </tr>
            )}
            {loops.sorted.slice(0, 300).map((l) => {
              const key = loopKey(l);
              const s = bestLoop(l);
              const c = s && calLoop(s, settings);
              const allInstant = l.instant.every(Boolean);
              return (
                <tr
                  key={key}
                  className={isSel(sel, "loop", key) ? "sel" : ""}
                  onClick={() => onSelect({ kind: "loop", row: l })}
                >
                  <td>
                    {name(l.path[0])} → {name(l.path[1])} → {name(l.path[2])}
                  </td>
                  <td className="num muted">{fmtPct(l.gain_pct)}</td>
                  <td className={"num " + (l.worst_gain_pct > 0 ? "up" : "down")}>{fmtPct(l.worst_gain_pct)}</td>
                  <td className="num">{s ? fmtPct(s.gainPct) : "–"}</td>
                  <td
                    className="num"
                    title={
                      allInstant
                        ? undefined
                        : "A leg can't be taken instantly, so the all-instant history doesn't apply"
                    }
                  >
                    {allInstant ? `${l.worst_windows_held}/${l.windows_active}` : "–"}
                  </td>
                  <td className="num">{fmtCompact(l.min_leg_div_h)}</td>
                  <td className="num" title={s ? modelTip(fmtWait(s.cycleH)) : undefined}>
                    {c ? fmtWait(c.cycleH) : "–"}
                  </td>
                  <td
                    className={"num " + (s && s.netDivH > 0 ? "up" : "muted")}
                    title={s ? modelTip(s.netDivH.toFixed(2)) : undefined}
                  >
                    {c ? c.divH.toFixed(2) : "–"}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
