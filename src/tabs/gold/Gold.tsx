import { useEffect, useMemo, useState } from "react";
import { api } from "../../api";
import { fmtCompact, fmtPrice } from "../../lib/format";
import { prefs } from "../../lib/prefs";
import type { GoldRow } from "../../api/market";
import {
  calcGold,
  OMEN_DIST,
  OMEN_MAX,
  OMEN_MEAN,
  omenCost,
  VENDOR_SHARE,
  type GoldCalc,
  type GoldSettings,
  type OmenCost,
} from "./goldModel";
import { useSort } from "../../components/useSort";
import { buyGold, priceAt, type MarketQuote, type Priced } from "../evs/reforgeModel";
import { Help } from "../../components/Help";

/** Same liquidity bar as the Market tab: thin markets' values are mostly noise. */
const MIN_LIQUID_HOURS = 12;
type Key =
  | "name"
  | "divPerM"
  | "how"
  | "plainPerM"
  | "instantPerM"
  | "mGold24h"
  | "value_div"
  | "vendor_gold"
  | "gold_fee"
  | "stack_size"
  | "hours_traded_24h";
type Row = GoldRow &
  GoldCalc & {
    keepFrom: number | null;
    omensPerSale: number | null;
    plainPerM: number | null;
    /** The cheapest instant buy across its Divine / Exalted / Chaos markets (null: no market qualifies), and
     *  1M gold's cost bought there (the valuation can be ~40% under any instant buy). */
    instant: Priced | null;
    instantPerM: number | null;
  };
const LOWEST = OMEN_DIST[0][0];

/** Divine per 1M gold from gold per Divine (null: it loses gold). */
const perM = (perDiv: number) => (perDiv > 0 ? 1e6 / perDiv : null);
const fmtDivM = (d: number | null) => (d == null ? "loses gold" : fmtPrice(d));
/** A Divine price as the exchange shows it: items per Divine, or Divine per item above 1 div. */
const fmtRatio = (div: number) =>
  div <= 0 ? "–" : div <= 1 ? `${fmtPrice(1 / div)} : 1 div` : `1 : ${fmtPrice(div)} div`;
/** A keep threshold: the lowest outcome means every roll is kept. */
const fmtKeep = (m: number | null) => (m == null ? "–" : m <= LOWEST ? "any" : `≥ ${m}×`);
/** Short "how to sell it" for the table. */
const howShort = (r: Row) =>
  !r.usesOmen
    ? "plain"
    : `Omen${r.omenUnits > 1 ? ` on ${r.omenUnits}` : ""}, ${
        r.keepFrom != null && r.keepFrom > LOWEST
          ? `keep ${fmtKeep(r.keepFrom)} · ${r.omensPerSale!.toFixed(1)} Omens`
          : "keep any"
      }`;

export function Gold({ league, refreshKey }: { league: string; refreshKey: number }) {
  const [rows, setRows] = useState<GoldRow[]>([]);
  const [markets, setMarkets] = useState<Map<string, MarketQuote[]>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [category, setCategory] = useState("");
  const [liquidOnly, setLiquidOnly] = useState(true);
  const [hideLosing, setHideLosing] = useState(true);
  // Not `gold.vendorPct`, which may hold an unmeasured 100% default.
  const DEFAULT_PCT = VENDOR_SHARE * 100;
  const [vendorPct, setVendorPct] = useState(() => prefs.get("gold.vendorPct11", DEFAULT_PCT));
  const [useOmen, setUseOmen] = useState(() => prefs.get("gold.omen", 1) === 1);
  const [buyback, setBuyback] = useState(() => prefs.get("gold.buyback", 1) === 1);
  const [omenStack, setOmenStack] = useState(() => prefs.get("gold.omenStack", 1) === 1);
  useEffect(() => prefs.set("gold.vendorPct11", vendorPct), [vendorPct]);
  useEffect(() => prefs.set("gold.omen", useOmen ? 1 : 0), [useOmen]);
  useEffect(() => prefs.set("gold.buyback", buyback ? 1 : 0), [buyback]);
  useEffect(() => prefs.set("gold.omenStack", omenStack ? 1 : 0), [omenStack]);

  useEffect(() => {
    if (!league) return;
    let live = true;
    // A league switch or an error never leaves the previous league's rows up.
    api.gold(league).then(
      (r) => {
        if (!live) return;
        setRows(r);
        setError(null);
      },
      (e) => {
        if (!live) return;
        setRows([]);
        setError(String(e));
      },
    );
    api.currencyMarkets(league).then(
      (r) => live && setMarkets(new Map(r.map((x) => [x.name, x.markets]))),
      () => live && setMarkets(new Map()),
    );
    return () => {
      live = false;
    };
  }, [league, refreshKey]);
  useEffect(() => {
    setRows([]);
    setMarkets(new Map());
  }, [league]);

  const omen = useMemo(() => omenCost(rows), [rows]);
  const settings: GoldSettings = { vendorShare: vendorPct / 100, useOmen, buyback, omenStack };
  const calced: Row[] = useMemo(
    () =>
      rows
        // No exchange fee on record (item data older than the item): its cost can't be worked
        // out, and a missing fee is not a zero fee. Left out, counted in the note below.
        .filter((r) => r.value_div > 0 && r.gold_fee != null)
        .map((r) => {
          const c = calcGold(r, settings, omen);
          const ms = markets.get(r.name);
          const p = ms?.length
            ? priceAt(
                {
                  valueDiv: r.value_div,
                  fee: r.gold_fee,
                  hours: r.hours_traded_24h,
                  volDiv: 0,
                  changePct: null,
                  markets: ms,
                },
                "buy",
                "instant",
                0,
              )
            : null;
          const instant = p?.market ? p : null;
          const ic = instant
            ? calcGold({ ...r, value_div: instant.div, gold_fee: buyGold(instant, r.gold_fee) }, settings, omen)
            : null;
          return {
            ...r,
            ...c,
            keepFrom: c.omen?.keepFrom ?? null,
            omensPerSale: c.omen?.omensPerSale ?? null,
            plainPerM: perM(c.plainPerDiv),
            instant,
            instantPerM: ic ? perM(ic.perDiv) : null,
          };
        }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rows, markets, omen, vendorPct, useOmen, buyback, omenStack],
  );
  const filtered = useMemo(() => {
    const f = filter.trim().toLowerCase();
    return calced.filter(
      (x) =>
        (!f || x.name.toLowerCase().includes(f)) &&
        (!liquidOnly || x.hours_traded_24h >= MIN_LIQUID_HOURS) &&
        (!hideLosing || x.perDiv > 0) &&
        (!category || x.category === category),
    );
  }, [calced, filter, liquidOnly, hideLosing, category]);
  const categories = useMemo(
    () => [...new Set(rows.map((r) => r.category).filter((c): c is string => !!c))].sort(),
    [rows],
  );
  // Lower is better everywhere: the default sort puts the cheapest gold first, losing items last.
  const { sorted, th } = useSort<Row, Key>(filtered, "divPerM", (r, k) => {
    if (k === "divPerM") return Number.isFinite(r.divPerM) ? -r.divPerM : null;
    if (k === "plainPerM") return r.plainPerM == null ? null : -r.plainPerM;
    if (k === "instantPerM") return r.instantPerM == null ? null : -r.instantPerM;
    if (k === "how") return r.usesOmen ? r.omensPerSale : 0;
    return r[k];
  });
  const ranked = useMemo(() => filtered.filter((r) => r.perDiv > 0).sort((a, b) => b.perDiv - a.perDiv), [filtered]);
  const best = ranked[0];
  const noFee = useMemo(() => rows.filter((r) => r.value_div > 0 && r.gold_fee == null).length, [rows]);
  /** Omen columns only mean something when the Omen is on and priced. */
  const omenOn = useOmen && omen != null;

  return (
    <main className="gold">
      {best ? (
        <Headline best={best} next={ranked.slice(1, 4)} omen={omen} useOmen={useOmen} liquidOnly={liquidOnly} />
      ) : (
        rows.length > 0 && <div className="note warn">Nothing makes gold at these settings.</div>
      )}
      <div className="flip-controls gold-settings">
        <label
          className="numin"
          title={`Share of an item's gold value a vendor pays. ${DEFAULT_PCT}% measured in game.`}
        >
          Vendor pays
          <input
            type="number"
            min={1}
            max={100}
            step={1}
            value={vendorPct}
            onChange={(e) => setVendorPct(Math.max(1, Number(e.target.value) || DEFAULT_PCT))}
          />
          % of Cost
        </label>
        <span className="ctl-sep muted" title="Not measured; guesses you can change">
          Omen guesses
        </span>
        <label className="check" title="Sell with an Omen of Bartering where it lowers the cost of 1M gold">
          <input type="checkbox" checked={useOmen} onChange={(e) => setUseOmen(e.target.checked)} />
          Omen of Bartering
        </label>
        <label
          className="check"
          title={
            "Buy back a bad Omen roll from the vendor and sell again with a new Omen.\n\nSeen in game for low rolls; assumed for every roll."
          }
        >
          <input type="checkbox" checked={buyback} disabled={!useOmen} onChange={(e) => setBuyback(e.target.checked)} />
          Buy back bad rolls
        </label>
        <span className="numin" title="Whether the Omen multiplies the whole stack you sell, or one unit">
          Omen covers
          <span className="seg">
            <button className={omenStack ? "on" : ""} disabled={!useOmen} onClick={() => setOmenStack(true)}>
              Whole stack
            </button>
            <button className={!omenStack ? "on" : ""} disabled={!useOmen} onClick={() => setOmenStack(false)}>
              One unit
            </button>
          </span>
        </span>
        <span className="muted small">
          {omen
            ? `Omen bought at ${fmtRatio(omen.valueDiv)} + ${omen.fee} gold fee`
            : "Omen of Bartering has no exchange price: plain sales only"}
        </span>
      </div>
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
          <label
            title={`Hide items traded in fewer than ${MIN_LIQUID_HOURS} of the last 24 hours (their prices aren't reliable)`}
          >
            <input type="checkbox" checked={liquidOnly} onChange={(e) => setLiquidOnly(e.target.checked)} />
            Liquid only
          </label>
          <label title="Hide items that lose gold at these settings (exchange fee above what the vendor pays)">
            <input type="checkbox" checked={hideLosing} onChange={(e) => setHideLosing(e.target.checked)} />
            Hide losing
          </label>
          <span className="muted">
            {sorted.length}/{rows.length}
            {noFee > 0 && (
              <span title="Their exchange fee isn't known yet (new items), so their cost can't be worked out">
                {" "}
                · {noFee} left out: fee unknown
              </span>
            )}
          </span>
        </div>
        {error && <div className="error">{error}</div>}
        <div className="tablewrap">
          <table>
            <thead>
              <tr>
                {th("name", "Item")}
                {th("divPerM", "Div per 1M gold", {
                  num: true,
                  title: "What 1M gold costs in Divine this way. Lower is better.",
                })}
                {th("instantPerM", "At instant buy", {
                  num: true,
                  title: "The same, buying at the cheapest listed price right now. – = not enough sellers.",
                })}
                {omenOn &&
                  th("how", "How to sell", {
                    title:
                      "plain = no Omen. Omen on 10 = one Omen per stack of 10. keep ≥ 7× = buy back lower rolls and try again. Omens = how many a sale takes on average.",
                  })}
                {omenOn &&
                  th("plainPerM", "Without Omen", { num: true, title: "Div per 1M gold selling without an Omen" })}
                {th("mGold24h", "24h supply", {
                  num: true,
                  title: "How much gold (millions) a day's trade of this item could make",
                })}
                {th("value_div", "Buy at", {
                  num: true,
                  title: "The price this assumes (items per Divine). Paying more makes gold dearer by the same share.",
                })}
                {th("vendor_gold", "Sells for", { num: true, title: "Gold a vendor pays per unit" })}
                {th("gold_fee", "Fee", { num: true, title: "Exchange gold fee per unit bought" })}
                {th("stack_size", "Stack", {
                  num: true,
                  title: "Max stack size: units per sale when the Omen covers the whole stack",
                })}
                {th("hours_traded_24h", "Hrs", { num: true, title: "Hours traded of the last 24" })}
              </tr>
            </thead>
            <tbody>
              {sorted.map((r) => (
                <tr key={r.item}>
                  <td title={`${r.category ?? ""} · ${r.meta}`}>{r.name}</td>
                  <td className={"num gold-rate " + (Number.isFinite(r.divPerM) ? "" : "down")}>
                    {fmtDivM(Number.isFinite(r.divPerM) ? r.divPerM : null)}
                  </td>
                  <td
                    className="num muted"
                    title={
                      r.instant?.market
                        ? `${fmtPrice(r.instant.div)} div each in its ${r.instant.market.currency} market`
                        : undefined
                    }
                  >
                    {r.instant ? fmtDivM(r.instantPerM) : "–"}
                  </td>
                  {omenOn && (
                    <td
                      className="muted"
                      title={r.omen && r.usesOmen ? `kept rolls average ${r.omen.avgKept.toFixed(2)}×` : undefined}
                    >
                      {howShort(r)}
                    </td>
                  )}
                  {omenOn && (
                    <td className={"num muted " + (r.plainPerM == null ? "down" : "")}>{fmtDivM(r.plainPerM)}</td>
                  )}
                  <td className="num">{fmtPrice(r.mGold24h)}M</td>
                  <td className="num muted" title={`${fmtPrice(r.value_div)} div each`}>
                    {fmtRatio(r.value_div)}
                  </td>
                  <td className="num muted" title={`Cost ${r.vendor_gold}`}>
                    {fmtPrice(r.vendor_gold * settings.vendorShare)}
                  </td>
                  <td className="num muted">{r.gold_fee ?? "–"}</td>
                  <td className="num muted">{r.stack_size ?? "–"}</td>
                  <td className="num muted">{r.hours_traded_24h}</td>
                </tr>
              ))}
              {sorted.length === 0 && (
                <tr>
                  <td colSpan={omenOn ? 11 : 9} className="empty">
                    {rows.length
                      ? "Nothing matches."
                      : "No vendor prices yet: they arrive with the weekly item data on the next Sync."}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <Help id="gold" className="gold-help">
          Every number is the cost of 1M gold in Divine: buy on the exchange, sell to a vendor. Buying costs the item's
          24h cross-market value plus the exchange fee per unit; a vendor pays "Vendor pays" × the game data's
          GoldBaseTypePrices Cost (from repoe-fork) per unit, a stack its units × that ({DEFAULT_PCT}% read in game on
          two items). The Omen's roll: a sale pays x or 1/x times the price, each about half the time, x evenly 1–
          {OMEN_MAX} (mean {OMEN_MEAN.toFixed(3)}×; the halves from what you've seen in game, the {OMEN_MAX}× top and
          the 1/x low side from players' readings, e.g. Saga stacks at 9–11× and rolls at 1/4, 1/5, 1/8). With "Buy
          back" on, a roll below the item's threshold is bought back for what the vendor paid and sold again with a
          fresh Omen, so it costs only the Omen; the threshold is the one that makes gold cheapest. Expected values: a
          single sale varies a lot, and the Omens per sale are an average. Unverified: whether {DEFAULT_PCT}% holds for
          every item, the roll distribution (observed, not counted: how often each x comes up), and whether a buyback
          costs what the vendor paid for every roll. The Omen covering the whole stack is from a Saga sale at 11 × a
          stack of 10.
        </Help>
      </section>
    </main>
  );
}

/** The answer: what 1M gold costs at best, and the recipe for it. */
function Headline({
  best,
  next,
  omen,
  useOmen,
  liquidOnly,
}: {
  best: Row;
  next: Row[];
  omen: OmenCost | null;
  useOmen: boolean;
  liquidOnly: boolean;
}) {
  const n = best.usesOmen ? best.omenUnits : 1;
  const buyDiv = n * best.value_div;
  const buyFee = n * (best.gold_fee ?? 0);
  const rerolls = best.usesOmen && best.keepFrom != null && best.keepFrom > LOWEST;
  return (
    <div className="gold-hero">
      <div className="gold-answer">
        <div className="muted small">1M gold costs{liquidOnly ? "" : " (any item)"}</div>
        <div className="gold-big">{fmtPrice(best.divPerM)} div</div>
        <div
          className="muted small"
          title='Use it as the Spreads setting "min div per 1M gold" to hide trades that earn less than buying gold this way'
        >
          Spreads "min div per 1M gold": {fmtPrice(best.divPerM)}
        </div>
        {best.instant && (
          <div
            className="muted small"
            title={`Buying at the cheapest listed price right now: ${fmtPrice(best.instant.div)} div each in its ${best.instant.market!.currency} market`}
          >
            At the instant buy: {fmtDivM(best.instantPerM)} div
          </div>
        )}
      </div>
      <ol className="gold-recipe">
        <li>
          Buy{" "}
          <b>
            {n > 1 ? `${n} × ` : ""}
            {best.name}
          </b>{" "}
          at {fmtRatio(best.value_div)} ({fmtPrice(buyDiv)} div + {fmtCompact(buyFee)} gold fee)
        </li>
        {best.usesOmen ? (
          <li>
            Sell {n > 1 ? "the stack" : "it"} to a vendor with an <b>Omen of Bartering</b> active
            {rerolls ? (
              <>
                ; keep a roll <b>{fmtKeep(best.keepFrom)}</b>, otherwise buy it back and sell again with a fresh Omen
                (about {best.omensPerSale!.toFixed(1)} Omens per sale
                {omen ? `, ${fmtPrice(best.omensPerSale! * omen.valueDiv)} div` : ""})
              </>
            ) : (
              " and keep whatever it rolls"
            )}
          </li>
        ) : (
          <li>
            Sell it to a vendor
            {!useOmen
              ? ""
              : omen
                ? " (no Omen: it doesn't make gold cheaper here)"
                : " (the Omen has no exchange price)"}
          </li>
        )}
        <li className="muted">
          {best.usesOmen && best.plainPerM != null ? `Without the Omen: ${fmtPrice(best.plainPerM)} div per 1M. ` : ""}
          The 24h volume could supply {fmtPrice(best.mGold24h)}M gold.
          {next.length > 0 && <> Next: {next.map((r) => `${r.name} ${fmtPrice(r.divPerM)}`).join(" · ")}.</>}
        </li>
      </ol>
    </div>
  );
}
