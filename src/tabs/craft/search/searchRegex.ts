/**
 * Search strings for the game's search box (stash, vendor, inventory, map device): pick the lines you
 * want (each optionally with a minimum), want all or any of them, and lines to avoid; get the
 * shortest string whose every fragment is checked against **every line the items can show**
 * (`universe`: poe2db's gear / waystone / tablet lines, mod and base names, property lines), so
 * nothing else lights up.
 *
 * The box's syntax (third-party guides, not GGG): quoted blocks separated by a space must all match; "|" is or
 * inside a block; a block starting with "!" must not match; ".", "[3-9]", "( )", "\" work; matching
 * ignores case ("i.+ty:" finds "Item Rarity:"). 0.5.0 raised the limit to 250 characters
 * (a summary of the patch notes; a forum reply agrees) and made the search match the
 * advanced (Ctrl+Alt) text (same summary, not seen verbatim), which is why mod names and the
 * advanced headers are in the universe. `\d` isn't in any guide's examples: unverified.
 *
 * Model: a line is a template with `#` per number. A fragment without `#` matches a line iff it's
 * a substring of the template (digits can't be in it, so it can't reach into a number). A fragment
 * with `#` is a substring too, `#` standing for the number (`\d+`, or a "≥ N" pattern). Numbers are
 * whole: thresholds are only offered on lines whose values are integers.
 */

export interface Want {
  /** Line template, `#` per number ("#% increased Rarity of Items found in this Area"). */
  text: string;
  /** At least this value on the line's `#` (lines with one `#` only). */
  min?: number;
  /** Highest value the line shows (sets how many digits a "≥" pattern needs); default 999. */
  max?: number;
}

export interface Spec {
  /** Every one of these (one block each). */
  all: Want[];
  /** Each group needs one of its lines (one block per group: "any skill level", "movement speed"). */
  groups?: { label: string; wants: Want[] }[];
  /** At least one of these (one block). */
  any: Want[];
  /** None of these (one "!" block). */
  none: string[];
  /**
   * Every tiered mod at this tier or better (1 = best): a "!" block on the advanced header's
   * "(Tier: N)" above it, plus, when nothing else is wanted, a block needing a tiered mod at all (else
   * every item without one, currency included, lights up).
   */
  maxTier?: number | null;
}

export interface Block {
  /** The block as typed, quotes included. */
  text: string;
  kind: "all" | "any" | "none";
  /** A group's name (Spec.groups). */
  label?: string;
  /** The wanted / avoided lines it stands for. */
  lines: string[];
  /** Other lines it also matches (no fragment tells them apart). */
  alsoMatches: string[];
  /** A tier block (Spec.maxTier): its header lines match above this tier only (0: at any tier). */
  tierMax?: number;
}

export interface Built {
  string: string;
  blocks: Block[];
  problems: string[];
}

/** Characters with a meaning in a regex (escaped with "\"), and the quote that ends a block. */
const SPECIAL = new Set([..."\\.+*?()[]{}|^$"]);
const FORBIDDEN = new Set(['"']);

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

/** A fragment as typed: special characters escaped, `#` → `num`. */
function render(frag: string, num = "\\d+"): string {
  let out = "";
  for (const c of frag) out += c === "#" ? num : SPECIAL.has(c) ? "\\" + c : c;
  return out;
}

/** Does fragment `f` (template text, `#` = a number) occur in line `u` (template)? In game every `#`
 *  is a number, so a digit run or `#` in the fragment can meet a `#` or digits in the line ("4" for
 *  "…retain 40% of Glory" isn't unique: every rolled number holding a 4 matches it). Errs
 *  toward matching (a number token meets any number), which only makes a fragment look less unique. */
const NUM_TOKEN = /[0-9#]+/;
const occursRe = new Map<string, RegExp>();
function occurs(f: string, u: string): boolean {
  if (!NUM_TOKEN.test(f)) return u.includes(f);
  let re = occursRe.get(f);
  if (!re) {
    const src = f
      .split(/([0-9#]+)/)
      .map((part, i) => (i % 2 ? "[0-9#]+" : [...part].map((c) => (SPECIAL.has(c) ? "\\" + c : c)).join("")))
      .join("");
    occursRe.set(f, (re = new RegExp(src)));
  }
  return re.test(u);
}

/** "[a-b]" for digits, "\d" for 0–9, "a" for a single digit. */
function cls(a: number, b: number): string {
  if (a === b) return String(a);
  if (a === 0 && b === 9) return "\\d";
  return `[${a}-${b}]`;
}
const digits = (n: number) => (n <= 0 ? "" : n === 1 ? "\\d" : n === 2 ? "\\d\\d" : `\\d{${n}}`);

/** Same-length alternatives for numbers ≥ s (digit string, no leading zero). */
function geSame(s: string): string[] {
  if (s.length > 1 && s.endsWith("0")) return geSame(s.slice(0, -1)).map((a) => a + "\\d");
  const out: string[] = [];
  for (let i = 0; i < s.length; i++) {
    const d = Number(s[i]);
    const rest = s.length - 1 - i;
    if (rest === 0) out.push(s.slice(0, i) + cls(d, 9));
    else if (d < 9) out.push(s.slice(0, i) + cls(d + 1, 9) + digits(rest));
  }
  return out;
}

/**
 * A pattern matching a whole number ≥ n (as it appears in the text, maybe inside a longer number:
 * any digit run containing a match is itself ≥ n, so no left boundary is needed), for values up to
 * `max`. Without a context character after it, "≥ 42" also matches the "42" of "425", which is ≥ 42
 * too, so the pattern stays correct on either side.
 */
export function numAtLeast(n: number, max = 999): string {
  n = Math.max(0, Math.ceil(n));
  if (n <= 0) return "\\d+";
  const s = String(n);
  const top = String(Math.max(n, Math.floor(max)));
  const maxLen = top.length;
  let alts = geSame(s);
  // No longer number possible: a leading "[a-9]" stops at the maximum's first digit.
  if (maxLen === s.length) {
    const m = Number(top[0]);
    // A leading class starting above it can't happen at all: dropped (capping it would give "[2-1]", an
    // invalid regex, e.g. numAtLeast(105, 179)).
    alts = alts
      .filter((a) => !(/^\[(\d)-9\]/.test(a) && Number(a[1]) > m))
      .map((a) => a.replace(/^\[(\d)-9\]/, (_, x) => cls(Number(x), m)))
      .filter((a) => !/^\d/.test(a) || Number(a[0]) <= m);
  }
  if (maxLen > s.length) alts.push(maxLen === s.length + 1 ? digits(s.length + 1) : `\\d{${s.length + 1},${maxLen}}`);
  return alts.length === 1 ? alts[0] : `(${alts.join("|")})`;
}

/** Every substring of `t` (length ≥ 1) without a forbidden character, shortest first. */
function substrings(t: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (let len = 1; len <= t.length; len++)
    for (let i = 0; i + len <= t.length; i++) {
      const f = t.slice(i, i + len);
      if (f.trim() !== f || seen.has(f) || [...f].some((c) => FORBIDDEN.has(c))) continue;
      seen.add(f);
      out.push(f);
    }
  return out;
}

const cost = (f: string) => render(f).length;

export interface Universe {
  /** Normalised templates, deduplicated. */
  lines: string[];
  /** Each normalised line as first written (for display). */
  shown?: Map<string, string>;
}

export function universe(lines: Iterable<string>): Universe {
  const shown = new Map<string, string>();
  for (const l of lines) {
    const n = norm(l);
    if (n && !shown.has(n)) shown.set(n, l.trim());
  }
  return { lines: [...shown.keys()], shown };
}

/** Every line of `u` a fragment matches, cached per universe. A line holding `f` holds its prefix and suffix one
 *  character shorter too (a number token included), so a cached one of those narrows the scan: fragments are tried
 *  shortest first, and a mixed tab's 4,400 lines would take seconds scanning the whole universe. */
const hitCache = new WeakMap<Universe, Map<string, string[]>>();
function hits(f: string, u: Universe): string[] {
  let c = hitCache.get(u);
  if (!c) hitCache.set(u, (c = new Map()));
  let h = c.get(f);
  if (h) return h;
  const from = (f.length > 1 && (c.get(f.slice(0, -1)) ?? c.get(f.slice(1)))) || u.lines;
  h = from.filter((l) => occurs(f, l));
  if (c.size > 200_000) c.clear();
  c.set(f, h);
  return h;
}

/** The lines (other than `self`) a fragment matches. */
function others(f: string, u: Universe, self: Set<string>): string[] {
  return hits(f, u).filter((l) => !self.has(l));
}

interface Frag {
  text: string;
  alsoMatches: string[];
}

/**
 * The cheapest fragment of `line` matching no line outside `allowed`; if every fragment matches
 * something else, the one matching the fewest (its `alsoMatches` say what).
 */
function uniqueFrag(line: string, u: Universe, allowed: Set<string>): Frag {
  let best: Frag | null = null;
  let bestCost = Infinity;
  for (const f of substrings(line)) {
    if (f === "#") continue;
    const c = cost(f);
    if (best && best.alsoMatches.length === 0 && c >= bestCost) continue;
    const o = others(f, u, allowed);
    if (!best || o.length < best.alsoMatches.length || (o.length === best.alsoMatches.length && c < bestCost)) {
      best = { text: f, alsoMatches: o };
      bestCost = c;
    }
  }
  return best ?? { text: line, alsoMatches: [] };
}

/**
 * A fragment of `line` around its `#` with `≥ min`: the cheapest substring containing the `#` (the
 * pattern for the number in its place) that matches no line outside `allowed`.
 */
function thresholdFrag(
  line: string,
  min: number,
  max: number,
  u: Universe,
  allowed: Set<string>,
  fromHash = false,
): { text: string; alsoMatches: string[]; rest: string } {
  const at = line.indexOf("#");
  const num = numAtLeast(min, max);
  let best: { text: string; alsoMatches: string[]; c: number; rest: string } | null = null;
  for (let i = fromHash ? at : 0; i <= at; i++)
    for (let j = at + 1; j <= line.length; j++) {
      const f = line.slice(i, j);
      if ([...f].some((c) => FORBIDDEN.has(c)) || f.trim() !== f) continue;
      const c = render(f, num).length;
      if (best && best.alsoMatches.length === 0 && c >= best.c) continue;
      const o = others(f, u, allowed);
      if (!best || o.length < best.alsoMatches.length || (o.length === best.alsoMatches.length && c < best.c))
        best = { text: render(f, num), alsoMatches: o, c, rest: f.slice(at - i + 1) };
    }
  return best ?? { text: render(line, num), alsoMatches: [], rest: line.slice(at + 1) };
}

/**
 * "Any of" wants sharing one "≥" pattern: each as its own fragment, or the pattern once with the
 * text after the number as alternatives ("[3-6]\d% to (fire|cold|lightning) r"), whichever is shorter.
 */
function numberedParts(ws: Want[], u: Universe, plain: Set<string>): { parts: string[]; also: string[] } {
  const parts: string[] = [];
  const also: string[] = [];
  const byNum = new Map<string, Want[]>();
  for (const w of ws) {
    const k = numAtLeast(w.min!, w.max ?? 999);
    byNum.set(k, [...(byNum.get(k) ?? []), w]);
  }
  for (const [num, group] of byNum) {
    // Its own fragment may also meet the plain wants and the wants sharing its "≥" (same threshold),
    // never another numbered want's line (that would show it below its own minimum).
    const allowed = new Set([...plain, ...group.map((w) => norm(w.text))]);
    const free = group.map((w) => thresholdFrag(norm(w.text), w.min!, w.max ?? 999, u, allowed));
    const separate = free.map((f) => f.text);
    let pick = separate;
    let pickAlso = free.flatMap((f) => f.alsoMatches);
    if (group.length > 1) {
      const anchored = group.map((w) => thresholdFrag(norm(w.text), w.min!, w.max ?? 999, u, allowed, true));
      const rests = anchored.map((f) => f.rest);
      let lcp = rests[0];
      for (const r of rests) while (!r.startsWith(lcp)) lcp = lcp.slice(0, -1);
      // Tails after the shared text: deduplicated, and one another tail starts with dropped (the
      // shorter matches wherever the longer does); none at all when the shared text alone is unique.
      const raw = [...new Set(rests.map((r) => r.slice(lcp.length)))];
      const tails = raw.filter((t) => !raw.some((o) => o !== t && t.startsWith(o)));
      const bare = tails.some((t) => !t) || others("#" + lcp.replace(/\s+$/, ""), u, allowed).length === 0;
      const merged = bare
        ? num + render(lcp.replace(/\s+$/, ""))
        : tails.length === 1
          ? num + render(lcp + tails[0])
          : `${num}${render(lcp)}(${tails.map((t) => render(t)).join("|")})`;
      // The lines each form finds that it shouldn't, played on numbers as `verify` does: on length
      // alone the merged form can win while finding more (any elemental resistance ≥ 30 also taking
      // "-35% to all elemental resistances"). Fewer wrong lines first, then shorter.
      const wrongOf = (pattern: string) => {
        const re = new RegExp(pattern, "i");
        return u.lines.filter(
          (l) => !allowed.has(l) && (l.includes("#") ? [1, 9, 42, 99, 250, 999] : [0]).some((v) => re.test(fill(l, v))),
        );
      };
      const wm = wrongOf(merged).length;
      const ws = new Set(separate.flatMap((f) => wrongOf(f))).size;
      if (wm < ws || (wm === ws && merged.length < separate.join("|").length))
        ((pick = [merged]), (pickAlso = anchored.flatMap((f) => f.alsoMatches)));
    }
    parts.push(...pick);
    also.push(...pickAlso);
  }
  return { parts, also };
}

/**
 * Fragments covering every line of `set`, none matching a line outside it (greedy set cover:
 * the fragment covering the most uncovered lines per character first). Lines no clean fragment
 * covers get their least-overlapping one.
 */
function cover(set: string[], u: Universe): { frags: string[]; alsoMatches: string[] } {
  const allowed = new Set(set);
  const clean = new Map<string, Set<string>>();
  for (const l of set) {
    // Shortest first: a fragment holding a clean one is clean too but covers no more for more characters, so the
    // greedy pick below never takes it; skipped unchecked (each check scans the whole universe).
    const mine: string[] = [];
    for (const f of substrings(l)) {
      if (f === "#" || clean.has(f)) continue;
      if (mine.some((c) => f.includes(c))) continue;
      if (hits(f, u).some((x) => !allowed.has(x))) continue;
      mine.push(f);
      clean.set(f, new Set(set.filter((x) => occurs(f, x))));
    }
  }
  const left = new Set(set);
  const frags: string[] = [];
  const also = new Set<string>();
  while (left.size) {
    let pick: string | null = null;
    let score = 0;
    for (const [f, cov] of clean) {
      let n = 0;
      for (const l of cov) if (left.has(l)) n++;
      const s = n / cost(f);
      if (n && (s > score || (s === score && pick !== null && cost(f) < cost(pick)))) ((pick = f), (score = s));
    }
    if (pick === null) {
      // Nothing clean covers the next line: take its least-overlapping fragment.
      const l = [...left][0];
      const f = uniqueFrag(l, u, allowed);
      frags.push(render(f.text));
      f.alsoMatches.forEach((x) => also.add(x));
      left.delete(l);
      continue;
    }
    frags.push(render(pick));
    for (const l of clean.get(pick)!) left.delete(l);
  }
  return { frags, alsoMatches: [...also] };
}

/** The advanced headers' tier lines as the universe holds them (src/searchKinds.ts ITEM_TEXT_LINES). */
const TIER_HEADERS = ["{ prefix modifier (tier: #) }", "{ suffix modifier (tier: #) }"];

/** A numbered want: its one-`#` line with an integer minimum. */
const hasMin = (w: Want) => w.min != null && (w.text.match(/#/g) ?? []).length === 1;

export function build(spec: Spec, u: Universe): Built {
  const blocks: Block[] = [];
  const problems: string[] = [];
  const quote = (body: string) => `"${body}"`;

  for (const w of spec.all) {
    const line = norm(w.text);
    const self = new Set([line]);
    if (hasMin(w)) {
      const f = thresholdFrag(line, w.min!, w.max ?? 999, u, self);
      blocks.push({ text: quote(f.text), kind: "all", lines: [w.text], alsoMatches: f.alsoMatches });
    } else {
      const f = uniqueFrag(line, u, self);
      blocks.push({ text: quote(render(f.text)), kind: "all", lines: [w.text], alsoMatches: f.alsoMatches });
    }
  }

  // One block matching any of `ws` and nothing else.
  const anyBlock = (ws: Want[]) => {
    const plain = ws.filter((w) => !hasMin(w)).map((w) => norm(w.text));
    const numbered = ws.filter(hasMin);
    const parts: string[] = [];
    const also = new Set<string>();
    if (plain.length) {
      // The numbered wants' lines count as other lines here (a plain fragment matching one would find
      // it at any number, dropping its "≥").
      const c = cover(plain, u);
      parts.push(...c.frags);
      c.alsoMatches.forEach((x) => also.add(x));
    }
    const n = numberedParts(numbered, u, new Set(plain));
    parts.push(...n.parts);
    n.also.forEach((x) => also.add(x));
    return { text: quote(parts.join("|")), alsoMatches: [...also] };
  };
  for (const g of spec.groups ?? [])
    if (g.wants.length)
      blocks.push({ ...anyBlock(g.wants), kind: "all", label: g.label, lines: g.wants.map((w) => w.text) });
  if (spec.any.length) blocks.push({ ...anyBlock(spec.any), kind: "any", lines: spec.any.map((w) => w.text) });

  if (spec.none.length) {
    const c = cover(spec.none.map(norm), u);
    blocks.push({ text: quote("!" + c.frags.join("|")), kind: "none", lines: spec.none, alsoMatches: c.alsoMatches });
  }

  if (spec.maxTier != null && spec.maxTier >= 1) {
    // The real header is `{ Prefix Modifier "Name" (Tier: 2) — Tags }`: only "(tier: N" is contiguous
    // text in it (the universe's header lines leave the name and tags out), and the "(" keeps
    // "Waystone Tier: N" out. The number is the whole tier: "(tier: " is its left edge.
    const t = Math.floor(spec.maxTier);
    const headers = TIER_HEADERS.filter((h) => u.lines.includes(h));
    if (!blocks.some((b) => b.kind !== "none"))
      blocks.push({
        text: quote(render("(tier: ")),
        kind: "all",
        label: "a mod with a tier",
        lines: headers,
        alsoMatches: [],
        tierMax: 0,
      });
    blocks.push({
      text: quote("!" + render("(tier: ") + numAtLeast(t + 1, 99)),
      kind: "none",
      label: `a mod worse than tier ${t}`,
      lines: headers,
      alsoMatches: [],
      tierMax: t,
    });
  }

  for (const b of blocks)
    if (b.alsoMatches.length)
      problems.push(
        `${b.kind === "none" ? "Avoiding" : "Finding"} ${b.label ? `"${b.label}"` : b.lines.length === 1 ? `"${b.lines[0]}"` : "these lines"} also ${b.kind === "none" ? "hides" : "finds"} ${
          b.alsoMatches.length === 1
            ? `"${b.alsoMatches[0]}"`
            : `${b.alsoMatches.length} other lines (${b.alsoMatches
                .slice(0, 3)
                .map((x) => `"${x}"`)
                .join(", ")}${b.alsoMatches.length > 3 ? ", …" : ""})`
        }: no part of it is unique.`,
      );
  return { string: blocks.map((b) => b.text).join(" "), blocks, problems };
}

// ------------------------------------------------------------------ checking

/** A line with its `#`s replaced by `v`. */
export const fill = (t: string, v: number) => t.replace(/#/g, String(v));

/** One block as a JS regex (case-insensitive), and whether it's negated. */
function blockRegex(b: string): { re: RegExp; negate: boolean } {
  let body = b.trim();
  if (body.startsWith('"') && body.endsWith('"')) body = body.slice(1, -1);
  const negate = body.startsWith("!");
  return { re: new RegExp(negate ? body.slice(1) : body, "i"), negate };
}

/**
 * Plays a built string against lines filled with numbers: an item made of `lines` is shown iff
 * every positive block matches one of its lines and no negated block does. Used by the tests and
 * the view's own check.
 */
export function shows(built: Built, lines: string[]): boolean {
  return built.blocks.every((b) => {
    const { re, negate } = blockRegex(b.text);
    const hit = lines.some((l) => re.test(l));
    return negate ? !hit : hit;
  });
}

/**
 * Every universe line, filled with a spread of numbers, against each block: what it should and
 * shouldn't match. Returns the lines a block gets wrong (beyond those it reports as `alsoMatches`).
 */
export function verify(spec: Spec, built: Built, u: Universe): string[] {
  const wrong: string[] = [];
  const samples = [0, 1, 5, 9, 10, 25, 42, 99, 100, 150, 999];
  const wantOf = new Map<string, Want>();
  for (const w of [...spec.all, ...spec.any, ...(spec.groups ?? []).flatMap((g) => g.wants)])
    wantOf.set(norm(w.text), w);
  for (const b of built.blocks) {
    const { re } = blockRegex(b.text);
    const targets = new Set(b.lines.map(norm));
    const also = new Set(b.alsoMatches);
    for (const l of u.lines) {
      const w = wantOf.get(l);
      // A wanted line is tried only up to its own maximum (the pattern's digits stop there).
      const vals =
        w && hasMin(w)
          ? [...samples, w.min! - 1, w.min!, w.min! + 1].filter((v) => v >= 0 && v <= (w.max ?? 999))
          : l.includes("#")
            ? samples
            : [0];
      for (const v of vals) {
        const text = fill(l, v);
        const hit = re.test(text);
        let should = targets.has(l) || also.has(l);
        if (should && b.kind !== "none" && w && hasMin(w) && targets.has(l)) should = v >= w.min!;
        // A tier block: its headers match above its tier only (tiers start at 1).
        if (b.tierMax != null && targets.has(l)) {
          if (v < 1) continue;
          should = v > b.tierMax;
        }
        // A threshold line's other uses (another want's block) can't be judged here.
        if (hit !== should && !(also.has(l) && !targets.has(l)))
          wrong.push(`${b.text} ${hit ? "matches" : "misses"} "${text}"`);
      }
    }
  }
  return wrong;
}

/**
 * The lines a block finds (or, negated, hides): each universe line filled with a few numbers, hit
 * by any of them. What the view lists under "matches", so a family's reach can be read off.
 */
export function matched(block: string, u: Universe): string[] {
  const { re } = blockRegex(block);
  return u.lines
    .filter((l) => (l.includes("#") ? [1, 9, 42, 99, 250, 999] : [0]).some((v) => re.test(fill(l, v))))
    .map((l) => u.shown?.get(l) ?? l);
}
