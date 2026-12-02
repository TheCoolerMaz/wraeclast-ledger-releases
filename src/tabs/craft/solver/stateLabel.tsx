// The solver's item labels ("Rare · maximum Life ✓ · Fire Resistance slot taken · 1 unwanted prefix ·
// 3 unwanted suffixes (1 fractured)", Rust `pattern_label` / `state_label`) read into parts, so the
// tables can show the item's targets in one column and the unwanted mods per side as numbers in two
// more, instead of repeating the same words on every row.

type SideCount = { n: number; note: string | null };
type LabelParts = {
  /** "Rare", "Magic" or "a new base". */
  base: string;
  /** A target at a wanted tier (ok), or its slot held by something else: "too low" (only a lower tier of
   * it can) or "blocked" (another mod can too). */
  targets: { name: string; ok: boolean; note: string | null; status?: "too low" | "blocked" }[];
  /** "At least N of these" groups with a member on the item ("2 of Fire / Cold / Lightning
   * Resistance: 1 ✓"): what they need, their members' names, how many are at a wanted tier. */
  groups: { need: number; name: string; ok: number }[];
  /** Unwanted mods on the prefix side, then the suffix side. */
  sides: [SideCount | null, SideCount | null];
  /** Anything else (quality, Astrid's Creativity). */
  extra: string[];
};

const SIDE = /^(\d+) (?:unwanted|other) (prefix|suffix)(?:es)? ?(?:\((.*)\))?$/;
const TARGET = /^(.*?) (✓|too low|blocked|slot taken)(?: \((.*)\))?$/;
const GROUP = /^(\d+) of (.*): (\d+) ✓$/;

/** Null when the text isn't one of the solver's labels (then show it as it is). */
export function parseLabel(label: string): LabelParts | null {
  if (label === "a new base") return { base: label, targets: [], groups: [], sides: [null, null], extra: [] };
  const parts = label.split(" · ");
  if (parts[0] !== "Rare" && parts[0] !== "Magic") return null;
  const out: LabelParts = { base: parts[0], targets: [], groups: [], sides: [null, null], extra: [] };
  for (const p of parts.slice(1)) {
    const g = GROUP.exec(p);
    if (g) {
      out.groups.push({ need: Number(g[1]), name: g[2], ok: Number(g[3]) });
      continue;
    }
    const s = SIDE.exec(p);
    if (s) {
      out.sides[s[2] === "prefix" ? 0 : 1] = { n: Number(s[1]), note: s[3] ?? null };
      continue;
    }
    const t = TARGET.exec(p);
    if (t) {
      out.targets.push({
        name: t[1],
        ok: t[2] === "✓",
        note: t[3] ?? null,
        ...(t[2] === "✓" ? {} : { status: t[2] === "blocked" ? "blocked" : "too low" }),
      });
      continue;
    }
    out.extra.push(p);
  }
  return out;
}

/** "2 below the lowest wanted; fractured" → "2 below · fractured". */
const shortNote = (n: string) => n.replace(/ below the lowest wanted/g, " below").replace(/; /g, " · ");

/** The item column: rarity, then each target as ✓ (green) or too low / blocked (red), then the rest. */
export function StateItem({ label, parts }: { label: string; parts?: LabelParts | null }) {
  const p = parts === undefined ? parseLabel(label) : parts;
  if (!p) return <span>{label}</span>;
  return (
    <span className="sl-item" title={label}>
      <span className="sl-base">{p.base}</span>
      {p.groups.map((g, i) => (
        <span
          key={"g" + i}
          className={g.ok >= g.need ? "sl-ok" : "sl-group"}
          title={`At least ${g.need} of ${g.name}: ${g.ok} on the item at a wanted tier`}
        >
          {g.ok}/{g.need} of {g.name}
        </span>
      ))}
      {p.targets.map((t, i) => (
        <span key={i} className={t.ok ? "sl-ok" : "sl-blocked"}>
          {t.name} {t.ok ? "✓" : t.status}
          {t.note && <span className="sl-note"> · {t.note}</span>}
        </span>
      ))}
      {p.extra.map((x, i) => (
        <span key={"x" + i} className="sl-extra">
          {x}
        </span>
      ))}
    </span>
  );
}

/** One side's unwanted mods: the count, and under it what the label says about them. */
export function SideCell({ side, word }: { side: SideCount | null; word?: string }) {
  if (!side) return <span className="sl-side muted">–</span>;
  return (
    <span className="sl-side" title={side.note ? `${side.n} (${side.note})` : undefined}>
      <span>
        {side.n}
        {word && <span className="sl-lab"> {word}</span>}
      </span>
      {side.note && <span className="sl-note">{shortNote(side.note)}</span>}
    </span>
  );
}

/** A decision-table line's "if the item is" as three grid cells: the item, unwanted prefixes, unwanted
 * suffixes; `mark` puts ▶ before the item (the guided emulator's own line). */
export function RuleWhen({ when, mark }: { when: string; mark?: boolean }) {
  const p = parseLabel(when);
  const sides = p && p.base !== "a new base";
  return (
    <>
      <span className="cp-rule-when">
        {mark && <b>▶ </b>}
        <StateItem label={when} parts={p} />
      </span>
      {/* one box for both sides: wide tables lay them out as two columns (display: contents), narrow
          cards as a line under the item, "unwanted: 2 prefixes (1 fractured) · 1 suffix", leaving out
          a side with none (styles/solver.css) */}
      <span className={"cp-rule-sides" + (sides && (p.sides[0] || p.sides[1]) ? "" : " none")} title={SIDE_TITLE}>
        {[0, 1].map((i) => {
          const s = sides ? p.sides[i] : null;
          const word = i === 0 ? "prefix" : "suffix";
          return (
            <span key={i} className={"cp-rule-side" + (s ? "" : " sl-none")}>
              {sides ? <SideCell side={s} word={s && s.n !== 1 ? word + "es" : word} /> : null}
            </span>
          );
        })}
      </span>
    </>
  );
}

export const SIDE_TITLE =
  "Mods on that side you don't need. \"below\" = below the lowest wanted mod's level (Whittling takes those first); fractured ones stay until you start over.";

/** What a pattern card needs to place the label's parts: each target's side by its short name (the
 * solver's labels name targets as Rust `short_text` does), and the base's affix limits. */
export type CardCtx = {
  side: Map<string, "prefix" | "suffix">;
  limits: { rare: [number, number]; magic: [number, number] };
  baseName: string;
};
/** The solver's short name for a target's text ("+# to Spirit" → "Spirit"). */
export const shortTarget = (t: string) =>
  t.replace(/^\+/, "").replace(/^#%?/, "").replace(/^ /, "").replace(/^to /, "").replace(/#%/g, "#");

/**
 * A decision-table line as a small item: the base's prefix and suffix slots filled with what the label
 * says (targets at a wanted tier, a target too low or blocked, unwanted mods with what's said
 * about them, fractured marked) and the rest left open. Only what the label says is drawn: which unwanted
 * mods they are isn't known (any will do), nor their order.
 */
function PatternCard({ when, ctx, times }: { when: string; ctx: CardCtx; times?: string }) {
  const p = parseLabel(when);
  if (!p) return <span className="pc-card pc-plain">{when}</span>;
  if (p.base === "a new base")
    return (
      <span className="pc-card pc-normal" title={when}>
        <span className="pc-head">{ctx.baseName}</span>
        <span className="pc-empty">a new base: no mods</span>
        {times && <span className="pc-times">{times}</span>}
      </span>
    );
  const rare = p.base === "Rare";
  const lim = rare ? ctx.limits.rare : ctx.limits.magic;
  type Row = { cls: string; text: string; tag?: string };
  const rows: [Row[], Row[]] = [[], []];
  const sideOf = (name: string) => (ctx.side.get(name) === "suffix" ? 1 : 0);
  for (const t of p.targets) {
    const fr = !!t.note && /fractured/.test(t.note);
    rows[sideOf(t.name)].push({
      cls: t.ok ? "pc-ok" : "pc-taken",
      text: t.ok ? `${t.name} ✓` : `${t.name} ${t.status}`,
      tag:
        [
          fr ? "fractured" : null,
          t.note && /desecrated/.test(t.note) ? "desecrated" : null,
          t.note && /crafted|essence/.test(t.note) ? "crafted" : null,
        ]
          .filter(Boolean)
          .join(" · ") || undefined,
    });
  }
  for (const i of [0, 1] as const) {
    const s = p.sides[i];
    if (!s) continue;
    const word = i === 0 ? "prefix" : "suffix";
    // "(2 below the lowest wanted; fractured)": the count of fractured ones when the note gives one.
    const frN = s.note ? Number(/(\d+) fractured/.exec(s.note)?.[1] ?? (/fractured/.test(s.note) ? 1 : 0)) : 0;
    const below = s.note ? Number(/(\d+) below/.exec(s.note)?.[1] ?? 0) : 0;
    for (let k = 0; k < s.n; k++)
      rows[i].push({
        cls: "pc-other",
        text: `unwanted ${word}`,
        tag:
          [
            k < frN ? "fractured" : null,
            k < below ? "below the lowest wanted" : null,
            k === 0 && s.note && /desecrated/.test(s.note) ? "desecrated" : null,
            k === 0 && s.note && /crafted|essence/.test(s.note) ? "crafted" : null,
          ]
            .filter(Boolean)
            .join(" · ") || undefined,
      });
  }
  return (
    <span className={"pc-card " + (rare ? "pc-rare" : "pc-magic")} title={when}>
      <span className="pc-head">
        {p.base} {ctx.baseName}
      </span>
      {[0, 1].map((i) => {
        const open = Math.max(0, lim[i] - rows[i].length);
        return (
          <span key={i} className="pc-side">
            {rows[i].map((r, k) => (
              <span key={k} className={"pc-row " + r.cls}>
                <span className="pc-pre">{i === 0 ? "P" : "S"}</span>
                {r.text}
                {r.tag && <span className="pc-tag">{r.tag}</span>}
              </span>
            ))}
            {Array.from({ length: open }, (_, k) => (
              <span key={"o" + k} className="pc-row pc-open">
                <span className="pc-pre">{i === 0 ? "P" : "S"}</span>open {i === 0 ? "prefix" : "suffix"}
              </span>
            ))}
          </span>
        );
      })}
      {lim[0] + lim[1] === 0 && rows[0].length + rows[1].length === 0 && (
        <span className="pc-empty">holds no mods while {rare ? "rare" : "magic"} (the base's "−N allowed")</span>
      )}
      {p.groups.map((g, k) => (
        <span key={"g" + k} className="pc-row pc-group">
          {g.ok}/{g.need} of {g.name}
        </span>
      ))}
      {p.extra.map((x, k) => (
        <span key={"x" + k} className="pc-row pc-extra">
          {x}
        </span>
      ))}
      {times && <span className="pc-times">{times}</span>}
    </span>
  );
}

/**
 * Situations under one move merged where the difference doesn't change the decision: the same rarity,
 * the same targets at a wanted tier (fractured or not), the same fractured unwanted mods per side and the
 * same number of unwanted mods (which side they're on, and whether one is a target's lower tier, merged).
 * The rest is counted: unwanted mods per side as a range (a target too low or blocked counts as unwanted on its
 * side), what's said about them, extras ("sometimes" when not on all of them). Returns the clusters,
 * the most used first.
 */
export type Merged = { key: string; whens: string[]; times: number };
export function mergeSituations(rules: { when: string; times: number }[], ctx: CardCtx): Merged[] {
  const by = new Map<string, Merged>();
  for (const r of rules) {
    const p = parseLabel(r.when);
    let key = r.when;
    if (p && p.base !== "a new base") {
      const sideOf = (name: string) => (ctx.side.get(name) === "suffix" ? 1 : 0);
      const ok = p.targets
        .filter((t) => t.ok)
        .map((t) => `${t.name}${t.note && /fractured/.test(t.note) ? "*" : ""}`)
        .sort();
      const frUnwanted = [0, 0];
      for (const t of p.targets) if (!t.ok && t.note && /fractured/.test(t.note)) frUnwanted[sideOf(t.name)]++;
      p.sides.forEach((s, i) => {
        if (s?.note) frUnwanted[i] += Number(/(\d+) fractured/.exec(s.note)?.[1] ?? (/fractured/.test(s.note) ? 1 : 0));
      });
      // How many unwanted mods it has stays in the key: it's what separates, say, Chaos from Annulment.
      const unwanted = (p.sides[0]?.n ?? 0) + (p.sides[1]?.n ?? 0) + p.targets.filter((t) => !t.ok).length;
      key = JSON.stringify([p.base, ok, frUnwanted, unwanted, p.groups.map((g) => `${g.ok}/${g.need} ${g.name}`)]);
    }
    const m = by.get(key) ?? { key, whens: [], times: 0 };
    m.whens.push(r.when);
    m.times += r.times;
    by.set(key, m);
  }
  // In the order an item gets further along (rarity, targets in place, mods on it), then the most used.
  const prog = (m: Merged) => {
    const p = parseLabel(m.whens[0]);
    if (!p) return [0, 0, 0];
    const rar = p.base === "a new base" ? 0 : p.base === "Magic" ? 1 : 2;
    const unwanted = (p.sides[0]?.n ?? 0) + (p.sides[1]?.n ?? 0) + p.targets.filter((t) => !t.ok).length;
    return [rar, p.targets.filter((t) => t.ok).length, unwanted];
  };
  return [...by.values()].sort((a, b) => {
    const [x, y] = [prog(a), prog(b)];
    return x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || b.times - a.times;
  });
}

/** A merged set of situations (`mergeSituations`) as one item: what they share, and ranges for the rest. */
export function MergedCard({ m, ctx, times }: { m: Merged; ctx: CardCtx; times?: string }) {
  if (m.whens.length === 1) return <PatternCard when={m.whens[0]} ctx={ctx} times={times} />;
  const ps = m.whens.map((w) => parseLabel(w)!);
  const p0 = ps[0];
  const rare = p0.base === "Rare";
  const lim = rare ? ctx.limits.rare : ctx.limits.magic;
  const sideOf = (name: string) => (ctx.side.get(name) === "suffix" ? 1 : 0);
  const ok = p0.targets.filter((t) => t.ok);
  // Unwanted per side in each situation (other mods + targets' slots taken), and what's said of them.
  const counts = ps.map((p) => {
    const c = [p.sides[0]?.n ?? 0, p.sides[1]?.n ?? 0];
    for (const t of p.targets) if (!t.ok) c[sideOf(t.name)]++;
    return c;
  });
  const range = (i: number) => {
    const xs = counts.map((c) => c[i]);
    return [Math.min(...xs), Math.max(...xs)];
  };
  // "a lower Spirit" / "a mod blocking Spirit": what may be among the unwanted mods.
  const taken = [0, 1].map((i) => [
    ...new Set(
      ps.flatMap((p) =>
        p.targets
          .filter((t) => !t.ok && sideOf(t.name) === i)
          .map((t) => (t.status === "blocked" ? `a mod blocking ${t.name}` : `a lower ${t.name}`)),
      ),
    ),
  ]);
  const notes = [0, 1].map((i) => {
    const all = ps.map((p) => p.sides[i]?.note ?? "").join(";");
    return [
      /fractured/.test(all) ? "fractured" : null,
      /below/.test(all) ? "some below the lowest wanted" : null,
      /desecrated/.test(all) ? "some desecrated" : null,
      /crafted|essence/.test(all) ? "some crafted" : null,
    ]
      .filter(Boolean)
      .join(" · ");
  });
  const extras = [...new Set(ps.flatMap((p) => p.extra))].map((x) =>
    ps.every((p) => p.extra.includes(x)) ? x : `sometimes: ${x}`,
  );
  const n = (a: number, b: number) => (a === b ? `${a}` : `${a}–${b}`);
  const rows = [0, 1].map((i) => {
    const word = i === 0 ? "prefix" : "suffix";
    const mine = ok.filter((t) => sideOf(t.name) === i);
    const [lo, hi] = range(i);
    const open = [Math.max(0, lim[i] - mine.length - hi), Math.max(0, lim[i] - mine.length - lo)];
    return { mine, lo, hi, open, word };
  });
  // Unwanted that may sit on either side ("1 unwanted, prefix or suffix"): the total is the same in all of
  // them (it's in the merge key), only the side varies.
  const totals = counts.map((c) => c[0] + c[1]);
  const either = rows.some((r) => r.lo !== r.hi);
  return (
    <span className={"pc-card pc-merged " + (rare ? "pc-rare" : "pc-magic")}>
      <span className="pc-head">
        {p0.base} {ctx.baseName} <span className="pc-n">· {m.whens.length} situations</span>
      </span>
      {either && (
        <span className="pc-side">
          {rows.flatMap((r) =>
            r.mine.map((t, k) => (
              <span key={r.word + k} className="pc-row pc-ok">
                <span className="pc-pre">{r.word === "prefix" ? "P" : "S"}</span>
                {t.name} ✓{t.note && /fractured/.test(t.note) && <span className="pc-tag">fractured</span>}
              </span>
            )),
          )}
          <span className="pc-row pc-other">
            <span className="pc-pre">·</span>
            {totals[0]} unwanted, prefix or suffix
            {(taken[0].length > 0 || taken[1].length > 0) && (
              <span className="pc-tag">may be {[...taken[0], ...taken[1]].join(" or ")}</span>
            )}
            {[...new Set([notes[0], notes[1]].flatMap((x) => (x ? x.split(" · ") : [])))].map((x) => (
              <span key={x} className="pc-tag">
                {x}
              </span>
            ))}
          </span>
          <span className="pc-row pc-open">
            <span className="pc-pre">·</span>the rest open
          </span>
        </span>
      )}
      {!either &&
        rows.map((r, i) => (
          <span key={i} className="pc-side">
            {r.mine.map((t, k) => (
              <span key={k} className="pc-row pc-ok">
                <span className="pc-pre">{i === 0 ? "P" : "S"}</span>
                {t.name} ✓{t.note && /fractured/.test(t.note) && <span className="pc-tag">fractured</span>}
              </span>
            ))}
            {r.hi > 0 && (
              <span className="pc-row pc-other">
                <span className="pc-pre">{i === 0 ? "P" : "S"}</span>
                {n(r.lo, r.hi)} unwanted {r.hi === 1 ? r.word : r.word + "es"}
                {taken[i].length > 0 && <span className="pc-tag">may be {taken[i].join(" or ")}</span>}
                {notes[i] && <span className="pc-tag">{notes[i]}</span>}
              </span>
            )}
            {r.open[1] > 0 && (
              <span className="pc-row pc-open">
                <span className="pc-pre">{i === 0 ? "P" : "S"}</span>
                {n(r.open[0], r.open[1])} open
              </span>
            )}
          </span>
        ))}
      {p0.groups.map((g, k) => (
        <span key={"g" + k} className="pc-row pc-group">
          {g.ok}/{g.need} of {g.name}
        </span>
      ))}
      {extras.map((x, k) => (
        <span key={"x" + k} className="pc-row pc-extra">
          {x}
        </span>
      ))}
      {times && <span className="pc-times">{times}</span>}
    </span>
  );
}
