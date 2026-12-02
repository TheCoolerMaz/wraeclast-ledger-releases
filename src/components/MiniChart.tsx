/** Small inline-SVG bar chart: signed values (bars above/below zero), optional highlights. */
export function MiniBars({
  values,
  labels,
  height = 70,
  format = (v: number) => v.toFixed(1),
  highlight = {},
}: {
  values: (number | null)[];
  labels: string[];
  height?: number;
  format?: (v: number) => string;
  highlight?: Record<number, "lo" | "hi">;
}) {
  const nums = values.filter((v): v is number => v != null && Number.isFinite(v));
  const max = Math.max(...nums.map(Math.abs), 1e-9);
  const hasNeg = nums.some((v) => v < 0);
  const n = values.length;
  const w = 100 / n;
  const zero = hasNeg ? height / 2 : height - 1;
  const scale = hasNeg ? height / 2 - 2 : height - 3;
  return (
    <svg className="minibars" viewBox={`0 0 100 ${height}`} preserveAspectRatio="none" height={height}>
      <line x1="0" x2="100" y1={zero} y2={zero} className="axis" />
      {values.map((v, i) => {
        if (v == null || !Number.isFinite(v)) return null;
        const h = (Math.abs(v) / max) * scale;
        const y = v >= 0 ? zero - h : zero;
        const cls = highlight[i] === "lo" ? "bar lo" : highlight[i] === "hi" ? "bar hi" : v >= 0 ? "bar" : "bar neg";
        return (
          <rect key={i} x={i * w + w * 0.12} width={w * 0.76} y={y} height={Math.max(h, 0.5)} className={cls}>
            <title>{`${labels[i]}: ${format(v)}`}</title>
          </rect>
        );
      })}
    </svg>
  );
}

/** Small inline-SVG line chart. */
export function MiniLine({
  values,
  labels,
  height = 60,
  format = (v: number) => v.toFixed(3),
}: {
  values: (number | null)[];
  labels: string[];
  height?: number;
  format?: (v: number) => string;
}) {
  const pts = values
    .map((v, i) => ({ v, i }))
    .filter((p): p is { v: number; i: number } => p.v != null && Number.isFinite(p.v));
  if (pts.length < 2) return <div className="muted small">Not enough history.</div>;
  const lo = Math.min(...pts.map((p) => p.v));
  const hi = Math.max(...pts.map((p) => p.v));
  const span = hi - lo || hi || 1;
  const n = values.length;
  const x = (i: number) => (n === 1 ? 50 : (i / (n - 1)) * 100);
  const y = (v: number) => height - 3 - ((v - lo) / span) * (height - 6);
  return (
    <svg className="miniline" viewBox={`0 0 100 ${height}`} preserveAspectRatio="none" height={height}>
      <polyline points={pts.map((p) => `${x(p.i)},${y(p.v)}`).join(" ")} />
      {pts.map((p) => (
        <rect key={p.i} x={x(p.i) - 50 / n} width={100 / n} y={0} height={height} className="hit">
          <title>{`${labels[p.i]}: ${format(p.v)}`}</title>
        </rect>
      ))}
    </svg>
  );
}
