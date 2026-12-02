import { useEffect, useMemo, useState } from "react";
import { fmtCompact, fmtHours } from "../../lib/format";
import { prefs } from "../../lib/prefs";
import type { Ladder, RangeRow } from "../../api/spreads";
import { activeCalibration, calSource, factorAt } from "./calibration";
import type { Choice, LoopStrategy, RangeStrategy, Settings } from "./strategy";

/** Playing or away: while playing, the exchange reports every completed trade
 *  and the order is re-posted then, so the only other case is being away, when each side fills
 *  at most once before you are back. `min` = the interval (min) the engine picks for: 5 while
 *  playing (the shortest the hourly data was backtested at), else the time away. Backtested
 *  (`pickCheckMin`): picks for 5 min left 4 / 8 h realise 28–64% less than picks for that time. */
const CHECK_MODES = [
  {
    min: 5,
    label: "Playing",
    range: "you re-post an order when it fills",
    phrase: "playing, re-posting as orders fill",
  },
  { min: 240, label: "Away ~4 h", range: "orders sit about 4 hours", phrase: "away about 4 h" },
  { min: 480, label: "Away ~8 h", range: "orders sit about 8 hours, e.g. overnight", phrase: "away about 8 h" },
] as const;
/** A stored interval (any of 5 … 480 min) → the setting that covers it; 30 min – 2 h is playing. */
export const snapCheckMin = (m: number) => (m <= 120 ? 5 : m <= 360 ? 240 : 480);
export const checkMode = (checkH: number) => CHECK_MODES.find((c) => c.min === snapCheckMin(checkH * 60))!;
/** Skip strategies whose smallest whole order exceeds this × your order size. */
export { MAX_ORDER_OVER_SIZE } from "./strategy";

/** The engine's steady options per market / loop (no fishing, i.e. prices reached in under half the
 *  hours: in the backtest it never matched the top steady cards). */
export interface Choices<T> {
  steady: Choice<T> | null;
}
export type RangeChoices = Map<string, Choices<RangeStrategy>>;
export type LoopChoices = Map<string, Choices<LoopStrategy>>;

export const rangeKey = (r: { a: number; b: number }) => `${r.a}-${r.b}`;
export const loopKey = (l: { path: number[] }) => l.path.join("-");

/** A flip is at risk when the 24h move in either direction exceeds the whole margin (the price
 *  pair no longer fits the market). No half-margin test: a move "against mid-cycle inventory" is
 *  meaningless when both orders are up at once, and in the backtest no half-margin test beat
 *  leaving it out. The size of the move is compared in log terms, so +36% and -26.5% are
 *  the same move seen from each side of the pair. */
export function trendRisk(r: RangeRow, marginPct: number, mode: TrendMode = TREND_MODE) {
  const move = r.drift_24h_pct == null ? null : Math.abs(Math.log1p(r.drift_24h_pct / 100));
  if (mode === 2) return move != null && move > Math.log1p(marginPct / 200);
  if (mode === 0 && r.adverse_24h_pct != null && r.adverse_24h_pct > marginPct / 2) return true;
  return move != null && move > Math.log1p(marginPct / 100);
}
/** Which half-margin test `trendRisk` applies: 0 = against the side "held"
 *  mid-cycle (which is just the lower-fee item: both orders are up at once), 1 = none (only a move
 *  over the whole margin), 2 = a move over half the margin either way. */
export type TrendMode = 0 | 1 | 2;
export const TREND_MODE: TrendMode = 1;

export function CheckSelect({ value, onChange }: { value: number; onChange: (v: number) => void }) {
  const v = snapCheckMin(value);
  return (
    <label
      className="numin"
      title={
        "Playing: you re-post orders as they fill, so markets that trade fast rank higher.\nAway: orders sit until you're back, so the best profit per trade ranks higher."
      }
    >
      I'm
      <select value={v} onChange={(e) => onChange(Number(e.target.value))}>
        {CHECK_MODES.map((c) => (
          <option key={c.min} value={c.min} title={c.range}>
            {c.label.toLowerCase()}
          </option>
        ))}
      </select>
    </label>
  );
}

/** A posted order fills in whole steps of its ratio (have:want in lowest terms). Shown only
 *  when that's more than one unit of the pricey item; e.g. 7:2 fills 7 for 2 at a time. */
export function stepNote(lv: { cheap: number; pricey: number }, giveCheap: boolean) {
  if (lv.pricey <= 1) return null;
  const [give, get] = giveCheap ? [lv.cheap, lv.pricey] : [lv.pricey, lv.cheap];
  // A fact of its own in the line's `.facts` group (no " · " joins: spacing separates them).
  return (
    <span title="The ratio is a whole number of each: the order fills this many at a time">
      steps of {give}:{get}
    </span>
  );
}

/** JSON localStorage state that never throws (like `prefs` in api.ts); a stored value of the
 *  wrong shape falls back. */
export function useStored<T>(key: string, fallback: T) {
  const [v, setV] = useState<T>(() => {
    const x = prefs.getJson<unknown>(key, fallback);
    return typeof x === typeof fallback && Array.isArray(x) === Array.isArray(fallback) ? (x as T) : fallback;
  });
  useEffect(() => prefs.setJson(key, v), [key, v]);
  return [v, setV] as const;
}

/** Markets/loops the user hid from the Simple view (persisted). */
export function useHidden(key: string) {
  const [list, setList] = useStored<string[]>(key, []);
  const hidden = useMemo(() => new Set(list), [list]);
  return { hidden, hide: (k: string) => setList((l) => (l.includes(k) ? l : [...l, k])), showAll: () => setList([]) };
}

/** Small "hide" control on a card; doesn't open the detail panel. */
export function HideBtn({ what, onHide }: { what: string; onHide: () => void }) {
  return (
    <button
      className="hide-btn"
      title={`Hide this ${what} from the Simple view (undo with "show all" by the section title)`}
      onClick={(e) => {
        e.stopPropagation();
        onHide();
      }}
    >
      hide
    </button>
  );
}

/** Markets/loops the user pinned to the top of the Simple view (persisted, in pin order). */
export function usePinned(key: string) {
  const [list, setList] = useStored<string[]>(key, []);
  // Keys are "id-id" (markets) / "id-id-id" (loops); anything else in storage is ignored.
  const pinned = useMemo(() => new Set(list.filter((k) => typeof k === "string" && /^\d+(-\d+)+$/.test(k))), [list]);
  return {
    pinned,
    toggle: (k: string) => setList((l) => (l.includes(k) ? l.filter((x) => x !== k) : [...l, k])),
    unpinAll: () => setList([]),
  };
}

/** Pin toggle on a card; doesn't open the detail panel. */
export function PinBtn({ what, on, onToggle }: { what: string; on: boolean; onToggle: () => void }) {
  return (
    <button
      className={"pin-btn" + (on ? " on" : "")}
      title={
        on
          ? `Unpin this ${what}`
          : `Pin this ${what} to the top of the Simple view; it stays there (kept between app restarts) even when the filters wouldn't suggest it`
      }
      onClick={(e) => {
        e.stopPropagation();
        onToggle();
      }}
    >
      {on ? "unpin" : "pin"}
    </button>
  );
}

/** "Not suggested now" badge on a pinned card that the Simple view's bars would leave out. */
export function NotSuggested({ reasons }: { reasons: string[] }) {
  if (!reasons.length) return null;
  return (
    <span
      className="badge warn"
      title="Pinned, so shown although the Simple view wouldn't suggest it at these settings"
    >
      Not suggested now: {reasons.join(" · ")}
    </span>
  );
}

/** Markets the engine left out because an item in them has no gold fee yet (item data older than
 *  the items, e.g. a patch's new currency). One line while it applies; the names in the tooltip. */
export function FeeUnknownNote({ names }: { names: string[] | undefined }) {
  if (!names?.length) return null;
  const n = names.length;
  const shown = names.length > 12 ? [...names.slice(0, 12), `… and ${names.length - 12} more`] : names;
  return (
    <p
      className="muted small simple-help"
      title={`Their markets can't be costed until the item data has their gold fees. It comes from the game's files and can lag a patch by days.\n\n${shown.join("\n")}`}
    >
      <span className="warn-text">⚠</span> {n} new item{n === 1 ? " has" : "s have"} no gold fee yet:{" "}
      {n === 1 ? "its markets are" : "their markets are"} left out
    </p>
  );
}

export function HiddenNote({ n, onShowAll }: { n: number; onShowAll: () => void }) {
  if (!n) return null;
  return (
    <button className="linkbtn" onClick={onShowAll} title="Bring back everything you hid in this view">
      {n} hidden · show all
    </button>
  );
}

/** Category filter (same options as the Advanced view). A stored category missing from this
 *  league's data counts as "All". */
export function CategorySelect({
  categories,
  value,
  onChange,
}: {
  categories: string[];
  value: string;
  onChange: (v: string) => void;
}) {
  return (
    <select
      value={categories.includes(value) ? value : ""}
      onChange={(e) => onChange(e.target.value)}
      title="Filter by exchange category"
    >
      <option value="">All categories</option>
      {categories.map((c) => (
        <option key={c} value={c}>
          {c}
        </option>
      ))}
    </select>
  );
}

/** Gold efficiency: div earned per 1M gold spent on fees (per trip / per loop); Infinity when
 *  the orders pay no gold. The cards' gold-heavy badge and the "Most div per 1M gold" sort use it;
 *  `goldOk` in strategy.ts (the "min div per 1M gold" filter) is the same ratio. */
export const divPerMGold = (s: { perTripDiv: number; goldPerTrip: number }) =>
  s.goldPerTrip > 0 ? (s.perTripDiv / s.goldPerTrip) * 1e6 : Infinity;
/** Card stats line: gold per trip/loop and the div per 1M gold it buys (the same ratio as the
 *  gold filter and sort; before calibration, like the per-trip profit). */
export function GoldStat({ s, per }: { s: { perTripDiv: number; goldPerTrip: number }; per: string }) {
  const r = divPerMGold(s);
  if (!Number.isFinite(r)) return <span className="muted">no gold</span>;
  return (
    <span className="facts muted" title="Profit per round trip ÷ the gold fees it pays, per 1M gold">
      <span>
        {fmtCompact(s.goldPerTrip)} gold per {per}
      </span>
      <b>{r >= 100 ? Math.round(r).toLocaleString() : r.toFixed(1)} div per 1M gold</b>
    </span>
  );
}
/** Sort key form of it: finite (Infinity - Infinity is NaN in a comparator); no-gold options first. */
export const goldSortKey = (s: { perTripDiv: number; goldPerTrip: number }) => Math.min(divPerMGold(s), 1e12);

/** Faster / wider alternatives to the shown strategy, taken from the same pool. Same bars as
 *  `choose` in strategy.ts. */
export function alternatives<T extends { netDivH: number; marginPct: number }>(
  s: T,
  pool: T[],
  time: (x: T) => number,
) {
  const byNet = (a: T, b: T) => b.netDivH - a.netDivH;
  const faster = pool.filter((x) => time(x) < time(s) * 0.6).sort(byNet)[0];
  const wider = pool.filter((x) => x.marginPct > s.marginPct * 1.3).sort(byNet)[0];
  return { faster, wider: wider === faster ? undefined : wider };
}

export type AltMode = "" | "faster" | "wider";

/** Chips under a card: the suggested strategy and its alternatives; clicking one shows its
 *  orders on the card (doesn't open the detail panel). `label` formats a strategy's numbers. */
export function AltChips<T>(p: {
  s: T;
  faster?: T;
  wider?: T;
  mode: AltMode;
  setMode: (m: AltMode) => void;
  label: (x: T) => string;
  /** Extra tooltip text per option (e.g. the model's own figures). */
  tip?: (x: T) => string;
}) {
  const opts: { m: AltMode; name: string; x?: T }[] = [
    { m: "", name: "Suggested", x: p.s },
    { m: "faster", name: "Faster", x: p.faster },
    { m: "wider", name: "Wider", x: p.wider },
  ];
  if (!p.faster && !p.wider) return null;
  return (
    <div className="alts small">
      {opts.map(
        ({ m, name, x }) =>
          x && (
            <button
              key={name}
              className={"alt" + (p.mode === m ? " on" : "")}
              title={(m === p.mode ? "Shown above" : "Show these orders on the card") + (p.tip ? `. ${p.tip(x)}` : "")}
              onClick={(e) => {
                e.stopPropagation();
                p.setMode(m);
              }}
            >
              {name}
              {p.mode === m && m === "" ? "" : `: ${p.label(x)}`}
            </button>
          ),
      )}
    </div>
  );
}

/** Fill and round-trip times at the precision hourly data supports (the digests are hourly and
 *  at least an hour old): doubling buckets, upper bound inclusive. Used on cards, alternatives,
 *  the detail panel and the Advanced tables; sort and filter on the raw hours. */
const WAIT_BUCKETS: [number, string][] = [
  [1, "≤1h"],
  [2, "1–2h"],
  [4, "2–4h"],
  [8, "4–8h"],
  [16, "8–16h"],
  [24, "16–24h"],
  [48, "1–2d"],
];
export function fmtWait(h: number): string {
  if (!Number.isFinite(h)) return "never";
  for (const [max, label] of WAIT_BUCKETS) if (h <= max + 1e-9) return label;
  return ">2d";
}

/** Market data older than this (minutes since the digested hour ended) is stale. */
export const STALE_DATA_MIN = 120;

/** Data age in minutes: a digest covers an hour and is published after it ends. */
export const dataAgeMin = (latest: number, nowMs = Date.now()) =>
  Math.max(0, Math.round((nowMs / 1000 - (latest + 3600)) / 60));

/** Reasons to check the live ratio before posting: stale data, or a market whose current price
 *  (last 3 traded hours) moved more than half the margin from its 24h median, so fill stats
 *  over the 24h mix two price levels. Empty when neither applies. */
export function liveCheckReasons(ladders: (Ladder | undefined)[], marginPct: number, ageMin: number): string[] {
  const out: string[] = [];
  if (ageMin > STALE_DATA_MIN) out.push(`market data is ${fmtHours(ageMin / 60)} old`);
  let worst = 0;
  for (const l of ladders)
    if (l && l.anchor > 0 && l.anchor_window > 0) {
      const m = Math.log(l.anchor / l.anchor_window);
      if (Math.abs(m) > Math.abs(worst)) worst = m;
    }
  if (Math.abs(worst) > Math.log1p(Math.max(marginPct, 0) / 200))
    out.push(`the price moved ${(Math.expm1(worst) * 100).toFixed(1)}% in the last few hours`);
  return out;
}

/** Small "check live ratio first" badge, only when there is a reason. */
export function LiveCheck({ reasons }: { reasons: string[] }) {
  if (!reasons.length) return null;
  return (
    <span
      className="badge"
      title={`Check the price in game before posting:\n${reasons.map((r) => r[0].toUpperCase() + r.slice(1)).join("\n")}`}
    >
      check live ratio first
    </span>
  );
}

/** Smallest order the engine is run with, in Divine (an early-league order of a few Exalted). */
const MIN_ORDER_DIV = 0.02;

/** The order size as entered: in Divine, Exalted or Chaos Orbs (pref "flips.orderUnit" 0 / 1 / 2,
 *  amounts "flips.orderDiv" / "flips.orderEx" / "flips.orderChaos"). In a league's first days a
 *  Divine is most of a wallet (45–85 Ex in Forbidden Rites' first two days), so sizes are entered
 *  in Exalted or Chaos there. */
export interface OrderEntry {
  unit: number;
  div: number;
  ex: number;
  chaos: number;
  /** Divine value of one Exalted / Chaos Orb (0 when unknown: that unit then falls back to `div`). */
  exDiv: number;
  chaosDiv: number;
  setUnit: (v: number) => void;
  setDiv: (v: number) => void;
  setEx: (v: number) => void;
  setChaos: (v: number) => void;
}
/** The entry's unit if it can be converted (its currency has a value), else Divine (0). */
const orderUnitOf = (o: Pick<OrderEntry, "unit" | "exDiv" | "chaosDiv">) =>
  o.unit === 1 && o.exDiv > 0 ? 1 : o.unit === 2 && o.chaosDiv > 0 ? 2 : 0;
/** The order size the engine uses, in Divine. */
export const orderDivOf = (o: Pick<OrderEntry, "unit" | "div" | "ex" | "chaos" | "exDiv" | "chaosDiv">) => {
  const u = orderUnitOf(o);
  return Math.max(u === 1 ? o.ex * o.exDiv : u === 2 ? o.chaos * o.chaosDiv : o.div, MIN_ORDER_DIV);
};

export function OrderSize({ o }: { o: OrderEntry }) {
  const u = orderUnitOf(o);
  const d = orderDivOf(o);
  const value = u === 1 ? o.ex : u === 2 ? o.chaos : o.div;
  const set = u === 1 ? o.setEx : u === 2 ? o.setChaos : o.setDiv;
  return (
    <label
      className="numin"
      title="How much goes into one order, in Divine, Exalted or Chaos Orbs (converted at the current 24h value). Fractions of a Divine work"
    >
      Order size
      <input
        type="number"
        min={u === 0 ? 0.1 : 1}
        step={u === 0 ? (o.div < 5 ? 0.5 : 5) : 10}
        value={value}
        onChange={(e) => set(Number(e.target.value) || 0)}
      />
      <select value={u} onChange={(e) => o.setUnit(Number(e.target.value))}>
        <option value={0}>div</option>
        <option value={1} disabled={!(o.exDiv > 0)}>
          ex
        </option>
        <option value={2} disabled={!(o.chaosDiv > 0)}>
          chaos
        </option>
      </select>
      {u !== 0 && <span className="muted small">≈ {d >= 10 ? d.toFixed(0) : d.toFixed(2)} div</span>}
    </label>
  );
}

/** How often a flip's round trip completes at the shown div/h (div/h ÷ profit per round trip):
 *  several an hour while playing, one per time away at most. */
export function tripsNote(tripsH: number) {
  if (!(tripsH > 0) || !Number.isFinite(tripsH)) return "no round trips expected";
  return tripsH >= 1
    ? `about ${tripsH >= 10 ? tripsH.toFixed(0) : tripsH.toFixed(1)} round trips an hour`
    : `about one round trip per ${fmtWait(1 / tripsH)}`;
}

/** Tooltip for a calibrated number: the model's own figure (see `CalNote`). */
export const modelTip = (raw: string, what?: string) =>
  `${what ? what + ". " : ""}Backtested estimate; the model's own figure: ${raw}`;
const x2 = (f: number) => `×${f.toFixed(2)}`;

/** The one explanation of calibrated numbers, in each view's help text. */
export function CalNote({ settings, loops = false }: { settings: Settings; loops?: boolean }) {
  const CALIBRATION = activeCalibration();
  const f = (g: readonly (readonly number[])[]) => x2(factorAt(g, settings.orderDiv, settings.checkH));
  const scale = loops
    ? `div/h ${f(CALIBRATION.loopDivH)}, fill times ${f(CALIBRATION.fill)}`
    : `div/h ${f(CALIBRATION.flipDivH)}, fill times ${f(CALIBRATION.fill)}, round trips ${f(CALIBRATION.flipTrip)}`;
  return (
    <span
      title={`Profit per ${loops ? "cycle" : "round trip"} and gold aren't scaled: they follow from the prices you post.`}
    >
      Div/h and times are <b>backtested estimates</b>: the model's figures scaled by what its picks delivered over{" "}
      {calSource()} (at your settings {scale}). Hover a number for the model's own figure.
    </span>
  );
}
