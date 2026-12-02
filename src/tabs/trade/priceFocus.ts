// Applies a premade recipe's price focus (src/craftRecipes.ts `priceFocus`) to the filters a
// price check filled in: only the mods the price rests on stay ticked, from the class's floor,
// every one required; totals and other lines are unticked (still shown); the base type is
// searched when the recipe says its price depends on it. Pure, so it can be tested in Node.
import type { FilterState, FilterValue, GroupState, ListingRow, ParsedItem, StatGroup, StatRow } from "../../api/trade";
import type { PriceFocus } from "../craft/recipes/craftRecipes";

/** A mod line as a template: numbers → "#", case folded ("+38 to Accuracy" → "+# to accuracy"). */
export const lineTemplate = (line: string) => line.replace(/\d+(?:\.\d+)?/g, "#").toLowerCase();

export function applyFocus(
  state: FilterState,
  focus: PriceFocus,
): { state: FilterState; kept: number; missing: string[] } {
  const want = focus.keep.map((k) => ({
    t: k.line.toLowerCase(),
    min: k.min,
    tier: k.tier,
    value: k.value,
    enchant: !!k.enchant,
    used: false,
  }));
  // "Any one of" sets: rows matching one leave their group for a count ≥ 1 group of their own.
  const sets = (focus.anyOf ?? []).map((set, i) => ({
    lines: set.map((x) => ({ t: x.line.toLowerCase(), min: x.min })),
    need: Math.max(1, focus.anyOfNeed?.[i] ?? 1),
    rows: [] as StatRow[],
  }));
  const inSet = (r: StatRow) => {
    if (!r.ids.length || r.kind !== "mod") return null;
    for (const s of sets) {
      const x = s.lines.find((l) => l.t === lineTemplate(r.line));
      if (x) return { s, x };
    }
    return null;
  };
  // Same line twice (rarity as prefix and suffix): match the one with the row's tier and value.
  const pick = (r: StatRow) => {
    // With both values known they must agree (a crafted "+1 to Level of all Spell Skills" isn't the
    // T1 +4 one); otherwise the tier, then the first left.
    const c = want.filter(
      (x) =>
        !x.used &&
        !x.enchant &&
        x.t === lineTemplate(r.line) &&
        (x.value == null || r.value == null || Math.abs(Math.abs(r.value) - x.value) < 0.51),
    );
    return c.find((x) => x.tier === r.tier) ?? c[0];
  };
  // A base check starting from a fractured mod requires it to be the fractured one (the price check,
  // like EE, searches fractured lines by their explicit id, which a fractured mod matches too; the
  // trade data has a fractured.stat_… for each). Elsewhere a fractured line is just its mod.
  const fracturedIds = (r: StatRow): StatRow =>
    focus.rarity && focus.fractured === true && r.section === "fractured"
      ? { ...r, ids: r.ids.map((id) => id.replace(/^explicit\./, "fractured.")) }
      : r;
  // `totals`: the price check's ticked totals; a focused line one of them sums is searched through it.
  const totalsOn = new Set(
    focus.totals
      ? state.stats.flatMap((g) =>
          g.rows.filter((r) => r.kind === "pseudo" && r.enabled && r.ids.length === 1).map((r) => r.ids[0]),
        )
      : [],
  );
  const totalOf = (r: StatRow) => r.totals?.find((t) => totalsOn.has(t.id));
  const contrib = (r: StatRow, t: { mult: number }) => (r.value ?? r.min ?? 0) * t.mult;
  /** Totals a focused line is counted in → how much to take off their minimum (set members beyond N). */
  const usedTotals = new Map<string, number>();
  const useTotal = (id: string, less = 0) => usedTotals.set(id, (usedTotals.get(id) ?? 0) + less);
  let kept = 0;
  const stats: StatGroup[] = state.stats.map((g) => {
    const rows: StatRow[] = g.rows.flatMap((r) => {
      const hit = inSet(r);
      if (hit) {
        hit.s.rows.push({
          ...fracturedIds(r),
          enabled: true,
          min: hit.x.min ?? r.min,
          note: hit.x.min != null ? `from ${fmt(hit.x.min)}` : r.note,
        });
        return [];
      }
      return [mark(r)];
    });
    if (g.type !== "count") return { ...g, rows };
    return countGroup(g, rows);
  });
  for (const s of sets) {
    if (!s.rows.length) continue;
    // Every member counted in one ticked total: the total stands in for the set, less the largest
    // members' share beyond the N needed (2 of fire / cold / lightning at 36+ = elemental total 72+).
    const ts = s.rows.map(totalOf);
    const t = ts[0];
    if (t && ts.every((x) => x?.id === t.id)) {
      const need = Math.min(s.need, s.rows.length);
      const extra = s.rows
        .map((r, i) => contrib(r, ts[i]!))
        .sort((a, b) => b - a)
        .slice(0, s.rows.length - need);
      useTotal(
        t.id,
        extra.reduce((a, b) => a + b, 0),
      );
      // Listed, unticked, under the group they came from.
      (stats.find((g) => g.type === "count") ?? stats[0])?.rows.push(
        ...s.rows.map((r) => ({
          ...r,
          enabled: false,
          note:
            need < s.rows.length
              ? `counted in the total (any ${need} of these ${s.rows.length})`
              : "counted in the total",
        })),
      );
      kept++;
      continue;
    }
    stats.push({
      type: "count",
      enabled: true,
      min: Math.min(s.need, s.rows.length),
      max: null,
      auto_min: false,
      rows: s.rows,
      note: s.need > 1 ? `at least ${s.need} of these` : "any one of these",
    });
    kept++;
  }
  // The totals focused lines are counted in: ticked, from the price check's minimum (the sum of the
  // lines' floors) less what's taken off; a base not searched doesn't count its implicits.
  if (usedTotals.size) {
    const implicits = focus.base
      ? []
      : state.stats.flatMap((g) => g.rows.filter((r) => r.kind === "mod" && r.section === "implicit"));
    for (const g of stats)
      g.rows = g.rows.map((r) => {
        const id = r.kind === "pseudo" && r.ids.length === 1 ? r.ids[0] : null;
        if (id == null || !usedTotals.has(id) || r.min == null) return r;
        const imp = implicits.reduce(
          (a, x) => a + (x.totals ?? []).filter((t) => t.id === id).reduce((b, t) => b + contrib(x, t), 0),
          0,
        );
        const min = Math.max(0, r.min - usedTotals.get(id)! - imp);
        return { ...r, enabled: true, min, note: `the targets' total, from ${fmt(min)}` };
      });
  }
  function countGroup(g: StatGroup, rows: StatRow[]): StatGroup {
    // Every key mod required: N = the ticked mods (a hybrid's lines count once).
    const ticked = new Set(
      rows.filter((r) => r.enabled && r.ids.length).map((r, i) => (r.hybrid != null ? `h${r.hybrid}` : `r${i}`)),
    ).size;
    return { ...g, rows, enabled: g.enabled && ticked > 0, auto_min: false, min: Math.max(1, ticked) };
  }
  function mark(r: StatRow): StatRow {
    if (!r.ids.length) return r;
    if (r.kind !== "mod") return { ...r, enabled: false, note: r.note ?? "not one of the recipe's key mods" };
    // Key mods are the item's own mods: a base implicit / enchant / rune with the same text isn't one.
    // …except an enchantment the focus names itself (an amulet's anointment, `keep[].enchant`).
    const w =
      r.section === "enchant"
        ? want.find((x) => !x.used && x.enchant && x.t === lineTemplate(r.line))
        : r.section && ["implicit", "rune"].includes(r.section)
          ? undefined
          : pick(r);
    if (!w) return { ...r, enabled: false };
    w.used = true;
    kept++;
    const t = totalOf(r);
    if (t) {
      useTotal(t.id);
      return { ...r, enabled: false, note: r.note ?? "counted in the total" };
    }
    // A negated line keeps the price check's own bound (its direction is the parser's).
    return {
      ...fracturedIds(r),
      enabled: true,
      min: w.min != null && !r.negated ? w.min : r.min,
      note: w.min != null ? `${focus.rarity ? "from" : "from the class floor"} ${fmt(w.min)}` : r.note,
    };
  }
  const missing = [
    ...want.filter((w) => !w.used).map((w) => w.t),
    ...sets.filter((s) => !s.rows.length).map((s) => s.lines.map((l) => l.t).join(" / ")),
  ];
  return {
    state: {
      ...state,
      stats,
      term: focus.base ?? state.term,
      groups: focus.rarity ? baseGroups(state.groups, focus) : state.groups,
    },
    kept,
    missing,
  };
}

const val = (v: Partial<FilterValue>): FilterValue => ({
  enabled: true,
  min: null,
  max: null,
  option: null,
  input: null,
  note: null,
  ...v,
});

/**
 * A base check's non-stat filters: the rarity, minimum item level, and the states a craft can't
 * work around, all required either way: fractured only when the recipe starts from a fractured mod
 * (any other fractured mod can't be removed and takes a slot), never corrupted, mirrored or
 * sanctified (no further modification), never crafted (no recipe starts from a crafted mod, and
 * most add their own: alloys, essences, Liquid Emotions on jewels; one crafted mod per item). Every equipment / requirement / endgame filter and the rest
 * of the type filters unticked (the parsed item's DPS or defences are those of a made-up item at the
 * lowest rolls). The other miscellaneous and trade filters stay as filled in.
 */
function baseGroups(groups: Record<string, GroupState>, focus: PriceFocus): Record<string, GroupState> {
  const out: Record<string, GroupState> = {};
  for (const [id, g] of Object.entries(groups)) {
    const untick = ["type_filters", "equipment_filters", "req_filters", "map_filters"].includes(id);
    out[id] = {
      ...g,
      filters: Object.fromEntries(
        Object.entries(g.filters).map(([k, f]) => [k, untick ? { ...f, enabled: false } : f]),
      ),
    };
  }
  const set = (gid: string, fid: string, v: FilterValue) => {
    const g = out[gid] ?? { enabled: true, filters: {} };
    out[gid] = { ...g, enabled: true, filters: { ...g.filters, [fid]: v } };
  };
  set("type_filters", "rarity", val({ option: focus.rarity }));
  if (focus.ilvl != null) set("type_filters", "ilvl", val({ min: focus.ilvl }));
  if (focus.fractured != null)
    set("misc_filters", "fractured_item", val({ option: focus.fractured ? "true" : "false" }));
  else if (out.misc_filters?.filters.fractured_item)
    set("misc_filters", "fractured_item", { ...out.misc_filters.filters.fractured_item, enabled: false });
  for (const fid of ["corrupted", "mirrored", "sanctified", "crafted"])
    set("misc_filters", fid, val({ option: "false" }));
  return out;
}

const fmt = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(1));

/**
 * Comps from the fetched listings: they're asks, not sales. Odd-currency listings are real (sellers
 * arbitraging the site's slow-updating rates, buyable as listed), but the site sorts them at its
 * stale rates, so they're re-sorted by their value in Divine at our valuation and the cheapest
 * few summarised, with how long they've been up.
 */
export function compsSummary(rows: ListingRow[], now = Date.now()) {
  const priced = rows
    .filter((r) => r.price_div != null && r.price_div > 0 && !r.gone)
    .sort((a, b) => a.price_div! - b.price_div!);
  if (!priced.length) return null;
  const div = priced.map((r) => r.price_div!);
  const cheapest3 = div.slice(0, 3);
  const median = div[Math.floor((div.length - 1) / 2)];
  const ages = priced.map((r) => (now - Date.parse(r.indexed)) / 3600e3).filter((h) => Number.isFinite(h));
  return {
    n: priced.length,
    unpriced: rows.length - priced.length,
    cheapest3,
    /** Mean of the three cheapest asks: what a buyer pays now for one like it. */
    floor: cheapest3.reduce((a, b) => a + b, 0) / cheapest3.length,
    median,
    /** Mean of every priced ask fetched (up to 10): the "average of the first page". */
    mean: div.reduce((a, b) => a + b, 0) / div.length,
    /** Mean gold fee of the instant-buyout asks among them (null: none carried one). */
    meanFee: (() => {
      const f = priced.map((r) => r.fee).filter((x): x is number => x != null);
      return f.length ? f.reduce((a, b) => a + b, 0) / f.length : null;
    })(),
    newestH: ages.length ? Math.min(...ages) : null,
    oldestH: ages.length ? Math.max(...ages) : null,
  };
}
export const fmtAge = (h: number) =>
  h < 1 ? `${Math.max(1, Math.round(h * 60))} min` : h < 48 ? `${Math.round(h)} h` : `${Math.round(h / 24)} d`;

/**
 * Where the pasted item's tier ranges (from the emulator: poe2db's data) differ from
 * the game's, as fetched listings show them: same line, same tier number, other ranges.
 */
export function tierMismatches(
  item: ParsedItem,
  rows: ListingRow[],
): { line: string; tier: number; ours: string; game: string }[] {
  const out: { line: string; tier: number; ours: string; game: string }[] = [];
  const seen = new Set<string>();
  const mods = item.mods ?? [];
  // A line of a hybrid mod (its block has other lines) has the hybrid's tier, not the plain mod's.
  const blockSize = (g: number) => mods.filter((x) => x.group === g && x.header).length;
  for (const m of mods) {
    const tier = m.header?.tier;
    const ours = m.ranges.filter((r): r is [number, number] => r != null);
    if (tier == null || !ours.length || blockSize(m.group) > 1) continue;
    const t = lineTemplate(m.text);
    if (seen.has(t)) continue;
    for (const r of rows) {
      // Only listing lines from one mod with one range per number (hybrids and stacked mods carry more).
      const c = r.card.mods.find(
        (x) =>
          !x.hybrid &&
          x.magnitudes?.length === ours.length &&
          lineTemplate(x.text) === t &&
          tierNumber(x.tier) === tier,
      );
      if (!c) continue;
      seen.add(t);
      const game = c.magnitudes!;
      const same =
        game.length === ours.length &&
        game.every(
          ([a, b], i) =>
            Math.abs(Math.min(a, b) - Math.min(...ours[i])) < 1e-6 &&
            Math.abs(Math.max(a, b) - Math.max(...ours[i])) < 1e-6,
        );
      if (!same)
        out.push({
          line: m.text.replace(/\d+(?:\.\d+)?/g, "#"),
          tier,
          ours: ours.map(([a, b]) => `${a}–${b}`).join(", "),
          game: game.map(([a, b]) => `${a}–${b}`).join(", "),
        });
      break;
    }
  }
  return out;
}
/** "P3" → 3; hybrids ("P1 + S2") and missing tiers → null. */
const tierNumber = (t: string | null) => (t && /^[PS]\d+$/.test(t) ? Number(t.slice(1)) : null);
