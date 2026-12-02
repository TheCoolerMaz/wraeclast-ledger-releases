import { useEffect, useMemo, useState } from "react";
import { fmtCompact, fmtPct, fmtPrice } from "../../lib/format";
import type { Spreads as SpreadsData, LoopRow } from "../../api/spreads";
import {
  AltChips,
  CalNote,
  HiddenNote,
  HideBtn,
  LiveCheck,
  NotSuggested,
  PinBtn,
  alternatives,
  divPerMGold,
  GoldStat,
  fmtWait,
  liveCheckReasons,
  loopKey,
  modelTip,
  stepNote,
  useHidden,
  usePinned,
  type AltMode,
  type LoopChoices,
  FeeUnknownNote,
} from "./spreadsShared";
import {
  loopEdge,
  type LegOption,
  type LoopEdge,
  type LoopStrategy,
  type RangeStrategy,
  type Settings,
} from "./strategy";
import { calLoop } from "./calibration";
import { Help } from "../../components/Help";

const RULES = { reliableShare: 0.7, thinDepthOrders: 5, goldHeavyDivPerM: 20, maxCards: 12 };

/** "Paid before" filter: share of earlier 6h windows where the loop paid with every leg taken
 *  instantly (the held badge). The top option is the Reliable badge's bar. */
export const LOOP_HELD = [
  { label: "Any", min: 0 },
  { label: "25%+ of past 6h", min: 0.25 },
  { label: "50%+ of past 6h", min: 0.5 },
  { label: `${RULES.reliableShare * 100}%+ (Reliable)`, min: RULES.reliableShare },
];

/** Share of earlier 6h windows the loop paid in at worst-case instant rates, or null when a leg
 *  can't be taken instantly (that history then says nothing). */
const heldShare = (l: LoopRow) =>
  l.instant.every(Boolean) && l.windows_active ? l.worst_windows_held / l.windows_active : null;

/** Quantity display: whole units when large, a few significant digits when small. */
const qty = (n: number) =>
  n >= 100 ? Math.round(n).toLocaleString() : n >= 10 ? n.toFixed(1) : n >= 1 ? n.toFixed(2) : n.toPrecision(2);

const signed = (x: number) => (x >= 0 ? "+" : "−") + Math.abs(x).toFixed(2);

/** One line: how much of a loop's profit is the markets disagreeing (every leg at its current
 *  price), and how much posting earns / taking costs on top (`loopEdge`). */
function EdgeLine({
  path,
  s,
  e,
  name,
}: {
  path: readonly number[];
  s: LoopStrategy;
  e: LoopEdge;
  name: (id: number) => string;
}) {
  const leg = (i: number) => `${name(path[i])} → ${name(path[(i + 1) % 3])}`;
  // The leg carrying most of the gap, when one does.
  const top = e.legs.reduce((b, l, i) => ((l.marketDiv ?? -Infinity) > (e.legs[b].marketDiv ?? -Infinity) ? i : b), 0);
  const topL = e.legs[top];
  const mostly = e.gapDiv > 0 && topL.marketDiv != null && topL.marketPct != null && topL.marketDiv >= 0.5 * e.gapDiv;
  const posted = s.legs.some((o) => o.mode === "post");
  const taken = s.legs.some((o) => o.mode === "instant");
  // One line on the card; the reasoning is the tooltip.
  // Only what differs per card (the leg holding the gap); the general sentence is short.
  const why =
    (mostly
      ? `Most of it: ${leg(top)} pays ${fmtPct(topL.marketPct!, 0, false)} more than the items are worth elsewhere.`
      : "The markets price these items differently.") +
    "\n\nPrice gap: what going round at today's prices gains." +
    (posted ? " Posting: what your posted orders earn over the market." : "") +
    (taken ? " Taking: what buying listed orders costs." : "");
  return (
    <div className="edge muted small" title={why}>
      <span className="facts">
        <span>Where it comes from:</span>
        <span>
          price gap <b className={e.gapDiv >= 0 ? "up" : "down"}>{signed(e.gapDiv)} div</b>
        </span>
        {posted && (
          <span>
            posting <b className="up">{signed(e.postDiv)}</b>
          </span>
        )}
        {taken && (
          <span>
            taking <b className="down">{signed(e.takeDiv)}</b>
          </span>
        )}
      </span>
    </div>
  );
}

type Choices = { steady: { all: LoopStrategy[] } | null };

interface Pick {
  l: LoopRow;
  s: LoopStrategy;
  faster?: LoopStrategy;
  wider?: LoopStrategy;
  /** Pinned cards: why the filters would leave it out. */
  why?: string[];
}

export function SimpleLoops(p: {
  data: SpreadsData;
  name: (id: number) => string;
  settings: Settings;
  loopChoices: LoopChoices;
  /** Round-trip filter and sort key, on the loop as shown (backtested cycle / div/h). */
  sortKey: (s: LoopStrategy) => number;
  /** "Paid before" filter (`LOOP_HELD` min; 0 = off). Loops without the history are left out
   *  when it is on. */
  minHeld: number;
  /** Exchange category filter ("" = all). */
  category: string;
  selected: string | null;
  onSelectLoop: (l: LoopRow) => void;
  onShown: (key: string | null, s: RangeStrategy | LoopStrategy | null) => void;
  /** Minutes since the newest digest's hour ended. */
  ageMin: number;
}) {
  const { data, name, settings, category } = p;
  const { hidden, hide, showAll } = useHidden("flips.simple.hiddenLoops");
  const { pinned, toggle: togglePin, unpinAll } = usePinned("flips.simple.pinnedLoops");
  const [altMode, setAltMode] = useState<Record<string, AltMode>>({});

  const { pins, stubs, steady, passing, hiddenAll } = useMemo(() => {
    const steady: Pick[] = [];
    const pins: Pick[] = [];
    const seen = new Set<string>(); // pinned loops that have an option to show
    let hiddenAll = 0; // hidden loops that would otherwise show
    for (const l of data.loops) {
      const key = loopKey(l);
      const c = p.loopChoices.get(key);
      // Pinned loops are always shown and leave the list.
      if (pinned.has(key)) {
        const x = c && pinnedPick(l, c);
        if (x) {
          pins.push(x);
          seen.add(key);
        }
        continue;
      }
      if (category && !l.categories.includes(category)) continue;
      if (p.minHeld > 0 && (heldShare(l) ?? -1) < p.minHeld) continue;
      if (!c) continue;
      const st = [...(c.steady?.all ?? [])].sort((x, y) => p.sortKey(y) - p.sortKey(x));
      if (!st.length) continue;
      if (hidden.has(key)) {
        hiddenAll++;
        continue;
      }
      steady.push({ l, s: st[0], ...alternatives(st[0], st, (x) => calLoop(x, settings).cycleH) });
    }
    const passing = steady.length;
    steady.sort((x, y) => p.sortKey(y.s) - p.sortKey(x.s));
    pins.sort((x, y) => p.sortKey(y.s) - p.sortKey(x.s));
    const stubs = [...pinned].filter((k) => !seen.has(k));
    return { pins, stubs, steady: steady.slice(0, RULES.maxCards), passing, hiddenAll };

    /** The option a pinned loop's card shows: the steady pick as the list would choose it (none:
     *  a stub), plus the filters the Simple view would leave it out for. */
    function pinnedPick(l: LoopRow, c: Choices): Pick | null {
      const why: string[] = [];
      if (category && !l.categories.includes(category)) why.push(`not in ${category}`);
      if (p.minHeld > 0 && (heldShare(l) ?? -1) < p.minHeld) why.push('below "Paid before"');
      const pool = [...(c.steady?.all ?? [])].sort((x, y) => p.sortKey(y) - p.sortKey(x));
      if (!pool.length) return null;
      return { l, s: pool[0], ...alternatives(pool[0], pool, (x) => calLoop(x, settings).cycleH), why };
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, p.loopChoices, p.sortKey, p.minHeld, category, hidden, pinned]);

  // The strategy the selected loop's card shows, for the detail panel.
  const sel = p.selected;
  const shownSel = useMemo(() => {
    // Markets report their own selection (SimpleSpreads).
    if (!sel || sel.split("-").length !== 3) return undefined;
    const st = pins.find((x) => loopKey(x.l) === sel) ?? steady.find((x) => loopKey(x.l) === sel);
    if (!st) return null;
    const want = altMode[sel];
    return want === "faster" && st.faster ? st.faster : want === "wider" && st.wider ? st.wider : st.s;
  }, [sel, pins, steady, altMode]);
  const { onShown } = p;
  useEffect(() => {
    if (shownSel !== undefined) onShown(sel, shownSel);
  }, [sel, shownSel, onShown]);

  const legLine = (l: LoopRow, i: number, leg: { give: number; get: number; o: LegOption }, calFillH: number) => {
    const from = name(l.path[i]);
    const to = name(l.path[(i + 1) % 3]);
    const { o } = leg;
    if (o.mode === "instant") {
      return (
        <>
          {/* "Take" means instant; it goes first, since after the amounts it wraps onto a line of its own */}
          <span className="tag instant" title="Instant: takes listed orders now, at the bad end of the recent range">
            Take
          </span>{" "}
          give{" "}
          <b>
            ≈{qty(leg.give)} {from}
          </b>
          , get{" "}
          <b>
            ≈{qty(leg.get)} {to}
          </b>
        </>
      );
    }
    const lv = o.level!;
    return (
      <>
        <span className="tag buy">Post</span> I have{" "}
        <b>
          {leg.give.toLocaleString()} {from}
        </b>
        , I want{" "}
        <b>
          {leg.get.toLocaleString()} {to}
        </b>{" "}
        <span className={"pos " + (lv.improved ? "better" : "crowd")}>{lv.improved ? "undercut" : "crowd price"}</span>{" "}
        <span className="facts muted small">
          <span title={modelTip(fmtWait(o.fillH))}>fills {fmtWait(calFillH)}</span>
          <span>hit {Math.round(o.reach * 100)}% of hours</span>
          {stepNote(lv, o.side === "bid")}
        </span>
      </>
    );
  };

  const card = ({ l, s: pick, faster, wider, why }: Pick) => {
    const key = loopKey(l);
    const isPinned = pinned.has(key);
    // The card shows the suggested strategy, or the faster/wider alternative the user clicked.
    const want = altMode[key];
    const mode: AltMode = want === "faster" && faster ? "faster" : want === "wider" && wider ? "wider" : "";
    const s = mode === "faster" ? faster! : mode === "wider" ? wider! : pick;
    const c = calLoop(s, settings);
    const v0 = data.value_div[l.path[0]] ?? 0;
    // The engine's whole-unit orders per leg (`loopOrders`); the profit counts the part that goes
    // all the way round (`startUnits`), which is what the flow line shows.
    const orders = s.orders.map((x, i) => ({ ...x, o: s.legs[i] }));
    const start = s.startUnits;
    const end = start * (1 + s.gainPct / 100);
    let rate = 1;
    const uneven = s.legs.some((o, i) => {
      const off = start > 0 && Math.abs(orders[i].give / rate / start - 1) > 0.05;
      rate *= o.rate;
      return off;
    });
    const effPerM = divPerMGold(s);
    const edge = loopEdge(l.path, s, data.value_div);
    // The held history assumes every leg taken instantly: it says nothing about a loop with a
    // leg that can't be (as in the detail panel), so no Reliable badge then. (No "held N/M" badge
    // below the Reliable bar: it says nothing about where the gain is.)
    const heldS = heldShare(l);
    const spike = l.median_gain_pct != null && l.gain_pct > 2 * Math.max(l.median_gain_pct, 0.1);
    const posted = s.legs.filter((o) => o.mode === "post").length;
    const legLadders = [0, 1, 2].map((i) => {
      const [x, y] = [l.path[i], l.path[(i + 1) % 3]];
      return data.ladders[`${Math.min(x, y)}-${Math.max(x, y)}`];
    });
    const live = [
      ...(s.legs.some((o) => o.mode === "instant") ? ["an instant leg's price is at least an hour old"] : []),
      ...liveCheckReasons(legLadders, s.gainPct, p.ageMin),
    ];
    return (
      <div
        key={key}
        className={"card loop" + (isPinned ? " pinned" : "") + (p.selected === key ? " sel" : "")}
        onClick={() => p.onSelectLoop(l)}
      >
        <div className="card-head">
          <b>
            {name(l.path[0])} → {name(l.path[1])} → {name(l.path[2])} → {name(l.path[0])}
          </b>
          <span className="card-meta">
            <span className="muted small">{l.categories.join(", ")}</span>
            <PinBtn what="route" on={isPinned} onToggle={() => togglePin(key)} />
            {!isPinned && <HideBtn what="route" onHide={() => hide(key)} />}
          </span>
        </div>
        <div className="card-answer">
          <span className="card-rate" title={modelTip(`${s.netDivH.toFixed(1)} div/h`)}>
            {c.divH.toFixed(1)}
            <small> div/h</small>
          </span>
          <span className="card-sub">
            <b className="up">+{fmtPrice(s.netPerTripDiv)} div</b> per cycle ({fmtPct(s.gainPct, 1)}) ·{" "}
            <span
              title={
                posted
                  ? modelTip(fmtWait(s.cycleH), "Posted legs run one after another; each takes whole check intervals")
                  : "All instant: once per check"
              }
            >
              a cycle takes <b>{fmtWait(c.cycleH)}</b>
            </span>
          </span>
        </div>
        <div className="flow muted small">
          Start with{" "}
          <b>
            {qty(start)} {name(l.path[0])}
          </b>{" "}
          (≈{fmtPrice(start * v0)} div) → end with{" "}
          <b>
            {qty(end)} {name(l.path[0])}
          </b>{" "}
          (≈{fmtPrice(end * v0)} div)
          {uneven && (
            <span title="Orders are whole units, so a little is left over between legs. The profit counts only what goes all the way round.">
              {" "}
              · orders round to whole units
            </span>
          )}
        </div>
        <ol className="loop-legs">
          {orders.map((leg, i) => (
            <li key={i}>{legLine(l, i, leg, c.legFillH[i])}</li>
          ))}
        </ol>
        <div className="card-foot">
          <GoldStat s={s} per="cycle" />
        </div>
        <EdgeLine path={l.path} s={s} e={edge} name={name} />
        <AltChips
          s={pick}
          faster={faster}
          wider={wider}
          mode={mode}
          setMode={(m) => setAltMode((a) => ({ ...a, [key]: m }))}
          label={(x) => {
            const cx = calLoop(x, settings);
            return `${fmtPct(x.gainPct, 1)} in ${fmtWait(cx.cycleH)} (${cx.divH.toFixed(1)} div/h)`;
          }}
          tip={(x) => modelTip(`${fmtWait(x.cycleH)}, ${x.netDivH.toFixed(1)} div/h`)}
        />
        <div className="badges">
          {why && <NotSuggested reasons={why} />}
          {s.largestLegDiv > settings.orderDiv * 1.25 && (
            <span
              className="badge warn"
              title="Orders trade whole units at a fixed ratio, so one step of this route is bigger than your order size"
            >
              Largest step ≈ {fmtCompact(s.largestLegDiv)} div
            </span>
          )}
          {heldS != null && heldS >= RULES.reliableShare && (
            <span
              className="badge good"
              title={`Paid even with every leg taken instantly in ${l.worst_windows_held} of ${l.windows_active} earlier 6h windows`}
            >
              Reliable
            </span>
          )}
          {spike && (
            <span
              className="badge warn"
              title={`Average-rate gain now ${fmtPct(l.gain_pct, 1)} vs usual ${fmtPct(l.median_gain_pct, 1)}`}
            >
              Spike: likely temporary
            </span>
          )}
          {l.depth_div < settings.orderDiv * RULES.thinDepthOrders && (
            <span className="badge warn" title={`Only ~${fmtCompact(l.depth_div)} div listed on the thinnest leg`}>
              Thin market
            </span>
          )}
          {effPerM < RULES.goldHeavyDivPerM && (
            <span className="badge warn" title={`${effPerM.toFixed(1)} div per 1M gold`}>
              Gold-heavy
            </span>
          )}
          <LiveCheck reasons={live} />
        </div>
      </div>
    );
  };

  return (
    <>
      <Help id="loops" className="simple-help">
        Three trades that end where they started with more. Each leg is either taken instantly (listed orders, at the
        bad end of the recent range) or posted as an order, whichever earns most per hour for your settings; posted legs
        run one after another. Amounts are for your order size. <CalNote settings={settings} loops />
      </Help>
      <FeeUnknownNote names={data.fee_unknown} />
      {(pins.length > 0 || stubs.length > 0) && (
        <>
          <h3 className="simple-title">
            Pinned routes{" "}
            <span className="muted small">
              ({pins.length + stubs.length}; shown whatever the filters, by your sort)
            </span>{" "}
            <button className="linkbtn" onClick={unpinAll} title="Unpin every route in this view">
              unpin all
            </button>
          </h3>
          <div className="cards">
            {pins.map((x) => card(x))}
            {stubs.map((k) => {
              const path = k.split("-").map(Number);
              const inData = data.loops.some((l) => loopKey(l) === k);
              return (
                <div key={k} className="card loop pinned stub">
                  <div className="card-head">
                    <b>{[...path, path[0]].map(name).join(" → ")}</b>
                    <span className="card-meta">
                      <PinBtn what="route" on onToggle={() => togglePin(k)} />
                    </span>
                  </div>
                  <div className="muted small">
                    {!inData
                      ? "Not among this league's arbitrage routes right now."
                      : "No steady way round pays at these settings (order size, playing / away, gold filter)."}
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}
      <h3 className="simple-title">
        Arbitrage routes{" "}
        <span className="muted small">
          ({steady.length < passing ? `top ${steady.length} of ${passing}` : passing} pay at your settings)
        </span>{" "}
        <HiddenNote n={hiddenAll} onShowAll={showAll} />
      </h3>
      {steady.length === 0 && (
        <div className="empty">
          {hiddenAll
            ? `Every route that pays here is hidden: "show all" above brings them back.`
            : `No arbitrage route pays${category ? ` in ${category}` : ""} at these settings. Try another order size or playing / away${p.minHeld > 0 ? `, a lower "Paid before"` : ""}${category ? ", or All categories" : ""}.`}
        </div>
      )}
      <div className="cards">{steady.map((x) => card(x))}</div>
    </>
  );
}
