// The solver panel's answer views: Steps (the plan in steps, with the likeliest way through's detail),
// Milestones / What to do (the milestone graph with its decision tables, or every situation by move),
// the bricks; rendered by CraftPlanPanel.tsx.
import { useLayoutEffect, useRef, useState } from "react";
import { fmtPrice, prefs } from "./api";
import type { Milestone, Outcome, Playbook, PlanInput, RouteRow, Salvage, Target } from "./craftPlanner";
import type { PriceFocus } from "./craftRecipes";
import type { Pool } from "./craftSim";
import { QuickPrice } from "./QuickPrice";
import { baseItemOf, finishedCheck, openOnSite, targetsCheck, targetsName, type ItemCheck } from "./stageCheck";
import { Help } from "./Help";
import { MoveIcons } from "./icons";
import { RESTART_ITEM_LABEL } from "./craftCheck";
import { mergeSituations, MergedCard, parseLabel, RuleWhen, shortTarget, SideCell, SIDE_TITLE, StateItem, type CardCtx } from "./stateLabel";
import { affixDelta } from "./craftSim";

export const fmt = (v: number) => (v >= 1e11 ? "never (no route)" : `${fmtPrice(v)} div`);

export const pctOf = (p: number) => (p >= 0.995 ? "100%" : p >= 0.1 ? `${Math.round(p * 100)}%` : p >= 0.001 ? `${(p * 100).toFixed(1)}%` : "<0.1%");
export const KIND: Record<Outcome["kind"], [string, string]> = {
  forward: ["closer", "Less left to pay than before the move"],
  done: ["done", "Every target is on the item"],
  same: ["no change", "Nothing changed: use the move again"],
  "no closer": ["no closer", "As much or more left to pay than before the move: carry on with the move shown"],
  bricked: ["bricked", "Rolling on costs more than recovering: annul back down or start over"],
};
export const range = (lo: number, hi: number) => (hi - lo < 0.005 * Math.max(1, hi) ? fmt(lo) : `${fmtPrice(lo)}–${fmt(hi)}`);
/** A move explained: why it won (the next best and a new base) and where it lands, with what's next. */
export function StepDetail({ r, first }: { r: RouteRow; first: boolean }) {
  return (
    <div className="cp-sc-body">
      <div>
        <span className="cp-sc-k">Use</span> <b>{r.move}</b> <span className="muted">({fmtPrice(r.cost)} div each)</span>
      </div>
      <div className="small-label">
        <span className="cp-sc-k">Why</span> it leaves the least to pay: <b>{fmt(r.q)}</b> to finish on average.
        {r.alts.length > 0 && (
          <>
            {" "}
            Next best:{" "}
            {r.alts.map((a, j) => (
              <span key={a.label}>
                {j > 0 && " · "}
                {a.label === "Start over on a new base" ? "a new base" : a.label === RESTART_ITEM_LABEL ? "another starting item" : a.label} {fmt(a.q)}
                {a.bound ? " or more" : ""} <span className="muted">(+{fmtPrice(a.q - r.q)})</span>
              </span>
            ))}
            .
          </>
        )}
        {first && r.fresh != null && r.alts.every((a) => !a.label.startsWith("Start over")) && r.state !== "a new base" && <> Starting over: {fmt(r.fresh)}.</>}
      </div>
      <table className="cp-outcomes">
        <tbody>
          {r.outcomes.map((o, j) => (
            <tr key={j}>
              <td className="num">{pctOf(o.p)}</td>
              <td>
                <span className={`cp-kind cp-kind-${o.kind.replace(" ", "-")}`} title={KIND[o.kind][1]}>
                  {KIND[o.kind][0]}
                </span>
              </td>
              <td>
                {o.kind === "done" ? <b>Done</b> : <>then {o.kind === "same" ? "the same move" : <b>{o.then}</b>}</>}
                <div className="muted small-label">
                  {o.states.map((st) => (
                    <div key={st}>{st}</div>
                  ))}
                  {o.more ? <div>and {o.more} more like it</div> : null}
                </div>
              </td>
              <td className="num muted" title="Expected divine to finish from there">
                {o.kind === "done" ? "" : `${range(o.lo, o.hi)} left`}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
/** A solver label as three table cells: the item (rarity, targets), unwanted prefixes, unwanted suffixes. */
function StateCells({ label }: { label: string }) {
  const p = parseLabel(label);
  return (
    <>
      <td className="small-label">
        <StateItem label={label} parts={p} />
      </td>
      <td className="num small-label">{p && p.base !== "a new base" ? <SideCell side={p.sides[0]} /> : null}</td>
      <td className="num small-label">{p && p.base !== "a new base" ? <SideCell side={p.sides[1]} /> : null}</td>
    </>
  );
}
type Rule = Milestone["rules"][number];
/** A decision-table line that plays one move (or one move 98% of the time). */
const oneMove = (r: Rule) => r.moves.length === 1 || r.moves[0][1] >= 0.98;
/** What a line says to do, as a key: lines saying the same go under one heading. A line whose move
 * depends on details it can't name stays on its own (null). */
const useKey = (r: Rule) => (oneMove(r) ? "m:" + r.moves[0][0] : r.split ? `s:${r.split.yes}\n${r.split.test}\n${r.split.no}` : null);
/** A stage's lines grouped by what they say to do ("use Chaos Orb when the item is A, B or C"), in
 * the order each move is first met (the lines' order: the item getting further along); each line
 * with its index in `rules`. */
export function groupRules(rules: Rule[]): { rules: [Rule, number][]; times: number }[] {
  const out: { rules: [Rule, number][]; times: number }[] = [];
  const at = new Map<string, number>();
  rules.forEach((r, k) => {
    const key = useKey(r);
    const g = key == null ? undefined : at.get(key);
    if (g === undefined) {
      if (key != null) at.set(key, out.length);
      out.push({ rules: [[r, k]], times: r.times });
    } else {
      out[g].rules.push([r, k]);
      out[g].times += r.times;
    }
  });
  return out;
}
/** A group's heading: "Use <move>", the split ("X if …; otherwise Y") or a lone line's mix of moves. */
export function RuleUse({ rules, items, icons, openable }: { rules: Rule[]; items: Map<string, string[]>; icons: Record<string, string>; openable?: boolean }) {
  const r = rules[0];
  const all = rules.reduce((a, x) => a + x.times, 0);
  const agree = r.split ? rules.reduce((a, x) => a + (x.split?.agree ?? 1) * x.times, 0) / Math.max(all, 1e-12) : 1;
  return (
    <span className="cp-rule-use">
      <span className="muted">Use </span>
      <MoveIcons items={items.get(r.moves[0][0])} icons={icons} size={16} />
      {oneMove(r) ? (
        <>
          <b>{r.moves[0][0]}</b>
          {rules.some((x) => x.moves.length > 1) && <span className="muted"> (almost always)</span>}
        </>
      ) : r.split ? (
        <>
          <b>{r.split.yes}</b> if {r.split.test}; otherwise <b>{r.split.no}</b>
          {agree < 0.995 && <span className="muted"> (right {pctOf(agree)} of the time)</span>}
        </>
      ) : (
        <>
          {r.moves.slice(0, 3).map(([mv, sh], k) => (
            <span key={k}>
              {k > 0 ? " or " : ""}
              <b>{mv}</b> <span className="muted">{pctOf(sh)}</span>
            </span>
          ))}
          <span className="cp-ms-mixed"> (depends on details{openable ? ": open the line" : ""})</span>
        </>
      )}
      {rules.length > 1 && <span className="muted"> · {rules.length} situations</span>}
    </span>
  );
}
/** The policy as "use this move when your item looks like one of these", with how often per finished item. */
export function PlaybookTable({ pb, fromItem, items, icons, bare }: { pb: Playbook; fromItem: boolean; items: Map<string, string[]>; icons: Record<string, string>; bare?: boolean }) {
  // The rows grouped by move, largest spend first (a move's rows too).
  const groups: { move: string; rows: Playbook["rows"]; times: number; spend: number }[] = [];
  for (const r of pb.rows) {
    let g = groups.find((x) => x.move === r.move);
    if (!g) groups.push((g = { move: r.move, rows: [], times: 0, spend: 0 }));
    g.rows.push(r);
    g.times += r.times;
    g.spend += r.spend;
  }
  groups.sort((a, b) => b.spend - a.spend);
  for (const g of groups) g.rows.sort((a, b) => b.spend - a.spend);
  const top = Math.max(...groups.map((g) => g.spend), 1e-12);
  const n = (t: number) => (t >= 10 ? t.toFixed(0) : t.toFixed(2));
  return (
    <>
      {!bare && <div className="cr-label">Every situation by move {fromItem ? "(from your item)" : ""}</div>}
      <div className="muted small-label">
        Each move the best play uses, the situations it's used in, and per finished item how many times you'll be in them and what they spend ({fmtPrice(pb.spend)} div in all, {pb.bases.toFixed(pb.bases < 10 ? 2 : 0)} bases{pb.partial ? "; partial: too many states to follow them all" : ""}). Largest spend first.
      </div>
      <table className="cp-playbook">
        <thead>
          <tr>
            <th>When the item is</th>
            <th className="num sl-h" title={SIDE_TITLE}>unwanted prefixes</th>
            <th className="num sl-h" title={SIDE_TITLE}>unwanted suffixes</th>
            <th className="num" title="Expected times per finished item">Times</th>
            <th className="num" title="Divine spent here per finished item">Div</th>
            <th />
          </tr>
        </thead>
        {groups.map((g) => (
          <tbody key={g.move} className="cp-pb-group">
            <tr className="cp-pb-head">
              <td colSpan={3}>
                <span className="muted">Use </span>
                <MoveIcons items={items.get(g.move)} icons={icons} size={16} />
                <b>{g.move}</b>
                {g.rows.length > 1 && <span className="muted"> · {g.rows.length} situations</span>}
              </td>
              <td className="num">{g.rows.length > 1 ? n(g.times) : ""}</td>
              <td className="num">{g.rows.length > 1 ? fmtPrice(g.spend) : ""}</td>
              <td>
                <span className="cp-bar cp-bar-s">
                  <span style={{ width: `${((100 * g.spend) / top).toFixed(0)}%` }} />
                </span>
              </td>
            </tr>
            {g.rows.map((r, i) => (
              <tr key={i} className="cp-pb-row">
                <StateCells label={r.state} />
                <td className="num">{n(r.times)}</td>
                <td className="num">{fmtPrice(r.spend)}</td>
                <td />
              </tr>
            ))}
          </tbody>
        ))}
        {pb.more > 0 && (
          <tbody>
            <tr>
              <td className="muted small-label" colSpan={4}>
                and {pb.more} more situations
              </td>
              <td className="num muted">{fmtPrice(pb.more_spend)}</td>
              <td />
            </tr>
          </tbody>
        )}
      </table>
    </>
  );
}

export const times = (n: number) => (n >= 10 ? n.toFixed(0) : n >= 0.995 ? n.toFixed(1) : n.toFixed(2));
/** What the milestone view needs to price items the craft passes through (the solved request's goal). */
export type CheckCtx = {
  league: string;
  pool: Pool;
  input: PlanInput;
  onPriceCheck: (text: string, focus?: PriceFocus | null) => void;
  /** Prices typed or checked: "done" (the finished item), "s:<fractured>" (a stage's item), "b:<targets>|<fractured>" (a brick). */
  prices: Record<string, string>;
  setPrice: (k: string) => (v: string) => void;
  /** The sales the shown solve counted, and a re-solve counting this list. */
  counted: Salvage[];
  /** Absent: the sales can't be counted here (a saved solve in the Crafts view: re-solving is the Solver's). */
  onCount?: (list: Salvage[]) => void;
  /** Sets of targets the solve merged as interchangeable (labels name one of each set). */
  merged: number[][];
  /** Expected cost of a finished item from a new base, the base included: what an item part-way is
   * worth as a starting item is this less what's left to pay from it. */
  freshCost: number | null;
  /** The base's granted skill (one of a list) the items are priced with; null = any. */
  granted: string | null;
  /** The amulet's anointment the finished item gets (not part of the solve: instilled at the end), and
   * its three emotions' cost (null = unpriced); null = none. */
  anoint?: { name: string; cost: number | null } | null;
  /** A Twisted / Distorted Amulet's notables the items are priced with (null = any). */
  notables?: (string | null)[];
};
/** The finished item's trade check from a solve's request (groups with their need on each member). */
export function finishedOf(ctx: CheckCtx): ItemCheck | null {
  const targets = ctx.input.targets.map((t) => (t.group != null ? { ...t, need: ctx.input.groups?.[t.group]?.need ?? 1 } : t));
  return finishedCheck({ targets, base: ctx.input.base ?? null, ilvl: ctx.input.ilvl, summary: "the finished item", allow: ctx.input.allow, granted: ctx.granted ?? undefined, anoint: ctx.anoint?.name, notables: ctx.notables?.map((n) => n ?? "") }, ctx.pool);
}
const stageKey = (fr: number[]) => `s:${fr.join(",")}`;
const brickKey = (t: number[], fr: number[]) => `b:${t.join(",")}|${fr.join(",")}`;
/** The typed stage and brick prices as sales the solve can count. A merged target (unfractured) stands
 * for any of its set: such an entry is counted for every way its set's members can fill it. */
function salvageOf(prices: Record<string, string>, merged: number[][] = []): Salvage[] {
  return expandMerged(salvageRaw(prices), merged);
}
function expandMerged(list: Salvage[], merged: number[][]): Salvage[] {
  const subsets = (xs: number[], k: number): number[][] => (k === 0 ? [[]] : xs.flatMap((x, i) => subsets(xs.slice(i + 1), k - 1).map((r) => [x, ...r])));
  const out: Salvage[] = [];
  for (const e of list) {
    // Within a merged set a label names one member for "any of them": fractured members too (a priced
    // "Fire Resistance (fractured)" is any one resistance fractured), else the sale list isn't symmetric,
    // the solve unmerges the set and only the named member's bricks get the credit.
    const inMerged = (i: number) => merged.some((g) => g.length > 1 && g.includes(i));
    let alts: { t: number[]; f: number[] }[] = [{ t: e.targets.filter((i) => !inMerged(i)), f: e.fractured.filter((i) => !inMerged(i)) }];
    for (const g of merged) {
      if (g.length < 2) continue;
      const kf = e.fractured.filter((i) => g.includes(i)).length;
      const ku = e.targets.filter((i) => g.includes(i) && !e.fractured.includes(i)).length;
      if (!kf && !ku) continue;
      alts = alts.flatMap((a) =>
        subsets(g, kf).flatMap((fs) =>
          subsets(
            g.filter((i) => !fs.includes(i)),
            ku,
          ).map((us) => ({ t: [...a.t, ...fs, ...us], f: [...a.f, ...fs] })),
        ),
      );
    }
    for (const a of alts) out.push({ targets: [...a.t].sort((x, y) => x - y), fractured: [...a.f].sort((x, y) => x - y), price: e.price });
  }
  const seen = new Set<string>();
  return out.filter((e) => {
    const k = JSON.stringify(e);
    return !seen.has(k) && (seen.add(k), true);
  });
}
function salvageRaw(prices: Record<string, string>): Salvage[] {
  const ids = (x: string) => (x === "" ? [] : x.split(",").map(Number));
  const out: Salvage[] = [];
  for (const [k, v] of Object.entries(prices)) {
    const price = num(v);
    if (price == null || price <= 0) continue;
    if (k.startsWith("s:")) out.push({ targets: ids(k.slice(2)), fractured: ids(k.slice(2)), price });
    else if (k.startsWith("b:")) {
      const [t, f] = k.slice(2).split("|");
      out.push({ targets: ids(t), fractured: ids(f ?? ""), price });
    }
  }
  return out.filter((e) => e.targets.length > 0).sort((a, b) => a.targets.join().localeCompare(b.targets.join()) || a.fractured.join().localeCompare(b.fractured.join()));
}

/** Trade site ↗ / Trade tab / check for an item, and the price you'd get for it (typed or filled by the check). */
export function ItemPrice({ ctx, get, what, price, onPrice, compact }: { ctx: CheckCtx; get: () => ItemCheck | null; what: string; price: string; onPrice: (v: string) => void; compact?: boolean }) {
  const [err, setErr] = useState<string | null>(null);
  return (
    <span className="cp-itemprice">
      <button
        title={`Open the trade search for ${what} in your browser (signed in there). The app sends nothing.`}
        onClick={() => {
          const g = get();
          if (g) openOnSite(ctx.league, g).catch((e) => setErr(String(e)));
        }}
      >
        {compact ? "↗" : "Trade site ↗"}
      </button>
      {!compact && <button
        title={`Fill the Trade tab's filters for ${what}. Nothing is searched until you press Search there.`}
        onClick={() => {
          const g = get();
          if (g) ctx.onPriceCheck(g.text, g.focus);
        }}
      >
        Trade tab
      </button>}
      <QuickPrice league={ctx.league} get={get} onPrice={(v) => onPrice(String(v))} what={what} compact />
      <label className="numin" title="What you'd get for it: typed, or filled by check (the cheapest instant-buyout ask)">
        {compact ? "" : "sells for "}<input type="text" inputMode="decimal" placeholder="price" value={price} onChange={(e) => onPrice(e.target.value)} style={{ width: 64 }} /> div
      </label>
      {err && <span className="error">{err}</span>}
    </span>
  );
}
const num = (t: string | undefined) => (t != null && t.trim() !== "" && Number.isFinite(Number(t.replace(",", "."))) ? Number(t.replace(",", ".")) : null);

/** The craft as stages of what's fractured, top to bottom, each with what to do there; arrows measured
 * from the laid-out cards. `flat`: a craft with one stage (nothing gets fractured) shows that stage's
 * decisions alone, without the graph or its progress table (the Steps view has the same items).
 * `pictures`: decision tables as item pictures, else text columns. */
export function MilestoneGraph({ pb, fromItem, items, icons, ctx, pictures, flat }: { pb: Playbook; fromItem: boolean; items: Map<string, string[]>; icons: Record<string, string>; ctx?: CheckCtx | null; pictures: boolean; flat?: boolean }) {
  const ms = pb.milestones;
  // Prices for the finished item and items at a stage: what selling instead of carrying on would get
  // (the panel keeps them, `CheckCtx`).
  const prices = ctx?.prices ?? {};
  const setPrice = (k: string) => ctx?.setPrice(k) ?? (() => {});
  // Soft milestones: items whose targets good play keeps until done at least this often (a view
  // setting, pref solver.softPct).
  const [softPct, setSoftPct] = useState(() => {
    const v = Number(prefs.getStr("solver.softPct"));
    return Number.isFinite(v) && v >= 50 && v <= 100 ? v : 90;
  });
  const cardCtx: CardCtx | null = (() => {
    if (!ctx) return null;
    const b = baseItemOf(ctx.pool, ctx.input.base ?? null);
    const half = Math.max(1, Math.floor(ctx.pool.base.max_affix / 2));
    const d = affixDelta(b?.implicits ?? []);
    const magic = (x: number) => (x < 0 ? Math.max(0, 1 + x) : 1);
    return {
      side: new Map(ctx.input.targets.map((t) => [shortTarget(t.text), t.affix] as [string, "prefix" | "suffix"])),
      limits: { rare: [Math.max(0, half + d[0]), Math.max(0, half + d[1])], magic: [magic(d[0]), magic(d[1])] },
      baseName: b?.name ?? ctx.pool.base.name,
    };
  })();
  const isSoft = (r: Milestone["rungs"][0]) => r.targets.length > 0 && r.hold * 100 >= softPct - 1e-9;
  const worthOf = (r: Milestone["rungs"][0]) => (ctx?.freshCost != null ? ctx.freshCost - r.value : null);
  const tg: Target[] = ctx?.input.targets ?? [];
  const note = (what: string) => `Solver: ${what}`;
  const stageGet = (m: Milestone) => () => (ctx ? targetsCheck(ctx.pool, ctx.input.base ?? null, ctx.input.ilvl, tg, m.fractured, m.fractured, note(`an item at the stage "${m.label}"`), ctx.merged, ctx.granted, ctx.notables, !!ctx.input.allow.magicOnly) : null);
  // The finished item's sale, less its anointment's emotions (instilled after the craft): what
  // finishing nets against what's left to pay.
  const anointCost = ctx?.anoint?.cost ?? 0;
  const sSale = num(prices.done);
  const sFinished = sSale != null ? sSale - anointCost : null;
  const layers = [...new Set(ms.map((m) => m.locked))].sort((a, b) => a - b);
  // Rows by fractured count (only grows: top to bottom is progress); within a row the way forward first:
  // a target fractured, then an unwanted mod fractured, then dead, each the likeliest first.
  const rank = (m: Milestone) => (m.done ? 0 : m.dead ? 3 : m.good ? 1 : 2);
  const rows = layers.map((l) => ms.map((m, i) => [m, i] as [Milestone, number]).filter(([m]) => m.locked === l).sort((a, b) => rank(a[0]) - rank(b[0]) || b[0].entries - a[0].entries));
  const layerOf = new Map(rows.flatMap((r, k) => r.map(([, i]) => [i, k] as [number, number])));
  const links = pb.edges.filter((e) => e.to !== null && layerOf.has(e.from) && layerOf.has(e.to));
  const skips = links.filter((e) => layerOf.get(e.to!)! - layerOf.get(e.from)! > 1);
  const GUTTER = skips.length ? 18 + 14 * skips.length : 0;
  const box = useRef<HTMLDivElement>(null);
  const cards = useRef(new Map<number, HTMLDivElement>());
  const [geo, setGeo] = useState<{ w: number; h: number; paths: { d: string; w: number; lx: number; ly: number; t: string }[] } | null>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => {
      const o = el.getBoundingClientRect();
      const r = (i: number) => {
        const c = cards.current.get(i)?.getBoundingClientRect();
        return c ? { l: c.left - o.left, t: c.top - o.top, w: c.width, h: c.height } : null;
      };
      // Spread a card's arrows along its bottom (out) and top (in) edges, in the left-to-right order of
      // the cards at their other ends, so arrows leaving one card don't cross each other; gutter
      // arrows (skipping a row) leave and arrive at the left-most slots, next to the gutter.
      const mid = (i: number) => {
        const c = r(i);
        return c ? c.l + c.w / 2 : 0;
      };
      const slot = (e: (typeof links)[0], key: "from" | "to") => {
        const other = key === "from" ? "to" : "from";
        const pos = (x: (typeof links)[0]) => (skips.includes(x) ? -1e9 + skips.indexOf(x) : mid(x[other]!));
        const same = links.filter((x) => x[key] === e[key]).sort((p, q) => pos(p) - pos(q));
        return (same.indexOf(e) + 1) / (same.length + 1);
      };
      const HEAD = 8; // the arrowhead's length: lines stop short of the card and the head covers the rest
      const paths = links.flatMap((e) => {
        const a = r(e.from), b = r(e.to!);
        if (!a || !b) return [];
        const share = e.flow / Math.max(ms[e.from].entries, 1e-12);
        const w = 1.25 + 1.75 * Math.min(1, share);
        const lane = skips.indexOf(e);
        const x1 = a.l + a.w * slot(e, "from"), y1 = a.t + a.h, x2 = b.l + b.w * slot(e, "to"), y2 = b.t - 1 - HEAD;
        // the share label just under the source card, on its own line's start
        const label = { lx: x1, ly: y1 + 15, t: pctOf(share) };
        if (lane >= 0) {
          // Down the left gutter past the rows in between, corners rounded.
          // It turns right under the card, where the other arrows still run straight down, so it
          // doesn't cross them; its label goes on the gutter.
          const gx = 6 + 14 * lane, ya = y1 + 9 + 4 * lane, yb = y2 - 10 - 4 * lane, rr = 6;
          const d = `M ${x1} ${y1} L ${x1} ${ya - rr} Q ${x1} ${ya} ${x1 - rr} ${ya} L ${gx + rr} ${ya} Q ${gx} ${ya} ${gx} ${ya + rr} L ${gx} ${yb - rr} Q ${gx} ${yb} ${gx + rr} ${yb} L ${x2 - rr} ${yb} Q ${x2} ${yb} ${x2} ${yb + rr} L ${x2} ${y2}`;
          return [{ d, w, lx: gx + 22, ly: ya + 16 + 14 * lane, t: pctOf(share) }];
        }
        // vertical at both ends, a smooth S between
        const dy = Math.max(24, (y2 - y1) * 0.55);
        return [{ d: `M ${x1} ${y1} C ${x1} ${y1 + dy}, ${x2} ${y2 - dy}, ${x2} ${y2}`, w, ...label }];
      });
      setGeo({ w: o.width, h: o.height, paths });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [pb]); // eslint-disable-line react-hooks/exhaustive-deps
  // An item at a stage with targets fractured: sell it here, or finish it? Carrying on nets the
  // finished item's price less what's left to pay on arrival (what's spent so far is spent either way).
  const stagePrice = (m: Milestone, k: string) => {
    const p = num(prices[k]);
    const name = targetsName(tg, m.fractured, m.fractured, ctx?.merged ?? []);
    return (
      <div className="small-label cp-ms-price">
        <span className="muted">An item here ({name}): </span>
        <ItemPrice ctx={ctx!} get={stageGet(m)} what={`an item with ${name}`} price={prices[k] ?? ""} onPrice={setPrice(k)} />
        {p != null && (
          <div>
            {sFinished == null ? (
              <span className="muted">
                Finishing it pays only if the finished item sells for more than {fmtPrice(m.value + p + anointCost)} div ({fmtPrice(m.value)} left to pay + this
                {anointCost > 0 ? ` + ${fmtPrice(anointCost)} to anoint` : ""}).
              </span>
            ) : sFinished - m.value > p ? (
              <span className="cp-kind-done">Keep going: finishing nets {fmtPrice(sFinished - m.value)} div ({fmtPrice(sFinished)} − {fmtPrice(m.value)} left to pay) vs {fmtPrice(p)} here.</span>
            ) : (
              <span className="cp-kind-bricked">Sell it here: {fmtPrice(p)} div vs {fmtPrice(sFinished - m.value)} from finishing ({fmtPrice(sFinished)} − {fmtPrice(m.value)} left to pay).</span>
            )}
          </div>
        )}
      </div>
    );
  };
  // Progress within a stage: which targets are on the item (beyond the stage's fractured ones), how
  // often it gets there, what's left to pay then and its chance of finishing without a new base; each
  // such item priceable (selling it vs finishing it, as for a stage).
  const rungTable = (m: Milestone) => {
    const rs = m.rungs.filter((r) => r.targets.length > m.fractured.length);
    if (!rs.length) return null;
    return (
      <div className="cp-rungs-wrap">
      <table className="cp-rungs small-label">
        <thead>
          <tr>
            <th title="Targets at a wanted tier on the item, beyond what the stage has fractured">Progress here: on the item</th>
            <th className="num" title="Times per finished item the item comes to carry just these targets">reached</th>
            <th className="num" title="Expected divine left to pay from there (new bases included)">left</th>
            <th className="num" title="The chance of finishing from there without a new base">clean</th>
            <th className="num" title="Chance good play keeps these mods until the item is finished">kept</th>
            {ctx?.freshCost != null && <th className="num" title="What such an item saves you, bought as a starting item">worth</th>}
          </tr>
        </thead>
        <tbody>
          {rs.map((r, k) => {
            const name = targetsName(tg, r.targets, r.fractured, ctx?.merged ?? []);
            const key = brickKey(r.targets, r.fractured);
            const p = num(prices[key]);
            return (
              <tr key={k} className={isSoft(r) ? "cp-rung-soft" : ""}>
                <td>
                  {isSoft(r) && <span className="cp-soft-mark" title={`Soft milestone: kept until done ${pctOf(r.hold)} of the time (≥ ${softPct}%)`}>◆ </span>}
                  {name}
                  {ctx && (
                    <div title="What such an item sells for: check, ↗ the trade site, or type it">
                      <ItemPrice ctx={ctx} compact get={() => targetsCheck(ctx.pool, ctx.input.base ?? null, ctx.input.ilvl, tg, r.targets, r.fractured, note(`an item with ${name}`), ctx.merged, ctx.granted, ctx.notables, !!ctx.input.allow.magicOnly)} what={`an item with ${name}`} price={prices[key] ?? ""} onPrice={setPrice(key)} />
                    </div>
                  )}
                  {p != null && sFinished != null && <div className={sFinished - r.value > p ? "cp-kind-done" : "cp-kind-bricked"}>{sFinished - r.value > p ? `keep going (finishing nets ${fmtPrice(sFinished - r.value)})` : `sell it (finishing nets ${fmtPrice(sFinished - r.value)})`}</div>}
                </td>
                <td className="num" data-l="reached">×{times(r.entries)}</td>
                <td className="num" data-l="left">{fmtPrice(r.value)}</td>
                <td className="num" data-l="clean">{pctOf(r.clean)}</td>
                <td className="num" data-l="kept">{pctOf(r.hold)}</td>
                {ctx?.freshCost != null && <td className="num" data-l="worth">{(worthOf(r) ?? 0) > 0 ? fmtPrice(worthOf(r)!) : "–"}</td>}
              </tr>
            );
          })}
        </tbody>
      </table>
      </div>
    );
  };
  const bricks = (i: number) => pb.edges.filter((e) => e.from === i && e.to === null).reduce((a, e) => a + e.flow, 0);
  const parts = rows.flat().filter(([m]) => !m.done && m.spend > 0);
  // A stage's body: how often it's reached and what's spent, its item's price (targets fractured), the
  // progress table (not when flat: the Steps view lists the same items), how it ends, what to do there.
  const stageBody = (m: Milestone, i: number) => {
    const br = bricks(i);
    const per = (t: number) => t / Math.max(m.entries, 1e-12);
    return (
      <>
        <div className="small-label">
          reached ×{times(m.entries)} per finished item{i === 0 && !fromItem ? " (a new base each)" : ""} · spend {fmtPrice(m.spend)} div{m.entries > 1.005 ? ` (${fmtPrice(m.spend / m.entries)} each time)` : ""}
        </div>
        <div className="small-label">
          on arrival {fmt(m.value)} to finish · <span className={m.clean >= 0.9 ? "cp-kind-done" : m.clean < 0.5 ? "cp-kind-bricked" : ""}>{pctOf(m.clean)} finish without a new base</span>
          {br > 1e-9 && <span className="cp-kind-bricked"> · bricks {pctOf(br / m.entries)} of arrivals</span>}
        </div>
        {ctx && m.fractured.length > 0 && !m.dead && stagePrice(m, stageKey(m.fractured))}
        {!m.dead && !flat && rungTable(m)}
        <div className="small-label cp-ms-exits">
          <span className="muted">Leaves this stage: </span>
          {pb.edges
            .filter((e) => e.from === i)
            .sort((a, b) => b.flow - a.flow)
            .map((e, k) => (
              <span key={k} className={e.to === null ? "cp-kind-bricked" : ms[e.to].done ? "cp-kind-done" : ""}>
                {k > 0 ? " · " : ""}
                {e.to === null ? "bricked, start over" : ms[e.to].done ? "done" : ms[e.to].label.toLowerCase()} {pctOf(e.flow / Math.max(m.entries, 1e-12))}
              </span>
            ))}
        </div>
        {/* the stage's decision table folded under one line (every stage open at once makes the
            Milestones a wall); the first stage starts open */}
        {m.rules.length > 0 && (
          <details className="cp-ms-todo" open={i === 0}>
            <summary>
              What to do here <span className="muted">· {groupRules(m.rules).length} move{groupRules(m.rules).length === 1 ? "" : "s"}, {m.rules.length + m.rules_more} situations</span>
            </summary>
            {m.rules.length > 0 && pictures && cardCtx && (
              <div className="cp-rules cp-rules-pics">
                {groupRules(m.rules).map((g, k) => (
                  <div key={k} className="cp-use-group">
                    <div className="cp-use-head">
                      <RuleUse rules={g.rules.map(([r]) => r)} items={items} icons={icons} />
                      {g.rules.length > 1 && <span className="cp-ms-times" title="Times per pass through this stage, all these situations together">×{times(per(g.times))}</span>}
                    </div>
                    {(() => {
                      // Situations the move treats alike merged (mergeSituations); under 1% of the
                      // move's uses folded into "and N rarer".
                      const ms = mergeSituations(g.rules.map(([r]) => r), cardCtx);
                      const tot = ms.reduce((a, x) => a + x.times, 0);
                      const top = ms.reduce((a, x) => (x.times > a.times ? x : a), ms[0]);
                      const shown = ms.filter((x) => x === top || x.times >= 0.01 * tot);
                      const rest = ms.filter((x) => !shown.includes(x));
                      const detail = (w: string) => {
                        const r = g.rules.find(([x]) => x.when === w)?.[0];
                        return r ? [`${r.when} ×${times(per(r.times))}`, ...r.detail.map(([st, mv, t]) => `   ${st} → ${mv} ×${times(per(t))}`)] : [w];
                      };
                      return (
                        <div className="pc-cards">
                          {shown.map((x, k2) => (
                            <span key={k2} title={x.whens.flatMap(detail).join("\n")}>
                              <MergedCard m={x} ctx={cardCtx} times={`×${times(per(x.times))}`} />
                            </span>
                          ))}
                          {rest.length > 0 && (
                            <span className="small-label muted pc-rest" title={rest.flatMap((x) => x.whens.flatMap(detail)).join("\n")}>
                              and {rest.reduce((a, x) => a + x.whens.length, 0)} rarer situation{rest.reduce((a, x) => a + x.whens.length, 0) > 1 ? "s" : ""} ×{times(per(rest.reduce((a, x) => a + x.times, 0)))}
                            </span>
                          )}
                        </div>
                      );
                    })()}
                  </div>
                ))}
                {m.rules_more > 0 && per(m.rules_more_times) >= 0.005 && (
                  <div className="small-label muted">
                    and {m.rules_more} rarer situations ×{times(per(m.rules_more_times))}
                  </div>
                )}
              </div>
            )}
            {m.rules.length > 0 && !(pictures && cardCtx) && (
              <div className="cp-rules">
                <div className="cp-rule-head small-label muted">
                  <span>When the item is</span>
                  <span className="sl-h" title={SIDE_TITLE}>unwanted prefixes</span>
                  <span className="sl-h" title={SIDE_TITLE}>unwanted suffixes</span>
                  <span title="Times per pass through this stage">times</span>
                </div>
                {groupRules(m.rules).map((g, k) => (
                  <div key={k} className="cp-use-group">
                    <div className="cp-use-head">
                      <RuleUse rules={g.rules.map(([r]) => r)} items={items} icons={icons} openable />
                      {g.rules.length > 1 && <span className="cp-ms-times" title="Times per pass through this stage, all these situations together">×{times(per(g.times))}</span>}
                    </div>
                    {g.rules.map(([r], k2) => (
                      <details key={k2} className="cp-rule">
                        <summary>
                          <RuleWhen when={r.when} />
                          <span className="cp-ms-times">×{times(per(r.times))}</span>
                        </summary>
                        <ul className="small-label">
                          {r.detail.map(([st, mv, t], k3) => (
                            <li key={k3}>
                              {st} → <b>{mv}</b> <span className="muted">×{times(per(t))}</span>
                            </li>
                          ))}
                          {r.detail_more > 0 && <li className="muted">and {r.detail_more} more like it</li>}
                        </ul>
                      </details>
                    ))}
                  </div>
                ))}
                {m.rules_more > 0 && per(m.rules_more_times) >= 0.005 && (
                  <div className="small-label muted">
                    and {m.rules_more} rarer situations ×{times(per(m.rules_more_times))}
                  </div>
                )}
              </div>
            )}
          </details>
        )}
        {m.uses.length > 0 && (
          <div className="small-label cp-ms-uses">
            <span className="muted">Uses per pass: </span>
            {m.uses
              .filter((u) => per(u.times) >= 0.01)
              .map((u, k) => (
                <span key={k}>
                  {k > 0 ? " · " : ""}
                  <MoveIcons items={items.get(u.move)} icons={icons} size={14} />
                  {u.move} <span className="cp-ms-times">×{times(per(u.times))}</span>
                </span>
              ))}
          </div>
        )}
      </>
    );
  };
  if (flat) {
    const i = ms.findIndex((m) => !m.done);
    return (
      <>
        <Help id="solver-todo" className="cp-howto" summary="How to read it">
          Nothing gets fractured in this craft, so it's one stage: how many times you start it per finished item, what you spend, what's left to pay and the chance of finishing <b>without a new base</b>. Then what to do: <b>if the item is</b> like this (✓ = a target at a tier you want; "slot taken" = its slot holds something else: a lower tier of it, or a mod that can't sit beside it), <b>use</b> that, and how many times per attempt; where the same look takes different moves, the detail that decides. Click a line for the exact situations behind it.
        </Help>
        <SoftMilestones pb={pb} ctx={ctx ?? null} softPct={softPct} setSoftPct={(v) => (setSoftPct(v), prefs.setStr("solver.softPct", String(v)))} isSoft={isSoft} worthOf={worthOf} prices={prices} setPrice={setPrice} />
        {i >= 0 && <div className="cp-ms-flat">{stageBody(ms[i], i)}</div>}
      </>
    );
  }
  return (
    <>
      <Help id="solver-stages" className="cp-howto" summary="How to read the stages">
        A fractured mod stays until you start over, so the craft moves down through these stages: a fractured target can't be lost, a fractured unwanted mod takes its slot for good (red when it's a target's slot: dead). Per stage: how many times you get there per finished item, what you spend there, and on arrival what's left to pay and the chance of finishing <b>without a new base</b>. Then what to do there: <b>if the item is</b> like this (✓ = a target at a tier you want; "slot taken" = its slot holds something else: a lower tier of it, or a mod that can't sit beside it), <b>use</b> that, and how many times per pass through the stage; where the same look takes different moves, the detail that decides. Click a line for the exact situations behind it. Lines are in the order the item gets further along; under them, how the stage ends and what it uses. Arrows: the share of arrivals that move on.
      </Help>
      <SoftMilestones pb={pb} ctx={ctx ?? null} softPct={softPct} setSoftPct={(v) => (setSoftPct(v), prefs.setStr("solver.softPct", String(v)))} isSoft={isSoft} worthOf={worthOf} prices={prices} setPrice={setPrice} />
      <div className="cp-ms2" ref={box} style={{ paddingLeft: GUTTER }}>
        {geo && (
          <svg width={geo.w} height={geo.h} className="cp-ms-svg">
            <defs>
              {/* a fixed-size head (user space), so thick lines don't get huge heads; its base sits on
                  the line's end, its tip 1 px above the card */}
              <marker id="cp-ms-arrow" viewBox="0 0 10 10" refX="0" refY="5" markerUnits="userSpaceOnUse" markerWidth="8" markerHeight="8" orient="auto">
                <path d="M 0 0 L 10 5 L 0 10 z" className="cp-ms-head" />
              </marker>
            </defs>
            {geo.paths.map((p, k) => (
              <path key={k} d={p.d} className="cp-ms-link" strokeWidth={p.w} markerEnd="url(#cp-ms-arrow)" />
            ))}
            {/* labels after every line, so no line is drawn over a label */}
            {geo.paths.map((p, k) => (
              <text key={k} x={p.lx} y={p.ly} className="cp-ms-lbl" textAnchor="middle">
                {p.t}
              </text>
            ))}
          </svg>
        )}
        {rows.map((row, k) => (
          <div key={k} className="cp-ms2-row">
            {row.map(([m, i]) => {
              return (
                <div key={i} ref={(el) => void (el ? cards.current.set(i, el) : cards.current.delete(i))} className={`cp-ms-node cp-ms2-node${m.done ? " cp-ms-done" : m.dead ? " cp-ms-bad" : m.good ? " cp-ms-good" : " cp-ms-meh"}`}>
                  <div className="cp-ms-title">{m.label}</div>
                  {m.done ? (
                    <div className="small-label">{fmt(pb.spend)} per finished item{pb.bases > 0 ? `, ${times(pb.bases)} bases` : ""}</div>
                  ) : (
                    stageBody(m, i)
                  )}
                </div>
              );
            })}
          </div>
        ))}
      </div>
      <div className="muted small-label cp-howto">
        Where the {fmtPrice(pb.spend)} div goes: {parts.map(([m], k) => (
          <span key={k}>
            {k > 0 ? " + " : ""}
            {m.label.toLowerCase()} {times(m.entries)} × {fmtPrice(m.spend / Math.max(m.entries, 1e-12))} = {fmtPrice(m.spend)}
          </span>
        ))}
        {" "}(each stage's spend includes the new base after a brick there). Uses are per pass through the stage (per arrival), on average.
      </div>
    </>
  );
}

/**
 * Soft milestones: items the plan reaches whose targets it keeps until done at least `softPct` of the
 * time (side-locked rerolls hold a finished side; a brick or a reset can still lose them), across the
 * stages, the most valuable as a starting item first. Each priced: worth as a starting item = the cost
 * from a new base less what's left to pay from it (an average over the items the plan meets with these
 * targets), so a listing below it is worth hunting even when the item doesn't look like much.
 */
function SoftMilestones({ pb, ctx, softPct, setSoftPct, isSoft, worthOf, prices, setPrice }: {
  pb: Playbook;
  ctx: CheckCtx | null;
  softPct: number;
  setSoftPct: (v: number) => void;
  isSoft: (r: Milestone["rungs"][0]) => boolean;
  worthOf: (r: Milestone["rungs"][0]) => number | null;
  prices: Record<string, string>;
  setPrice: (k: string) => (v: string) => void;
}) {
  const tg: Target[] = ctx?.input.targets ?? [];
  // One row per item kind (the same targets can be a rung in two stages: the likeliest kept).
  const seen = new Map<string, { r: Milestone["rungs"][0]; m: Milestone }>();
  for (const m of pb.milestones) {
    if (m.done || m.dead) continue;
    for (const r of m.rungs) {
      if (!isSoft(r)) continue;
      const k = brickKey(r.targets, r.fractured);
      const was = seen.get(k);
      if (!was || r.entries > was.r.entries) seen.set(k, { r, m });
    }
  }
  const rows = [...seen.values()].sort((a, b) => (worthOf(b.r) ?? 0) - (worthOf(a.r) ?? 0) || b.r.hold - a.r.hold);
  const all = pb.milestones.flatMap((m) => m.rungs.filter((r) => r.targets.length > 0)).length;
  return (
    <div className="cp-soft">
      <div className="cr-row cp-soft-head">
        <span className="cr-label">Soft milestones</span>
        <label className="numin" title="Show items that keep their mods until finished at least this often">
          targets kept until done ≥ <input type="range" min={50} max={100} step={1} value={softPct} onChange={(e) => setSoftPct(Number(e.target.value))} /> {softPct}%
        </label>
        <span className="muted small-label">
          {rows.length} of {all} item kinds{rows.length ? "" : ": lower the bar to see looser ones"}
        </span>
      </div>
      {rows.length > 0 && (
        <table className="cp-bricks">
          <thead>
            <tr>
              <th>On the item</th>
              <th>in stage</th>
              <th className="num" title="Chance of finishing without losing any of these targets first">kept</th>
              <th className="num" title="Expected divine left to pay from there">left</th>
              {ctx?.freshCost != null && <th className="num" title="What such an item saves you, bought as a starting item">worth</th>}
            </tr>
          </thead>
          <tbody>
            {rows.map(({ r, m }, k) => {
              const name = targetsName(tg, r.targets, r.fractured, ctx?.merged ?? []);
              const key = brickKey(r.targets, r.fractured);
              const worth = worthOf(r);
              const p = num(prices[key]);
              return (
                <tr key={k}>
                  <td>
                    <b>{name}</b>
                    {ctx && (
                      <div title="Its market price: check, ↗ the trade site, or type it">
                        <ItemPrice ctx={ctx} compact get={() => targetsCheck(ctx.pool, ctx.input.base ?? null, ctx.input.ilvl, tg, r.targets, r.fractured, `Solver: an item with ${name}`, ctx.merged, ctx.granted, ctx.notables, !!ctx.input.allow.magicOnly)} what={`an item with ${name}`} price={prices[key] ?? ""} onPrice={setPrice(key)} />
                        {p != null && worth != null && <div className={p < worth ? "cp-kind-done small-label" : "muted small-label"}>{p < worth ? `worth buying: saves ${fmtPrice(worth - p)} div against crafting from a new base` : "dearer than crafting it"}</div>}
                      </div>
                    )}
                  </td>
                  <td className="small-label">{m.label}</td>
                  <td className="num">{pctOf(r.hold)}</td>
                  <td className="num">{fmtPrice(r.value)}</td>
                  {ctx?.freshCost != null && <td className="num">{worth != null && worth > 0 ? fmtPrice(worth) : "–"}</td>}
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}

/**
 * The items the plan starts over on, by the targets on them, each with a price check: what the bricks
 * could be sold for, and what selling them would take off each finished item. The plan itself doesn't
 * count it (it gives up where carrying on costs more than a new base, sale or not).
 */
export function Bricks({ pb, ctx }: { pb: Playbook; ctx: CheckCtx | null }) {
  const prices = ctx?.prices ?? {};
  const setPrice = (k: string) => ctx?.setPrice(k) ?? (() => {});
  const total = pb.edges.filter((e) => e.to === null).reduce((a, e) => a + e.flow, 0);
  // No bricks shown: only the counting controls, when there's something to count or stop counting.
  const table = total >= 1e-9 && pb.bricks.length > 0;
  if (!table && !(ctx && (ctx.counted.length > 0 || salvageOf(ctx.prices, ctx.merged).length > 0))) return null;
  const tg: Target[] = ctx?.input.targets ?? [];
  const listed = pb.bricks.reduce((a, b) => a + b.times, 0);
  const priceOf = (b: Playbook["bricks"][0]) => num(prices[brickKey(b.targets, b.fractured)]);
  const back = pb.bricks.reduce((a, b) => a + b.times * (priceOf(b) ?? 0), 0);
  const priced = pb.bricks.filter((b) => priceOf(b) != null).length;
  // Counting: the typed stage and brick prices against what the shown solve counted.
  const want = ctx ? salvageOf(ctx.prices, ctx.merged) : [];
  const same = ctx != null && JSON.stringify(want) === JSON.stringify([...ctx.counted].sort((a, b) => a.targets.join().localeCompare(b.targets.join()) || a.fractured.join().localeCompare(b.fractured.join())));
  return (
    <>
      {table && <>
      <div className="cr-label">What the bricks are</div>
      <div className="muted small-label">
        Good play starts over {times(total)} times per finished item. The items it gives up on, by the targets on them (the likeliest first, {pctOf(listed / total)} of them listed): a fractured target is worth something to another crafter, and selling a brick takes its price off the cost.
      </div>
      <table className="cp-bricks">
        <thead>
          <tr>
            <th>Item given up on</th>
            <th className="num" title="Times per finished item">times</th>
            <th className="num" title="Share of all start-overs">share</th>
            <th>in stage</th>
            <th>{ctx ? "price" : ""}</th>
          </tr>
        </thead>
        <tbody>
          {pb.bricks.map((b, k) => {
            const name = b.targets.length ? targetsName(tg, b.targets, b.fractured, ctx?.merged ?? []) : "";
            const get = () => (ctx ? targetsCheck(ctx.pool, ctx.input.base ?? null, ctx.input.ilvl, tg, b.targets, b.fractured, `Solver: a brick with ${name}`, ctx.merged, ctx.granted, ctx.notables, !!ctx.input.allow.magicOnly) : null);
            return (
              <tr key={k}>
                <td>
                  {b.targets.length ? <b>{name}</b> : <span className="muted">nothing the goal wants</span>}
                  <div className="muted small-label">e.g. {b.label}</div>
                </td>
                <td className="num">{times(b.times)}</td>
                <td className="num">{pctOf(b.times / total)}</td>
                <td className="small-label">{pb.milestones[b.stage]?.label ?? ""}</td>
                <td>{ctx && b.targets.length > 0 ? <ItemPrice ctx={ctx} get={get} what={`an item with ${name}`} price={prices[brickKey(b.targets, b.fractured)] ?? ""} onPrice={setPrice(brickKey(b.targets, b.fractured))} /> : <span className="muted small-label">vendor</span>}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      </>}
      {pb.sold > 0 && (
        <div className="small-label">
          This solve counts selling them: <b className="cp-kind-done">{fmtPrice(pb.sold)} div</b> back per finished item, already off its cost (each sale at most a new base's price).
        </div>
      )}
      {priced > 0 && pb.sold === 0 && (
        <div className="small-label">
          Selling the priced bricks instead of throwing them away: about <b className="cp-kind-done">−{fmtPrice(back)} div</b> per finished item ({pctOf(back / Math.max(pb.spend, 1e-9))} of {fmtPrice(pb.spend)}), on this solve. <span className="muted">Counting them in the solve can change when giving up pays.</span>
        </div>
      )}
      {ctx && (want.length > 0 || ctx.counted.length > 0) && (
        <div className="cr-row cp-count">
          {!same && (
            <button className="primary" disabled={!ctx.onCount} onClick={() => ctx.onCount?.(want)} title="Solve again, counting what these items sell for when good play gives up on them">
              {want.length ? `Re-solve counting ${want.length} sale price${want.length > 1 ? "s" : ""}` : "Re-solve without sales"}
            </button>
          )}
          {!ctx.onCount && !same && <span className="small-label muted">Counting sales solves again: open it in the Solver.</span>}
          {ctx.counted.length > 0 && (
            <span className="small-label muted">
              Counted: {[...new Set(ctx.counted.map((e) => `${targetsName(tg, e.targets, e.fractured, ctx?.merged ?? [])} ${fmtPrice(e.price)} div`))].join(" · ")}{" "}
              <button className="linkbtn" disabled={!ctx.onCount} onClick={() => ctx.onCount?.([])}>
                stop counting
              </button>
            </span>
          )}
        </div>
      )}
    </>
  );
}

/** Stages besides Done: under two, nothing gets fractured and the craft is one stage. */
export const stageCount = (pb: Playbook) => pb.milestones.filter((m) => !m.done).length;
/** A solve's second view: Milestones when something gets fractured (the stages, or every situation by
 * the move it takes), else What to do (the one stage's decisions); the bricks under either. */
export function WhatToDo({ pb, fromItem, items, icons, ctx }: { pb: Playbook; fromItem: boolean; items: Map<string, string[]>; icons: Record<string, string>; ctx: CheckCtx | null }) {
  const multi = stageCount(pb) >= 2;
  // Decision tables as item pictures (pattern cards) or text columns; stages or by move (view prefs).
  const [pictures, setPictures] = useState(() => prefs.getStr("solver.pictures") !== "0");
  const [byMove, setByMove] = useState(() => prefs.getStr("solver.byMove") === "1");
  const seg = <T extends string>(title: string, opts: readonly T[], on: T, set: (v: T) => void) => (
    <span className="seg small-label" title={title}>
      {opts.map((x) => (
        <button key={x} className={x === on ? "active" : ""} onClick={() => set(x)}>
          {x}
        </button>
      ))}
    </span>
  );
  const showMove = multi && byMove;
  return (
    <>
      <div className="cr-row cp-ms-head">
        <span className="cr-label">
          {multi ? "Milestones" : "What to do"} {fromItem ? "(from your item)" : "(from a new base)"}
        </span>
        {multi && seg("The stages with what to do in each, or every situation grouped by the move it takes", ["By stage", "By move"] as const, byMove ? "By move" : "By stage", (v) => (setByMove(v === "By move"), prefs.setStr("solver.byMove", v === "By move" ? "1" : "0")))}
        {!showMove && ctx && seg("What to do in each situation: as small items (the slots filled as the situation says) or as text columns", ["Pictures", "Text"] as const, pictures ? "Pictures" : "Text", (v) => (setPictures(v === "Pictures"), prefs.setStr("solver.pictures", v === "Pictures" ? "1" : "0")))}
      </div>
      {showMove ? <PlaybookTable pb={pb} fromItem={fromItem} items={items} icons={icons} bare /> : <MilestoneGraph pb={pb} fromItem={fromItem} items={items} icons={icons} ctx={ctx} pictures={pictures} flat={!multi} />}
      <Bricks pb={pb} ctx={ctx} />
    </>
  );
}

/** The craft in steps (the item by progress only), each with what to use there and where it goes; a
 * step the likeliest way through passes opens to that pass's detail (`route`: why this move, the next
 * best, where each roll lands). */
export function PlanSteps({ pb, fromItem, items, icons, route = [] }: { pb: Playbook; fromItem: boolean; items: Map<string, string[]>; icons: Record<string, string>; route?: RouteRow[] }) {
  const steps = pb.steps ?? [];
  if (steps.length < 2) return null;
  const root = steps[0]?.entries || 1;
  const shown = steps.map((_, i) => i).filter((i) => steps[i].done || steps[i].entries >= 0.01 * root);
  const num = new Map(shown.map((i, k) => [i, k + 1]));
  // A step's short name for the "then" line: its targets / state, without the rarity or the reached
  // quality (the same on every step after the catalysts).
  const name = (i: number) => (steps[i].done ? "done" : steps[i].label.split(" · ").filter((x, k) => !(k === 0 && (x === "Rare" || x === "Magic")) && !/^\d+% \w+ quality$/.test(x)).join(" · ").replace(/^Magic$/, "magic") || steps[i].label.toLowerCase());
  return (
    <>
      <div className="cr-label">Steps {fromItem ? "(from your item)" : "(from a new base)"}</div>
      <Help id="solver-steps" className="cp-howto" summary="How to read the steps">
        The item described only by progress: its rarity, which targets are on it at a wanted tier (fractured or not), quality toward the goal and the crafted max-quality mod. Which unwanted mods it has doesn't count here, so "use Chaos until a target lands" is one step. Per step: what to use, about how many uses each time you're there, and where it goes next. A step going back to an earlier one is a loop the craft repeats. Steps on the likeliest way through open to why that move and where each roll lands. The exact situations behind each step are on the next tab.
      </Help>
      <ol className="cp-steps-list">
        {shown.map((i) => {
          const st = steps[i];
          if (st.done) return null;
          const each = st.uses / Math.max(st.entries, 1e-12);
          const ex = st.exits.filter(([, p]) => p >= 0.005);
          const hidden = st.exits.filter(([to, p]) => p >= 0.005 && to != null && !num.has(to)).reduce((a, [, p]) => a + p, 0);
          const passes = route.map((r, k) => [r, k] as const).filter(([r]) => r.step === st.label);
          return (
            <li key={i} value={num.get(i)}>
              <div className="cp-step-when">
                <StateItem label={st.label} />
                <span className="muted small-label">
                  {" "}
                  ×{times(st.entries)} per finished item
                </span>
              </div>
              <div className="cp-step-do">
                {st.moves.slice(0, 2).map(([mv, share], k) => (
                  <span key={k} className={k ? "muted" : ""}>
                    {k ? " · also " : "→ "}
                    <MoveIcons items={items.get(mv)} icons={icons} size={16} />
                    {k === 0 ? <b>{mv}</b> : mv}
                    {share < 0.995 && <span className="muted"> {pctOf(share)}</span>}
                  </span>
                ))}
                {each >= 1.5 && <span className="muted small-label"> · about {times(each)} uses each time</span>}
              </div>
              <div className="cp-step-exits small-label">
                {ex
                  .filter(([to]) => to == null || num.has(to))
                  .map(([to, p], k) => (
                    <span key={k} className={to == null ? "cp-kind-bricked" : steps[to].done ? "cp-kind-done" : ""}>
                      {k ? " · " : "then: "}
                      {to == null ? "start over" : steps[to].done ? "done" : `${to < i ? "back to" : ""} step ${num.get(to)} (${name(to)})`} {pctOf(p)}
                    </span>
                  ))}
                {hidden > 0 && <span className="muted"> · elsewhere {pctOf(hidden)}</span>}
              </div>
              {passes.length > 0 && (
                <details className="cp-step-why">
                  <summary className="small-label">Why this move, and where each roll lands</summary>
                  {passes.map(([r, k]) => (
                    <div key={k} className="cp-stepcard">
                      {passes.length > 1 && (
                        <div className="cp-sc-head">
                          <span className="cp-sc-state">{r.state}</span>
                        </div>
                      )}
                      <div className="muted small-label">{fmt(r.value)} to finish from here</div>
                      <StepDetail r={r} first={k === 0} />
                    </div>
                  ))}
                </details>
              )}
            </li>
          );
        })}
      </ol>
    </>
  );
}
