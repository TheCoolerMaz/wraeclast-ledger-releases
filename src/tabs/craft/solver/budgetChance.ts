// The chance a craft finishes within a budget, read off the emulator check's runs (`Played.costs`: each run's spend, null for a
// run that never finished). A run succeeds within B when it finished having spent ≤ B (bases, start-overs and
// every currency included; sold / extracted bricks' money back counted off, as in its spend). The share is a
// sample of `runs`, so its likely range is the Wilson 95% interval. The policy is the one that minimises the
// expected cost, not the one that maximises the chance within a budget: a budget-aware plan could do better.

/** Wilson score interval for k successes of n (95%). */
export function wilson(k: number, n: number, z = 1.96): { lo: number; hi: number } {
  if (n <= 0) return { lo: 0, hi: 1 };
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return { lo: Math.max(0, c - h), hi: Math.min(1, c + h) };
}

interface BudgetChance {
  /** Runs that finished within the budget, of `n`. */
  k: number;
  n: number;
  p: number;
  lo: number;
  hi: number;
}
export function budgetChance(costs: (number | null)[], budget: number): BudgetChance {
  const n = costs.length;
  const k = costs.filter((c) => c != null && c <= budget + 1e-9).length;
  return { k, n, p: n ? k / n : 0, ...wilson(k, n) };
}

/** The budget that finishes in at least share `q` of the runs (the ⌈q·n⌉-th cheapest finished run), or null
 * when fewer runs finished. */
export function budgetFor(costs: (number | null)[], q: number): number | null {
  const fin = costs.filter((c): c is number => c != null).sort((a, b) => a - b);
  const i = Math.max(1, Math.ceil(q * costs.length - 1e-9)) - 1;
  return i < fin.length ? fin[i] : null;
}

/** The finished runs' spend: cheapest, median, dearest (null without a finished run). */
export function costSpread(
  costs: (number | null)[],
): { min: number; median: number; max: number; finished: number } | null {
  const fin = costs.filter((c): c is number => c != null).sort((a, b) => a - b);
  if (!fin.length) return null;
  const m = fin.length >> 1;
  return {
    min: fin[0],
    median: fin.length % 2 ? fin[m] : (fin[m - 1] + fin[m]) / 2,
    max: fin[fin.length - 1],
    finished: fin.length,
  };
}
