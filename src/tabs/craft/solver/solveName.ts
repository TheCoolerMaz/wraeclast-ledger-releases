/**
 * Short names for saved solves: "Gold Ring · 3 of Flat Phys/Fire/Cold/Light, 2 of Fire/Cold/Light Res (T1)"
 * where the full goal reads "3 of (T1 Adds # to # Physical Damage to Attacks / …) + 2 of (T1 Fire
 * Resistance / …)". A tier shared by every target is said once; a group's members share their common
 * words ("Res", "Flat"); mod texts take the players' shorthand.
 */
import { goalOf, type Target } from "./craftPlanner";

/** One target as the name sees it: its tier, its text and its group (index into `needs`). */
interface Part {
  tier: number;
  text: string;
  group?: number;
}

const WORDS: [RegExp, string][] = [
  [/\bResistances?\b/gi, "Res"],
  [/\bPhysical\b/gi, "Phys"],
  [/\bLightning\b/gi, "Light"],
  [/\bElemental\b/gi, "Ele"],
  [/\bCritical Hit Chance\b/gi, "Crit Chance"],
  [/\bCritical Damage Bonus\b/gi, "Crit Bonus"],
  [/\bCritical\b/gi, "Crit"],
  [/\bEnergy Shield\b/gi, "ES"],
  [/\bMovement Speed\b/gi, "MS"],
  [/\bRarity of Items found\b/gi, "Rarity"],
  [/\bAccuracy Rating\b/gi, "Accuracy"],
  [/\bEvasion Rating\b/gi, "Evasion"],
  [/\bRegeneration Rate\b/gi, "Regen"],
  [/\bRegeneration\b/gi, "Regen"],
  [/\bmaximum\s+/gi, ""],
];

/** A mod's text in shorthand: "Adds # to # Physical Damage to Attacks" → "Flat Phys",
 * "+#% to Fire Resistance" → "Fire Res", "+# to Level of all Spell Skills" → "+Spell Skills",
 * "#% increased Cast Speed" → "% Cast Speed", "Gain #% of Damage as Extra Cold Damage" → "Extra Cold". */
export function shortModName(text: string): string {
  let t = text
    .trim()
    .replace(/#%/g, "#")
    .replace(/^\+?#\s*(to\s+)?/, "");
  let m: RegExpMatchArray | null;
  if ((m = t.match(/^Adds # to # (.+?) [Dd]amage(?: to (Attacks|Spells))?$/)))
    t = `Flat ${m[1]}${m[2] === "Spells" ? " Spell" : ""}`;
  else if ((m = t.match(/^Gain # of (?:\w+ )?Damage as Extra (\w+) Damage$/i))) t = `Extra ${m[1]}`;
  else if ((m = t.match(/^Level of all (.+?) Skills?$/i))) t = `+${m[1]} Skills`;
  else if (/^Level of all Skills$/i.test(t)) t = "+all Skills";
  t = t.replace(/^increased\s+/i, "% ").replace(/^reduced\s+/i, "−% ");
  for (const [re, s] of WORDS) t = t.replace(re, s);
  t = t
    .replace(/\s*#\s*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return t.charAt(0).toUpperCase() + t.slice(1);
}

/** Members' names with their shared leading and trailing words said once:
 * ["Fire Res", "Cold Res"] → "Fire/Cold Res"; nothing shared → "A/B". */
function factor(names: string[]): string {
  const ws = names.map((n) => n.split(" "));
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const min = Math.min(...ws.map((w) => w.length));
  let pre = 0;
  while (pre < min - 1 && ws.every((w) => same(w[pre], ws[0][pre]))) pre++;
  let suf = 0;
  while (suf < min - 1 - pre && ws.every((w) => same(w[w.length - 1 - suf], ws[0][ws[0].length - 1 - suf]))) suf++;
  if (pre + suf === 0) return names.join("/");
  const mid = ws.map((w) => w.slice(pre, w.length - suf).join(" "));
  // A middle of several words reads badly between slashes ("Fire Spell/Cold Attack Res"): only factor single words.
  if (mid.some((x) => !x || x.includes(" "))) return names.join("/");
  return [...ws[0].slice(0, pre), mid.join("/"), ...ws[0].slice(ws[0].length - suf)].join(" ");
}

function name(base: string, parts: Part[], needs: number[]): string {
  const tiers = new Set(parts.map((p) => p.tier));
  const oneTier = tiers.size === 1 ? `T${parts[0].tier} ` : "";
  const out: string[] = [];
  const seen = new Set<number>();
  for (const p of parts) {
    if (p.group == null) {
      out.push(`${oneTier ? "" : `T${p.tier} `}${shortModName(p.text)}`);
      continue;
    }
    if (seen.has(p.group)) continue;
    seen.add(p.group);
    const ms = parts.filter((x) => x.group === p.group);
    const gTier = !oneTier && new Set(ms.map((x) => x.tier)).size === 1 ? `T${ms[0].tier} ` : "";
    const body =
      oneTier || gTier
        ? factor(ms.map((x) => shortModName(x.text)))
        : ms.map((x) => `T${x.tier} ${shortModName(x.text)}`).join("/");
    out.push(`${needs[p.group]} of ${gTier}${body}`);
  }
  return `${base} · ${out.join(", ")}${oneTier ? ` (${oneTier.trim()})` : ""}`;
}

/** The default name for a solve of these targets on this base. */
export function solveName(base: string, targets: Target[]): string {
  const { targets: ts, groups } = goalOf(targets);
  return name(
    base,
    ts.map((t) => ({ tier: t.maxTier, text: t.text, group: t.group })),
    groups.map((g) => g.need),
  );
}

/** A name saved before the short names ("Gold Ring · 3 of (T1 Adds # to # … / T1 …) + T2 maximum
 * Life") shown the short way; any other name (one you typed) as it is. */
export function displaySolveName(saved: string): string {
  const i = saved.indexOf(" · ");
  if (i < 0) return saved;
  const base = saved.slice(0, i);
  const parts: Part[] = [];
  const needs: number[] = [];
  const one = (s: string, group?: number): boolean => {
    const m = s.match(/^T(\d+) (.+)$/);
    if (!m) return false;
    parts.push({ tier: +m[1], text: m[2], group });
    return true;
  };
  for (const piece of saved.slice(i + 3).split(" + ")) {
    const g = piece.match(/^(\d+) of \((.*)\)$/);
    if (g) {
      needs.push(+g[1]);
      if (!g[2].split(" / ").every((s) => one(s, needs.length - 1))) return saved;
    } else if (!one(piece)) return saved;
  }
  if (!parts.length) return saved;
  const short = name(base, parts, needs);
  return short.length < saved.length ? short : saved;
}
