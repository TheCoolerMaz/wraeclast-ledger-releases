// Price checks for items a solved craft passes through: the finished item, an item at a stage (its
// fractured targets), a brick the plan gives up on (the targets on it). Each is a rare of the solve's
// base carrying those targets at their wanted tier's lowest roll, searched for those lines from those
// values, so the search finds items at least as good. They're priced as sales, so what's fractured
// doesn't matter and lines a total sums (resistances, life) are searched through the total
// (`PriceFocus.totals`). The text isn't an item the game could roll: it's what a buyer would look for.
import { openUrl } from "@tauri-apps/plugin-opener";
import { api } from "../../../api";
import type { SavedView, Target } from "./craftPlanner";
import type { PriceFocus } from "../recipes/craftRecipes";
import {
  anointLine,
  grantedSkills,
  itemText,
  notablePicks,
  mulberry32,
  newItem,
  type Item,
  type Pool,
  type PoolMod,
} from "../craftSim";
import { applyFocus } from "../../trade/priceFocus";

/** A target's wanted tier with the lowest roll on the pool (its side's mod), or null when the pool lacks it. */
function wantedTier(pool: Pool, t: Target): PoolMod | null {
  const ts = pool.mods.filter((m) => m.text === t.text && m.affix === t.affix).sort((a, b) => a.tier - b.tier);
  return ts.length ? ts[Math.min(ts.length, t.maxTier) - 1] : null;
}
/** A mod's lowest roll (the mean over its values: "Adds # to #" searches the average). */
export const lineMin = (m: PoolMod) => {
  const lows = m.ranges.map((r) => Math.min(r[0], r[1]));
  return lows.length ? lows.reduce((a, b) => a + b, 0) / lows.length : null;
};
/** A rare of the base (a magic one for a craft that stays magic) as a search template. Lament / Portent / Absent Amulets grant one skill of a list:
 * with `granted` picked (one of the base's options) the item has it and the search requires it
 * (`grantedKeep`), else it has none and any will do. */
function templateItem(
  pool: Pool,
  b: ReturnType<typeof baseItemOf>,
  ilvl: number,
  granted: string | null,
  notables: (string | null)[] = [],
  magic = false,
): Item {
  const g = granted && grantedSkills(b).includes(granted) ? granted : null;
  const item: Item = newItem(pool, b, ilvl, mulberry32(1), g);
  item.rarity = magic ? 1 : 2;
  if (!g) item.implicits = item.implicits.filter((m) => !m.text.startsWith("Grants Skill:"));
  // A Twisted / Distorted Amulet carries only the notables picked (searched); unpicked = any.
  if (item.notables) {
    const p = notablePicks(pool, b, notables).filter((n): n is string => !!n);
    if (p.length) item.notables = p;
    else delete item.notables;
  }
  return item;
}
/** The focus lines requiring a Twisted / Distorted Amulet's picked notables ("Allocates X" enchant rows). */
export function notablesKeep(
  pool: Pool,
  b: { name: string } | null | undefined,
  notables: (string | null)[] | null | undefined,
): PriceFocus["keep"] {
  return notablePicks(pool, b, notables)
    .filter((n): n is string => !!n)
    .flatMap((n) => anointKeep(pool, n));
}
/** The focus line requiring a granted skill (the price check reads it as a "skill" row; applyFocus keeps
 * it ticked like a key mod), or none when the base has no such choice or none is picked. */
export function grantedKeep(
  b: { implicits: string[] } | null | undefined,
  granted: string | null | undefined,
): PriceFocus["keep"] {
  return b &&
    granted &&
    b.implicits.includes(granted) &&
    b.implicits.filter((t) => t.startsWith("Grants Skill:")).length > 1
    ? [{ line: granted.replace(/\d+/g, "#"), min: null, tier: 0, value: null }]
    : [];
}
/** The focus line requiring an amulet's anointment ("Allocates X", an enchant row), or none. */
export function anointKeep(pool: Pool, anoint: string | null | undefined): PriceFocus["keep"] {
  return anoint && pool.anoints?.some((a) => a.name === anoint)
    ? [{ line: anointLine(anoint).replace(/\d+/g, "#"), min: null, tier: 0, value: null, enchant: true }]
    : [];
}
/** The base type by name, else the pool's highest drop level that isn't legacy. */
export function baseItemOf(pool: Pool, name: string | null | undefined) {
  const items = pool.base.items;
  return (
    items.find((i) => i.name === name) ??
    [...items].filter((i) => !i.legacy).sort((a, b) => b.drop_level - a.drop_level)[0] ??
    items[0]
  );
}

export type ItemCheck = { text: string; focus: PriceFocus };

/**
 * A rare (`magic`: a magic item) carrying the targets `on` (indices into `targets`; those in `fractured` fractured), each
 * required from its wanted tier's lowest roll. Null without a base or when none of them is on the pool.
 * `base` = search that base type (else any base of the item class).
 */
export function targetsCheck(
  pool: Pool,
  base: string | null,
  ilvl: number,
  targets: Target[],
  on: number[],
  fractured: number[],
  note: string,
  merged: number[][] = [],
  granted: string | null = null,
  notables: (string | null)[] = [],
  magic = false,
): ItemCheck | null {
  const b = baseItemOf(pool, base);
  if (!b || !on.length) return null;
  const item = templateItem(pool, b, ilvl, granted, notables, magic);
  const keep: PriceFocus["keep"] = [];
  const anyOf: NonNullable<PriceFocus["anyOf"]> = [];
  const anyOfNeed: number[] = [];
  const put = (m: PoolMod, fr: boolean) =>
    item.mods.push({
      id: m.id,
      text: m.text,
      affix: m.affix as "prefix" | "suffix",
      families: m.families,
      tags: m.tags,
      level: m.level,
      tier: m.tier,
      ranges: m.ranges,
      rolls: m.ranges.map(() => 0),
      ...(fr ? { fractured: true } : {}),
    });
  // Interchangeable targets the solve merged stand for any of their set: the unfractured ones on the
  // item are searched as "at least N of" the set (a fractured one stays the one named).
  const groupOf = (i: number) =>
    fractured.includes(i) ? undefined : merged.find((g) => g.length > 1 && g.includes(i));
  for (const g of merged) {
    const n = on.filter((i) => groupOf(i) === g).length;
    if (!n) continue;
    // A fractured member is named on its own below; it mustn't also satisfy the set's "at least N".
    const ms = g
      .filter((i) => !fractured.includes(i))
      .map((i) => targets[i] && wantedTier(pool, targets[i]))
      .filter((m): m is PoolMod => m != null);
    for (const m of ms) put(m, false);
    anyOf.push(ms.map((m) => ({ line: m.text, min: lineMin(m) })));
    anyOfNeed.push(n);
  }
  for (const i of on) {
    if (groupOf(i)) continue;
    const t = targets[i];
    const m = t && wantedTier(pool, t);
    if (!m) continue;
    put(m, fractured.includes(i));
    keep.push({ line: m.text, min: lineMin(m), tier: m.tier, value: lineMin(m) });
  }
  if (!keep.length && !anyOf.length) return null;
  keep.push(...grantedKeep(b, granted), ...notablesKeep(pool, b, notables));
  return {
    text: itemText(item),
    focus: {
      keep,
      anyOf,
      anyOfNeed,
      base: base ? b.name : null,
      rarity: magic ? "magic" : "rare",
      ilvl,
      totals: true,
      note,
    },
  };
}

/** The check as a trade-site search in the user's browser (signed in there): the app sends nothing. */
export async function openOnSite(league: string, g: ItemCheck): Promise<void> {
  const pc = await api.tradePriceCheck(g.text, league);
  await openUrl(await api.tradeLink(league, applyFocus(pc.state, g.focus).state));
}

/** Target names for a line: "Spirit + Level of all Spell Skills (fractured)". */
export function targetsName(targets: Target[], on: number[], fractured: number[], merged: number[][] = []): string {
  // As the solver's labels name targets (Rust `short_text`): "+# to Spirit" → "Spirit", "#% increased X" kept.
  const short = (t: string) =>
    t.replace(/^\+/, "").replace(/^#%?/, "").replace(/^ /, "").replace(/^to /, "").replace(/#%/g, "#");
  const name = (i: number) => (targets[i] ? short(targets[i].text) : `target ${i + 1}`);
  // A merged target (unfractured) is any of its set: "one of Fire / Cold / Lightning Resistance".
  const anyName = (g: number[]) => {
    const ws = g.map((i) => name(i).split(" "));
    let tail = 0;
    while (ws.every((w) => w.length > tail + 1 && w[w.length - 1 - tail] === ws[0][ws[0].length - 1 - tail])) tail++;
    return (
      ws.map((w) => w.slice(0, w.length - tail).join(" ")).join(" / ") +
      (tail ? " " + ws[0].slice(ws[0].length - tail).join(" ") : "")
    );
  };
  return on
    .map((i) => {
      const g = fractured.includes(i) ? undefined : merged.find((x) => x.length > 1 && x.includes(i));
      return g ? `one of ${anyName(g)}` : name(i) + (fractured.includes(i) ? " (fractured)" : "");
    })
    .join(" + ");
}

/** The solve's goal as groups: lone targets, then each "at least N of these" with its members. */
export function goalGroups(targets: Target[]): { need: number; members: Target[] }[] {
  const out: { need: number; members: Target[] }[] = [];
  const byGroup = new Map<number, { need: number; members: Target[] }>();
  for (const t of targets) {
    if (t.group == null) {
      out.push({ need: 1, members: [t] });
      continue;
    }
    let g = byGroup.get(t.group);
    if (!g) (byGroup.set(t.group, (g = { need: t.need ?? 1, members: [] })), out.push(g));
    g.members.push(t);
  }
  return out.map((g) => ({ ...g, need: Math.max(1, Math.min(g.need, g.members.length)) }));
}

/**
 * The finished item's price check: a rare (magic when the craft stays magic) of the solve's base carrying every target at its wanted
 * tier's lowest roll (a group's members all on it, so the search can count "at least N of these"; the
 * text isn't an item the game could roll), focused on those lines from those values.
 */
export function finishedCheck(
  view: Pick<SavedView, "targets" | "base" | "ilvl" | "summary" | "granted" | "anoint" | "notables"> & {
    allow?: SavedView["allow"];
  },
  pool: Pool,
): { text: string; focus: PriceFocus } | null {
  const b = baseOf(view, pool);
  if (!b) return null;
  const item = templateItem(pool, b, view.ilvl, view.granted ?? null, view.notables ?? [], !!view.allow?.magicOnly);
  const anoint = anointKeep(pool, view.anoint);
  if (anoint.length) item.anoint = view.anoint;
  const keep: PriceFocus["keep"] = [];
  const anyOf: NonNullable<PriceFocus["anyOf"]> = [];
  const anyOfNeed: number[] = [];
  for (const g of goalGroups(view.targets)) {
    const tiers = g.members.map((t) => wantedTier(pool, t)).filter((m): m is PoolMod => m != null);
    if (!tiers.length) continue;
    for (const m of tiers)
      item.mods.push({
        id: m.id,
        text: m.text,
        affix: m.affix as "prefix" | "suffix",
        families: m.families,
        tags: m.tags,
        level: m.level,
        tier: m.tier,
        ranges: m.ranges,
        rolls: m.ranges.map(() => 0),
      });
    if (g.members.length === 1)
      keep.push({ line: tiers[0].text, min: lineMin(tiers[0]), tier: tiers[0].tier, value: lineMin(tiers[0]) });
    else {
      anyOf.push(tiers.map((m) => ({ line: m.text, min: lineMin(m) })));
      anyOfNeed.push(g.need);
    }
  }
  keep.push(...grantedKeep(b, view.granted), ...notablesKeep(pool, b, view.notables), ...anoint);
  return {
    text: itemText(item),
    focus: {
      keep,
      anyOf,
      anyOfNeed,
      base: view.base ? b.name : null,
      totals: true,
      note: `Solved craft: ${view.summary}`,
    },
  };
}
/** The solve's base type, else the emulator's default for the pool (the highest drop level, not legacy). */
export const baseOf = (view: Pick<SavedView, "base">, pool: Pool) => baseItemOf(pool, view.base);
