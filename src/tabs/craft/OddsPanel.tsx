// The emulator's odds table: the chance the next use of the picked currency adds each mod (exact or
// estimated), or each reveal option's chance; mods whose weight isn't confirmed marked; a search box.
import { stepLabel, WEIGHT_FLAG_TEXT, type OddsRow, type Step } from "./craftSim";
import type { Odds } from "./useCurrencyPick";

const pct = (p: number) =>
  p >= 0.0995 ? `${(p * 100).toFixed(1)}%` : p >= 0.001 ? `${(p * 100).toFixed(2)}%` : p > 0 ? "<0.1%" : "0%";

export function OddsPanel({ odds: o, step }: { odds: Odds; step: Step | null }) {
  const { odds, oddsRows, oddsStale, oddsFilter, setOddsFilter } = o;
  return (
    <>
      <div className="cr-odds-head">
        <div>
          <b>{odds?.reveal ? "Reveal options" : step ? stepLabel(step) : "Odds"}</b>
          <div className="muted small-label">
            {odds?.reveal ? (
              "chance each mod is among the three options (estimated)"
            ) : !odds || !odds.rows.length ? (
              odds && odds.applies === 0 ? (
                "can't be used on this item"
              ) : (
                "adds no mod"
              )
            ) : odds.exact ? (
              <span title="Exact, from poe2db's community spawn weights">chance the next use adds each mod</span>
            ) : (
              <span title="Estimated from 4000 tries">chance the result has each new mod</span>
            )}
          </div>
          {(() => {
            const n = (odds?.rows ?? []).filter((r) => r.weight).length;
            return n > 0 ? (
              <div
                className="cr-wflag small-label"
                title="Their weights are unknown, so these chances (and the others around them) are estimates"
              >
                {n} {n === 1 ? "mod's" : "mods'"} weight not confirmed (marked "weight ?")
              </div>
            ) : null;
          })()}
        </div>
        <input placeholder="filter mods" value={oddsFilter} onChange={(e) => setOddsFilter(e.target.value)} />
      </div>
      {oddsRows.length === 0 ? (
        oddsFilter && odds?.rows.length ? (
          <div className="cr-odds-empty muted small-label">No mod matches “{oddsFilter}”.</div>
        ) : null
      ) : (
        <div className="tablewrap">
          <table className="cr-odds" style={oddsStale ? { opacity: 0.5 } : undefined}>
            <thead>
              <tr>
                <th>Mod</th>
                <th>Side</th>
                <th className="num">Chance</th>
                <th>Best tiers</th>
              </tr>
            </thead>
            <tbody>
              {oddsRows.map((r) => (
                <OddsLine key={r.key} r={r} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function OddsLine({ r }: { r: OddsRow }) {
  const tiers = [...r.byTier.entries()].sort((a, b) => a[0] - b[0]).slice(0, 3);
  return (
    <tr>
      <td title={r.weight ? `${r.text}\n\n${WEIGHT_FLAG_TEXT[r.weight]}` : r.text}>
        {r.text}
        {r.weight && <span className="cr-wflag"> weight ?</span>}
      </td>
      <td className="muted" title={r.affix}>
        {r.affix === "prefix" ? "P" : r.affix === "suffix" ? "S" : r.affix}
      </td>
      <td className="num">{pct(r.p)}</td>
      <td
        className="muted small-label cr-tiers"
        title={[...r.byTier.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([t, p]) => `T${t} ${pct(p)}`)
          .join("\n")}
      >
        {tiers.map(([t, p]) => (
          <span key={t} className="cr-tier">
            T{t} {pct(p)}
          </span>
        ))}
      </td>
    </tr>
  );
}
