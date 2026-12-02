import type { MarketQuote } from "./reforgeModel";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { BaseGroup, Pool } from "./craftSim";
import type { SearchData } from "./searchKinds";
import type { CoeImport } from "./craftImport";
import type { Query, QueryOut, SavedInfo, SavedOpen, SavedView, SolveOut, SolveProgress, SolveReq } from "./craftPlanner";
import type { Played } from "./craftCheck";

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

export interface Flips {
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
  tod: { hour_utc: number; samples: number; dev_pct: number | null; median_range_pct: number | null; avg_vol_div: number }[];
  daily: { end: number; vwap: number | null; median_range_pct: number | null; vol_div: number; hours_traded: number }[];
  ratios: InsideRatios;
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

// ---- Trade site (see src-tauri/src/trade). Every call that reaches the network is made only
// from a button click.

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

/** Requests to one outside service this session (src-tauri/src/netlog.rs). */
export interface ServiceView {
  service: "trade" | "exchange" | "account";
  label: string;
  host: string;
  pace: string;
  total: number;
  last_min: number;
  last_5min: number;
  last_hour: number;
  errors: number;
  throttled: number;
  last_at: number | null;
  last_status: string | null;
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
  mods?: { text: string; section: string; group: number; header: { tier: number | null } | null; ranges: ([number, number] | null)[] }[];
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

// ---- Build-aware trade (src-tauri/src/pob.rs): Path of Building headless, local only.

/** A stat listings can be sorted by (PoB's power stat list + resistances). */
export interface PobStatDef {
  stat: string;
  label: string;
  /** "Taken X damage": lower is better. */
  lower_better: boolean;
}

/** An equipped item (PoB's view: current variant, rolls applied). */
export interface PobItem {
  slot: string;
  name: string;
  /** Rare / unique name without the base. */
  title?: string;
  base?: string;
  rarity?: "normal" | "magic" | "rare" | "unique";
  quality?: number;
  ilvl?: number;
  corrupted?: boolean;
  /** Weapon set (1 / 2) of weapon slots and their jewel sockets. */
  set?: number;
  /** A tree jewel socket whose node isn't allocated. */
  inactive?: boolean;
  lines?: { t: string; k: string; unsupported?: boolean }[];
  /** The item as the game's plain Ctrl+C text. */
  text?: string;
}

/** A gem of a skill group as Path of Building has it. */
export interface SkillGem {
  name: string;
  level?: number | null;
  quality?: number | null;
  support?: boolean | null;
  /** Switched off in PoB. */
  disabled?: boolean | null;
  /** Not in PoB's gem data. */
  unknown?: boolean | null;
}
/** An enabled skill group of the build (gems, the level it needs when above the character's, main skill). */
export interface SkillGroup {
  index: number;
  label: string;
  needs_level?: number | null;
  main?: boolean | null;
  /** What grants a skill that isn't a gem: an item's name, a passive, "the weapon's default attack". */
  from?: string | null;
  gems?: SkillGem[];
}

/** An allocated passive (sidecar `summary`). */
interface PobPassive {
  id: number;
  name: string;
  kind: "keystone" | "notable" | "small";
  asc?: boolean;
}

/** Gem advice for the DPS skill (pob/gems.lua): PoB's DPS change in % for each. */
export interface GemAdvice {
  skill: string;
  group: number;
  dps_stat: string;
  dps: number;
  /** The skill gem's next level the character allows and 20% quality (not for item-granted skills). */
  active?: { name: string; level: number; quality: number; level_to?: number; level_pct?: number; quality_pct?: number } | null;
  /** The group's supports: the DPS lost without each. */
  supports: { name: string; level?: number; pct?: number | null; disabled?: boolean }[];
  /** The enabled support worth the least. */
  weakest?: string | null;
  /** Support gems that would add DPS, best first, one per gem family. */
  candidates: {
    name: string;
    level: number;
    /** Added to the group (as if a socket were free). */
    add_pct?: number | null;
    /** A support of the same family the group has: tried in its place. */
    replaces?: string | null;
    replace_pct?: number | null;
    /** In place of the weakest support. */
    swap_pct?: number | null;
    /** Another skill group uses it. */
    used_by?: string | null;
    /** A lineage support (a unique gem). */
    lineage?: boolean | null;
  }[];
  tried: number;
  seconds: number;
}

/** A saved tree on a newer build of the character (before updating). */
export interface TreeCheck {
  id: string;
  name: string;
  nodes: number;
  dropped: number;
  at_level: boolean;
}

export interface PobBuild {
  class: string | null;
  ascendancy: string | null;
  level: number | null;
  nodes: number;
  passives?: PobPassive[];
  main_skill: string | null;
  /** PoB's own main skill when another is the main skill here: the character's chosen DPS skill, or the
   *  strongest when PoB's has no DPS. */
  pob_main_skill?: string | null;
  /** The character's chosen DPS skill is the main skill. */
  dps_skill_chosen?: boolean;
  /** The chosen DPS skill isn't usable in this build (auto counts instead). */
  dps_skill_missing?: string | null;
  /** Enabled skill groups with gems (the DPS skill picker). */
  skill_groups?: SkillGroup[];
  items: PobItem[];
  /** The weapon set PoB calculates with. */
  weapon_set?: number;
  /** "FullDPS" when a skill is ticked "Include in Full DPS" in PoB, else "CombinedDPS". */
  dps_stat: string;
  stats: PobStatDef[];
  /** Output with the equipped items. */
  base: Record<string, number>;
  /** Enabled skill groups whose gems need a higher level than the character's (usually another
   *  character's skills kept by PoB's import). */
  unusable_skills?: { label: string; needs_level: number }[];
}

interface PobSlotScore {
  slot: string;
  replaces: string | null;
  stats: Record<string, number>;
}

export interface PobScore {
  id: string;
  /** PoB item text the listing became. */
  text: string | null;
  slots: PobSlotScore[];
  error: string | null;
}

/** "Find best" for a slot (trade/find_best.rs, pob/findbest.lua). */
export interface FindBestRequest {
  slot: string;
  /** stat "dps" = the build's DPS stat. */
  weights: { stat: string; weight: number }[];
  resistances: boolean;
  attributes: boolean;
  corrupted: boolean;
  runes: boolean;
  /** Weighted-sum minimum as a percentage of the slot's item's own sum. */
  min_pct: number;
  /** Skill group whose DPS counts (Tree tab's "DPS from"); omitted = PoB's main skill. */
  main_skill?: number;
  /** Without main_skill: the skill with this label if usable (the Tree tab's pick), else PoB's main
   *  skill when it has DPS, else the strongest. */
  dps_skill?: string | null;
}

interface FindBestMod {
  id: string;
  /** Trade stat text ("#% increased Attack Speed"). */
  text: string;
  section: string;
  /** The line PoB was given, at `value` (the middle of the stat's range for the slot). */
  line: string;
  value: number;
  min: number | null;
  max: number | null;
  /** Σ weight × ln(stat ÷ stat on the blank base) × 100 with the mod alone at `value`. */
  worth: number;
  /** Per point of the stat (the trade weight before rounding). */
  weight: number;
  /** Shown stats' change from the blank base: percent, or points for resistances / stats at 0. */
  changes: Record<string, number>;
  /** At the top of its range: the roll, its worth, and that ÷ the per-point prediction (< 0.75 = a threshold). */
  top?: number | null;
  top_worth?: number | null;
  linearity?: number | null;
}

interface FindBest {
  slot: string;
  base: string;
  replaces: string | null;
  category: string;
  category_key: string;
  level: number | null;
  dps_skill: string | null;
  current: number;
  current_changes: Record<string, number> | null;
  stats: { stat: string; label: string; weighted: boolean; weight: number | null }[];
  dps_stat: string;
  mods: FindBestMod[];
  floors: { stat: string; id: string; label: string; min: number; why: string }[];
  tested: number;
  calcs: number;
  ms: number;
  current_text: string | null;
}

export interface FindBestOut {
  find: FindBest;
  /** The filter state (weighted-sum group + floors): for the Trade site ↗ link. */
  state: FilterState;
  ticked: number;
  min: number;
  current_sum: { sum: number; counted: number; read: number; lines: number; unweighted: string[] } | null;
  current_note: string | null;
}

/** This build's version and where updates come from (Rust `updates::Status`). */
export interface UpdateStatus {
  version: string;
  source: string;
}
/** A newer release (Rust `updates::Available`). */
export interface UpdateAvailable {
  version: string;
  notes: string | null;
}

export interface PobStatus {
  /** luajit or the PoB source missing. */
  problem: string | null;
  build: PobBuild | null;
  /** The saved build didn't load. */
  error: string | null;
  /** The active character (its active variant is `build`). */
  character?: CharacterView | null;
}

// ---- Characters (src-tauri/src/characters.rs): builds the user keeps, each with tree variants.

export const CURRENT_VARIANT = "current";

interface CharacterSummary {
  class: string | null;
  ascendancy: string | null;
  level: number | null;
  nodes: number;
  main_skill: string | null;
}

interface VariantView {
  id: string;
  name: string;
  /** Main-tree points. */
  nodes: number;
  /** Nodes that don't connect on the character's current base. */
  dropped: number[];
  /** A tree saved for another level: the character level it is for. */
  level: number | null;
}

/** A plan's gear template (src-tauri/pob/plans.lua archetypes). */
export interface TemplateSpec {
  archetype: string;
  class?: string | null;
  ascendancy?: string | null;
  /** "rare-2" (default) | "rare" | "bare". */
  mods?: string | null;
}

interface Archetype {
  id: string;
  name: string;
  class: string;
  ascendancy: string;
  defence: string;
  attr: string;
  weapons: string[];
  skills: string[];
}

export interface Archetypes {
  archetypes: Archetype[];
  classes: { name: string; ascendancies: string[] }[];
  modes: { id: string; label: string }[];
}

export interface CharacterView {
  id: string;
  name: string;
  kind: "real" | "plan";
  summary: CharacterSummary | null;
  template: TemplateSpec | null;
  /** Slots of a template plan holding the user's own item (or emptied). */
  own_slots: string[];
  /** What the template assumed or couldn't do. */
  notes: string[];
  variants: VariantView[];
  /** CURRENT_VARIANT or a variant id. */
  active: string;
  /** The Tree tab's state for this character (marks, settings, DPS skill, last result). */
  tree: unknown;
  /** The skill whose DPS counts (a skill group's label; null = PoB's main skill, or the strongest). */
  dps_skill?: string | null;
  /** Imported from the old single build: the old tree state is still to be moved in. */
  legacy: boolean;
  updated: number;
  /** When its base build was last pasted, imported or updated (unix seconds). */
  base_updated?: number | null;
  /** Character, variant and build: tells a result run on another tree apart. */
  key: string;
  /** The game character the base was imported from (PoB's lastCharacterHash = sha1 of its name). */
  game_hash: string | null;
}

/** One of a character's trees (`character_stops`): its own (CURRENT_VARIANT) or a saved one. */
export interface CharacterStop {
  id: string;
  level: number | null;
  nodes: number;
  dps_stat: string;
  base: Record<string, number>;
  main_skill: string | null;
}

export interface CharacterList {
  active: string | null;
  characters: CharacterView[];
}

/** A run at another level: the character at `level`, starting from the tree of `tree_from` (a build code). */
interface LevelAt {
  id: string;
  level: number;
  tree_from?: string | null;
  /** Without tree_from: start from the tree in use (a picked saved tree), else the character's own. */
  from_active?: boolean;
}

/** "Current" or the variant's name. */
export function variantName(c: CharacterView, id = c.active): string {
  return c.variants.find((v) => v.id === id)?.name ?? "Current";
}

// ---- Passive tree (Tree tab; src-tauri/pob/tree.lua): PoB headless, local only.

/** A passive node as PoB places it (tree units, y down). */
export interface TreeNode {
  id: number;
  /** Name (attribute nodes: "Attribute" until allocated, then the chosen one). */
  n: string;
  /** PoB node type: Normal | Notable | Keystone | Socket | ClassStart | AscendClassStart. */
  t: string;
  x: number;
  y: number;
  /** Stat lines. */
  sd: string[];
  /** Ascendancy it belongs to. */
  asc?: string;
  /** +5 to any Attribute (Str / Dex / Int chosen on allocation). */
  attr?: boolean;
  /** Class start: the classes starting here. */
  cls?: string[];
  /** Usable only while these nodes are allocated (e.g. Oracle's Unseen Path). */
  lock?: number[];
  /** Linked to nothing in the data. */
  iso?: boolean;
}

interface TreeClass {
  id: number;
  name: string;
  start: number;
  asc: { id: number; name: string; start: number }[];
}

/** `tree_data`: the saved build's tree (or PoB's default). Edge = [a, b] or [a, b, cx, cy, r] (arc). */
export interface TreeData {
  version: string;
  class: string;
  class_id: number;
  ascendancy: string | null;
  start: number;
  classes: TreeClass[];
  nodes: TreeNode[];
  edges: number[][];
  /** Allocated node ids (all: start, ascendancy, weapon sets). */
  alloc: number[];
  /** Weapon-set points: id → set (kept as in the build). */
  weapon: Record<string, number>;
  /** Allocated but not connected to the start through a jewel the optimiser can't use (kept). */
  floating: number[];
  /** Nodes a socketed jewel lets be allocated without a connection (From Nothing's keystone radius,
   * Intuitive Leap-likes): the optimiser may take or refund them on their own. */
  free?: number[];
  /** Allocated main-tree points the optimiser may move. */
  points: number;
  /** Main-tree points the character has at its level as PoB counts them: level − 1 + quest_points (the
   * quests whose zone level it has reached) + extra_points ("grants N passive skill points") −
   * weapon_points (the larger weapon set). */
  available: number;
  level: number;
  quest_points: number;
  extra_points: number;
  weapon_points: number;
  /** The game's gold per refunded point at this level (PoB's goldRespecPrices). */
  gold_per_refund?: number;
  /** Weapon-set points the level allows (its quest points + PoB's PassivePointsToWeaponSetPoints). */
  weapon_allowed?: number;
  /** Quest points by level: [zone level, points by then], ascending (PoB's quest data). */
  quest_levels?: [number, number][];
  bounds: [number, number, number, number];
}

/** The part of `TreeData` that depends only on the tree version (745 KB; `tree_data` sends it only
 * when the UI doesn't have that version's). */
export type TreeStatic = Pick<TreeData, "version" | "classes" | "nodes" | "edges" | "bounds">;

/** `tree_data`'s answer: the build's part (~0.4–5 KB), `overrides` = its nodes that draw differently
 * from the static ones (attribute choices …), and the static part when asked without it. */
export type TreePart = Omit<TreeData, "classes" | "nodes" | "edges" | "bounds"> & { overrides: TreeNode[]; static?: TreeStatic };

/** A build's part put into its static part: the whole tree, as PoB exports it at once. */
export function joinTree(st: TreeStatic, part: TreePart): TreeData {
  const { overrides, static: _static, ...rest } = part;
  const by = new Map(overrides.map((n) => [n.id, n]));
  return { ...rest, classes: st.classes, nodes: st.nodes.map((n) => by.get(n.id) ?? n), edges: st.edges, bounds: st.bounds };
}

/** The static tree last sent (kept while the app runs). */
let treeStatic: TreeStatic | null = null;

async function treeData(): Promise<TreeData> {
  // the static part this call can use: one kept meanwhile by a later call may be another version's
  const have = treeStatic;
  const part = await invoke<TreePart>("tree_data", { have: have?.version ?? null });
  const st = part.static ?? have;
  if (!st || st.version !== part.version) throw new Error(`no static tree for version ${part.version}`);
  if (part.static) treeStatic = part.static;
  return joinTree(st, part);
}

export interface TreeWeight {
  /** A PoB output stat, or "dps" = the build's DPS stat. */
  stat: string;
  weight: number;
}

export interface TreeFloor {
  stat: string;
  min: number;
}

/** `tree_skills`: the build's skill groups and PoB's DPS for each as the main skill. */
export interface TreeSkills {
  /** The build's main skill (socket group index, 1-based). */
  main: number;
  /** "FullDPS" when skills are ticked "Include in Full DPS" (the main skill doesn't matter then). */
  dps_stat: string;
  /** `needs_level`: the character level its gems need, when above the build's (it can't use it). */
  list: { index: number; label: string; dps: number; full_dps: boolean; slot?: string; source?: string; needs_level?: number }[];
}

export interface OptimiseReq {
  mode: "improve" | "scratch";
  /** Socket group to count as the main skill for the run (default: the build's). */
  main_skill?: number;
  /** Points, or "available" = what the character has at its level. */
  budget?: number | "available";
  weights: TreeWeight[];
  floors: TreeFloor[];
  attributes: boolean;
  required: number[];
  avoid: number[];
  /** CPU seconds after which the run stops with the best so far; omitted (the Tree tab): it runs until no branch cut helps. */
  max_seconds?: number;
  /** Stats that mustn't end below the build's own value ("dps" = the DPS stat): the goal presets. */
  keep?: string[];
  /** My tree: each refund must raise the score by at least this many % (default 0: refunds are free). */
  refund_min_pct?: number;
  /** My tree: at most this many refunds. */
  max_refunds?: number;
  /** Next points: every current main-tree node required (nothing refunded); the budget's extra points only added. */
  keep_tree?: boolean;
}

export interface TreeProgress {
  phase: string;
  points: number;
  budget: number;
  score: number;
  evals: number;
  seconds: number;
}

export interface OptimiseResult {
  mode: "improve" | "scratch";
  /** The optimised main-tree points. */
  nodes: number[];
  added: number[];
  removed: number[];
  points: number;
  budget: number;
  current_points: number;
  unspent: number;
  /** Σ weight × ln(stat ÷ the build's stat) minus floor penalties; the build itself scores objective_before. */
  objective: number;
  objective_before: number;
  objective_search: number;
  dps_stat: string;
  before: Record<string, number>;
  after: Record<string, number>;
  /** `keep`: a goal's "at least what you have now". */
  floors: { stat: string; min: number; before?: number; after?: number; met: boolean; keep?: boolean }[];
  attributes_met: boolean;
  /** Option the added attribute nodes took. */
  attribute?: string;
  evals: number;
  seconds: number;
  eval_ms?: number;
  stopped: boolean;
  /** Only with a `max_seconds` request (CLI / tests): the Tree tab sends none. */
  timed_out: boolean;
  /** Stopped with the best so far because PoB's memory passed 3 GB (`mem_stop_mb`). */
  memory_stopped?: boolean;
  passes: number;
  /** Branch cuts tried after the single-point swaps (cut a node and what's behind it, regrow), and how many were kept. */
  reworks?: number;
  rework_wins?: number;
  /** The build with this tree, as a PoB build code. */
  code: string;
  connect_points: number;
  /** The skill whose DPS was optimised (the main skill for the run; the code keeps it). */
  main_skill?: string;
  /** Nodes PoB didn't keep when the tree was applied (its pathing rules); should be empty. */
  dropped: number[];
  /** Sockets kept because their jewel holds other nodes in place (From Nothing, Voices …). */
  held_sockets?: { id: number; jewel: string; nodes: number }[];
  /** Main-tree points refunded, the game's gold per refund at the character's level (PoB's
   * goldRespecPrices) and their product. */
  refunds?: number;
  gold_per_refund?: number;
  refund_gold?: number;
  /** The character's level and its main-tree points there (as PoB counts them). */
  level?: number;
  available?: number;
  quest_levels?: [number, number][];
  /** A Next points run (nothing refunded). */
  keep_tree?: boolean;
  /** Worker processes the branch rework ran on (Thorough runs). */
  workers?: number;
}

/** Crafting data files (craft::Status): poe2db's pages + base list, or Craft of Exile's file. */
/** One data source's state (Rust `health::Check`). */
export interface HealthCheck {
  area: string;
  level: "ok" | "warn" | "error";
  summary: string;
  detail: string[];
  fix: string | null;
}
/** `ledger health` / the footer's data check (Rust `health::Health`). */
export interface HealthReport {
  league: string | null;
  league_age_h: number | null;
  checks: HealthCheck[];
}

export interface CraftStatus {
  present: boolean;
  /** Age of the oldest file. */
  age_days: number | null;
  /** Missing or a week old: the download button is offered. */
  can_refresh: boolean;
  /** Craft of Exile's file: when it last changed (HTTP Last-Modified). */
  last_modified: string | null;
  source: string;
  /** Files missing or a week old, of `total`. */
  due: number;
  total: number;
}

/** Same test as trade/item.rs `looks_like_item`: copied PoE2 item text. */
export function looksLikeItem(text: string): boolean {
  const first = text.trimStart().split(/\r?\n/, 1)[0] ?? "";
  return (first.startsWith("Item Class: ") || first.startsWith("Rarity: ")) && text.includes("--------");
}

export const api = {
  leagues: () => invoke<LeagueInfo[]>("leagues"),
  health: (league: string | null) => invoke<HealthReport>("health", { league }),
  market: (league: string, unit: string) => invoke<MarketRow[]>("market", { league, unit }),
  gold: (league: string) => invoke<GoldRow[]>("gold", { league }),
  quotes: (league: string) => invoke<QuoteRow[]>("quotes", { league }),
  /** Every item's last week on the exchange (query::Liquidity). */
  liquidity: (league: string) => invoke<Liquidity[]>("liquidity", { league }),
  /** query::ItemMarkets: each item's 24h markets against Divine / Exalted / Chaos. */
  currencyMarkets: (league: string) => invoke<{ item: number; name: string; markets: MarketQuote[] }[]>("currency_markets", { league }),
  series: (league: string, item: number, quote: string, from: number, to: number) =>
    invoke<Series>("series", { league, item, quote, from, to }),
  flips: (league: string) => invoke<Flips | null>("flips", { league }),
  flipDetail: (league: string, a: number, b: number) => invoke<FlipDetail | null>("flip_detail", { league, a, b }),
  startSync: () => invoke<boolean>("start_sync"),
  /** The shown league keeps its whole history; true when it had been trimmed (a sync fetches it again). */
  useLeague: (league: string) => invoke<boolean>("use_league", { league }),
  leagueRanges: () => invoke<LeagueRange[]>("league_ranges"),
  /** null: automatic. True when a sync should run to fetch hours the league lost. */
  setLeagueRange: (league: string, range: HistoryRange | null) => invoke<boolean>("set_league_range", { league, range }),
  tradeLimits: () => invoke<PolicyView[]>("trade_limits"),
  netUsage: () => invoke<ServiceView[]>("net_usage"),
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
  pobStatus: () => invoke<PobStatus>("pob_status"),
  /** Loads a build code without saving it (to show what an update changes). */
  pobPreview: (code: string) => invoke<PobBuild>("pob_preview", { code }),
  /** The character's base now and what a newer build does to its saved trees. */
  characterUpdateCheck: (id: string, code: string) => invoke<{ now: PobBuild; trees: TreeCheck[] }>("character_update_check", { id, code }),
  pobGems: () => invoke<GemAdvice>("pob_gems"),
  /** Only in builds with the Rust feature `updater`; fails without it. */
  updateStatus: () => invoke<UpdateStatus>("update_status"),
  /** One request to the releases repo: the newer version, or null when this one is current. */
  updateCheck: () => invoke<UpdateAvailable | null>("update_check"),
  /** Downloads and installs the update the last check found, then the app restarts. */
  updateInstall: () => invoke<void>("update_install"),
  charactersList: () => invoke<CharacterList>("characters_list"),
  characterAdd: (code: string, name?: string) => invoke<CharacterView>("character_add", { code, name: name ?? null }),
  /** `gameName`: the code came from the game; an app-made character name becomes it. */
  characterUpdate: (id: string, code: string, gameName?: string) => invoke<CharacterView>("character_update", { id, code, gameName: gameName ?? null }),
  characterRename: (id: string, name: string) => invoke<CharacterView>("character_rename", { id, name }),
  characterSetDpsSkill: (id: string, skill: string | null) => invoke<CharacterView>("character_set_dps_skill", { id, skill }),
  characterDelete: (id: string) => invoke<void>("character_delete", { id }),
  characterActivate: (id: string, variant?: string) => invoke<CharacterView>("character_activate", { id, variant: variant ?? null }),
  characterSetTree: (id: string, tree: unknown) => invoke<CharacterView>("character_set_tree", { id, tree }),
  /** Saves the tree of a build code (an optimiser result's) as a variant of the character;
   * `level` = a tree for that level (an Optimise at a later level; a real character: above its own). */
  variantSave: (id: string, name: string, code: string, level?: number | null) =>
    invoke<CharacterView>("variant_save", { id, name, code, level: level ?? null }),
  /** Now and every saved tree: level and PoB's stats with the character's DPS skill (a load each). */
  characterStops: (id: string) => invoke<CharacterStop[]>("character_stops", { id }),
  /** The character's Build Planner file: the tree in use. */
  characterSend: (id: string, name?: string) => invoke<PlannerBuild>("character_send", { id, name: name ?? null }),
  characterCopyPlan: (id: string, name?: string) => invoke<CharacterView>("character_copy_plan", { id, name: name ?? null }),
  characterNewPlan: (spec: TemplateSpec, level: number, name?: string) =>
    invoke<CharacterView>("character_new_plan", { spec, level, name: name ?? null }),
  characterSetLevel: (id: string, level: number) => invoke<CharacterView>("character_set_level", { id, level }),
  /** An item into a plan's slot: item text, or a fetched Trade listing's id; neither empties it. */
  characterEquip: (id: string, slot: string, item: { text?: string; listing?: string } | null) =>
    invoke<CharacterView>("character_equip", { id, slot, text: item?.text ?? null, listing: item?.listing ?? null }),
  characterResetSlot: (id: string, slot: string) => invoke<CharacterView>("character_reset_slot", { id, slot }),
  planArchetypes: () => invoke<Archetypes>("plan_archetypes"),
  variantRename: (id: string, variant: string, name: string) => invoke<CharacterView>("variant_rename", { id, variant, name }),
  variantDelete: (id: string, variant: string) => invoke<CharacterView>("variant_delete", { id, variant }),
  /** Makes the tree of a build code the character's own tree (gear and the rest kept). */
  characterApplyTree: (id: string, code: string) => invoke<CharacterView>("character_apply_tree", { id, code }),
  /** Scores fetched listings (by id) against the saved build. Local only. */
  pobScore: (ids: string[]) => invoke<PobScore[]>("pob_score", { ids }),
  /** Copied items' text scored against the active character (`[id, text]`). */
  tradeFindBest: (req: FindBestRequest) => invoke<FindBestOut>("trade_find_best", { req }),
  /** The static part comes once per tree version (`TreePart`). */
  treeData,
  /** `at`: a run on the character at another level (else the active build). */
  treeOptimise: (req: OptimiseReq, at?: LevelAt | null) => invoke<OptimiseResult>("tree_optimise", { req, at: at ?? null }),
  treeStop: () => invoke<void>("tree_stop"),
  treeSkills: () => invoke<TreeSkills>("tree_skills"),
  /** The game's Build Planner JSON for a build code (an optimiser result's) or the saved build. */
  plannerBuild: (code: string | null, req: PlannerReq) => invoke<PlannerBuild>("planner_build", { code, req }),
  /** The game's BuildPlanner folder where it usually is (Windows Documents / Steam's Proton prefix). */
  plannerDir: () => invoke<string | null>("planner_dir"),
  /** Writes the build into the BuildPlanner folder (one file, replaced by the next send); the path written. */
  plannerSend: (dir: string, build: PlannerBuild) => invoke<string>("planner_send", { dir, build }),
  onTreeProgress: (f: (p: TreeProgress) => void): Promise<UnlistenFn> => listen<TreeProgress>("tree-progress", (e) => f(e.payload)),
  craftStatus: () => invoke<CraftStatus>("craft_status"),
  /** Downloads the poe2db pages that are missing or a week old, 5 s apart (one click). */
  craftRefresh: () => invoke<CraftStatus>("craft_refresh"),
  onCraftProgress: (f: (p: { done: number; total: number; name: string }) => void): Promise<UnlistenFn> =>
    listen<{ done: number; total: number; name: string }>("craft-progress", (e) => f(e.payload)),
  /** Craft of Exile's file, needed only to read its simulator exports. */
  craftCoeStatus: () => invoke<CraftStatus>("craft_coe_status"),
  craftCoeRefresh: () => invoke<CraftStatus>("craft_coe_refresh"),
  craftBases: () => invoke<BaseGroup[] | null>("craft_bases"),
  craftPool: (id: string) => invoke<Pool | null>("craft_pool", { id }),
  /** What the in-game search box can match (cached poe2db pages; local). */
  craftSearchData: () => invoke<SearchData>("craft_search_data"),
  /** A Craft of Exile simulator export read against the crafting data (local). */
  craftImport: (text: string) => invoke<CoeImport>("craft_import", { text }),
  craftTradeGoal: (text: string, pool: string | null) => invoke<TradeGoal>("craft_trade_goal", { text, pool }),
  /** The crafting solver (Rust); a new solve or `craftSolveStop` stops the one running. */
  craftSolve: (req: SolveReq) => invoke<SolveOut>("craft_solve", { req }),
  craftSolveStop: () => invoke<void>("craft_solve_stop"),
  /** Answers about a kept solve: items, the route, the moves from an item. */
  craftPlanQuery: (id: number, q: Query) => invoke<QueryOut>("craft_plan_query", { id, q }),
  /** Saved solves (on disk, named; a name saved again is replaced). */
  craftSolveSave: (id: number, name: string, out: SolveOut, view: SavedView, check: Played | null) => invoke<SavedInfo>("craft_solve_save", { id, name, out, view, check }),
  craftSolves: () => invoke<SavedInfo[]>("craft_solves"),
  craftSolveOpen: (name: string) => invoke<SavedOpen<Played>>("craft_solve_open", { name }),
  /** A saved solve's summary, view and check, its states not loaded (`out.id` is stale). */
  craftSolveMeta: (name: string) => invoke<SavedOpen<Played>>("craft_solve_meta", { name }),
  craftSolveRename: (from: string, to: string) => invoke<SavedInfo>("craft_solve_rename", { from, to }),
  craftSolveDelete: (name: string) => invoke<void>("craft_solve_delete", { name }),
  /** Exchange items' icon URLs (GGG's CDN) from the cached trade static data. */
  exchangeIcons: () => invoke<Record<string, string>>("exchange_icons"),
  onSolveProgress: (f: (p: SolveProgress) => void): Promise<UnlistenFn> => listen<SolveProgress>("solve-progress", (e) => f(e.payload)),
  onProgress: (f: (p: SyncProgress) => void): Promise<UnlistenFn> =>
    listen<SyncProgress>("sync-progress", (e) => f(e.payload)),
  onDone: (f: (err: string | null) => void): Promise<UnlistenFn> =>
    listen<string | null>("sync-done", (e) => f(e.payload)),
};

/** Compact number formatting for prices that span 1e-5 .. 1e6. */
export function fmtPrice(v: number): string {
  const a = Math.abs(v);
  if (a === 0) return "0";
  if (a >= 1000) return v.toLocaleString(undefined, { maximumFractionDigits: 0 });
  if (a >= 1) return v.toLocaleString(undefined, { maximumFractionDigits: 2 });
  return v.toPrecision(3);
}

export function fmtCompact(v: number): string {
  return Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(v);
}

export function fmtHourUtc(h: number): string {
  return new Date(h * 1000).toISOString().slice(0, 16).replace("T", " ") + "Z";
}

/** What the planner export takes (`tree.lua` "planner"). */
interface PlannerReq {
  name?: string;
  description?: string;
  /** Node ids listed as refunds in the description (the planner itself only marks what to take). */
  refund?: number[];
  notes?: boolean;
  /** A levelling order: node id → the level it's taken at (the planner's level_interval [level, 100]
   * and "Level N · step K" in its hover text) and → its step number. */
  levels?: Record<string, number>;
  order?: Record<string, number>;
}

/** A Build Planner Build object (GGG developer docs, "Build Planner", version 1). */
export interface PlannerBuild {
  name: string;
  author?: string;
  description?: string;
  ascendancy?: string;
  passives: ({ id: string; weapon_set?: number; additional_text?: string } | string)[];
  skills?: { id: string; support_skills?: ({ id: string; additional_text?: string } | string)[]; additional_text?: string }[];
}

/** localStorage that never throws (private windows, blocked storage). Keys are stored as given. */
export const prefs = {
  get(key: string, fallback: number): number {
    try {
      const v = Number(localStorage.getItem(key));
      return localStorage.getItem(key) != null && Number.isFinite(v) ? v : fallback;
    } catch {
      return fallback;
    }
  },
  set(key: string, v: number) {
    try {
      localStorage.setItem(key, String(v));
    } catch {
      /* ignore */
    }
  },
  getStr(key: string): string | null {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  setStr(key: string, v: string) {
    try {
      localStorage.setItem(key, v);
    } catch {
      /* ignore */
    }
  },
  /** A JSON value; `fallback` when it's missing or unreadable (its shape is the caller's to check). */
  getJson<T>(key: string, fallback: T): T {
    try {
      const v = localStorage.getItem(key);
      return v == null ? fallback : (JSON.parse(v) as T);
    } catch {
      return fallback;
    }
  },
  setJson(key: string, v: unknown) {
    try {
      localStorage.setItem(key, JSON.stringify(v));
    } catch {
      /* ignore */
    }
  },
  remove(key: string) {
    try {
      localStorage.removeItem(key);
    } catch {
      /* ignore */
    }
  },
};

/** Standard / Hardcore / "HC …" are not the league a new season is played in. */
const isSeasonal = (name: string) => !/^(Standard|Hardcore|HC )/.test(name);

/** Which league to show. `names` = stored leagues, most markets in the latest hour first;
 *  `seen` = every league name shown before (null on a first run); `current` = this session's
 *  choice, `saved` = the last one stored. A seasonal league that has just appeared wins (a new
 *  league has fewer markets than the old one for its first hours, so "most markets" picks the old
 *  one on launch day); then the current choice, the saved one, the busiest seasonal league. */
export function pickLeague(names: string[], seen: string[] | null, current: string, saved: string | null): string {
  const fresh = seen ? names.find((n) => isSeasonal(n) && !seen.includes(n)) : undefined;
  if (fresh) return fresh;
  if (current && names.includes(current)) return current;
  if (saved && names.includes(saved)) return saved;
  return names.find(isSeasonal) ?? names[0] ?? "";
}

export function fmtHours(h: number): string {
  if (!Number.isFinite(h)) return "never";
  if (h < 1 / 60) return "<1m";
  if (h < 1) return `${Math.round(h * 60)}m`;
  if (h < 48) return `${h.toFixed(1)}h`;
  return `${(h / 24).toFixed(1)}d`;
}

/** UTC hour-of-day -> local "HH:00" (handles fractional offsets). */
export function localHour(utcHour: number): string {
  const offsetMin = -new Date().getTimezoneOffset();
  const m = (((utcHour * 60 + offsetMin) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}

/** A fraction as a signed whole percent (0.25 → "+25%"): returns on a spend. */
export const fmtRoi = (v: number) => `${v > 0 ? "+" : ""}${(v * 100).toFixed(0)}%`;

export function fmtPct(v: number | null | undefined, digits = 1, sign = true): string {
  if (v == null || !Number.isFinite(v)) return "–";
  return `${sign && v > 0 ? "+" : ""}${v.toFixed(digits)}%`;
}

/** A trade search read as the Solver's goal (Rust craft::trade_goal). */
export interface TradeGoal {
  poolId: string;
  /** The search's base type (null: it names none). */
  base: string | null;
  ilvl: number | null;
  /** In the Solver panel's form: a shared `group` id with `need` on each member. */
  targets: { text: string; affix: "prefix" | "suffix"; maxTier: number; group?: number; need?: number }[];
  /** The base's granted skill the search asks for (its implicit line, "Grants Skill: Level 12 Archmage"). */
  granted?: string | null;
  /** What each stat filter became; `used` = part of the goal. */
  read: { filter: string; became: string; used: boolean }[];
  leftOut: string[];
  notes: string[];
}
