import { useCallback, useEffect, useMemo, useState } from "react";
import { fmtCompact, fmtPrice } from "../../lib/format";
import { prefs } from "../../lib/prefs";
import type { Spreads as SpreadsData, LoopRow, RangeRow } from "../../api/spreads";
import {
  AltChips,
  CalNote,
  CategorySelect,
  CheckSelect,
  checkMode,
  HiddenNote,
  HideBtn,
  LiveCheck,
  NotSuggested,
  PinBtn,
  OrderSize,
  type OrderEntry,
  alternatives,
  dataAgeMin,
  divPerMGold,
  GoldStat,
  goldSortKey,
  fmtWait,
  tripsNote,
  liveCheckReasons,
  modelTip,
  rangeKey,
  stepNote,
  trendRisk,
  useHidden,
  usePinned,
  useStored,
  type AltMode,
  type LoopChoices,
  type RangeChoices,
  FeeUnknownNote,
} from "./spreadsShared";
import { LOOP_HELD, SimpleLoops } from "./SimpleLoops";
import { calFlip, calLoop } from "./calibration";
import { scaleOrder, type LoopStrategy, type RangeStrategy, type Settings } from "./strategy";
import { MIN_HELD_SHARE } from "./strategy";
import { Help } from "../../components/Help";

/** Built-in bars a market must clear to be suggested. */
const RULES = {
  minHeldShare: MIN_HELD_SHARE, // tuned by scripts/backtest
  goldHeavyDivPerM: 20, // div profit per 1M gold below this → "Gold-heavy"
  thinDepthOrders: 5,
  maxCards: 12,
};

const SORTS = ["Most div per hour", "Most div per round trip", "Fastest round trip", "Most div per 1M gold"];

type Choices = { steady: { all: RangeStrategy[] } | null };

function usePrefState(key: string, fallback: number) {
  const [v, setV] = useState(() => prefs.get(key, fallback));
  useEffect(() => prefs.set(key, v), [key, v]);
  return [v, setV] as const;
}

interface SimpleProps {
  /** 0 flips, 1 loops (Spreads tab's sub-navigation; pref "flips.simple.view"). */
  view: 0 | 1;
  data: SpreadsData;
  name: (id: number) => string;
  settings: Settings;
  rangeChoices: RangeChoices;
  loopChoices: LoopChoices;
  order: OrderEntry;
  checkMin: number;
  setCheckMin: (v: number) => void;
  minDivPerMGold: number;
  setMinDivPerMGold: (v: number) => void;
  selected: string | null;
  onSelect: (r: RangeRow) => void;
  onSelectLoop: (l: LoopRow) => void;
  /** The strategy the selected card currently shows (null if it isn't on screen), so the
   *  detail panel describes the same orders. */
  onShown: (key: string | null, s: RangeStrategy | LoopStrategy | null) => void;
}

interface Pick {
  r: RangeRow;
  s: RangeStrategy;
  faster?: RangeStrategy;
  wider?: RangeStrategy;
  /** Pinned cards: why the filters would leave it out. */
  why?: string[];
}

export function SimpleSpreads(p: SimpleProps) {
  const { data, name, settings } = p;
  const [sortIdx, setSortIdx] = usePrefState("flips.simple.sort", 0);
  const view = p.view;
  const [loopHeldIdx, setLoopHeldIdx] = usePrefState("flips.simple.loopHeld", 0);
  const loopMinHeld = (LOOP_HELD[loopHeldIdx] ?? LOOP_HELD[0]).min;
  const [catPref, setCategory] = useStored("flips.simple.category", "");
  const category = data.categories.includes(catPref) ? catPref : "";
  const { hidden, hide, showAll } = useHidden("flips.simple.hidden");
  const { pinned, toggle: togglePin, unpinAll } = usePinned("flips.simple.pinned");
  const [altMode, setAltMode] = useState<Record<string, AltMode>>({});
  // Sort on what the cards show: the backtested div/h and round trip (flips) / loop cycle.
  // `settings` is rebuilt every render, so depend on its fields. (No round-trip filter: div/h
  // already contains the time, and playing / away is the setting that changes what a slow trade earns.)
  const { orderDiv, checkH } = settings;
  const cal = useMemo(() => ({ orderDiv, checkH, minDivPerMGold: 0 }), [orderDiv, checkH]);
  const sortKey = useCallback(
    (s: RangeStrategy) =>
      sortIdx === 1
        ? s.netPerTripDiv
        : sortIdx === 2
          ? -calFlip(s, cal).roundTripH
          : sortIdx === 3
            ? goldSortKey(s)
            : calFlip(s, cal).divH,
    [sortIdx, cal],
  );
  const loopSortKey = useCallback(
    (s: LoopStrategy) =>
      sortIdx === 1
        ? s.netPerTripDiv
        : sortIdx === 2
          ? -calLoop(s, cal).cycleH
          : sortIdx === 3
            ? goldSortKey(s)
            : calLoop(s, cal).divH,
    [sortIdx, cal],
  );
  const reliable = (r: RangeRow) => r.days_total > 0 && r.days_held / r.days_total >= RULES.minHeldShare;

  const { pins, stubs, steady, passing, hiddenSteady } = useMemo(() => {
    const steady: Pick[] = [];
    const pins: Pick[] = [];
    const seen = new Set<string>(); // pinned markets that have an option to show
    let hiddenSteady = 0;
    for (const r of data.ranges) {
      const key = rangeKey(r);
      const c = p.rangeChoices.get(key);
      // Pinned markets are always shown and leave the list.
      if (pinned.has(key)) {
        const x = c && pinnedPick(r, c);
        if (x) {
          pins.push(x);
          seen.add(key);
        }
        continue;
      }
      if (!reliable(r) || (category && !r.categories.includes(category))) continue;
      if (!c) continue;
      // Best steady strategy by the chosen sort.
      const st = [...(c.steady?.all ?? [])].sort((x, y) => sortKey(y) - sortKey(x));
      if (!st.length || trendRisk(r, st[0].marginPct)) continue;
      if (hidden.has(key)) {
        hiddenSteady++;
        continue;
      }
      const alts = alternatives(
        st[0],
        st.filter((x) => !trendRisk(r, x.marginPct)),
        (x) => calFlip(x, cal).roundTripH,
      );
      steady.push({ r, s: st[0], ...alts });
    }
    const passing = steady.length;
    steady.sort((x, y) => sortKey(y.s) - sortKey(x.s));
    pins.sort((x, y) => sortKey(y.s) - sortKey(x.s));
    return {
      pins,
      stubs: [...pinned].filter((k) => !seen.has(k)),
      steady: steady.slice(0, RULES.maxCards),
      passing,
      hiddenSteady,
    };

    /** The option a pinned market's card shows: the steady pick as the lists would choose it
     *  (none: a stub), plus the bars the Simple view would leave it out for. */
    function pinnedPick(r: RangeRow, c: Choices): Pick | null {
      const why: string[] = [];
      if (category && !r.categories.includes(category)) why.push(`not in ${category}`);
      if (!reliable(r)) why.push(`spread held on ${r.days_held} of ${r.days_total} days`);
      const pool = [...(c.steady?.all ?? [])].sort((x, y) => sortKey(y) - sortKey(x));
      if (!pool.length) return null;
      if (trendRisk(r, pool[0].marginPct)) why.push("trend risk");
      const alts = alternatives(
        pool[0],
        pool.filter((x) => !trendRisk(r, x.marginPct)),
        (x) => calFlip(x, cal).roundTripH,
      );
      return { r, s: pool[0], ...alts, why };
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, p.rangeChoices, sortKey, cal, category, hidden, pinned]);

  const ageMin = dataAgeMin(data.latest);

  // The strategy each card shows (suggested, or the faster/wider one clicked), for the panel.
  const shownFor = (x: Pick) => {
    const want = altMode[rangeKey(x.r)];
    return want === "faster" && x.faster ? x.faster : want === "wider" && x.wider ? x.wider : x.s;
  };
  const sel = p.selected;
  const shownSel = useMemo(() => {
    // Loops report their own selection (SimpleLoops).
    if (!sel || view === 1 || sel.split("-").length !== 2) return undefined;
    const x = pins.find((x) => rangeKey(x.r) === sel) ?? steady.find((x) => rangeKey(x.r) === sel);
    return x ? shownFor(x) : null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sel, view, pins, steady, altMode]);
  const { onShown } = p;
  useEffect(() => {
    // undefined: the selection is a loop (SimpleLoops reports it) or nothing is selected.
    if (shownSel !== undefined) onShown(sel, shownSel);
  }, [sel, shownSel, onShown]);

  const pos = (improved: boolean) =>
    improved ? (
      <span className="pos better" title="One step better than the crowd: first in line">
        undercut
      </span>
    ) : (
      <span className="pos crowd" title="At the crowd's price: you wait behind what's already listed">
        crowd price
      </span>
    );

  const card = ({ r, s: pick, faster, wider, why }: Pick) => {
    const key = rangeKey(r);
    const isPinned = pinned.has(key);
    // The card shows the suggested strategy, or the faster/wider alternative the user clicked.
    const want = altMode[key];
    const mode: AltMode = want === "faster" && faster ? "faster" : want === "wider" && wider ? "wider" : "";
    const s = mode === "faster" ? faster! : mode === "wider" ? wider! : pick;
    const c = calFlip(s, settings);
    const live = liveCheckReasons([data.ladders[key]], s.marginPct, ageMin);
    const lad = data.ladders[rangeKey(r)];
    const pricey = lad.pricey;
    const cheap = lad.cheap;
    const pv = data.value_div[pricey] ?? 0;
    const buy = scaleOrder(s.bid, pv, settings.orderDiv);
    const sell = scaleOrder(s.ask, pv, settings.orderDiv);
    const effPerM = divPerMGold(s);
    const thin = r.depth_div < settings.orderDiv * RULES.thinDepthOrders;
    return (
      <div
        key={key}
        className={"card" + (isPinned ? " pinned" : "") + (p.selected === key ? " sel" : "")}
        onClick={() => p.onSelect(r)}
      >
        <div className="card-head">
          <b>
            {name(pricey)} ↔ {name(cheap)}
          </b>
          <span className="card-meta">
            <span className="muted small">{r.categories.join(", ")}</span>
            <PinBtn what="market" on={isPinned} onToggle={() => togglePin(key)} />
            {!isPinned && <HideBtn what="market" onHide={() => hide(key)} />}
          </span>
        </div>
        <div className="card-answer">
          <span
            className="card-rate"
            title={modelTip(
              `${s.netDivH.toFixed(1)} div/h`,
              `Picked for ${checkMode(settings.checkH).phrase}: ${tripsNote(c.divH / s.netPerTripDiv)}`,
            )}
          >
            {c.divH.toFixed(1)}
            <small> div/h</small>
          </span>
          <span className="card-sub">
            <b className="up">+{fmtPrice(s.netPerTripDiv)} div</b> per round trip ({s.marginPct.toFixed(1)}%) ·{" "}
            <span title={modelTip(fmtWait(s.roundTripH), "Both orders up at once: the slower one sets the pace")}>
              round trip <b>{fmtWait(c.roundTripH)}</b>
            </span>
          </span>
        </div>
        <div className="orders">
          <div>
            <span className="tag buy">Buy</span> I have{" "}
            <b>
              {buy.cheap.toLocaleString()} {name(cheap)}
            </b>
            , I want{" "}
            <b>
              {buy.pricey.toLocaleString()} {name(pricey)}
            </b>{" "}
            {pos(s.bid.improved)}{" "}
            <span className="facts muted small">
              <span title={modelTip(fmtWait(s.bidFill.fillH))}>fills {fmtWait(c.bidFillH)}</span>
              {stepNote(s.bid, true)}
            </span>
          </div>
          <div>
            <span className="tag sell">Sell</span> I have{" "}
            <b>
              {sell.pricey.toLocaleString()} {name(pricey)}
            </b>
            , I want{" "}
            <b>
              {sell.cheap.toLocaleString()} {name(cheap)}
            </b>{" "}
            {pos(s.ask.improved)}{" "}
            <span className="facts muted small">
              <span title={modelTip(fmtWait(s.askFill.fillH))}>fills {fmtWait(c.askFillH)}</span>
              {stepNote(s.ask, false)}
            </span>
          </div>
        </div>
        <div className="card-foot">
          <GoldStat s={s} per="trip" />
        </div>
        <AltChips
          s={pick}
          faster={faster}
          wider={wider}
          mode={mode}
          setMode={(m) => setAltMode((a) => ({ ...a, [key]: m }))}
          label={(x) => {
            const cx = calFlip(x, settings);
            return `${x.marginPct.toFixed(1)}% in ${fmtWait(cx.roundTripH)} (${cx.divH.toFixed(1)} div/h)`;
          }}
          tip={(x) => modelTip(`${fmtWait(x.roundTripH)}, ${x.netDivH.toFixed(1)} div/h`)}
        />
        <div className="badges">
          {why && <NotSuggested reasons={why} />}
          {r.days_total >= 3 && r.days_held >= r.days_total - 1 && (
            <span className="badge good" title={`Spread held on ${r.days_held} of ${r.days_total} days`}>
              Reliable
            </span>
          )}
          {effPerM < RULES.goldHeavyDivPerM && (
            <span className="badge warn" title={`${effPerM.toFixed(1)} div per 1M gold`}>
              Gold-heavy
            </span>
          )}
          {thin && (
            <span className="badge warn" title={`Only ~${fmtCompact(r.depth_div)} div listed on the thinner side`}>
              Thin market
            </span>
          )}
          {s.orderValueDiv > settings.orderDiv * 1.25 && (
            <span className="badge warn">Min order ≈ {fmtCompact(s.orderValueDiv)} div</span>
          )}
          <LiveCheck reasons={live} />
        </div>
      </div>
    );
  };

  const pinnedSection = (list: Pick[], stubList: string[]) =>
    (list.length > 0 || stubList.length > 0) && (
      <>
        <h3 className="simple-title">
          Pinned{" "}
          <span className="muted small">
            ({list.length + stubList.length}; shown whatever the filters, by your sort)
          </span>{" "}
          <button className="linkbtn" onClick={unpinAll} title="Unpin every market in this view">
            unpin all
          </button>
        </h3>
        <div className="cards">
          {list.map((x) => card(x))}
          {stubList.map((k) => {
            const [a, b] = k.split("-").map(Number);
            const inData = data.ranges.some((r) => rangeKey(r) === k);
            return (
              <div key={k} className="card pinned stub">
                <div className="card-head">
                  <b>
                    {name(a)} ↔ {name(b)}
                  </b>
                  <span className="card-meta">
                    <PinBtn what="market" on onToggle={() => togglePin(k)} />
                  </span>
                </div>
                <div className="muted small">
                  {!inData
                    ? "Not among this league's spreads right now."
                    : "No steady orders pay at these settings (order size, playing / away, gold filter)."}
                </div>
              </div>
            );
          })}
        </div>
      </>
    );

  return (
    <div className="simple">
      <div className="simple-settings">
        <CategorySelect categories={data.categories} value={category} onChange={setCategory} />
        <OrderSize o={p.order} />
        <CheckSelect value={p.checkMin} onChange={p.setCheckMin} />
        <label
          className="numin"
          title="Hide trades that earn less than this many Divine per 1M gold spent on fees. 0 shows everything"
        >
          At least
          <input
            type="number"
            min={0}
            step={5}
            value={p.minDivPerMGold}
            onChange={(e) => p.setMinDivPerMGold(Number(e.target.value) || 0)}
          />
          div per 1M gold
        </label>
        {view === 1 && (
          <label
            className="numin"
            title="Only routes that paid in at least this share of past 6-hour windows (taking every leg instantly). Routes with a posted leg are hidden when on."
          >
            Paid before
            <select value={loopHeldIdx} onChange={(e) => setLoopHeldIdx(Number(e.target.value))}>
              {LOOP_HELD.map((o, i) => (
                <option key={i} value={i}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="numin">
          Sort
          <select value={sortIdx} onChange={(e) => setSortIdx(Number(e.target.value))}>
            {SORTS.map((o, i) => (
              <option key={i} value={i}>
                {o}
              </option>
            ))}
          </select>
        </label>
      </div>

      {view === 0 && (
        <>
          <Help id="flips" className="simple-help">
            For each market this picks the two prices to post that earn the most per hour for your order size, playing
            (each order re-posted when it fills) or away (each side fills at most once before you are back). One step
            better than the crowd ("undercut") puts you first in line; at the crowd's price you wait behind everything
            already listed. Post both orders and keep the difference each time both have filled. Times come from hourly
            data, shown in ranges. Click a card for every option. <CalNote settings={settings} />
          </Help>
          <FeeUnknownNote names={data.fee_unknown} />
          {data.league_age_h != null && data.league_age_h < 30 && (
            <p
              className="muted small simple-help"
              title={`Markets are read over the last ${data.window_h} h instead of 24 until a day of history exists.`}
            >
              New league ({data.league_age_h} h old): prices move fast, so check the price in game before posting.
            </p>
          )}
          {pinnedSection(pins, stubs)}
          <h3 className="simple-title">
            Steady spreads{" "}
            <span className="muted small">
              ({steady.length} of {passing}; both prices reached in at least half the hours, spread held on{" "}
              {Math.round(RULES.minHeldShare * 100)}%+ of days, no trend risk)
            </span>{" "}
            <HiddenNote n={hiddenSteady} onShowAll={showAll} />
          </h3>
          {steady.length === 0 && (
            <div className="empty">
              {hiddenSteady
                ? `Every steady spread that pays here is hidden: "show all" above brings them back.`
                : data.league_age_h != null && data.league_age_h < 24
                  ? `This league is ${data.league_age_h} h old. A market needs 4 traded hours before it can be read (the last league's first spreads showed at hour 4, about 25 by hour 6), and the list fills in over the first day. Nothing passes yet at this order size and playing / away setting.`
                  : `Nothing pays${category ? ` in ${category}` : ""} at these settings. Try another order size or playing / away${category ? ", or All categories" : ""}.`}
            </div>
          )}
          <div className="cards">{steady.map((x) => card(x))}</div>
        </>
      )}

      {view === 1 && (
        <SimpleLoops
          data={data}
          name={name}
          settings={settings}
          loopChoices={p.loopChoices}
          sortKey={loopSortKey}
          minHeld={loopMinHeld}
          category={category}
          selected={p.selected}
          onSelectLoop={p.onSelectLoop}
          onShown={p.onShown}
          ageMin={ageMin}
        />
      )}
    </div>
  );
}
