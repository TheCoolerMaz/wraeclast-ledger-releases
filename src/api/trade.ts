// The trade site (Rust `trade/`). Every call that reaches the network is made only from a button click.
import { invoke } from "@tauri-apps/api/core";

export type SearchStatus = "available" | "securable" | "online" | "any";

export interface PolicyView {
  policy: "search" | "fetch" | "data";
  state: "ready" | "wait" | "blocked";
  wait_s: number;
  blocked_until: number | null;
  reason: string | null;
  /** window_s includes our 2 s latency pad on server limits; server_window_s is the server's own. */
  limits: { max: number; window_s: number; server_window_s: number; used: number }[];
  last_headers: [string, string][];
  /** The last 429 on this policy this session: the site's headers and our counts then. */
  last_429: {
    at_unix: number;
    headers: [string, string][];
    body: string;
    ours: { max: number; window_s: number; server_window_s: number; used: number }[];
  } | null;
}

export interface TradeDataStatus {
  items_age_s: number | null;
  static_age_s: number | null;
  stats_age_s: number | null;
  filters_age_s: number | null;
  refresh_after_s: number;
}

export interface TradeItemEntry {
  text: string;
  name: string | null;
  type: string;
  group: string;
}

/** data/filters, parsed (trade/filters.rs). */
interface OptionDef {
  id: string | null;
  text: string;
}
export interface FilterDef {
  id: string;
  text: string;
  tip: string | null;
  min_max: boolean;
  options: OptionDef[];
  input: string | null;
}
export interface GroupDef {
  id: string;
  title: string;
  filters: FilterDef[];
}
export interface FilterDefs {
  statuses: OptionDef[];
  groups: GroupDef[];
}

export interface StatSuggestion {
  id: string;
  text: string;
  group: string;
}

type ModSection = "enchant" | "rune" | "implicit" | "explicit" | "fractured" | "desecrated" | "crafted" | "skill";

/** One stat filter row: a pasted mod line, a pseudo total or an added stat (trade/price_check.rs). */
export interface StatRow {
  line: string;
  kind: "mod" | "pseudo" | "added";
  /** Section label: explicit, implicit, rune, fractured, pseudo, … */
  group: string;
  section: ModSection | null;
  tier: number | null;
  /** Empty = unmatched: never searched. */
  ids: string[];
  trade_text: string | null;
  /** Roll and bounds in the item's own terms (as the tooltip shows them). */
  value: number | null;
  min: number | null;
  max: number | null;
  weight: number | null;
  /** Lines of one multi-line (hybrid) mod share this number: a count group counts the mod once
   * (its other ticked lines are sent as "if present"). Null with plain Ctrl+C text. */
  hybrid: number | null;
  negated: boolean;
  option: boolean;
  enabled: boolean;
  note: string | null;
  /** Pseudo totals (ids) this line adds to, with its multiplier there (Rust `TotalPart`). */
  totals?: { id: string; mult: number }[];
}

export type StatGroupType = "and" | "not" | "if" | "count" | "weight";

export interface StatGroup {
  type: StatGroupType;
  enabled: boolean;
  /** Count: matches needed ("at least N"); weight: sum bounds. */
  min: number | null;
  max: number | null;
  /** Count groups: min follows the ticked mods (ticked − 1 from three up, else all) until the
   * user edits it; an edited min is kept but never above the ticked count (TradeFilters
   * followCount). */
  auto_min: boolean;
  rows: StatRow[];
  /** Why the price check added this group (e.g. a skill-level total). */
  note?: string | null;
}

export interface FilterValue {
  enabled: boolean;
  min: number | null;
  max: number | null;
  option: string | null;
  input: string | null;
  note: string | null;
}

export interface GroupState {
  enabled: boolean;
  filters: Record<string, FilterValue>;
}

/** The one filter state (trade/filters.rs): the left panel edits it, Search sends it. */
export interface FilterState {
  status: SearchStatus;
  term: string;
  groups: Record<string, GroupState>;
  stats: StatGroup[];
}

export interface TradeSearchOut {
  query_id: string;
  total: number;
  inexact: boolean;
  cached: boolean;
  complexity: number | null;
  ids: string[];
  name: string | null;
  type: string | null;
  summary: string;
}

export interface CardLine {
  label: string;
  value: string | null;
  color: number;
}

interface CardMod {
  kind: "enchant" | "rune" | "implicit" | "fractured" | "explicit" | "crafted" | "desecrated" | "mutated";
  text: string;
  tier: string | null;
  /** Trade stat id ("explicit.stat_…"), new response format only. */
  stat?: string;
  /** The game's ranges for this mod's tier (one per number). */
  magnitudes?: [number, number][];
  /** From a mod that gives another line of the item too (its tier is the hybrid's). */
  hybrid?: boolean;
}

export interface ItemCard {
  icon: string | null;
  properties: CardLine[];
  requirements: string | null;
  granted_skills: string[];
  mods: CardMod[];
  dps: number | null;
  pdps: number | null;
  edps: number | null;
  ar: number | null;
  ev: number | null;
  es: number | null;
  ward: number | null;
  sockets: number;
  /** What's socketed in them, by name (socket order). */
  socketed?: string[];
  tags: string[];
  note: string | null;
}

export interface ListingRow {
  id: string;
  name: string;
  type_line: string;
  base_type: string;
  rarity: string | null;
  stack_size: number | null;
  ilvl: number | null;
  corrupted: boolean;
  price_amount: number | null;
  price_currency: string | null;
  price_currency_name: string | null;
  price_div: number | null;
  indexed: string;
  seller: "online" | "afk" | "offline";
  account: string;
  instant_buyout: boolean;
  fee: number | null;
  gone: boolean;
  frame_type: number | null;
  card: ItemCard;
  /** The item as the game's plain Ctrl+C text (Ctrl+C over its card copies it). */
  text?: string;
}

export interface ParsedItem {
  item_class: string | null;
  category: string | null;
  rarity: string;
  name: string;
  type_line: string | null;
  base_type: string;
  item_level: number | null;
  quality: number | null;
  gem_level: number | null;
  stack_size: [number, number] | null;
  map_tier: number | null;
  rune_sockets: number | null;
  corrupted: boolean;
  unidentified: boolean;
  mirrored: boolean;
  sanctified: boolean;
  fractured: boolean;
  advanced: boolean;
  /** Mod lines (advanced text: tier in the header, `(min-max)` per number). */
  mods?: {
    text: string;
    section: string;
    group: number;
    header: { tier: number | null } | null;
    ranges: ([number, number] | null)[];
  }[];
}

export interface PriceCheck {
  item: ParsedItem;
  kind: "unique" | "currency" | "gem" | "waystone" | "tablet" | "exact" | "equipment";
  state: FilterState;
  matched: number;
  lines: number;
  other_text: string[];
  notes: string[];
  /** Currency Exchange value of one unit in Divine (local valuation), stackables only. */
  exchange_div: number | null;
}

/** Same test as trade/item.rs `looks_like_item`: copied PoE2 item text. */
export function looksLikeItem(text: string): boolean {
  const first = text.trimStart().split(/\r?\n/, 1)[0] ?? "";
  return (first.startsWith("Item Class: ") || first.startsWith("Rarity: ")) && text.includes("--------");
}

/** The trade commands (one wrapper per Tauri command; `api` in index.ts joins every area's). */
export const tradeCommands = {
  tradeLimits: () => invoke<PolicyView[]>("trade_limits"),
  tradeDataStatus: () => invoke<TradeDataStatus>("trade_data_status"),
  tradeDataRefresh: () => invoke<TradeDataStatus>("trade_data_refresh"),
  tradeItems: () => invoke<TradeItemEntry[] | null>("trade_items"),
  tradeFilterDefs: () => invoke<FilterDefs | null>("trade_filter_defs"),
  tradeStatSuggest: (query: string, limit = 20) => invoke<StatSuggestion[]>("trade_stat_suggest", { query, limit }),
  tradeSearch: (league: string, state: FilterState) => invoke<TradeSearchOut>("trade_search", { league, state }),
  /** Trade-site page for these filters (local, no request). */
  tradeLink: (league: string, state: FilterState) => invoke<string>("trade_link", { league, state }),
  tradeFetch: (league: string, queryId: string, ids: string[]) =>
    invoke<ListingRow[]>("trade_fetch", { league, queryId, ids }),
  tradePriceCheck: (text: string, league: string) => invoke<PriceCheck>("trade_price_check", { text, league }),
  /** Exchange items' icon URLs (GGG's CDN) from the cached trade static data. */
  exchangeIcons: () => invoke<Record<string, string>>("exchange_icons"),
};
