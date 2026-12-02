// The trade limiter's state for buttons that send trade requests: a button is disabled while its
// request would be refused, so nothing is clicked into a
// refusal. Reads local state only (`trade_limits`); refreshed after every request (`net-activity`)
// and every second while a policy is waiting or blocked, so the button comes back on its own.
import { useCallback, useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { api } from "../api";
import type { PolicyView } from "../api/trade";

/** The limiter's own threshold (`MAX_INLINE_WAIT` in limiter.rs): shorter waits are slept, not refused. */
const MAX_INLINE_WAIT_S = 1.5;

export function useTradeLimits(): [PolicyView[], () => void] {
  const [limits, setLimits] = useState<PolicyView[]>([]);
  const refresh = useCallback(() => {
    api.tradeLimits().then(setLimits, () => {});
  }, []);
  useEffect(() => {
    refresh();
    const un = listen("net-activity", refresh);
    return () => {
      un.then(
        (f) => f(),
        () => {},
      );
    };
  }, [refresh]);
  const pending = limits.some((l) => l.state !== "ready");
  useEffect(() => {
    if (!pending) return;
    const t = setInterval(refresh, 1000);
    return () => clearInterval(t);
  }, [pending, refresh]);
  return [limits, refresh];
}

/**
 * Why a request on these policies would be refused now (a search checks fetch too), or null when
 * it would go out. Mirrors the limiter: blocked, or a wait of 1.5 s or more.
 */
export function tradeBlock(limits: PolicyView[], policies: PolicyView["policy"][]): string | null {
  const ps = limits.filter((l) => policies.includes(l.policy));
  const blocked = ps.find((p) => p.state === "blocked");
  if (blocked) {
    const until =
      blocked.blocked_until != null
        ? new Date(blocked.blocked_until * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
        : null;
    return `Trade ${blocked.policy} blocked${until ? ` until ${until}` : ""} (${blocked.reason ?? "rate limit"})`;
  }
  const wait = Math.max(0, ...ps.map((p) => p.wait_s));
  if (wait >= MAX_INLINE_WAIT_S) {
    const p = ps.find((x) => x.wait_s === wait)!;
    return `Trade ${p.policy} limit reached: wait ${Math.ceil(wait)} s`;
  }
  return null;
}
