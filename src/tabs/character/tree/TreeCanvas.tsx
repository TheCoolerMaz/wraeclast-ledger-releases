// Tree tab: the passive tree canvas (pan / zoom / hover / marks) and its node tooltip.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { TreeData, TreeNode } from "../../../api/tree";
import {
  arcAngles,
  centreOn,
  fitView,
  hitTest,
  screenRadius,
  toScreen,
  zoomAt,
  type Marks,
  type NodeState,
  type View,
} from "./treeView";

// ---- canvas

type Palette = Record<NodeState | "base" | "dim" | "bg" | "req" | "avoid" | "found", string>;
/** The canvas's colours from the stylesheet's tokens (base.css), so the tree matches the rest of the app;
 *  the fallbacks are the same values, for a page without the stylesheet. Read once: tokens don't change. */
let palette: Palette | null = null;
function colours(): Palette {
  if (palette) return palette;
  const root = typeof document === "undefined" ? null : getComputedStyle(document.documentElement);
  const t = (name: string, fallback: string) => root?.getPropertyValue(name).trim() || fallback;
  const gold = t("--accent", "#d6a756");
  palette = {
    base: "#3a414c",
    dim: t("--line", "#262b33"),
    alloc: gold,
    kept: gold,
    added: t("--up", "#5fbf7a"),
    removed: t("--down", "#e0675f"),
    none: "#3a414c",
    bg: t("--bg", "#0e1013"),
    req: t("--mark-req", "#5ec8e0"),
    avoid: t("--mark-avoid", "#e05fb4"),
    found: t("--mark-found", "#f0e070"),
  };
  return palette;
}

export function TreeCanvas({
  data,
  states,
  marks,
  matches,
  focus,
  onMark,
}: {
  data: TreeData;
  states: Map<number, NodeState>;
  marks: Marks;
  matches: number[];
  focus: { id: number; n: number } | null;
  onMark: (n: TreeNode, kind: "required" | "avoid") => void;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const view = useRef<View | null>(null);
  const size = useRef({ w: 0, h: 0 });
  // The hovered node and the tooltip's position apart: `draw` depends on the node only (the same object while the
  // pointer stays on it), so a move within a node moves the tooltip without redrawing the tree.
  const [hover, setHover] = useState<TreeNode | null>(null);
  const [tipAt, setTipAt] = useState<{ x: number; y: number } | null>(null);
  const frame = useRef(0);
  const byId = useMemo(() => new Map(data.nodes.map((n) => [n.id, n])), [data]);
  // other ascendancies are drawn faint and can't be hovered
  const ownAsc = data.ascendancy;
  const faint = useCallback((n: TreeNode) => !!n.asc && n.asc !== ownAsc, [ownAsc]);

  const draw = useCallback(() => {
    const c = ref.current,
      v = view.current;
    if (!c || !v) return;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    const dpr = window.devicePixelRatio || 1;
    const { w, h } = size.current;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const C = colours();
    ctx.fillStyle = C.bg;
    ctx.fillRect(0, 0, w, h);
    const req = new Set(marks.required),
      avoid = new Set(marks.avoid),
      found = new Set(matches);
    const inSet = (id: number) => {
      const s = states.get(id);
      return s && s !== "none" ? s : null;
    };
    // edges, batched by colour
    const paths = new Map<string, Path2D>();
    const pathFor = (k: string) => {
      let p = paths.get(k);
      if (!p) paths.set(k, (p = new Path2D()));
      return p;
    };
    for (const e of data.edges) {
      const a = byId.get(e[0]),
        b = byId.get(e[1]);
      if (!a || !b) continue;
      const sa = inSet(a.id),
        sb = inSet(b.id);
      let k: string;
      if (sa && sb)
        k = sa === "removed" || sb === "removed" ? "removed" : sa === "added" || sb === "added" ? "added" : "kept";
      else k = faint(a) || faint(b) ? "dim" : "base";
      const p = pathFor(k);
      const [x1, y1] = toScreen(v, a.x, a.y);
      const [x2, y2] = toScreen(v, b.x, b.y);
      if (e.length >= 5) {
        const [cx, cy] = toScreen(v, e[2], e[3]);
        const { a1, a2, ccw } = arcAngles(a.x, a.y, b.x, b.y, e[2], e[3]);
        p.moveTo(x1, y1);
        p.arc(cx, cy, e[4] * v.scale, a1, a2, ccw);
      } else {
        p.moveTo(x1, y1);
        p.lineTo(x2, y2);
      }
    }
    const lw = Math.max(1, 10 * v.scale);
    for (const [k, p] of paths) {
      ctx.strokeStyle = C[k as keyof Palette];
      ctx.lineWidth = k === "base" || k === "dim" ? lw * 0.6 : lw * 1.6;
      if (k === "removed") ctx.setLineDash([4, 3]);
      ctx.stroke(p);
      ctx.setLineDash([]);
    }
    // nodes
    for (const n of data.nodes) {
      const [x, y] = toScreen(v, n.x, n.y);
      const r = screenRadius(n, v.scale);
      if (x < -r - 10 || y < -r - 10 || x > w + r + 10 || y > h + r + 10) continue;
      const s = inSet(n.id);
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fillStyle = s
        ? C[s]
        : faint(n)
          ? C.dim
          : n.t === "Keystone"
            ? "#5a6170"
            : n.t === "Notable"
              ? "#4a515e"
              : C.base;
      if (s === "removed") {
        ctx.strokeStyle = C.removed;
        ctx.lineWidth = Math.max(1, r * 0.3);
        ctx.stroke();
      } else ctx.fill();
      if (req.has(n.id) || avoid.has(n.id) || found.has(n.id)) {
        ctx.beginPath();
        ctx.arc(x, y, r + Math.max(2.5, r * 0.45), 0, Math.PI * 2);
        ctx.strokeStyle = req.has(n.id) ? C.req : avoid.has(n.id) ? C.avoid : C.found;
        ctx.lineWidth = req.has(n.id) || avoid.has(n.id) ? 2.5 : 1.5;
        ctx.stroke();
        if (avoid.has(n.id)) {
          const d = r + 2;
          ctx.beginPath();
          ctx.moveTo(x - d, y - d);
          ctx.lineTo(x + d, y + d);
          ctx.moveTo(x + d, y - d);
          ctx.lineTo(x - d, y + d);
          ctx.stroke();
        }
      }
    }
    // labels: notables / keystones when zoomed in, class starts and ascendancy names always. Drawn in
    // priority order (the build's class start, other class starts, ascendancies, keystones, notables);
    // a label that would overlap one already drawn is skipped, and each has a dark halo.
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    const rank = (n: TreeNode) =>
      n.t === "ClassStart"
        ? n.id === data.start
          ? 0
          : 1
        : n.t === "AscendClassStart"
          ? 2
          : n.t === "Keystone"
            ? 3
            : 4;
    const cand: { n: TreeNode; x: number; y: number; r: number }[] = [];
    for (const n of data.nodes) {
      const big = n.t === "Keystone" || n.t === "ClassStart" || n.t === "AscendClassStart";
      if (!(big || (n.t === "Notable" && v.scale > 0.09))) continue;
      if (faint(n) && v.scale < 0.05) continue;
      if (n.t === "Keystone" && v.scale < 0.05) continue;
      const [x, y] = toScreen(v, n.x, n.y);
      if (x < -50 || y < -20 || x > w + 50 || y > h + 20) continue;
      cand.push({ n, x, y, r: rank(n) });
    }
    cand.sort((a, b) => a.r - b.r);
    const placed: [number, number, number, number][] = [];
    ctx.lineJoin = "round";
    for (const { n, x, y } of cand) {
      const label = n.t === "ClassStart" ? (n.cls ?? []).join(" / ") : n.t === "AscendClassStart" ? (n.asc ?? "") : n.n;
      const size = n.t === "ClassStart" ? 12 : 11;
      ctx.font = `${size}px Inter, system-ui, sans-serif`;
      const tw = ctx.measureText(label).width;
      const ty = y + screenRadius(n, v.scale) + 3;
      const box: [number, number, number, number] = [x - tw / 2 - 2, ty - 1, x + tw / 2 + 2, ty + size + 2];
      if (placed.some((p) => box[0] < p[2] && box[2] > p[0] && box[1] < p[3] && box[3] > p[1])) continue;
      placed.push(box);
      ctx.strokeStyle = "rgba(14, 16, 19, 0.85)";
      ctx.lineWidth = 3;
      ctx.strokeText(label, x, ty);
      ctx.fillStyle = faint(n) ? "#4a515e" : n.t === "ClassStart" && n.id === data.start ? C.alloc : "#aab2bf";
      ctx.fillText(label, x, ty);
    }
    if (hover) {
      const [x, y] = toScreen(v, hover.x, hover.y);
      ctx.beginPath();
      ctx.arc(x, y, screenRadius(hover, v.scale) + 2, 0, Math.PI * 2);
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
  }, [data, byId, states, marks, matches, hover, faint]);

  // `redraw` stays the same function for the canvas's lifetime (it calls the latest `draw`), so
  // effects depending on it don't re-run on every hover or progress update: re-running the resize
  // effect would reset the canvas size, which clears it and shows blank frames (flicker).
  const drawRef = useRef(draw);
  drawRef.current = draw;
  const dataRef = useRef(data);
  dataRef.current = data;
  const redraw = useCallback(() => {
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => drawRef.current());
  }, []);
  useEffect(redraw, [draw, redraw]);
  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  // size: the backing store only changes when the element's size does (a resize clears the
  // canvas, so it's redrawn at once, not on the next frame); the first size fits the tree
  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    const fit = () => {
      const r = c.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const w = Math.round(r.width * dpr),
        h = Math.round(r.height * dpr);
      if (c.width !== w || c.height !== h) {
        c.width = w;
        c.height = h;
      }
      size.current = { w: r.width, h: r.height };
      if (!view.current && r.width > 0) view.current = fitView(dataRef.current.bounds, r.width, r.height);
      drawRef.current();
    };
    const ro = new ResizeObserver(fit);
    ro.observe(c);
    return () => ro.disconnect();
  }, []);
  useEffect(() => {
    view.current = null; // new tree: refit on the next resize callback
    const c = ref.current;
    if (c && size.current.w) {
      view.current = fitView(data.bounds, size.current.w, size.current.h);
      redraw();
    }
  }, [data]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!focus || !view.current) return;
    const n = byId.get(focus.id);
    if (!n) return;
    view.current = centreOn(view.current, n.x, n.y, size.current.w, size.current.h, Math.max(view.current.scale, 0.15));
    redraw();
  }, [focus, byId, redraw]);

  // pan / zoom / hover / click
  const drag = useRef<{ x: number; y: number; ox: number; oy: number; moved: boolean } | null>(null);
  const local = (e: { clientX: number; clientY: number }) => {
    const r = ref.current!.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top] as const;
  };
  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      if (!view.current) return;
      const [x, y] = local(e);
      view.current = zoomAt(view.current, x, y, Math.exp(-e.deltaY * 0.0015));
      redraw();
    };
    c.addEventListener("wheel", wheel, { passive: false });
    return () => c.removeEventListener("wheel", wheel);
  }, [redraw]);

  return (
    <>
      <canvas
        ref={ref}
        className="tree-canvas"
        onMouseDown={(e) => {
          if (e.button !== 0 || !view.current) return;
          drag.current = { x: e.clientX, y: e.clientY, ox: view.current.ox, oy: view.current.oy, moved: false };
        }}
        onMouseMove={(e) => {
          const d = drag.current;
          if (d && view.current) {
            const dx = e.clientX - d.x,
              dy = e.clientY - d.y;
            if (Math.abs(dx) + Math.abs(dy) > 4) d.moved = true;
            if (d.moved) {
              view.current = { ...view.current, ox: d.ox + dx, oy: d.oy + dy };
              setHover(null);
              redraw();
              return;
            }
          }
          if (!view.current) return;
          const [x, y] = local(e);
          const n = hitTest(data.nodes, view.current, x, y, faint);
          setHover(n);
          if (n) setTipAt({ x, y });
        }}
        onMouseUp={(e) => {
          const d = drag.current;
          drag.current = null;
          if (e.button !== 0 || (d && d.moved) || !view.current) return;
          const [x, y] = local(e);
          const n = hitTest(data.nodes, view.current, x, y, faint);
          if (n) onMark(n, e.shiftKey ? "avoid" : "required");
        }}
        onMouseLeave={() => {
          drag.current = null;
          setHover(null);
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          if (!view.current) return;
          const [x, y] = local(e);
          const n = hitTest(data.nodes, view.current, x, y, faint);
          if (n) onMark(n, "avoid");
        }}
      />
      {hover && tipAt && (
        <NodeTip n={hover} x={tipAt.x} y={tipAt.y} state={states.get(hover.id)} marks={marks} data={data} />
      )}
    </>
  );
}

function NodeTip({
  n,
  x,
  y,
  state,
  marks,
  data,
}: {
  n: TreeNode;
  x: number;
  y: number;
  state?: NodeState;
  marks: Marks;
  data: TreeData;
}) {
  const tags = [
    n.t === "Normal"
      ? null
      : n.t === "AscendClassStart"
        ? "Ascendancy start"
        : n.t === "ClassStart"
          ? "Class start"
          : n.t,
    n.asc,
    state === "added"
      ? "added by the optimiser"
      : state === "removed"
        ? "removed by the optimiser"
        : state
          ? "allocated"
          : null,
    marks.required.includes(n.id) ? "required" : marks.avoid.includes(n.id) ? "avoid" : null,
    data.weapon[String(n.id)] ? `weapon set ${data.weapon[String(n.id)]}` : null,
    data.free?.includes(n.id) ? "in a jewel's radius: allocatable without a connection" : null,
  ].filter(Boolean);
  return (
    <div className="tree-tip" style={{ left: x + 16, top: y + 12 }}>
      <div className="tree-tip-name">{n.t === "ClassStart" ? (n.cls ?? []).join(" / ") : n.n}</div>
      {tags.length > 0 && <div className="muted small">{tags.join(" · ")}</div>}
      {n.sd.map((l, i) => (
        <div key={i} className="tree-tip-line">
          {l}
        </div>
      ))}
      {n.attr && state == null && (
        <div className="muted small">Choose Strength, Dexterity or Intelligence when allocated</div>
      )}
    </div>
  );
}
