// Playing a recipe (the Craft of Exile import) on the emulator. A recipe is a plain script
// (`Recipe.run(ctx)`), so it can't pause; instead an attempt has a seed, and playing "up to action N"
// runs the script from the attempt's starting item with that seed until its N-th action and stops it
// there. The same seed gives the same rolls, so each replay continues exactly where the last one ended,
// and the next action is whatever the script does next. Recipes mark which of their `steps` they're in
// with `ctx.at(i)` (the recipe's step list), so the panel can highlight it.
import { Ctx, Stop, isFinished, type Recipe } from "./craftRecipes";
import {
  mulberry32,
  stepItems,
  stepLabel,
  type Item,
  type Pool,
  type RevealOption,
  type Settings,
  type Step,
} from "../craftSim";

/** One action the script took: the item before it, what it was, what it used, the recipe's step. */
interface PlayAction {
  before: Item;
  after: Item;
  label: string;
  used: string[];
  step: number;
}
/** Where an attempt stands after a replay. */
interface PlayState {
  item: Item;
  actions: PlayAction[];
  /** The recipe's step the script is in (its last `ctx.at`), -1 before the first mark. */
  step: number;
  /** The attempt's end: "done" / a "finished, …" ending (finished) or why it failed; null = goes on. */
  end: string | null;
  finished: boolean;
}

class Pause extends Error {}

/** A Ctx that records each action and stops the script at `stop` (checked after each action and at each step mark). */
class PlayCtx extends Ctx {
  readonly actions: PlayAction[] = [];
  step = -1;
  constructor(
    pool: Pool,
    start: Item,
    rnd: () => number,
    cfg: Settings,
    private readonly stop: (c: PlayCtx, at: "action" | "mark") => boolean,
  ) {
    super(pool, start, rnd, cfg);
  }
  private record(before: Item, label: string, used: string[]) {
    this.actions.push({ before, after: this.item, label, used, step: this.step });
    if (this.stop(this, "action")) throw new Pause();
  }
  override at(i: number) {
    if (i === this.step) return;
    this.step = i;
    if (this.stop(this, "mark")) throw new Pause();
  }
  override try(s: Step): boolean {
    const before = this.item;
    const n = new Map(this.used);
    if (!super.try(s)) return false;
    this.record(before, stepLabel(s), usedSince(n, this.used, stepItems(s)));
    return true;
  }
  override use(s: Step, why = "") {
    const before = this.item;
    const n = new Map(this.used);
    super.use(s, why);
    this.record(before, why ? `${stepLabel(s)} (${why})` : stepLabel(s), usedSince(n, this.used, stepItems(s)));
  }
  override reveal(
    pick: (o: RevealOption[]) => RevealOption | null,
    echoes: boolean,
    fallback: (o: RevealOption[]) => RevealOption,
    lord?: Parameters<Ctx["reveal"]>[3],
  ): boolean {
    const before = this.item;
    const n = new Map(this.used);
    const good = super.reveal(pick, echoes, fallback, lord);
    const got = this.item.mods.find((m) => !before.mods.includes(m) && m.desecrated);
    this.record(
      before,
      `Reveal${got ? `: ${got.text}` : ""}${echoes ? " (Abyssal Echoes)" : ""}`,
      usedSince(n, this.used, []),
    );
    return good;
  }
  override restart(start: Item) {
    const before = this.item;
    super.restart(start);
    this.record(before, "Start again on another starting item", ["Starting item (bought)"]);
  }
}
/** The items used since `before` (the tally's growth), falling back to the step's own items. */
function usedSince(before: Map<string, number>, now: Map<string, number>, fallback: string[]): string[] {
  const out: string[] = [];
  for (const [k, v] of now) for (let i = 0; i < v - (before.get(k) ?? 0); i++) out.push(k);
  return out.length ? out : fallback;
}

/** The attempt's starting item (the same for every replay of one seed). */
export function attemptStart(recipe: Recipe, pool: Pool, seed: number): Item {
  return recipe.start(pool, mulberry32(seed));
}

/**
 * Replays an attempt (`seed`) until `until`: "next" = one action after `done` actions, "step" = to the end
 * of the recipe's step the script is in after `done` actions, "end" = to the attempt's end (at most
 * `cap` actions).
 */
export function playRecipe(
  recipe: Recipe,
  pool: Pool,
  cfg: Settings,
  seed: number,
  done: number,
  until: "next" | "step" | "end",
  cap = 100_000,
): PlayState {
  const rnd = mulberry32(seed);
  const start = recipe.start(pool, rnd);
  let stepAt: number | null = null;
  const stop = (c: PlayCtx, at: "action" | "mark") => {
    const n = c.actions.length;
    if (n === done && at === "action") stepAt = c.step;
    if (n >= cap) return true;
    if (until === "next") return at === "action" && n >= done + 1;
    if (until === "step") {
      if (n === done && at === "mark") stepAt = stepAt ?? c.step;
      // A new step mark after at least one action past `done`: stop before its first action.
      return at === "mark" && n > done && stepAt != null && c.step !== stepAt;
    }
    return false;
  };
  const ctx = new PlayCtx(pool, start, rnd, cfg, stop);
  if (done === 0) stepAt = -1;
  let end: string | null = null;
  try {
    end = recipe.run(ctx);
  } catch (e) {
    if (e instanceof Pause) end = null;
    else if (e instanceof Stop) end = e.message;
    else throw e;
  }
  return { item: ctx.item, actions: ctx.actions, step: ctx.step, end, finished: end != null && isFinished(end) };
}
