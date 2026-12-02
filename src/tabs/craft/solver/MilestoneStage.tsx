// One stage of the Milestones view (MilestoneGraph.tsx): how often it's reached and what's spent there,
// its item's price, the progress within it, how it ends, what to do there and what it uses.
import { fmtPrice } from "../../../lib/format";
import type { Milestone, Playbook } from "./craftPlanner";
import { targetsCheck, targetsName } from "./stageCheck";
import { MoveIcons } from "../../../components/icons";
import { mergeSituations, MergedCard, RuleWhen, SIDE_TITLE, type CardCtx } from "./stateLabel";
import {
  brickKey,
  fmt,
  groupRules,
  ItemPrice,
  num,
  pctOf,
  RuleUse,
  stageKey,
  times,
  type CheckCtx,
} from "./solverShared";

export type Rung = Milestone["rungs"][0];

/** What every stage of one graph shares. */
export type StageGraph = {
  pb: Playbook;
  fromItem: boolean;
  ctx?: CheckCtx | null;
  /** One stage alone (nothing gets fractured): no progress table (the Steps view lists the same items). */
  flat?: boolean;
  /** Decision tables as item pictures, else text columns. */
  pictures: boolean;
  cardCtx: CardCtx | null;
  items: Map<string, string[]>;
  icons: Record<string, string>;
  /** Prices for the finished item and items at a stage (the panel keeps them, `CheckCtx`). */
  prices: Record<string, string>;
  setPrice: (k: string) => (v: string) => void;
  /** The finished item's sale less its anointment's emotions; null = no sale price. */
  sFinished: number | null;
  /** The anointment's emotions (instilled after the craft), 0 = none. */
  anointCost: number;
  softPct: number;
  isSoft: (r: Rung) => boolean;
  worthOf: (r: Rung) => number | null;
};

const note = (what: string) => `Solver: ${what}`;

/** A stage's body: how often it's reached and what's spent, its item's price (targets fractured), the
 * progress table (not when flat), how it ends, what to do there. */
export function StageBody({ stage: m, index: i, graph: g }: { stage: Milestone; index: number; graph: StageGraph }) {
  const { pb, ctx, fromItem, flat, items, icons } = g;
  const ms = pb.milestones;
  const br = pb.edges.filter((e) => e.from === i && e.to === null).reduce((a, e) => a + e.flow, 0);
  const per = (t: number) => t / Math.max(m.entries, 1e-12);
  return (
    <>
      <div className="small-label">
        reached ×{times(m.entries)} per finished item{i === 0 && !fromItem ? " (a new base each)" : ""} · spend{" "}
        {fmtPrice(m.spend)} div{m.entries > 1.005 ? ` (${fmtPrice(m.spend / m.entries)} each time)` : ""}
      </div>
      <div className="small-label">
        on arrival {fmt(m.value)} to finish ·{" "}
        <span className={m.clean >= 0.9 ? "cp-kind-done" : m.clean < 0.5 ? "cp-kind-bricked" : ""}>
          {pctOf(m.clean)} finish without a new base
        </span>
        {br > 1e-9 && <span className="cp-kind-bricked"> · bricks {pctOf(br / m.entries)} of arrivals</span>}
      </div>
      {ctx && m.fractured.length > 0 && !m.dead && <StagePrice stage={m} graph={g} />}
      {!m.dead && !flat && <RungTable stage={m} graph={g} />}
      <div className="small-label cp-ms-exits">
        <span className="muted">Leaves this stage: </span>
        {pb.edges
          .filter((e) => e.from === i)
          .sort((a, b) => b.flow - a.flow)
          .map((e, k) => (
            <span key={k} className={e.to === null ? "cp-kind-bricked" : ms[e.to].done ? "cp-kind-done" : ""}>
              {k > 0 ? " · " : ""}
              {e.to === null ? "bricked, start over" : ms[e.to].done ? "done" : ms[e.to].label.toLowerCase()}{" "}
              {pctOf(e.flow / Math.max(m.entries, 1e-12))}
            </span>
          ))}
      </div>
      {/* the stage's decision table folded under one line (every stage open at once makes the
          Milestones a wall); the first stage starts open */}
      {m.rules.length > 0 && <StageRules stage={m} index={i} graph={g} per={per} />}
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
}

/** An item at a stage with targets fractured: sell it here, or finish it? Carrying on nets the finished
 * item's price less what's left to pay on arrival (what's spent so far is spent either way). */
function StagePrice({ stage: m, graph: g }: { stage: Milestone; graph: StageGraph }) {
  const { ctx, prices, setPrice, sFinished, anointCost } = g;
  const k = stageKey(m.fractured);
  const tg = ctx?.input.targets ?? [];
  const p = num(prices[k]);
  const name = targetsName(tg, m.fractured, m.fractured, ctx?.merged ?? []);
  const get = () =>
    ctx
      ? targetsCheck(
          ctx.pool,
          ctx.input.base ?? null,
          ctx.input.ilvl,
          tg,
          m.fractured,
          m.fractured,
          note(`an item at the stage "${m.label}"`),
          ctx.merged,
          ctx.granted,
          ctx.notables,
          !!ctx.input.allow.magicOnly,
        )
      : null;
  return (
    <div className="small-label cp-ms-price">
      <span className="muted">An item here ({name}): </span>
      <ItemPrice ctx={ctx!} get={get} what={`an item with ${name}`} price={prices[k] ?? ""} onPrice={setPrice(k)} />
      {p != null && (
        <div>
          {sFinished == null ? (
            <span className="muted">
              Finishing it pays only if the finished item sells for more than {fmtPrice(m.value + p + anointCost)} div (
              {fmtPrice(m.value)} left to pay + this
              {anointCost > 0 ? ` + ${fmtPrice(anointCost)} to anoint` : ""}).
            </span>
          ) : sFinished - m.value > p ? (
            <span className="cp-kind-done">
              Keep going: finishing nets {fmtPrice(sFinished - m.value)} div ({fmtPrice(sFinished)} −{" "}
              {fmtPrice(m.value)} left to pay) vs {fmtPrice(p)} here.
            </span>
          ) : (
            // prettier-ignore
            <span className="cp-kind-bricked">
              Sell it here: {fmtPrice(p)} div vs {fmtPrice(sFinished - m.value)} from finishing ({fmtPrice(sFinished)}{" "}
              − {fmtPrice(m.value)} left to pay).
            </span>
          )}
        </div>
      )}
    </div>
  );
}

/** Progress within a stage: which targets are on the item (beyond the stage's fractured ones), how often it
 * gets there, what's left to pay then and its chance of finishing without a new base; each such item
 * priceable (selling it vs finishing it, as for a stage). */
function RungTable({ stage: m, graph: g }: { stage: Milestone; graph: StageGraph }) {
  const { ctx, prices, setPrice, sFinished, softPct, isSoft, worthOf } = g;
  const tg = ctx?.input.targets ?? [];
  const rs = m.rungs.filter((r) => r.targets.length > m.fractured.length);
  if (!rs.length) return null;
  return (
    <div className="cp-rungs-wrap">
      <table className="cp-rungs small-label">
        <thead>
          <tr>
            <th title="Targets at a wanted tier on the item, beyond what the stage has fractured">
              Progress here: on the item
            </th>
            <th className="num" title="Times per finished item the item comes to carry just these targets">
              reached
            </th>
            <th className="num" title="Expected divine left to pay from there (new bases included)">
              left
            </th>
            <th className="num" title="The chance of finishing from there without a new base">
              clean
            </th>
            <th className="num" title="Chance good play keeps these mods until the item is finished">
              kept
            </th>
            {ctx?.freshCost != null && (
              <th className="num" title="What such an item saves you, bought as a starting item">
                worth
              </th>
            )}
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
                  {isSoft(r) && (
                    <span
                      className="cp-soft-mark"
                      title={`Soft milestone: kept until done ${pctOf(r.hold)} of the time (≥ ${softPct}%)`}
                    >
                      ◆{" "}
                    </span>
                  )}
                  {name}
                  {ctx && (
                    <div title="What such an item sells for: check, ↗ the trade site, or type it">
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
                            note(`an item with ${name}`),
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
                    </div>
                  )}
                  {p != null && sFinished != null && (
                    <div className={sFinished - r.value > p ? "cp-kind-done" : "cp-kind-bricked"}>
                      {sFinished - r.value > p
                        ? `keep going (finishing nets ${fmtPrice(sFinished - r.value)})`
                        : `sell it (finishing nets ${fmtPrice(sFinished - r.value)})`}
                    </div>
                  )}
                </td>
                <td className="num" data-l="reached">
                  ×{times(r.entries)}
                </td>
                <td className="num" data-l="left">
                  {fmtPrice(r.value)}
                </td>
                <td className="num" data-l="clean">
                  {pctOf(r.clean)}
                </td>
                <td className="num" data-l="kept">
                  {pctOf(r.hold)}
                </td>
                {ctx?.freshCost != null && (
                  <td className="num" data-l="worth">
                    {(worthOf(r) ?? 0) > 0 ? fmtPrice(worthOf(r)!) : "–"}
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** A stage's decision table, folded under one line: each move with the situations that take it, as item
 * pictures or as text columns. `per`: times per pass through the stage. */
function StageRules({
  stage: m,
  index: i,
  graph: g,
  per,
}: {
  stage: Milestone;
  index: number;
  graph: StageGraph;
  per: (t: number) => number;
}) {
  const { pictures, cardCtx, items, icons } = g;
  return (
    <details className="cp-ms-todo" open={i === 0}>
      <summary>
        What to do here{" "}
        <span className="muted">
          · {groupRules(m.rules).length} move{groupRules(m.rules).length === 1 ? "" : "s"},{" "}
          {m.rules.length + m.rules_more} situations
        </span>
      </summary>
      {m.rules.length > 0 && pictures && cardCtx && (
        <div className="cp-rules cp-rules-pics">
          {groupRules(m.rules).map((grp, k) => (
            <div key={k} className="cp-use-group">
              <div className="cp-use-head">
                <RuleUse rules={grp.rules.map(([r]) => r)} items={items} icons={icons} />
                {grp.rules.length > 1 && (
                  <span
                    className="cp-ms-times"
                    title="Times per pass through this stage, all these situations together"
                  >
                    ×{times(per(grp.times))}
                  </span>
                )}
              </div>
              {(() => {
                // Situations the move treats alike merged (mergeSituations); under 1% of the
                // move's uses folded into "and N rarer".
                const situations = mergeSituations(
                  grp.rules.map(([r]) => r),
                  cardCtx,
                );
                const tot = situations.reduce((a, x) => a + x.times, 0);
                const top = situations.reduce((a, x) => (x.times > a.times ? x : a), situations[0]);
                const shown = situations.filter((x) => x === top || x.times >= 0.01 * tot);
                const rest = situations.filter((x) => !shown.includes(x));
                const detail = (w: string) => {
                  const r = grp.rules.find(([x]) => x.when === w)?.[0];
                  return r
                    ? [
                        `${r.when} ×${times(per(r.times))}`,
                        ...r.detail.map(([st, mv, t]) => `   ${st} → ${mv} ×${times(per(t))}`),
                      ]
                    : [w];
                };
                return (
                  <div className="pc-cards">
                    {shown.map((x, k2) => (
                      <span key={k2} title={x.whens.flatMap(detail).join("\n")}>
                        <MergedCard m={x} ctx={cardCtx} times={`×${times(per(x.times))}`} />
                      </span>
                    ))}
                    {rest.length > 0 && (
                      <span
                        className="small-label muted pc-rest"
                        title={rest.flatMap((x) => x.whens.flatMap(detail)).join("\n")}
                      >
                        and {rest.reduce((a, x) => a + x.whens.length, 0)} rarer situation
                        {rest.reduce((a, x) => a + x.whens.length, 0) > 1 ? "s" : ""} ×
                        {times(per(rest.reduce((a, x) => a + x.times, 0)))}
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
            <span className="sl-h" title={SIDE_TITLE}>
              unwanted prefixes
            </span>
            <span className="sl-h" title={SIDE_TITLE}>
              unwanted suffixes
            </span>
            <span title="Times per pass through this stage">times</span>
          </div>
          {groupRules(m.rules).map((grp, k) => (
            <div key={k} className="cp-use-group">
              <div className="cp-use-head">
                <RuleUse rules={grp.rules.map(([r]) => r)} items={items} icons={icons} openable />
                {grp.rules.length > 1 && (
                  <span
                    className="cp-ms-times"
                    title="Times per pass through this stage, all these situations together"
                  >
                    ×{times(per(grp.times))}
                  </span>
                )}
              </div>
              {grp.rules.map(([r], k2) => (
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
  );
}
