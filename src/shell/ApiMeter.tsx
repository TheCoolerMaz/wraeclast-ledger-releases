// The footer's API meter: one line saying how close the trade site's tightest rule is and how many requests went out in
// the last hour; hover for every service (requests per minute / 5 min / hour / session, errors,
// 429s, what it asks of us) and the trade limiter's rules. Reads local state only: no request of
// its own. Refreshes on each request (`net-activity`) and ticks every 2 s only while something
// is recent or the panel is open.
import { useEffect, useMemo, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { api } from "../api";
import type { PolicyView } from "../api/trade";
import type { ServiceView } from "../api/app";

const fmtWin = (s: number) => {
  const r = (x: number) => String(Math.round(x * 10) / 10);
  return s >= 3600 ? `${r(s / 3600)} h` : s >= 60 ? `${r(s / 60)} min` : `${s} s`;
};
const fmtAgo = (t: number | null) => {
  if (t == null) return "–";
  const s = Math.max(0, Date.now() / 1000 - t);
  return s < 60
    ? `${Math.round(s)} s ago`
    : s < 3600
      ? `${Math.round(s / 60)} min ago`
      : `${Math.round(s / 3600)} h ago`;
};

/** The trade rule with the most of its allowance used (search or fetch). */
function tightest(limits: PolicyView[]) {
  let best: {
    policy: string;
    used: number;
    max: number;
    window_s: number;
    server_window_s: number;
    share: number;
  } | null = null;
  for (const p of limits) {
    if (p.policy === "data") continue;
    for (const l of p.limits) {
      const share = l.max ? l.used / l.max : 0;
      if (!best || share > best.share) best = { policy: p.policy, ...l, share };
    }
  }
  return best;
}

export function ApiMeter() {
  const [svc, setSvc] = useState<ServiceView[]>([]);
  const [limits, setLimits] = useState<PolicyView[]>([]);
  const [open, setOpen] = useState(false);
  const refresh = () => {
    api.netUsage().then(setSvc, () => {});
    api.tradeLimits().then(setLimits, () => {});
  };
  useEffect(() => {
    refresh();
    const un = listen("net-activity", refresh);
    return () => {
      un.then(
        (f) => f(),
        () => {},
      );
    };
  }, []);
  // Ticks only while something changes soon: the 6 h search rule stays "used" for 6 h after one search,
  // so only rules of 5 min or less count (else it would poll every 2 s that long).
  const busy =
    open ||
    svc.some((s) => s.last_5min > 0) ||
    limits.some((p) => p.state !== "ready" || p.limits.some((l) => l.used > 0 && l.server_window_s <= 300));
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(refresh, 2000);
    return () => clearInterval(t);
  }, [busy]);

  const t = useMemo(() => tightest(limits), [limits]);
  const blocked = limits.find((p) => p.state === "blocked");
  const throttled = svc.reduce((a, s) => a + s.throttled, 0);
  const hour = svc.reduce((a, s) => a + s.last_hour, 0);
  const level = blocked || throttled ? "bad" : t && t.share >= 0.6 ? "warn" : "ok";
  const line = blocked
    ? `trade ${blocked.policy} blocked (${blocked.reason ?? "rate limit"})`
    : t && t.used > 0
      ? `trade ${t.policy} ${t.used}/${t.max} per ${fmtWin(t.server_window_s)}`
      : "trade idle";

  return (
    <span
      className={`apim apim-${level}`}
      onMouseEnter={() => {
        setOpen(true);
        refresh();
      }}
      onMouseLeave={() => setOpen(false)}
      onFocus={() => setOpen(true)}
      onBlur={() => setOpen(false)}
      tabIndex={0}
    >
      <span className="apim-dot" />
      <span className="apim-text">
        API: {line} · {hour} request{hour === 1 ? "" : "s"} in the last hour
        {throttled > 0 && ` · ${throttled} × 429`}
      </span>
      {open && (
        <div className="apim-panel" role="dialog">
          <table>
            <thead>
              <tr>
                <th>Service</th>
                <th className="num">1 min</th>
                <th className="num">5 min</th>
                <th className="num">1 h</th>
                <th className="num">session</th>
                <th className="num" title="4xx / 5xx / no answer (of which 429 Too Many Requests)">
                  errors
                </th>
                <th>last</th>
              </tr>
            </thead>
            <tbody>
              {svc.map((s) => (
                <tr key={s.service} title={`${s.host}: ${s.pace}`}>
                  <td>
                    {s.label}
                    <div className="apim-pace">{s.pace}</div>
                  </td>
                  <td className="num">{s.last_min || "·"}</td>
                  <td className="num">{s.last_5min || "·"}</td>
                  <td className="num">{s.last_hour || "·"}</td>
                  <td className="num">{s.total || "·"}</td>
                  <td className={`num${s.throttled ? " apim-bad" : ""}`}>
                    {s.errors ? `${s.errors}${s.throttled ? ` (${s.throttled} × 429)` : ""}` : "·"}
                  </td>
                  <td className="muted">
                    {fmtAgo(s.last_at)}
                    {s.last_status && s.last_status !== "200" ? ` · ${s.last_status}` : ""}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <table className="apim-limits">
            <thead>
              <tr>
                <th title="The trade site's limits. The app stays under them and refuses a request rather than wait.">
                  Trade site limit
                </th>
                <th className="num">per</th>
                <th className="num">used</th>
                <th className="num">limit</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {limits
                .filter((p) => p.policy !== "data")
                .flatMap((p) =>
                  p.limits.map((l, i) => {
                    const share = l.used / Math.max(1, l.max);
                    return (
                      <tr key={`${p.policy}/${l.max}/${l.window_s}`} className={i === 0 ? "apim-first" : ""}>
                        <td>
                          {i === 0 ? p.policy : ""}
                          {i === 0 && p.state === "wait" ? ` · wait ${Math.ceil(p.wait_s)} s` : ""}
                          {i === 0 && p.state === "blocked" ? ` · blocked: ${p.reason ?? ""}` : ""}
                        </td>
                        <td className="num">{fmtWin(l.server_window_s)}</td>
                        <td className={`num${share >= 0.6 ? " apim-hot" : ""}`}>{l.used}</td>
                        <td className="num">{l.max}</td>
                        <td>
                          <span className="apim-bar">
                            <span
                              style={{ width: `${Math.min(100, 100 * share)}%` }}
                              className={share >= 0.6 ? "hot" : ""}
                            />
                          </span>
                        </td>
                      </tr>
                    );
                  }),
                )}
            </tbody>
          </table>
          {limits
            .filter((p) => p.last_429)
            .map((p) => {
              const r = p.last_429!;
              const shown = r.headers.filter(([k]) => k !== "date");
              return (
                <div key={p.policy} className="apim-429">
                  <div>
                    Last 429 on {p.policy}, {fmtAgo(r.at_unix)}. Our count then:{" "}
                    {r.ours.map((l) => `${l.used}/${l.max} per ${fmtWin(l.server_window_s)}`).join(" · ") || "none"}.
                  </div>
                  <div className="muted">
                    {shown.length ? "The site's answer: " : "The site's answer had no rate-limit headers"}
                    {shown.map(([k, v]) => `${k} ${v}`).join(" · ")}
                    {r.body ? ` · body: ${r.body}` : ""}
                  </div>
                </div>
              );
            })}
          <div className="apim-note">This app's process only (CLI commands count their own). Nothing is stored.</div>
        </div>
      )}
    </span>
  );
}
