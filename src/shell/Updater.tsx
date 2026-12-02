// The footer's Updates line. Only with the Rust feature `updater` (updates.rs): without it
// `update_status` doesn't exist and nothing shows. One request to the public releases repo at launch
// (unless "Check at launch" is off, pref `updates.auto`) and on Check now; Update downloads the new
// AppImage, checks its signature, replaces this one and restarts. The API meter's pattern: dot + one
// line, the panel on hover / focus.
import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { api } from "../api";
import { prefs } from "../lib/prefs";
import type { UpdateAvailable, UpdateStatus } from "../api/app";

const AUTO = "updates.auto";

type State =
  | { k: "idle" }
  | { k: "checking" }
  | { k: "current"; at: Date }
  | { k: "available"; u: UpdateAvailable }
  | { k: "installing"; got: number; total: number | null }
  | { k: "failed"; msg: string; install: boolean; u?: UpdateAvailable };

const mb = (b: number) => (b / 1048576).toFixed(b < 10 * 1048576 ? 1 : 0);
const hhmm = (d: Date) => d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

export function Updater() {
  const [info, setInfo] = useState<UpdateStatus | null>(null);
  const [s, setS] = useState<State>({ k: "idle" });
  const [auto, setAuto] = useState(() => prefs.get(AUTO, 1) === 1);
  const [open, setOpen] = useState(false);
  const busy = s.k === "checking" || s.k === "installing";

  const check = () => {
    setS({ k: "checking" });
    api.updateCheck().then(
      (u) => setS(u ? { k: "available", u } : { k: "current", at: new Date() }),
      (e) => setS({ k: "failed", msg: String(e), install: false }),
    );
  };
  const install = (u: UpdateAvailable) => {
    setS({ k: "installing", got: 0, total: null });
    // on success the app restarts, so only a failure comes back
    api.updateInstall().catch((e) => setS({ k: "failed", msg: String(e), install: true, u }));
  };

  useEffect(() => {
    let live = true;
    api.updateStatus().then(
      (x) => {
        if (!live) return;
        setInfo(x);
        if (prefs.get(AUTO, 1) === 1) check();
      },
      () => {},
    );
    const un = listen<[number, number | null]>(
      "update-progress",
      (e) => live && setS({ k: "installing", got: e.payload[0], total: e.payload[1] }),
    );
    return () => {
      live = false;
      un.then(
        (f) => f(),
        () => {},
      );
    };
  }, []);

  if (!info) return null;
  const v = `v${info.version}`;
  const newer = s.k === "available" ? s.u : s.k === "failed" ? s.u : undefined;
  const line =
    s.k === "checking"
      ? "Checking for updates…"
      : s.k === "current"
        ? `${v}, up to date`
        : s.k === "installing"
          ? `Updating… ${mb(s.got)}${s.total ? ` / ${mb(s.total)}` : ""} MB`
          : s.k === "failed"
            ? s.install
              ? "Update failed"
              : "Update check failed"
            : v;
  const level = s.k === "failed" ? "bad" : s.k === "available" ? "new" : "ok";

  return (
    <span
      className={`apim upd apim-${level}`}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      onFocus={() => setOpen(true)}
      onBlur={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setOpen(false)}
      tabIndex={0}
      aria-label={s.k === "available" ? `Update to v${s.u.version} available` : line}
    >
      <span className="apim-dot" aria-hidden />
      {s.k === "available" ? (
        <button
          className="linkbtn upd-go"
          onClick={() => install(s.u)}
          title="Download it, check its signature, replace this copy and restart"
        >
          Update to v{s.u.version}
        </button>
      ) : (
        <span className="apim-text">{line}</span>
      )}
      {open && (
        <div className="apim-panel upd-panel" role="dialog">
          <p className="upd-head">Wraeclast Ledger {v}</p>
          {s.k === "current" && <p className="muted">Up to date (checked {hhmm(s.at)}).</p>}
          {s.k === "idle" && <p className="muted">Not checked yet.</p>}
          {s.k === "checking" && <p className="muted">Checking…</p>}
          {s.k === "installing" && <p>Downloading the update; the app restarts when it's in place.</p>}
          {newer && (
            <>
              <p>v{newer.version} is out.</p>
              {newer.notes && <div className="upd-notes">{newer.notes}</div>}
            </>
          )}
          {s.k === "failed" && <p className="error upd-error">{s.msg}</p>}
          <div className="upd-acts">
            {newer && (
              <button className="primary" disabled={busy} onClick={() => install(newer)}>
                Update and restart
              </button>
            )}
            <button disabled={busy} onClick={check}>
              Check now
            </button>
            <label className="check">
              <input
                type="checkbox"
                checked={auto}
                onChange={(e) => {
                  setAuto(e.target.checked);
                  prefs.set(AUTO, e.target.checked ? 1 : 0);
                }}
              />
              Check at launch
            </label>
          </div>
          <p className="apim-note">
            A check asks {info.source} for its latest version; nothing else is sent. An update's signature is checked
            before it replaces this copy.
          </p>
        </div>
      )}
    </span>
  );
}
