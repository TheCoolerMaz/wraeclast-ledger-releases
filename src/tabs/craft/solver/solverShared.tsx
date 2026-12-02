// Formatting and small parts shared by the Solver's views (SolverViews, MilestoneGraph, MilestoneStage, PlanResult,
// CraftGuide, BudgetChanceView): numbers, prices, rule lists, the item price line.
import { useState } from "react";
import { fmtPrice } from "../../../lib/format";
import type { Milestone, Playbook, PlanInput, Salvage, Target } from "./craftPlanner";
import type { PriceFocus } from "../recipes/craftRecipes";
import type { Pool } from "../craftSim";
import { QuickPrice } from "../../trade/QuickPrice";
import { finishedCheck, openOnSite, targetsCheck, targetsName, type ItemCheck } from "./stageCheck";
import { MoveIcons } from "../../../components/icons";

export const fmt = (v: number) => (v >= 1e11 ? "never (no route)" : `${fmtPrice(v)} div`);

export const pctOf = (p: number) =>
  p >= 0.995 ? "100%" : p >= 0.1 ? `${Math.round(p * 100)}%` : p >= 0.001 ? `${(p * 100).toFixed(1)}%` : "<0.1%";

export const range = (lo: number, hi: number) =>
  hi - lo < 0.005 * Math.max(1, hi) ? fmt(lo) : `${fmtPrice(lo)}–${fmt(hi)}`;

export type Rule = Milestone["rules"][number];

/** A decision-table line that plays one move (or one move 98% of the time). */
export const oneMove = (r: Rule) => r.moves.length === 1 || r.moves[0][1] >= 0.98;

/** What a line says to do, as a key: lines saying the same go under one heading. A line whose move
 * depends on details it can't name stays on its own (null). */
export const useKey = (r: Rule) =>
  oneMove(r) ? "m:" + r.moves[0][0] : r.split ? `s:${r.split.yes}\n${r.split.test}\n${r.split.no}` : null;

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
export function RuleUse({
  rules,
  items,
  icons,
  openable,
}: {
  rules: Rule[];
  items: Map<string, string[]>;
  icons: Record<string, string>;
  openable?: boolean;
}) {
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
  const targets = ctx.input.targets.map((t) =>
    t.group != null ? { ...t, need: ctx.input.groups?.[t.group]?.need ?? 1 } : t,
  );
  return finishedCheck(
    {
      targets,
      base: ctx.input.base ?? null,
      ilvl: ctx.input.ilvl,
      summary: "the finished item",
      allow: ctx.input.allow,
      granted: ctx.granted ?? undefined,
      anoint: ctx.anoint?.name,
      notables: ctx.notables?.map((n) => n ?? ""),
    },
    ctx.pool,
  );
}

export const stageKey = (fr: number[]) => `s:${fr.join(",")}`;

export const brickKey = (t: number[], fr: number[]) => `b:${t.join(",")}|${fr.join(",")}`;

/** Trade site ↗ / Trade tab / check for an item, and the price you'd get for it (typed or filled by the check). */
export function ItemPrice({
  ctx,
  get,
  what,
  price,
  onPrice,
  compact,
}: {
  ctx: CheckCtx;
  get: () => ItemCheck | null;
  what: string;
  price: string;
  onPrice: (v: string) => void;
  compact?: boolean;
}) {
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
      {!compact && (
        <button
          title={`Fill the Trade tab's filters for ${what}. Nothing is searched until you press Search there.`}
          onClick={() => {
            const g = get();
            if (g) ctx.onPriceCheck(g.text, g.focus);
          }}
        >
          Trade tab
        </button>
      )}
      <QuickPrice league={ctx.league} get={get} onPrice={(v) => onPrice(String(v))} what={what} compact />
      <label
        className="numin"
        title="What you'd get for it: typed, or filled by check (the cheapest instant-buyout ask)"
      >
        {compact ? "" : "sells for "}
        <input
          type="text"
          inputMode="decimal"
          placeholder="price"
          value={price}
          onChange={(e) => onPrice(e.target.value)}
          style={{ width: 64 }}
        />{" "}
        div
      </label>
      {err && <span className="error">{err}</span>}
    </span>
  );
}

export const num = (t: string | undefined) =>
  t != null && t.trim() !== "" && Number.isFinite(Number(t.replace(",", "."))) ? Number(t.replace(",", ".")) : null;

/**
 * Soft milestones: items the plan reaches whose targets it keeps until done at least `softPct` of the
 * time (side-locked rerolls hold a finished side; a brick or a reset can still lose them), across the
 * stages, the most valuable as a starting item first. Each priced: worth as a starting item = the cost
 * from a new base less what's left to pay from it (an average over the items the plan meets with these
 * targets), so a listing below it is worth hunting even when the item doesn't look like much.
 */
export function SoftMilestones({
  pb,
  ctx,
  softPct,
  setSoftPct,
  isSoft,
  worthOf,
  prices,
  setPrice,
}: {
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
          targets kept until done ≥{" "}
          <input
            type="range"
            min={50}
            max={100}
            step={1}
            value={softPct}
            onChange={(e) => setSoftPct(Number(e.target.value))}
          />{" "}
          {softPct}%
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
              <th className="num" title="Chance of finishing without losing any of these targets first">
                kept
              </th>
              <th className="num" title="Expected divine left to pay from there">
                left
              </th>
              {ctx?.freshCost != null && (
                <th className="num" title="What such an item saves you, bought as a starting item">
                  worth
                </th>
              )}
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
                        <ItemPrice
                          ctx={ctx}
                          compact
                          get={() =>
                            targetsCheck(
                              ctx.pool,
                              ctx.input.base ?? null,
                              ctx.input.ilvl,
                              tg,
                              r.targets,
                              r.fractured,
                              `Solver: an item with ${name}`,
                              ctx.merged,
                              ctx.granted,
                              ctx.notables,
                              !!ctx.input.allow.magicOnly,
                            )
                          }
                          what={`an item with ${name}`}
                          price={prices[key] ?? ""}
                          onPrice={setPrice(key)}
                        />
                        {p != null && worth != null && (
                          <div className={p < worth ? "cp-kind-done small-label" : "muted small-label"}>
                            {p < worth
                              ? `worth buying: saves ${fmtPrice(worth - p)} div against crafting from a new base`
                              : "dearer than crafting it"}
                          </div>
                        )}
                      </div>
                    )}
                  </td>
                  <td className="small-label">{m.label}</td>
                  <td className="num">{pctOf(r.hold)}</td>
                  <td className="num">{fmtPrice(r.value)}</td>
                  {ctx?.freshCost != null && (
                    <td className="num">{worth != null && worth > 0 ? fmtPrice(worth) : "–"}</td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}
