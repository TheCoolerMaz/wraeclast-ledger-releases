// Craft tab: a crafting emulator over poe2db's data (bases, mod tiers, weights). Pick a
// base, apply currency one step at a time (undo keeps the history), see the next step's odds,
// then send the item to the Trade tab's price check. Nothing is stored: the item lives in this
// tab only (view preferences aside).
// The state by concern: the data and prices (useCraftData.ts), the views and what passes between them
// (useCraftView.ts), the base and the item in hand (useEmulatorItem.ts), the currency and its odds
// (useCurrencyPick.ts); the emulator's parts render from CurrencyPanel.tsx, EmulatorPanels.tsx and
// OddsPanel.tsx.
import { SearchStrings } from "./search/SearchStrings";
import { SubNav } from "../../components/SubNav";
import { ItemCard, CardSection, CardLine, RARITY_BY_INDEX } from "../../components/ItemCard";
import { useMemo, useState, type ReactNode } from "react";
import { api } from "../../api";
import type { PriceFocus } from "./recipes/craftRecipes";
import { attemptStart } from "./recipes/recipePlay";
import { CraftLibrary } from "./recipes/CraftLibrary";
import type { Recipe } from "./recipes/craftRecipes";
import { CraftGuide, guideOf, type Guide } from "./solver/CraftGuide";
import { Solver } from "./solver/Solver";
import { useIcons } from "../../components/icons";
import { RESTART_ITEM_USE } from "./solver/craftCheck";
import {
  anointLine,
  catalystMult,
  DEFAULT_SETTINGS,
  divineOdds,
  itemText,
  maxQuality,
  modLines,
  modValue,
  openSlots,
  propertyLines,
  scaleValue,
  splitLines,
  type ItemMod,
  type Item,
  type Pool,
  type Settings,
} from "./craftSim";
import { useCraftData, useMarketPrices } from "./useCraftData";
import { useCraftLinks, useCraftView } from "./useCraftView";
import { useEmulatorItem, useItemPaste, usePoolPick, useSpent } from "./useEmulatorItem";
import { useCurrencyPick, useOdds, useStepCheck } from "./useCurrencyPick";
import { CurrencyPanel } from "./CurrencyPanel";
import { BasePanel, CraftDataStatus, EmulatorSettings, ItemActions, RevealPanel, SpentPanel } from "./EmulatorPanels";
import { OddsPanel } from "./OddsPanel";

const RARITY = ["normal", "magic", "rare"];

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
  // Every hook runs before the early return below; their order is their effects' order (a new item on
  // the base, then a recipe's or pasted item put in, then a followed solve's start: useEmulatorItem).
  const links = useCraftLinks();
  const { guide, setGuide, tried, setTried, setOpenReq, setPlanReq, setCraftsBase } = links;
  const data = useCraftData();
  const { status, groups, err, setErr } = data;
  const { prices, liquidity } = useMarketPrices(league, refreshKey);
  const { view, setView, emuSeen, solveSeen, craftsSeen } = useCraftView();
  const icons = useIcons();
  const pick = usePoolPick(groups, setErr);
  const { pool, baseItem, ilvl, setPoolId, setBaseName, setIlvl } = pick;
  const [cfg, setCfg] = useState<Settings>(DEFAULT_SETTINGS);
  const emu = useEmulatorItem({ pool, baseItem, ilvl, cfg, guide, tried, setTried });
  const { item } = emu;
  const paste = useItemPaste({ active, view, groups, pick, emu });
  const currency = useCurrencyPick(pool, item);
  const { step } = currency;
  const check = useStepCheck({ pool, item, step, cfg, prices });
  const odds = useOdds({ pool, item, step, cfg, lord: emu.lord });
  const spent = useSpent(emu.history, prices, guide, tried);
  const unweighted = useMemo(
    () => [...new Set((pool?.mods ?? []).filter((m) => m.unweighted).map((m) => m.text))],
    [pool],
  );

  const follow = (g: Guide) => {
    setGuide(g);
    setPoolId(g.poolId);
    if (g.base) setBaseName(g.base);
    setIlvl(g.ilvl);
    setView("emulator");
  };
  // A recipe's "Craft it in the emulator": its base, item level and starting item, not guided.
  const tryRecipe = (r: Recipe, rp: Pool, basePrice?: number) => {
    const b = groups?.flatMap((g) => g.bases).find((x) => x.name === r.poolName);
    if (!b) return;
    const seed = 1 + Math.floor(Math.random() * 2 ** 30);
    const it = attemptStart(r, rp, seed);
    setGuide(null);
    setTried({ recipe: r, poolId: b.id, base: r.baseItem, seed, n: 1, basePrice: basePrice ?? r.basePriceDiv });
    // The starting item is bought: counted at the recipe's price, like a solve's base.
    emu.setTryReq({
      poolId: b.id,
      base: r.baseItem,
      ilvl: it.ilvl,
      item: it,
      history: [
        {
          before: it,
          label: `${r.name}: its starting item`,
          used: [RESTART_ITEM_USE],
          price: basePrice ?? r.basePriceDiv,
        },
      ],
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

  const dataStatus = status && (
    <CraftDataStatus status={status} dl={data.dl} busy={data.busy} onDownload={data.download} />
  );
  const unweightedNote = view === "emulator" && unweighted.length > 0 && (
    <span
      className="warn-text"
      title="Their weight is unknown (a placeholder in the data), so they almost never roll here."
    >
      poe2db gives no weight for {unweighted.join(", ")} on this base (counted as 1).
    </span>
  );
  const dataLine = status && <div className="cr-data muted">{dataStatus}</div>;

  if (!status?.present || !groups) {
    return (
      <main className="craft-empty">
        <div className="empty">
          <p>
            The Craft tab uses poe2db's PoE2 modifier data: every item class's mod pool with tier levels, spawn weights
            and roll ranges, plus repoe-fork's base types.
          </p>
          {dataLine}
          {err && <div className="error">{err}</div>}
        </div>
      </main>
    );
  }

  const subnav = (
    <SubNav
      items={[
        ["emulator", "Emulator", "Craft one item step by step, optionally guided by a solved craft"],
        ["solve", "Solver", "The item you want in, the cheapest way to craft it out"],
        ["crafts", "Crafts", "Your saved solves and the Craft of Exile import, with what one finished item costs"],
        [
          "search",
          "Search strings",
          "A regex for the game's stash / vendor / map device search box from lines you pick: gear mods, waystones, tablets",
        ],
      ]}
      value={view}
      onChange={setView}
    >
      {dataStatus}
    </SubNav>
  );
  const solveView = solveSeen && (
    <div className="tab-keep" hidden={view !== "solve"}>
      <Solver
        league={league}
        refreshKey={refreshKey}
        onPriceCheck={onPriceCheck}
        onCraft={follow}
        openReq={links.openReq}
        planReq={links.planReq}
        liquidity={liquidity}
      />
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
          baseFilter={links.craftsBase}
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
              <BasePanel groups={groups} pick={pick} item={item} setItem={emu.setItem} />

              <CurrencyPanel
                currency={currency}
                pool={pool}
                item={item}
                prices={prices}
                check={check}
                msg={emu.msg}
                onUse={() => emu.use(step)}
              />

              <EmulatorSettings cfg={cfg} setCfg={setCfg} />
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
                      {item.catalyst &&
                        ` · ${item.catalyst.name} quality ${item.catalyst.quality}% (max ${maxQuality(item)})`}
                      {(item.craftedLimit ?? 1) > 1 && " · Astrid's Creativity"}
                      {item.quality ? ` · quality ${item.quality}%` : ""}
                      {item.sanctified && " · sanctified"}
                      {item.lock != null && " · Hinekora's Lock"}
                    </>
                  }
                />
              )}

              {check.unrevealed && <RevealPanel emu={emu} />}

              <ItemActions
                emu={emu}
                unrevealed={check.unrevealed}
                onPriceCheck={onPriceCheck}
                pasteText={paste.pasteText}
                setPasteText={paste.setPasteText}
                pasteItem={paste.pasteItem}
              />

              <SpentPanel history={emu.history} spent={spent} icons={icons} />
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
                  revealOpts={emu.revealOpts}
                  onDraw={() => emu.drawReveal(false)}
                  onReveal={emu.choose}
                  onApply={emu.applyMany}
                  onPickCraft={() => (setCraftsBase({ id: pool.base.id, name: pool.base.name }), setView("crafts"))}
                  onStop={() => setGuide(null)}
                  tried={tried && pool.base.id === tried.poolId && baseItem?.name === tried.base ? tried : null}
                  onStopTried={() => setTried(null)}
                  onNewAttempt={emu.newAttempt}
                  onSwitch={() => guide && follow(guide)}
                />
              )}
              <OddsPanel odds={odds} step={step} />
            </section>
          </main>
        </div>
      )}
    </>
  );
}

const fmtOdds = (p: number) => {
  const x = 1 / p;
  return x < 1000 ? String(Math.round(x)) : x.toLocaleString("en-US", { maximumFractionDigits: 0 });
};
const pctOdds = (p: number) =>
  p >= 0.1 ? `${Math.round(p * 100)}%` : p >= 0.001 ? `${(p * 100).toFixed(1)}%` : `${(p * 100).toPrecision(2)}%`;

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
        parts.push(
          <span key={j} className="cr-range">
            ({scaleValue(Math.min(r[0], r[1]), mult)}–{scaleValue(Math.max(r[0], r[1]), mult)})
          </span>,
        );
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
              <span
                className="cr-roll"
                title={`A Divine Orb rolls this to the top 1 in ${fmtOdds(odds.top)}, and at least this high ${pctOdds(odds.atLeast)} of the time.`}
              >
                top 1 in {fmtOdds(odds.top)}
              </span>
            ))}
          {m.fractured && <span className="badge">fractured</span>}
          {m.desecrated && <span className="badge">desecrated</span>}
          {m.crafted && <span className="badge">crafted</span>}
          {mult !== 1 && (
            <span
              className="badge"
              title="Catalyst quality on this ring or amulet raises this mod's values (rounded down)"
            >
              +{Math.round((mult - 1) * 100)}% quality
            </span>
          )}
          {m.essence && (
            <span className="badge">{m.essence.replace(/^(Lesser |Greater |Perfect )?Essence of /, "")}</span>
          )}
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
export function CraftItemCard({
  item,
  meta,
  size,
  className,
  name,
}: {
  item: Item;
  meta?: ReactNode;
  size?: "full" | "compact";
  className?: string;
  name?: null;
}) {
  const slots = openSlots(item);
  const mods = [...item.mods.filter((m) => m.affix === "prefix"), ...item.mods.filter((m) => m.affix === "suffix")];
  const props = propertyLines(item);
  return (
    <ItemCard
      rarity={RARITY_BY_INDEX[item.rarity]}
      name={item.rarity === 2 && name !== null ? "Crafted Item" : undefined}
      base={item.baseName}
      meta={meta}
      size={size}
      className={className}
      copy={() => itemText(item)}
    >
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
            <CardLine
              key={`n-${n}`}
              extra={<span title="Dropped with it (Twisted / Distorted Amulet: two random notables)">base</span>}
            >
              {anointLine(n)}
            </CardLine>
          ))}
          {item.anoint && <CardLine key="anoint">{anointLine(item.anoint)}</CardLine>}
          {item.enchant &&
            modLines(item.enchant).map((l) => (
              <CardLine
                key={l}
                extra={
                  item.enchant!.upgraded ? (
                    <span title="Orb of Sacrifice: the upgraded values aren't in the data">upgraded</span>
                  ) : undefined
                }
              >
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
            open: {slots.prefix} prefix{slots.prefix === 1 ? "" : "es"}, {slots.suffix} suffix
            {slots.suffix === 1 ? "" : "es"}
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
