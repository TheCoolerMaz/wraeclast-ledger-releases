// The solver panel's costs: a new base's price (per base, granted skill and notables), a start over on
// another starting item, what a click costs and how many clicks a start over takes; the base's trade check.
import { useEffect, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api } from "../../../api";
import { prefs } from "../../../lib/prefs";
import { grantedName, grantedSkills, itemText, mulberry32, newItem, notablePicks } from "../craftSim";
import type { BaseItem, Item, Pool } from "../craftSim";
import type { PriceFocus } from "../recipes/craftRecipes";
import { applyFocus } from "../../trade/priceFocus";
import { grantedKeep, notablesKeep } from "./stageCheck";

/** A new base's price, set by the user (none until then: starting over isn't free). */
export const readBase = (id: string): number | null => {
  const v = prefs.getStr(`craft.plan.base.${id}`);
  const n = v == null || v === "" ? NaN : Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
};

export function usePlanCosts({
  pool,
  base,
  ilvl,
  item,
  league,
  granted,
  notables,
}: {
  pool: Pool;
  base: BaseItem | null;
  ilvl: number;
  item: Item | null;
  league: string;
  granted: string | null;
  notables: (string | null)[];
}) {
  // Starting over buys a new base: its price comes from the market (the buttons below), never a
  // free default. Typed as text so an empty box stays empty.
  // Per pool, and per granted skill where the base grants one of a list (an Archmage Absent Amulet and a
  // Rhoa Mount one aren't the same price).
  // Picked notables (Twisted / Distorted Amulets) likewise.
  const notablesOn = notablePicks(pool, base, notables).filter((n): n is string => !!n);
  const baseKey = [pool.base.id, ...(granted ? [grantedName(granted)] : []), ...notablesOn].join(".");
  const [baseText, setBaseText] = useState(() => readBase(baseKey)?.toString() ?? "");
  useEffect(() => setBaseText(readBase(baseKey)?.toString() ?? ""), [baseKey]);
  const baseNum = baseText.trim() === "" ? NaN : Number(baseText.replace(",", "."));
  const basePrice = Number.isFinite(baseNum) && baseNum >= 0 ? baseNum : null;
  // With a pasted starting item: starting over can buy another one of it (its price typed here; empty =
  // a new base). Not stored, like the pasted text.
  const [restartText, setRestartText] = useState("");
  const restartNum = restartText.trim() === "" ? NaN : Number(restartText.replace(",", "."));
  const restartPrice = item && Number.isFinite(restartNum) && restartNum >= 0 ? restartNum : null;
  // Clicks: the solve can weigh each click (an item used, a reveal pick, an Echoes throw-back) at a
  // divine price, and a start over at its own number of clicks. Empty / 0 = divine only; the clicks
  // are reported either way.
  const [clickText, setClickText] = useState(() => prefs.getStr("craft.plan.clickPrice") ?? "");
  useEffect(() => prefs.setStr("craft.plan.clickPrice", clickText.trim()), [clickText]);
  const clickNum = Number(clickText.replace(",", "."));
  const clickPrice = clickText.trim() !== "" && Number.isFinite(clickNum) && clickNum > 0 ? clickNum : 0;
  const [restartClicksText, setRestartClicksText] = useState(() => prefs.getStr("craft.plan.restartClicks") || "1");
  useEffect(() => prefs.setStr("craft.plan.restartClicks", restartClicksText.trim()), [restartClicksText]);
  const rcNum = Number(restartClicksText.replace(",", "."));
  const restartClicks = restartClicksText.trim() !== "" && Number.isFinite(rcNum) && rcNum >= 0 ? rcNum : 1;
  const [checkErr, setCheckErr] = useState<string | null>(null);
  const grantedOn = !!(granted && base && grantedSkills(base).includes(granted));
  /** "Absent Amulet granting Archmage" (or just the base). */
  const baseLabel = `${base?.name ?? pool.base.name}${grantedOn ? ` granting ${grantedName(granted!)}` : ""}${notablesOn.length ? ` allocating ${notablesOn.join(" + ")}` : ""}`;
  // A normal base of this type at the item level, as the trade search sees it.
  const baseCheck = (): { text: string; focus: PriceFocus } | null => {
    if (!base) return null;
    const it = newItem(pool, base, ilvl, mulberry32(1), granted);
    if (it.notables) notablesOn.length ? (it.notables = notablesOn) : delete it.notables;
    return {
      text: itemText(it),
      focus: {
        keep: [...grantedKeep(base, granted), ...notablesKeep(pool, base, notablesOn)],
        anyOf: [],
        base: base.name,
        rarity: "normal",
        ilvl,
        fractured: false,
        note: `Solver: a new ${baseLabel} (normal, item level ${ilvl} or more) to start over on`,
      },
    };
  };
  const onSite = () => {
    const g = baseCheck();
    if (!g) return;
    setCheckErr(null);
    (async () => {
      const pc = await api.tradePriceCheck(g.text, league);
      await openUrl(await api.tradeLink(league, applyFocus(pc.state, g.focus).state));
    })().catch((e) => setCheckErr(String(e)));
  };
  return {
    notablesOn,
    grantedOn,
    baseLabel,
    baseKey,
    baseText,
    setBaseText,
    basePrice,
    restartText,
    setRestartText,
    restartPrice,
    clickText,
    setClickText,
    clickPrice,
    restartClicksText,
    setRestartClicksText,
    restartClicks,
    checkErr,
    baseCheck,
    onSite,
  };
}
export type PlanCosts = ReturnType<typeof usePlanCosts>;
