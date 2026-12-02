/**
 * What the search-string generator knows about each kind of item (src/searchRegex.ts): the lines
 * one can pick, and every other line an item of that kind can show, which fragments must avoid.
 * Data: `craft_search_data` (poe2db's gear pages, Waystones and Tablet pages, src-tauri/src/craft/
 * search.rs); labels below from the game's ClientStrings (repoe-fork's export).
 */
import type { Pool, PoolMod } from "../craftSim";
import type { Want } from "./searchRegex";

export interface SearchLine {
  text: string;
  ranges: [number, number][];
}
interface MapMod {
  level: number;
  affix: string;
  name: string;
  lines: SearchLine[];
  mechanic?: string;
}
export interface SearchData {
  /** Every gear line over every base, each `#`'s range across them (empty where unknown). */
  gear_lines: SearchLine[];
  gear_names: string[];
  waystone: MapMod[] | null;
  waystone_desecrated: MapMod[] | null;
  tablet: MapMod[] | null;
}

export type Kind = "gear" | "waystone" | "tablet";

/** A line one can pick: its text, side / group label, the values it takes, and the tiers' lows. */
export interface Pickable {
  text: string;
  group: string;
  /** Lowest and highest value over its tiers (lines with one `#`); null otherwise. */
  range: [number, number] | null;
  /** Thresholds offered as one click ("T1" = that tier's lowest roll, …). */
  steps: { label: string; min: number }[];
  /** A family: any one of these lines (`text` is then its key, `label` what's shown). */
  members?: string[];
  /** Shown in place of `text`. */
  label?: string;
}

/**
 * Text every item's tooltip or advanced (Ctrl+Alt) description can carry besides its mods (the
 * item-text format the trade price check parses, src-tauri/src/trade/item.rs, and craftSim's
 * `itemText`); fragments must not hit these either.
 */
export const ITEM_TEXT_LINES = [
  "Item Class: #",
  "Rarity: Normal",
  "Rarity: Magic",
  "Rarity: Rare",
  "Rarity: Unique",
  "Crafted Item",
  // Ctrl+C adds " (augmented)"; the tooltip shows it as a colour, so fragments don't rely on it.
  "Quality: +#%",
  "Sockets: S",
  "Sockets: S S",
  "Sockets: S S S",
  // Four: a corrupted or Artificer's Orb socket on top of three (the trade site's socket filter goes
  // to 4; the real maximum per item class is unchecked).
  "Sockets: S S S S",
  "Item Level: #",
  "Requires: Level #, # Str, # Dex, # Int",
  "Corrupted",
  "Mirrored",
  "Sanctified",
  "Fractured Item",
  "Unidentified",
  "{ Implicit Modifier }",
  "{ Prefix Modifier (Tier: #) }",
  "{ Suffix Modifier (Tier: #) }",
  "{ Fractured Prefix Modifier }",
  "{ Fractured Suffix Modifier }",
  "{ Desecrated Prefix Modifier }",
  "{ Desecrated Suffix Modifier }",
  "{ Unique Modifier }",
  "(enchant)",
  "(rune)",
  "(implicit)",
  "(crafted)",
  "(fractured)",
  "(desecrated)",
  "Grants Skill: Level #",
  "Note: ~price # Divine Orb",
  "Stack Size: #/#",
];

/** Weapon / armour property lines (the trade item parser's names). */
const GEAR_PROPERTIES = [
  "Armour: #",
  "Evasion Rating: #",
  "Energy Shield: #",
  "Block chance: #%",
  "Physical Damage: #-#",
  "Elemental Damage: #-#",
  "Chaos Damage: #-#",
  "Fire Damage: #-#",
  "Cold Damage: #-#",
  "Lightning Damage: #-#",
  "Critical Hit Chance: #%",
  "Attacks per Second: #",
  "Reload Time: #",
  "Spirit: #",
  "Charm Slots: #",
  "Limited to: #",
  "Radius: Medium",
];

/** The advanced header's mod tags ("— Elemental, Fire, Resistance"), single words. */
const TAG_WORDS = [
  "Elemental",
  "Damage",
  "Resource",
  "Attack",
  "Resistance",
  "Mana",
  "Attribute",
  "Fire",
  "Cold",
  "Lightning",
  "Life",
  "Physical",
  "Chaos",
  "Defences",
  "Evasion",
  "Armour",
  "Energy Shield",
  "Caster",
  "Speed",
  "Critical",
  "Minion",
  "Ailment",
  "Aura",
  "Curse",
  "Gem",
  "Skill",
  "Projectile",
  "Spell",
  "Bleed",
  "Poison",
  "Ignite",
  "Freeze",
  "Shock",
  "Stun",
  "Block",
  "Charm",
  "Flask",
  "Drop",
  "Rarity",
  "Leech",
  "Unveiled",
];

/**
 * A waystone's header lines (ClientStrings ItemDisplayMap*, NumberOfPortalsPerWaystone): the
 * totals the mods add up to, shown above the mod lines as "Item Rarity: +14%" (the "+N%" form is
 * from community forum regexes, e.g. "i.+ty: \+(...)%").
 */
const WAYSTONE_HEADERS: { label: string; text: string; range: [number, number] }[] = [
  { label: "Item Rarity", text: "Item Rarity: +#%", range: [0, 999] },
  { label: "Pack Size", text: "Pack Size: +#%", range: [0, 999] },
  { label: "Waystone Drop Chance", text: "Waystone Drop Chance: +#%", range: [0, 9999] },
  { label: "Magic Monsters", text: "Magic Monsters: +#%", range: [0, 999] },
  { label: "Rare Monsters", text: "Rare Monsters: +#%", range: [0, 999] },
  { label: "Monster Rarity", text: "Monster Rarity: +#%", range: [0, 999] },
  { label: "Monster Effectiveness", text: "Monster Effectiveness: +#%", range: [0, 999] },
  { label: "Experience Gained", text: "Experience Gained: +#%", range: [0, 999] },
  { label: "Revives Available", text: "Revives Available: #", range: [0, 9] },
];
const WAYSTONE_OTHER = ["Waystone (Tier #)", "Waystone Tier: #", "Area Level: #", "Delirious"];

/** Tablet bases (repoe-fork base_items.json, item class TowerAugmentation). */
const TABLET_NAMES = [
  "Breach Tablet",
  "Expedition Tablet",
  "Delirium Tablet",
  "Ritual Tablet",
  "Irradiated Tablet",
  "Overseer Tablet",
  "Abyss Tablet",
  "Temple Tablet",
  "Precursor Tablet",
];

/** A tablet mod's mechanic (its hidden "<x> additional core league level" stat) as shown. */
function mechanicLabel(m?: string): string {
  if (!m) return "Any tablet";
  if (m === "incursion") return "Vaal Beacons (Temple)";
  if (m === "boss") return "Map bosses";
  return m[0].toUpperCase() + m.slice(1);
}

/** A hybrid's lines (poe2db joins them with ", "; same rule as Rust `split_hybrid`). */
function splitHybrid(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  let rest = text;
  for (;;) {
    const i = rest.indexOf(", ");
    if (i < 0) break;
    const next = rest[i + 2] ?? "";
    cur += rest.slice(0, i);
    if (/[A-Z0-9#+\-(]/.test(next)) {
      out.push(cur);
      cur = "";
    } else cur += ", ";
    rest = rest.slice(i + 2);
  }
  out.push(cur + rest);
  return out.map((l) => l.trim()).filter(Boolean);
}

const hashes = (t: string) => (t.match(/#/g) ?? []).length;
const integer = (r: [number, number]) => Number.isInteger(r[0]) && Number.isInteger(r[1]);

/** Lines of mods sharing text (tiers): one pickable per line, tier thresholds from their lows. */
function pickables(mods: { text: string; ranges: [number, number][]; tier?: number }[], group: string): Pickable[] {
  const by = new Map<string, { range: [number, number] | null; steps: Map<number, number>; ok: boolean }>();
  for (const m of mods) {
    let k = 0;
    const parts = splitHybrid(m.text);
    for (const line of parts) {
      const n = hashes(line);
      const rs = m.ranges.slice(k, k + n);
      k += n;
      const e = by.get(line) ?? { range: null, steps: new Map<number, number>(), ok: n === 1 };
      if (n === 1 && rs[0]) {
        const r = rs[0];
        if (!integer(r) || r[0] < 0) e.ok = false;
        e.range = e.range ? [Math.min(e.range[0], r[0]), Math.max(e.range[1], r[1])] : [r[0], r[1]];
        // Tier buttons from the line's own mods only: a hybrid's tier is the hybrid's, its range for this
        // line another scale (body armour life: the hybrid's T1 is 42, the pure T1 200). The range
        // still covers it: the game shows the same line either way.
        if (m.tier && parts.length === 1) e.steps.set(m.tier, Math.min(e.steps.get(m.tier) ?? Infinity, r[0]));
      }
      by.set(line, e);
    }
  }
  return [...by].map(([text, e]) => ({
    // A one-`#` line whose values are all integers takes a minimum.
    text,
    group,
    range: e.ok ? e.range : null,
    steps: e.ok ? [...e.steps].sort((a, b) => a[0] - b[0]).map(([t, min]) => ({ label: `T${t}`, min })) : [],
  }));
}

const SOCKET_LINES = ITEM_TEXT_LINES.filter((l) => l.startsWith("Sockets: "));

/** Lines every piece of gear can show beyond its mods, as picks (any base). */
export function itemPickables(): Pickable[] {
  const g = "Item";
  return [
    { text: "Quality: +#%", group: g, range: [1, 20], steps: [5, 10, 15, 20].map((v) => ({ label: `${v}%`, min: v })) },
    // Socket counts: the item shows every socket on one "Sockets: S S" line, an Artificer's Orb's too, so a count is
    // "this line or a longer one". "family:Sockets" kept as the key of 1+ (saved picks).
    ...[1, 2, 3, 4].map((n) => ({
      text: n === 1 ? "family:Sockets" : `family:Sockets ${n}+`,
      label: n === 4 ? "4 sockets" : `${n}+ sockets`,
      members: SOCKET_LINES.slice(n - 1),
      group: g,
      range: null,
      steps: [],
    })),
    { text: "Item Level: #", group: g, range: [1, 100], steps: [] },
    { text: "Rarity: Normal", group: g, range: null, steps: [] },
    { text: "Rarity: Magic", group: g, range: null, steps: [] },
    { text: "Rarity: Rare", group: g, range: null, steps: [] },
    { text: "Rarity: Unique", group: g, range: null, steps: [] },
    { text: "Corrupted", group: g, range: null, steps: [] },
  ];
}

/** Line families worth one click (any base): the lines of every base each pattern takes. */
const FAMILIES: { label: string; re: RegExp }[] = [
  // Every "Level of all" line, Skill Gems ones too (Warcry, Herald, Totem…): leaving those out would make
  // the part spell out each kept line ("(a|ch|col|…)") instead of one "to le".
  { label: "+# to Level of any Skills", re: /^\+# to Level of all / },
  { label: "+#% to any Elemental Resistance", re: /^\+#% to (Fire|Cold|Lightning|all Elemental) Resistances?$/ },
  {
    label: "+#% to any Resistance (incl. Chaos)",
    re: /^\+#% to (Fire|Cold|Lightning|Chaos|all Elemental) Resistances?$/,
  },
  { label: "+# to any Attribute", re: /^\+# to (Strength|Dexterity|Intelligence|all Attributes)$/ },
];
/** Single lines people look for first on a vendor. */
const QUICK = [
  "#% increased Movement Speed",
  "#% increased Rarity of Items found",
  "+# to maximum Life",
  "+# to Spirit",
  "+# to maximum Energy Shield",
  "#% increased Attack Speed",
  "#% increased Cast Speed",
];

/** A family pickable over `lines` (a range only when every member is one integer `#`). */
export function familyOf(label: string, members: SearchLine[], group: string): Pickable {
  const ps = pickables(
    members.map((m) => ({ text: m.text, ranges: m.ranges })),
    group,
  );
  const ok = ps.length > 0 && ps.every((p) => p.range);
  const range: [number, number] | null = ok
    ? [Math.min(...ps.map((p) => p.range![0])), Math.max(...ps.map((p) => p.range![1]))]
    : null;
  return { text: `family:${label}`, label, members: members.map((m) => m.text), group, range, steps: [] };
}

/** Gear on any base: item lines, quick picks and families, then every gear line poe2db lists. */
export function anyGearPickables(d: SearchData): Pickable[] {
  const by = new Map(d.gear_lines.map((l) => [l.text, l]));
  const quick: Pickable[] = [];
  for (const f of FAMILIES) {
    const ms = d.gear_lines.filter((l) => f.re.test(l.text));
    if (ms.length > 1) quick.push(familyOf(f.label, ms, "Quick picks"));
  }
  for (const t of QUICK) {
    const l = by.get(t);
    if (l) quick.push(...pickables([{ text: l.text, ranges: l.ranges }], "Quick picks"));
  }
  const every = pickables(
    d.gear_lines.map((l) => ({ text: l.text, ranges: l.ranges })),
    "Every gear line (all bases)",
  );
  return [...itemPickables(), ...quick, ...every];
}

/** Gear: the pool's mods (normal by side, then desecrated, essence / crafted, corruption). */
export function gearPickables(pool: Pool): Pickable[] {
  const side = (a: string) => pool.mods.filter((m) => m.affix === a);
  const crafted: PoolMod[] = pool.essences.map((e) => e.m);
  // A line in several groups (a two-sided mod, a desecrated or crafted copy) is one pickable with the
  // range over all of them (the first group's alone would cap the number pattern: stun threshold's
  // prefix range 8–204 would hide a +305 suffix roll); tier buttons name their side when two have them.
  const seen = new Map<string, Pickable>();
  const out: Pickable[] = [];
  for (const p of [
    ...pickables(side("prefix"), "Prefixes"),
    ...pickables(side("suffix"), "Suffixes"),
    ...pickables(pool.desecrated, "Desecrated"),
    ...pickables(crafted, "Essences / crafted"),
    ...pickables(pool.corrupted, "Corruption"),
  ]) {
    const e = seen.get(p.text);
    if (!e) {
      seen.set(p.text, p);
      out.push(p);
      continue;
    }
    e.range = e.range && p.range ? [Math.min(e.range[0], p.range[0]), Math.max(e.range[1], p.range[1])] : null;
    if (!e.range) e.steps = [];
    else if (p.steps.length) {
      const tag = (g: string) => (g === "Prefixes" ? "prefix" : g === "Suffixes" ? "suffix" : g.toLowerCase());
      if (e.steps.length && !e.steps[0].label.includes("("))
        e.steps = e.steps.map((s) => ({ ...s, label: `${s.label} (${tag(e.group)})` }));
      e.steps = [
        ...e.steps,
        ...p.steps.map((s) => ({ ...s, label: e.steps.length ? `${s.label} (${tag(p.group)})` : s.label })),
      ];
    }
  }
  return out;
}

/** Waystones: the header totals, then each mod's lines (prefixes, suffixes, desecrated). */
export function waystonePickables(d: SearchData): Pickable[] {
  const out: Pickable[] = WAYSTONE_HEADERS.map((h) => ({ text: h.text, group: "Totals", range: h.range, steps: [] }));
  const lines = (mods: MapMod[], group: (m: MapMod) => string) => {
    const seen = new Map<string, { group: string; ranges: [number, number][][] }>();
    for (const m of mods)
      for (const l of m.lines.slice(0, 1)) {
        const e = seen.get(l.text) ?? { group: group(m), ranges: [] };
        e.ranges.push(l.ranges);
        seen.set(l.text, e);
      }
    for (const [text, e] of seen)
      out.push(
        ...pickables(
          e.ranges.map((r) => ({ text, ranges: r })),
          e.group,
        ),
      );
  };
  lines(d.waystone ?? [], (m) => (m.affix === "prefix" ? "Prefixes" : "Suffixes"));
  lines(d.waystone_desecrated ?? [], () => "Desecrated");
  return out;
}

/** Tablets: every mod line, grouped by mechanic. */
export function tabletPickables(d: SearchData): Pickable[] {
  const out: Pickable[] = [];
  const seen = new Set<string>();
  for (const m of d.tablet ?? [])
    for (const l of m.lines) {
      if (seen.has(l.text) || !/[a-z]/i.test(l.text.replace(/#/g, ""))) continue;
      seen.add(l.text);
      out.push(...pickables([{ text: l.text, ranges: l.ranges }], mechanicLabel(m.mechanic)));
    }
  return out.sort((a, b) =>
    a.group === b.group
      ? 0
      : a.group === "Any tablet"
        ? -1
        : b.group === "Any tablet"
          ? 1
          : a.group.localeCompare(b.group),
  );
}

const mapLines = (mods: MapMod[] | null) =>
  (mods ?? []).flatMap((m) => [...m.lines.map((l) => l.text), ...(m.name ? [m.name] : [])]);

/** Every line an item of `kind` can show; `everything` adds the other kinds' (a mixed stash tab). */
export function universeLines(kind: Kind, d: SearchData, everything: boolean): string[] {
  const gear = () => [...d.gear_lines.map((l) => l.text), ...d.gear_names, ...GEAR_PROPERTIES, ...TAG_WORDS];
  const way = () => [
    ...mapLines(d.waystone),
    ...mapLines(d.waystone_desecrated),
    ...WAYSTONE_HEADERS.map((h) => h.text),
    ...WAYSTONE_OTHER,
  ];
  const tab = () => [...mapLines(d.tablet), ...TABLET_NAMES];
  const own = kind === "gear" ? gear() : kind === "waystone" ? way() : tab();
  const rest = everything
    ? [...(kind !== "gear" ? gear() : []), ...(kind !== "waystone" ? way() : []), ...(kind !== "tablet" ? tab() : [])]
    : [];
  return [...ITEM_TEXT_LINES, ...own, ...rest];
}

/** A pick as the engine's Want (the max sets the "≥" pattern's digits; a catalyst can raise jewellery values, so +50%). */
export function wantOf(p: Pickable, min: number | null): Want {
  if (min == null || !p.range) return { text: p.text };
  return { text: p.text, min, max: Math.max(min, Math.ceil(p.range[1] * 1.5)) };
}

/**
 * A family's members as wants with the family's minimum, all with the family's digit cap so they
 * share one number pattern ("[2-9] to level of all (spell|minion|…)").
 */
export function familyWants(p: Pickable, min: number | null, lines: Map<string, SearchLine>): Want[] {
  return (p.members ?? []).map((t) => {
    const l = lines.get(t);
    const one = l ? pickables([{ text: l.text, ranges: l.ranges }], "")[0] : null;
    return one?.range && p.range ? wantOf({ ...one, range: p.range }, min) : { text: t };
  });
}
