// The footer's data check (for patch days): one line saying whether every data
// source is there, fresh and complete; hover or focus for each source (Rust `health::report`: market
// data, item data, trade-site data, crafting data, Path of Building) plus a check the UI holds
// (the Spreads calibration's league). Local only: no request of its own.
// The same report: `ledger health`.
import { useEffect, useState } from "react";
import { api } from "../api";
import type { HealthCheck, HealthReport } from "../api/app";
import { CALIBRATION, CALIBRATION_LAUNCH } from "../tabs/spreads/calibration";

/** Checks the UI holds: what the Spreads display factors were measured on. */
function localChecks(h: HealthReport): HealthCheck[] {
  const league = h.league;
  const out: HealthCheck[] = [];
  if (league) {
    const launch = h.league_age_h != null && h.league_age_h <= 240;
    const cal = launch ? CALIBRATION_LAUNCH : CALIBRATION;
    out.push({
      area: "Spreads calibration",
      level: "ok",
      summary: launch
        ? `launch table (${cal.league}'s first days) while the league is under 240 h`
        : `measured on ${cal.league}`,
      detail: [`Generated ${cal.generated} from data to ${cal.dataTo}`],
      fix:
        cal.league !== league && !launch
          ? `Re-run scripts/backtest.sh OUT --calibrate once ${league} has two weeks of data`
          : null,
    });
  }
  return out;
}

export function DataHealth({ league, refreshKey }: { league: string; refreshKey: number }) {
  const [h, setH] = useState<HealthReport | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const load = () => {
    let live = true;
    api.health(league || null).then(
      (r) => live && (setH(r), setFailed(null)),
      (e) => live && setFailed(String(e)),
    );
    return () => {
      live = false;
    };
  };
  useEffect(load, [league, refreshKey]);

  const checks = h ? [...h.checks, ...localChecks(h)] : [];
  const errors = checks.filter((c) => c.level === "error").length;
  const warns = checks.filter((c) => c.level === "warn").length;
  const level = failed || errors ? "bad" : warns ? "warn" : "ok";
  const line = failed
    ? "Data check failed"
    : !h
      ? "Data: checking…"
      : errors + warns
        ? `Data: ${errors + warns} to check`
        : "Data: all sources ok";

  return (
    <span
      className={`apim dh apim-${level}`}
      onMouseEnter={() => {
        setOpen(true);
        load();
      }}
      onMouseLeave={() => setOpen(false)}
      onFocus={() => setOpen(true)}
      onBlur={() => setOpen(false)}
      tabIndex={0}
      aria-label={line}
    >
      <span className="apim-dot" aria-hidden />
      <span className="apim-text">{line}</span>
      {open && (
        <div className="apim-panel dh-panel" role="dialog">
          {failed && <p className="error">{failed}</p>}
          {h && (
            <>
              <p className="dh-head">
                Data sources for {h.league ?? "no league"}
                {h.league_age_h != null && <span className="muted">, a new league ({h.league_age_h} h old)</span>}
              </p>
              <ul className="dh-list">
                {checks.map((c) => (
                  <li key={c.area} className={`dh-${c.level}`}>
                    <span className="dh-mark" aria-hidden>
                      {c.level === "ok" ? "✓" : c.level === "warn" ? "⚠" : "✕"}
                    </span>
                    <span className="dh-area">{c.area}</span>
                    <span className="dh-summary">{c.summary}</span>
                    {c.level !== "ok" && (c.detail.length > 0 || c.fix) && (
                      <div className="dh-detail">
                        {c.detail.map((d, i) => (
                          <div key={i}>{d}</div>
                        ))}
                        {c.fix && <div className="dh-fix">{c.fix}</div>}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
              <p className="apim-note">
                Read from what's stored here; nothing is downloaded. The same report: ledger health.
              </p>
            </>
          )}
        </div>
      )}
    </span>
  );
}
