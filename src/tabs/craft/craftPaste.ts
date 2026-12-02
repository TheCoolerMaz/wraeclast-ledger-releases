// Pasted item text → an emulator item. Reads the game's copy (Ctrl+Alt+C, or plain
// Ctrl+C) and the Craft tab's own text: the base type picks the pool (`findBase`), each mod line is
// matched to a pool tier (`readItem`). With Ctrl+Alt+C a mod block's header gives its side and tier
// and holds a hybrid's lines together; with plain Ctrl+C the side comes from the pool, the tier from
// the values and hybrids are guessed (a hybrid whose every line is on the item and in range wins).
// A line marked (desecrated) is looked up among desecrated mods first, (crafted) among essences.
// Implicits, enchants, runes and properties are left out (the solver doesn't read them).
import {
  anointOf,
  baseNotables,
  CATALYSTS,
  catalystMult,
  grantedOf,
  grantedSkills,
  limit,
  mulberry32,
  newItem,
  splitLines,
  unrevealedOf,
  type BaseGroup,
  type BaseItem,
  type Item,
  type ItemMod,
  type Pool,
  type PoolMod,
  type Side,
} from "./craftSim";
import type { Target } from "./solver/craftPlanner";

interface FoundBase {
  poolId: string;
  baseName: string;
  ilvl: number | null;
}

export interface Header {
  side: Side | null;
  tier: number | null;
  fractured: boolean;
  desecrated: boolean;
  crafted: boolean;
  /** Implicit / unique / enchant / corrupted blocks: not crafting mods. */
  skip: boolean;
}
export interface Line {
  /** Lower-cased, numbers as `#`. */
  tpl: string;
  values: number[];
  /** An advanced copy's roll range per value ("25(20-30)"), low first; absent on plain copies. */
  ranges?: [number, number][];
  raw: string;
  group: number;
  head: Header | null;
  fractured: boolean;
  desecrated: boolean;
  crafted: boolean;
}
interface Parsed {
  itemClass: string | null;
  rarity: string | null;
  /** The header section's name lines (rare: name, base; magic: one name holding the base). */
  names: string[];
  ilvl: number | null;
  quality: number;
  /** Jewellery catalyst quality: "Quality (Xoph's Catalyst): +20%" (the Craft tab's text) or the
   *  game's "Quality (Fire Modifiers): +20%" (label unverified), matched to a catalyst by its tag. */
  catalyst: { name: string; quality: number } | null;
  /** "Can have 1 additional Crafted Modifier" (Astrid's Creativity's rune line). */
  astrid: boolean;
  corrupted: boolean;
  sanctified: boolean;
  fracturedItem: boolean;
  lines: Line[];
  /** Unrevealed desecrated mods: the game writes each as a line "Desecrated Prefix" / "Desecrated Suffix"
   *  (Exiled Exchange's VEILED_PREFIX / _SUFFIX, as trade/item.rs reads them; not yet confirmed in a game copy). */
  unrevealed: Side[];
}

const SEP = /^-{4,}$/;
const NUM = /\d+(?:\.\d+)?/g;
// "25(20-30)" → "25" (advanced copies; also "(50-46)" for reduced mods); "— Unscalable Value".
const ADV_RANGE = /(\d+(?:\.\d+)?)\((-?\d+(?:\.\d+)?)-(-?\d+(?:\.\d+)?)\)/g;
const MARKERS = /\s*\((implicit|enchant|rune|added rune|fractured|desecrated|crafted|augmented)\)\s*$/i;
const LABEL = /^[A-Za-z' ]{2,40}: \S/;

export const template = (s: string) => s.replace(NUM, "#").replace(/\s+/g, " ").trim().toLowerCase();

/** The game's item text (Ctrl+C or Ctrl+Alt+C) split into header, properties and mod lines. */
export function parseItemText(text: string): Parsed {
  return parse(text);
}

function parse(text: string): Parsed {
  const sections: string[][] = [];
  let cur: string[] = [];
  for (const raw of text.replace(/\r/g, "").split("\n")) {
    const l = raw.trim();
    if (SEP.test(l)) {
      if (cur.length) sections.push(cur);
      cur = [];
    } else if (l) cur.push(l);
  }
  if (cur.length) sections.push(cur);
  const p: Parsed = {
    itemClass: null,
    rarity: null,
    names: [],
    ilvl: null,
    quality: 0,
    catalyst: null,
    astrid: false,
    corrupted: false,
    sanctified: false,
    fracturedItem: false,
    lines: [],
    unrevealed: [],
  };
  let group = 0;
  sections.forEach((sec, si) => {
    let head: Header | null = null;
    let inMods = false;
    for (const l of sec) {
      let m: RegExpExecArray | null;
      if ((m = /^Item Class: (.+)$/.exec(l))) p.itemClass = m[1].trim();
      else if ((m = /^Rarity: (.+)$/.exec(l))) p.rarity = m[1].trim();
      else if (si === 0) {
        if (l !== "Crafted Item") p.names.push(l);
      } else if ((m = /^Item Level: (\d+)/.exec(l))) p.ilvl = Number(m[1]);
      else if ((m = /^Quality: \+?(\d+)%/.exec(l))) p.quality = Number(m[1]);
      else if ((m = /^Quality \((.+?)\): \+?(\d+)%/.exec(l))) {
        const label = m[1].replace(/ (Catalyst|Modifiers?)$/i, "").toLowerCase();
        const name = Object.keys(CATALYSTS).find((c) => c.toLowerCase() === label || CATALYSTS[c].includes(label));
        if (name) p.catalyst = { name, quality: Number(m[2]) };
      } else if (/^Can have 1 additional Crafted Modifier/i.test(l)) p.astrid = true;
      else if (l === "Corrupted") p.corrupted = true;
      else if (l === "Sanctified") p.sanctified = true;
      else if (l === "Fractured Item") p.fracturedItem = true;
      else if ((m = /^Desecrated (Prefix|Suffix)$/i.exec(l))) p.unrevealed.push(m[1].toLowerCase() as Side);
      else if (l.startsWith("{")) {
        // { Fractured Prefix Modifier "Healthy" (Tier: 5) — Life }
        const kind = /^\{\s*(.*?)\s*Modifier\b/i.exec(l)?.[1].toLowerCase() ?? "";
        const tier = /\(Tier:\s*(\d+)\)/i.exec(l);
        const side: Side | null = /\bprefix\b/.test(kind) ? "prefix" : /\bsuffix\b/.test(kind) ? "suffix" : null;
        head = {
          side,
          tier: tier ? Number(tier[1]) : null,
          fractured: /fractured/.test(kind),
          desecrated: /desecrated/.test(kind),
          crafted: /crafted/.test(kind),
          skip: !side,
        };
        group++;
        inMods = true;
      } else if (LABEL.test(l) && !inMods) continue;
      else {
        const mk = MARKERS.exec(l);
        const marker = mk?.[1].toLowerCase() ?? "";
        if (["implicit", "enchant", "rune", "added rune", "augmented"].includes(marker)) continue;
        if (head?.skip) continue;
        let s = l.replace(MARKERS, "").replace(/\s*—\s*Unscalable Value\s*$/i, "");
        const ranges = [...s.matchAll(ADV_RANGE)].map(
          (m) => [Number(m[2]), Number(m[3])].sort((a, b) => a - b) as [number, number],
        );
        s = s.replace(ADV_RANGE, "$1");
        const values = (s.match(NUM) ?? []).map(Number);
        if (!values.length && !head) continue; // flavour text and the like
        if (!head) group++;
        p.lines.push({
          tpl: template(s),
          values,
          ...(ranges.length ? { ranges } : {}),
          raw: l,
          group,
          head,
          fractured: marker === "fractured" || !!head?.fractured,
          desecrated: marker === "desecrated" || !!head?.desecrated,
          crafted: marker === "crafted" || !!head?.crafted,
        });
      }
    }
  });
  return p;
}

/** The pool and base type a pasted item belongs to (by its base type name; the item class breaks ties). */
export function findBase(text: string, groups: BaseGroup[]): FoundBase | { error: string } {
  const p = parse(text);
  if (!p.rarity || !p.names.length)
    return { error: "That doesn't look like an item (copy it in game with Ctrl+Alt+C, or the Craft tab's text)." };
  if (/unique/i.test(p.rarity)) return { error: "Uniques can't be crafted." };
  const bases = groups.flatMap((g) => g.bases).filter((b) => !p.itemClass || b.item_class === p.itemClass);
  const all = bases.length ? bases : groups.flatMap((g) => g.bases);
  // Rare / normal: a line is the base type; magic: the longest base name inside the name.
  let best: { poolId: string; baseName: string } | null = null;
  for (const b of all)
    for (const it of b.items) {
      const exact = p.names.includes(it.name);
      const inside = p.names.some((n) => n.includes(it.name));
      if (
        (exact || inside) &&
        (!best ||
          (exact && !p.names.includes(best.baseName)) ||
          (exact === p.names.includes(best.baseName) && it.name.length > best.baseName.length))
      )
        best = { poolId: b.id, baseName: it.name };
    }
  if (!best) return { error: `"${p.names[p.names.length - 1]}" isn't a base type in the crafting data.` };
  return { ...best, ilvl: p.ilvl };
}

export interface ReadItem {
  item: Item;
  /** Lines no mod in the pool reads as (left off the item). */
  unmatched: string[];
  notes: string[];
}

type Src = { m: PoolMod; essence?: string; desecrated?: boolean };

const inRange = (m: PoolMod, vs: number[]) =>
  m.ranges.length === vs.length &&
  m.ranges.every(([a, b], i) => vs[i] >= Math.min(a, b) - 1e-9 && vs[i] <= Math.max(a, b) + 1e-9);
/** How far the values sit outside a tier's ranges (0 = inside). */
const miss = (m: PoolMod, vs: number[]) =>
  m.ranges.reduce((s, [a, b], i) => {
    const v = vs[i] ?? 0;
    const lo = Math.min(a, b),
      hi = Math.max(a, b);
    return s + (v < lo ? (lo - v) / Math.max(1, hi) : v > hi ? (v - hi) / Math.max(1, hi) : 0);
  }, 0);

/** The pasted item on this pool, as the emulator holds it. */
export function readItem(text: string, pool: Pool, base: BaseItem, ilvlFallback: number): ReadItem | { error: string } {
  const p = parse(text);
  const rarity = /^normal/i.test(p.rarity ?? "")
    ? 0
    : /^magic/i.test(p.rarity ?? "")
      ? 1
      : /^rare/i.test(p.rarity ?? "")
        ? 2
        : null;
  if (rarity == null) return { error: `Rarity "${p.rarity ?? "?"}" can't be crafted here.` };
  const notes: string[] = [];
  const ilvl = p.ilvl ?? ilvlFallback;
  if (p.ilvl == null) notes.push(`No item level in the text: taken as ${ilvl}.`);
  const tplOf = new Map<PoolMod, string[]>();
  const lines = (m: PoolMod) => tplOf.get(m) ?? (tplOf.set(m, splitLines(m.text).map(template)), tplOf.get(m)!);
  const normal: Src[] = pool.mods.filter((m) => m.affix === "prefix" || m.affix === "suffix").map((m) => ({ m }));
  const ess: Src[] = pool.essences
    .filter((e) => e.m.affix === "prefix" || e.m.affix === "suffix")
    .map((e) => ({ m: e.m, essence: e.essence }));
  const des: Src[] = pool.desecrated.map((m) => ({ m, desecrated: true }));
  const order = (l: Line) => (l.desecrated ? [des, normal, ess] : l.crafted ? [ess, normal, des] : [normal, ess, des]);

  // Catalyst quality on jewellery raises matching mods' values in the game's text (rounded down: +3 shows as
  // +4 at 34%). A value no tier holds is read back through it; one a tier holds as shown is kept (the
  // emulator's own text writes values unraised).
  const itemClass = newItem(pool, base, ilvl, mulberry32(1)).itemClass;
  const cmult = (m: PoolMod) => (p.catalyst ? catalystMult({ itemClass, catalyst: p.catalyst } as Item, m) : 1);
  const fit = (m: PoolMod, vs: number[]) => {
    const k = cmult(m);
    if (k === 1 || miss(m, vs) === 0) return vs;
    const back = vs.map((x) => {
      const b = Math.ceil(x / k - 1e-9);
      return Math.floor(b * k + 1e-9) === x ? b : x / k;
    });
    return miss(m, back) < miss(m, vs) ? back : vs;
  };
  const used = new Set<number>();
  const mods: ItemMod[] = [];
  const linesOf = new Map<ItemMod, Line[]>();
  const add = (src: Src, ls: Line[]) => {
    const m = src.m;
    const vs = fit(
      m,
      ls.flatMap((l) => l.values),
    );
    const fixed = inRange(m, vs) ? undefined : vs.slice(0, m.ranges.length);
    const rolls = m.ranges.map(([a, b], i) => {
      const lo = Math.min(a, b),
        hi = Math.max(a, b);
      return hi > lo ? Math.min(0.999999, Math.max(0, ((vs[i] ?? lo) - lo) / (hi - lo + 1e-9))) : 0;
    });
    const fr = ls.some((l) => l.fractured) || (p.fracturedItem && ls.some((l) => l.head?.fractured));
    const im: ItemMod = {
      ...(m.adds?.length ? { adds: m.adds } : {}),
      id: m.id,
      text: m.text,
      affix: m.affix as Side,
      families: m.families,
      tags: m.tags,
      level: m.level,
      tier: m.tier,
      ranges: m.ranges,
      rolls,
      ...(fixed ? { fixed } : {}),
      ...(fr ? { fractured: true } : {}),
      // A bone's revealed mod may be a normal one: the marker says it's desecrated.
      ...(src.desecrated || ls.some((l) => l.desecrated) ? { desecrated: true } : {}),
      ...(src.essence ? { essence: src.essence, crafted: true } : {}),
    };
    mods.push(im);
    linesOf.set(im, ls);
    return im;
  };
  // The best tier among candidates whose lines are exactly these: header side / tier first, then
  // values in range, then the nearest; a tier the item level allows before one it doesn't.
  const pick = (cands: Src[], ls: Line[], head: Header | null): Src | null => {
    const tpls = ls.map((l) => l.tpl);
    const vs = ls.flatMap((l) => l.values);
    const ok = cands.filter((s) => {
      const t = lines(s.m);
      return t.length === tpls.length && t.every((x, i) => x === tpls[i]) && (!head?.side || s.m.affix === head.side);
    });
    if (!ok.length) return null;
    // Values first (the tier numbers of an older patch or another source can be off by one), the
    // header's tier where ranges overlap.
    const score = (s: Src) =>
      miss(s.m, fit(s.m, vs)) * 100 +
      (head?.tier != null && s.m.tier !== head.tier ? 1 : 0) +
      (s.m.level > ilvl ? 5 : 0);
    const best = ok.reduce((a, b) => (score(b) < score(a) ? b : a));
    const fits = ok.filter((x) => miss(x.m, fit(x.m, vs)) === 0 && x.m.level <= ilvl);
    if (!head && fits.length > 1)
      notes.push(
        `"${ls.map((l) => l.raw).join(" / ")}" fits ${fits.map((x) => `${x.m.affix} T${x.m.tier}`).join(" or ")}: check the reading below.`,
      );
    if (head?.tier != null && best.m.tier !== head.tier)
      notes.push(
        `"${ls.map((l) => l.raw).join(" / ")}" says tier ${head.tier}; poe2db's ranges put it at tier ${best.m.tier}.`,
      );
    // A value no tier's range holds (catalyst-raised, sanctified, another patch's numbers): the nearest
    // tier is taken, and a note says so.
    if (miss(best.m, fit(best.m, vs)) > 0 && !p.sanctified)
      notes.push(
        `"${ls.map((l) => l.raw).join(" / ")}" is outside every tier's range: read as the nearest, T${best.m.tier}.`,
      );
    return best;
  };
  const take = (ls: Line[]) => {
    for (const cands of order(ls[0])) {
      const s = pick(cands, ls, ls[0].head);
      if (s) {
        add(s, ls);
        return true;
      }
    }
    return false;
  };
  // Advanced blocks: a header's lines are one mod.
  const groups = new Map<number, Line[]>();
  for (const l of p.lines) if (l.head) (groups.get(l.group) ?? groups.set(l.group, []).get(l.group)!).push(l);
  for (const ls of groups.values()) {
    const idx = ls.map((l) => p.lines.indexOf(l));
    if (take(ls)) idx.forEach((i) => used.add(i));
  }
  // Plain lines: hybrids whose every line is here and in range, then single lines.
  const free = () => p.lines.map((l, i) => ({ l, i })).filter(({ l, i }) => !l.head && !used.has(i));
  if (free().length) {
    const hybrids = [...normal, ...ess, ...des].filter((s) => lines(s.m).length > 1);
    for (const s of hybrids) {
      // Any choice of free lines, one per line of the hybrid, all in range and flagged alike.
      const f = free();
      const per = lines(s.m).map((t) => f.filter((x) => x.l.tpl === t));
      if (per.some((c) => !c.length)) continue;
      let found: { l: Line; i: number }[] | null = null;
      const walk = (j: number, acc: { l: Line; i: number }[]) => {
        if (found) return;
        if (j === per.length) {
          const ls = acc.map((x) => x.l);
          const same = ls.every(
            (l) => l.fractured === ls[0].fractured && l.desecrated === ls[0].desecrated && l.crafted === ls[0].crafted,
          );
          if (
            same &&
            inRange(
              s.m,
              fit(
                s.m,
                ls.flatMap((l) => l.values),
              ),
            )
          )
            found = acc;
          return;
        }
        for (const x of per[j]) if (!acc.some((y) => y.i === x.i)) walk(j + 1, [...acc, x]);
      };
      walk(0, []);
      if (!found) continue;
      const hit = found as { l: Line; i: number }[];
      // Those lines may as well be pure mods: plain text can't show where a mod ends.
      if (
        hit.every((h) =>
          [...normal, ...ess, ...des].some(
            (x) => lines(x.m).length === 1 && lines(x.m)[0] === h.l.tpl && inRange(x.m, h.l.values),
          ),
        )
      )
        notes.push(
          `"${hit.map((h) => h.l.raw).join(" / ")}" read as one hybrid mod; they could be ${hit.length} separate mods (Ctrl+Alt+C shows which).`,
        );
      add(
        s,
        hit.map((h) => h.l),
      );
      hit.forEach((h) => used.add(h.i));
    }
    for (const { l, i } of free()) if (take([l])) used.add(i);
    if (p.lines.some((l) => !l.head))
      notes.push(
        "Plain Ctrl+C text: sides and tiers are read from the values (Ctrl+Alt+C in game gives them exactly).",
      );
  }
  const unmatched = p.lines.filter((_, i) => !used.has(i)).map((l) => l.raw);
  // Plain text: a mod that rolls on both sides (rings' rarity) goes where there's room. The room is the
  // base's ("±N allowed" on Absent / Penumbra … bases, liquids' "allowed" mods) and crafted mods take
  // a slot too (not just max_affix / 2).
  const probe = newItem(pool, base, ilvl, mulberry32(1));
  probe.rarity = rarity;
  const cap = (x: Side) => limit({ ...probe, mods }, x);
  for (const side of ["prefix", "suffix"] as const) {
    const other: Side = side === "prefix" ? "suffix" : "prefix";
    const n = (x: Side) => mods.filter((m) => m.affix === x).length;
    for (const m of [...mods]) {
      if (n(side) <= cap(side) || n(other) >= cap(other) || m.affix !== side || m.crafted) continue;
      const ls = linesOf.get(m)!;
      if (ls.some((l) => l.head)) continue;
      const alt = pick(normal, ls, {
        side: other,
        tier: null,
        fractured: false,
        desecrated: false,
        crafted: false,
        skip: false,
      });
      if (
        !alt ||
        miss(
          alt.m,
          fit(
            alt.m,
            ls.flatMap((l) => l.values),
          ),
        ) > 0
      )
        continue;
      mods.splice(mods.indexOf(m), 1);
      const im = add(alt, ls);
      if (m.desecrated) im.desecrated = true;
    }
  }

  // The skill it grants (Absent Amulets and the like: one of a list; an implicit, so not a crafting mod).
  const grantedLine = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.startsWith("Grants Skill:"));
  const granted = grantedLine ? grantedOf(base, grantedLine) : null;
  if (grantedLine && !granted && grantedSkills(base).length)
    notes.push(`"${grantedLine}" isn't one of the skills a ${base.name} grants.`);
  // Each takes a slot; its level (the bone's floor) isn't in the text.
  for (const side of p.unrevealed) mods.push(unrevealedOf(side, 0));
  const item = newItem(pool, base, ilvl, mulberry32(1), granted);
  item.rarity = rarity;
  item.mods = [...mods.filter((m) => m.affix === "prefix"), ...mods.filter((m) => m.affix === "suffix")];
  if (p.quality) item.quality = p.quality;
  if (p.catalyst && ["Rings", "Amulets"].includes(item.itemClass)) item.catalyst = p.catalyst;
  if (p.astrid) item.craftedLimit = 2;
  if (p.corrupted) item.corrupted = true;
  if (p.sanctified) item.sanctified = true;
  // "Allocates X (enchant)" lines, kept when the pool knows the notable: a Twisted / Distorted Amulet's
  // own notables first (it drops with `baseNotables`), then an anointment.
  const allocLines = pool.anoints?.length
    ? text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => /^Allocates /.test(l))
    : [];
  const known: string[] = [];
  for (const l of allocLines) {
    const a = anointOf(pool, l);
    if (a) known.push(a);
    else notes.push(`"${l.replace(/\s*\(enchant\)\s*$/i, "")}" isn't an anointment in the data.`);
  }
  const nb = baseNotables(base);
  if (nb) {
    if (known.length >= nb) item.notables = known.slice(0, nb);
    else if (known.length)
      (notes.push(`A ${base.name} drops with ${nb} notables; the text has ${known.length}: the rest are random here.`),
        (item.notables = [...known, ...(item.notables ?? []).filter((n) => !known.includes(n))].slice(0, nb)));
  }
  const anoint = known[nb] ?? (nb ? undefined : known[0]);
  if (anoint) item.anoint = anoint;
  for (const side of ["prefix", "suffix"] as const) {
    const n = item.mods.filter((m) => m.affix === side).length;
    const c = limit(item, side);
    if (n > c)
      notes.push(`More ${side}es (${n}) than this ${["normal", "magic", "rare"][rarity]} ${base.name} holds (${c}).`);
  }
  return { item, unmatched, notes };
}

/** The wanted item's mods as targets, each at its own tier or better (at most 6). */
export function targetsOf(item: Item): Target[] {
  const out: Target[] = [];
  for (const m of item.mods) {
    if (m.unrevealed || out.some((t) => t.text === m.text && t.affix === m.affix)) continue;
    out.push({ text: m.text, affix: m.affix, maxTier: m.tier });
  }
  return out.slice(0, 6);
}
