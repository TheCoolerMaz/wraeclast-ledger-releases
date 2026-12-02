import { useEffect, useState } from "react";
import { api } from "../../api";
import { fmtCompact, fmtHourUtc, fmtPct, fmtPrice, localHour } from "../../lib/format";
import type { FlipDetail, Ladder, LoopRow, RangeRow, Ratio } from "../../api/spreads";
import { checkMode, fmtWait, tripsNote, liveCheckReasons, modelTip, trendRisk, type Choices } from "./spreadsShared";
import { calFlip, calLoop } from "./calibration";
import { MiniBars, MiniLine } from "../../components/MiniChart";
import { loopEdge, scaleOrder, type LoopStrategy, type RangeStrategy, type Settings } from "./strategy";

function Stat({
  label,
  value,
  title,
  cls = "",
}: {
  label: string;
  value: React.ReactNode;
  title?: string;
  cls?: string;
}) {
  return (
    <div className="stat" title={title}>
      <span className="muted">{label}</span>
      <span className={"v " + cls}>{value}</span>
    </div>
  );
}

/** A rate (units received per unit given) as "give : get", the bigger side above 1. */
const ratio = (r: number) => (r >= 1 ? `1 : ${fmtPrice(r)}` : `${fmtPrice(1 / r)} : 1`);

const pos = (improved: boolean) =>
  improved ? <span className="pos better">undercut</span> : <span className="pos crowd">crowd</span>;

export function RangeDetail({
  row,
  league,
  name,
  choices,
  shown,
  ladder,
  ageMin,
  settings,
  priceyDiv,
  cheapDiv,
  refreshKey,
}: {
  row: RangeRow;
  league: string;
  name: (id: number) => string;
  choices: Choices<RangeStrategy> | null;
  /** The strategy the clicked card shows; null = describe the best steady one. */
  shown: RangeStrategy | null;
  ladder: Ladder | null;
  ageMin: number;
  settings: Settings;
  priceyDiv: number;
  /** Divine value of one unit of the cheap item. */
  cheapDiv: number;
  refreshKey: number;
}) {
  const [d, setD] = useState<FlipDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setD(null);
    setError(null);
    // Commands run off the UI thread, so an earlier click's answer can land after this one's.
    let live = true;
    api.flipDetail(league, row.a, row.b).then(
      (x) => live && setD(x),
      (e) => live && setError(String(e)),
    );
    return () => {
      live = false;
    };
  }, [league, row.a, row.b, refreshKey]);

  const best = shown ?? choices?.steady?.best ?? null;
  const risk = trendRisk(row, best?.marginPct ?? row.p25_range_pct);
  const live = ladder && best ? liveCheckReasons([ladder], best.marginPct, ageMin) : [];
  // Current price = ladder anchor (last 3 traded hours); the 24h median only as drift context.
  const drift = ladder && ladder.anchor_window > 0 ? ladder.anchor / ladder.anchor_window - 1 : null;
  const pricey = d ? name(d.pricey) : name(row.tod_item);
  const cheap = d ? name(d.cheap) : name(row.tod_item === row.a ? row.b : row.a);
  // Sorted by the div/h shown.
  const options = (choices?.steady?.all ?? [])
    .map((o) => ({ o, c: calFlip(o, settings) }))
    .sort((x, y) => y.c.divH - x.c.divH)
    .slice(0, 12);

  const todDev = d?.tod.map((t) => (t.samples >= 3 ? t.dev_pct : null)) ?? [];
  const todLabels =
    d?.tod.map(
      (t) => `${localHour(t.hour_utc)} local (${String(t.hour_utc).padStart(2, "0")}:00 UTC), ${t.samples} days`,
    ) ?? [];
  const hl: Record<number, "lo" | "hi"> = {};
  if (row.tod_cheap_hour != null) hl[row.tod_cheap_hour] = "lo";
  if (row.tod_dear_hour != null) hl[row.tod_dear_hour] = "hi";
  const ratio = (r: Ratio | null) => (r ? `${r.cheap} ${cheap} : ${r.pricey} ${pricey} (${fmtPrice(r.price)})` : "–");

  return (
    <div className="detail-panel">
      <h3>
        {pricey} <span className="muted">↔</span> {cheap}
      </h3>
      <div className="muted small">
        {row.categories.join(", ")} · prices are {cheap} per {pricey}
      </div>

      {best ? (
        (() => {
          const buy = scaleOrder(best.bid, priceyDiv, settings.orderDiv);
          const sell = scaleOrder(best.ask, priceyDiv, settings.orderDiv);
          const c = calFlip(best, settings);
          return (
            <div className="note">
              <b>{shown ? "On the card" : "Best for you"}</b> ({fmtPrice(settings.orderDiv)} div orders,{" "}
              {checkMode(settings.checkH).phrase}):
              <br />
              Buy: I have {buy.cheap} {cheap}, I want {buy.pricey} {pricey} {pos(best.bid.improved)} ·{" "}
              <span title={modelTip(fmtWait(best.bidFill.fillH))}>fills {fmtWait(c.bidFillH)}</span>
              <br />
              Sell: I have {sell.pricey} {pricey}, I want {sell.cheap} {cheap} {pos(best.ask.improved)} ·{" "}
              <span title={modelTip(fmtWait(best.askFill.fillH))}>fills {fmtWait(c.askFillH)}</span>
              <br />
              {best.marginPct.toFixed(1)}% · +{fmtPrice(best.netPerTripDiv)} div per round trip ·{" "}
              <span title={modelTip(fmtWait(best.roundTripH))}>round trip {fmtWait(c.roundTripH)}</span> ·{" "}
              <span title={modelTip(`${best.netDivH.toFixed(2)} div/h`, tripsNote(c.divH / best.netPerTripDiv))}>
                ≈ {c.divH.toFixed(2)} div/h
              </span>{" "}
              · {fmtCompact(best.goldPerTrip)} gold per trip ·{" "}
              <span title="What both orders hold, at today's price">
                capital ≈ {fmtPrice((buy.cheap + sell.pricey * (ladder?.anchor ?? best.ask.price)) * cheapDiv)} div
              </span>
            </div>
          );
        })()
      ) : (
        <div className="note warn">No steady pair of prices pays at your order size and playing / away setting.</div>
      )}
      {risk && (
        <div className="note warn">
          Trend risk: in 24h the price moved {fmtPct(row.drift_24h_pct, 1)}, more than the{" "}
          {best ? best.marginPct.toFixed(1) : row.p25_range_pct.toFixed(1)}% margin: inventory can lose more than the
          spread earns.
        </div>
      )}
      {live.length > 0 && <div className="note warn">Check the live ratio in game first: {live.join("; ")}.</div>}

      <h4>Options</h4>
      <table className="opts">
        <thead>
          <tr>
            <th>Buy at</th>
            <th>Sell at</th>
            <th className="num">Margin</th>
            <th className="num" title="How long the buy / sell order takes to fill">
              Fills
            </th>
            <th className="num" title="Share of hours the harder of the two prices was reached">
              Hit
            </th>
            <th className="num" title="Backtested estimate; hover a row for the model's">
              div/h
            </th>
          </tr>
        </thead>
        <tbody>
          {options.map(({ o, c }, i) => (
            <tr key={i} className={o === best ? "sel" : o.steady ? "" : "muted"}>
              <td>
                {fmtPrice(o.bid.price)} {o.bid.improved ? "▴" : ""}
              </td>
              <td>
                {fmtPrice(o.ask.price)} {o.ask.improved ? "▾" : ""}
              </td>
              <td className="num">{o.marginPct.toFixed(1)}%</td>
              <td className="num" title={modelTip(`${fmtWait(o.bidFill.fillH)} / ${fmtWait(o.askFill.fillH)}`)}>
                {fmtWait(c.bidFillH)} / {fmtWait(c.askFillH)}
              </td>
              <td className="num">{Math.round(o.reach * 100)}%</td>
              <td className="num" title={modelTip(o.netDivH.toFixed(2))}>
                {c.divH.toFixed(2)}
              </td>
            </tr>
          ))}
          {options.length === 0 && (
            <tr>
              <td colSpan={6} className="empty">
                Nothing pays.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      <div
        className="muted small"
        title="Fill time: waiting for an hour that reaches your price, plus the trade your order needs. At the crowd's price you also wait behind what's already listed."
      >
        ▴▾ = one step ahead of the crowd (first in line).
      </div>

      <h4>
        Price{" "}
        <span className="muted">
          ({cheap} per {pricey})
        </span>
      </h4>
      <div className="stats one">
        <Stat
          label="Current price"
          value={ladder ? fmtPrice(ladder.anchor) : "–"}
          title="Median VWAP of the last 3 traded hours: what the suggested orders are built around"
        />
        {drift != null && Math.abs(drift) >= 0.01 && (
          <Stat
            label="24h median"
            value={`${fmtPrice(ladder!.anchor_window)} (now ${fmtPct(drift * 100, 1)})`}
            title="Median hourly VWAP over the ladder's 24h window, for drift context"
            cls={live.length ? "down" : ""}
          />
        )}
        {d && (
          <>
            <Stat
              label="Common low fill (24h)"
              value={ratio(d.ratios.common_low)}
              title={`The hour's lowest fill, seen in ${d.ratios.common_low?.hours ?? 0} of the last 24 hours`}
            />
            <Stat
              label="Common high fill (24h)"
              value={ratio(d.ratios.common_high)}
              title={`The hour's highest fill, seen in ${d.ratios.common_high?.hours ?? 0} of the last 24 hours`}
            />
          </>
        )}
      </div>

      <h4>Market</h4>
      <div className="stats">
        <Stat
          label="Spread"
          value={`${row.median_range_pct.toFixed(1)}% (p25 ${row.p25_range_pct.toFixed(1)}%)`}
          title="Hourly highest ÷ lowest fill − 1"
        />
        <Stat label="Held" value={`${row.days_held}/${row.days_total} days`} />
        <Stat label="Volume" value={`${fmtCompact(row.vol_div_h)} div/h`} />
        <Stat
          label="Low / high end"
          value={`${fmtCompact(row.vol_div_h * (1 - row.high_end_share))} / ${fmtCompact(row.vol_div_h * row.high_end_share)}`}
          title="Divine per hour filled at the low end (buyers' orders) and high end (sellers' orders)"
        />
        <Stat
          label="Turnover"
          value={row.turnover_h == null ? "–" : `${(row.turnover_h * 100).toFixed(0)}%/h`}
          title="Share of listed stock that trades per hour"
        />
        <Stat label="Depth" value={`${fmtCompact(row.depth_div)} div`} />
        <Stat
          label="Pressure"
          value={fmtPct(row.pressure_pct, 0)}
          title={`Positive: ${name(row.a)} listings draining faster than ${name(row.b)} = buying pressure on ${name(row.a)}`}
          cls={row.pressure_pct == null ? "" : row.pressure_pct > 0 ? "up" : "down"}
        />
        <Stat label={`${name(row.a)} 24h / 7d`} value={`${fmtPct(row.drift_24h_pct)} / ${fmtPct(row.drift_7d_pct)}`} />
      </div>

      {error && <div className="error">{error}</div>}
      {!d ? (
        <div className="muted small">Loading…</div>
      ) : (
        <>
          <h4>
            Time of day: {pricey} in {cheap}
          </h4>
          <MiniBars values={todDev} labels={todLabels} format={(v) => fmtPct(v, 2)} highlight={hl} />
          <div className="axis-labels">
            <span>{localHour(0)}</span>
            <span>{localHour(6)}</span>
            <span>{localHour(12)}</span>
            <span>{localHour(18)}</span>
          </div>
          <div className="muted small">
            {row.tod_cheap_hour != null && row.tod_dear_hour != null ? (
              <>
                {pricey} has been cheapest around <b>{localHour(row.tod_cheap_hour)}</b> and dearest around{" "}
                <b>{localHour(row.tod_dear_hour)}</b> (local), {fmtPct(row.tod_edge_pct, 1, false)} apart on average.
              </>
            ) : (
              "Not enough history for a time-of-day pattern."
            )}
          </div>
          <h4>Last {d.daily.length} days</h4>
          <MiniLine
            values={d.daily.map((p) => p.vwap)}
            labels={d.daily.map((p) => `day to ${fmtHourUtc(p.end)}`)}
            format={(v) => `${fmtPrice(v)} ${cheap}`}
          />
          <div className="muted small">
            Price of {pricey} in {cheap} per day.
          </div>
          <MiniBars
            values={d.daily.map((p) => p.median_range_pct)}
            labels={d.daily.map(
              (p) => `day to ${fmtHourUtc(p.end)}: ${p.hours_traded}h traded, ${fmtCompact(p.vol_div)} div`,
            )}
            height={40}
            format={(v) => `${v.toFixed(1)}% median spread`}
          />
          <div className="muted small">Median hourly spread per day.</div>
        </>
      )}
    </div>
  );
}

export function LoopDetail({
  row,
  name,
  choices,
  shown,
  settings,
  valueDiv,
}: {
  row: LoopRow;
  name: (id: number) => string;
  choices: Choices<LoopStrategy> | null;
  /** The strategy the clicked card shows; null = describe the best steady one. */
  shown: LoopStrategy | null;
  settings: Settings;
  /** Each item's value in Divine across all markets (`Spreads.value_div`). */
  valueDiv: Record<string, number>;
}) {
  const p = row.path;
  const best = shown ?? choices?.steady?.best ?? null;
  const edge = best && loopEdge(p, best, valueDiv);
  const cBest = best && calLoop(best, settings);
  const allInstant = row.instant.every(Boolean);
  const legs = (s: LoopStrategy, legFillH: number[]) => (
    <ol className="legs">
      {s.legs.map((o, i) => {
        const x = name(p[i]);
        const y = name(p[(i + 1) % 3]);
        if (o.mode === "instant")
          return (
            <li key={i}>
              {x} → {y}: take listed orders now (1 → {fmtPrice(o.rate)}, ~{fmtCompact(row.take_depth_div[i])} div
              listed)
            </li>
          );
        const lv = o.level!;
        const give =
          o.side === "bid" ? `${lv.cheap} ${x} for ${lv.pricey} ${y}` : `${lv.pricey} ${x} for ${lv.cheap} ${y}`;
        return (
          <li key={i}>
            {x} → {y}: post, give {give} {pos(lv.improved)} ·{" "}
            <span title={modelTip(fmtWait(o.fillH))}>fills {fmtWait(legFillH[i])}</span> · hit{" "}
            {Math.round(o.reach * 100)}% of hours
          </li>
        );
      })}
    </ol>
  );
  return (
    <div className="detail-panel">
      <h3>
        {name(p[0])} → {name(p[1])} → {name(p[2])} → {name(p[0])}
      </h3>
      <div className="muted small">{row.categories.join(", ")}</div>
      {best && cBest ? (
        <div className="note">
          <b>{shown ? "On the card" : "Best for you"}</b> ({fmtPrice(settings.orderDiv)} div,{" "}
          {checkMode(settings.checkH).phrase}): {fmtPct(best.gainPct)} per cycle,{" "}
          <span title={modelTip(fmtWait(best.cycleH))}>a cycle takes {fmtWait(cBest.cycleH)}</span>,{" "}
          <span title={modelTip(`${best.netDivH.toFixed(2)} div/h`)}>≈ {cBest.divH.toFixed(2)} div/h</span>
          {legs(best, cBest.legFillH)}
        </div>
      ) : (
        <div className="note warn">No steady mix of instant and posted legs pays at your settings.</div>
      )}
      {best && edge && (
        <>
          <h4>Where the gain comes from</h4>
          <table className="opts edge">
            <thead>
              <tr>
                <th title="Under each leg, give : get by the items' worth / at the market now / yours">Leg</th>
                <th className="num" title="How much more (or less) this market pays than the items are worth elsewhere">
                  Gap
                </th>
                <th className="num" title="Your price vs the market's: posting earns it, taking listed orders costs it">
                  Spread
                </th>
                <th className="num" title="This leg's share of the profit per cycle">
                  div
                </th>
              </tr>
            </thead>
            <tbody>
              {edge.legs.map((l, i) => (
                <tr key={i}>
                  <td>
                    {name(p[i])} → {name(p[(i + 1) % 3])}{" "}
                    <span className="muted">{best.legs[i].mode === "post" ? "post" : "take"}</span>
                    <div className="muted">
                      {l.valueRate == null ? "–" : ratio(l.valueRate)} / {ratio(l.fairRate)} / {ratio(l.rate)}
                    </div>
                  </td>
                  <td
                    className={"num " + ((l.marketPct ?? 0) >= 0 ? "up" : "down")}
                    title={l.marketDiv == null ? undefined : `${l.marketDiv.toFixed(2)} div`}
                  >
                    {fmtPct(l.marketPct, 1)}
                  </td>
                  <td className={"num " + (l.execPct >= 0 ? "up" : "down")} title={`${l.execDiv.toFixed(2)} div`}>
                    {fmtPct(l.execPct, 1)}
                  </td>
                  <td className="num">{l.marketDiv == null ? "–" : (l.marketDiv + l.execDiv).toFixed(2)}</td>
                </tr>
              ))}
              <tr>
                <td>Route</td>
                <td className={"num " + (edge.gapDiv >= 0 ? "up" : "down")} title={`${edge.gapDiv.toFixed(2)} div`}>
                  {fmtPct(best.fairGainPct, 1)}
                </td>
                <td
                  className="num"
                  title={`posting ${edge.postDiv.toFixed(2)} div, taking ${edge.takeDiv.toFixed(2)} div`}
                >
                  {fmtPct(((1 + best.gainPct / 100) / (1 + best.fairGainPct / 100) - 1) * 100, 1)}
                </td>
                <td className="num">{best.perTripDiv.toFixed(2)}</td>
              </tr>
            </tbody>
          </table>
          <p
            className="muted small"
            title={`Gap ${fmtPct(best.fairGainPct, 1)} (${edge.gapDiv.toFixed(2)} div): the markets price the items differently. Spread ${(edge.postDiv + edge.takeDiv).toFixed(2)} div: what posting earns and taking costs.\n\nA gap from the last few hours can be a price move the other markets haven't caught up with.`}
          >
            Together {fmtPct(best.gainPct, 1)}, {best.perTripDiv.toFixed(2)} div per cycle.
          </p>
        </>
      )}
      <h4>Legs (last 6h): units received per unit given</h4>
      <div className="stats one">
        {[0, 1, 2].map((i) => (
          <Stat
            key={i}
            label={`${i + 1}. ${name(p[i])} → ${name(p[(i + 1) % 3])}`}
            value={
              row.instant[i]
                ? `avg ${fmtPrice(row.rates[i])} · take now ${fmtPrice(row.worst_rates[i])} (~${fmtCompact(row.take_depth_div[i])} div listed)`
                : `avg ${fmtPrice(row.rates[i])} · post only`
            }
            title={
              row.instant[i]
                ? "You can buy listed orders here. Listed = what's on offer now."
                : "No reliable price for buying listed orders here, so this leg has to be posted"
            }
          />
        ))}
      </div>
      <div className="stats">
        <Stat label="Avg gain (6h)" value={fmtPct(row.gain_pct)} />
        <Stat
          label="All taken instantly"
          value={allInstant ? fmtPct(row.worst_gain_pct) : "–"}
          cls={allInstant ? (row.worst_gain_pct > 0 ? "up" : "down") : ""}
          title={
            allInstant
              ? "Every leg taken at the bad end of its range"
              : "Not every leg is takeable, so there is no all-instant rate"
          }
        />
        <Stat
          label="Held (all instant)"
          value={allInstant ? `${row.worst_windows_held}/${row.windows_active} windows` : "–"}
          title="Earlier 6h windows where it paid with every leg taken instantly"
        />
        <Stat label="Thinnest leg" value={`${fmtCompact(row.min_leg_div_h)} div/h`} />
        <Stat label="Gold/div" value={fmtCompact(row.gold_per_div)} />
      </div>
      <p className="muted small">
        Instant legs buy listed orders at a worse rate; posted legs get a better rate but wait to fill, one after
        another.
      </p>
    </div>
  );
}
