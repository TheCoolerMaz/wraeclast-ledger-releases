// "Check price": one trade search and one fetch of its cheapest 10 listings, summarised here, so a
// base's price needs no trip to the trade site. On a click only, through the
// process-wide limiter like the Trade tab's Search (search and fetch are separate policies, so the
// fetch goes straight after). Instant buyout only: those are buyable as listed. Prices are each
// listing's currency at our exchange valuation: odd-currency listings are real (sellers arbitraging
// the site's slow rates), so they're kept and sorted by what they cost at today's rates.
import { Fragment, useState } from "react";
import { api } from "../../api";
import { fmtPrice } from "../../lib/format";
import type { FilterState } from "../../api/trade";
import { applyFocus, compsSummary, fmtAge } from "./priceFocus";
import { tradeBlock, useTradeLimits } from "../../lib/tradeLimits";
import type { PriceFocus } from "../craft/recipes/craftRecipes";

export type Comps = NonNullable<ReturnType<typeof compsSummary>> & { total: number; cached: boolean };

/** What to search: item text (parsed locally into filters, the focus applied) or a ready filter state. */
type QuickSearch = { text: string; focus: PriceFocus | null } | { state: FilterState };
export type QuickResult = Comps | { total: number; none: string };
/** A check's result kept by a view, with when it was made (unix seconds). */
export type KeptCheck = { out: QuickResult; at: number };

/** The search, at instant buyout; then one search and one fetch. */
async function quickPrice(league: string, q: QuickSearch): Promise<QuickResult> {
  let st: FilterState;
  if ("state" in q) st = q.state;
  else {
    const pc = await api.tradePriceCheck(q.text, league);
    st = q.focus ? applyFocus(pc.state, q.focus).state : pc.state;
  }
  st = { ...st, status: "securable" };
  const r = await api.tradeSearch(league, st);
  if (!r.ids.length) return { total: r.total, none: "no instant-buyout listings" };
  const rows = await api.tradeFetch(league, r.query_id, r.ids.slice(0, 10));
  const s = compsSummary(rows);
  if (!s) return { total: r.total, none: `none of ${rows.length} listings priced in a currency we value` };
  return { ...s, total: r.total, cached: r.cached };
}

/** One line saying what the listings were, for tooltips. */
export function quickSummary(o: QuickResult): string {
  if ("none" in o) return o.none;
  return `Cheapest ${o.cheapest3.map(fmtPrice).join(" · ")} div\nMedian ${fmtPrice(o.median)} · average ${fmtPrice(o.mean)}\n${o.total.toLocaleString()} listed${o.newestH != null ? `, newest ${fmtAge(o.newestH)}` : ""}${o.unpriced ? `, ${o.unpriced} in a currency without a price` : ""}${o.cached ? " (cached)" : ""}`;
}

/**
 * The button and its result line; the cheapest ask fills the price (any other shown can be clicked).
 * `compact` (table rows): a small "check" link whose tooltip carries the result line instead.
 * `fill` "mean": the mean of every ask fetched fills the price instead of the cheapest; `onResult` gets
 * the whole summary.
 */
export function QuickPrice({
  league,
  get,
  onPrice,
  what,
  compact,
  fill = "cheapest",
  onResult,
  primary = true,
  kept,
}: {
  league: string;
  get: () => QuickSearch | null;
  onPrice: (div: number) => void;
  what: string;
  compact?: boolean;
  fill?: "cheapest" | "mean";
  onResult?: (o: QuickResult) => void;
  /** false: a plain button, where the view has another primary action */ primary?: boolean;
  /** An earlier check's result (unix seconds) shown until the next one; `onResult` is how a view keeps it. */ kept?: KeptCheck | null;
}) {
  const [busy, setBusy] = useState(false);
  const [out, setOut] = useState<QuickResult | null>(kept?.out ?? null);
  const [at, setAt] = useState<number | null>(kept?.at ?? null);
  const [err, setErr] = useState<string | null>(null);
  // A check is a search then a fetch: off while either would be refused.
  const [limits] = useTradeLimits();
  const block = tradeBlock(limits, ["search", "fetch"]);
  const run = () => {
    const g = get();
    if (!g || !league) return;
    setBusy(true);
    setErr(null);
    quickPrice(league, g)
      .then((o) => {
        setOut(o);
        setAt(null);
        onResult?.(o);
        if ("floor" in o) onPrice(round(fill === "mean" ? o.mean : o.cheapest3[0]));
      })
      .catch((e) => setErr(String(e)))
      .finally(() => setBusy(false));
  };
  const pick = (v: number) => (
    <button className="linkbtn" title="Use this price" onClick={() => onPrice(round(v))}>
      {fmtPrice(v)}
    </button>
  );
  const title = `Look up ${what} on the trade site and fill in ${fill === "mean" ? "the average of the 10 cheapest" : "the cheapest"} instant-buyout price.`;
  if (compact)
    return (
      <button
        className={`linkbtn qp-compact${err ? " qp-bad" : ""}`}
        disabled={busy || !league || !!block}
        onClick={run}
        title={block ?? err ?? (out ? `${quickSummary(out)}\n\n${title}` : title)}
      >
        {busy ? "…" : err ? "check !" : out && "none" in out ? "check –" : "check"}
      </button>
    );
  return (
    <span className="qp">
      <button
        className={primary ? "primary" : undefined}
        disabled={busy || !league || !!block}
        onClick={run}
        title={block ?? title}
      >
        {busy ? "Checking…" : "Check price"}
      </button>
      {block && <span className="muted">{block}</span>}
      {err && <span className="qp-err">{err}</span>}
      {!err && out && "none" in out && <span className="muted">{out.none}</span>}
      {!err && out && "floor" in out && (
        <span className="qp-line">
          cheapest{" "}
          {out.cheapest3.map((v, i) => (
            <Fragment key={i}>
              {i > 0 && " · "}
              {pick(v)}
            </Fragment>
          ))}{" "}
          div, median {pick(out.median)}, mean {pick(out.mean)}
          <span className="muted">
            {" "}
            · {out.n} of {out.total.toLocaleString()} listed
            {out.unpriced ? `, ${out.unpriced} in currency we don't value` : ""}
            {out.newestH != null ? `, newest ${fmtAge(out.newestH)}` : ""}
            {out.cached ? " (cached)" : ""}
            {at != null ? ` · checked ${fmtAge(Math.max(0, (Date.now() / 1000 - at) / 3600))} ago` : ""}
          </span>
        </span>
      )}
      {!err && at != null && out && "none" in out && (
        <span className="muted"> · checked {fmtAge(Math.max(0, (Date.now() / 1000 - at) / 3600))} ago</span>
      )}
    </span>
  );
}

const round = (v: number) => Number(v.toPrecision(3));
