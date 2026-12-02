// "With a budget of B": the chance the solved plan finishes within it, its likely range, and the curve of
// chance against budget from the emulator's runs (src/budgetChance.ts). Used by the Solver's result and a
// saved solve's detail.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { fmtPrice } from "../../../lib/format";
import { prefs } from "../../../lib/prefs";
import { budgetChance, budgetFor, costSpread } from "./budgetChance";
import type { Played } from "./craftCheck";
import { pctOf } from "./solverShared";

const QUANTILES = [0.5, 0.8, 0.95];

export function BudgetChanceView({ play, fromItem }: { play: Played; fromItem: boolean }) {
  const [text, setText] = useState(() => prefs.getStr("solver.budget") ?? "");
  useEffect(() => prefs.setStr("solver.budget", text), [text]);
  const costs = play.costs;
  if (!costs?.length) return null;
  const spread = costSpread(costs);
  const budget = Number(text);
  const ok = text.trim() !== "" && Number.isFinite(budget) && budget >= 0;
  const c = ok ? budgetChance(costs, budget) : null;
  const counted = fromItem ? "on top of your item" : "the first base included";
  const use = (b: number) => setText(String(Math.ceil(b * 100) / 100));
  const picks = QUANTILES.map((q) => ({ q, b: budgetFor(costs, q) }));
  return (
    <section className="cp-budget" aria-label="Chance within a budget">
      <div
        className="cp-budget-title"
        title="From the emulator's runs. The solve aims at the lowest average cost, not the best chance within a budget."
      >
        Chance within a budget
      </div>
      <div className="cp-budget-ask">
        <label className="numin" title={`What you're willing to spend on this craft, ${counted}, start-overs included`}>
          Budget
          <input type="number" min={0} step="any" value={text} onChange={(e) => setText(e.target.value)} />
          div
        </label>
        {c ? (
          <span
            className="cp-budget-res"
            title={`${c.k} of ${c.n} emulator runs finished within ${fmtPrice(budget)} div. The range allows for having only ${c.n} runs.`}
          >
            <b className="cp-budget-p">{pctOf(c.p)}</b>
            <span className="muted">
              {" "}
              likely {pctOf(c.lo)}–{pctOf(c.hi)}
            </span>
          </span>
        ) : (
          <span className="muted small-label">type one, or pick a point on the curve</span>
        )}
      </div>
      {spread ? (
        <>
          <ChanceCurve costs={costs} budget={ok ? budget : null} picks={picks} onPick={use} />
          <div className="cp-budget-picks" role="group" aria-label="The budget for a chance">
            {picks.map(({ q, b }) => (
              <button
                key={q}
                className="cp-budget-pick"
                aria-pressed={ok && b != null && Math.abs(Math.ceil(b * 100) / 100 - budget) < 1e-9}
                disabled={b == null}
                onClick={() => b != null && use(b)}
                title={
                  b != null
                    ? `Use ${fmtPrice(b)} div as the budget: ${pctOf(q)} of the runs finished within it`
                    : "More than any run spent"
                }
              >
                <span className="cp-budget-pick-q">{pctOf(q)} chance</span>
                <span>{b != null ? `${fmtPrice(b)} div` : "—"}</span>
              </button>
            ))}
          </div>
          {spread.finished < play.runs && (
            <div className="muted small-label">
              {play.runs - spread.finished} of {play.runs} runs didn't finish.
            </div>
          )}
        </>
      ) : (
        <div className="muted">None of the {play.runs} runs finished.</div>
      )}
    </section>
  );
}

/** The share of runs finished within each budget (a step curve, budget on a log scale from the cheapest run to
 * the dearest), the cheapest and dearest run under it, the chosen budget as a line. Hover reads the
 * curve; a click uses that budget. */
function ChanceCurve({
  costs,
  budget,
  picks,
  onPick,
}: {
  costs: (number | null)[];
  budget: number | null;
  picks: { q: number; b: number | null }[];
  onPick: (b: number) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(360);
  const [hover, setHover] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => setW(Math.max(200, el.clientWidth));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const fin = costs.filter((x): x is number => x != null).sort((a, b) => a - b);
  const n = costs.length;
  // Log scale; a run near or under 0 (an item from your stash, bricks sold) sits at the left edge.
  const top = Math.max(fin[fin.length - 1], 1e-6);
  const lo = Math.max(fin[0], top * 1e-3, 1e-6);
  const hi = Math.max(top, lo * 1.0001);
  const spread = costSpread(costs)!;
  const H = 92;
  const pad = { l: 40, r: 8, t: 8, b: 4 };
  const iw = w - pad.l - pad.r;
  const ih = H - pad.t - pad.b;
  const lx = (v: number) =>
    pad.l + ((Math.log(Math.min(Math.max(v, lo), hi)) - Math.log(lo)) / (Math.log(hi) - Math.log(lo))) * iw;
  const vy = (p: number) => pad.t + (1 - p) * ih;
  const xv = (x: number) => Math.exp(Math.log(lo) + ((x - pad.l) / iw) * (Math.log(hi) - Math.log(lo)));
  // Step curve: flat until each run's spend, then up by 1/n.
  let d = `M${pad.l},${vy(0)}`;
  fin.forEach((v, i) => {
    d += `H${lx(v).toFixed(1)}V${vy((i + 1) / n).toFixed(1)}`;
  });
  d += `H${pad.l + iw}`;
  const area = d + `V${vy(0)}Z`;
  const share = (b: number) => budgetChance(costs, b).p;
  const at = hover != null ? { b: hover, p: share(hover) } : null;
  const shown = at ?? (budget != null ? { b: budget, p: share(budget) } : null);
  const xFromEvent = (e: React.MouseEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const x = Math.min(Math.max(e.clientX - r.left, pad.l), pad.l + iw);
    return xv(x);
  };
  return (
    <div className="cp-curve" ref={box}>
      <svg
        width={w}
        height={H}
        role="img"
        aria-label={`Chance to finish against budget: ${fmtPrice(spread.min)} div at the least, ${fmtPrice(spread.median)} for half of the runs, ${fmtPrice(spread.max)} at the most`}
        onMouseMove={(e) => setHover(xFromEvent(e))}
        onMouseLeave={() => setHover(null)}
        onClick={(e) => onPick(xFromEvent(e))}
      >
        {[0.5, 1].map((p) => (
          <g key={p}>
            <line x1={pad.l} x2={pad.l + iw} y1={vy(p)} y2={vy(p)} className="cp-curve-grid" />
            <text x={pad.l - 6} y={vy(p)} className="cp-curve-axis" textAnchor="end" dominantBaseline="middle">
              {p * 100}%
            </text>
          </g>
        ))}
        <line x1={pad.l} x2={pad.l + iw} y1={vy(0)} y2={vy(0)} className="cp-curve-base" />
        <path d={area} className="cp-curve-area" />
        <path d={d} className="cp-curve-line" />
        {picks.map(({ q, b }) =>
          b != null ? <circle key={q} cx={lx(b)} cy={vy(share(b))} r={3} className="cp-curve-pick" /> : null,
        )}
        {shown && (
          <g className={at ? "cp-curve-hover" : "cp-curve-budget"}>
            <line x1={lx(shown.b)} x2={lx(shown.b)} y1={pad.t} y2={vy(0)} />
            <circle cx={lx(shown.b)} cy={vy(shown.p)} r={4} />
          </g>
        )}
      </svg>
      <div className="cp-curve-ticks">
        <span style={{ left: pad.l }}>
          <b>{fmtPrice(spread.min)}</b> <span className="muted">cheapest</span>
        </span>
        <span style={{ right: pad.r }}>
          <span className="muted">dearest</span> <b>{fmtPrice(spread.max)}</b>
        </span>
      </div>
      {at && (
        <div className="cp-curve-tip" style={{ left: Math.min(Math.max(lx(at.b), 70), w - 70) }}>
          {fmtPrice(at.b)} div → <b>{pctOf(at.p)}</b>
        </div>
      )}
    </div>
  );
}
