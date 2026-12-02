// Currency icons from GGG's CDN: exchange items' icon URLs
// from the cached trade static data (Rust `exchange_icons`, no request of its own); the webview loads
// the images from web.poecdn.com as it does trade listing icons. Without the static data (or for a
// name it lacks) nothing is drawn and the text stands alone.
import { useEffect, useState } from "react";
import { api } from "../api";

let cache: Promise<Record<string, string>> | null = null;
export function useIcons(): Record<string, string> {
  const [m, setM] = useState<Record<string, string>>({});
  useEffect(() => {
    let alive = true;
    (cache ??= api.exchangeIcons().catch(() => ({}))).then((x) => alive && setM(x));
    return () => {
      alive = false;
    };
  }, []);
  return m;
}

export function CurIcon({ name, icons, size = 20 }: { name: string; icons: Record<string, string>; size?: number }) {
  const u = icons[name];
  return u ? <img className="cur-icon" src={u} width={size} height={size} alt="" title={name} loading="lazy" /> : null;
}

/** A move's items as icons, one per kind (the label next to them says how many: "34 × Sibilant
 * Catalyst" drew 34 icons). */
export function MoveIcons({
  items,
  icons,
  size = 20,
}: {
  items?: string[];
  icons: Record<string, string>;
  size?: number;
}) {
  if (!items?.length) return null;
  return (
    <span className="cur-icons">
      {[...new Set(items)].map((n) => (
        <CurIcon key={n} name={n} icons={icons} size={size} />
      ))}
    </span>
  );
}
