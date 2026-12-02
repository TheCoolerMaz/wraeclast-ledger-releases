// Number and time formatting shared across tabs.

/** Compact number formatting for prices that span 1e-5 .. 1e6. */
export function fmtPrice(v: number): string {
  const a = Math.abs(v);
  if (a === 0) return "0";
  if (a >= 1000) return v.toLocaleString(undefined, { maximumFractionDigits: 0 });
  if (a >= 1) return v.toLocaleString(undefined, { maximumFractionDigits: 2 });
  return v.toPrecision(3);
}

export function fmtCompact(v: number): string {
  return Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(v);
}

export function fmtHourUtc(h: number): string {
  return new Date(h * 1000).toISOString().slice(0, 16).replace("T", " ") + "Z";
}

export function fmtHours(h: number): string {
  if (!Number.isFinite(h)) return "never";
  if (h < 1 / 60) return "<1m";
  if (h < 1) return `${Math.round(h * 60)}m`;
  if (h < 48) return `${h.toFixed(1)}h`;
  return `${(h / 24).toFixed(1)}d`;
}

/** UTC hour-of-day -> local "HH:00" (handles fractional offsets). */
export function localHour(utcHour: number): string {
  const offsetMin = -new Date().getTimezoneOffset();
  const m = (((utcHour * 60 + offsetMin) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}

/** A fraction as a signed whole percent (0.25 → "+25%"): returns on a spend. */
export const fmtRoi = (v: number) => `${v > 0 ? "+" : ""}${(v * 100).toFixed(0)}%`;

export function fmtPct(v: number | null | undefined, digits = 1, sign = true): string {
  if (v == null || !Number.isFinite(v)) return "–";
  return `${sign && v > 0 ? "+" : ""}${v.toFixed(digits)}%`;
}
