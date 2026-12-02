// Recipe simulations off the UI thread: a recipe's 800–3000 runs can take up to ~2 s, which would
// freeze the Craft tab on the main thread. One job
// per message; the only recipe is the Craft of Exile import, rebuilt here from the job. The result is
// unpriced (`SimRuns`): the page prices it, so a price refresh doesn't come back here.
import { simulateRuns, type SimRuns } from "./recipes/craftRecipes";
import type { Pool, Settings } from "./craftSim";
import { importRecipe, IMPORT_ID, type CoeImport } from "./recipes/craftImport";

export interface SimJob {
  job: number;
  recipeId: string;
  pool: Pool;
  cfg: Settings;
  runs: number;
  /** The Craft of Exile import, when `recipeId` is IMPORT_ID (rebuilt here). */
  imported?: CoeImport;
}
export interface SimDone {
  job: number;
  recipeId: string;
  res: SimRuns | string;
}

self.onmessage = (e: MessageEvent<SimJob>) => {
  const { job, recipeId, pool, cfg, runs, imported } = e.data;
  let res: SimRuns | string;
  try {
    const r = recipeId === IMPORT_ID && imported ? importRecipe(imported).recipe : null;
    if (!r) throw new Error(`unknown recipe ${recipeId}`);
    res = simulateRuns(r, pool, cfg, runs);
  } catch (err) {
    res = String(err);
  }
  self.postMessage({ job, recipeId, res } satisfies SimDone);
};
