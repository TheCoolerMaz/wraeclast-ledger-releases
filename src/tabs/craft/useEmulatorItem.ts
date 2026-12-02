// The emulator's item: the base type, base and item level it's on (with their pool), the item in hand with
// its history (undo) and what it has used, the desecrated reveal, the moves on it, and an item pasted in.
import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { api } from "../../api";
import { looksLikeItem } from "../../api/trade";
import { prefs } from "../../lib/prefs";
import { attemptStart } from "./recipes/recipePlay";
import type { Guide, GuideEntry } from "./solver/CraftGuide";
import { ASTRID, EXTRACTED_USE, RESTART_ITEM_USE, SOLD_USE } from "./solver/craftCheck";
import { findBase, readItem } from "./craftPaste";
import {
  applyStep,
  LORD_OMEN,
  modLines,
  newItem,
  reveal,
  revealOptions,
  stepLabel,
  usedOf,
  type BaseGroup,
  type Item,
  type Lord,
  type Pool,
  type RevealOption,
  type Settings,
  type Step,
} from "./craftSim";
import type { CraftView, Tried } from "./useCraftView";

export interface HistoryEntry {
  before: Item;
  label: string;
  used: string[];
  /** A guided step's sale of the item given up on, negative (`SOLD_USE`). */
  sold?: number;
  /** The price of what it bought (a new base, a starting item), fixed when it was bought, so it stays in
   *  the spend after the guide / recipe it was read from stops being followed. */
  price?: number;
  /** "Another starting item" of a followed recipe: the attempt before it, put back by Undo. */
  triedBefore?: { seed: number; n: number };
}

/** An item to put in hand once the emulator is on its base type, base and item level (a recipe's starting
 * item, an item pasted on another base / item level). */
export type TryReq = {
  poolId: string;
  base: string;
  ilvl: number;
  item: Item;
  history: HistoryEntry[];
  msg: string | null;
  note?: string;
};

/** The base type (pool id; pref craft.pool), the base (pref craft.base; else the highest non-legacy one) and
 * the item level (pref craft.ilvl), with the pool loaded for the base type. */
export function usePoolPick(groups: BaseGroup[] | null, setErr: (e: string) => void) {
  const [poolId, setPoolId] = useState<string>(() => prefs.getStr("craft.pool") ?? "1");
  const [pool, setPool] = useState<Pool | null>(null);
  const [baseName, setBaseName] = useState<string>(() => prefs.getStr("craft.base") ?? "");
  const [ilvl, setIlvl] = useState(() => prefs.get("craft.ilvl", 82));
  // The pool of the chosen base; a new item whenever the base type or item level changes.
  useEffect(() => {
    if (!groups) return;
    const known = groups.some((g) => g.bases.some((b) => b.id === poolId));
    const id = known ? poolId : groups[0]?.bases[0]?.id;
    if (!id) return;
    if (id !== poolId) setPoolId(id);
    let live = true;
    api.craftPool(id).then(
      (p) => live && setPool(p),
      (e) => live && setErr(String(e)),
    );
    return () => {
      live = false;
    };
  }, [groups, poolId]);
  const baseItem = useMemo(() => {
    if (!pool) return null;
    const items = pool.base.items;
    return (
      items.find((i) => i.name === baseName) ??
      [...items].filter((i) => !i.legacy).sort((a, b) => b.drop_level - a.drop_level)[0] ??
      items[0]
    );
  }, [pool, baseName]);
  useEffect(() => prefs.setStr("craft.pool", poolId), [poolId]);
  useEffect(() => {
    if (baseItem) prefs.setStr("craft.base", baseItem.name);
  }, [baseItem]);
  useEffect(() => prefs.set("craft.ilvl", ilvl), [ilvl]);
  return { poolId, setPoolId, pool, baseName, setBaseName, ilvl, setIlvl, baseItem };
}
export type PoolPick = ReturnType<typeof usePoolPick>;

// The skill a new base grants where the base grants one of a list (Absent Amulets …): the followed
// solve's, else the one picked last for this base (pref craft.granted.<base>), else one at random.
const grantedFor = (b: { name: string }) => prefs.getStr(`craft.granted.${b.name}`) || null;
// A Twisted / Distorted Amulet's notables (it drops with two at random): the followed solve's, else the
// ones picked last for this base (pref craft.notables.<base>, JSON), else random.
const notablesFor = (b: { name: string }) => prefs.getJson<string[]>(`craft.notables.${b.name}`, []);

/** The item in hand and its history: a new one whenever the base type, base or item level changes (on a
 * followed solve's starting item, else its base, counted), a recipe's or a pasted item put in once the
 * emulator is there, the currency used on it, the desecrated reveal, undo. */
export function useEmulatorItem({
  pool,
  baseItem,
  ilvl,
  cfg,
  guide,
  tried,
  setTried,
}: {
  pool: Pool | null;
  baseItem: PoolPick["baseItem"];
  ilvl: number;
  cfg: Settings;
  guide: Guide | null;
  tried: Tried | null;
  setTried: Dispatch<SetStateAction<Tried | null>>;
}) {
  const [item, setItem] = useState<Item | null>(null);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [msg, setMsg] = useState<string | null>(null);
  const [lord, setLord] = useState<Lord | "">("");
  const [revealOpts, setRevealOpts] = useState<RevealOption[] | null>(null);
  // Omen of Abyssal Echoes is active before the reveal (paid whether or not the three are thrown
  // back); `echoes` = they were thrown back.
  const [echoOmen, setEchoOmen] = useState(false);
  const [echoes, setEchoes] = useState(false);
  // A recipe's "Craft it in the emulator": its base, item level and starting item, not guided.
  // Also a pasted item on another base / item level (`useItemPaste`): put in once the emulator is there.
  const [tryReq, setTryReq] = useState<TryReq | null>(null);
  // What an item pasted into the emulator was read as (`useItemPaste`).
  const [pasteNote, setPasteNote] = useState<string | null>(null);

  // A new item; while following a solve on this base, its price counts in "Used" (the solve's
  // expected cost includes every base bought, the first one too).
  const guideRef = useRef(guide);
  guideRef.current = guide;
  // Set when a solve is picked to follow: its first attempt starts on the solve's starting item.
  const freshGuide = useRef(false);
  const startOver = useCallback(() => {
    if (!pool || !baseItem) return;
    const g = guideRef.current;
    const counted = !!g && g.poolId === pool.base.id && (g.base == null || g.base === baseItem.name) && g.ilvl === ilvl;
    // A solve from a starting item: the first attempt starts on that item (not counted: the solve's
    // cost from it doesn't include it); an older saved solve has only its text, read here.
    if (counted && freshGuide.current) {
      freshGuide.current = false;
      const read = !g.start && g.startText ? readItem(g.startText, pool, baseItem, ilvl) : null;
      const first = g.start ?? (read && "item" in read ? read.item : null);
      if (first) {
        const it = JSON.parse(JSON.stringify(first)) as Item;
        setItem(it);
        setHistory([{ before: it, label: "The solve's starting item", used: [] }]);
        setMsg("Started on the solve's starting item.");
        setRevealOpts(null);
        return;
      }
    }
    // A solve that restarts on its starting item: the attempt starts on (another) one of those.
    const it =
      counted && g.restart
        ? (JSON.parse(JSON.stringify(g.restart.item)) as Item)
        : newItem(
            pool,
            baseItem,
            ilvl,
            Math.random,
            (counted && g.granted) || grantedFor(baseItem),
            counted && g.notables?.some((n) => n) ? g.notables : notablesFor(baseItem),
          );
    setItem(it);
    setHistory(
      counted
        ? [
            g.restart
              ? { before: it, label: "Another starting item", used: [RESTART_ITEM_USE], price: g.restart.price }
              : { before: it, label: `A new ${baseItem.name}`, used: [`${baseItem.name} (base)`], price: g.basePrice },
          ]
        : [],
    );
    setMsg(null);
    setPasteNote(null);
    setRevealOpts(null);
  }, [pool, baseItem, ilvl]);
  useEffect(startOver, [startOver]);
  // After startOver (declared after it, so it runs after it in the same commit): a recipe's starting item.
  useEffect(() => {
    if (
      !tryReq ||
      !pool ||
      !baseItem ||
      pool.base.id !== tryReq.poolId ||
      baseItem.name !== tryReq.base ||
      ilvl !== tryReq.ilvl
    )
      return;
    setItem(tryReq.item);
    setHistory(tryReq.history);
    setMsg(tryReq.msg);
    if (tryReq.note != null) setPasteNote(tryReq.note);
    setRevealOpts(null);
    setTryReq(null);
  }, [tryReq, pool, baseItem, ilvl]);
  // Following a solve starts a fresh attempt: on its starting item, else its base (counted).
  useEffect(() => {
    if (!guide) return;
    freshGuide.current = true;
    startOver();
  }, [guide]); // eslint-disable-line react-hooks/exhaustive-deps

  // `then`: a second step right after (the solver's bone with a Fracturing Orb before the reveal).
  const use = (s: Step | null | undefined, then?: Step) => {
    if (!pool || !item || !s) return;
    const r = applyStep(pool, item, s, Math.random, cfg);
    if ("error" in r) {
      setMsg(r.error);
      return;
    }
    const r2 = then ? applyStep(pool, r.item, then, Math.random, cfg) : null;
    const hist = [{ before: item, label: stepLabel(s), used: usedOf(r, s) }];
    if (r2 && !("error" in r2)) hist.push({ before: r.item, label: stepLabel(then!), used: usedOf(r2, then!) });
    setHistory((h) => [...h, ...hist]);
    setItem(r2 && !("error" in r2) ? r2.item : r.item);
    setMsg(r2 && "error" in r2 ? r2.error : ((r2 && !("error" in r2) ? r2.note : null) ?? r.note ?? null));
    setRevealOpts(null);
  };
  // Steps the guide took (one move and its reveal, or many): Craft's history and spend.
  const applyMany = (it: Item, entries: GuideEntry[]) => {
    setHistory((h) => [...h, ...entries]);
    setItem(it);
    setMsg(null);
    setRevealOpts(null);
  };
  const undo = () => {
    const last = history[history.length - 1];
    if (!last) return;
    setItem(last.before);
    setHistory((h) => h.slice(0, -1));
    if (last.triedBefore) {
      const tb = last.triedBefore;
      setTried((t) => (t ? { ...t, ...tb } : t));
    }
    setMsg(null);
    setRevealOpts(null);
  };
  const drawReveal = (reroll: boolean) => {
    if (!pool || !item) return;
    setRevealOpts(revealOptions(pool, item, Math.random, cfg, lord || undefined));
    setEchoes(reroll);
  };
  const choose = (o: RevealOption) => {
    if (!item) return;
    const used = [...(lord ? [LORD_OMEN[lord]] : []), ...(echoOmen ? ["Omen of Abyssal Echoes"] : [])];
    setHistory((h) => [
      ...h,
      { before: item, label: `Reveal: ${modLines({ ...o.m, rolls: o.m.ranges.map(() => 0.5) })[0]}`, used },
    ]);
    setItem(reveal(item, o, Math.random));
    setRevealOpts(null);
    setEchoes(false);
    setMsg(null);
  };
  // A followed recipe's next attempt: another starting item.
  const newAttempt = () => {
    if (!tried || !pool) return;
    const seed = 1 + Math.floor(Math.random() * 2 ** 30);
    const it = attemptStart(tried.recipe, pool, seed);
    setTried({ ...tried, seed, n: tried.n + 1 });
    // `before` is the attempt that ended, so Undo puts it back (it kept the new item and dropped its charge)
    setHistory((h) => [
      ...h,
      {
        before: item ?? it,
        label: `${tried.recipe.name}: another starting item`,
        used: [RESTART_ITEM_USE],
        price: tried.basePrice,
        triedBefore: { seed: tried.seed, n: tried.n },
      },
    ]);
    setItem(it);
    setMsg(null);
    setRevealOpts(null);
  };
  return {
    item,
    setItem,
    history,
    setHistory,
    msg,
    setMsg,
    lord,
    setLord,
    revealOpts,
    setRevealOpts,
    echoOmen,
    setEchoOmen,
    echoes,
    setTryReq,
    pasteNote,
    setPasteNote,
    guideRef,
    startOver,
    use,
    applyMany,
    undo,
    drawReveal,
    choose,
    newAttempt,
  };
}
export type EmulatorItem = ReturnType<typeof useEmulatorItem>;

/** An item pasted into the emulator: the game's Ctrl+Alt+C (or Ctrl+C, a listing, this tab's text) becomes
 * the item in hand on its own base type and item level, read as the Solver reads a pasted item
 * (craftPaste.ts). Not counted in "Used": you have it. A followed solve's panel then says what to do with
 * it; on the same base and item level the solve stays followed and Undo goes back to the item before.
 * Ctrl+V of item text anywhere on the shown emulator pastes it (in a field too, as on the Trade tab). */
export function useItemPaste({
  active,
  view,
  groups,
  pick,
  emu,
}: {
  active: boolean;
  view: CraftView;
  groups: BaseGroup[] | null;
  pick: PoolPick;
  emu: EmulatorItem;
}) {
  const { pool, baseItem, ilvl, setPoolId, setBaseName, setIlvl } = pick;
  const { item, setItem, setHistory, setMsg, setRevealOpts, setPasteNote, setTryReq, guideRef } = emu;
  // The paste box's text.
  const [pasteText, setPasteText] = useState("");
  const pasteItem = (text: string) => {
    const fail = (m: string) => setPasteNote(m);
    if (!groups) return fail("The crafting data isn't downloaded yet.");
    const f = findBase(text, groups);
    if ("error" in f) return fail(f.error);
    const place = (p: Pool) => {
      const b = p.base.items.find((x) => x.name === f.baseName);
      if (!b) return fail(`${f.baseName} isn't in this pool.`);
      const r = readItem(text, p, b, f.ilvl ?? ilvl);
      if ("error" in r) return fail(r.error);
      const it = r.item;
      const g = guideRef.current;
      const onGuide = !!g && g.poolId === p.base.id && (g.base == null || g.base === b.name) && g.ilvl === it.ilvl;
      const n = it.mods.filter((m) => !m.unrevealed).length;
      const note = [
        `Your ${b.name}, item level ${it.ilvl}: ${n} mod${n === 1 ? "" : "s"} read.`,
        g
          ? onGuide
            ? "The panel on the right says what to do with it."
            : `The solve you follow is for a ${g.base ?? "base"} at item level ${g.ilvl}, so it can't advise on this item.`
          : "",
        r.unmatched.length ? `Not read (left off): ${r.unmatched.join("; ")}.` : "",
        ...r.notes,
      ]
        .filter(Boolean)
        .join(" ");
      const entry: HistoryEntry = { before: item ?? it, label: "Your pasted item", used: [] };
      if (pool && p.base.id === pool.base.id && baseItem?.name === b.name && ilvl === it.ilvl) {
        setItem(it);
        setHistory((h) => [...h, entry]);
        setMsg(null);
        setRevealOpts(null);
        setPasteNote(note);
      } else {
        setTryReq({
          poolId: p.base.id,
          base: b.name,
          ilvl: it.ilvl,
          item: it,
          history: [{ ...entry, before: it }],
          msg: null,
          note,
        });
        setPoolId(p.base.id);
        setBaseName(b.name);
        setIlvl(it.ilvl);
      }
    };
    if (pool && pool.base.id === f.poolId) place(pool);
    else
      api.craftPool(f.poolId).then(
        (p) => (p ? place(p) : fail(`No crafting data for ${f.baseName}.`)),
        (e) => fail(String(e)),
      );
  };
  const pasteRef = useRef(pasteItem);
  pasteRef.current = pasteItem;
  // Ctrl+V of item text anywhere on the emulator (in a field too, as on the Trade tab); other text
  // pastes normally. Read only from the paste event (the user's keypress), never the clipboard API.
  const pasteOn = active && view === "emulator";
  useEffect(() => {
    if (!pasteOn) return;
    const onPaste = (e: ClipboardEvent) => {
      const t = e.clipboardData?.getData("text/plain") ?? "";
      if (!looksLikeItem(t)) return;
      e.preventDefault();
      setPasteText("");
      pasteRef.current(t);
    };
    // WebKit only runs Ctrl+V outside an editable field when `beforepaste` is cancelled (see Trade.tsx).
    const onBeforePaste = (e: Event) => {
      const el = e.target instanceof HTMLElement ? e.target : null;
      if (
        !el ||
        !(el.isContentEditable || el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT")
      )
        e.preventDefault();
    };
    document.addEventListener("paste", onPaste);
    document.addEventListener("beforepaste", onBeforePaste);
    return () => {
      document.removeEventListener("paste", onPaste);
      document.removeEventListener("beforepaste", onBeforePaste);
    };
  }, [pasteOn]);
  return { pasteText, setPasteText, pasteItem };
}

/** What the history used, priced: each currency at the exchange valuation, bases and starting items at the
 * price they were bought at (older entries: the followed guide's or recipe's), a brick's sale at the
 * average of what each sold for, Astrid's taken back out at minus its price. */
export function useSpent(
  history: HistoryEntry[],
  prices: Map<string, number>,
  guide: Guide | null,
  tried: Tried | null,
) {
  return useMemo(() => {
    const n = new Map<string, number>();
    // What each item's uses cost, where an entry carries its own price (bases, starting items).
    const own = new Map<string, number>();
    let sold = 0;
    for (const h of history) {
      for (const u of h.used) n.set(u, (n.get(u) ?? 0) + 1);
      if (h.price != null && h.used[0]) own.set(h.used[0], (own.get(h.used[0]) ?? 0) + h.price);
      if (h.sold != null) sold += h.sold;
    }
    let div = 0;
    const missing: string[] = [];
    // New bases the guide bought ("<base> (base)") at the solve's base price (on the entry; older
    // entries without one at the followed guide's or recipe's).
    // Astrid's Creativity taken back out by an Orb of Extraction: minus its price.
    // A brick's sale: the average of what each sold for (its price varies by item).
    const soldN = n.get(SOLD_USE) ?? 0;
    const priceOf = (k: string) => {
      if (own.has(k)) return own.get(k)! / (n.get(k) ?? 1);
      return k === SOLD_USE
        ? soldN
          ? sold / soldN
          : undefined
        : k === EXTRACTED_USE
          ? prices.get(ASTRID) == null
            ? undefined
            : -prices.get(ASTRID)!
          : k.endsWith(" (base)") && guide
            ? guide.basePrice
            : k === RESTART_ITEM_USE && guide?.restart
              ? guide.restart.price
              : k === RESTART_ITEM_USE && tried
                ? tried.basePrice
                : prices.get(k);
    };
    for (const [k, c] of n) {
      const p = priceOf(k);
      if (p == null) missing.push(k);
      else div += p * c;
    }
    return { counts: [...n.entries()].sort((a, b) => b[1] - a[1]), div, missing, priceOf };
  }, [history, prices, guide, tried]);
}
export type Spent = ReturnType<typeof useSpent>;
