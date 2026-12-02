// Trade tab, left panel: the build line and Find best, the pasted item, the search box, the filter groups
// (rendered from the trade site's own data/filters) and the actions with the limiter's state.
import { useMemo } from "react";
import { fmtPrice } from "../../lib/format";
import type {
  FilterDefs,
  FilterState,
  PolicyView,
  PriceCheck,
  SearchStatus,
  TradeDataStatus,
  TradeItemEntry,
} from "../../api/trade";
import { FilterGroupView, StatFiltersView } from "./TradeFilters";

/** Status options the app sends (labels from data/filters when cached). */
const STATUSES: [SearchStatus, string][] = [
  ["securable", "Instant Buyout"],
  ["available", "Instant Buyout and In Person"],
  ["online", "In Person (Online)"],
  ["any", "Any"],
];
const GROUP_ORDER = [
  "type_filters",
  "equipment_filters",
  "req_filters",
  "map_filters",
  "misc_filters",
  "trade_filters",
];
const MAX_SUGGEST = 40;

/** "ready" / "wait Ns" / "blocked until HH:MM" over the given policies. */
function limiterLine(
  limits: PolicyView[],
  policies: PolicyView["policy"][],
): { text: string; bad: boolean; title: string } {
  const ps = limits.filter((l) => policies.includes(l.policy));
  const title = ps
    .map((p) => `${p.policy}: ${p.limits.map((l) => `${l.used}/${l.max} per ${l.server_window_s} s`).join(", ")}`)
    .join("\n");
  const blocked = ps.filter((p) => p.state === "blocked" && p.blocked_until != null);
  if (blocked.length) {
    const until = Math.max(...blocked.map((p) => p.blocked_until!));
    const hm = new Date(until * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    return { text: `blocked until ${hm} (${blocked[0].reason ?? "rate limit"})`, bad: true, title };
  }
  const wait = Math.max(0, ...ps.map((p) => p.wait_s));
  return wait > 0 ? { text: `wait ${Math.ceil(wait)}s`, bad: false, title } : { text: "ready", bad: false, title };
}

/** Missing or a week old: the only case the item-data line is shown. */
function dataProblem(d: TradeDataStatus | null): "missing" | "stale" | null {
  if (!d) return null;
  const ages = [d.items_age_s, d.static_age_s, d.stats_age_s, d.filters_age_s];
  if (ages.some((a) => a == null)) return "missing";
  return ages.some((a) => a! >= d.refresh_after_s) ? "stale" : null;
}

/** The pasted item's line: name, rarity, item level and mods read, with reset and clear. */
export function PastedItem({ pc, onReset, onClear }: { pc: PriceCheck; onReset: () => void; onClear: () => void }) {
  const it = pc.item;
  return (
    <div className="tp-pasted" title={pc.notes.join("\n")}>
      <span className={"tp-pasted-name r-" + it.rarity.toLowerCase()}>
        {it.type_line ? `${it.name}, ${it.type_line}` : it.name}
      </span>
      <span className="muted">
        {[
          it.rarity,
          it.item_level != null ? `ilvl ${it.item_level}` : null,
          pc.lines > 0 ? `${pc.matched}/${pc.lines} mods read` : null,
        ]
          .filter(Boolean)
          .join(" · ")}
      </span>
      <span className="spacer" />
      <button className="linkbtn" onClick={onReset} title="Back to the filters the paste filled in">
        reset
      </button>
      <button className="linkbtn" onClick={onClear} title="Forget the pasted item and reset all filters">
        clear
      </button>
    </div>
  );
}

/** The search box (with item-name suggestions) and the listing type; Enter searches when it can. */
export function SearchForm({
  state,
  onState,
  items,
  defs,
  onSubmit,
}: {
  state: FilterState;
  onState: (s: FilterState) => void;
  items: TradeItemEntry[] | null;
  defs: FilterDefs | null;
  onSubmit: () => void;
}) {
  const suggestions = useMemo(() => {
    const q = state.term.trim().toLowerCase();
    if (!items || q.length < 2) return [];
    const out: string[] = [];
    for (const e of items) {
      if (e.text.toLowerCase().includes(q)) out.push(e.name ? e.name : e.text);
      if (out.length >= MAX_SUGGEST) break;
    }
    return [...new Set(out)];
  }, [items, state.term]);

  const statusOptions = STATUSES.map(
    ([id, label]) => [id, defs?.statuses.find((o) => o.id === id)?.text ?? label] as const,
  );
  return (
    <form
      className="tp-search"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
    >
      <input
        list="trade-items"
        placeholder="Search Items… (or Ctrl+V an item copied in game)"
        value={state.term}
        onChange={(e) => onState({ ...state, term: e.target.value })}
      />
      <datalist id="trade-items">
        {suggestions.map((s) => (
          <option key={s} value={s} />
        ))}
      </datalist>
      <select
        value={state.status}
        onChange={(e) => onState({ ...state, status: e.target.value as SearchStatus })}
        title="Listing type"
      >
        {statusOptions.map(([v, l]) => (
          <option key={v} value={v}>
            {l}
          </option>
        ))}
      </select>
    </form>
  );
}

/** What the paste check says: the Currency Exchange price of a stackable item, and its notes. */
export function PasteNotes({ pc }: { pc: PriceCheck }) {
  const it = pc.item;
  return (
    <div className="tp-notes">
      {pc.exchange_div != null && it && (
        <div className="tp-exchange">
          On the Currency Exchange: 1 {it.base_type} ≈ <b>{fmtPrice(pc.exchange_div)} div</b>
          {it.stack_size && it.stack_size[0] > 1
            ? ` (stack of ${it.stack_size[0]} ≈ ${fmtPrice(pc.exchange_div * it.stack_size[0])} div)`
            : ""}
          <span className="muted"> · 24h valuation, Market tab</span>
        </div>
      )}
      {pc.notes.map((n) => (
        <div key={n} className="muted">
          {n}
        </div>
      ))}
    </div>
  );
}

/** The filter groups in the trade site's order (then any other a paste filled in), and the stat filters. */
export function FilterGroups({
  defs,
  state,
  onState,
}: {
  defs: FilterDefs | null;
  state: FilterState;
  onState: (s: FilterState) => void;
}) {
  const groupIds = [...GROUP_ORDER, ...Object.keys(state.groups).filter((g) => !GROUP_ORDER.includes(g))];
  return (
    <div className="tp-groups">
      {!defs && (
        <div className="muted small-label tp-nodefs">
          Filter definitions aren't downloaded yet: only the filters a paste fills in are shown.
        </div>
      )}
      {groupIds
        .filter((g) => defs?.groups.some((d) => d.id === g) || state.groups[g])
        .map((g) => (
          <FilterGroupView
            key={g}
            gid={g}
            def={defs?.groups.find((d) => d.id === g) ?? null}
            state={state}
            onState={onState}
          />
        ))}
      <StatFiltersView state={state} onState={onState} />
    </div>
  );
}

/** Search, Trade site ↗, Clear and the limiter's state; the trade data's download when it's missing or old. */
export function SearchActions({
  busy,
  canSearch,
  weighted,
  searchBlock,
  league,
  limits,
  onSearch,
  onOpenOnSite,
  onClear,
  data,
  downloading,
  dataBlock,
  onDownload,
  dataErr,
}: {
  busy: "" | "search" | "fetch" | "paste";
  canSearch: boolean;
  /** The filters hold a weighted sum: only the trade site itself runs it. */
  weighted: boolean;
  searchBlock: string | null;
  league: string;
  limits: PolicyView[];
  onSearch: () => void;
  onOpenOnSite: () => void;
  onClear: () => void;
  data: TradeDataStatus | null;
  downloading: boolean;
  dataBlock: string | null;
  onDownload: () => void;
  dataErr: string | null;
}) {
  const searchLine = limiterLine(limits, ["search", "fetch"]);
  const problem = dataProblem(data);
  return (
    <div className="tp-bottom">
      <div className="tp-actions">
        <button
          className="tp-searchbtn primary"
          onClick={onSearch}
          disabled={!canSearch}
          title={
            weighted
              ? "Weighted searches only work on the trade site itself: use Trade site ↗, or untick the weighted group"
              : (searchBlock ?? undefined)
          }
        >
          {busy === "search" ? "Searching…" : busy === "fetch" ? "Fetching…" : "Search"}
        </button>
        <button
          onClick={onOpenOnSite}
          disabled={!league}
          title="Open this search on the trade site in your browser (complex searches work there when you're signed in)"
        >
          Trade site ↗
        </button>
        <button onClick={onClear} disabled={busy !== ""} title="Reset all filters (and forget the pasted item)">
          Clear
        </button>
        <span className="spacer" />
        <span className={"limiter " + (searchLine.bad ? "down" : "muted")} title={searchLine.title}>
          {searchLine.text}
        </span>
      </div>
      {problem && (
        <div className="tp-data">
          <span className="muted">
            {problem === "missing"
              ? "Trade item data missing (names, stats, filters)."
              : "Trade item data is over a week old."}
          </span>
          <button
            onClick={onDownload}
            disabled={busy !== "" || downloading || !!dataBlock}
            title={
              dataBlock ?? "Download the trade site's item names, stats and filters (only what's missing or a week old)"
            }
          >
            {downloading ? "Downloading…" : problem === "missing" ? "Download" : "Refresh"}
          </button>
        </div>
      )}
      {dataErr && <div className="error inline">{dataErr}</div>}
    </div>
  );
}
