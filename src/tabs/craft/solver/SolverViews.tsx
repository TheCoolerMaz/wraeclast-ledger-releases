// The solver panel's answer views: Steps (the plan in steps, with the likeliest way through's detail),
// Milestones / What to do (the milestone graph with its decision tables, or every situation by move),
// the bricks; rendered by CraftPlanPanel.tsx. The milestone graph is MilestoneGraph.tsx, the shared helpers solverShared.tsx.
import { useState } from "react";
import { fmtPrice } from "../../../lib/format";
import { prefs } from "../../../lib/prefs";
import type { Outcome, Playbook, RouteRow, Salvage, Target } from "./craftPlanner";
import { targetsCheck, targetsName } from "./stageCheck";
import { Help } from "../../../components/Help";
import { MoveIcons } from "../../../components/icons";
import { RESTART_ITEM_LABEL } from "./craftCheck";
import { MilestoneGraph } from "./MilestoneGraph";
import { parseLabel, SideCell, SIDE_TITLE, StateItem } from "./stateLabel";
import { fmt, pctOf, range, times, type CheckCtx, brickKey, ItemPrice, num } from "./solverShared";

export const KIND: Record<Outcome["kind"], [string, string]> = {
  forward: ["closer", "Less left to pay than before the move"],
  done: ["done", "Every target is on the item"],
  same: ["no change", "Nothing changed: use the move again"],
  "no closer": ["no closer", "As much or more left to pay than before the move: carry on with the move shown"],
  bricked: ["bricked", "Rolling on costs more than recovering: annul back down or start over"],
};
/** A move explained: why it won (the next best and a new base) and where it lands, with what's next. */
export function StepDetail({ r, first }: { r: RouteRow; first: boolean }) {
  return (
    <div className="cp-sc-body">
      <div>
        <span className="cp-sc-k">Use</span> <b>{r.move}</b>{" "}
        <span className="muted">({fmtPrice(r.cost)} div each)</span>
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
                {a.label === "Start over on a new base"
                  ? "a new base"
                  : a.label === RESTART_ITEM_LABEL
                    ? "another starting item"
                    : a.label}{" "}
                {fmt(a.q)}
                {a.bound ? " or more" : ""} <span className="muted">(+{fmtPrice(a.q - r.q)})</span>
              </span>
            ))}
            .
          </>
        )}
        {first &&
          r.fresh != null &&
          r.alts.every((a) => !a.label.startsWith("Start over")) &&
          r.state !== "a new base" && <> Starting over: {fmt(r.fresh)}.</>}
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
/** The policy as "use this move when your item looks like one of these", with how often per finished item. */
export function PlaybookTable({
  pb,
  fromItem,
  items,
  icons,
  bare,
}: {
  pb: Playbook;
  fromItem: boolean;
  items: Map<string, string[]>;
  icons: Record<string, string>;
  bare?: boolean;
}) {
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
        Each move the best play uses, the situations it's used in, and per finished item how many times you'll be in
        them and what they spend ({fmtPrice(pb.spend)} div in all, {pb.bases.toFixed(pb.bases < 10 ? 2 : 0)} bases
        {pb.partial ? "; partial: too many states to follow them all" : ""}). Largest spend first.
      </div>
      <table className="cp-playbook">
        <thead>
          <tr>
            <th>When the item is</th>
            <th className="num sl-h" title={SIDE_TITLE}>
              unwanted prefixes
            </th>
            <th className="num sl-h" title={SIDE_TITLE}>
              unwanted suffixes
            </th>
            <th className="num" title="Expected times per finished item">
              Times
            </th>
            <th className="num" title="Divine spent here per finished item">
              Div
            </th>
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

/** The typed stage and brick prices as sales the solve can count. A merged target (unfractured) stands
 * for any of its set: such an entry is counted for every way its set's members can fill it. */
function salvageOf(prices: Record<string, string>, merged: number[][] = []): Salvage[] {
  return expandMerged(salvageRaw(prices), merged);
}
function expandMerged(list: Salvage[], merged: number[][]): Salvage[] {
  const subsets = (xs: number[], k: number): number[][] =>
    k === 0 ? [[]] : xs.flatMap((x, i) => subsets(xs.slice(i + 1), k - 1).map((r) => [x, ...r]));
  const out: Salvage[] = [];
  for (const e of list) {
    // Within a merged set a label names one member for "any of them": fractured members too (a priced
    // "Fire Resistance (fractured)" is any one resistance fractured), else the sale list isn't symmetric,
    // the solve unmerges the set and only the named member's bricks get the credit.
    const inMerged = (i: number) => merged.some((g) => g.length > 1 && g.includes(i));
    let alts: { t: number[]; f: number[] }[] = [
      { t: e.targets.filter((i) => !inMerged(i)), f: e.fractured.filter((i) => !inMerged(i)) },
    ];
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
    for (const a of alts)
      out.push({ targets: [...a.t].sort((x, y) => x - y), fractured: [...a.f].sort((x, y) => x - y), price: e.price });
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
  return out
    .filter((e) => e.targets.length > 0)
    .sort(
      (a, b) =>
        a.targets.join().localeCompare(b.targets.join()) || a.fractured.join().localeCompare(b.fractured.join()),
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
  const same =
    ctx != null &&
    JSON.stringify(want) ===
      JSON.stringify(
        [...ctx.counted].sort(
          (a, b) =>
            a.targets.join().localeCompare(b.targets.join()) || a.fractured.join().localeCompare(b.fractured.join()),
        ),
      );
  return (
    <>
      {table && (
        <>
          <div className="cr-label">What the bricks are</div>
          <div className="muted small-label">
            Good play starts over {times(total)} times per finished item. The items it gives up on, by the targets on
            them (the likeliest first, {pctOf(listed / total)} of them listed): a fractured target is worth something to
            another crafter, and selling a brick takes its price off the cost.
          </div>
          <table className="cp-bricks">
            <thead>
              <tr>
                <th>Item given up on</th>
                <th className="num" title="Times per finished item">
                  times
                </th>
                <th className="num" title="Share of all start-overs">
                  share
                </th>
                <th>in stage</th>
                <th>{ctx ? "price" : ""}</th>
              </tr>
            </thead>
            <tbody>
              {pb.bricks.map((b, k) => {
                const name = b.targets.length ? targetsName(tg, b.targets, b.fractured, ctx?.merged ?? []) : "";
                const get = () =>
                  ctx
                    ? targetsCheck(
                        ctx.pool,
                        ctx.input.base ?? null,
                        ctx.input.ilvl,
                        tg,
                        b.targets,
                        b.fractured,
                        `Solver: a brick with ${name}`,
                        ctx.merged,
                        ctx.granted,
                        ctx.notables,
                        !!ctx.input.allow.magicOnly,
                      )
                    : null;
                return (
                  <tr key={k}>
                    <td>
                      {b.targets.length ? <b>{name}</b> : <span className="muted">nothing the goal wants</span>}
                      <div className="muted small-label">e.g. {b.label}</div>
                    </td>
                    <td className="num">{times(b.times)}</td>
                    <td className="num">{pctOf(b.times / total)}</td>
                    <td className="small-label">{pb.milestones[b.stage]?.label ?? ""}</td>
                    <td>
                      {ctx && b.targets.length > 0 ? (
                        <ItemPrice
                          ctx={ctx}
                          get={get}
                          what={`an item with ${name}`}
                          price={prices[brickKey(b.targets, b.fractured)] ?? ""}
                          onPrice={setPrice(brickKey(b.targets, b.fractured))}
                        />
                      ) : (
                        <span className="muted small-label">vendor</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      )}
      {pb.sold > 0 && (
        <div className="small-label">
          This solve counts selling them: <b className="cp-kind-done">{fmtPrice(pb.sold)} div</b> back per finished
          item, already off its cost (each sale at most a new base's price).
        </div>
      )}
      {priced > 0 && pb.sold === 0 && (
        <div className="small-label">
          Selling the priced bricks instead of throwing them away: about{" "}
          <b className="cp-kind-done">−{fmtPrice(back)} div</b> per finished item (
          {pctOf(back / Math.max(pb.spend, 1e-9))} of {fmtPrice(pb.spend)}), on this solve.{" "}
          <span className="muted">Counting them in the solve can change when giving up pays.</span>
        </div>
      )}
      {ctx && (want.length > 0 || ctx.counted.length > 0) && (
        <div className="cr-row cp-count">
          {!same && (
            <button
              className="primary"
              disabled={!ctx.onCount}
              onClick={() => ctx.onCount?.(want)}
              title="Solve again, counting what these items sell for when good play gives up on them"
            >
              {want.length
                ? `Re-solve counting ${want.length} sale price${want.length > 1 ? "s" : ""}`
                : "Re-solve without sales"}
            </button>
          )}
          {!ctx.onCount && !same && (
            <span className="small-label muted">Counting sales solves again: open it in the Solver.</span>
          )}
          {ctx.counted.length > 0 && (
            <span className="small-label muted">
              Counted:{" "}
              {[
                ...new Set(
                  ctx.counted.map(
                    (e) => `${targetsName(tg, e.targets, e.fractured, ctx?.merged ?? [])} ${fmtPrice(e.price)} div`,
                  ),
                ),
              ].join(" · ")}{" "}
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
export function WhatToDo({
  pb,
  fromItem,
  items,
  icons,
  ctx,
}: {
  pb: Playbook;
  fromItem: boolean;
  items: Map<string, string[]>;
  icons: Record<string, string>;
  ctx: CheckCtx | null;
}) {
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
        {multi &&
          seg(
            "The stages with what to do in each, or every situation grouped by the move it takes",
            ["By stage", "By move"] as const,
            byMove ? "By move" : "By stage",
            (v) => (setByMove(v === "By move"), prefs.setStr("solver.byMove", v === "By move" ? "1" : "0")),
          )}
        {!showMove &&
          ctx &&
          seg(
            "What to do in each situation: as small items (the slots filled as the situation says) or as text columns",
            ["Pictures", "Text"] as const,
            pictures ? "Pictures" : "Text",
            (v) => (setPictures(v === "Pictures"), prefs.setStr("solver.pictures", v === "Pictures" ? "1" : "0")),
          )}
      </div>
      {showMove ? (
        <PlaybookTable pb={pb} fromItem={fromItem} items={items} icons={icons} bare />
      ) : (
        <MilestoneGraph
          pb={pb}
          fromItem={fromItem}
          items={items}
          icons={icons}
          ctx={ctx}
          pictures={pictures}
          flat={!multi}
        />
      )}
      <Bricks pb={pb} ctx={ctx} />
    </>
  );
}

/** The craft in steps (the item by progress only), each with what to use there and where it goes; a
 * step the likeliest way through passes opens to that pass's detail (`route`: why this move, the next
 * best, where each roll lands). */
export function PlanSteps({
  pb,
  fromItem,
  items,
  icons,
  route = [],
}: {
  pb: Playbook;
  fromItem: boolean;
  items: Map<string, string[]>;
  icons: Record<string, string>;
  route?: RouteRow[];
}) {
  const steps = pb.steps ?? [];
  if (steps.length < 2) return null;
  const root = steps[0]?.entries || 1;
  const shown = steps.map((_, i) => i).filter((i) => steps[i].done || steps[i].entries >= 0.01 * root);
  const num = new Map(shown.map((i, k) => [i, k + 1]));
  // A step's short name for the "then" line: its targets / state, without the rarity or the reached
  // quality (the same on every step after the catalysts).
  const name = (i: number) =>
    steps[i].done
      ? "done"
      : steps[i].label
          .split(" · ")
          .filter((x, k) => !(k === 0 && (x === "Rare" || x === "Magic")) && !/^\d+% \w+ quality$/.test(x))
          .join(" · ")
          .replace(/^Magic$/, "magic") || steps[i].label.toLowerCase();
  return (
    <>
      <div className="cr-label">Steps {fromItem ? "(from your item)" : "(from a new base)"}</div>
      <Help id="solver-steps" className="cp-howto" summary="How to read the steps">
        The item described only by progress: its rarity, which targets are on it at a wanted tier (fractured or not),
        quality toward the goal and the crafted max-quality mod. Which unwanted mods it has doesn't count here, so "use
        Chaos until a target lands" is one step. Per step: what to use, about how many uses each time you're there, and
        where it goes next. A step going back to an earlier one is a loop the craft repeats. Steps on the likeliest way
        through open to why that move and where each roll lands. The exact situations behind each step are on the next
        tab.
      </Help>
      <ol className="cp-steps-list">
        {shown.map((i) => {
          const st = steps[i];
          if (st.done) return null;
          const each = st.uses / Math.max(st.entries, 1e-12);
          const ex = st.exits.filter(([, p]) => p >= 0.005);
          const hidden = st.exits
            .filter(([to, p]) => p >= 0.005 && to != null && !num.has(to))
            .reduce((a, [, p]) => a + p, 0);
          const passes = route.map((r, k) => [r, k] as const).filter(([r]) => r.step === st.label);
          return (
            <li key={i} value={num.get(i)}>
              <div className="cp-step-when">
                <StateItem label={st.label} />
                <span className="muted small-label"> ×{times(st.entries)} per finished item</span>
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
                      {to == null
                        ? "start over"
                        : steps[to].done
                          ? "done"
                          : `${to < i ? "back to" : ""} step ${num.get(to)} (${name(to)})`}{" "}
                      {pctOf(p)}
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
