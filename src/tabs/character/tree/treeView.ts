// Pure helpers behind the Tree tab's canvas (src/Tree.tsx): the view transform, zoom, arc
// geometry, hit testing, which nodes can be marked, and node states.
import type { OptimiseResult, TreeData, TreeFloor, TreeNode, TreeSkills, TreeWeight } from "../../../api/tree";
import type { PobBuild } from "../../../api/pob";

/** screen = tree × scale + offset (tree units, y down like the screen). */
export interface View {
  scale: number;
  ox: number;
  oy: number;
}

const MIN_SCALE = 0.005;
const MAX_SCALE = 2;

/** The whole tree (bounds = [minX, minY, maxX, maxY]) centred in a w × h canvas. */
export function fitView(bounds: [number, number, number, number], w: number, h: number, margin = 0.04): View {
  const [x0, y0, x1, y1] = bounds;
  const bw = Math.max(1, x1 - x0),
    bh = Math.max(1, y1 - y0);
  const scale = clampScale(Math.min(w / bw, h / bh) * (1 - 2 * margin));
  return { scale, ox: w / 2 - ((x0 + x1) / 2) * scale, oy: h / 2 - ((y0 + y1) / 2) * scale };
}

function clampScale(s: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, s));
}

export function toScreen(v: View, x: number, y: number): [number, number] {
  return [x * v.scale + v.ox, y * v.scale + v.oy];
}

export function toTree(v: View, sx: number, sy: number): [number, number] {
  return [(sx - v.ox) / v.scale, (sy - v.oy) / v.scale];
}

/** Zoom by `factor` keeping the tree point under (sx, sy) where it is. */
export function zoomAt(v: View, sx: number, sy: number, factor: number): View {
  const scale = clampScale(v.scale * factor);
  const [tx, ty] = toTree(v, sx, sy);
  return { scale, ox: sx - tx * scale, oy: sy - ty * scale };
}

/** The view with tree point (x, y) at the canvas centre, at `scale` (default: unchanged). */
export function centreOn(v: View, x: number, y: number, w: number, h: number, scale = v.scale): View {
  const s = clampScale(scale);
  return { scale: s, ox: w / 2 - x * s, oy: h / 2 - y * s };
}

/** Start / end angles and direction for the short arc from (x1, y1) to (x2, y2) around (cx, cy). */
export function arcAngles(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  cx: number,
  cy: number,
): { a1: number; a2: number; ccw: boolean } {
  const a1 = Math.atan2(y1 - cy, x1 - cx);
  let d = Math.atan2(y2 - cy, x2 - cx) - a1;
  while (d > Math.PI) d -= 2 * Math.PI;
  while (d <= -Math.PI) d += 2 * Math.PI;
  return { a1, a2: a1 + d, ccw: d < 0 };
}

/** Drawn radius in tree units (roughly PoB's frame sizes). */
function nodeRadius(t: string): number {
  switch (t) {
    case "Keystone":
      return 60;
    case "Notable":
      return 40;
    case "Socket":
      return 40;
    case "ClassStart":
      return 90;
    case "AscendClassStart":
      return 45;
    default:
      return 24;
  }
}

/** Smallest drawn radius in pixels, so the tree stays visible zoomed out. */
function minPx(t: string): number {
  return t === "Keystone" || t === "ClassStart" ? 3.5 : t === "Notable" || t === "Socket" ? 2.2 : 1.3;
}

export function screenRadius(n: TreeNode, scale: number): number {
  return Math.max(nodeRadius(n.t) * scale, minPx(n.t));
}

/** The node under (sx, sy), if any (nearest within its drawn radius + 3 px). Hidden nodes skipped. */
export function hitTest(
  nodes: TreeNode[],
  v: View,
  sx: number,
  sy: number,
  hidden?: (n: TreeNode) => boolean,
): TreeNode | null {
  let best: TreeNode | null = null;
  let bd = Infinity;
  for (const n of nodes) {
    if (hidden?.(n)) continue;
    const [x, y] = toScreen(v, n.x, n.y);
    const d = Math.hypot(x - sx, y - sy);
    if (d <= screenRadius(n, v.scale) + 3 && d < bd) {
      best = n;
      bd = d;
    }
  }
  return best;
}

/** Why the optimiser can't be asked to allocate (or avoid) this node; null when it can. */
export function markBlock(n: TreeNode, data: TreeData): string | null {
  if (n.t === "ClassStart") return "class starts can't be marked";
  if (n.asc || n.t === "AscendClassStart") return "ascendancy nodes are kept as in your build";
  if (n.iso) return "this node is linked to nothing in the tree data";
  if (data.weapon[String(n.id)] != null) return "weapon-set points are kept as in your build";
  if (data.floating.includes(n.id)) return "this node is allocated through a jewel (no connection); it's kept";
  if (n.lock?.length) {
    const alloc = new Set(data.alloc);
    if (!n.lock.every((id) => alloc.has(id))) return "locked behind a node your build hasn't allocated";
  }
  return null;
}

export type NodeState = "kept" | "added" | "removed" | "alloc" | "none";

/** A node's state: with a result shown, kept / added / removed against the tree it was run on
 * (`runAlloc`, default the current one); without, allocated or not. */
export function nodeStates(
  data: TreeData,
  result: OptimiseResult | null,
  showResult: boolean,
  runAlloc?: number[],
): Map<number, NodeState> {
  const m = new Map<number, NodeState>();
  if (!result || !showResult) {
    for (const id of data.alloc) m.set(id, "alloc");
    return m;
  }
  const removed = new Set(result.removed);
  for (const id of runAlloc ?? data.alloc) m.set(id, removed.has(id) ? "removed" : "kept");
  for (const id of result.added) m.set(id, "added");
  return m;
}

/** Node ids whose name or a stat line contains every word of `q` (case-insensitive). */
export function searchNodes(nodes: TreeNode[], q: string): number[] {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  return nodes
    .filter((n) => {
      const text = (n.n + "\n" + n.sd.join("\n")).toLowerCase();
      return words.every((w) => text.includes(w));
    })
    .map((n) => n.id);
}

/** The last optimiser result, kept (also across restarts) until cleared or replaced by the next run:
 * one result, a view preference like the marks, not a history. `alloc` = the tree it was run on (for
 * its kept / added / removed view), `build` = `buildKey` of the build it was run against. */
export interface SavedResult {
  result: OptimiseResult;
  alloc: number[];
  build: string;
}

export const RESULT_KEY = "tree.result";

/** What tells two saved builds apart for "this result is from an earlier build". */
export function buildKey(b: PobBuild | null | undefined): string {
  if (!b) return "";
  return JSON.stringify([
    b.class,
    b.ascendancy,
    b.level,
    b.nodes,
    b.main_skill,
    b.items.map((i) => i.name),
    b.base[b.dps_stat] ?? null,
    b.base.TotalEHP ?? null,
  ]);
}

export function parseSavedResult(raw: string | null): SavedResult | null {
  try {
    const v = JSON.parse(raw ?? "null");
    if (
      v &&
      typeof v === "object" &&
      v.result &&
      Array.isArray(v.result.nodes) &&
      Array.isArray(v.result.added) &&
      Array.isArray(v.result.removed) &&
      Array.isArray(v.alloc) &&
      typeof v.build === "string"
    )
      return v as SavedResult;
  } catch {
    /* unreadable: none */
  }
  return null;
}

/** Marks per class (a Ranger's required nodes don't apply to a Witch). */
export interface Marks {
  required: number[];
  avoid: number[];
}

export function marksKey(cls: string): string {
  return `tree.marks.${cls}`;
}

export function parseMarks(raw: string | null): Marks {
  try {
    const v = JSON.parse(raw ?? "null");
    const ids = (a: unknown) => (Array.isArray(a) ? a.filter((x): x is number => Number.isInteger(x)) : []);
    if (v && typeof v === "object") return { required: ids(v.required), avoid: ids(v.avoid) };
  } catch {
    /* unreadable: no marks */
  }
  return { required: [], avoid: [] };
}

/** Left click: required on / off (and off avoid). Right click: avoid on / off (and off required). */
export function toggleMark(m: Marks, id: number, kind: "required" | "avoid"): Marks {
  const other = kind === "required" ? "avoid" : "required";
  const has = m[kind].includes(id);
  return {
    [kind]: has ? m[kind].filter((x) => x !== id) : [...m[kind], id],
    [other]: m[other].filter((x) => x !== id),
  } as unknown as Marks;
}

/** The points a run may spend by default: what the character has at its level (PoB's count, every
 * quest point taken), never fewer than it has allocated; without a saved build, the allocated ones. */
export function defaultBudget(t: Pick<TreeData, "points" | "available">, hasBuild: boolean): number {
  return hasBuild ? Math.max(t.points, t.available ?? 0) : t.points;
}

/** Relative change in percent, or the absolute change when the base is 0. */
export function change(before: number | undefined, after: number | undefined): { pct: number | null; abs: number } {
  const b = before ?? 0,
    a = after ?? 0;
  return { pct: b !== 0 ? ((a - b) / Math.abs(b)) * 100 : null, abs: a - b };
}

/** The skill whose DPS is optimised by default: the one picked before (by label), else the build's
 * main skill if PoB gives it DPS, else the skill with the most DPS, else the main skill. */
export function defaultDpsSkill(sk: TreeSkills, savedLabel: string | null): number {
  // skills the character is too low a level for (another character's, kept by PoB's import) are
  // never the default
  const usable = sk.list.filter((g) => g.needs_level == null);
  const saved = savedLabel != null ? usable.find((g) => g.label === savedLabel) : undefined;
  if (saved) return saved.index;
  const main = usable.find((g) => g.index === sk.main);
  if (main && main.dps > 0) return main.index;
  const best = [...usable].sort((a, b) => b.dps - a.dps)[0];
  return best && best.dps > 0 ? best.index : sk.main;
}

/** PoB stats that "dps" (the build's DPS stat for the picked skill) already stands for: FullDPS when
 * the build doesn't use Full DPS (it's 0 then) and CombinedDPS; FullDPS alone when it does. */
export function dpsAliases(usesFullDps: boolean): string[] {
  return usesFullDps ? ["FullDPS"] : ["FullDPS", "CombinedDPS"];
}

/** Weights and floors with those aliases turned into "dps"; weights on the same stat merged (summed:
 * the objective adds them anyway), zero weights dropped. */
export function normaliseDps(
  weights: TreeWeight[],
  floors: TreeFloor[],
  usesFullDps: boolean,
): { weights: TreeWeight[]; floors: TreeFloor[] } {
  const alias = new Set(dpsAliases(usesFullDps));
  const ws: TreeWeight[] = [];
  for (const w of weights) {
    const stat = alias.has(w.stat) ? "dps" : w.stat;
    const prev = ws.find((x) => x.stat === stat);
    if (prev) prev.weight += w.weight;
    else ws.push({ stat, weight: w.weight });
  }
  return {
    weights: ws.filter((w) => w.weight !== 0),
    floors: floors.map((f) => (alias.has(f.stat) ? { ...f, stat: "dps" } : f)),
  };
}
