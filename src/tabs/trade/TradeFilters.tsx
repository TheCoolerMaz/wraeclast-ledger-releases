// Left panel of the Trade tab: filter groups rendered from the trade site's own definitions
// (data/filters) and the stat filter groups. Everything here edits the one FilterState
// (src-tauri/src/trade/filters.rs); nothing here sends a request.
import { useEffect, useRef, useState } from "react";
import { api } from "../../api";
import { prefs } from "../../lib/prefs";
import type {
  FilterDef,
  FilterState,
  FilterValue,
  GroupDef,
  GroupState,
  StatGroup,
  StatGroupType,
  StatRow,
  StatSuggestion,
} from "../../api/trade";

/** Mirrors FilterState::default() in trade/filters.rs (what Clear resets to). */
export function defaultState(status: FilterState["status"] = "securable"): FilterState {
  return {
    status,
    term: "",
    groups: {
      trade_filters: {
        enabled: true,
        filters: { collapse: { enabled: true, option: "true", min: null, max: null, input: null, note: null } },
      },
    },
    stats: [emptyStatGroup()],
  };
}

const emptyStatGroup = (): StatGroup => ({
  type: "and",
  enabled: true,
  min: null,
  max: null,
  auto_min: false,
  rows: [],
});

/** Titles for groups the cached definitions don't have (or when they aren't downloaded). */
const FALLBACK_TITLES: Record<string, string> = {
  type_filters: "Type Filters",
  equipment_filters: "Equipment Filters",
  req_filters: "Requirements",
  map_filters: "Endgame Filters",
  misc_filters: "Miscellaneous",
  trade_filters: "Trade Filters",
};

const STAT_GROUP_TYPES: { id: StatGroupType; label: string; title: string; disabled?: boolean }[] = [
  { id: "and", label: "And", title: "Every stat must match, each within its min/max." },
  { id: "not", label: "Not", title: "None of these stats may match (min/max narrow what counts)." },
  { id: "if", label: "If", title: "Stats only apply to items that have them; items without them still match." },
  { id: "count", label: "Count", title: "At least N of the ticked mods must match" },
  {
    id: "weight",
    label: "Weighted sum (site)",
    title: "Each stat's value × its weight, added up. Only works on the trade site itself: use Trade site ↗.",
  },
];

const emptyValue = (): FilterValue => ({ enabled: false, min: null, max: null, option: null, input: null, note: null });
const hasValue = (v: FilterValue) => v.min != null || v.max != null || v.option != null || !!v.input?.trim();
const isActive = (v: FilterValue) => v.enabled && hasValue(v);

export function setFilter(s: FilterState, gid: string, fid: string, patch: Partial<FilterValue>): FilterState {
  const g: GroupState = s.groups[gid] ?? { enabled: true, filters: {} };
  const cur = g.filters[fid] ?? emptyValue();
  return { ...s, groups: { ...s.groups, [gid]: { ...g, filters: { ...g.filters, [fid]: { ...cur, ...patch } } } } };
}

function setGroup(s: FilterState, gid: string, patch: Partial<GroupState>): FilterState {
  const g: GroupState = s.groups[gid] ?? { enabled: true, filters: {} };
  return { ...s, groups: { ...s.groups, [gid]: { ...g, ...patch } } };
}

const isTicked = (r: StatRow) => r.enabled && r.ids.length > 0;

/** Ticked rows that can be sent (matched). */
const tickedRows = (g: StatGroup) => g.rows.filter(isTicked).length;

/** Ticked mods: ticked rows, the lines of one hybrid mod counted once (StatGroup::ticked_mods). */
function tickedMods(g: StatGroup): number {
  const seen = new Set<number>();
  return g.rows.filter(isTicked).filter((r) => r.hybrid == null || (!seen.has(r.hybrid) && !!seen.add(r.hybrid)))
    .length;
}

/** Default count minimum: all but one from three mods up, else all of them.
 * Same rule as StatGroup::auto_count_min in trade/filters.rs. */
const autoCountMin = (mods: number) => (mods >= 3 ? mods - 1 : mods);

/** Count groups: an automatic minimum follows autoCountMin as rows are ticked or unticked; an
 * edited one is kept but clamped to the ticked mods. */
export function followCount(g: StatGroup): StatGroup {
  if (g.type !== "count") return g;
  const n = tickedMods(g);
  if (g.auto_min) return { ...g, min: autoCountMin(n) };
  if (g.min != null && n >= 1 && g.min > n) return { ...g, min: n };
  return g;
}

/** What a count group asks for, in words (the summary line uses the Rust twin, count_text). */
function countText(g: StatGroup): string {
  const n = tickedMods(g);
  const extra = tickedRows(g) - n;
  const unit = extra > 0 ? ` mod${n === 1 ? "" : "s"}` : "";
  if (n === 0) return "of these 0 (none ticked: not sent)";
  if (g.min == null) return `of these ${n}${unit} (set a minimum)`;
  if (g.min >= n) return n === 1 ? `of this 1${unit}: required` : `of these ${n}${unit}: all required`;
  return `of these ${n}${unit}`;
}

/** Hybrid lines beyond each mod's first, sent as "if present" checks (count groups only). */
function hybridNote(g: StatGroup): string | null {
  const n = tickedMods(g);
  const extra = tickedRows(g) - n;
  if (g.type !== "count" || extra === 0 || g.min == null || g.min >= n) return null;
  return `a hybrid mod counts once; its other ${extra === 1 ? "line is" : `${extra} lines are`} checked only if present`;
}

function setStatGroup(s: FilterState, i: number, patch: Partial<StatGroup> | null): FilterState {
  const stats =
    patch == null
      ? s.stats.filter((_, j) => j !== i)
      : s.stats.map((g, j) => (j === i ? followCount({ ...g, ...patch }) : g));
  return { ...s, stats };
}

function setRow(s: FilterState, gi: number, ri: number, patch: Partial<StatRow> | null): FilterState {
  const g = s.stats[gi];
  const rows =
    patch == null ? g.rows.filter((_, j) => j !== ri) : g.rows.map((r, j) => (j === ri ? { ...r, ...patch } : r));
  return setStatGroup(s, gi, { rows });
}

function parseNum(t: string): number | null {
  const v = Number(t.trim().replace(",", "."));
  return t.trim() === "" || !Number.isFinite(v) ? null : v;
}

/** Number box that keeps what's typed ("1." etc.) and follows outside changes (paste / Clear). */
export function NumInput({
  value,
  onChange,
  onBlur,
  placeholder,
  title,
  className,
}: {
  value: number | null;
  onChange: (v: number | null) => void;
  onBlur?: () => void;
  placeholder?: string;
  title?: string;
  className?: string;
}) {
  const [text, setText] = useState(value == null ? "" : String(value));
  useEffect(() => {
    if (parseNum(text) !== value) setText(value == null ? "" : String(value));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);
  return (
    <input
      className={"tf-num" + (className ? " " + className : "")}
      inputMode="decimal"
      value={text}
      placeholder={placeholder}
      title={title}
      onBlur={onBlur}
      onChange={(e) => {
        setText(e.target.value);
        onChange(parseNum(e.target.value));
      }}
    />
  );
}

/** Collapsed/expanded per group, remembered (only the preference; nothing about searches). */
function useCollapsed(id: string, autoOpen: boolean): [boolean, () => void] {
  const key = `trade.group.${id}`;
  const [pref, setPref] = useState<number | null>(() => {
    const v = prefs.get(key, -1);
    return v < 0 ? null : v;
  });
  const open = pref == null ? autoOpen : pref === 1;
  return [
    !open,
    () => {
      const v = open ? 0 : 1;
      prefs.set(key, v);
      setPref(v);
    },
  ];
}

function GroupHeader({
  title,
  collapsed,
  onToggle,
  active,
  enabled,
  onEnabled,
}: {
  title: string;
  collapsed: boolean;
  onToggle: () => void;
  active: number;
  enabled: boolean;
  onEnabled: (v: boolean) => void;
}) {
  return (
    <div className={"tf-head" + (enabled ? "" : " off")}>
      <button className="tf-toggle" onClick={onToggle} aria-expanded={!collapsed}>
        <span className="tf-chev">{collapsed ? "▸" : "▾"}</span>
        {title}
        {active > 0 && (
          <span
            className="tf-count"
            title={`${active} active filter${active === 1 ? "" : "s"}${enabled ? "" : " (group off: not sent)"}`}
          >
            {active}
          </span>
        )}
      </button>
      <input
        type="checkbox"
        checked={enabled}
        onChange={(e) => onEnabled(e.target.checked)}
        title={enabled ? "Group on: its ticked filters are sent" : "Group off: none of its filters are sent"}
      />
    </div>
  );
}

function FilterRow({
  def,
  v,
  onChange,
}: {
  def: FilterDef;
  v: FilterValue;
  onChange: (p: Partial<FilterValue>) => void;
}) {
  const wide = def.options.length > 0 && !def.min_max && (def.id === "category" || def.options.length > 8);
  // Editing a value ticks the filter; clearing it leaves the tick (nothing is sent without a value).
  const edit = (p: Partial<FilterValue>) => onChange({ ...p, enabled: true });
  return (
    <div className={"tf-row" + (wide ? " wide" : "") + (v.enabled ? "" : " unticked")}>
      <label className="tf-label" title={def.tip ?? undefined}>
        <input type="checkbox" checked={v.enabled} onChange={(e) => onChange({ enabled: e.target.checked })} />
        <span>
          {def.text}
          {v.note && <span className="tf-note">{v.note}</span>}
        </span>
      </label>
      <span className="tf-inputs">
        {def.options.length > 0 && (
          <select
            value={v.option ?? ""}
            onChange={(e) => edit({ option: e.target.value === "" ? null : e.target.value })}
          >
            {def.options.map((o) => (
              <option key={o.id ?? ""} value={o.id ?? ""}>
                {o.text}
              </option>
            ))}
          </select>
        )}
        {def.min_max && (
          <>
            <NumInput value={v.min} placeholder="min" onChange={(n) => edit({ min: n })} />
            <NumInput value={v.max} placeholder="max" onChange={(n) => edit({ max: n })} />
          </>
        )}
        {def.input != null && (
          <input
            className="tf-text"
            value={v.input ?? ""}
            placeholder={def.input}
            onChange={(e) => edit({ input: e.target.value || null })}
          />
        )}
      </span>
    </div>
  );
}

/** One of the six non-stat groups, from its definition (plus any prefilled filter it lacks). */
export function FilterGroupView({
  def,
  gid,
  state,
  onState,
}: {
  def: GroupDef | null;
  gid: string;
  state: FilterState;
  onState: (s: FilterState) => void;
}) {
  const gs: GroupState = state.groups[gid] ?? { enabled: true, filters: {} };
  const values = Object.values(gs.filters);
  const active = values.filter(isActive).length;
  const [collapsed, toggle] = useCollapsed(gid, values.some(hasValue) && gid !== "trade_filters");
  const defs: FilterDef[] = [...(def?.filters ?? [])];
  for (const fid of Object.keys(gs.filters)) {
    if (!defs.some((d) => d.id === fid)) {
      const v = gs.filters[fid];
      defs.push({
        id: fid,
        text: fid,
        tip: "Not in the cached filter definitions",
        min_max: v.option == null,
        options:
          v.option != null
            ? [
                { id: null, text: "Any" },
                { id: v.option, text: v.option },
              ]
            : [],
        input: null,
      });
    }
  }
  return (
    <section className="tf-group">
      <GroupHeader
        title={def?.title ?? FALLBACK_TITLES[gid] ?? gid}
        collapsed={collapsed}
        onToggle={toggle}
        active={active}
        enabled={gs.enabled}
        onEnabled={(e) => onState(setGroup(state, gid, { enabled: e }))}
      />
      {!collapsed && (
        <div className={"tf-body" + (gs.enabled ? "" : " off")}>
          {defs.map((d) => (
            <FilterRow
              key={d.id}
              def={d}
              v={gs.filters[d.id] ?? emptyValue()}
              onChange={(p) => onState(setFilter(state, gid, d.id, p))}
            />
          ))}
        </div>
      )}
    </section>
  );
}

/** "Add stat" box: top matches from the cached stat list, served by Rust. */
function AddStat({ onAdd }: { onAdd: (s: StatSuggestion) => void }) {
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<StatSuggestion[]>([]);
  const [sel, setSel] = useState(0);
  const seq = useRef(0);
  useEffect(() => {
    if (q.trim().length < 2) {
      setHits([]);
      return;
    }
    const n = ++seq.current;
    const t = setTimeout(() => {
      api.tradeStatSuggest(q, 20).then(
        (r) => {
          if (n === seq.current) {
            setHits(r);
            setSel(0);
          }
        },
        () => setHits([]),
      );
    }, 120);
    return () => clearTimeout(t);
  }, [q]);
  const pick = (s: StatSuggestion) => {
    onAdd(s);
    setQ("");
    setHits([]);
  };
  return (
    <div className="tf-add">
      <input
        value={q}
        placeholder="+ Add stat filter…"
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") setSel((i) => Math.min(i + 1, hits.length - 1));
          else if (e.key === "ArrowUp") setSel((i) => Math.max(i - 1, 0));
          else if (e.key === "Enter" && hits[sel]) {
            e.preventDefault();
            pick(hits[sel]);
          } else if (e.key === "Escape") setHits([]);
        }}
      />
      {hits.length > 0 && (
        <ul className="tf-suggest">
          {hits.map((h, i) => (
            <li
              key={h.id}
              className={i === sel ? "sel" : ""}
              onMouseDown={(e) => (e.preventDefault(), pick(h))}
              title={h.id}
            >
              <span className="tf-sec">{h.group}</span>
              {h.text}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function StatRowView({
  r,
  weight,
  onChange,
  onRemove,
}: {
  r: StatRow;
  weight: boolean;
  onChange: (p: Partial<StatRow>) => void;
  onRemove: () => void;
}) {
  const unmatched = r.ids.length === 0;
  const tip = unmatched
    ? "No trade stat has this text: shown, never searched"
    : [r.trade_text, r.ids.join(", "), r.negated ? "sent as the opposite stat: max = −min" : ""]
        .filter(Boolean)
        .join("\n");
  return (
    <div
      className={"tf-stat" + (unmatched ? " unmatched" : "") + (r.enabled && !unmatched ? "" : " unticked")}
      title={tip}
    >
      <input
        type="checkbox"
        checked={r.enabled && !unmatched}
        disabled={unmatched}
        onChange={(e) => onChange({ enabled: e.target.checked })}
      />
      <div className="tf-stat-text">
        <span className="tf-sec">
          {r.group}
          {r.tier != null && <span className="tf-tier"> T{r.tier}</span>}
          {r.hybrid != null && (
            <span className="tf-tier" title="One mod with several lines: it counts once">
              {" "}
              · hybrid
            </span>
          )}
        </span>
        <span className="tf-line">{r.line}</span>
        {(unmatched || r.note) && <span className="tf-note">{unmatched ? "unmatched: not searched" : r.note}</span>}
      </div>
      {!unmatched && !r.option ? (
        <>
          <NumInput value={r.min} placeholder="min" onChange={(n) => onChange({ min: n, enabled: true })} />
          <NumInput value={r.max} placeholder="max" onChange={(n) => onChange({ max: n, enabled: true })} />
        </>
      ) : (
        <>
          <span />
          <span />
        </>
      )}
      {weight && !unmatched ? (
        <NumInput value={r.weight} placeholder="wt" title="weight" onChange={(n) => onChange({ weight: n })} />
      ) : null}
      <button className="tf-x" onClick={onRemove} title="Remove this row">
        ×
      </button>
    </div>
  );
}

function StatGroupView({
  g,
  i,
  state,
  onState,
}: {
  g: StatGroup;
  i: number;
  state: FilterState;
  onState: (s: FilterState) => void;
}) {
  const t = STAT_GROUP_TYPES.find((x) => x.id === g.type);
  const matched = g.rows.map((r, ri) => [r, ri] as const).filter(([r]) => r.ids.length > 0);
  const unmatched = g.rows.map((r, ri) => [r, ri] as const).filter(([r]) => r.ids.length === 0);
  const allOn = (on: boolean) =>
    onState(setStatGroup(state, i, { rows: g.rows.map((r) => (r.ids.length ? { ...r, enabled: on } : r)) }));
  const weight = g.type === "weight";
  return (
    <div className={"tf-sgroup" + (g.enabled ? "" : " off")}>
      <div className="tf-sgroup-head">
        <input
          type="checkbox"
          checked={g.enabled}
          onChange={(e) => onState(setStatGroup(state, i, { enabled: e.target.checked }))}
          title="Stat group on/off"
        />
        <select
          value={g.type}
          title={t?.title}
          onChange={(e) => {
            const type = e.target.value as StatGroupType;
            onState(setStatGroup(state, i, type === "count" && g.min == null ? { type, auto_min: true } : { type }));
          }}
        >
          {STAT_GROUP_TYPES.map((x) => (
            <option key={x.id} value={x.id} title={x.title} disabled={x.disabled && x.id !== g.type}>
              {x.label}
            </option>
          ))}
        </select>
        {g.type === "count" && (
          <span className="tf-count-text" title={t?.title}>
            <span>at least</span>
            <NumInput
              className="tf-count-n"
              value={g.min}
              title={g.auto_min ? "Follows the ticked mods until you change it" : "Your number, kept as you tick"}
              onChange={(n) => onState(setStatGroup(state, i, { min: n, auto_min: false }))}
              onBlur={() => g.min == null && onState(setStatGroup(state, i, { auto_min: true }))}
            />
            <span>{countText(g)}</span>
            {hybridNote(g) && <span className="tf-count-note">{hybridNote(g)}</span>}
          </span>
        )}
        {weight && (
          <>
            <NumInput
              value={g.min}
              placeholder="min"
              title="weighted sum min"
              onChange={(n) => onState(setStatGroup(state, i, { min: n }))}
            />
            <NumInput
              value={g.max}
              placeholder="max"
              title="weighted sum max"
              onChange={(n) => onState(setStatGroup(state, i, { max: n }))}
            />
          </>
        )}
        <span className="spacer" />
        {matched.length > 1 && (
          <>
            <button className="linkbtn" onClick={() => allOn(true)} title="Tick every stat row of this group">
              all
            </button>
            <button className="linkbtn" onClick={() => allOn(false)} title="Untick every stat row of this group">
              none
            </button>
          </>
        )}
        <button className="tf-x" onClick={() => onState(setStatGroup(state, i, null))} title="Remove this stat group">
          ×
        </button>
      </div>
      {g.note && <div className="tf-group-note">{g.note}</div>}
      {matched.map(([r, ri]) => (
        <StatRowView
          key={ri}
          r={r}
          weight={weight}
          onChange={(p) => onState(setRow(state, i, ri, p))}
          onRemove={() => onState(setRow(state, i, ri, null))}
        />
      ))}
      <AddStat
        onAdd={(s) =>
          onState(
            setStatGroup(state, i, {
              rows: [
                ...g.rows.filter((r) => r.ids.length > 0),
                {
                  line: s.text,
                  kind: "added",
                  group: s.group,
                  section: null,
                  tier: null,
                  ids: [s.id],
                  trade_text: s.text,
                  value: null,
                  min: null,
                  max: null,
                  weight: null,
                  hybrid: null,
                  negated: false,
                  option: s.id.includes("|"),
                  enabled: true,
                  note: null,
                },
                ...g.rows.filter((r) => r.ids.length === 0),
              ],
            }),
          )
        }
      />
      {unmatched.length > 0 && (
        <div className="tf-unmatched">
          <div className="muted small-label">Unmatched lines (no trade stat; not searched)</div>
          {unmatched.map(([r, ri]) => (
            <StatRowView
              key={ri}
              r={r}
              weight={false}
              onChange={() => {}}
              onRemove={() => onState(setRow(state, i, ri, null))}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export function StatFiltersView({ state, onState }: { state: FilterState; onState: (s: FilterState) => void }) {
  const rows = state.stats.flatMap((g) => g.rows);
  const active = state.stats
    .filter((g) => g.enabled)
    .flatMap((g) => g.rows)
    .filter((r) => r.enabled && r.ids.length > 0).length;
  const [collapsed, toggle] = useCollapsed("stat_filters", true);
  const allEnabled = state.stats.length === 0 || state.stats.some((g) => g.enabled);
  return (
    <section className="tf-group">
      <GroupHeader
        title="Stat Filters"
        collapsed={collapsed}
        onToggle={toggle}
        active={active}
        enabled={allEnabled}
        onEnabled={(e) => onState({ ...state, stats: state.stats.map((g) => ({ ...g, enabled: e })) })}
      />
      {!collapsed && (
        <div className="tf-body">
          {state.stats.map((g, i) => (
            <StatGroupView key={i} g={g} i={i} state={state} onState={onState} />
          ))}
          <div className="tf-add-group">
            {rows.some((r) => r.ids.length > 0) && (
              <span className="muted small-label">
                {active}/{rows.filter((r) => r.ids.length > 0).length} stat rows ticked
              </span>
            )}
            <span className="spacer" />
            <button onClick={() => onState({ ...state, stats: [...state.stats, emptyStatGroup()] })}>
              + Add Stat Group
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
