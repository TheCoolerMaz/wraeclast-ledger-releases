// The two downloads the Trade and Craft tabs depend on (trade-site definitions, crafting pages), shared by the
// first-run dialog (FirstRunData.tsx) and each tab's own button: one run at a time each, its progress visible
// wherever it was started from, and a tab told when a run it didn't start has ended.
import { useSyncExternalStore } from "react";
import { api } from "../api";
import type { CraftStatus } from "../api/craft";
import type { TradeDataStatus } from "../api/trade";

export interface Download {
  running: boolean;
  /** Crafting pages fetched so far, of `total` (0 / 0 for the trade data, which has no progress events). */
  done: number;
  total: number;
  /** The last run's error, cleared when the next one starts. */
  error: string | null;
  /** The last run ended without an error. */
  ok: boolean;
}

export type DownloadKind = "trade" | "craft";

const IDLE: Download = { running: false, done: 0, total: 0, error: null, ok: false };
let state: Record<DownloadKind, Download> = { trade: IDLE, craft: IDLE };
const subs = new Set<() => void>();
const ended: Record<DownloadKind, Set<() => void>> = { trade: new Set(), craft: new Set() };
const runs: Partial<Record<DownloadKind, Promise<unknown>>> = {};

function set(k: DownloadKind, p: Partial<Download>) {
  state = { ...state, [k]: { ...state[k], ...p } };
  subs.forEach((f) => f());
}

export function useDownloads(): Record<DownloadKind, Download> {
  return useSyncExternalStore(
    (f) => {
      subs.add(f);
      return () => subs.delete(f);
    },
    () => state,
  );
}

/** Called when a run of `k` ends, whether it worked or not (files may have been saved either way). */
export function onDownloadEnd(k: DownloadKind, f: () => void): () => void {
  ended[k].add(f);
  return () => ended[k].delete(f);
}

/** Starts `k` unless it's already running, in which case the running one is returned. */
function run<T>(k: DownloadKind, body: () => Promise<T>): Promise<T> {
  const cur = runs[k];
  if (cur) return cur as Promise<T>;
  const p = (async () => {
    set(k, { running: true, done: 0, total: 0, error: null, ok: false });
    try {
      const r = await body();
      set(k, { ok: true });
      return r;
    } catch (e) {
      set(k, { error: String(e) });
      throw e;
    } finally {
      set(k, { running: false });
      delete runs[k];
      ended[k].forEach((f) => f());
    }
  })();
  runs[k] = p;
  return p;
}

/** Item names, stats and filter definitions from the trade site: what's missing or a week old (4 requests at most). */
export const downloadTradeData = (): Promise<TradeDataStatus> => run("trade", () => api.tradeDataRefresh());

/** The crafting pages that are missing or a week old, one every 5 s, with progress. */
export const downloadCraftData = (): Promise<CraftStatus> =>
  run("craft", async () => {
    const off = await api.onCraftProgress((p) => set("craft", { done: p.done, total: p.total }));
    try {
      return await api.craftRefresh();
    } finally {
      off();
    }
  });
