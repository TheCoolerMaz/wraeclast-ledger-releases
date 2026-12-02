// The solve's progress view (Mapping → Planning → Emulating, the settling bar, the estimate's climb,
// the emulator runs).
import { fmtPrice } from "../../../lib/format";
import type { SolveProgress } from "./craftPlanner";
import type { CheckProgress } from "./craftCheck";

const n0 = (n: number) =>
  n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)} M` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : n.toLocaleString("en");

/** The estimate's climb as a line (a lower bound rising to the answer). */
export function Spark({ pts }: { pts: { ms: number; est: number }[] }) {
  if (pts.length < 2) return null;
  const W = 180,
    H = 34;
  const t0 = pts[0].ms,
    t1 = pts[pts.length - 1].ms || 1;
  const lo = Math.min(...pts.map((p) => p.est)),
    hi = Math.max(...pts.map((p) => p.est));
  const x = (ms: number) => ((ms - t0) / Math.max(1, t1 - t0)) * (W - 2) + 1;
  const y = (v: number) => H - 2 - ((v - lo) / Math.max(1e-12, hi - lo)) * (H - 4);
  return (
    <svg className="cp-spark" width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-label="estimate so far">
      <polyline
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        points={pts.map((p) => `${x(p.ms).toFixed(1)},${y(p.est).toFixed(1)}`).join(" ")}
      />
    </svg>
  );
}
/**
 * Where a solve is: mapping (a pass over good play working out the states it reaches), planning
 * (settling every state's expected cost and best move; the solve alternates the two until a pass
 * finds nothing new), then emulating (the route played 300 times on the emulator).
 */
export function SolveProgressView({
  busy,
  prog,
  trail,
  playing,
  check,
}: {
  busy: boolean;
  prog: SolveProgress | null;
  trail: { ms: number; est: number }[];
  playing: boolean;
  check: CheckProgress | null;
}) {
  const phase = busy ? (prog?.phase ?? "mapping") : "emulating";
  const steps: [string, string, string][] = [
    [
      "mapping",
      "Mapping",
      "Walks the moves good play makes from a new base and works out each item state it reaches for the first time: its moves and where each can lead",
    ],
    [
      "planning",
      "Planning",
      "Settles every worked-out state's expected cost and best move until they stop changing; then maps again from the new best moves, until a pass finds nothing new",
    ],
    [
      "emulating",
      "Emulating",
      "Plays the solved route 300 times on the emulator (the real crafting rules) as a check, and tallies what it uses",
    ],
  ];
  const settle = prog?.delta != null && prog.delta > 0 ? Math.min(1, Math.max(0, Math.log10(prog.delta) / -7)) : 0;
  return (
    <div className="cp-prog">
      <div className="cp-steps">
        {steps.map(([k, label, tip], i) => {
          const cls = k === phase ? "on" : busy ? (k === "emulating" ? "" : "alt") : "done";
          return (
            <span key={k} className={`cp-step ${cls}`} title={tip}>
              {i > 0 && <span className="cp-step-sep">→</span>}
              <span className="cp-dot" /> {label}
            </span>
          );
        })}
        {busy && prog && <span className="muted"> · {(prog.ms / 1000).toFixed(1)} s</span>}
      </div>
      {busy && (
        <div className="cp-prog-body">
          <div>
            {prog ? (
              <>
                <b>{n0(prog.states)}</b> item states met, <b>{n0(prog.expanded)}</b> worked out
                <span className="muted">
                  {" "}
                  · {n0(prog.entries)} transitions · pass {prog.passes} · {n0(prog.sweeps)} sweeps
                </span>
              </>
            ) : (
              <span className="muted">Starting…</span>
            )}
          </div>
          {phase === "planning" && prog?.delta != null && (
            <div
              className="cp-prog-row"
              title="The largest relative change in each state's expected cost over the last sweep; settled below 1e-7"
            >
              <span className="cp-bar">
                <span style={{ width: `${(100 * settle).toFixed(0)}%` }} />
              </span>
              <span className="muted">settling: change {prog.delta.toExponential(1)} (done below 1e-7)</span>
            </div>
          )}
          {prog?.estimate != null && (
            <div
              className="cp-prog-row"
              title="The expected cost from a new base as worked out so far: a lower bound that rises to the answer"
            >
              <Spark pts={trail} />
              <span>
                so far <b>≥ {fmtPrice(prog.estimate)} div</b> <span className="muted">(base not included)</span>
              </span>
            </div>
          )}
        </div>
      )}
      {playing && (
        <div className="cp-prog-body">
          <div className="cp-prog-row">
            <span className="cp-bar">
              <span style={{ width: `${check ? ((100 * check.done) / check.runs).toFixed(0) : 0}%` }} />
            </span>
            <span>
              {check ? (
                <>
                  <b>{check.done}</b> of {check.runs} runs done
                  <span className="muted">
                    {" "}
                    · {n0(check.steps)} moves played · {n0(check.answered)} items asked in {check.asks} batches
                    {check.mean != null && check.done < check.runs
                      ? ` · the runs done average ${fmtPrice(check.mean)} div (the long ones end last)`
                      : ""}
                  </span>
                </>
              ) : (
                <span className="muted">Playing the route on the emulator…</span>
              )}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
