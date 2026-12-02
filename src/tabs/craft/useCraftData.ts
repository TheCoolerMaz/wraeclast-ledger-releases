// The Craft tab's data: poe2db's crafting data (its status, the base groups, the download shared with the
// first-run dialog) and the exchange prices in divine with their liquidity.
import { useCallback, useEffect, useState } from "react";
import { api } from "../../api";
import { divPrices, type MarketRow } from "../../api/market";
import type { CraftStatus } from "../../api/craft";
import { downloadCraftData, onDownloadEnd, useDownloads } from "../../lib/dataDownload";
import type { BaseGroup } from "./craftSim";
import type { Liquidity } from "./CraftPremade";

export function useCraftData() {
  const [status, setStatus] = useState<CraftStatus | null>(null);
  const [groups, setGroups] = useState<BaseGroup[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  // the crafting data download, shared with the first-run dialog (dataDownload.ts)
  const dl = useDownloads().craft;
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
  const download = () => {
    setErr(null);
    downloadCraftData().catch((e) => setErr(String(e)));
  };
  return { status, groups, err, setErr, dl, busy: dl.running, download };
}
export type CraftData = ReturnType<typeof useCraftData>;

/** The exchange prices in divine and each item's liquidity, re-read after each sync (`refreshKey`). */
export function useMarketPrices(league: string, refreshKey: number) {
  const [prices, setPrices] = useState<Map<string, number>>(new Map());
  const [liquidity, setLiquidity] = useState<Map<string, Liquidity>>(new Map());
  useEffect(() => {
    if (!league) return;
    let live = true;
    api
      .market(league, "Divine Orb")
      .then((rows: MarketRow[]) => {
        if (!live) return;
        setPrices(divPrices(rows));
        setLiquidity(
          new Map(rows.map((r) => [r.name, { hours: r.hours_traded_24h, volDiv: r.vol_24h, changePct: r.change_pct }])),
        );
      })
      .catch(() => live && setPrices(new Map()));
    return () => {
      live = false;
    };
  }, [league, refreshKey]);
  return { prices, liquidity };
}
