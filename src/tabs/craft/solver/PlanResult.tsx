// The solver panel's result: the answer (cost per finished item, profit once the finished item has a price),
// the recipe comparison, Save…, notes on how it was solved, what to do with the item in hand, the result
// tabs (Steps / Milestones / Currency used) and the solve's size.
import type { ReactNode } from "react";
import { fmtPrice } from "../../../lib/format";
import { prefs } from "../../../lib/prefs";
import type { RecipeCmp } from "../recipes/recipeGoal";
import { Answer, UsesTable, type Liquidity } from "../CraftPremade";
import { Help } from "../../../components/Help";
import { BudgetChanceView } from "./BudgetChanceView";
import { ASTRID, EXTRACTED_USE, RESTART_ITEM_USE, SOLD_USE } from "./craftCheck";
import { PLANNER_ASSUMPTIONS, type Playbook, type RouteRow, type SolveOut } from "./craftPlanner";
import { PlanSteps, stageCount, WhatToDo } from "./SolverViews";
import { finishedOf, fmt, ItemPrice, pctOf, type CheckCtx } from "./solverShared";
import type { PlanGoal } from "./usePlanGoal";
import type { Done, SaveSolve } from "./useSolve";
import type { Here } from "./useSolveView";
import { ageOf } from "./planRecord";

export type ResultTab = "plan" | "stages" | "uses";
/** A currency used per finished item, priced as solved (`UsesTable`'s rows). */
type Use = { name: string; n: number; price: number | null; note?: string };

/** A click count: whole clicks from 10 up. */
const fmtClicks = (n: number) =>
  n >= 10 || Number.isInteger(n) ? Math.round(n).toLocaleString("en-US") : n.toFixed(1);
/** Where the emulator check played from. */
const playedFromOf = (done: Done | null) => (done?.d.play && done.d.fromItem ? "your item" : "a new base");

/** What one finished item uses (the emulator's uses are per run: scaled by runs / finished), priced as
 * solved; the Crafts view's table (`UsesTable`). */
export function usesPerFinished(done: Done | null, prices: Map<string, number>): Use[] {
  const play = done?.d.play;
  if (!play?.uses) return [];
  const per = play.finished > 0 ? play.runs / play.finished : 1;
  return Object.entries(play.uses)
    .map(([name, n]) => {
      const base = name.endsWith(" (base)");
      // A sale's price varies by item: the runs' average sale per use (negative: money back).
      if (name === SOLD_USE)
        return { name, n: n * per, price: play.sold != null && n > 0 ? -play.sold / n : null, note: "as solved" };
      // Astrid's back: minus its price (the Orb of Extraction is priced as itself).
      const astrid = done?.input.prices[ASTRID] ?? prices.get(ASTRID);
      if (name === EXTRACTED_USE) return { name, n: n * per, price: astrid == null ? null : -astrid };
      const p = base
        ? (done?.input.basePrice ?? 0)
        : name === RESTART_ITEM_USE
          ? (done?.input.restartPrice ?? null)
          : (done?.input.prices[name] ?? prices.get(name) ?? null);
      return { name, n: n * per, price: p };
    })
    .sort((a, b) => (b.price ?? 0) * b.n - (a.price ?? 0) * a.n || b.n - a.n);
}

/** Before the first solve on the Solver: what it does and how to start. */
export function SolverIntro() {
  return (
    <div className="cp-empty">
      <div className="cp-empty-title">The cheapest way to craft it</div>
      <ol>
        <li>Pick the base and the mods you want (left), or import them from an item or a trade search.</li>
        <li>Say what it starts from: a new base, or an item that already has mods.</li>
        <li>
          Set what a new base costs (Check price fills it in), then <b>Solve</b>.
        </li>
      </ol>
      <div className="muted">
        You get the expected cost per finished item, the craft in steps, its milestones (with what items on the way are
        worth), and a guided run in the emulator.
      </div>
    </div>
  );
}

/** The answer (the Crafts view's shape): divine per finished item from a new base, bases and a priced
 * anointment included; profit once the finished item has a price (typed or checked). `onCraftIt`: follow
 * the solve in the emulator. */
export function SolveAnswer({
  result,
  fresh,
  done,
  freshPb,
  anointPick,
  anointDiv,
  salePrice,
  baseName,
  onCraftIt,
}: {
  result: SolveOut;
  fresh: number;
  done: Done | null;
  freshPb: Playbook | null;
  anointPick: PlanGoal["anointPick"];
  anointDiv: number | null;
  /** The finished item's price as typed or checked ("" = none). */
  salePrice: string | undefined;
  baseName: string | undefined;
  onCraftIt?: () => void;
}) {
  const solvedClick = done?.input.clickPrice ?? 0;
  const solvedRc = done?.input.restartClicks ?? 1;
  const playedFrom = playedFromOf(done);
  const bp = done?.input.basePrice ?? 0;
  const divCost =
    (solvedClick > 0 && freshPb ? freshPb.div : fresh) + bp + (anointPick && anointDiv != null ? anointDiv : 0);
  const t = salePrice?.trim().replace(",", ".") ?? "";
  const sale = t !== "" && Number.isFinite(Number(t)) ? Number(t) : null;
  const play = done?.d.play;
  return (
    <Answer
      cost={divCost}
      costTitle={`Expected spend per finished item from a new ${baseName ?? "base"}, every new base it buys included: the break-even sale price`}
      sales={sale}
      salesTitle="What one finished item sells for: check it or type it under the answer"
      profit={sale != null ? sale - divCost : null}
      profitTitle="The sale price less the cost per finished item"
      facts={
        <>
          {!result.converged && (
            <span className="warn-text" title="The solve stopped early: costs are lower bounds">
              ⚠ at least this
            </span>
          )}
          <span>
            from a new {baseName ?? "base"}
            {bp > 0 ? `, bases at ${fmtPrice(bp)} div included` : ""}
          </span>
          {solvedClick > 0 && freshPb ? (
            // prettier-ignore
            <span title="What the solve minimised: divine plus each click at the click price">
              and about {fmtClicks(freshPb.clicks + solvedRc)} clicks; with clicks at{" "}
              {fmtPrice(solvedClick)} div {fmt(fresh + bp + solvedClick * solvedRc)}
            </span>
          ) : freshPb ? (
            <span>about {fmtClicks(freshPb.clicks + solvedRc)} clicks</span>
          ) : null}
          {freshPb && freshPb.sold - (freshPb.extracted ?? 0) > 1e-9 && (
            <span title="Starting over sells the item given up on at the prices you counted (What the bricks are)">
              {fmtPrice(freshPb.sold - (freshPb.extracted ?? 0))} div back from selling bricks
            </span>
          )}
          {freshPb && (freshPb.extracted ?? 0) > 1e-9 && (
            <span title="Before starting over, Astrid's Creativity is taken back out with an Orb of Extraction">
              {fmtPrice(freshPb.extracted)} div of Astrid's taken out of bricks
            </span>
          )}
          {anointPick && (
            <span title={`Instilled after the craft: ${anointPick.emotions.join(" + ")} at the exchange valuation`}>
              {anointDiv != null
                ? `anointing ${anointPick.name} ${fmtPrice(anointDiv)} div included`
                : `anointing ${anointPick.name} not included (emotions not all priced)`}
            </span>
          )}
          {play &&
            // prettier-ignore
            <span
              title={`The solve played ${play.runs} times on the emulator ${playedFrom === "your item" ? "from your item" : "from a new base"}: ${play.finished} finished.${play.refused ? ` ${play.refused} moves weren't allowed and the next best was played.` : ""}`}
            >
              played {play.runs} times{playedFrom === "your item" ? " from your item" : ""}:{" "}
              {fmtPrice(play.mean)} ± {fmtPrice(2 * play.se)} div
              {play.clicks != null ? `, ${fmtClicks(play.clicks)} clicks` : ""}
              {play.finished < play.runs || play.refused ? <span className="warn-text"> ⚠</span> : null}
            </span>}
        </>
      }
      actions={
        <>
          {onCraftIt && (
            <button
              className="primary"
              onClick={onCraftIt}
              title="Craft it in the emulator, with the next move shown and done for you"
            >
              Craft it in the emulator
            </button>
          )}
          {onCraftIt && done?.d.fromItem && (
            <span className="muted small-label">
              {done.input.restartPrice != null
                ? "on your starting item (starting over buys another)"
                : "on your starting item (starting over buys a new base)"}
            </span>
          )}
        </>
      }
      aside={
        play?.costs?.length ? (
          <div className="rc-aside">
            <BudgetChanceView play={play} fromItem={playedFrom === "your item"} />
          </div>
        ) : undefined
      }
    />
  );
}

/** The finished item's price check and sale price. */
export function FinishedPrice({ ctx, price }: { ctx: CheckCtx; price: string | undefined }) {
  return (
    <div className="row rc-settings cp-sell">
      <span className="muted">The finished item</span>
      <ItemPrice
        ctx={ctx}
        get={() => finishedOf(ctx)}
        what={`the finished item (every target from its wanted tier's lowest roll${ctx.anoint ? `, anointed with ${ctx.anoint.name}` : ""})`}
        price={price ?? ""}
        onPrice={ctx.setPrice("done")}
      />
    </div>
  );
}

/** A recipe planned in the Solver beside this solve: its cost per item meeting these targets, and this
 * solve's (from the item, else a new base) against it. */
export function RecipeComparison({
  recipeCmp,
  fromItem,
  playbook,
  fresh,
  done,
}: {
  recipeCmp: RecipeCmp;
  fromItem: boolean;
  playbook: Playbook | null;
  fresh: number | null;
  done: Done | null;
}) {
  const plan =
    fromItem && playbook
      ? playbook.spend + (done?.input.restartPrice ?? done?.input.basePrice ?? 0)
      : fresh != null
        ? fresh + (done?.input.basePrice ?? 0)
        : null;
  let vs: ReactNode = null;
  if (plan != null && recipeCmp.cost != null) {
    const d = recipeCmp.cost - plan;
    vs = (
      <span className={d > 0 ? "cp-kind-done" : "muted"}>
        {" "}
        · this solve {fmtPrice(plan)} div
        {d > 0 ? `: ${fmtPrice(d)} cheaper (${pctOf(d / recipeCmp.cost)})` : d < 0 ? `: ${fmtPrice(-d)} dearer` : ""}
      </span>
    );
  }
  return (
    <div className="cp-recipe-cmp">
      <span className="muted">The recipe, {recipeCmp.name}: </span>
      {recipeCmp.cost != null ? (
        <>
          <b>{fmtPrice(recipeCmp.cost)} div</b>
          <span
            className="muted"
            title={`The emulator played its steps (starting items included): ${recipeCmp.perFinished != null ? `${fmtPrice(recipeCmp.perFinished)} div per finished item of any outcome, ` : ""}${pctOf(recipeCmp.share)} of which meet these targets`}
          >
            {" "}
            per item meeting these targets ({pctOf(recipeCmp.share)} of its finished items do)
          </span>
        </>
      ) : (
        <span className="muted">
          {recipeCmp.perFinished == null ? "never finishes" : "none of its finished items meet these targets"}
        </span>
      )}
      {recipeCmp.catalysing && (
        <span
          className="warn-text"
          title="Omen of Catalysing Exaltation (catalyst-weighted slams) isn't a solver move: this solve does without the recipe's catalysed slams"
        >
          {" "}
          ⚠ the solve can't use its catalysed slams
        </span>
      )}
      {vs}
    </div>
  );
}

/** Saved as … / Not saved, Save… (a name, then Save) and Re-solve at today's prices for a saved solve. */
export function SaveRow({
  done,
  playing,
  canSolve,
  run,
  saving,
  defaultName,
}: {
  done: Done | null;
  playing: boolean;
  canSolve: boolean;
  run: () => void;
  saving: SaveSolve;
  defaultName: () => string;
}) {
  const { saveName, setSaveName, saveMsg, setSaveMsg, save } = saving;
  return (
    <div className="cr-row cp-save">
      {done?.saved ? (
        <span className="muted small-label">
          Saved as <b>{done.saved.name}</b>, solved {ageOf(done.saved.at)} at that day's prices.
        </span>
      ) : (
        <span className="muted small-label">Not saved.</span>
      )}
      {saveName == null ? (
        <>
          <button
            className="linkbtn"
            onClick={() => (setSaveName(done?.saved?.name ?? defaultName()), setSaveMsg(null))}
            disabled={playing}
            title={
              playing
                ? "After the emulator check (it's saved with the solve)"
                : "Keep this solve on disk under a name, to open it again without solving"
            }
          >
            {done?.saved ? "Save as…" : "Save…"}
          </button>
          {done?.saved && (
            <button
              className="linkbtn"
              onClick={run}
              disabled={!canSolve}
              title="Solve this craft again at today's prices"
            >
              Re-solve at today's prices
            </button>
          )}
        </>
      ) : (
        <>
          <input
            className="cp-save-name"
            value={saveName}
            onChange={(e) => setSaveName(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && save()}
            autoFocus
          />
          <button onClick={save} disabled={!saveName.trim()}>
            Save
          </button>
          <button className="linkbtn" onClick={() => (setSaveName(null), setSaveMsg(null))}>
            cancel
          </button>
          <span className="muted small-label">a solve saved under the same name is replaced</span>
        </>
      )}
      {saveMsg && <span className={saveMsg === "Saving…" ? "muted small-label" : "error"}>{saveMsg}</span>}
    </div>
  );
}

/** How the solve counted clicks, a simplified or lazy solve, and a failed emulator check. */
export function SolveNotes({ result, done }: { result: SolveOut; done: Done | null }) {
  const solvedClick = done?.input.clickPrice ?? 0;
  const solvedRc = done?.input.restartClicks ?? 1;
  return (
    <>
      {solvedClick > 0 && (
        <div className="muted small-label">
          The costs to finish below count each click at {fmtPrice(solvedClick)} div (a start over at{" "}
          {fmtClicks(solvedRc)} {solvedRc === 1 ? "click" : "clicks"}).
        </div>
      )}
      {result.levelEdges != null &&
        // prettier-ignore
        <div
          className="muted"
          title="Solved with a simpler Whittling model to fit in memory. Its moves are safe; its cost may be slightly high."
        >
          Simplified Whittling: the exact solve was too big, so mod levels were grouped coarser (
          {result.levelEdges} level edges). Its moves are safe; its cost may be a little high.
        </div>}
      {result.lazy && (
        <div className="muted" title="Solved a slower, leaner way to fit in memory. Same answer.">
          Solved with lazy moves to fit in memory: the same answer.
        </div>
      )}
      {done?.d.playError && <div className="muted">The emulator check failed: {done.d.playError}</div>}
    </>
  );
}

/** What the solve says about the item in hand: an error, a reveal to rank, off the route, done, or what
 * it costs to finish with its best moves (bricked when the best only takes mods off or starts over). */
export function ItemHere({ here, busy, run }: { here: Here | null; busy: boolean; run: () => void }) {
  return (
    <>
      {here && "error" in here && <div className="muted">Your item: {here.error}</div>}
      {here && "reveal" in here && (
        <div>
          {here.reveal ? (
            <>
              <span className="muted">Reveal: take </span>
              {here.reveal.map((r, i) => (
                <span key={i} className={i === 0 ? "cp-best" : "muted"}>
                  {i > 0 && " · "}
                  {i === 0 ? <b>{r.o.m.text}</b> : r.o.m.text} {r.v != null ? `(${fmt(r.v)} to finish)` : ""}
                </span>
              ))}
            </>
          ) : (
            <span className="muted">Draw the reveal options (Reveal) and the solver ranks them.</span>
          )}
        </div>
      )}
      {here && "key" in here && !here.goal && here.value == null && (
        <div className="muted">
          Your item is off the route the solve worked out.{" "}
          <button className="linkbtn" onClick={run} disabled={busy}>
            Solve for this item
          </button>
        </div>
      )}
      {here && "key" in here && here.goal && <div className="cp-done">Your item has every target.</div>}
      {here && "key" in here && !here.goal && here.value != null && (
        <>
          <div>
            <span className="muted">Your item: </span>
            <b>{fmt(here.value)}</b>
            <span className="muted"> to finish</span>
          </div>
          {(() => {
            // Bricked: the best move only takes mods off (annul back down) or starts over.
            const top = here.choices[0];
            if (!top || (top.step && top.step.kind !== "annul")) return null;
            const annul = here.choices.find((c) => c.step?.kind === "annul");
            const fresh = here.choices.find((c) => !c.step);
            return (
              <div
                className="cp-bricked"
                title="Rolling on costs more than recovering: annul mods off it, or start on a new base"
              >
                <b>Bricked.</b>{" "}
                {annul && (
                  <>
                    Annul back down: {fmt(annul.q)} to finish{annul.bound ? " or more" : ""}
                  </>
                )}
                {annul && fresh && " · "}
                {fresh && <>new base: {fmt(fresh.q)}</>}
              </div>
            );
          })()}
          <table className="cp-moves">
            <tbody>
              {here.choices.map((c, i) => (
                <tr key={c.label} className={i === 0 ? "cp-best" : ""}>
                  <td>{i === 0 ? "Best" : ""}</td>
                  <td>{c.label}</td>
                  <td className="num muted" title="This move's own cost">
                    {fmtPrice(c.cost)}
                  </td>
                  <td
                    className="num"
                    title="Expected divine to finish after this move, playing the best move from then on"
                  >
                    {fmt(c.q)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </>
  );
}

/** The result's tabs: Steps, Milestones / What to do, Currency used. Every view stays mounted (prices typed
 * on Milestones survive a tab switch), the others hidden. */
export function ResultTabs({
  resultTab,
  setResultTab,
  route,
  playbook,
  fromItem,
  moveItems,
  icons,
  checkCtx,
  uses,
  done,
  liquidity,
}: {
  resultTab: ResultTab;
  setResultTab: (t: ResultTab) => void;
  route: RouteRow[];
  playbook: Playbook | null;
  fromItem: boolean;
  moveItems: Map<string, string[]>;
  icons: Record<string, string>;
  checkCtx: CheckCtx | null;
  uses: Use[];
  done: Done | null;
  liquidity: Map<string, Liquidity>;
}) {
  const playedFrom = playedFromOf(done);
  const multiStage = !!playbook && stageCount(playbook) >= 2;
  const tabs: [ResultTab, string, string, boolean][] = [
    [
      "plan",
      "Steps",
      "The craft in steps: what to use at each and where it leads; the likeliest way through opens to why",
      true,
    ],
    [
      "stages",
      multiStage ? "Milestones" : "What to do",
      multiStage
        ? "The stages an item passes through (what's fractured), what to do in each, what items there are worth, and the bricks"
        : "What to do in each situation, what items on the way are worth, and the bricks",
      !!playbook && (playbook.milestones.length > 1 || playbook.bricks.length > 0 || playbook.rows.length > 0),
    ],
    [
      "uses",
      "Currency used",
      "What one finished item uses, from the emulator's runs",
      uses.length > 0 && !!done?.d.play,
    ],
  ];
  const shownTab = tabs.find((t) => t[0] === resultTab && t[3]) ? resultTab : "plan";
  return (
    <>
      <nav className="cp-tabs">
        {tabs
          .filter((t) => t[3])
          .map(([k, label, title]) => (
            <button
              key={k}
              type="button"
              className={"subnav-item" + (k === shownTab ? " on" : "")}
              title={title}
              onClick={() => (setResultTab(k), prefs.setStr("solver.tab", k))}
            >
              {label}
            </button>
          ))}
      </nav>
      {/* every view stays mounted (prices typed on Milestones survive a tab switch), the others hidden */}
      <div className="cp-tab" hidden={shownTab !== "plan"}>
        {playbook && <PlanSteps pb={playbook} fromItem={fromItem} items={moveItems} icons={icons} route={route} />}
        {/* prettier-ignore */}
        <Help id="solver-decides" className="cp-howto" summary="How the solver decides">
          Every move is scored by its <b>expected cost to finish</b>: its own price, plus for each way it
          can land the chance × what's left to pay from there (playing the best move again after every
          roll). The move with the lowest score is the one to use. Carry on while that's below a new base
          and everything after it ({route[0]?.fresh != null ? fmt(route[0].fresh) : "the start-over cost"}
          ); when recovering beats rolling on, the item is <b>bricked</b>: annul back down or start over.{" "}
          Items are described the way the solver sees them: <b>✓</b> = a target at a wanted tier,{" "}
          <b>too low</b> = a lower tier of the target holds its place (it has to go before the wanted tier
          can land), <b>blocked</b> = the same, or another mod that can't sit beside it (a hybrid in its
          group, a wand's other element), <b>unwanted</b> = mods you don't need; <b>fractured</b> = can't
          be removed until you start over; "below the lowest wanted" = unwanted mods Whittling takes
          before your wanted ones; <b>crafted</b> = an essence's or alloy's mod.
        </Help>
      </div>
      <div className="cp-tab" hidden={shownTab !== "stages"}>
        {playbook && <WhatToDo pb={playbook} fromItem={fromItem} items={moveItems} icons={icons} ctx={checkCtx} />}
      </div>
      <div className="cp-tab" hidden={shownTab !== "uses"}>
        {uses.length > 0 && done?.d.play && (
          <>
            <div className="cr-label">Currency used per finished item</div>
            <div className="muted small-label">
              The solve played {done.d.play.runs} times on the emulator, from {playedFrom} each time
              {playedFrom === "your item" ? " (it isn't counted; starting over buys new bases)" : ""}, at the prices it
              was solved at.
            </div>
            <UsesTable
              rows={uses}
              liquidity={liquidity}
              per="Per finished item"
              totalTitle={`${done.d.play.finished} of ${done.d.play.runs} runs finished; uses per finished item`}
            />
          </>
        )}
      </div>
    </>
  );
}

/** Items without an exchange price, and the solve's size and time. */
export function SolveStats({ result }: { result: SolveOut }) {
  return (
    <>
      {result.unpriced.length > 0 && (
        <details className="muted small-label">
          <summary>{result.unpriced.length} items have no exchange price, so moves using them aren't offered</summary>
          {result.unpriced.join(", ")}.
        </details>
      )}
      <div className="muted small-label">
        {result.states} states, {result.moves.length} moves, solved in {result.ms} ms
        {result.merged.length
          ? ` (${result.merged.length} set${result.merged.length > 1 ? "s" : ""} of interchangeable targets merged)`
          : ""}
        {result.converged ? "" : " (stopped early: costs are lower bounds)"}.
      </div>
    </>
  );
}

/** How the solve is worked out (the planner's assumptions), folded. */
export function PlannerAssumptions() {
  return (
    <details className="muted small-label">
      <summary>How it's worked out</summary>
      <ul>
        {PLANNER_ASSUMPTIONS.map((a) => (
          <li key={a}>{a}</li>
        ))}
      </ul>
    </details>
  );
}
