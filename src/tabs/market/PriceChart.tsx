import { useEffect, useRef } from "react";
import {
  createChart,
  HistogramSeries,
  LineSeries,
  type IChartApi,
  type ISeriesApi,
  type UTCTimestamp,
} from "lightweight-charts";
import type { Point } from "../../api/market";

/**
 * The exchange API gives hourly VWAP plus a low/high ratio range, with no open/close,
 * so this draws a VWAP line inside a lo/hi band rather than inventing candles.
 *
 * `windowH` hours are visible, ending at the latest point; the wheel (either direction) and a
 * drag scroll through time, Ctrl + wheel zooms around the cursor (the timeframe is otherwise the
 * Market tab's range buttons).
 * A new `jump` (a range button clicked, even the one already picked) or new data goes back to
 * the latest hours.
 */
/** Fewest hourly points Ctrl + wheel zooms in to. */
const MIN_BARS = 6;
/** Wheel glide time constant: ~63% of the way to the target in this many ms, ~95% in three times it. */
const SMOOTH_MS = 70;

export function PriceChart({
  points,
  quoteName,
  windowH,
  jump,
}: {
  points: Point[];
  quoteName: string;
  windowH: number;
  jump: number;
}) {
  const host = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  /** Drops a wheel glide in progress (a range button or new data takes over). */
  const stop = useRef<(() => void) | null>(null);
  /** The window to show once the chart has a width (set while it had none). */
  const showWindow = useRef<(() => void) | null>(null);
  const s = useRef<{
    vwap: ISeriesApi<"Line">;
    lo: ISeriesApi<"Line">;
    hi: ISeriesApi<"Line">;
    vol: ISeriesApi<"Histogram">;
  } | null>(null);

  useEffect(() => {
    if (!host.current) return;
    const css = getComputedStyle(document.documentElement);
    const v = (n: string) => css.getPropertyValue(n).trim();
    const c = createChart(host.current, {
      autoSize: true,
      layout: { background: { color: "transparent" }, textColor: v("--muted"), fontFamily: v("--sans") },
      grid: { vertLines: { color: v("--grid") }, horzLines: { color: v("--grid") } },
      timeScale: {
        timeVisible: true,
        secondsVisible: false,
        borderColor: v("--line"),
        fixLeftEdge: true,
        fixRightEdge: true,
        // A resize keeps the hours shown (the default keeps the bar width, which drops days from a 7d view).
        lockVisibleTimeRangeOnResize: true,
      },
      // The wheel is handled below (scrolls time); the library's own wheel zooms.
      handleScroll: { mouseWheel: false, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
      handleScale: { mouseWheel: false, pinch: false, axisPressedMouseMove: false, axisDoubleClickReset: false },
      rightPriceScale: { borderColor: v("--line"), scaleMargins: { top: 0.08, bottom: 0.25 } },
      crosshair: { mode: 0 },
    });
    const band = { color: v("--band"), lineWidth: 1 as const, priceLineVisible: false, lastValueVisible: false };
    s.current = {
      hi: c.addSeries(LineSeries, band),
      lo: c.addSeries(LineSeries, band),
      vwap: c.addSeries(LineSeries, { color: v("--accent"), lineWidth: 2, title: "VWAP" }),
      vol: c.addSeries(HistogramSeries, {
        color: v("--vol"),
        priceScaleId: "vol",
        priceFormat: { type: "volume" },
        lastValueVisible: false,
        priceLineVisible: false,
      }),
    };
    c.priceScale("vol").applyOptions({ scaleMargins: { top: 0.8, bottom: 0 } });
    chart.current = c;
    const el = host.current;
    // Wheel steps add to a target range the view glides to (SMOOTH_MS to close most of the gap), so a
    // notch or a run of them eases in rather than jumping. A drag or a range button drops the target.
    type Span = { from: number; width: number };
    let target: Span | null = null;
    /** Where the glide has got to (what it last set), so frames don't wait on the chart's own redraw. */
    let cur: Span | null = null;
    let raf = 0;
    let last = 0;
    const stopGlide = () => {
      cancelAnimationFrame(raf);
      raf = 0;
      target = null;
      cur = null;
    };
    stop.current = stopGlide;
    const glide = (now: number) => {
      if (!target || !cur) return stopGlide();
      const k = 1 - Math.exp(-Math.min(64, Math.max(0, now - last)) / SMOOTH_MS);
      last = now;
      const t = target;
      cur = { from: cur.from + (t.from - cur.from) * k, width: cur.width + (t.width - cur.width) * k };
      const done = Math.abs(t.from - cur.from) < 0.01 && Math.abs(t.width - cur.width) < 0.01;
      const at = done ? t : cur;
      c.timeScale().setVisibleLogicalRange({ from: at.from, to: at.from + at.width });
      if (done) return stopGlide();
      raf = requestAnimationFrame(glide);
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const ts = c.timeScale();
      const r = ts.getVisibleLogicalRange();
      const n = s.current?.vwap.data().length ?? 0;
      const px = ts.width();
      if (!r || !n || !px) return;
      // Whichever axis the wheel moved most; down / right = later. Lines and pages to pixels.
      let d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      if (e.deltaMode === 1) d *= 33;
      else if (e.deltaMode === 2) d *= px;
      const base = target ?? { from: r.from, width: r.to - r.from };
      if (!cur) cur = { from: r.from, width: r.to - r.from };
      const lo = -0.5;
      const hi = n - 0.5;
      let next: { from: number; width: number };
      if (e.ctrlKey) {
        // Ctrl + wheel (and a touchpad pinch, which arrives as one) zooms around the hour under
        // the cursor: down / out shows more hours, at least MIN_BARS, at most all of them.
        const width = Math.min(hi - lo, Math.max(Math.min(MIN_BARS, hi - lo), base.width * Math.exp(d * 0.002)));
        const f = Math.min(1, Math.max(0, (e.clientX - el.getBoundingClientRect().left) / px));
        const at = base.from + f * base.width;
        next = { from: Math.min(hi - width, Math.max(lo, at - f * width)), width };
      } else {
        if (base.width >= hi - lo) return;
        next = { from: Math.min(hi - base.width, Math.max(lo, base.from + (d * base.width) / px)), width: base.width };
      }
      target = next;
      if (!raf) {
        last = performance.now();
        raf = requestAnimationFrame(glide);
      }
    };
    const onSize = (w: number) => {
      if (w > 0 && showWindow.current) {
        const show = showWindow.current;
        showWindow.current = null;
        show();
      }
    };
    c.timeScale().subscribeSizeChange(onSize);
    el.addEventListener("wheel", onWheel, { passive: false });
    el.addEventListener("mousedown", stopGlide);
    return () => {
      stopGlide();
      stop.current = null;
      c.timeScale().unsubscribeSizeChange(onSize);
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("mousedown", stopGlide);
      c.remove();
      chart.current = null;
      s.current = null;
    };
  }, []);

  useEffect(() => {
    const x = s.current;
    if (!x) return;
    const t = (p: Point) => p.hour as UTCTimestamp;
    x.vwap.setData(points.map((p) => ({ time: t(p), value: p.vwap })));
    x.lo.setData(points.map((p) => ({ time: t(p), value: p.lo })));
    x.hi.setData(points.map((p) => ({ time: t(p), value: p.hi })));
    x.vol.setData(points.map((p) => ({ time: t(p), value: p.vol_q })));
    x.vwap.applyOptions({ title: `VWAP (${quoteName})` });
  }, [points, quoteName]);

  // The latest `windowH` hours (by time: hours with no trades have no point). Before the chart
  // has a width the range doesn't take, so it's set again on the first size (`showWindow`).
  useEffect(() => {
    const ts = chart.current?.timeScale();
    const n = points.length;
    if (!ts || !n) return;
    stop.current?.();
    const start = points[n - 1].hour - (windowH - 1) * 3600;
    const i = points.findIndex((p) => p.hour >= start);
    const show = () => ts.setVisibleLogicalRange({ from: Math.max(0, i) - 0.5, to: n - 0.5 });
    showWindow.current = ts.width() > 0 ? null : show;
    show();
  }, [points, windowH, jump]);

  return <div className="chart" ref={host} />;
}
