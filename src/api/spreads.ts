// The Spreads engine's payload: price ranges, arbitrage routes, ladders (Rust `spreads/`).
import { invoke } from "@tauri-apps/api/core";

export interface RangeRow {
  a: number;
  b: number;
  categories: string[];
  median_range_pct: number;
  p25_range_pct: number;
  hours: number;
  margin_pct: number;
  inside: InsideRatios;
  vwap_b_per_a: number;
  vol_div_h: number;
  balance: number;
  high_end_share: number;
  cycle_cap_div_h: number;
  hold: number;
  gold_per_div: number;
  div_per_mgold: number;
  stock_a: number;
  stock_b: number;
  depth_div: number;
  turnover_h: number | null;
  pressure_pct: number | null;
  drift_24h_pct: number | null;
  drift_7d_pct: number | null;
  adverse_24h_pct: number | null;
  days_held: number;
  days_total: number;
  tod_item: number;
  tod_cheap_hour: number | null;
  tod_dear_hour: number | null;
  tod_edge_pct: number | null;
}

export interface LoopRow {
  path: [number, number, number];
  categories: string[];
  rates: [number, number, number];
  gain_pct: number;
  min_leg_div_h: number;
  gold_per_div: number;
  div_per_mgold: number;
  depth_div: number;
  /** Per leg: Divine of the received item listed in the latest hour (what a take can consume). */
  take_depth_div: [number, number, number];
  windows_active: number;
  windows_held: number;
  median_gain_pct: number | null;
  worst_rates: [number, number, number];
  /** Per leg: whether worst_rates[i] is evidenced as a takeable price (two-sided hours). */
  instant: [boolean, boolean, boolean];
  worst_gain_pct: number;
  median_worst_gain_pct: number | null;
  worst_windows_held: number;
  profit_gain_pct: number;
}

export interface Level {
  cheap: number;
  pricey: number;
  price: number;
  better_div_h: number;
  tie_div_h: number;
  hours: number;
  better_hours: number;
  tie_hours: number;
  /** Same counts over the last `Ladder.recent_h` hours. */
  recent_better_hours: number;
  recent_tie_hours: number;
  improved: boolean;
}

export interface Ladder {
  pricey: number;
  cheap: number;
  /** Current fair price: median VWAP of the last 3 traded hours (cheap per pricey). */
  anchor: number;
  /** Median hourly VWAP over the whole window. */
  anchor_window: number;
  bids: Level[];
  asks: Level[];
  window_h: number;
  recent_h: number;
  bid_queue_div: number;
  ask_queue_div: number;
  /** The crowd's lows / highs (P, ascending): the levels rarer hour extremes are clipped to. */
  crowd_lows?: number[];
  crowd_highs?: number[];
}

export interface Spreads {
  latest: number;
  /** Hours since the league's first stored hour (a league that began inside the stored
   *  history); null when it is as old as the history. */
  league_age_h: number | null;
  /** Hours the ranges and ladders were read over: 24, fewer in a league's first day. */
  window_h: number;
  ladders: Record<string, Ladder>;
  ranges: RangeRow[];
  loops: LoopRow[];
  names: Record<string, string>;
  value_div: Record<string, number>;
  gold_fee: Record<string, number>;
  categories: string[];
  /** Items traded in the window with a value but no gold fee: every market with one is left out. */
  fee_unknown?: string[];
}

export interface Ratio {
  cheap: number;
  pricey: number;
  price: number;
  hours: number;
}

interface InsideRatios {
  vwap: number | null;
  anchor: number | null;
  common_low: Ratio | null;
  common_high: Ratio | null;
  buy: Ratio | null;
  sell: Ratio | null;
  margin_pct: number | null;
}

export interface FlipDetail {
  pricey: number;
  cheap: number;
  tod: {
    hour_utc: number;
    samples: number;
    dev_pct: number | null;
    median_range_pct: number | null;
    avg_vol_div: number;
  }[];
  daily: { end: number; vwap: number | null; median_range_pct: number | null; vol_div: number; hours_traded: number }[];
  ratios: InsideRatios;
}

/** The spreads commands (one wrapper per Tauri command; `api` in index.ts joins every area's). */
export const spreadsCommands = {
  spreads: (league: string) => invoke<Spreads | null>("spreads", { league }),
  flipDetail: (league: string, a: number, b: number) => invoke<FlipDetail | null>("flip_detail", { league, a, b }),
};
