// The exchange data: leagues, the Market board, price series, the sync (Rust `query.rs`, `ingest.rs`).
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { MarketQuote } from "../tabs/evs/reforgeModel";

/** How much of a league's history is kept (ingest::Range): its last `hours`, or back to its start. */
export type HistoryRange = { kind: "hours"; hours: number } | { kind: "start" };
export interface LeagueRange {
  name: string;
  /** Set in the app; null = `auto`. */
  set: HistoryRange | null;
  auto: HistoryRange;
  auto_why: string;
}

export interface LeagueInfo {
  id: number;
  name: string;
  markets_latest: number;
  hours_stored: number;
  /** Newest stored hour (unix seconds, the hour's start) for any league; null before the first sync. */
  latest_hour: number | null;
  /** This league's oldest stored hour (30 days, or back to the main league's start). */
  first_hour?: number | null;
}

export interface MarketRow {
  item: number;
  meta: string;
  name: string;
  item_class: string | null;
  category: string | null;
  value: number;
  value_div: number;
  change_pct: number | null;
  vol_24h: number;
  pairs: number;
  hours_traded_24h: number;
  stock: number;
}

/** Each market row's value in Divine by name (the Craft tab's and the Solver's prices). */
export const divPrices = (rows: MarketRow[]) => new Map(rows.map((r) => [r.name, r.value_div]));

/** Gold tab row: a MarketRow valued in Divine plus vendor data (query::GoldRow). */
export interface GoldRow extends MarketRow {
  /** GoldBaseTypePrices.Cost (unverified meaning: what a vendor pays per unit is assumed). */
  vendor_gold: number;
  /** Exchange gold fee per unit received when buying it. */
  gold_fee: number | null;
  stack_size: number | null;
}

/** Exchange prices (query::QuoteRow): every valued exchange item, vendor gold or not. */
export interface QuoteRow extends MarketRow {
  gold_fee: number | null;
  stack_size: number | null;
}

/** query::Liquidity: an item's sales over the last `days` days, hourly prices in Divine. */
export interface Liquidity {
  item: number;
  name: string;
  days: number;
  hours: number;
  units: number;
  /** Divine paid for those units (today's valuation of the other side). */
  div: number;
  p25: number;
  median: number;
  p75: number;
}

export interface Series {
  points: Point[];
  via: string | null;
}

export interface Point {
  hour: number;
  vwap: number;
  lo: number;
  hi: number;
  vol_x: number;
  vol_q: number;
}

export interface SyncProgress {
  done: number;
  total: number;
  hour: number;
  start: number;
  latest: number;
  items_error?: string | null;
  /** Fetching hours older than the 30-day window, back to the main league's start (`hour` = reached). */
  older?: boolean;
  /** Commits of fetched hours so far this sync: a change means new data is readable now. */
  stored?: number;
}

/** The market commands (one wrapper per Tauri command; `api` in index.ts joins every area's). */
export const marketCommands = {
  leagues: () => invoke<LeagueInfo[]>("leagues"),
  market: (league: string, unit: string) => invoke<MarketRow[]>("market", { league, unit }),
  gold: (league: string) => invoke<GoldRow[]>("gold", { league }),
  quotes: (league: string) => invoke<QuoteRow[]>("quotes", { league }),
  /** Every item's last week on the exchange (query::Liquidity). */
  liquidity: (league: string) => invoke<Liquidity[]>("liquidity", { league }),
  /** query::ItemMarkets: each item's 24h markets against Divine / Exalted / Chaos. */
  currencyMarkets: (league: string) =>
    invoke<{ item: number; name: string; markets: MarketQuote[] }[]>("currency_markets", { league }),
  series: (league: string, item: number, quote: string, from: number, to: number) =>
    invoke<Series>("series", { league, item, quote, from, to }),
  startSync: () => invoke<boolean>("start_sync"),
  /** The shown league keeps its whole history; true when it had been trimmed (a sync fetches it again). */
  useLeague: (league: string) => invoke<boolean>("use_league", { league }),
  leagueRanges: () => invoke<LeagueRange[]>("league_ranges"),
  /** null: automatic. True when a sync should run to fetch hours the league lost. */
  setLeagueRange: (league: string, range: HistoryRange | null) =>
    invoke<boolean>("set_league_range", { league, range }),
  onProgress: (f: (p: SyncProgress) => void): Promise<UnlistenFn> =>
    listen<SyncProgress>("sync-progress", (e) => f(e.payload)),
  onDone: (f: (err: string | null) => void): Promise<UnlistenFn> =>
    listen<string | null>("sync-done", (e) => f(e.payload)),
};
