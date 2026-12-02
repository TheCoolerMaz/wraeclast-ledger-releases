/** localStorage that never throws (private windows, blocked storage). Keys are stored as given. */
export const prefs = {
  get(key: string, fallback: number): number {
    try {
      const v = Number(localStorage.getItem(key));
      return localStorage.getItem(key) != null && Number.isFinite(v) ? v : fallback;
    } catch {
      return fallback;
    }
  },
  set(key: string, v: number) {
    try {
      localStorage.setItem(key, String(v));
    } catch {
      /* ignore */
    }
  },
  getStr(key: string): string | null {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  setStr(key: string, v: string) {
    try {
      localStorage.setItem(key, v);
    } catch {
      /* ignore */
    }
  },
  /** A JSON value; `fallback` when it's missing or unreadable (its shape is the caller's to check). */
  getJson<T>(key: string, fallback: T): T {
    try {
      const v = localStorage.getItem(key);
      return v == null ? fallback : (JSON.parse(v) as T);
    } catch {
      return fallback;
    }
  },
  setJson(key: string, v: unknown) {
    try {
      localStorage.setItem(key, JSON.stringify(v));
    } catch {
      /* ignore */
    }
  },
  remove(key: string) {
    try {
      localStorage.removeItem(key);
    } catch {
      /* ignore */
    }
  },
};
