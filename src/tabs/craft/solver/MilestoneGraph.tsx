// The Milestones view: the craft as stages of what's fractured, top to bottom, each with what to do there
// (MilestoneStage.tsx), the arrows between them measured from the laid-out cards; the soft milestones above.
import { useLayoutEffect, useRef, useState } from "react";
import { fmtPrice } from "../../../lib/format";
import { prefs } from "../../../lib/prefs";
import type { Milestone, Playbook } from "./craftPlanner";
import { baseItemOf } from "./stageCheck";
import { Help } from "../../../components/Help";
import { shortTarget, type CardCtx } from "./stateLabel";
import { affixDelta } from "../craftSim";
import { fmt, num, pctOf, SoftMilestones, times, type CheckCtx } from "./solverShared";
import { StageBody, type Rung, type StageGraph } from "./MilestoneStage";

type Link = Playbook["edges"][number];
type ArrowPath = { d: string; w: number; lx: number; ly: number; t: string };
type Arrows = { w: number; h: number; paths: ArrowPath[] };

/** The milestones in rows by fractured count (only grows: top to bottom is progress); within a row the way
 * forward first: a target fractured, then an unwanted mod fractured, then dead, each the likeliest first.
 * `links`: the edges between two shown stages; `skips`: those passing a row (drawn down the left gutter). */
function stageRows(pb: Playbook) {
  const ms = pb.milestones;
  const layers = [...new Set(ms.map((m) => m.locked))].sort((a, b) => a - b);
  const rank = (m: Milestone) => (m.done ? 0 : m.dead ? 3 : m.good ? 1 : 2);
  const rows = layers.map((l) =>
    ms
      .map((m, i) => [m, i] as [Milestone, number])
      .filter(([m]) => m.locked === l)
      .sort((a, b) => rank(a[0]) - rank(b[0]) || b[0].entries - a[0].entries),
  );
  const layerOf = new Map(rows.flatMap((r, k) => r.map(([, i]) => [i, k] as [number, number])));
  const links = pb.edges.filter((e) => e.to !== null && layerOf.has(e.from) && layerOf.has(e.to));
  const skips = links.filter((e) => layerOf.get(e.to!)! - layerOf.get(e.from)! > 1);
  return { rows, links, skips };
}

/** The decision tables' item pictures: each target's side and the base's affix limits. */
function cardCtxOf(ctx: CheckCtx | null | undefined): CardCtx | null {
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
}

/** The arrows between the stage cards, measured once the cards are laid out (and again on a resize):
 * `box` is the graph's element, `cards` each stage's card by milestone index. */
function useMilestoneArrows(pb: Playbook, links: Link[], skips: Link[]) {
  const box = useRef<HTMLDivElement>(null);
  const cards = useRef(new Map<number, HTMLDivElement>());
  const [geo, setGeo] = useState<Arrows | null>(null);
  useLayoutEffect(() => {
    const ms = pb.milestones;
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
      const slot = (e: Link, key: "from" | "to") => {
        const other = key === "from" ? "to" : "from";
        const pos = (x: Link) => (skips.includes(x) ? -1e9 + skips.indexOf(x) : mid(x[other]!));
        const same = links.filter((x) => x[key] === e[key]).sort((p, q) => pos(p) - pos(q));
        return (same.indexOf(e) + 1) / (same.length + 1);
      };
      const HEAD = 8; // the arrowhead's length: lines stop short of the card and the head covers the rest
      const paths = links.flatMap((e) => {
        const a = r(e.from),
          b = r(e.to!);
        if (!a || !b) return [];
        const share = e.flow / Math.max(ms[e.from].entries, 1e-12);
        const w = 1.25 + 1.75 * Math.min(1, share);
        const lane = skips.indexOf(e);
        const x1 = a.l + a.w * slot(e, "from"),
          y1 = a.t + a.h,
          x2 = b.l + b.w * slot(e, "to"),
          y2 = b.t - 1 - HEAD;
        // the share label just under the source card, on its own line's start
        const label = { lx: x1, ly: y1 + 15, t: pctOf(share) };
        if (lane >= 0) {
          // Down the left gutter past the rows in between, corners rounded.
          // It turns right under the card, where the other arrows still run straight down, so it
          // doesn't cross them; its label goes on the gutter.
          const gx = 6 + 14 * lane,
            ya = y1 + 9 + 4 * lane,
            yb = y2 - 10 - 4 * lane,
            rr = 6;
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
  return { box, cards, geo };
}

/** The measured arrows, under the cards. */
function ArrowLayer({ geo }: { geo: Arrows }) {
  return (
    <svg width={geo.w} height={geo.h} className="cp-ms-svg">
      <defs>
        {/* a fixed-size head (user space), so thick lines don't get huge heads; its base sits on
            the line's end, its tip 1 px above the card */}
        <marker
          id="cp-ms-arrow"
          viewBox="0 0 10 10"
          refX="0"
          refY="5"
          markerUnits="userSpaceOnUse"
          markerWidth="8"
          markerHeight="8"
          orient="auto"
        >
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
  );
}

/** The craft as stages of what's fractured, top to bottom, each with what to do there; arrows measured
 * from the laid-out cards. `flat`: a craft with one stage (nothing gets fractured) shows that stage's
 * decisions alone, without the graph or its progress table (the Steps view has the same items).
 * `pictures`: decision tables as item pictures, else text columns. */
export function MilestoneGraph({
  pb,
  fromItem,
  items,
  icons,
  ctx,
  pictures,
  flat,
}: {
  pb: Playbook;
  fromItem: boolean;
  items: Map<string, string[]>;
  icons: Record<string, string>;
  ctx?: CheckCtx | null;
  pictures: boolean;
  flat?: boolean;
}) {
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
  const isSoft = (r: Rung) => r.targets.length > 0 && r.hold * 100 >= softPct - 1e-9;
  const worthOf = (r: Rung) => (ctx?.freshCost != null ? ctx.freshCost - r.value : null);
  // The finished item's sale, less its anointment's emotions (instilled after the craft): what
  // finishing nets against what's left to pay.
  const anointCost = ctx?.anoint?.cost ?? 0;
  const sSale = num(prices.done);
  const sFinished = sSale != null ? sSale - anointCost : null;
  const { rows, links, skips } = stageRows(pb);
  const GUTTER = skips.length ? 18 + 14 * skips.length : 0;
  const { box, cards, geo } = useMilestoneArrows(pb, links, skips);
  const parts = rows.flat().filter(([m]) => !m.done && m.spend > 0);
  const graph: StageGraph = {
    pb,
    fromItem,
    ctx,
    flat,
    pictures,
    cardCtx: cardCtxOf(ctx),
    items,
    icons,
    prices,
    setPrice,
    sFinished,
    anointCost,
    softPct,
    isSoft,
    worthOf,
  };
  const soft = (
    <SoftMilestones
      pb={pb}
      ctx={ctx ?? null}
      softPct={softPct}
      setSoftPct={(v) => (setSoftPct(v), prefs.setStr("solver.softPct", String(v)))}
      isSoft={isSoft}
      worthOf={worthOf}
      prices={prices}
      setPrice={setPrice}
    />
  );
  if (flat) {
    const i = ms.findIndex((m) => !m.done);
    return (
      <>
        <Help id="solver-todo" className="cp-howto" summary="How to read it">
          Nothing gets fractured in this craft, so it's one stage: how many times you start it per finished item, what
          you spend, what's left to pay and the chance of finishing <b>without a new base</b>. Then what to do:{" "}
          <b>if the item is</b> like this (✓ = a target at a tier you want; "slot taken" = its slot holds something
          else: a lower tier of it, or a mod that can't sit beside it), <b>use</b> that, and how many times per attempt;
          where the same look takes different moves, the detail that decides. Click a line for the exact situations
          behind it.
        </Help>
        {soft}
        {i >= 0 && (
          <div className="cp-ms-flat">
            <StageBody stage={ms[i]} index={i} graph={graph} />
          </div>
        )}
      </>
    );
  }
  return (
    <>
      <Help id="solver-stages" className="cp-howto" summary="How to read the stages">
        A fractured mod stays until you start over, so the craft moves down through these stages: a fractured target
        can't be lost, a fractured unwanted mod takes its slot for good (red when it's a target's slot: dead). Per
        stage: how many times you get there per finished item, what you spend there, and on arrival what's left to pay
        and the chance of finishing <b>without a new base</b>. Then what to do there: <b>if the item is</b> like this (✓
        = a target at a tier you want; "slot taken" = its slot holds something else: a lower tier of it, or a mod that
        can't sit beside it), <b>use</b> that, and how many times per pass through the stage; where the same look takes
        different moves, the detail that decides. Click a line for the exact situations behind it. Lines are in the
        order the item gets further along; under them, how the stage ends and what it uses. Arrows: the share of
        arrivals that move on.
      </Help>
      {soft}
      <div className="cp-ms2" ref={box} style={{ paddingLeft: GUTTER }}>
        {geo && <ArrowLayer geo={geo} />}
        {rows.map((row, k) => (
          <div key={k} className="cp-ms2-row">
            {row.map(([m, i]) => (
              <div
                key={i}
                ref={(el) => void (el ? cards.current.set(i, el) : cards.current.delete(i))}
                className={`cp-ms-node cp-ms2-node${m.done ? " cp-ms-done" : m.dead ? " cp-ms-bad" : m.good ? " cp-ms-good" : " cp-ms-meh"}`}
              >
                <div className="cp-ms-title">{m.label}</div>
                {m.done ? (
                  <div className="small-label">
                    {fmt(pb.spend)} per finished item{pb.bases > 0 ? `, ${times(pb.bases)} bases` : ""}
                  </div>
                ) : (
                  <StageBody stage={m} index={i} graph={graph} />
                )}
              </div>
            ))}
          </div>
        ))}
      </div>
      <div className="muted small-label cp-howto">
        Where the {fmtPrice(pb.spend)} div goes:{" "}
        {parts.map(([m], k) => (
          <span key={k}>
            {k > 0 ? " + " : ""}
            {m.label.toLowerCase()} {times(m.entries)} × {fmtPrice(m.spend / Math.max(m.entries, 1e-12))} ={" "}
            {fmtPrice(m.spend)}
          </span>
        ))}{" "}
        (each stage's spend includes the new base after a brick there). Uses are per pass through the stage (per
        arrival), on average.
      </div>
    </>
  );
}
