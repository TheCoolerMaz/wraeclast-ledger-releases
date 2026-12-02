import { useCallback, useEffect, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { LeagueRanges } from "./shell/LeagueRanges";
import { api } from "./api";
import { fmtHourUtc, fmtHours } from "./lib/format";
import { pickLeague } from "./lib/league";
import { prefs } from "./lib/prefs";
import type { LeagueInfo, SyncProgress } from "./api/market";
import { dataAgeMin, STALE_DATA_MIN } from "./tabs/spreads/spreadsShared";
import { Character } from "./tabs/character/Character";
import type { PriceFocus } from "./tabs/craft/recipes/craftRecipes";
import { Craft } from "./tabs/craft/Craft";
import { Spreads } from "./tabs/spreads/Spreads";
import { Gold } from "./tabs/gold/Gold";
import { Market } from "./tabs/market/Market";
import { Trade } from "./tabs/trade/Trade";
import { DataHealth } from "./shell/DataHealth";
import { Updater } from "./shell/Updater";
import { ApiMeter } from "./shell/ApiMeter";
import { TooltipLayer } from "./components/Tooltip";
import { FirstRunData } from "./shell/FirstRunData";
import "./App.css";

type Tab = "market" | "spreads" | "trade" | "gold" | "character" | "craft";
/** The header's support link, left of the league picker. Opened in the user's browser on a click: no Ko-fi script or
 *  iframe in the app, so nothing is fetched from Ko-fi until then. */
const KOFI_URL = "https://ko-fi.com/thecoolermaz";
/** Ko-fi's cup, from Simple Icons (CC0; see THIRD_PARTY.md), in the text colour. */
function KofiIcon() {
  return (
    <svg className="kofi-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path
        fill="currentColor"
        d="M11.351 2.715c-2.7 0-4.986.025-6.83.26C2.078 3.285 0 5.154 0 8.61c0 3.506.182 6.13 1.585 8.493 1.584 2.701 4.233 4.182 7.662 4.182h.83c4.209 0 6.494-2.234 7.637-4a9.5 9.5 0 0 0 1.091-2.338C21.792 14.688 24 12.22 24 9.208v-.415c0-3.247-2.13-5.507-5.792-5.87-1.558-.156-2.65-.208-6.857-.208m0 1.947c4.208 0 5.09.052 6.571.182 2.624.311 4.13 1.584 4.13 4v.39c0 2.156-1.792 3.844-3.87 3.844h-.935l-.156.649c-.208 1.013-.597 1.818-1.039 2.546-.909 1.428-2.545 3.064-5.922 3.064h-.805c-2.571 0-4.831-.883-6.078-3.195-1.09-2-1.298-4.155-1.298-7.506 0-2.181.857-3.402 3.012-3.714 1.533-.233 3.559-.26 6.39-.26m6.547 2.287c-.416 0-.65.234-.65.546v2.935c0 .311.234.545.65.545 1.324 0 2.051-.754 2.051-2s-.727-2.026-2.052-2.026m-10.39.182c-1.818 0-3.013 1.48-3.013 3.142 0 1.533.858 2.857 1.949 3.897.727.701 1.87 1.429 2.649 1.896a1.47 1.47 0 0 0 1.507 0c.78-.467 1.922-1.195 2.623-1.896 1.117-1.039 1.974-2.364 1.974-3.897 0-1.662-1.247-3.142-3.039-3.142-1.065 0-1.792.545-2.338 1.298-.493-.753-1.246-1.298-2.312-1.298"
      />
    </svg>
  );
}
/** Pref "app.tab": 0 market, 1 flips (default), 2 trade, 3 gold, 4 character, 5 craft; 7 opens the Character
 *  tab's Tree view, 8 the Craft tab's Solve view, 9 its search strings (values kept from earlier tab layouts). */
const TABS: Tab[] = ["market", "spreads", "trade", "gold", "character", "craft"];
/** The "app.tab" value that opens the Craft tab's search strings. */
const INVENTORY_PREF = 9;
/** While a sync stores hours, the open tab and league list refresh at most this often. */
const MID_SYNC_REFRESH_MS = 10_000;
/** The header's tabs in three groups: Currency Exchange data, research tools, and your builds. */
const TAB_GROUPS: { label: string; title: string; tabs: [Tab, string][] }[] = [
  {
    label: "Economy",
    title: "Currency Exchange data: prices, spreads, arbitrage, gold",
    tabs: [
      ["market", "Market"],
      ["spreads", "Spreads"],
      ["gold", "Gold"],
    ],
  },
  {
    label: "Research",
    title: "Looking things up and working them out: trade listings, crafting",
    tabs: [
      ["trade", "Trade"],
      ["craft", "Craft"],
    ],
  },
  {
    label: "Build",
    title: "Your characters: their items, passive trees and skills",
    tabs: [["character", "Character"]],
  },
];
/** Header order, for Ctrl+1 … Ctrl+7. */
const TAB_ORDER: Tab[] = TAB_GROUPS.flatMap((g) => g.tabs.map(([t]) => t));
const TAB_LABEL = new Map(TAB_GROUPS.flatMap((g) => g.tabs));

/** How old the newest stored hour is, beside Sync: every economy number rests on it. Ticks once a minute. */
function DataAge({ latest }: { latest: number | null | undefined }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);
  if (latest == null) return <span className="data-age stale">⚠ no market data yet</span>;
  const m = dataAgeMin(latest, now);
  const stale = m > STALE_DATA_MIN;
  return (
    <span
      className={"data-age" + (stale ? " stale" : "")}
      title="Age of the newest exchange data. An hour or so is as fresh as it gets; the app keeps up on its own."
    >
      {stale && "⚠ "}data {m < 90 ? `${m} min` : fmtHours(m / 60)} old
    </span>
  );
}

const initialTab = (): Tab => {
  const i = prefs.get("app.tab", 1);
  if (i === 8) {
    prefs.setStr("craft.view", "solve");
    return "craft";
  }
  if (i === 7) {
    prefs.setStr("character.view", "tree");
    return "character";
  }
  if (i === INVENTORY_PREF) {
    prefs.setStr("craft.view", "search");
    return "craft";
  }
  const t = TABS[i] ?? "spreads";
  return t;
};

export default function App() {
  // Spreads is the product: open on it, then on whichever tab was last used.
  const [tab, setTab] = useState<Tab>(initialTab);
  useEffect(() => prefs.set("app.tab", TABS.indexOf(tab)), [tab]);
  const [leagues, setLeagues] = useState<LeagueInfo[]>([]);
  const [league, setLeague] = useState("");
  const [progress, setProgress] = useState<SyncProgress | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  // Mid-sync refreshes: the last `SyncProgress.stored` seen and when the views were last refreshed.
  const lastStored = useRef(0);
  const lastMidRefresh = useRef(0);
  const [error, setError] = useState<string | null>(null);
  // Item text handed from the Craft tab to the Trade tab's price check (n tells repeats apart).
  const [tradeIncoming, setTradeIncoming] = useState<{ text: string; n: number; focus?: PriceFocus | null } | null>(
    null,
  );
  // The Craft tab stays mounted once opened, so its item survives a trip to the Trade tab.
  const [craftOpened, setCraftOpened] = useState(tab === "craft");
  useEffect(() => {
    if (tab === "craft") setCraftOpened(true);
  }, [tab]);
  // The Character tab too: its Tree view's optimiser run, progress, Stop and result survive other tabs.
  const [charOpened, setCharOpened] = useState(tab === "character");
  useEffect(() => {
    if (tab === "character") setCharOpened(true);
  }, [tab]);

  const refreshLeagues = useCallback(async () => {
    const ls = await api.leagues();
    setLeagues(ls);
    // Prefs "app.league" (the choice, kept between starts) and "app.leaguesSeen" (names shown
    // before, so a league that appears for the first time is switched to: see pickLeague).
    const names = ls.map((l) => l.name);
    // unreadable: treated as a first run
    const v = prefs.getJson<unknown>("app.leaguesSeen", null);
    const seen: string[] | null = Array.isArray(v) ? v.filter((x) => typeof x === "string") : null;
    if (names.length) prefs.setJson("app.leaguesSeen", [...new Set([...(seen ?? []), ...names])]);
    setLeague((cur) => pickLeague(names, seen, cur, prefs.getStr("app.league")));
  }, []);
  useEffect(() => {
    if (!league) return;
    prefs.setStr("app.league", league);
    // Unless set in the gear (LeagueRanges), leagues not shown keep only 48 hours; a league shown again gets 30 days back.
    api
      .useLeague(league)
      .then((trimmed) => (trimmed ? api.startSync().then((s) => s && setSyncing(true)) : undefined))
      .catch(() => {});
  }, [league]);

  useEffect(() => {
    refreshLeagues().catch((e) => setError(String(e)));
    const un = [
      api.onProgress((p) => {
        // Also fires for background auto-syncs.
        setSyncing(true);
        setProgress(p);
        // Views fill in while a sync runs: each commit of new hours refreshes the league list and the
        // open tab, the first at once (a first run has no league to show before it), then at most every
        // MID_SYNC_REFRESH_MS (progress is sent every 500 ms, not once per hour). The end is left to
        // sync-done, which refreshes once the cache is cleared.
        const stored = p.stored ?? 0;
        if (stored > lastStored.current) {
          lastStored.current = stored;
          const now = Date.now();
          if (lastMidRefresh.current === 0 || now - lastMidRefresh.current >= MID_SYNC_REFRESH_MS) {
            lastMidRefresh.current = now;
            refreshLeagues().catch(() => {});
            setRefreshKey((k) => k + 1);
          }
        } else if (stored < lastStored.current) lastStored.current = stored; // a new sync
      }),
      api.onDone((err) => {
        setSyncing(false);
        lastStored.current = 0;
        lastMidRefresh.current = 0;
        if (err) setError(err);
        refreshLeagues();
        setRefreshKey((k) => k + 1);
      }),
    ];
    return () => un.forEach((p) => p.then((f) => f()));
  }, [refreshLeagues]);

  // Ctrl+1 … Ctrl+7: the header's tabs in order.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.ctrlKey || e.altKey || e.shiftKey || e.metaKey) return;
      const i = Number(e.key) - 1;
      if (!Number.isInteger(i) || i < 0 || i >= TAB_ORDER.length) return;
      e.preventDefault();
      setTab(TAB_ORDER[i]);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const sync = async () => {
    setError(null);
    setSyncing(await api.startSync());
  };

  const pct = progress && progress.total ? Math.round((progress.done / progress.total) * 100) : 100;

  // The tab shown in <main> (Craft and Character stay mounted above, hidden when another tab is up).
  const tabBody = () => {
    if (tab === "craft" || tab === "character") return null;
    if (tab === "market")
      return (
        <Market
          league={league}
          firstHour={leagues.find((l) => l.name === league)?.first_hour ?? null}
          refreshKey={refreshKey}
        />
      );
    if (tab === "spreads") return <Spreads league={league} refreshKey={refreshKey} />;
    if (tab === "gold") return <Gold league={league} refreshKey={refreshKey} />;
    return <Trade league={league} onCharacter={() => setTab("character")} incoming={tradeIncoming} />;
  };
  return (
    <div className="app">
      <header>
        <span className="brand">wraeclast·ledger</span>
        <nav className="tabs">
          {TAB_GROUPS.map((g) => (
            <div key={g.label} className="tab-group" title={g.title}>
              <span className="tab-group-label">{g.label}</span>
              <div className="seg">
                {g.tabs.map(([t, label]) => (
                  <button
                    key={t}
                    className={tab === t ? "on" : ""}
                    onClick={() => setTab(t)}
                    title={`${TAB_LABEL.get(t)} (Ctrl+${TAB_ORDER.indexOf(t) + 1})`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          ))}
        </nav>
        <span className="spacer" />
        <button
          className="kofi"
          onClick={() => openUrl(KOFI_URL).catch(() => {})}
          title="Opens Ko-fi in your browser"
          aria-label="Support on Ko-fi (opens in your browser)"
        >
          <KofiIcon />
          <span className="kofi-text">Support on Ko-fi ↗</span>
        </button>
        {/* Character doesn't read market data, so the league is only offered where it counts. */}
        {tab !== "character" && (
          <span className="league-pick">
            <select
              value={league}
              onChange={(e) => setLeague(e.target.value)}
              title="League whose market data the tab uses"
            >
              {leagues.map((l) => (
                <option key={l.id} value={l.name}>
                  {l.name} ({l.hours_stored}h)
                </option>
              ))}
            </select>
            <LeagueRanges
              leagues={leagues}
              onChanged={() =>
                api
                  .startSync()
                  .then((s) => s && setSyncing(true))
                  .catch(() => {})
              }
            />
          </span>
        )}
        {syncing && progress ? (
          <span
            className="progress"
            title={
              progress.older
                ? "Fetching the league's older hours, back to its start (a few minutes at a time)"
                : undefined
            }
          >
            {progress.older
              ? `history back to ${fmtHourUtc(progress.hour).slice(0, 10)}`
              : `syncing ${progress.done}/${progress.total} hours (${pct}%)`}
          </span>
        ) : (
          leagues.length > 0 && <DataAge latest={leagues[0].latest_hour} />
        )}
        <button onClick={sync} disabled={syncing} title="Fetch new exchange data now (the app also does it on its own)">
          {syncing ? "Syncing…" : "Sync"}
        </button>
      </header>
      {error && (
        <div className="error" onClick={() => setError(null)}>
          {error}
        </div>
      )}
      {craftOpened && (
        <div className="tab-keep" hidden={tab !== "craft"}>
          <Craft
            league={league}
            refreshKey={refreshKey}
            active={tab === "craft"}
            onPriceCheck={(text, focus) => {
              setTradeIncoming({ text, n: Date.now(), focus });
              setTab("trade");
            }}
          />
        </div>
      )}
      {charOpened && (
        <div className="tab-keep" hidden={tab !== "character"}>
          <Character active={tab === "character"} onTrade={() => setTab("trade")} />
        </div>
      )}
      {tabBody()}
      <footer>
        <span>Not affiliated with or endorsed by Grinding Gear Games.</span>
        <Updater />
        <DataHealth league={league} refreshKey={refreshKey} />
        <ApiMeter />
      </footer>
      <FirstRunData />
      <TooltipLayer />
    </div>
  );
}
