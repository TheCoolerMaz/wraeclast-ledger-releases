// Craft tab: a crafting emulator over poe2db's data (bases, mod tiers, weights). Pick a
// base, apply currency one step at a time (undo keeps the history), see the next step's odds,
// then send the item to the Trade tab's price check. Nothing is stored: the item lives in this
// tab only (view preferences aside).
import { copyText } from "./clipboard";
import { SearchStrings } from "./SearchStrings";
import { SubNav } from "./SubNav";
import { ItemCard, CardSection, CardLine, RARITY_BY_INDEX } from "./ItemCard";
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, divPrices, fmtPrice, looksLikeItem, prefs, type CraftStatus, type MarketRow } from "./api";
import { downloadCraftData, onDownloadEnd, useDownloads } from "./dataDownload";
import type { Liquidity } from "./CraftPremade";
import type { PlanReq } from "./recipeGoal";
import { attemptStart } from "./recipePlay";
import { CraftLibrary, SOLVE } from "./CraftLibrary";
import { SOLVE_RENAMED, type SolveRenamed } from "./craftPlanner";
import type { Recipe } from "./craftRecipes";
import { PutOnPlan } from "./PutOnPlan";
import { CraftGuide, guideOf, type Guide, type GuideEntry } from "./CraftGuide";
import { Solver } from "./Solver";
import { CurIcon, useIcons } from "./icons";
import type { PriceFocus } from "./craftRecipes";
import {
  catalystMult,
  applyStep,
  mulberry32,
  ASSUMPTIONS,
  ALTERED_BONE,
  BONE_TIERS,
  CATALYSTS,
  FLUX_NAMES,
  unconfirmed,
  WEIGHT_FLAG_TEXT,
  type FluxTo,
  JEWEL_CLASSES,
  liquidOptions,
  maxQuality,
  boneKind,
  infuserFor,
  qualityCurrency,
  sacrificeOrbFor,
  MAX_ITEM_QUALITY,
  DEFAULT_SETTINGS,
  itemText,
  LORD_OMEN,
  lordOf,
  modLines,
  modValue,
  scaleValue,
  splitLines,
  divineOdds,
  grantedName,
  grantedSkills,
  itemGranted,
  newItem,
  withGranted,
  withNotables,
  anointLine,
  OMEN_NAMES,
  openSlots,
  propertyLines,
  reveal,
  revealOdds,
  revealOptions,
  stepItems,
  stepLabel,
  stepOdds,
  type BaseGroup,
  type Item,
  type ItemMod,
  type Lord,
  type OddsRow,
  type Pool,
  type RevealOption,
  type Settings,
  type Step,
  type Tier,
  usedOf,
} from "./craftSim";
import { ASTRID, EXTRACTED_USE, RESTART_ITEM_USE, SOLD_USE } from "./craftCheck";
import { findBase, readItem } from "./craftPaste";
import { AnointPicker, NotablePicks } from "./AnointPicker";
import { BaseSelect, TypeSelect } from "./BaseTypeSelect";

type Kind = Step["kind"];
const ACTIONS: { kind: Kind; label: string; tiered?: boolean; title: string }[] = [
  { kind: "transmute", label: "Transmutation", tiered: true, title: "Normal → magic with one mod" },
  { kind: "augment", label: "Augmentation", tiered: true, title: "Adds a mod to a magic item with an open affix" },
  { kind: "regal", label: "Regal", tiered: true, title: "Magic → rare, adds a mod" },
  { kind: "alchemy", label: "Alchemy", title: "Normal → rare with four mods" },
  { kind: "exalt", label: "Exalted", tiered: true, title: "Adds a mod to a rare" },
  { kind: "chaos", label: "Chaos", tiered: true, title: "Removes a random mod from a rare, then adds one" },
  { kind: "annul", label: "Annulment", title: "Removes a random mod" },
  { kind: "essence", label: "Essence", title: "Adds the essence's mod (magic → rare; Perfect ones swap a mod on a rare)" },
  { kind: "desecrate", label: "Bone", title: "Adds an unrevealed desecrated mod to a rare (reveal it below the item)" },
  { kind: "fracture", label: "Fracturing", title: "Locks a random mod on a rare with at least 4 mods" },
  { kind: "divine", label: "Divine", title: "Rerolls the values of the item's mods (Omen of the Blessed: only the implicits)" },
  { kind: "vaal", label: "Vaal", title: "Corrupts the item (outcome odds are a setting)" },
  { kind: "astrid", label: "Astrid's", title: "Socket Astrid's Creativity: the item can hold a second crafted (essence or Alloy) mod" },
  { kind: "catalyst", label: "Catalyst", title: "Adds catalyst quality to a ring or amulet (Refined catalysts: a jewel); used up by Omen of Catalysing Exaltation" },
  { kind: "flux", label: "Flux", title: "Turns resistance mods into another element (Void Flux: into chaos)" },
  { kind: "liquid", label: "Liquid", title: "Jewels: replaces a random mod with a Liquid Emotion's crafted mod" },
  { kind: "quality", label: "Quality", title: "Quality currency (Etcher / Whetstone / Scrap): +1% per use up to 20% (assumed)" },
  { kind: "infuser", label: "Infuser", title: "Pushes quality up to 10% past the maximum, with a growing chance to corrupt the item instead" },
  { kind: "sanctify", label: "Sanctify", title: "Divine Orb + Omen of Sanctification: each mod value × 0.80–1.20, then the item can't be modified" },
  { kind: "lock", label: "Hinekora's Lock", title: "Foresee the next currency: the Use button shows what the selected currency would do before you use it" },
  { kind: "sacrifice", label: "Sacrifice", title: "Orb of Sacrifice (corrupted rare): upgrades the corruption enchantment and removes a random mod" },
  { kind: "instill", label: "Instill", title: "Amulets: three Distilled Emotions anoint a notable (\"Allocates X\", an enchantment; poe2db's recipes)" },
];
const OMENS: Partial<Record<Kind, string[]>> = {
  regal: ["sinistral", "dextral"],
  alchemy: ["sinistral", "dextral"],
  exalt: ["sinistral", "dextral", "greater"],
  chaos: ["whittling", "sinistral", "dextral"],
  annul: ["greater", "sinistral", "dextral", "light"],
  essence: ["sinistral", "dextral"],
  desecrate: ["sinistral", "dextral", "putrefaction"],
  vaal: ["corruption"],
  divine: ["blessed"],
};
/** Actions whose outcome rests on a number no source confirms (see `unconfirmed`): marked on the button. */
const UNCONFIRMED_KINDS = new Set<Kind>(["vaal", "infuser", "quality", "catalyst", "desecrate", "flux", "liquid", "sanctify", "sacrifice", "instill"]);
const TIERS = ["Normal", "Greater", "Perfect"];
const RARITY = ["normal", "magic", "rare"];


interface HistoryEntry {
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

const pct = (p: number) => (p >= 0.0995 ? `${(p * 100).toFixed(1)}%` : p >= 0.001 ? `${(p * 100).toFixed(2)}%` : p > 0 ? "<0.1%" : "0%");

export function Craft({
  league,
  refreshKey = 0,
  active = true,
  onPriceCheck,
}: {
  league: string;
  /** The Craft tab is shown (it stays mounted): only then does a Ctrl+V on the page paste an item. */
  active?: boolean;
  /** Bumped after each sync: the tab stays mounted, so prices are re-read then. */
  refreshKey?: number;
  onPriceCheck: (text: string, focus?: PriceFocus | null) => void;
}) {
  const [status, setStatus] = useState<CraftStatus | null>(null);
  const [groups, setGroups] = useState<BaseGroup[] | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const [poolId, setPoolId] = useState<string>(() => prefs.getStr("craft.pool") ?? "1");
  const [pool, setPool] = useState<Pool | null>(null);
  const [baseName, setBaseName] = useState<string>(() => prefs.getStr("craft.base") ?? "");
  const [ilvl, setIlvl] = useState(() => prefs.get("craft.ilvl", 82));
  // The solve the emulator follows (CraftGuide), from Solve's or the Crafts view's "Craft it in the
  // emulator", or picked in the panel; not stored.
  const [guide, setGuide] = useState<Guide | null>(null);
  useEffect(() => {
    const f = (e: Event) => {
      const { from, to } = (e as SolveRenamed).detail;
      setGuide((g) => (g?.name === from ? { ...g, name: to } : g));
    };
    window.addEventListener(SOLVE_RENAMED, f);
    return () => window.removeEventListener(SOLVE_RENAMED, f);
  }, []);
  // A saved solve to open on the Solve view (from the Crafts view).
  const [openReq, setOpenReq] = useState<{ name: string; n: number } | null>(null);
  // A recipe planned in the Solver (Crafts view, "Solve it in the Solver").
  const [planReq, setPlanReq] = useState<PlanReq | null>(null);

  const [item, setItem] = useState<Item | null>(null);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [msg, setMsg] = useState<string | null>(null);

  const [kind, setKind] = useState<Kind>("transmute");
  const [tier, setTier] = useState<Tier>(0);
  const [omen, setOmen] = useState<Partial<Record<Kind, string>>>({});
  const [essence, setEssence] = useState("");
  const [boneTier, setBoneTier] = useState(1);
  const [catalysing, setCatalysing] = useState(false);
  const [catalystName, setCatalystName] = useState("Xoph's");
  const [catalystN, setCatalystN] = useState(20);
  const [qualityN, setQualityN] = useState(20);
  const [liquidName, setLiquidName] = useState("Potent Liquid Contempt");
  const [fluxTo, setFluxTo] = useState<FluxTo>("chaos");
  const [anointName, setAnointName] = useState(() => prefs.getStr("craft.anoint") ?? "");
  useEffect(() => prefs.setStr("craft.anoint", anointName), [anointName]);
  // the crafting data download, shared with the first-run dialog (dataDownload.ts)
  const dl = useDownloads().craft;
  const busy = dl.running;
  const [cfg, setCfg] = useState<Settings>(DEFAULT_SETTINGS);
  const [lord, setLord] = useState<Lord | "">("");
  const [revealOpts, setRevealOpts] = useState<RevealOption[] | null>(null);
  // Omen of Abyssal Echoes is active before the reveal (paid whether or not the three are thrown
  // back); `echoes` = they were thrown back.
  const [echoOmen, setEchoOmen] = useState(false);
  const [echoes, setEchoes] = useState(false);
  const [oddsFilter, setOddsFilter] = useState("");

  const [prices, setPrices] = useState<Map<string, number>>(new Map());
  const [liquidity, setLiquidity] = useState<Map<string, Liquidity>>(new Map());
  // Views: Emulator / Solver / Crafts / Search strings (pref craft.view; the retired values "solved" and
  // "recipes" open Crafts, on the newest solve and on the recipe picked before, and "tablets" opens
  // Search strings). The Solve view stays mounted once opened.
  type View = "emulator" | "solve" | "crafts" | "search";
  const [view, setView] = useState<View>(() => {
    const v = prefs.getStr("craft.view");
    if (v === "solved") prefs.setStr("craft.recipe", SOLVE);
    return v === "recipes" || v === "solved" || v === "crafts" ? "crafts" : v === "solve" || v === "search" ? v : v === "tablets" ? "search" : "emulator";
  });
  useEffect(() => prefs.setStr("craft.view", view), [view]);
  // The emulator stays mounted under the other views (hidden), so a followed recipe's progress and a
  // guided bone's paid omens survive a look at the Solver or Crafts.
  const [emuSeen, setEmuSeen] = useState(view === "emulator");
  useEffect(() => {
    if (view === "emulator") setEmuSeen(true);
  }, [view]);
  const [solveSeen, setSolveSeen] = useState(view === "solve");
  useEffect(() => {
    if (view === "solve") setSolveSeen(true);
  }, [view]);
  // The Crafts view stays mounted too once opened, so its recipes' simulations (seconds for the long
  // ones) don't run again on every visit.
  const [craftsSeen, setCraftsSeen] = useState(view === "crafts");
  // The Crafts list filtered to a base (the emulator guide's "Pick a craft for this base"), until "show all".
  const [craftsBase, setCraftsBase] = useState<{ id: string; name: string } | null>(null);
  useEffect(() => {
    if (view === "crafts") setCraftsSeen(true);
  }, [view]);
  const icons = useIcons();
  const follow = (g: Guide) => {
    setGuide(g);
    setPoolId(g.poolId);
    if (g.base) setBaseName(g.base);
    setIlvl(g.ilvl);
    setView("emulator");
  };
  // A recipe's "Craft it in the emulator": its base, item level and starting item, not guided.
  // Also a pasted item on another base / item level (`pasteItem`): put in once the emulator is there.
  const [tryReq, setTryReq] = useState<{ poolId: string; base: string; ilvl: number; item: Item; history: HistoryEntry[]; msg: string | null; note?: string } | null>(null);
  // What an item pasted into the emulator was read as (`pasteItem`), and the paste box's text.
  const [pasteNote, setPasteNote] = useState<string | null>(null);
  const [pasteText, setPasteText] = useState("");
  // A recipe (the Craft of Exile import) followed on the emulator (recipePlay.ts): its script replayed from the attempt's
  // seed; `n` = the attempt (1, 2, …).
  const [tried, setTried] = useState<{ recipe: Recipe; poolId: string; base: string; seed: number; n: number; basePrice: number } | null>(null);
  const tryRecipe = (r: Recipe, rp: Pool, basePrice?: number) => {
    const b = groups?.flatMap((g) => g.bases).find((x) => x.name === r.poolName);
    if (!b) return;
    const seed = 1 + Math.floor(Math.random() * 2 ** 30);
    const it = attemptStart(r, rp, seed);
    setGuide(null);
    setTried({ recipe: r, poolId: b.id, base: r.baseItem, seed, n: 1, basePrice: basePrice ?? r.basePriceDiv });
    // The starting item is bought: counted at the recipe's price, like a solve's base.
    setTryReq({
      poolId: b.id,
      base: r.baseItem,
      ilvl: it.ilvl,
      item: it,
      history: [{ before: it, label: `${r.name}: its starting item`, used: [RESTART_ITEM_USE], price: basePrice ?? r.basePriceDiv }],
      msg: `${r.name}: its starting item. The panel on the right plays its steps.`,
    });
    setPoolId(b.id);
    setBaseName(r.baseItem);
    setIlvl(it.ilvl);
    setView("emulator");
  };
  const followSaved = (name: string) => {
    api
      .craftSolveOpen(name)
      .then((o) => follow(guideOf(o.out.id, o.name, o.view, o.out.moves, o.out.startValue)))
      .catch((e) => setErr(String(e)));
  };

  const loadData = useCallback(async () => {
    const st = await api.craftStatus();
    setStatus(st);
    setGroups(st.present ? await api.craftBases() : null);
  }, []);
  useEffect(() => {
    loadData().catch((e) => setErr(String(e)));
  }, [loadData]);
  // a download ends (started here or in the first-run dialog): files may have been saved even on an error
  useEffect(() => onDownloadEnd("craft", () => void loadData().catch(() => {})), [loadData]);

  useEffect(() => {
    if (!league) return;
    let live = true;
    api
      .market(league, "Divine Orb")
      .then((rows: MarketRow[]) => {
        if (!live) return;
        setPrices(divPrices(rows));
        setLiquidity(new Map(rows.map((r) => [r.name, { hours: r.hours_traded_24h, volDiv: r.vol_24h, changePct: r.change_pct }])));
      })
      .catch(() => live && setPrices(new Map()));
    return () => {
      live = false;
    };
  }, [league, refreshKey]);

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
    return items.find((i) => i.name === baseName) ?? [...items].filter((i) => !i.legacy).sort((a, b) => b.drop_level - a.drop_level)[0] ?? items[0];
  }, [pool, baseName]);

  // A new item; while following a solve on this base, its price counts in "Used" (the solve's
  // expected cost includes every base bought, the first one too).
  const guideRef = useRef(guide);
  guideRef.current = guide;
  // The skill a new base grants where the base grants one of a list (Absent Amulets …): the followed
  // solve's, else the one picked last for this base (pref craft.granted.<base>), else one at random.
  const grantedFor = (b: { name: string }) => prefs.getStr(`craft.granted.${b.name}`) || null;
  // A Twisted / Distorted Amulet's notables (it drops with two at random): the followed solve's, else the
  // ones picked last for this base (pref craft.notables.<base>, JSON), else random.
  const notablesFor = (b: { name: string }) => prefs.getJson<string[]>(`craft.notables.${b.name}`, []);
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
    const it = counted && g.restart ? (JSON.parse(JSON.stringify(g.restart.item)) as Item) : newItem(pool, baseItem, ilvl, Math.random, (counted && g.granted) || grantedFor(baseItem), counted && g.notables?.some((n) => n) ? g.notables : notablesFor(baseItem));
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
    if (!tryReq || !pool || !baseItem || pool.base.id !== tryReq.poolId || baseItem.name !== tryReq.base || ilvl !== tryReq.ilvl) return;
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

  // An item pasted into the emulator: the game's Ctrl+Alt+C (or Ctrl+C, a listing, this tab's text) becomes the item
  // in hand on its own base type and item level, read as the Solver reads a pasted item (craftPaste.ts).
  // Not counted in "Used": you have it. A followed solve's panel then says what to do with it; on the
  // same base and item level the solve stays followed and Undo goes back to the item before.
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
        g ? (onGuide ? "The panel on the right says what to do with it." : `The solve you follow is for a ${g.base ?? "base"} at item level ${g.ilvl}, so it can't advise on this item.`) : "",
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
        setTryReq({ poolId: p.base.id, base: b.name, ilvl: it.ilvl, item: it, history: [{ ...entry, before: it }], msg: null, note });
        setPoolId(p.base.id);
        setBaseName(b.name);
        setIlvl(it.ilvl);
      }
    };
    if (pool && pool.base.id === f.poolId) place(pool);
    else api.craftPool(f.poolId).then((p) => (p ? place(p) : fail(`No crafting data for ${f.baseName}.`)), (e) => fail(String(e)));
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
      if (!el || !(el.isContentEditable || el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT")) e.preventDefault();
    };
    document.addEventListener("paste", onPaste);
    document.addEventListener("beforepaste", onBeforePaste);
    return () => {
      document.removeEventListener("paste", onPaste);
      document.removeEventListener("beforepaste", onBeforePaste);
    };
  }, [pasteOn]);

  useEffect(() => prefs.setStr("craft.pool", poolId), [poolId]);
  useEffect(() => {
    if (baseItem) prefs.setStr("craft.base", baseItem.name);
  }, [baseItem]);
  useEffect(() => prefs.set("craft.ilvl", ilvl), [ilvl]);

  const essenceNames = useMemo(() => {
    if (!pool) return [];
    return [...new Set(pool.essences.map((e) => e.essence))].sort((a, b) => {
      const rank = (n: string) => (n.startsWith("Lesser ") ? 0 : n.startsWith("Greater ") ? 2 : n.startsWith("Perfect ") ? 3 : 1);
      const core = (n: string) => n.replace(/^(Lesser|Greater|Perfect) /, "");
      return core(a).localeCompare(core(b)) || rank(a) - rank(b);
    });
  }, [pool]);
  useEffect(() => {
    if (essenceNames.length && !essenceNames.includes(essence)) setEssence(essenceNames[0]);
  }, [essenceNames, essence]);

  const bone = pool ? boneKind(pool.base.item_class) : null;
  // "Altered" is a Collarbone only: on another bone it'd silently mean Ancient with no button lit.
  useEffect(() => {
    if (bone !== "Collarbone" && boneTier >= BONE_TIERS.length) setBoneTier(1);
  }, [bone, boneTier]);
  const itemClass = pool?.base.item_class ?? "";
  const step: Step | null = useMemo(() => {
    const o = omen[kind] || undefined;
    switch (kind) {
      case "transmute":
      case "augment":
        return { kind, tier };
      case "regal":
        return { kind, tier, omen: o as "sinistral" | "dextral" | undefined };
      case "exalt":
        return { kind, tier, omen: o as "sinistral" | "dextral" | "greater" | undefined, ...(catalysing ? { catalysing } : {}) };
      case "liquid":
        return { kind, liquid: liquidName };
      case "instill": {
        const a = pool?.anoints?.find((x) => x.name.toLowerCase() === anointName.trim().toLowerCase());
        return a ? { kind, anoint: a.name, emotions: a.emotions } : null;
      }
      case "catalyst":
        return { kind, catalyst: catalystName, n: catalystN, ...(JEWEL_CLASSES.includes(itemClass) ? { refined: true } : {}) };
      case "flux":
        return fluxTo === "chaos" ? { kind } : { kind, to: fluxTo };
      case "divine":
        return o === "blessed" ? { kind, omen: "blessed" } : { kind };
      case "quality": {
        const c = qualityCurrency(itemClass);
        return c ? { kind, currency: c, n: qualityN } : null;
      }
      case "infuser": {
        const c = infuserFor(itemClass);
        return c ? { kind, infuser: c } : null;
      }
      case "sacrifice": {
        const c = sacrificeOrbFor(itemClass);
        return c ? { kind, orb: c } : null;
      }
      case "vaal":
        return o === "corruption" ? { kind, omen: "corruption" } : { kind };
      case "chaos":
        return { kind, tier, omen: o as "whittling" | "sinistral" | "dextral" | undefined };
      case "alchemy":
        return { kind, omen: o as "sinistral" | "dextral" | undefined };
      case "annul":
        return { kind, omen: o as "greater" | "sinistral" | "dextral" | "light" | undefined };
      case "essence":
        return essence ? { kind, essence, omen: o as "sinistral" | "dextral" | undefined } : null;
      case "desecrate":
        if (!bone) return null;
      {
        const name = boneTier === BONE_TIERS.length && bone === "Collarbone" ? ALTERED_BONE : `${BONE_TIERS[Math.min(boneTier, BONE_TIERS.length - 1)]} ${bone}`;
        return o === "putrefaction" ? { kind, bone: name, putrefaction: true } : { kind, bone: name, omen: o as "sinistral" | "dextral" | undefined };
      }
      default:
        return { kind } as Step;
    }
  }, [kind, tier, omen, essence, bone, boneTier, catalysing, catalystName, catalystN, qualityN, itemClass, liquidName, fluxTo, anointName, pool]);
  // Hinekora's Lock: the locked item's outcome for the selected currency is fixed, so show it.
  const foreseen = useMemo(() => (pool && item?.lock != null && step && step.kind !== "lock" ? applyStep(pool, item, step, Math.random, cfg) : null), [pool, item, step, cfg]);

  const unrevealed = item?.mods.some((m) => m.unrevealed) ?? false;

  // `then`: a second step right after (the solver's bone with a Fracturing Orb before the reveal).
  const use = (planned?: Step, then?: Step) => {
    const s = planned ?? step;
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
    setHistory((h) => [...h, { before: item, label: `Reveal: ${modLines({ ...o.m, rolls: o.m.ranges.map(() => 0.5) })[0]}`, used }]);
    setItem(reveal(item, o, Math.random));
    setRevealOpts(null);
    setEchoes(false);
    setMsg(null);
  };

  // The odds follow a click in a deferred render: some are 4000 simulated uses (Alchemy on a ring
  // ~85 ms in Chromium), which held up the click's own redraw. Dimmed while they catch up.
  const dItem = useDeferredValue(item);
  const dStep = useDeferredValue(step);
  const dCfg = useDeferredValue(cfg);
  const dLord = useDeferredValue(lord);
  const oddsStale = dItem !== item || dStep !== step || dCfg !== cfg || dLord !== lord;
  const odds = useMemo(() => {
    if (!pool || !dItem) return null;
    if (dItem.mods.some((m) => m.unrevealed)) return { rows: revealOdds(pool, dItem, dCfg, dLord || undefined), exact: false, applies: 1, reveal: true };
    if (!dStep) return null;
    return { ...stepOdds(pool, dItem, dStep, dCfg), reveal: false };
  }, [pool, dItem, dStep, dCfg, dLord]);
  const oddsRows = useMemo(() => {
    const q = oddsFilter.trim().toLowerCase();
    return (odds?.rows ?? []).filter((r) => !q || r.text.toLowerCase().includes(q));
  }, [odds, oddsFilter]);

  const spent = useMemo(() => {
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
      return k === SOLD_USE ? (soldN ? sold / soldN : undefined) : k === EXTRACTED_USE ? (prices.get(ASTRID) == null ? undefined : -prices.get(ASTRID)!) : k.endsWith(" (base)") && guide ? guide.basePrice : k === RESTART_ITEM_USE && guide?.restart ? guide.restart.price : k === RESTART_ITEM_USE && tried ? tried.basePrice : prices.get(k);
    };
    for (const [k, c] of n) {
      const p = priceOf(k);
      if (p == null) missing.push(k);
      else div += p * c;
    }
    return { counts: [...n.entries()].sort((a, b) => b[1] - a[1]), div, missing, priceOf };
  }, [history, prices, guide, tried]);
  // The picked currency follows the item's rarity when it changes (a recipe's rare starting item, a
  // guided step): a normal-only orb on a magic or rare item moves to the one that item takes next.
  useEffect(() => {
    const r = item?.rarity;
    if (r == null) return;
    const next: Record<number, Kind> = { 0: "transmute", 1: "augment", 2: "exalt" };
    const fits: Partial<Record<Kind, number[]>> = { transmute: [0], alchemy: [0], augment: [1], regal: [1], exalt: [2], chaos: [2] };
    const f = fits[kind];
    if (f && !f.includes(r)) setKind(next[r] ?? kind);
  }, [item?.rarity]); // eslint-disable-line react-hooks/exhaustive-deps
  // Why the selected currency can't be used on this item: every one of 8 seeded tries refused (a
  // refusal that depends on the roll, e.g. an essence whose removal leaves no room, stays usable).
  const stepBlock = useMemo(() => {
    if (!pool || !item || !step || unrevealed) return null;
    let why: string | null = null;
    for (let seed = 1; seed <= 8; seed++) {
      const r = applyStep(pool, item, step, mulberry32(seed), cfg);
      if (!("error" in r)) return null;
      why = r.error;
    }
    return why;
  }, [pool, item, step, cfg, unrevealed]);
  const stepCost = useMemo(() => {
    if (!step) return null;
    const ps = stepItems(step).map((n) => prices.get(n));
    return ps.every((p) => p != null) ? ps.reduce((s, p) => s + p!, 0) : null;
  }, [step, prices]);

  const download = () => {
    setErr(null);
    downloadCraftData().catch((e) => setErr(String(e)));
  };

  const unweighted = useMemo(() => [...new Set((pool?.mods ?? []).filter((m) => m.unweighted).map((m) => m.text))], [pool]);
  const dataStatus = status && (
    <>
      {status.present ? (
        <>poe2db data, oldest page {status.age_days != null ? `${status.age_days < 1 ? "from today" : `${Math.floor(status.age_days)} d old`}` : "?"}.</>
      ) : (
        <>
          Crafting data isn't downloaded yet ({status.total - status.due} of {status.total} files).
        </>
      )}
      {status.can_refresh && (
        <button
          onClick={download}
          disabled={busy}
          title={`Download the crafting data (about ${Math.ceil((status.due * 5) / 60)} min)`}
        >
          {busy ? (dl.total ? `Downloading ${dl.done} of ${dl.total}…` : "Downloading…") : status.present ? `Update (${status.due})` : "Download crafting data"}
        </button>
      )}
    </>
  );
  const unweightedNote = view === "emulator" && unweighted.length > 0 && (
    <span className="warn-text" title="Their weight is unknown (a placeholder in the data), so they almost never roll here.">
      poe2db gives no weight for {unweighted.join(", ")} on this base (counted as 1).
    </span>
  );
  const dataLine = status && (
    <div className="cr-data muted">
      {dataStatus}
    </div>
  );

  if (!status?.present || !groups) {
    return (
      <main className="craft-empty">
        <div className="empty">
          <p>The Craft tab uses poe2db's PoE2 modifier data: every item class's mod pool with tier levels, spawn weights and roll ranges, plus repoe-fork's base types.</p>
          {dataLine}
          {err && <div className="error">{err}</div>}
        </div>
      </main>
    );
  }

  const tiered = ACTIONS.find((a) => a.kind === kind)?.tiered;
  const subnav = (
    <SubNav
      items={[
        ["emulator", "Emulator", "Craft one item step by step, optionally guided by a solved craft"],
        ["solve", "Solver", "The item you want in, the cheapest way to craft it out"],
        ["crafts", "Crafts", "Your saved solves and the Craft of Exile import, with what one finished item costs"],
        ["search", "Search strings", "A regex for the game's stash / vendor / map device search box from lines you pick: gear mods, waystones, tablets"],
      ]}
      value={view}
      onChange={setView}
    >
      {dataStatus}
    </SubNav>
  );
  const solveView = solveSeen && (
    <div className="tab-keep" hidden={view !== "solve"}>
      <Solver league={league} refreshKey={refreshKey} onPriceCheck={onPriceCheck} onCraft={follow} openReq={openReq} planReq={planReq} liquidity={liquidity} />
    </div>
  );

  const craftsView = craftsSeen && (
    <div className="tab-keep" hidden={view !== "crafts"}>
        <main className="craft-recipes">
          <CraftLibrary
            active={view === "crafts"}
            league={league}
            groups={groups}
            prices={prices}
            liquidity={liquidity}
            cfg={cfg}
            onPriceCheck={onPriceCheck}
            onOpenPlan={(name) => (setOpenReq({ name, n: Date.now() }), setView("solve"))}
            onCraftSaved={followSaved}
            onTry={tryRecipe}
            onPlan={(r) => (setPlanReq({ ...r, n: Date.now() }), setView("solve"))}
            baseFilter={craftsBase}
            onClearBase={() => setCraftsBase(null)}
          />
        </main>
    </div>
  );

  return (
    <>
    {subnav}
    {craftsView}
    {solveView}
    {view === "search" && <SearchStrings />}
    {emuSeen && (
    <div className="tab-keep" hidden={view !== "emulator"}>
    <main className="craft">
      <section className="cr-left">
        <div className="cr-block">
          <div className="cr-label">Base</div>
          <TypeSelect groups={groups} poolId={poolId} onPick={setPoolId} />
          <BaseSelect groups={groups} poolId={poolId} items={pool?.base.items ?? []} value={baseItem?.name ?? ""} order="asc" onPick={(id, name) => (setPoolId(id), setBaseName(name))} />
          {baseItem && item && grantedSkills(baseItem).length > 0 && (
            <label className="row" title="Which skill this base grants. It can't be changed, but it moves the price: pick yours.">
              <span className="field-label">Grants</span>
              <select
                value={itemGranted(item) ?? ""}
                onChange={(e) => {
                  prefs.setStr(`craft.granted.${baseItem.name}`, e.target.value);
                  setItem(withGranted(item, e.target.value));
                }}
              >
                {grantedSkills(baseItem).map((g) => (
                  <option key={g} value={g}>
                    {grantedName(g)}
                  </option>
                ))}
              </select>
            </label>
          )}
          {baseItem && item?.notables?.length && pool?.anoints?.length ? (
            <div className="row" title="This base comes with two random notables. They can't be changed, but they move the price: type yours.">
              <span className="field-label">Allocates</span>
              <NotablePicks
                anoints={pool.anoints}
                values={item.notables}
                onPick={(i, n) => {
                  const next = item.notables!.map((x, j) => (j === i ? n : x));
                  prefs.setJson(`craft.notables.${baseItem.name}`, next);
                  setItem(withNotables(pool, item, next));
                }}
              />
            </div>
          ) : null}
          <label className="row">
            <span className="field-label">Item level</span>
            <input type="number" min={1} max={100} value={ilvl} onChange={(e) => setIlvl(Math.max(1, Math.min(100, Number(e.target.value) || 1)))} style={{ width: 72 }} />
          </label>
        </div>

        <div className="cr-block">
          <div className="cr-label">Currency</div>
          <div className="cr-actions">
            {ACTIONS.map((a) => (
              <button
                key={a.kind}
                className={`${kind === a.kind ? "on" : ""}${UNCONFIRMED_KINDS.has(a.kind) ? " cr-unconf" : ""}`}
                onClick={() => setKind(a.kind)}
                title={UNCONFIRMED_KINDS.has(a.kind) ? `${a.title}\n\n? Some of its odds aren't confirmed (see under Use).` : a.title}
                disabled={
                  (a.kind === "desecrate" && !bone) ||
                  (a.kind === "essence" && !essenceNames.length) ||
                  (a.kind === "liquid" && !JEWEL_CLASSES.includes(itemClass)) ||
                  (a.kind === "catalyst" && !["Rings", "Amulets", ...JEWEL_CLASSES].includes(itemClass)) ||
                  (a.kind === "quality" && !qualityCurrency(itemClass)) ||
                  (a.kind === "infuser" && !infuserFor(itemClass)) ||
                  (a.kind === "sacrifice" && !sacrificeOrbFor(itemClass)) ||
                  (a.kind === "instill" && !pool?.anoints?.length)
                }
              >
                {a.label}
              </button>
            ))}
          </div>
          {tiered && (
            <div className="seg seg-fill">
              {TIERS.map((t, i) => (
                <button key={t} className={tier === i ? "on" : ""} onClick={() => setTier(i as Tier)} title={i ? `Only mods of level ≥ ${i === 1 ? "35 (44 for Transmutation / Augmentation)" : "50 (70)"}` : undefined}>
                  {t}
                </button>
              ))}
            </div>
          )}
          {kind === "essence" && (
            <select value={essence} onChange={(e) => setEssence(e.target.value)}>
              {essenceNames.map((n) => (
                <option key={n}>{n}</option>
              ))}
            </select>
          )}
          {kind === "desecrate" && bone && (
            // the tier only ("Preserved"): the bone is the base's (its name is on the Use button); equal
            // widths on one line, so picking Bone doesn't widen the column
            <div className="seg seg-fill">
              {BONE_TIERS.map((t, i) => (
                <button key={t} className={boneTier === i ? "on" : ""} onClick={() => setBoneTier(i)} title={`${t} ${bone}`}>
                  {t}
                </button>
              ))}
              {bone === "Collarbone" && (pool?.otherworldly?.length ?? 0) > 0 && (
                <button className={`${boneTier === BONE_TIERS.length ? "on" : ""} cr-unconf`} onClick={() => setBoneTier(BONE_TIERS.length)} title="Altered Collarbone: can also offer otherworldly mods (how often is unknown)">
                  Altered
                </button>
              )}
            </div>
          )}
          {kind === "instill" && pool?.anoints?.length ? <AnointPicker anoints={pool.anoints} value={anointName} onChange={setAnointName} prices={prices} /> : null}
          {kind === "liquid" && (
            <select value={liquidName} onChange={(e) => setLiquidName(e.target.value)}>
              {Object.entries(pool ? liquidOptions(pool) : {}).map(([n, opts]) => (
                <option key={n} value={n}>
                  {n} ({opts.map((o) => o.text.replace("#% ", "").replace("+# ", "+1 ")).join(" / ")})
                </option>
              ))}
            </select>
          )}
          {kind === "catalyst" && (
            <div className="cr-row">
              <select value={catalystName} onChange={(e) => setCatalystName(e.target.value)} title="Each catalyst type favours mods with its tag; a new type replaces the old quality">
                {Object.entries(CATALYSTS).map(([n, tags]) => (
                  <option key={n} value={n}>
                    {JEWEL_CLASSES.includes(itemClass) ? "Refined " : ""}
                    {n} Catalyst ({tags.join(", ")})
                  </option>
                ))}
              </select>
              <label className="numin" title="Catalysts used: 1% quality each (assumed), up to 20% (40% with Essence of the Breach)">
                ×
                <input type="number" min={1} max={40} value={catalystN} onChange={(e) => setCatalystN(Math.max(1, Math.min(40, Number(e.target.value) || 1)))} style={{ width: 52 }} />
              </label>
            </div>
          )}
          {kind === "flux" && (
            <select value={fluxTo} onChange={(e) => setFluxTo(e.target.value as FluxTo)}>
              {(Object.keys(FLUX_NAMES) as FluxTo[]).map((t) => (
                <option key={t} value={t}>
                  {FLUX_NAMES[t]} ({t === "chaos" ? "fire / cold / lightning" : (["fire", "cold", "lightning"] as const).filter((e) => e !== t).join(" / ")} resistance → {t})
                </option>
              ))}
            </select>
          )}
          {kind === "quality" && (
            <label className="numin" title="Uses: 1% quality each (assumed), up to 20%">
              {qualityCurrency(itemClass)} ×
              <input type="number" min={1} max={MAX_ITEM_QUALITY} value={qualityN} onChange={(e) => setQualityN(Math.max(1, Math.min(MAX_ITEM_QUALITY, Number(e.target.value) || 1)))} style={{ width: 52 }} />
            </label>
          )}
          {OMENS[kind] && (
            <select value={omen[kind] ?? ""} onChange={(e) => setOmen({ ...omen, [kind]: e.target.value })}>
              <option value="">No omen</option>
              {OMENS[kind]!.map((o) => (
                <option key={o} value={o}>
                  {o === "putrefaction" ? "Omen of Putrefaction (replaces every mod, corrupts)" : OMEN_NAMES[kind]![o]}
                </option>
              ))}
            </select>
          )}
          {kind === "exalt" && (
            <label className="cr-check" title="Omen of Catalysing Exaltation: the slam uses up the catalyst quality to favour mods with its tag (strength is a setting)">
              <input type="checkbox" checked={catalysing} onChange={(e) => setCatalysing(e.target.checked)} />
              <span>
                Omen of Catalysing Exaltation
                {item?.catalyst ? ` (${item.catalyst.quality}% ${item.catalyst.name})` : " (no catalyst quality)"}
              </span>
            </label>
          )}
          <button className="cr-use" onClick={() => use()} disabled={!step || !item || unrevealed || !!stepBlock} title={unrevealed ? "Reveal the desecrated mod first" : stepBlock ?? undefined}>
            Use {step ? stepLabel(step) : "…"}
            {stepCost != null && <span className="cr-cost"> · {fmtPrice(stepCost)} div</span>}
          </button>
          {stepBlock && <div className="cr-why">Can't use it on this item: {stepBlock}</div>}
          {step && unconfirmed(step).length > 0 && (
            <div className="cr-unconfirmed">
              <b>Not confirmed:</b>
              <ul>
                {unconfirmed(step).map((r) => (
                  <li key={r}>{r}</li>
                ))}
              </ul>
            </div>
          )}
          {foreseen && (
            <div className="cr-foreseen" title="Hinekora's Lock: what this currency will do; using anything removes the lock">
              <div className="cr-label">Foreseen with Hinekora's Lock</div>
              {"error" in foreseen ? (
                <div className="muted">{foreseen.error}</div>
              ) : (
                <>
                  {foreseen.note && <div>{foreseen.note}</div>}
                  {foreseen.item.mods
                    .filter((m) => !m.unrevealed)
                    .map((m, i) => (
                      <div key={i} className={item!.mods.includes(m) ? "muted" : ""}>
                        {m.affix === "prefix" ? "P" : "S"} {modLines(m).join(", ")}
                      </div>
                    ))}
                </>
              )}
            </div>
          )}
          {msg && <div className="cr-msg">{msg}</div>}
        </div>

        <details className="cr-block">
          <summary>Settings and assumptions</summary>
          <label className="numin" title="poe2db lists desecrated-only mods at weight 1; this is the weight each gets in reveal options">
            Desecrated mod weight
            <input type="number" min={0} value={cfg.desecratedWeight} onChange={(e) => setCfg({ ...cfg, desecratedWeight: Math.max(0, Number(e.target.value) || 0) })} style={{ width: 80 }} />
          </label>
          <label className="numin" title="The weight each otherworldly mod gets (unknown in the data)">
            Otherworldly mod weight
            <input type="number" min={0} value={cfg.otherworldlyWeight ?? 1000} onChange={(e) => setCfg({ ...cfg, otherworldlyWeight: Math.max(0, Number(e.target.value) || 0) })} style={{ width: 80 }} />
          </label>
          <div className="numin">Vaal odds (none / reroll / enchant / socket)</div>
          <div className="cr-vaal">
            {cfg.vaalOdds.map((v, i) => (
              <input
                key={i}
                type="number"
                min={0}
                value={v}
                onChange={(e) => {
                  const o = [...cfg.vaalOdds] as Settings["vaalOdds"];
                  o[i] = Math.max(0, Number(e.target.value) || 0);
                  setCfg({ ...cfg, vaalOdds: o });
                }}
              />
            ))}
          </div>
          <ul className="cr-assume muted">
            {ASSUMPTIONS.map((a) => (
              <li key={a}>{a}</li>
            ))}
          </ul>
        </details>
        {unweightedNote && <div className="cr-block cr-data muted">{unweightedNote}</div>}
        {err && <div className="error">{err}</div>}
      </section>

      <section className="cr-mid">
        {item && (
          <CraftItemCard
            item={item}
            meta={
              <>
                {pool?.base.item_class} · item level {item.ilvl} · {RARITY[item.rarity]}
                {item.catalyst && ` · ${item.catalyst.name} quality ${item.catalyst.quality}% (max ${maxQuality(item)})`}
                {(item.craftedLimit ?? 1) > 1 && " · Astrid's Creativity"}
                {item.quality ? ` · quality ${item.quality}%` : ""}
                {item.sanctified && " · sanctified"}
                {item.lock != null && " · Hinekora's Lock"}
              </>
            }
          />
        )}

        {unrevealed && (
          <div className="cr-reveal">
            <div className="cr-label">Reveal the desecrated mod</div>
            <div className="cr-row">
              <select value={lord} onChange={(e) => setLord(e.target.value as Lord | "")}>
                <option value="">No lord omen</option>
                {(Object.keys(LORD_OMEN) as Lord[]).map((l) => (
                  <option key={l} value={l}>
                    {LORD_OMEN[l]} ({l})
                  </option>
                ))}
              </select>
              <label className="check small-label" title="Must be active before the reveal; it's used up either way">
                <input type="checkbox" checked={echoOmen} disabled={!!revealOpts} onChange={(e) => setEchoOmen(e.target.checked)} /> Omen of Abyssal Echoes
              </label>
              <button onClick={() => drawReveal(false)} disabled={!!revealOpts}>
                Reveal
              </button>
              {revealOpts && echoOmen && !echoes && (
                <button onClick={() => drawReveal(true)} title="Draw three new options once (the Omen of Abyssal Echoes is already active)">
                  Reroll (Abyssal Echoes)
                </button>
              )}
            </div>
            {revealOpts && (
              <div className="cr-opts">
                {revealOpts.length === 0 && <div className="muted">No mod fits this slot.</div>}
                {revealOpts.map((o, i) => (
                  <button key={i} className="cr-opt" onClick={() => choose(o)}>
                    <span className="muted">T{o.m.tier}</span> {rangeText(o.m)}
                    {lordOf(o.m) && <span className="badge">{lordOf(o.m)}</span>}
                    {o.otherworldly ? <span className="badge cr-wflag" title={WEIGHT_FLAG_TEXT.otherworldly}>otherworldly ?</span> : o.desecratedOnly && <span className="badge cr-wflag" title={WEIGHT_FLAG_TEXT.desecrated}>desecrated ?</span>}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        <div className="cr-row cr-main-actions">
          <button className="primary" disabled={!item || unrevealed} onClick={() => item && onPriceCheck(itemText(item))} title="Fill the Trade tab's filters from this item (nothing is searched yet)">
            Price check on Trade tab
          </button>
          <button disabled={!item} onClick={() => item && copyText(itemText(item))} title="Copy the item as advanced item text">
            Copy item text
          </button>
          <button disabled={!history.length} onClick={undo}>
            Undo
          </button>
          <button onClick={startOver}>Start over</button>
          {item && !unrevealed && <PutOnPlan text={itemText(item)} />}
        </div>
        <div className="cr-paste">
          <textarea
            className="rc-paste"
            rows={1}
            value={pasteText}
            spellCheck={false}
            placeholder="Paste an item from the game to craft on it (Ctrl+V)"
            title="Paste an item copied in game (Ctrl+Alt+C) to craft on it"
            onChange={(e) => {
              const t = e.target.value;
              setPasteText(t);
              if (looksLikeItem(t)) pasteItem(t);
            }}
          />
          {pasteNote && <div className="muted small-label">{pasteNote}</div>}
        </div>

        <div className="cr-spent">
          <div className="cr-label">
            Used{history.length ? ` · ${history.length} step${history.length === 1 ? "" : "s"}` : ""}
            {spent.counts.length > 0 && (
              <span className="cr-total">
                {" "}
                · {fmtPrice(spent.div)} div{spent.missing.length ? " + unpriced" : ""}
              </span>
            )}
          </div>
          {spent.counts.length === 0 && <div className="muted small-label">Nothing yet. Prices come from the Currency Exchange valuation (24 h).</div>}
          {spent.counts.map(([n, c]) => (
            <div key={n} className="cr-used">
              <span>
                <CurIcon name={n} icons={icons} size={18} /> {c} × {n}
              </span>
              <span className="muted">{spent.priceOf(n) != null ? `${fmtPrice(spent.priceOf(n)! * c)} div` : "no exchange price"}</span>
            </div>
          ))}
          {history.length > 0 && (
            // The last 40 steps (a guided "Play on" can take thousands); the rest folded.
            <ol className="cr-history muted" start={Math.max(1, history.length - 39)}>
              {history.length > 40 && <li className="cr-history-more">… {history.length - 40} earlier steps</li>}
              {history.slice(-40).map((h, i) => (
                <li key={i}>{h.label}</li>
              ))}
            </ol>
          )}
        </div>
      </section>

      <section className="cr-right">
        {pool && (
          <CraftGuide
            guide={guide}
            pool={pool}
            base={baseItem}
            ilvl={ilvl}
            item={item}
            cfg={cfg}
            revealOpts={revealOpts}
            onDraw={() => drawReveal(false)}
            onReveal={choose}
            onApply={applyMany}
            onPickCraft={() => (setCraftsBase({ id: pool.base.id, name: pool.base.name }), setView("crafts"))}
            onStop={() => setGuide(null)}
            tried={tried && pool.base.id === tried.poolId && baseItem?.name === tried.base ? tried : null}
            onStopTried={() => setTried(null)}
            onNewAttempt={() => {
              if (!tried || !pool) return;
              const seed = 1 + Math.floor(Math.random() * 2 ** 30);
              const it = attemptStart(tried.recipe, pool, seed);
              setTried({ ...tried, seed, n: tried.n + 1 });
              // `before` is the attempt that ended, so Undo puts it back (it kept the new item and dropped its charge)
              setHistory((h) => [
                ...h,
                { before: item ?? it, label: `${tried.recipe.name}: another starting item`, used: [RESTART_ITEM_USE], price: tried.basePrice, triedBefore: { seed: tried.seed, n: tried.n } },
              ]);
              setItem(it);
              setMsg(null);
              setRevealOpts(null);
            }}
            onSwitch={() => guide && follow(guide)}
          />
        )}
        <div className="cr-odds-head">
          <div>
            <b>{odds?.reveal ? "Reveal options" : step ? stepLabel(step) : "Odds"}</b>
            <div className="muted small-label">
              {odds?.reveal
                ? "chance each mod is among the three options (estimated)"
                : !odds || !odds.rows.length
                  ? odds && odds.applies === 0
                    ? "can't be used on this item"
                    : "adds no mod"
                  : odds.exact
                    ? <span title="Exact, from poe2db's community spawn weights">chance the next use adds each mod</span>
                    : <span title="Estimated from 4000 tries">chance the result has each new mod</span>}
            </div>
            {(() => {
              const n = (odds?.rows ?? []).filter((r) => r.weight).length;
              return n > 0 ? (
                <div className="cr-wflag small-label" title="Their weights are unknown, so these chances (and the others around them) are estimates">
                  {n} {n === 1 ? "mod's" : "mods'"} weight not confirmed (marked "weight ?")
                </div>
              ) : null;
            })()}
          </div>
          <input placeholder="filter mods" value={oddsFilter} onChange={(e) => setOddsFilter(e.target.value)} />
        </div>
        {oddsRows.length === 0 ? (
          oddsFilter && odds?.rows.length ? <div className="cr-odds-empty muted small-label">No mod matches “{oddsFilter}”.</div> : null
        ) : (
        <div className="tablewrap">
          <table className="cr-odds" style={oddsStale ? { opacity: 0.5 } : undefined}>
            <thead>
              <tr>
                <th>Mod</th>
                <th>Side</th>
                <th className="num">Chance</th>
                <th>Best tiers</th>
              </tr>
            </thead>
            <tbody>
              {oddsRows.map((r) => (
                <OddsLine key={r.key} r={r} />
              ))}
            </tbody>
          </table>
        </div>
        )}
      </section>
    </main>
    </div>
    )}
    </>
  );
}

/** Mod text with each `#` shown as its range: "+(100–119) to maximum Life". */
const rangeText = (m: { text: string; ranges: [number, number][] }) => {
  let i = 0;
  return m.text.replace(/#/g, () => {
    const r = m.ranges[i++];
    return r ? (r[0] === r[1] ? String(r[0]) : `(${r[0]}–${r[1]})`) : "#";
  });
};

const fmtOdds = (p: number) => { const x = 1 / p; return x < 1000 ? String(Math.round(x)) : x.toLocaleString("en-US", { maximumFractionDigits: 0 }); };
const pctOdds = (p: number) => (p >= 0.1 ? `${Math.round(p * 100)}%` : p >= 0.001 ? `${(p * 100).toFixed(1)}%` : `${(p * 100).toPrecision(2)}%`);

/** A mod's lines with each value followed by its range, muted: "+112(100–119) to maximum Life". */
function modRangeLines(m: ItemMod, mult: number) {
  let i = 0;
  return splitLines(m.text).map((line) => {
    const pieces = line.split("#");
    const parts: React.ReactNode[] = [];
    pieces.forEach((p, j) => {
      parts.push(p);
      if (j === pieces.length - 1) return;
      const r = m.ranges[i];
      const v = modValue(m, i, mult);
      i++;
      if (!r) return void parts.push("#");
      parts.push(String(v));
      if (r[0] !== r[1] && !m.fixed)
        parts.push(<span key={j} className="cr-range">({scaleValue(Math.min(r[0], r[1]), mult)}–{scaleValue(Math.max(r[0], r[1]), mult)})</span>);
    });
    return parts;
  });
}

function ModRow({ m, mult = 1 }: { m: ItemMod; mult?: number }) {
  if (m.unrevealed)
    return (
      <CardLine kind="unrevealed" tag={m.affix === "prefix" ? "P" : "S"}>
        Unrevealed desecrated {m.affix}
      </CardLine>
    );
  const lines = modRangeLines(m, mult);
  const ranges = m.ranges.map((r) => (r[0] === r[1] ? `${r[0]}` : `${r[0]}–${r[1]}`)).join(", ");
  const odds = divineOdds(m);
  return (
    <CardLine
      kind={m.fractured ? "fractured" : m.desecrated ? "desecrated" : m.crafted ? "crafted" : "explicit"}
      tag={`${m.affix === "prefix" ? "P" : "S"}${m.tier}`}
      title={`${m.affix}, tier ${m.tier}, mod level ${m.level}${ranges ? `, range ${ranges}` : ""}${m.ranges.length < (m.text.match(/#/g) ?? []).length ? " (some values aren't in the data)" : ""}`}
      extra={
        <>
          {odds &&
            (odds.atTop ? (
              <span className="badge cr-roll-top" title="Every value is at the top of its range">
                top roll
              </span>
            ) : (
              <span className="cr-roll" title={`A Divine Orb rolls this to the top 1 in ${fmtOdds(odds.top)}, and at least this high ${pctOdds(odds.atLeast)} of the time.`}>
                top 1 in {fmtOdds(odds.top)}
              </span>
            ))}
          {m.fractured && <span className="badge">fractured</span>}
          {m.desecrated && <span className="badge">desecrated</span>}
          {m.crafted && <span className="badge">crafted</span>}
          {mult !== 1 && (
            <span className="badge" title="Catalyst quality on this ring or amulet raises this mod's values (rounded down)">
              +{Math.round((mult - 1) * 100)}% quality
            </span>
          )}
          {m.essence && <span className="badge">{m.essence.replace(/^(Lesser |Greater |Perfect )?Essence of /, "")}</span>}
        </>
      }
    >
      {lines.map((l, i) => (
        <div key={i}>{l}</div>
      ))}
    </CardLine>
  );
}

/** An emulator item as an ItemCard: properties, enchant, implicits, prefixes then suffixes with their
 *  tiers, open slots, sockets and corruption (the Craft emulator, Crafts' example items). */
/** An emulator item as a card; `name` null leaves out the rare's "Crafted Item" line (an example item under its own heading). */
export function CraftItemCard({ item, meta, size, className, name }: { item: Item; meta?: ReactNode; size?: "full" | "compact"; className?: string; name?: null }) {
  const slots = openSlots(item);
  const mods = [...item.mods.filter((m) => m.affix === "prefix"), ...item.mods.filter((m) => m.affix === "suffix")];
  const props = propertyLines(item);
  return (
    <ItemCard rarity={RARITY_BY_INDEX[item.rarity]} name={item.rarity === 2 && name !== null ? "Crafted Item" : undefined} base={item.baseName} meta={meta} size={size} className={className} copy={() => itemText(item)}>
      {props.length > 0 && (
        <CardSection kind="property">
          {props.map((l) => (
            <CardLine key={l}>{l}</CardLine>
          ))}
        </CardSection>
      )}
      {(item.enchant || item.anoint || item.notables?.length) && (
        <CardSection kind="enchant">
          {item.notables?.map((n) => (
            <CardLine key={`n-${n}`} extra={<span title="Dropped with it (Twisted / Distorted Amulet: two random notables)">base</span>}>
              {anointLine(n)}
            </CardLine>
          ))}
          {item.anoint && <CardLine key="anoint">{anointLine(item.anoint)}</CardLine>}
          {item.enchant && modLines(item.enchant).map((l) => (
            <CardLine key={l} extra={item.enchant!.upgraded ? <span title="Orb of Sacrifice: the upgraded values aren't in the data">upgraded</span> : undefined}>
              {l}
            </CardLine>
          ))}
        </CardSection>
      )}
      {item.implicits.length > 0 && (
        <CardSection kind="implicit">
          {item.implicits.map((m, i) => (
            <CardLine key={i}>{modLines(m)[0]}</CardLine>
          ))}
        </CardSection>
      )}
      <CardSection tags>
        {item.rarity === 0 && <CardLine kind="placeholder">No mods (normal item)</CardLine>}
        {mods.map((m, i) => (
          <ModRow key={i} m={m} mult={catalystMult(item, m)} />
        ))}
        {item.rarity > 0 && (slots.prefix > 0 || slots.suffix > 0) && (
          <CardLine kind="note">
            open: {slots.prefix} prefix{slots.prefix === 1 ? "" : "es"}, {slots.suffix} suffix{slots.suffix === 1 ? "" : "es"}
          </CardLine>
        )}
      </CardSection>
      {(item.corrupted || item.extraSockets > 0) && (
        <CardSection>
          {item.extraSockets > 0 && <CardLine kind="property">+{item.extraSockets} socket</CardLine>}
          {item.corrupted && <CardLine kind="corrupted">Corrupted</CardLine>}
        </CardSection>
      )}
    </ItemCard>
  );
}

function OddsLine({ r }: { r: OddsRow }) {
  const tiers = [...r.byTier.entries()].sort((a, b) => a[0] - b[0]).slice(0, 3);
  return (
    <tr>
      <td title={r.weight ? `${r.text}\n\n${WEIGHT_FLAG_TEXT[r.weight]}` : r.text}>
        {r.text}
        {r.weight && <span className="cr-wflag"> weight ?</span>}
      </td>
      <td className="muted" title={r.affix}>{r.affix === "prefix" ? "P" : r.affix === "suffix" ? "S" : r.affix}</td>
      <td className="num">{pct(r.p)}</td>
      <td className="muted small-label cr-tiers" title={[...r.byTier.entries()].sort((a, b) => a[0] - b[0]).map(([t, p]) => `T${t} ${pct(p)}`).join("\n")}>
        {tiers.map(([t, p]) => (
          <span key={t} className="cr-tier">
            T{t} {pct(p)}
          </span>
        ))}
      </td>
    </tr>
  );
}
