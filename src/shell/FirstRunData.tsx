// First launch: the Trade and Craft tabs need downloaded data the app doesn't ship with. Rather than leave a new
// user to find each tab's download control, this dialog offers both on one click (nothing is fetched until then).
// It shows while either is missing, until the downloads finish or the user picks "Not now"; each tab keeps its
// own control for later.
import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import { prefs } from "../lib/prefs";
import type { CraftStatus } from "../api/craft";
import { downloadCraftData, downloadTradeData, useDownloads, type Download } from "../lib/dataDownload";

/** 1 once the dialog has been answered (both downloaded, or "Not now"). */
const PREF = "app.dataPrompt";

interface Need {
  trade: boolean;
  craft: CraftStatus | null;
}

export function FirstRunData() {
  const [need, setNeed] = useState<Need | null>(null);
  const [open, setOpen] = useState(false);
  const [started, setStarted] = useState(false);
  const dl = useDownloads();
  const primary = useRef<HTMLButtonElement>(null);
  const secondary = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (prefs.get(PREF, 0)) return;
    let live = true;
    Promise.all([api.tradeDataStatus(), api.craftStatus()]).then(
      ([t, c]) => {
        if (!live) return;
        const trade = [t.items_age_s, t.static_age_s, t.stats_age_s, t.filters_age_s].some((a) => a == null);
        const craft = !c.present && c.can_refresh ? c : null;
        if (trade || craft) {
          setNeed({ trade, craft });
          setOpen(true);
        } else prefs.set(PREF, 1);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, []);

  const jobs = need ? ([need.trade && dl.trade, need.craft && dl.craft].filter(Boolean) as Download[]) : [];
  const running = jobs.some((j) => j.running);
  const allOk = started && jobs.length > 0 && jobs.every((j) => j.ok);
  const failed = started && !running && jobs.some((j) => j.error);
  useEffect(() => {
    if (allOk) prefs.set(PREF, 1);
  }, [allOk]);
  // keyboard: the enabled action has focus (Download / Done, or "Continue in the background" while it runs)
  useEffect(() => {
    if (open) (running ? secondary : primary).current?.focus();
  }, [open, running, allOk]);

  const notNow = () => {
    prefs.set(PREF, 1);
    setOpen(false);
  };
  // While downloads run, closing only hides the dialog; they carry on and each tab shows their state.
  const close = running || allOk ? () => setOpen(false) : notNow;
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && closeRef.current();
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  if (!open || !need) return null;

  const start = () => {
    setStarted(true);
    if (need.trade && !dl.trade.ok) downloadTradeData().catch(() => {});
    if (need.craft && !dl.craft.ok) downloadCraftData().catch(() => {});
  };
  const mins = need.craft ? Math.max(1, Math.ceil((need.craft.due * 5) / 60)) : 0;

  return (
    <div className="fr-scrim">
      <div className="fr-dialog" role="dialog" aria-modal="true" aria-labelledby="fr-title">
        <h2 id="fr-title">Download the Trade and Craft data</h2>
        <p className="fr-lead">
          These two tabs need data that isn't included with the app. It's downloaded once and kept on this computer;
          each tab can refresh it later.
        </p>
        <ul className="fr-list">
          {need.trade && (
            <Row
              name="Trade data"
              what="Item names, stats and filters for the Trade tab's search. A few seconds."
              d={dl.trade}
              started={started}
            />
          )}
          {need.craft && (
            <Row
              name="Crafting data"
              what={`Mod pools, tiers and weights for the Craft tab: ${need.craft.due} pages, one every 5 seconds, about ${mins} min.`}
              d={dl.craft}
              started={started}
            />
          )}
        </ul>
        <div className="fr-acts">
          {allOk ? (
            <button ref={primary} className="primary" onClick={close}>
              Done
            </button>
          ) : (
            <button ref={primary} className="primary" onClick={start} disabled={running}>
              {running ? "Downloading…" : failed ? "Try again" : "Download"}
            </button>
          )}
          {!allOk && (
            <button ref={secondary} className="linkbtn" onClick={close}>
              {running ? "Continue in the background" : "Not now"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function Row({ name, what, d, started }: { name: string; what: string; d: Download; started: boolean }) {
  const pct = d.total ? Math.round((d.done / d.total) * 100) : 0;
  const state = !started
    ? null
    : d.running
      ? d.total
        ? `${d.done} of ${d.total}`
        : "Downloading…"
      : d.error
        ? "Failed"
        : d.ok
          ? "✓ Done"
          : null;
  return (
    <li className="fr-row">
      <div className="fr-row-head">
        <span className="fr-name">{name}</span>
        {state && (
          <span className={d.error ? "fr-state fr-bad" : d.ok ? "fr-state fr-ok" : "fr-state muted"}>{state}</span>
        )}
      </div>
      <div className="fr-what muted">{what}</div>
      {started && d.running && d.total > 0 && (
        <div
          className="fr-bar"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={d.total}
          aria-valuenow={d.done}
          aria-label={`${name}: ${d.done} of ${d.total}`}
        >
          <span style={{ width: `${pct}%` }} />
        </div>
      )}
      {d.error && <div className="fr-err fr-bad">{d.error}</div>}
    </li>
  );
}
