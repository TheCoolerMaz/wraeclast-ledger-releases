/**
 * Crafting emulator over poe2db's modifier data (`craft_pool`, see src-tauri/src/craft). One step
 * at a time on one item, like the in-game bench: the UI keeps the history for undo.
 *
 * Rules (from the currency/omen texts):
 * - Magic items hold 1 prefix + 1 suffix, rares half the base's affix total each (3 + 3; jewels
 *   2 + 2). A base's "-N Prefix / Suffix Modifier allowed" lowers both (an Absent Amulet is 0 + 0
 *   magic, 2 + 2 rare).
 * - A new mod is drawn by spawn weight from tiers whose level ≤ item level, whose side has room
 *   and whose mod group isn't already on the item.
 * - Greater/Perfect currency only draws tiers at or above a minimum mod level (TieredCurrency):
 *   Transmutation/Augmentation 44/70, Regal/Exalted/Chaos 35/50.
 * - "Removes a random modifier" picks uniformly among the removable (non-fractured) mods.
 * - Essences: Lesser/normal/Greater make a magic item rare and add their mod; Perfect and
 *   corrupted-type ones remove a random mod from a rare first.
 * - Desecration (bones): rare only, one desecrated mod per item; Gnawed bones need item level
 *   ≤ 64, Ancient ones a mod level ≥ 40. The mod stays unrevealed until it is revealed: three
 *   options, you take one.
 * - Fracturing Orb locks a random mod on a rare with ≥ 4 mods. Divine Orb rerolls values. Vaal
 *   Orb corrupts with one of four outcomes (odds are a setting).
 * Unverified simplifications are in ASSUMPTIONS and shown in the UI.
 */

export interface PoolMod {
  id: string;
  /** "+# to maximum Life"; hybrids join their lines with ", ". */
  text: string;
  affix: "prefix" | "suffix" | "corrupted";
  families: string[];
  tags: string[];
  level: number;
  weight: number;
  /** 1 = the highest-level tier of this mod on this base. */
  tier: number;
  /** One [min, max] per `#`. */
  ranges: [number, number][];
  lord: string | null;
  /** Tags the mod puts on the item (poe2db `adds_no`). */
  adds?: string[];
  /** Tags that block it when another mod on the item adds them. */
  blocks?: string[];
  /** poe2db gives it a placeholder weight (1) where the rest of the pool weighs hundreds. */
  unweighted?: boolean;
}
interface EssenceMod {
  essence: string;
  removes: boolean;
  /** An Alloy: removes a mod like a Perfect essence, then adds its mod as a crafted mod. */
  alloy?: boolean;
  m: PoolMod;
}
export interface BaseItem {
  name: string;
  drop_level: number;
  properties: Record<string, number>;
  implicits: string[];
  legacy: boolean;
}
export interface Base {
  id: string;
  name: string;
  item_class: string;
  max_affix: number;
  items: BaseItem[];
}
export interface BaseGroup {
  name: string;
  bases: Base[];
}
export interface Pool {
  base: Base;
  mods: PoolMod[];
  essences: EssenceMod[];
  desecrated: PoolMod[];
  corrupted: PoolMod[];
  /** Upgraded corruption enchantments (Orbs of Sacrifice); absent in older fixtures. */
  upgrades?: PoolMod[];
  /** Jewels' Liquid Emotions (`essence` = the liquid's name). */
  liquids?: EssenceMod[];
  /** Altered Collarbone's "otherworldly" mods (poe2db's `breach_otherworldly` table; weight 1 there = unknown). */
  otherworldly?: PoolMod[];
  /** Amulets' anointments (poe2db's "Liquid Emotions Passives"); absent elsewhere and in older fixtures. */
  anoints?: Anoint[];
}
/** One anointment: the notable an instill of three Distilled Emotions allocates (`only` = not on the tree). */
export interface Anoint {
  name: string;
  emotions: string[];
  lines: string[];
  only?: boolean;
}

export type Side = "prefix" | "suffix";
export interface ItemMod {
  id: string;
  text: string;
  affix: Side;
  families: string[];
  tags: string[];
  level: number;
  tier: number;
  ranges: [number, number][];
  /** One roll in 0..1 per range. */
  rolls: number[];
  fractured?: boolean;
  desecrated?: boolean;
  /** A desecrated mod not revealed yet (takes a slot, has no text). */
  unrevealed?: boolean;
  /** Unrevealed by an Altered Collarbone: its reveal can offer otherworldly mods. */
  altered?: boolean;
  essence?: string;
  /** Added by an Alloy. */
  crafted?: boolean;
  /** Values set outright (sanctified: the rolled value × 0.8–1.2, may leave the range); overrides `rolls`. */
  fixed?: number[];
  /** A corruption enchant upgraded by an Orb of Sacrifice (the upgraded values aren't in the data). */
  upgraded?: boolean;
  /** Tags the mod puts on the item (see `exclusivityBlocks`). */
  adds?: string[];
}
export interface Implicit {
  /** Text with `#` where the ranges were. */
  text: string;
  ranges: [number, number][];
  rolls: number[];
}
export interface Item {
  baseName: string;
  itemClass: string;
  ilvl: number;
  /** 0 normal, 1 magic, 2 rare. */
  rarity: 0 | 1 | 2;
  props: Record<string, number>;
  implicits: Implicit[];
  mods: ItemMod[];
  /** Rare affix limits per side. */
  rareLimit: number;
  /** The base's own change to the affix limits, [prefix, suffix] ("-1 Suffix Modifier allowed"); see `limit`. */
  limitDelta?: [number, number];
  corrupted: boolean;
  enchant: ItemMod | null;
  extraSockets: number;
  /** Crafted (Alloy) mods the item may hold: 1, 2 with Astrid's Creativity socketed. */
  craftedLimit?: number;
  /** Catalyst quality on a ring or amulet (one type at a time). */
  catalyst?: { name: string; quality: number };
  /** Item quality (weapons, armour); 20 at most from quality currency, up to 10 more with a Vaal infuser. */
  quality?: number;
  /** Sanctified (Divine Orb + Omen of Sanctification): no further modification but corruption. */
  sanctified?: boolean;
  /** Hinekora's Lock: the next currency's result is fixed by this seed, so it can be foreseen. */
  lock?: number;
  /** The anointed notable (amulets: "Allocates X" as an enchantment), from an instill of three Distilled Emotions. */
  anoint?: string;
  /** The notables a Twisted / Distorted Amulet drops with (random, `baseNotables`), "Allocates X" each. */
  notables?: string[];
}

export type Tier = 0 | 1 | 2; // base, Greater, Perfect
/** What a flux turns resistances into: Void (chaos), Blazing (fire), Chilling (cold), Crackling (lightning). */
export type FluxTo = "chaos" | "fire" | "cold" | "lightning";
export const FLUX_NAMES: Record<FluxTo, string> = {
  chaos: "Void Flux",
  fire: "Blazing Flux",
  cold: "Chilling Flux",
  lightning: "Crackling Flux",
};
export type Lord = "Ulaman" | "Amanamu" | "Kurgal";
export type Step =
  | { kind: "transmute"; tier: Tier }
  | { kind: "augment"; tier: Tier }
  | { kind: "regal"; tier: Tier; omen?: "sinistral" | "dextral" }
  | { kind: "alchemy"; omen?: "sinistral" | "dextral" }
  | { kind: "exalt"; tier: Tier; omen?: "sinistral" | "dextral" | "greater"; catalysing?: boolean }
  | { kind: "catalyst"; catalyst: string; n: number; refined?: boolean }
  /** `whittle`: Omen of Whittling alongside a side omen (Dextral Erasure along with Whittling takes the
   *  lowest suffix). */
  | { kind: "chaos"; tier: Tier; omen?: "whittling" | "sinistral" | "dextral"; whittle?: boolean }
  | { kind: "annul"; omen?: "greater" | "sinistral" | "dextral" | "light" }
  | { kind: "essence"; essence: string; omen?: "sinistral" | "dextral" }
  | { kind: "desecrate"; bone: string; omen?: "sinistral" | "dextral"; putrefaction?: boolean }
  | { kind: "flux"; to?: FluxTo }
  | { kind: "liquid"; liquid: string }
  | { kind: "fracture" }
  | { kind: "divine"; omen?: "blessed" }
  | { kind: "vaal"; omen?: "corruption" }
  | { kind: "astrid" }
  | { kind: "quality"; currency: string; n: number }
  | { kind: "infuser"; infuser: string }
  | { kind: "sanctify" }
  | { kind: "lock" }
  | { kind: "sacrifice"; orb: string }
  /** Instill three Distilled Emotions into an amulet: it allocates that notable (`emotions` = the anoint's recipe). */
  | { kind: "instill"; anoint: string; emotions: string[] };

export interface Settings {
  /** Spawn weight of each desecrated mod in reveal options (poe2db lists them all as 1). */
  desecratedWeight: number;
  /** Vaal outcome odds: no change, reroll values, add enchantment, add socket. */
  vaalOdds: [number, number, number, number];
  /** Omen of Catalysing Exaltation: weight multiplier for mods matching the catalyst at 20% quality (unknown; a community estimate is about five times). */
  catalysingFactor: number;
  /** Spawn weight of each otherworldly mod in an Altered Collarbone's reveal (poe2db lists them as 1: unknown). */
  otherworldlyWeight?: number;
}
export const DEFAULT_SETTINGS: Settings = {
  desecratedWeight: 1000,
  vaalOdds: [25, 25, 25, 25],
  catalysingFactor: 5,
  otherworldlyWeight: 1000,
};

/**
 * Ring / amulet catalysts and the mod tags they favour (tags as in poe2db's mod type tags; compared
 * case-insensitively with the pool's mod tags). One catalyst adds 1% quality, at most 20% (assumed).
 */
export const CATALYSTS: Record<string, string[]> = {
  Adaptive: ["attribute"],
  Carapace: ["defences"],
  "Chayula's": ["chaos"],
  "Esh's": ["lightning"],
  Flesh: ["life"],
  Necrotic: ["minion"],
  Neural: ["mana"],
  Reaver: ["attack"],
  Sibilant: ["caster"],
  Skittering: ["speed"],
  "Tul's": ["cold"],
  "Uul-Netol's": ["physical"],
  "Xoph's": ["fire"],
};
const MAX_CATALYST_QUALITY = 20;

export const ASSUMPTIONS = [
  "Spawn weights are poe2db's community figures (DropChance); the game files don't ship real weights. Where poe2db gives a mod weight 1 among mods weighing hundreds (cast speed on rings and amulets, ES recharge on ES body armours, a few more) it's a placeholder: kept as 1 and flagged, so those mods almost never roll here.",
  "Desecrated mods have no weights in the data (all 1): each uses the 'desecrated weight' setting in reveal options, which are drawn from the normal pool plus desecrated mods of that side. The setting is relative to a pool whose most common tier weighs 1000 (most gear); on jewels, whose mods all weigh 1 on poe2db, it scales down to match. Every desecrated mod gets the same weight: how they differ is unknown.",
  "A bone picks prefix or suffix 50/50 among sides with room; on a full item a random mod (of the omen's side) is removed first.",
  "Essences apply whatever the item level; an essence with several mods for this base adds one at random.",
  "Perfect, corrupted-type, Abyss and Breach essences remove a random mod from a rare first.",
  "Essence and Alloy mods are crafted mods: an item holds one, two with Astrid's Creativity (regular and Perfect essences together).",
  "Minimum modifier levels are poe2db's item texts: Greater / Perfect Transmutation and Augmentation 44 / 70, Regal, Exalted and Chaos 35 / 50, Ancient bones 40. They never exclude a mod's highest tier for the item level (GGG forum reply on the Perfect Exalted Orb; not on poe2db), and a bone's minimum never touches desecrated mods (seen in game).",
  "Lord omens: one of the three options is that lord's mod; the other two are drawn as usual.",
  "Essence of the Breach's +20% maximum quality raises the catalyst quality cap to 40%; Catalysing Exaltation scales with the quality used.",
  'Fluxes (item text: "Transforms all … Resistance modifiers on an item to equivalent … Resistance modifiers"): Void Flux turns fire / cold / lightning resistance into chaos, Blazing / Chilling / Crackling the other two elements into fire / cold / lightning, each to the same tier number (clamped) with its roll kept ("equivalent": not stated further). Two mods turning into one resistance, or one the item already has, isn\'t modelled (refused).',
  'Refined catalysts (item text: "Adds quality that enhances … modifiers on a jewel") work on jewels as the ring / amulet catalysts do: 1% each (assumed), at most 20% (assumed), favouring the same tags under Omen of Catalysing Exaltation.',
  'Omen of the Blessed (item text: "your next Divine Orb will only reroll Implicit Modifiers"): the Divine rerolls the base\'s implicit values, nothing else.',
  "Altered Collarbone (item text: \"Desecrates a Rare Amulet, Ring or Belt with a chance for otherworldly modifiers\"): a Preserved Collarbone whose reveal can also offer poe2db's otherworldly mods for the base, each at the 'otherworldly weight' setting (poe2db lists them at 1: the real chance is unknown); no item level limit or minimum mod level (assumed).",
  "Omen of Putrefaction: the next bone turns every non-fractured mod (up to 6) into an unrevealed one of its side and corrupts the item.",
  "Fractured mods keep their values through Divine Orbs and Vaal rerolls. Divine Orbs don't reroll implicits (Omen of the Blessed: only implicits).",
  "Lament, Portent and Absent Amulets grant one skill of the list poe2db shows (as the game's item does): a new one gets one of them at random.",
  "Vaal Orb outcomes default to 25% each; a reroll changes the values of 1–3 random mods.",
  "Alloys act like Perfect essences: they remove a random mod (a Crystallisation omen picks the side), then add theirs as a crafted mod.",
  "A bone on an item with the Abyss mark (Essence of the Abyss) replaces the mark, and its reveal leaves out mods below a third of the item level.",
  "Catalysts add 1% quality each (at most 20%): PoE1's rate on a rare item, which is where every recipe uses them; no PoE2 source states it (1–5% is also quoted), and if magic or normal items get more (PoE1: 2% / 5%) catalysing before the essence would be cheaper. Omen of Catalysing Exaltation consumes it and multiplies the weight of mods sharing the catalyst's tag by 1 + (factor − 1) × quality / 20 (the factor is a setting: the real number isn't published). Catalyst quality's boost to mod values isn't modelled.",
  'A base\'s "±N Prefix / Suffix Modifier(s) allowed" implicit (Absent, Portent, Penumbra … amulets; Dusk, Gloam, Penumbra, Tenebrous rings) changes the rare limits, and a "−N" the magic limits too (seen in game: an Absent Amulet\'s Transmutation and Augmentation add nothing, the Regal gives the first mod; so a −1 side holds nothing while magic). A "+N" isn\'t given to magic items (not seen in game).',
  "Liquid Emotions on jewels (poe2db's liquid table; item text of the Potent ones): the new crafted mod's side is 50/50, a random mod of that side is removed, and the use is refused (nothing used) if the mod wouldn't fit. \"+1 Prefix / Suffix Modifier allowed\" raises that side's limit; over-limit mods stay when it's removed, and then only the other side can change.",
  "poe2db gives every jewel mod weight 1 (a placeholder), so jewel mods are equally likely.",
  "Omen of Recombination isn't modelled (the game data has no text for it). The Homogenising omens are no longer in the game.",
  "Quality currency adds 1% per use up to 20% (PoE2's amounts per rarity aren't in a source found); quality adds to local increased physical damage and defences.",
  "Catalyst quality on rings / amulets raises the values of mods with the catalyst's tag × (1 + quality %), rounded down (a reading in game: +3 to Level of all Spell Skills is +4 from 34%); shown on the emulator's item, not in its item text.",
  "Vaal infusers (poe2db and players' readings): only at maximum quality (20%, catalysts' cap on rings / amulets, plus +Maximum Quality mods), up to 10 above it; fail chance 5% per point above the maximum before the use; +1 quality, +2 one time in five. A failure corrupts the item with no other change (assumed: no source says what else happens).",
  "Sanctification (Divine Orb + Omen of Sanctification, rares): each non-fractured mod value × one of 41 steps 0.80–1.20 (players' readings; poe2db says 78–122%), halves rounded up; implicits and enchantments unchanged (not stated). Afterwards only corruption is allowed (not confirmed).",
  "Hinekora's Lock: the result of the next currency is fixed per currency, so the Use button can show it before you commit; any use removes the lock.",
  "Orbs of Sacrifice (corrupted rares with a corruption enchantment): the enchantment is marked upgraded (its upgraded values aren't in the data; players report +1 skills → +2, spirit 30 → up to 50) and a random non-fractured mod is removed. A second upgrade is refused (unknown).",
  "Tag exclusivity from poe2db's spawn tags: a mod is blocked while another mod on the item adds one of its blocking tags (on wands and staves a % damage-type prefix allows only that type's +level of spell skills, or +all, and the reverse). Wand and staff bases locked to one element are their own pools (Fire Wand, Ice Staff, …).",
  "Gems and uniques (Vaal Orb on gems, Crystallised Corruption, Vaal Orb's 0.78–1.22 reroll on uniques) aren't in the crafting data, so the emulator has no such items.",
];

export const MIN_LEVEL: Record<string, number[]> = {
  transmute: [0, 44, 70],
  augment: [0, 44, 70],
  regal: [0, 35, 50],
  exalt: [0, 35, 50],
  chaos: [0, 35, 50],
};
const TIER_NAMES: Record<string, string[]> = {
  transmute: ["Orb of Transmutation", "Greater Orb of Transmutation", "Perfect Orb of Transmutation"],
  augment: ["Orb of Augmentation", "Greater Orb of Augmentation", "Perfect Orb of Augmentation"],
  regal: ["Regal Orb", "Greater Regal Orb", "Perfect Regal Orb"],
  exalt: ["Exalted Orb", "Greater Exalted Orb", "Perfect Exalted Orb"],
  chaos: ["Chaos Orb", "Greater Chaos Orb", "Perfect Chaos Orb"],
};
export const OMEN_NAMES: Record<string, Record<string, string>> = {
  regal: { sinistral: "Omen of Sinistral Coronation", dextral: "Omen of Dextral Coronation" },
  alchemy: { sinistral: "Omen of Sinistral Alchemy", dextral: "Omen of Dextral Alchemy" },
  exalt: {
    sinistral: "Omen of Sinistral Exaltation",
    dextral: "Omen of Dextral Exaltation",
    greater: "Omen of Greater Exaltation",
  },
  chaos: { whittling: "Omen of Whittling", sinistral: "Omen of Sinistral Erasure", dextral: "Omen of Dextral Erasure" },
  annul: {
    greater: "Omen of Greater Annulment",
    sinistral: "Omen of Sinistral Annulment",
    dextral: "Omen of Dextral Annulment",
    light: "Omen of Light",
  },
  essence: { sinistral: "Omen of Sinistral Crystallisation", dextral: "Omen of Dextral Crystallisation" },
  desecrate: { sinistral: "Omen of Sinistral Necromancy", dextral: "Omen of Dextral Necromancy" },
  vaal: { corruption: "Omen of Corruption" },
  divine: { blessed: "Omen of the Blessed" },
};

// ------------------------------------------------------------------ quality, infusers, sacrifice
const CASTER_WEAPONS = ["Wands", "Staves", "Sceptres"];
const ARMOUR_CLASSES = ["Body Armours", "Helmets", "Gloves", "Boots", "Shields", "Bucklers", "Foci"];
const MARTIAL_WEAPONS = [
  "Bows",
  "Crossbows",
  "Claws",
  "Daggers",
  "Flails",
  "One Hand Axes",
  "One Hand Maces",
  "One Hand Swords",
  "Two Hand Axes",
  "Two Hand Maces",
  "Two Hand Swords",
  "Spears",
  "Talismans",
  "Quarterstaves",
];
/** Quality currency for an item class (null: none in the emulator; rings / amulets use catalysts). */
export function qualityCurrency(itemClass: string): string | null {
  if (CASTER_WEAPONS.includes(itemClass)) return "Arcanist's Etcher";
  if (MARTIAL_WEAPONS.includes(itemClass)) return "Blacksmith's Whetstone";
  if (ARMOUR_CLASSES.includes(itemClass)) return "Armourer's Scrap";
  return null;
}
/**
 * Vaal infuser for an item class (poe2db: "Improves the quality of a …, exceeding maximum quality by
 * up to 10% with a chance of Corrupting it"; "Can only be used on items at or above maximum quality").
 * Rings / amulets: Vaal Catalysing Infuser, on catalyst quality.
 */
export function infuserFor(itemClass: string): string | null {
  if (CASTER_WEAPONS.includes(itemClass)) return "Vaal Arcanist's Infuser";
  if (MARTIAL_WEAPONS.includes(itemClass)) return "Vaal Blacksmith's Infuser";
  if (ARMOUR_CLASSES.includes(itemClass)) return "Vaal Armourer's Infuser";
  if (["Rings", "Amulets"].includes(itemClass)) return "Vaal Catalysing Infuser";
  return null;
}
/** Orb of Sacrifice for an item class (poe2db: "Upgrades a Corruption Enchantment on a Rare … and removes a random Modifier"). */
export function sacrificeOrbFor(itemClass: string): string | null {
  if (itemClass === "Jewels") return "Yugul's Orb of Sacrifice";
  if (["Rings", "Amulets", "Belts"].includes(itemClass)) return "Kamasa's Orb of Sacrifice";
  if (ARMOUR_CLASSES.includes(itemClass)) return "Kopec's Orb of Sacrifice";
  if (CASTER_WEAPONS.includes(itemClass) || MARTIAL_WEAPONS.includes(itemClass) || itemClass === "Quivers")
    return "Yaomac's Orb of Sacrifice";
  return null;
}
export const MAX_ITEM_QUALITY = 20;
/** Quality an infuser can reach above the maximum (poe2db: "up to 10%"). */
const INFUSER_OVER = 10;
/** Chance an infuser fails (corrupts) per quality point above the maximum, before the use (community testing). */
const INFUSER_FAIL_PER_POINT = 0.05;
/** Chance an infuser adds 2 quality instead of 1 (community testing: around one in five). */
const INFUSER_DOUBLE = 0.2;
/** Sanctification multiplies each value by one of 41 steps from 0.80 to 1.20 (community testing; poe2db says 78–122%). */
const SANCTIFY_STEPS = Array.from({ length: 41 }, (_, i) => Math.round((0.8 + i * 0.01) * 100) / 100);

/**
 * Tag exclusivity from poe2db's spawn data: a mod is blocked when another mod on the item adds one
 * of its blocking tags (`adds_no` / the `no_*` tags in its spawn list). On wands and staves a fire
 * damage prefix adds `no_cold_spell_mods` …, which blocks +level of cold spell skills, and the
 * reverse (as community crafting guides describe). Within a side the mod groups already exclude
 * each other.
 */
function exclusivityBlocks(item: Item, m: { blocks?: string[] }): boolean {
  const b = m.blocks;
  if (!b?.length) return false;
  return item.mods.some((x) => !x.unrevealed && x.adds?.some((t) => b.includes(t)));
}
export const LORD_OMEN: Record<Lord, string> = {
  Ulaman: "Omen of the Sovereign",
  Amanamu: "Omen of the Liege",
  Kurgal: "Omen of the Blackblooded",
};
export const BONE_TIERS = ["Gnawed", "Preserved", "Ancient"];
/** Altered Collarbone: rings, amulets and belts only (its item text). */
export const ALTERED_BONE = "Altered Collarbone";

/** Bone type for an item class (from the bones' own text). */
export function boneKind(itemClass: string): string | null {
  if (["Rings", "Amulets", "Belts"].includes(itemClass)) return "Collarbone";
  if (["Body Armours", "Helmets", "Gloves", "Boots", "Shields", "Bucklers", "Foci", "Quivers"].includes(itemClass))
    return "Rib";
  if (itemClass === "Jewels") return "Cranium";
  if (["Life Flasks", "Mana Flasks", "Charms", "Waystones", "Tablet"].includes(itemClass)) return null;
  return itemClass ? "Jawbone" : null;
}

/** Items one application of a step uses (currency, essence, bone, omen). */
export function stepItems(s: Step): string[] {
  const out: string[] = [];
  switch (s.kind) {
    case "alchemy":
      out.push("Orb of Alchemy");
      break;
    case "annul":
      out.push("Orb of Annulment");
      break;
    case "essence":
      out.push(s.essence);
      break;
    case "desecrate":
      out.push(s.bone);
      break;
    case "fracture":
      out.push("Fracturing Orb");
      break;
    case "divine":
      out.push("Divine Orb");
      break;
    case "vaal":
      out.push("Vaal Orb");
      break;
    case "quality":
      for (let i = 0; i < s.n; i++) out.push(s.currency);
      break;
    case "infuser":
      out.push(s.infuser);
      break;
    case "sanctify":
      out.push("Divine Orb", "Omen of Sanctification");
      break;
    case "lock":
      out.push("Hinekora's Lock");
      break;
    case "sacrifice":
      out.push(s.orb);
      break;
    case "astrid":
      out.push("Astrid's Creativity");
      break;
    case "flux":
      out.push(FLUX_NAMES[s.to ?? "chaos"]);
      break;
    case "liquid":
      out.push(s.liquid);
      break;
    case "instill":
      out.push(...s.emotions);
      break;
    case "catalyst":
      for (let i = 0; i < s.n; i++) out.push(`${s.refined ? "Refined " : ""}${s.catalyst} Catalyst`);
      break;
    default:
      out.push(TIER_NAMES[s.kind][s.tier]);
  }
  const omen = "omen" in s && s.omen ? OMEN_NAMES[s.kind]?.[s.omen] : undefined;
  if (omen) out.push(omen);
  if (s.kind === "exalt" && s.catalysing) out.push("Omen of Catalysing Exaltation");
  if (s.kind === "chaos" && s.whittle && s.omen !== "whittling") out.push("Omen of Whittling");
  if (s.kind === "desecrate" && s.putrefaction) out.push("Omen of Putrefaction");
  return out;
}
/** "Exalted Orb + Omen of …"; repeated items once with a count ("20 × Xoph's Catalyst"). */
export const stepLabel = (s: Step) => {
  const n = new Map<string, number>();
  for (const x of stepItems(s)) n.set(x, (n.get(x) ?? 0) + 1);
  return [...n].map(([x, c]) => (c > 1 ? `${c} × ${x}` : x)).join(" + ");
};

/**
 * What a step's outcome rests on that no source confirms: shown beside the Use button. Mod weights in general are
 * poe2db's community figures; mods whose own weight is unknown are flagged per row (`OddsRow.weight`).
 */
export function unconfirmed(s: Step): string[] {
  switch (s.kind) {
    case "vaal":
      return [
        "The four outcomes' odds are a setting (25% each by default): GGG hasn't published them.",
        "A reroll changes the values of 1–3 random mods (assumed).",
      ];
    case "infuser":
      return [
        "5% failure per point above the maximum and +2 one time in five are players' readings, not published; a ~714-run sample got 9.1% from 20% to 30% where these give 10.9%.",
        "A failure corrupts the item with no other change (assumed).",
      ];
    case "quality":
      return ["+1% quality per use (assumed: PoE2's amounts per rarity aren't in a source found)."];
    case "catalyst":
      return [`+1% quality per ${s.refined ? "Refined " : ""}catalyst, at most 20% (assumed).`];
    case "exalt":
      return s.catalysing
        ? [
            "Catalysing Exaltation's strength is the 'catalysing factor' setting (players say about five times; not published).",
          ]
        : [];
    case "desecrate":
      return [
        "Desecrated mods' weights are the 'desecrated weight' setting: the data has none.",
        ...(s.bone === ALTERED_BONE
          ? [
              "Otherworldly mods' weights are the 'otherworldly weight' setting; the item text only says \"a chance\". No item level limit or minimum mod level (assumed).",
            ]
          : []),
        ...(s.putrefaction ? ["Fractured mods are kept (assumed)."] : []),
      ];
    case "flux":
      return ['Each resistance becomes the same tier number with its roll kept ("equivalent": not stated further).'];
    case "liquid":
      return [
        "The new mod's side is 50/50 and the use is refused if it wouldn't fit (a reading of the item text; unconfirmed).",
      ];
    case "sanctify":
      return ["Values × 0.80–1.20 (players' readings; poe2db says 78–122%)."];
    case "sacrifice":
      return ["The upgraded enchantment's values aren't in the data."];
    case "instill":
      return [
        "A new anointment replaces the one the amulet has (assumed); on a Twisted / Distorted Amulet it's taken to come on top of the two notables it dropped with.",
      ];
    default:
      return [];
  }
}

// ------------------------------------------------------------------ RNG
export type Rnd = () => number;
export function mulberry32(seed: number): Rnd {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ------------------------------------------------------------------ item basics

const RANGE_RE = /\((-?\d+(?:\.\d+)?)-(-?\d+(?:\.\d+)?)\)/g;

/**
 * A base type's affix-limit implicits ("-1 Suffix Modifier allowed", "+2 Prefix Modifiers allowed,
 * -2 Suffix Modifiers allowed" on some amulets and rings) as the change to the rare limits,
 * [prefix, suffix].
 */
export function affixDelta(implicits: string[]): [number, number] {
  const d: [number, number] = [0, 0];
  for (const t of implicits)
    for (const m of t.matchAll(/([+-]\d+) (Prefix|Suffix) Modifiers? allowed/g))
      d[m[2] === "Prefix" ? 0 : 1] += Number(m[1]);
  return d;
}

/**
 * The skills a base grants one of (Lament, Portent and Absent Amulets: poe2db lists every option as an
 * implicit), as their implicit lines ("Grants Skill: Level 12 Archmage"); empty for a base with none or
 * only one. Which one an item has is fixed (no currency changes it) and moves its price a lot.
 */
export function grantedSkills(b: BaseItem): string[] {
  const g = b.implicits.filter((t) => t.startsWith("Grants Skill:"));
  return g.length > 1 ? g : [];
}
/** "Grants Skill: Level 12 Archmage" → "Archmage". */
export const grantedName = (line: string) => line.replace(/^Grants Skill:\s*(Level\s+\d+\s+)?/i, "").trim();
/** The base's option for a granted-skill line in any form ("… (implicit)", another level), or null. */
export function grantedOf(b: BaseItem, line: string): string | null {
  const n = grantedName(line.replace(/\s*\(implicit\)\s*$/i, "")).toLowerCase();
  return grantedSkills(b).find((g) => grantedName(g).toLowerCase() === n) ?? null;
}
/** The item's granted skill (one of its base's options), or null. */
export const itemGranted = (item: Item) => item.implicits.find((m) => m.text.startsWith("Grants Skill:"))?.text ?? null;
/** The item with that granted skill instead of the one it has (a line its base offers; null = unchanged). */
export function withGranted(item: Item, line: string | null): Item {
  if (!line || !item.implicits.some((m) => m.text.startsWith("Grants Skill:"))) return item;
  return {
    ...item,
    implicits: item.implicits.map((m) =>
      m.text.startsWith("Grants Skill:") ? { text: line, ranges: [], rolls: [] } : m,
    ),
  };
}

/**
 * Bases that drop with random notables allocated (poe2db, Delirium: "The Loathsome Mire drops two new Amulet
 * base types that grant two instilled notables at the cost of either -1 suffix or -1 prefix"; the Twisted /
 * Distorted Amulet, metadata FourAmuletDelirium1 / 2, the only amulets with those costs alone; the
 * notables are random). Which notables can come up isn't listed anywhere: taken to be the
 * anointable ones (`Pool.anoints`), evenly. Shown as "Allocates X" enchant lines, as an anoint (the trade
 * site has "Allocates X" only as enchant / explicit / crafted / fractured stats: unverified which).
 */
const NOTABLE_BASES: Record<string, number> = { "Twisted Amulet": 2, "Distorted Amulet": 2 };
/** How many random notables a base drops with (0 for most). */
export const baseNotables = (b: { name: string } | null | undefined) => (b ? (NOTABLE_BASES[b.name] ?? 0) : 0);
/** Picks (null / "" / unknown = any) as the base's notable names: known ones, distinct, at most the base's count. */
export function notablePicks(
  pool: Pool,
  b: { name: string } | null | undefined,
  picks: (string | null | undefined)[] | null | undefined,
): (string | null)[] {
  const n = baseNotables(b);
  const out: (string | null)[] = [];
  for (let i = 0; i < n; i++) {
    const want = picks?.[i]?.trim().toLowerCase();
    const a = want ? pool.anoints?.find((x) => x.name.toLowerCase() === want) : undefined;
    out.push(a && !out.includes(a.name) ? a.name : null);
  }
  return out;
}
/** The base's notables: the picks, the rest drawn at random (distinct) from the anointable notables. */
function rollNotables(pool: Pool, b: BaseItem, rnd: Rnd, picks?: (string | null | undefined)[] | null): string[] {
  const all = pool.anoints ?? [];
  if (!baseNotables(b) || !all.length) return [];
  const got = notablePicks(pool, b, picks);
  for (let i = 0; i < got.length; i++) {
    if (got[i]) continue;
    let a: string;
    do a = all[Math.floor(rnd() * all.length)].name;
    while (got.includes(a) && all.length > got.length);
    got[i] = a;
  }
  return got as string[];
}
/** The item with those notables where picked (null = keep its own); a base without any unchanged. */
export function withNotables(pool: Pool, item: Item, picks: (string | null | undefined)[] | null | undefined): Item {
  if (!item.notables?.length || !picks?.some((p) => p)) return item;
  const p = notablePicks(pool, { name: item.baseName }, picks);
  const next = item.notables.map((x, i) => p[i] ?? x);
  return new Set(next).size === next.length ? { ...item, notables: next } : item;
}

/**
 * A fresh normal item of a base type (implicit values rolled). A base granting one skill of a list gets
 * `granted` (one of `grantedSkills(b)`), else one at random; a base dropping with random notables gets
 * `notables` where picked, the rest at random.
 */
export function newItem(
  pool: Pool,
  b: BaseItem,
  ilvl: number,
  rnd: Rnd,
  granted?: string | null,
  notables?: (string | null | undefined)[] | null,
): Item {
  const delta = affixDelta(b.implicits);
  const options = grantedSkills(b);
  const one = options.length
    ? granted && options.includes(granted)
      ? granted
      : options[Math.floor(rnd() * options.length)]
    : null;
  const implicits = one ? b.implicits.filter((t) => !t.startsWith("Grants Skill:") || t === one) : b.implicits;
  return {
    ...(delta[0] || delta[1] ? { limitDelta: delta } : {}),
    baseName: b.name,
    itemClass: pool.base.item_class,
    ilvl,
    rarity: 0,
    props: { ...b.properties },
    implicits: implicits.map((t) => {
      const ranges: [number, number][] = [];
      const text = t.replace(RANGE_RE, (_, a, c) => {
        ranges.push([Number(a), Number(c)]);
        return "#";
      });
      return { text, ranges, rolls: ranges.map(() => rnd()) };
    }),
    mods: [],
    rareLimit: Math.max(1, Math.floor(pool.base.max_affix / 2)),
    corrupted: false,
    enchant: null,
    extraSockets: 0,
    ...(baseNotables(b) && pool.anoints?.length ? { notables: rollNotables(pool, b, rnd, notables) } : {}),
  };
}

/**
 * Affix limit of a side. The base's "-N … allowed" applies to magic items too (seen in game: on an
 * Absent Amulet Transmutation and Augmentation add nothing and the Regal gives the first mod): magic
 * 1 + the change, never under 0. A "+N" isn't given to magic items
 * (not seen in game), so magic stays at 1 there.
 */
export function limit(item: Item, affix: Side): number {
  if (item.rarity === 1) return Math.max(0, 1 + Math.min(0, item.limitDelta?.[affix === "prefix" ? 0 : 1] ?? 0));
  if (item.rarity === 2) {
    // "+# Suffix Modifier allowed" (a prefix, from Potent Liquid Contempt) raises the suffix limit; likewise for prefixes.
    const other = affix === "prefix" ? "+# Prefix Modifier allowed" : "+# Suffix Modifier allowed";
    let extra = 0;
    for (const m of item.mods) if (m.text === other) extra += m.ranges[0]?.[0] ?? 1;
    return Math.max(0, item.rareLimit + (item.limitDelta?.[affix === "prefix" ? 0 : 1] ?? 0) + extra);
  }
  return 0;
}

/**
 * Delirium Liquid Emotions that craft jewels, from poe2db's jewel pages ("liquid" table; item text
 * of the Potent ones: "Removes a random modifer and Augments a Rare Basic Jewel with a new
 * guaranteed Crafted modifier"). Liquid name → its mods (one per side for Contempt / Ferocity).
 */
export function liquidOptions(pool: Pool): Record<string, PoolMod[]> {
  const out: Record<string, PoolMod[]> = {};
  for (const e of pool.liquids ?? []) (out[e.essence] ??= []).push(e.m);
  return out;
}
export const JEWEL_CLASSES = ["Jewels"];
export const count = (item: Item, affix: Side) => item.mods.filter((m) => m.affix === affix).length;
const hasRoom = (item: Item, affix: Side) => count(item, affix) < limit(item, affix);
const familySet = (item: Item) => new Set(item.mods.flatMap((m) => m.families));
export const openSlots = (item: Item) => ({
  prefix: Math.max(0, limit(item, "prefix") - count(item, "prefix")),
  suffix: Math.max(0, limit(item, "suffix") - count(item, "suffix")),
});

const clone = (item: Item): Item => ({
  ...item,
  mods: item.mods.slice(),
  props: item.props,
  implicits: item.implicits,
});

type Allow = { prefix: boolean; suffix: boolean };
const ALL: Allow = { prefix: true, suffix: true };
const only = (omen?: string): Allow =>
  omen === "sinistral" ? { prefix: true, suffix: false } : omen === "dextral" ? { prefix: false, suffix: true } : ALL;
const sideFilter = (omen?: string) =>
  omen === "sinistral"
    ? (m: ItemMod) => m.affix === "prefix"
    : omen === "dextral"
      ? (m: ItemMod) => m.affix === "suffix"
      : undefined;

/** Tiers a currency could add right now (positive weight, level window, room, free group). */
/**
 * Highest tier level of each mod (side + text) an item level allows. A minimum modifier level
 * (Greater / Perfect currency, Ancient bones, the Abyss mark) never removes that tier: GGG's
 * forum reply on the Perfect Exalted Orb, "the highest tier of a modifier the item can have
 * cannot be excluded".
 */
const topCache = new WeakMap<PoolMod[], Map<number, Map<string, number>>>();
function topLevels(mods: PoolMod[], ilvl: number): Map<string, number> {
  let byIlvl = topCache.get(mods);
  if (!byIlvl) topCache.set(mods, (byIlvl = new Map()));
  let top = byIlvl.get(ilvl);
  if (!top) {
    top = new Map();
    for (const m of mods) {
      if (m.level > ilvl) continue;
      const k = `${m.affix}|${m.text}`;
      if ((top.get(k) ?? -1) < m.level) top.set(k, m.level);
    }
    byIlvl.set(ilvl, top);
  }
  return top;
}
/** The tier passes a minimum modifier level (or is the mod's highest tier for the item level). */
export function meetsMin(mods: PoolMod[], m: PoolMod, ilvl: number, minLevel: number): boolean {
  return m.level >= minLevel || (minLevel > 0 && topLevels(mods, ilvl).get(`${m.affix}|${m.text}`) === m.level);
}

export function eligible(pool: Pool, item: Item, minLevel: number, allow: Allow): PoolMod[] {
  const fam = familySet(item);
  const roomP = allow.prefix && hasRoom(item, "prefix");
  const roomS = allow.suffix && hasRoom(item, "suffix");
  return pool.mods.filter(
    (m) =>
      m.weight > 0 &&
      m.level <= item.ilvl &&
      meetsMin(pool.mods, m, item.ilvl, minLevel) &&
      (m.affix === "prefix" ? roomP : m.affix === "suffix" ? roomS : false) &&
      !m.families.some((f) => fam.has(f)) &&
      !exclusivityBlocks(item, m),
  );
}

function pickWeighted<T extends { weight: number }>(xs: T[], rnd: Rnd): T | null {
  let total = 0;
  for (const x of xs) total += x.weight;
  if (total <= 0) return null;
  let r = rnd() * total;
  for (const x of xs) {
    r -= x.weight;
    if (r < 0) return x;
  }
  return xs[xs.length - 1];
}

const toItemMod = (m: PoolMod, rnd: Rnd, extra: Partial<ItemMod> = {}): ItemMod => ({
  ...(m.adds?.length ? { adds: m.adds } : {}),
  id: m.id,
  text: m.text,
  affix: m.affix as Side,
  families: m.families,
  tags: m.tags,
  level: m.level,
  tier: m.tier,
  ranges: m.ranges,
  rolls: m.ranges.map(() => rnd()),
  ...extra,
});

/** Weight multiplier for a mod under consumed catalyst quality (Omen of Catalysing Exaltation). */
interface Boost {
  tags: string[];
  mult: number;
}
function catalystBoost(item: Item, cfg: Settings): Boost | undefined {
  const c = item.catalyst;
  if (!c || c.quality <= 0) return undefined;
  return { tags: CATALYSTS[c.name] ?? [], mult: 1 + (cfg.catalysingFactor - 1) * (c.quality / MAX_CATALYST_QUALITY) };
}
/** Catalyst quality's effect on a ring's or amulet's mod: values of mods with the catalyst's tag ×
 * (1 + quality %), rounded down (assumed for every value; seen in game at the +3 → +4 breakpoint at
 * 34%). Shown on the emulator's item;
 * the item text (price checks, pastes) keeps the rolled values. */
export function catalystMult(item: Item, m: { tags: string[] }): number {
  const c = item.catalyst;
  if (
    !c ||
    !c.quality ||
    (item.itemClass !== "Rings" && item.itemClass !== "Amulets" && !JEWEL_CLASSES.includes(item.itemClass))
  )
    return 1;
  const tags = CATALYSTS[c.name] ?? [];
  return m.tags.some((t) => tags.includes(t)) ? 1 + c.quality / 100 : 1;
}
/** The least quality % that lifts a value `v` to the next whole number (3 → 34% for +4). */
export function qualityBreakpoint(v: number): number {
  if (v <= 0) return Infinity;
  return Math.ceil(((Math.floor(v) + 1) / v - 1) * 100 - 1e-9);
}
/** Catalyst quality cap: 20%, plus "+#% to Maximum Quality" mods (Essence of the Breach: +20). */
export function maxQuality(item: Item): number {
  let extra = 0;
  for (const m of item.mods) if (m.text === "+#% to Maximum Quality") extra += m.ranges[0]?.[0] ?? 0;
  return MAX_CATALYST_QUALITY + extra;
}
const boosted = (m: PoolMod, b?: Boost) =>
  b && m.tags.some((t) => b.tags.includes(t.toLowerCase())) ? m.weight * b.mult : m.weight;

function addRandom(pool: Pool, item: Item, minLevel: number, allow: Allow, rnd: Rnd, boost?: Boost): boolean {
  const el = eligible(pool, item, minLevel, allow);
  const m = boost
    ? pickWeighted(
        el.map((x) => ({ x, weight: boosted(x, boost) })),
        rnd,
      )?.x
    : pickWeighted(el, rnd);
  if (!m) return false;
  item.mods.push(toItemMod(m, rnd));
  return true;
}

/** Removable mods: not fractured; `lowest` = only those of the lowest mod level (Whittling). */
function removable(item: Item, filter?: (m: ItemMod) => boolean, lowest = false): ItemMod[] {
  let c = item.mods.filter((m) => !m.fractured && (!filter || filter(m)));
  if (lowest && c.length) {
    const lo = Math.min(...c.map((m) => m.level));
    c = c.filter((m) => m.level === lo);
  }
  return c;
}
function removeRandom(item: Item, rnd: Rnd, filter?: (m: ItemMod) => boolean, lowest = false): ItemMod | null {
  const c = removable(item, filter, lowest);
  if (!c.length) return null;
  const pick = c[Math.floor(rnd() * c.length)];
  item.mods = item.mods.filter((m) => m !== pick);
  return pick;
}

/** `used`: what the step used when it's less than its items (a catalyst or quality batch past the
 *  cap uses only what fits). Callers charge `usedOf(r, step)`. */
type Applied = { item: Item; note?: string; used?: string[] } | { error: string };
/** The items a step that applied used. */
export const usedOf = (r: { used?: string[] }, s: Step): string[] => r.used ?? stepItems(s);
const fail = (error: string): Applied => ({ error });

/** Applies one step to a copy of the item; an error says why it can't apply (nothing used). */
export function applyStep(pool: Pool, start: Item, s: Step, rnd: Rnd, cfg: Settings): Applied {
  if (start.corrupted && s.kind !== "sacrifice") return fail("The item is corrupted.");
  if (start.sanctified && s.kind !== "vaal")
    return fail("Sanctified items can't be modified (corrupting is assumed to work).");
  if (start.lock != null) {
    if (s.kind === "lock") return fail("The item is already locked.");
    // Hinekora's Lock: the outcome is fixed per currency, so it can be foreseen; any use removes the lock.
    rnd = mulberry32(start.lock ^ hashStr(stepLabel(s)));
  }
  const r = applyInner(pool, start, s, rnd, cfg);
  if ("item" in r && start.lock != null && s.kind !== "lock") delete r.item.lock;
  return r;
}
const hashStr = (t: string) => {
  let h = 2166136261;
  for (let i = 0; i < t.length; i++) h = Math.imul(h ^ t.charCodeAt(i), 16777619);
  return h | 0;
};

/** Rounds half up at `d` decimals (sanctified values: "halves round up"). */
const roundHalfUp = (v: number, d: number) => {
  const f = 10 ** d;
  return Math.floor(v * f + 0.5 + 1e-9) / f;
};
const rangeDecimals = (r: [number, number]) => Math.max(decimals(r[0]), decimals(r[1]));

/** A Transmutation / Augmentation on a base whose implicit leaves a magic item no room for the mod. */
export const EATEN =
  "Nothing added: this base's implicit leaves a magic item no room for the modifier. The orb is used up.";

function applyInner(pool: Pool, start: Item, s: Step, rnd: Rnd, cfg: Settings): Applied {
  const item = clone(start);
  const minLvl = "tier" in s ? (MIN_LEVEL[s.kind]?.[s.tier] ?? 0) : 0;
  const noMod = minLvl ? `No mod of level ≥ ${minLvl} can be added.` : "No mod can be added.";
  switch (s.kind) {
    case "transmute": {
      if (item.rarity !== 0) return fail("Needs a normal item.");
      item.rarity = 1;
      // A base that allows a magic item no mod at all (Absent Amulet): the orb is used, nothing is added.
      if (!hasRoom(item, "prefix") && !hasRoom(item, "suffix")) return { item, note: EATEN };
      return addRandom(pool, item, minLvl, ALL, rnd) ? { item } : fail(noMod);
    }
    case "augment": {
      if (item.rarity !== 1) return fail("Needs a magic item.");
      if (item.mods.length >= 2) return fail("The magic item has no open affix.");
      // Fewer than two mods but no room: the base's "-N … allowed". The orb is used, nothing is added.
      if (!hasRoom(item, "prefix") && !hasRoom(item, "suffix")) return { item, note: EATEN };
      return addRandom(pool, item, minLvl, ALL, rnd) ? { item } : fail(noMod);
    }
    case "regal": {
      if (item.rarity !== 1) return fail("Needs a magic item.");
      item.rarity = 2;
      return addRandom(pool, item, minLvl, only(s.omen), rnd) ? { item } : fail(noMod);
    }
    case "alchemy": {
      if (item.rarity !== 0) return fail("Needs a normal item.");
      item.rarity = 2;
      const side: Side | null = s.omen === "sinistral" ? "prefix" : s.omen === "dextral" ? "suffix" : null;
      for (let k = 0; k < 4; k++) {
        // With the omen: the chosen side fills to its maximum first, then the other side.
        const allow = side
          ? hasRoom(item, side)
            ? { prefix: side === "prefix", suffix: side === "suffix" }
            : { prefix: side !== "prefix", suffix: side !== "suffix" }
          : ALL;
        addRandom(pool, item, 0, allow, rnd);
      }
      return { item };
    }
    case "exalt": {
      if (item.rarity !== 2) return fail("Needs a rare item.");
      const n = s.omen === "greater" ? 2 : 1;
      const boost = s.catalysing ? catalystBoost(item, cfg) : undefined;
      let added = 0;
      for (let k = 0; k < n; k++)
        if (addRandom(pool, item, minLvl, only(s.omen === "greater" ? undefined : s.omen), rnd, boost)) added++;
      if (s.catalysing) item.catalyst = undefined;
      return added ? { item } : fail(noMod);
    }
    case "catalyst": {
      const jewel = JEWEL_CLASSES.includes(item.itemClass);
      if (item.itemClass !== "Rings" && item.itemClass !== "Amulets" && !jewel)
        return fail("Catalysts go on rings and amulets, Refined catalysts on jewels.");
      if (jewel !== !!s.refined)
        return fail(jewel ? "Jewels take Refined catalysts." : "Refined catalysts go on jewels.");
      if (!CATALYSTS[s.catalyst]) return fail(`Unknown catalyst ${s.catalyst}.`);
      const cap = maxQuality(item);
      const had = item.catalyst?.name === s.catalyst ? item.catalyst.quality : 0;
      if (had >= cap) return fail("The item is at maximum catalyst quality.");
      item.catalyst = { name: s.catalyst, quality: Math.min(cap, had + s.n) };
      return { item, used: stepItems({ ...s, n: item.catalyst.quality - had }) };
    }
    case "liquid": {
      // Side 50/50, a random mod of that side removed, refused (nothing used) if the new mod
      // wouldn't fit: read from the poe2db text and observed jewel crafts (a lost Contempt takes a
      // wanted suffix; Ferocity on a jewel with three suffixes can only replace a prefix).
      const opts = liquidOptions(pool)[s.liquid];
      if (!opts) return fail(`Unknown liquid ${s.liquid}.`);
      if (!JEWEL_CLASSES.includes(item.itemClass) || item.rarity !== 2) return fail("Needs a rare basic jewel.");
      const lim = item.craftedLimit ?? 1;
      if (item.mods.filter((m) => m.crafted).length >= lim) return fail("The jewel already has a crafted mod.");
      const o = opts[Math.floor(rnd() * opts.length)];
      const side = o.affix as Side;
      const removed = removeRandom(item, rnd, (m) => m.affix === side) ?? removeRandom(item, rnd);
      if (!removed) return fail("No mod can be removed.");
      if (!hasRoom(item, side)) return fail(`Refused: no space for a ${side} (nothing used; try again).`);
      if (o.families.some((f) => familySet(item).has(f))) return fail("The jewel already has that mod.");
      item.mods.push(toItemMod(o, rnd, { crafted: true, essence: s.liquid }));
      return { item };
    }
    case "flux": {
      // Fluxes: "Transforms all <A> and <B> Resistance modifiers on an item to equivalent <C>
      // Resistance modifiers" (tier for tier, assumed; the roll is kept).
      const to = s.to ?? "chaos";
      const fam = (e: string) => `${e[0].toUpperCase()}${e.slice(1)}Resistance`;
      const target = fam(to);
      const from = (["fire", "cold", "lightning"] as const).filter((e) => e !== to).map(fam);
      const into = pool.mods
        .filter((m) => m.affix === "suffix" && m.families.length === 1 && m.families[0] === target)
        .sort((a, b) => a.tier - b.tier);
      const conv = item.mods.filter((m) => !m.fractured && m.families.length === 1 && from.includes(m.families[0]));
      const names = from.map((f) => f.replace("Resistance", "").toLowerCase()).join(" or ");
      if (!conv.length) return fail(`No ${names} resistance mod to transform.`);
      if (!into.length) return fail(`${to[0].toUpperCase()}${to.slice(1)} resistance can't roll on this base.`);
      if (item.mods.some((m) => m.families.includes(target)))
        return fail(`The item already has ${to} resistance (two of one resistance isn't modelled).`);
      if (conv.length > 1) return fail(`Two resistances would both become ${to} resistance (not modelled).`);
      const m = conv[0];
      const t = into[Math.min(into.length, m.tier) - 1];
      item.mods = item.mods.map((x) =>
        x === m
          ? {
              ...toItemMod(t, rnd),
              rolls: m.rolls.slice(0, t.ranges.length),
              essence: m.essence,
              crafted: m.crafted,
              desecrated: m.desecrated,
            }
          : x,
      );
      return { item, note: `${m.text.replace("#", "")} → ${to} resistance tier ${t.tier}.` };
    }
    case "chaos": {
      if (item.rarity !== 2) return fail("Needs a rare item.");
      if (!removeRandom(item, rnd, sideFilter(s.omen), s.omen === "whittling" || !!s.whittle))
        return fail("No mod can be removed.");
      return addRandom(pool, item, minLvl, ALL, rnd) ? { item } : fail(noMod);
    }
    case "annul": {
      if (item.rarity === 0) return fail("Needs a magic or rare item.");
      const filt = s.omen === "light" ? (m: ItemMod) => !!m.desecrated : sideFilter(s.omen);
      const n = s.omen === "greater" ? 2 : 1;
      let removed = 0;
      for (let k = 0; k < n; k++) if (removeRandom(item, rnd, filt)) removed++;
      return removed ? { item } : fail("No mod can be removed.");
    }
    case "essence": {
      const opts = pool.essences.filter((e) => e.essence === s.essence);
      if (!opts.length) return fail("This essence does nothing on this base.");
      let e = opts[Math.floor(rnd() * opts.length)];
      // Essence and Alloy mods are crafted mods: one per item, two with Astrid's Creativity. The
      // limit counts the item as it is, before the removal (Abyss on an item whose only crafted mod
      // is the alloy it replaces still needs Astrid's Creativity).
      const lim = item.craftedLimit ?? 1;
      if (item.mods.filter((m) => m.crafted).length >= lim)
        return fail(
          lim > 1
            ? "The item already has its crafted mods."
            : "The item already has a crafted (essence or alloy) mod; Astrid's Creativity allows a second.",
        );
      if (e.removes) {
        if (item.rarity !== 2) return fail("Needs a rare item.");
        const removed = removeRandom(item, rnd, sideFilter(s.omen));
        if (!removed) return fail("No mod can be removed.");
        // An essence with a mod for each side (Abyss) adds the one on the removed mod's side.
        const fits = opts.filter((o) => hasRoom(item, o.m.affix as Side));
        const same = fits.filter((o) => o.m.affix === removed.affix);
        const pick = same.length ? same : fits;
        if (pick.length) e = pick[Math.floor(rnd() * pick.length)];
      } else {
        if (item.rarity !== 1) return fail("Needs a magic item.");
        item.rarity = 2;
      }
      const side = e.m.affix as Side;
      const fam = familySet(item);
      if (!hasRoom(item, side)) return fail(`No room for a ${side}.`);
      if (e.m.families.some((f) => fam.has(f))) return fail("The item already has a mod of that group.");
      item.mods.push(toItemMod(e.m, rnd, { essence: e.essence, crafted: true }));
      return { item };
    }
    case "astrid": {
      if (item.rarity !== 2) return fail("Needs a rare item.");
      if ((item.craftedLimit ?? 1) >= 2) return fail("Astrid's Creativity is already socketed.");
      item.craftedLimit = 2;
      return { item, note: "Astrid's Creativity socketed: one more crafted mod allowed." };
    }
    case "desecrate":
      return desecrate(item, s, rnd);
    case "fracture": {
      if (item.rarity !== 2 || item.mods.length < 4) return fail("Needs a rare item with at least 4 mods.");
      if (item.mods.some((m) => m.fractured)) return fail("The item already has a fractured mod.");
      const free = item.mods.filter((m) => !m.unrevealed);
      const i = item.mods.indexOf(free[Math.floor(rnd() * free.length)]);
      item.mods[i] = { ...item.mods[i], fractured: true };
      return { item };
    }
    case "divine": {
      if (s.omen === "blessed") {
        if (!item.implicits.some((im) => im.ranges.length)) return fail("No implicit values to reroll.");
        item.implicits = item.implicits.map((im) =>
          im.ranges.length ? { ...im, rolls: im.ranges.map(() => rnd()) } : im,
        );
        return { item, note: "Implicit values rerolled." };
      }
      if (!item.mods.some((m) => !m.fractured && m.ranges.length)) return fail("No mod values to reroll.");
      item.mods = item.mods.map((m) => (m.fractured ? m : { ...m, rolls: m.ranges.map(() => rnd()) }));
      return { item };
    }
    case "vaal": {
      if (item.rarity === 0) return fail("Needs a magic or rare item.");
      item.corrupted = true;
      // Omen of Corruption: "your next Vaal Orb will always result in change".
      const [a0, b, c, d] = cfg.vaalOdds;
      const a = s.omen === "corruption" ? 0 : a0;
      const r = rnd() * (a + b + c + d);
      if (r < a) return { item, note: "Corrupted: no other change." };
      if (r < a + b) {
        const free = item.mods.filter((m) => !m.fractured && m.ranges.length);
        const n = Math.min(free.length, 1 + Math.floor(rnd() * 3));
        for (let k = 0; k < n; k++) {
          const pick = free.splice(Math.floor(rnd() * free.length), 1)[0];
          const i = item.mods.indexOf(pick);
          const { fixed: _, ...rest } = pick;
          item.mods[i] = { ...rest, rolls: pick.ranges.map(() => rnd()) };
        }
        return { item, note: `Corrupted: ${n} mod value${n === 1 ? "" : "s"} rerolled.` };
      }
      if (r < a + b + c) {
        const e = pool.corrupted[Math.floor(rnd() * pool.corrupted.length)];
        if (e) item.enchant = toItemMod(e, rnd);
        return { item, note: e ? "Corrupted: enchantment added." : "Corrupted (no enchantment known for this base)." };
      }
      item.extraSockets += 1;
      return { item, note: "Corrupted: socket added." };
    }
    case "quality": {
      const want = qualityCurrency(item.itemClass);
      if (!want)
        return fail("No quality currency for this item class in the emulator (rings and amulets take catalysts).");
      if (s.currency !== want) return fail(`This item takes ${want}.`);
      const q = item.quality ?? 0;
      if (q >= MAX_ITEM_QUALITY) return fail(`Already at ${MAX_ITEM_QUALITY}% quality.`);
      item.quality = Math.min(MAX_ITEM_QUALITY, q + s.n);
      return { item, used: stepItems({ ...s, n: item.quality - q }) };
    }
    case "infuser": {
      const want = infuserFor(item.itemClass);
      if (!want) return fail("No Vaal infuser for this item class.");
      if (s.infuser !== want) return fail(`This item takes ${want}.`);
      const jewellery = want === "Vaal Catalysing Infuser";
      const max = jewellery ? maxQuality(item) : MAX_ITEM_QUALITY + qualityBonus(item);
      const q = jewellery ? (item.catalyst?.quality ?? 0) : (item.quality ?? 0);
      if (q < max)
        return fail(
          `Needs ${max}% ${jewellery ? "catalyst " : ""}quality first ("Can only be used on items at or above maximum quality").`,
        );
      if (q >= max + INFUSER_OVER) return fail(`Already at ${max + INFUSER_OVER}%, the most an infuser reaches.`);
      if (rnd() < (q - max) * INFUSER_FAIL_PER_POINT) {
        item.corrupted = true;
        return {
          item,
          note: `Failed: corrupted at ${q}% (a ${Math.round((q - max) * INFUSER_FAIL_PER_POINT * 100)}% chance).`,
        };
      }
      const nq = Math.min(max + INFUSER_OVER, q + (rnd() < INFUSER_DOUBLE ? 2 : 1));
      if (jewellery) item.catalyst = { ...item.catalyst!, quality: nq };
      else item.quality = nq;
      return { item, note: `Quality ${q}% → ${nq}%.` };
    }
    case "sanctify": {
      if (item.rarity !== 2) return fail("Sanctification needs a rare item.");
      item.mods = item.mods.map((m) => {
        if (m.fractured || m.unrevealed || !m.ranges.length) return m;
        const vs = values(m).map((v, i) =>
          roundHalfUp(v * SANCTIFY_STEPS[Math.floor(rnd() * SANCTIFY_STEPS.length)], rangeDecimals(m.ranges[i])),
        );
        return { ...m, fixed: vs };
      });
      item.sanctified = true;
      return { item, note: "Sanctified: each mod's value × 0.80–1.20; no further modification." };
    }
    case "lock":
      if (item.rarity === 0) return fail("Lock a magic or rare item.");
      item.lock = Math.floor(rnd() * 2 ** 31);
      return { item, note: "Locked: the Use button shows the foreseen result of the selected currency." };
    case "sacrifice": {
      const want = sacrificeOrbFor(item.itemClass);
      if (!want) return fail("No Orb of Sacrifice for this item class.");
      if (s.orb !== want) return fail(`This item takes ${want}.`);
      if (!item.corrupted || item.rarity !== 2) return fail("Needs a corrupted rare item.");
      if (!item.enchant) return fail("Needs a corruption enchantment to upgrade.");
      if (item.enchant.upgraded) return fail("The enchantment is already upgraded (assumed once).");
      item.enchant = { ...item.enchant, upgraded: true };
      const gone = removeRandom(item, rnd);
      return { item, note: `Enchantment upgraded${gone ? `; removed ${modLines(gone)[0] ?? gone.text}` : ""}.` };
    }
    case "instill": {
      if (item.itemClass !== "Amulets") return fail("Only amulets can be anointed.");
      const a = pool.anoints?.find((x) => x.name === s.anoint);
      if (!a) return fail(`No anointment "${s.anoint}" in the data.`);
      const was = item.anoint;
      item.anoint = a.name;
      return { item, note: `Anointed: Allocates ${a.name}${was && was !== a.name ? ` (replaces ${was})` : ""}.` };
    }
  }
}
/** An amulet's anointment as its item line ("Allocates Blinding Flash"). */
export const anointLine = (name: string) => `Allocates ${name}`;
/** The anointment an "Allocates X" line names, if the pool has it (any "(enchant)" marker dropped). */
export function anointOf(pool: Pool, line: string): string | null {
  const m = line
    .trim()
    .replace(/\s*\(enchant\)\s*$/i, "")
    .match(/^Allocates (.+)$/);
  return (m && pool.anoints?.find((a) => a.name.toLowerCase() === m[1].trim().toLowerCase())?.name) ?? null;
}
/** "+#% to Maximum Quality" mods raise the item's maximum quality too (Essence of the Breach). */
function qualityBonus(item: Item): number {
  let extra = 0;
  for (const m of item.mods) if (m.text === "+#% to Maximum Quality") extra += m.ranges[0]?.[0] ?? 0;
  return extra;
}

/** An unrevealed desecrated mod (a bone's, before the reveal). */
export const unrevealedOf = (side: Side, level: number, fractured?: boolean): ItemMod => ({
  id: "unrevealed",
  text: `Unrevealed desecrated ${side}`,
  affix: side,
  families: [],
  tags: [],
  level,
  tier: 0,
  ranges: [],
  rolls: [],
  desecrated: true,
  unrevealed: true,
  ...(fractured ? { fractured } : {}),
});

function desecrate(item: Item, s: Extract<Step, { kind: "desecrate" }>, rnd: Rnd): Applied {
  if (item.rarity !== 2) return fail("Needs a rare item.");
  const altered = s.bone === ALTERED_BONE;
  if (altered && !["Rings", "Amulets", "Belts"].includes(item.itemClass))
    return fail("Altered Collarbones go on rings, amulets and belts.");
  const tier = BONE_TIERS.findIndex((t) => s.bone.startsWith(t));
  if (tier === 0 && item.ilvl > 64) return fail("Gnawed bones need item level 64 or lower.");
  const boneMin = tier === 2 ? 40 : 0;
  const unrevealedMod = (side: Side, level: number, fractured?: boolean) => ({
    ...unrevealedOf(side, level, fractured),
    ...(altered ? { altered: true } : {}),
  });
  if (s.putrefaction) {
    // Omen of Putrefaction: every mod becomes an unrevealed one of its side, and the item is corrupted.
    const n = item.mods.filter((m) => !m.fractured).length;
    if (!n) return fail("No mod to replace.");
    item.mods = item.mods.slice(0, 6).map((m) => (m.fractured ? m : unrevealedMod(m.affix, boneMin)));
    item.corrupted = true;
    return { item, note: `${n} unrevealed mods; the item is corrupted. Reveal them one by one.` };
  }
  if (item.mods.some((m) => m.desecrated)) return fail("The item already has a desecrated mod.");
  const sides: Side[] = s.omen === "sinistral" ? ["prefix"] : s.omen === "dextral" ? ["suffix"] : ["prefix", "suffix"];
  const open = sides.filter((a) => hasRoom(item, a));
  const mark = item.mods.find((m) => m.families.includes("EssenceAbyss"));
  let side: Side;
  if (mark) {
    // The bone takes the Abyss mark's place, and the mark cuts the lowest third of the item level
    // from the reveal (ilvl 82 → level 27 and below).
    side = mark.affix;
    item.mods = item.mods.filter((m) => m !== mark);
    item.mods.push(unrevealedMod(side, Math.max(boneMin, Math.floor(item.ilvl / 3) + 1)));
    return { item };
  } else if (open.length) side = open[Math.floor(rnd() * open.length)];
  else {
    // Full: a random mod (on the omen's side, if any) is removed first.
    const removed = removeRandom(item, rnd, s.omen ? (m) => sides.includes(m.affix) : undefined);
    if (!removed) return fail("No mod can be removed.");
    side = removed.affix;
  }
  item.mods.push(unrevealedMod(side, boneMin));
  return { item };
}

export interface RevealOption {
  m: PoolMod;
  desecratedOnly: boolean;
  /** An Altered Collarbone's otherworldly mod. */
  otherworldly?: boolean;
}

/** The desecrated mod's Abyssal lord: poe2db tags each one (`amanamu_mod` …) per item class. */
export const lordOf = (m: { lord: string | null }) => m.lord ?? null;

/** Three distinct-group options for the unrevealed mod; a lord omen makes one of them that lord's. */
export function revealOptions(pool: Pool, item: Item, rnd: Rnd, cfg: Settings, lord?: Lord): RevealOption[] {
  const u = item.mods.find((m) => m.unrevealed);
  if (!u) return [];
  const fam = familySet(item);
  const minLvl = u.level;
  type C = RevealOption & { weight: number };
  // A mod in both lists (ring "#% increased Exposure Effect") is drawn once, as otherworldly.
  const other = new Set(u.altered ? (pool.otherworldly ?? []).map((m) => m.id) : []);
  const cands: C[] = [
    ...pool.mods
      .filter(
        (m) =>
          m.affix === u.affix &&
          m.weight > 0 &&
          m.level <= item.ilvl &&
          meetsMin(pool.mods, m, item.ilvl, minLvl) &&
          !m.families.some((f) => fam.has(f)) &&
          !exclusivityBlocks(item, m),
      )
      .map((m) => ({ m, desecratedOnly: false, weight: m.weight })),
    // A bone's (or the Abyss mark's) minimum modifier level cuts normal tiers only, never desecrated
    // mods (gear's are all level 65 anyway, jewels' are level 1 on poe2db).
    ...pool.desecrated
      .filter(
        (m) =>
          !other.has(m.id) &&
          m.affix === u.affix &&
          m.level <= item.ilvl &&
          !m.families.some((f) => fam.has(f)) &&
          !exclusivityBlocks(item, m),
      )
      .map((m) => ({ m, desecratedOnly: true, weight: cfg.desecratedWeight * poolScale(pool) })),
    // An Altered Collarbone's reveal: the base's otherworldly mods too, at a set weight (unknown).
    ...(u.altered ? (pool.otherworldly ?? []) : [])
      .filter(
        (m) =>
          m.affix === u.affix &&
          m.level <= item.ilvl &&
          !m.families.some((f) => fam.has(f)) &&
          !exclusivityBlocks(item, m),
      )
      .map((m) => ({
        m,
        desecratedOnly: true,
        otherworldly: true,
        weight: (cfg.otherworldlyWeight ?? DEFAULT_SETTINGS.otherworldlyWeight!) * poolScale(pool),
      })),
  ];
  const picked: C[] = [];
  if (lord) {
    // With a lord omen every reveal offers at least one of that lord's mods (community testing, patch 0.5).
    const ls = cands.filter((c) => lordOf(c.m) === lord);
    if (ls.length) picked.push(ls[Math.floor(rnd() * ls.length)]);
  }
  let rest = cands.filter((c) => !picked.some((p) => p.m.families.some((f) => c.m.families.includes(f))));
  while (picked.length < 3 && rest.length) {
    const o = pickWeighted(rest, rnd)!;
    picked.push(o);
    rest = rest.filter((c) => !c.m.families.some((f) => o.m.families.includes(f)));
  }
  return picked.map(({ m, desecratedOnly, otherworldly }) => ({
    m,
    desecratedOnly,
    ...(otherworldly ? { otherworldly } : {}),
  }));
}

/** Reveals the first unrevealed mod (Omen of Putrefaction leaves several, revealed one by one). */
/** The pool's largest normal weight ÷ 1000, at most 1: 1 for gear, 0.1 for jewels (all mods 100). */
const scaleCache = new WeakMap<Pool, number>();
function poolScale(pool: Pool): number {
  let s = scaleCache.get(pool);
  if (s == null) {
    s = Math.min(1, Math.max(0, ...pool.mods.map((m) => m.weight)) / 1000) || 1;
    scaleCache.set(pool, s);
  }
  return s;
}

export function reveal(item: Item, o: RevealOption, rnd: Rnd): Item {
  const next = clone(item);
  const i = next.mods.findIndex((m) => m.unrevealed);
  if (i >= 0) next.mods[i] = toItemMod(o.m, rnd, { desecrated: true, fractured: next.mods[i].fractured });
  return next;
}

// ------------------------------------------------------------------ odds of the next step

export interface OddsRow {
  key: string;
  text: string;
  affix: Side;
  /** Chance the step leaves this mod (any tier) newly on the item. */
  p: number;
  byTier: Map<number, number>;
  /** Its weight isn't confirmed: poe2db's placeholder 1, a desecrated or an otherworldly mod (a setting). */
  weight?: WeightFlag;
}
export type WeightFlag = "placeholder" | "desecrated" | "otherworldly";
export const WEIGHT_FLAG_TEXT: Record<WeightFlag, string> = {
  placeholder: "Weight unknown (the data has a placeholder), so this chance is likely too low.",
  desecrated: "Weight unknown: uses your Desecrated mod weight setting.",
  otherworldly: "Weight unknown: uses your Otherworldly mod weight setting.",
};

const famKey = (m: { affix: string; families: string[] }) => `${m.affix}:${m.families.join("+")}`;

function addRows(rows: Map<string, OddsRow>, m: PoolMod | ItemMod, p: number, flag?: WeightFlag) {
  const k = famKey(m);
  let r = rows.get(k);
  if (!r) {
    r = { key: k, text: m.text, affix: m.affix as Side, p: 0, byTier: new Map() };
    rows.set(k, r);
  }
  if (flag) r.weight = flag;
  r.p += p;
  r.byTier.set(m.tier, (r.byTier.get(m.tier) ?? 0) + p);
}

function drawInto(rows: Map<string, OddsRow>, pool: Pool, item: Item, minLevel: number, allow: Allow, scale: number) {
  const el = eligible(pool, item, minLevel, allow);
  const total = el.reduce((s, m) => s + m.weight, 0);
  if (total <= 0) return;
  for (const m of el) addRows(rows, m, (scale * m.weight) / total, m.unweighted ? "placeholder" : undefined);
}

/**
 * What the step adds and with what chance. Exact for one-draw steps (Transmutation,
 * Augmentation, Regal, Exalted without the Greater omen, Chaos); Monte Carlo for the rest.
 * `exact` false = estimated from `runs` tries.
 */
export function stepOdds(
  pool: Pool,
  item: Item,
  s: Step,
  cfg: Settings,
  runs = 4000,
): { rows: OddsRow[]; exact: boolean; applies: number } {
  const rows = new Map<string, OddsRow>();
  const minLvl = "tier" in s ? (MIN_LEVEL[s.kind]?.[s.tier] ?? 0) : 0;
  const probe = applyStep(pool, item, s, mulberry32(1), cfg);
  if ("error" in probe) return { rows: [], exact: true, applies: 0 };
  const exactAdd = (next: Item, allow: Allow) => {
    drawInto(rows, pool, next, minLvl, allow, 1);
    return { rows: sorted(rows), exact: true, applies: 1 };
  };
  switch (s.kind) {
    case "transmute":
      return exactAdd({ ...item, rarity: 1 }, ALL);
    case "augment":
      return exactAdd(item, ALL);
    case "regal":
      return exactAdd({ ...item, rarity: 2 }, only(s.omen));
    case "exalt":
      if (s.omen !== "greater" && !s.catalysing) return exactAdd(item, only(s.omen));
      break;
    case "chaos": {
      const c = removable(item, sideFilter(s.omen), s.omen === "whittling" || !!s.whittle);
      for (const r of c)
        drawInto(rows, pool, { ...item, mods: item.mods.filter((m) => m !== r) }, minLvl, ALL, 1 / c.length);
      return { rows: sorted(rows), exact: true, applies: 1 };
    }
    case "instill":
      return { rows: [], exact: true, applies: 1 }; // adds no mod: the anointment is the pick
  }
  // Monte Carlo: count mods on the result that weren't on the item (by object identity).
  const rnd = mulberry32(12345);
  const placeholder = new Set(pool.mods.filter((m) => m.unweighted).map((m) => m.id));
  const before = new Set(item.mods);
  let ok = 0;
  for (let r = 0; r < runs; r++) {
    const out = applyStep(pool, item, s, rnd, cfg);
    if ("error" in out) continue;
    ok++;
    for (const m of out.item.mods)
      if (
        !before.has(m) &&
        !m.unrevealed &&
        !(s.kind === "divine" || s.kind === "vaal" || s.kind === "fracture" || s.kind === "sanctify")
      )
        addRows(rows, m, 1, placeholder.has(m.id) ? "placeholder" : undefined);
  }
  for (const r of rows.values()) {
    r.p /= runs;
    for (const [t, v] of r.byTier) r.byTier.set(t, v / runs);
  }
  return { rows: sorted(rows), exact: false, applies: ok / runs };
}
const sorted = (rows: Map<string, OddsRow>) => [...rows.values()].sort((a, b) => b.p - a.p);

/** Chance each group shows up among the three reveal options (Monte Carlo). */
export function revealOdds(pool: Pool, item: Item, cfg: Settings, lord?: Lord, runs = 3000): OddsRow[] {
  const rows = new Map<string, OddsRow>();
  const rnd = mulberry32(777);
  for (let r = 0; r < runs; r++)
    for (const o of revealOptions(pool, item, rnd, cfg, lord))
      addRows(
        rows,
        o.m,
        1 / runs,
        o.otherworldly ? "otherworldly" : o.desecratedOnly ? "desecrated" : o.m.unweighted ? "placeholder" : undefined,
      );
  return sorted(rows);
}

// ------------------------------------------------------------------ values and item text

function decimals(x: number) {
  const s = String(x);
  const i = s.indexOf(".");
  return i < 0 ? 0 : s.length - i - 1;
}

/** A roll in 0..1 → a value in [min, max] on the range's own step (whole numbers, or tenths …). */
export function rollValue([a, b]: [number, number], roll: number): number {
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  const d = Math.max(decimals(a), decimals(b));
  const step = 10 ** -d;
  const n = Math.round((hi - lo) / step) + 1;
  const v = lo + Math.min(n - 1, Math.floor(roll * n)) * step;
  return Number(v.toFixed(d));
}

/** Number of values a range can roll on its own step, and which of them `roll` lands on (0 = lowest). */
function rollStep([a, b]: [number, number], roll: number): { n: number; k: number } {
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  const step = 10 ** -Math.max(decimals(a), decimals(b));
  const n = Math.round((hi - lo) / step) + 1;
  return { n, k: Math.min(n - 1, Math.floor(roll * n)) };
}

/**
 * What a Divine Orb does to one mod (every value rerolled evenly on its step, independently):
 * the chance it rolls every value at the top, and at least as high as now on every value.
 * Null when a Divine can't change it (fractured, fixed / sanctified values, no ranges).
 */
export function divineOdds(m: {
  ranges: [number, number][];
  rolls: number[];
  fixed?: number[];
  fractured?: boolean;
}): { top: number; atLeast: number; atTop: boolean } | null {
  if (m.fractured || m.fixed || !m.ranges.length) return null;
  let top = 1;
  let atLeast = 1;
  let atTop = true;
  m.ranges.forEach((r, i) => {
    const { n, k } = rollStep(r, m.rolls[i] ?? 0);
    top /= n;
    atLeast *= (n - k) / n;
    if (k < n - 1) atTop = false;
  });
  if (top === 1) return null;
  return { top, atLeast, atTop };
}

/** Splits a hybrid's ", "-joined text into lines; a piece without `#` belongs to the one before. */
export function splitLines(text: string): string[] {
  const out: string[] = [];
  for (const p of text.split(", ")) {
    if (out.length && !p.includes("#")) out[out.length - 1] += ", " + p;
    else out.push(p);
  }
  return out;
}

/** Lines of a mod with its values; `advanced` adds "(min-max)" after each value. */
/** `mult`: catalyst quality on jewellery (`catalystMult`), values rounded down. */
export function modLines(
  m: { text: string; ranges: [number, number][]; rolls: number[]; fixed?: number[] },
  advanced = false,
  mult = 1,
): string[] {
  let i = 0;
  return splitLines(m.text).map((line) =>
    line.replace(/#/g, () => {
      const r = m.ranges[i];
      const v = modValue(m, i, mult);
      i++;
      if (!r) return "#";
      return advanced && r[0] !== r[1] ? `${v}(${r[0]}-${r[1]})` : String(v);
    }),
  );
}

/** A value raised by catalyst quality, rounded down (tenths stay tenths). */
export const scaleValue = (v: number, mult: number) =>
  mult === 1 ? v : Number.isInteger(v) ? Math.floor(v * mult + 1e-9) : Math.floor(v * mult * 10 + 1e-9) / 10;

/** The mod's i-th value as shown (fixed, else rolled; catalyst `mult` applied). */
export function modValue(
  m: { ranges: [number, number][]; rolls: number[]; fixed?: number[] },
  i: number,
  mult = 1,
): number {
  const r = m.ranges[i];
  return scaleValue(m.fixed?.[i] ?? (r ? rollValue(r, m.rolls[i] ?? 0) : 0), mult);
}

export const values = (m: { ranges: [number, number][]; rolls: number[]; fixed?: number[] }) =>
  m.ranges.map((r, i) => m.fixed?.[i] ?? rollValue(r, m.rolls[i] ?? 0));

/** Sum of the values of a mod line matching `re` (one capture per value), local lines only. */
function sumLine(item: Item, re: RegExp): number[] {
  const tot: number[] = [];
  for (const m of item.mods) {
    if (m.unrevealed) continue;
    for (const line of modLines(m)) {
      const x = re.exec(line);
      if (x) x.slice(1).forEach((v, i) => (tot[i] = (tot[i] ?? 0) + Number(v)));
    }
  }
  return tot;
}

/**
 * Weapon / armour property lines with the item's local mods applied (quality 0): flat added
 * damage and defences, % increased, attack speed, crit. Lines that aren't local (rings'
 * "to Attacks", amulets' defences) don't change a base without that property.
 */
export function propertyLines(item: Item): string[] {
  const p = item.props;
  const out: string[] = [];
  const N = "(\\d+(?:\\.\\d+)?)";
  if (p.physical_damage_max) {
    const [fa = 0, fb = 0] = sumLine(item, new RegExp(`^Adds ${N} to ${N} Physical Damage$`));
    const [inc0 = 0] = sumLine(item, new RegExp(`^${N}% increased Physical Damage$`));
    // Quality adds to local increased physical damage (assumed additive, as in PoE1).
    const inc = inc0 + (item.quality ?? 0);
    const lo = Math.round((p.physical_damage_min + fa) * (1 + inc / 100));
    const hi = Math.round((p.physical_damage_max + fb) * (1 + inc / 100));
    out.push(`Physical Damage: ${lo}-${hi}`);
  }
  if (p.physical_damage_max || p.attack_time) {
    const ele: string[] = [];
    for (const el of ["Fire", "Cold", "Lightning"]) {
      const [a, b] = sumLine(item, new RegExp(`^Adds ${N} to ${N} ${el} Damage$`));
      if (a || b) ele.push(`${a}-${b}`);
    }
    if (ele.length) out.push(`Elemental Damage: ${ele.join(", ")}`);
    const [ca, cb] = sumLine(item, new RegExp(`^Adds ${N} to ${N} Chaos Damage$`));
    if (ca || cb) out.push(`Chaos Damage: ${ca}-${cb}`);
  }
  if (p.critical_strike_chance) {
    const [add = 0] = sumLine(item, new RegExp(`^\\+${N}% to Critical Hit Chance$`));
    out.push(`Critical Hit Chance: ${(p.critical_strike_chance / 100 + add).toFixed(2)}%`);
  }
  if (p.attack_time) {
    const [ias = 0] = sumLine(item, new RegExp(`^${N}% increased Attack Speed$`));
    out.push(`Attacks per Second: ${((1000 / p.attack_time) * (1 + ias / 100)).toFixed(2)}`);
  }
  const def = (keys: string[], label: string, flat: string, incNames: string[]) => {
    // repoe-fork spells it "energy_shield"; "energyshield" (Craft of Exile's) kept for older fixtures.
    const base = keys.map((k) => p[k]).find((v) => v) ?? 0;
    if (!base) return;
    const [f = 0] = sumLine(item, new RegExp(`^\\+${N} to ${flat}$`));
    let inc = item.quality ?? 0;
    for (const n of incNames) inc += sumLine(item, new RegExp(`^${N}% increased ${n}$`))[0] ?? 0;
    out.push(`${label}: ${Math.round((base + f) * (1 + inc / 100))}`);
  };
  def(["armour"], "Armour", "Armour", [
    "Armour",
    "Armour and Evasion",
    "Armour and Energy Shield",
    "Armour, Evasion and Energy Shield",
  ]);
  def(["evasion"], "Evasion Rating", "Evasion Rating", [
    "Evasion Rating",
    "Armour and Evasion",
    "Evasion and Energy Shield",
    "Armour, Evasion and Energy Shield",
  ]);
  def(["energyshield", "energy_shield"], "Energy Shield", "maximum Energy Shield", [
    "Energy Shield",
    "Armour and Energy Shield",
    "Evasion and Energy Shield",
    "Armour, Evasion and Energy Shield",
  ]);
  if (p.block) out.push(`Block chance: ${p.block}%`);
  if (p.spirit) out.push(`Spirit: ${p.spirit}`);
  return out;
}

const SEP = "--------";
const RARITY = ["Normal", "Magic", "Rare"];

/**
 * The item as the game's advanced copy (Ctrl+Alt+C) would show it: what the Trade tab's price
 * check reads. Mod names aren't in the data, so headers carry side and tier only; unrevealed
 * desecrated mods are left out (they can't be searched).
 */
export function itemText(item: Item): string {
  const secs: string[][] = [];
  const head = [`Item Class: ${item.itemClass}`, `Rarity: ${RARITY[item.rarity]}`];
  if (item.rarity === 2) head.push("Crafted Item");
  head.push(item.baseName);
  secs.push(head);
  const props = propertyLines(item);
  if (item.quality) props.unshift(`Quality: +${item.quality}% (augmented)`);
  // Jewellery's catalyst quality (written so a pasted-back item keeps it). The
  // game's label for it is unverified; craftPaste reads this form and "Quality (<Tag> Modifiers)".
  if (item.catalyst?.quality)
    props.unshift(`Quality (${item.catalyst.name} Catalyst): +${item.catalyst.quality}% (augmented)`);
  if (props.length) secs.push(props);
  if (item.extraSockets) secs.push([`Sockets: ${Array(item.extraSockets).fill("S").join(" ")}`]);
  secs.push([`Item Level: ${item.ilvl}`]);
  const enchants = [
    ...(item.notables ?? []).map(anointLine),
    ...(item.anoint ? [anointLine(item.anoint)] : []),
    ...(item.enchant ? modLines(item.enchant, true) : []),
  ];
  if (enchants.length) secs.push(enchants.map((l) => `${l} (enchant)`));
  // Astrid's Creativity socketed (its rune line, poe2db's text), so a paste back keeps it.
  if ((item.craftedLimit ?? 1) >= 2) secs.push(["Can have 1 additional Crafted Modifier (rune)"]);
  if (item.implicits.length) secs.push(["{ Implicit Modifier }", ...item.implicits.flatMap((m) => modLines(m, true))]);
  const mods = [
    ...item.mods.filter((m) => m.affix === "prefix"),
    ...item.mods.filter((m) => m.affix === "suffix"),
  ].filter((m) => !m.unrevealed);
  if (mods.length) {
    const lines: string[] = [];
    for (const m of mods) {
      // Both flags in the header (the line carries one marker), so a fractured desecrated mod keeps
      // both.
      const kind = `${m.fractured ? "Fractured " : ""}${m.desecrated ? "Desecrated " : ""}${m.affix === "prefix" ? "Prefix" : "Suffix"} Modifier`;
      const tags = m.tags.filter((t) => !t.startsWith("Cat. ") && t !== "Has Attack Mod");
      lines.push(`{ ${kind} (Tier: ${m.tier})${tags.length ? " — " + tags.join(", ") : ""} }`);
      const suffix = m.fractured ? " (fractured)" : m.desecrated ? " (desecrated)" : m.crafted ? " (crafted)" : "";
      lines.push(...modLines(m, true).map((l) => l + suffix));
    }
    secs.push(lines);
  }
  const flags: string[] = [];
  if (item.mods.some((m) => m.fractured)) flags.push("Fractured Item");
  if (item.sanctified) flags.push("Sanctified");
  if (item.corrupted) flags.push("Corrupted");
  if (flags.length) secs.push(flags);
  return secs.map((s) => s.join("\n")).join(`\n${SEP}\n`) + "\n";
}
