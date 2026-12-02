// The app itself: data health, the API meter, in-app updates.
import { invoke } from "@tauri-apps/api/core";

/** Requests to one outside service this session (src-tauri/src/netlog.rs). */
export interface ServiceView {
  service: "trade" | "exchange" | "account";
  label: string;
  host: string;
  pace: string;
  total: number;
  last_min: number;
  last_5min: number;
  last_hour: number;
  errors: number;
  throttled: number;
  last_at: number | null;
  last_status: string | null;
}

/** This build's version and where updates come from (Rust `updates::Status`). */
export interface UpdateStatus {
  version: string;
  source: string;
}
/** A newer release (Rust `updates::Available`). */
export interface UpdateAvailable {
  version: string;
  notes: string | null;
}

/** One data source's state (Rust `health::Check`). */
export interface HealthCheck {
  area: string;
  level: "ok" | "warn" | "error";
  summary: string;
  detail: string[];
  fix: string | null;
}
/** `ledger health` / the footer's data check (Rust `health::Health`). */
export interface HealthReport {
  league: string | null;
  league_age_h: number | null;
  checks: HealthCheck[];
}

/** The app commands (one wrapper per Tauri command; `api` in index.ts joins every area's). */
export const appCommands = {
  health: (league: string | null) => invoke<HealthReport>("health", { league }),
  netUsage: () => invoke<ServiceView[]>("net_usage"),
  /** Only in builds with the Rust feature `updater`; fails without it. */
  updateStatus: () => invoke<UpdateStatus>("update_status"),
  /** One request to the releases repo: the newer version, or null when this one is current. */
  updateCheck: () => invoke<UpdateAvailable | null>("update_check"),
  /** Downloads and installs the update the last check found, then the app restarts. */
  updateInstall: () => invoke<void>("update_install"),
};
