// The gear by the league picker: how much history each league keeps (ingest::Range). Unset = automatic
// (the main league back to its start, leagues shown in the last 7 days 30 days, others 2 days). Closes on a
// click outside or Escape; a change starts a sync (it fetches hours a league lost, or trims a shorter range).
import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import type { HistoryRange, LeagueInfo, LeagueRange } from "../api/market";

const SHORT_HISTORY = "Spreads read 14 days: this league gives them less";

const HOURS = [48, 168, 336, 720];
/** What Spreads reads: a shorter range leaves it less. */
const ENGINE_HOURS = 336;

function rangeLabel(r: HistoryRange): string {
  return r.kind === "start" ? "League start" : `${r.hours / 24} days`;
}
const value = (r: HistoryRange | null) => (r === null ? "auto" : r.kind === "start" ? "start" : String(r.hours));
const parse = (v: string): HistoryRange | null =>
  v === "auto" ? null : v === "start" ? { kind: "start" } : { kind: "hours", hours: Number(v) };

function GearIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden fill="currentColor">
      {Array.from({ length: 8 }, (_, i) => (
        <rect key={i} x="6.6" y="0.6" width="2.8" height="3.6" rx="0.6" transform={`rotate(${i * 45} 8 8)`} />
      ))}
      <circle cx="8" cy="8" r="3.9" fill="none" stroke="currentColor" strokeWidth="2.6" />
    </svg>
  );
}

export function LeagueRanges({ leagues, onChanged }: { leagues: LeagueInfo[]; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const [ranges, setRanges] = useState<LeagueRange[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    let live = true;
    api
      .leagueRanges()
      .then((r) => live && setRanges(r))
      .catch((e) => live && setError(String(e)));
    const down = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && setOpen(false);
    const key = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key);
    return () => {
      live = false;
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key);
    };
  }, [open]);

  const change = async (league: string, range: HistoryRange | null) => {
    setError(null);
    try {
      await api.setLeagueRange(league, range);
      setRanges(await api.leagueRanges());
      onChanged();
    } catch (e) {
      setError(String(e));
    }
  };

  const stored = new Map(leagues.map((l) => [l.name, l.hours_stored]));
  const label = "History kept per league";
  return (
    <span className="menu" ref={ref}>
      <button
        className="menu-btn"
        aria-label={label}
        title={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <GearIcon />
      </button>
      {open && (
        <div className="menu-pop lr-pop" role="dialog" aria-label={label}>
          <div className="lr-title">{label}</div>
          {ranges === null && !error && <div className="lr-note">Loading…</div>}
          {ranges && ranges.length === 0 && (
            <div className="lr-note">No league stored yet: the first sync adds them.</div>
          )}
          {ranges && ranges.length > 0 && (
            <div className="lr-rows">
              {ranges.map((r) => {
                const eff = r.set ?? r.auto;
                const short = eff.kind === "hours" && eff.hours < ENGINE_HOURS;
                const id = `lr-${r.name.replace(/\W+/g, "-")}`;
                return (
                  <div className="lr-row" key={r.name}>
                    <label htmlFor={id} className="lr-name">
                      <span>{r.name}</span>
                      <span className="lr-sub">
                        {(stored.get(r.name) ?? 0).toLocaleString()} h stored
                        {short && (
                          <span className="lr-warn warn-text" title={SHORT_HISTORY}>
                            ⚠ under 14 days
                          </span>
                        )}
                      </span>
                    </label>
                    <select
                      id={id}
                      value={value(r.set)}
                      onChange={(e) => change(r.name, parse(e.target.value))}
                      title={`Auto: ${r.auto_why}`}
                    >
                      <option value="auto">Auto ({rangeLabel(r.auto).toLowerCase()})</option>
                      {HOURS.map((h) => (
                        <option key={h} value={h}>
                          {h / 24} days
                        </option>
                      ))}
                      <option value="start">League start</option>
                    </select>
                  </div>
                );
              })}
            </div>
          )}
          {error && <div className="lr-note lr-err">{error}</div>}
          <div className="lr-note">
            Longer ranges fetch older hours with the next syncs, a few minutes at a time; shorter ones delete the rest.
          </div>
        </div>
      )}
    </span>
  );
}
