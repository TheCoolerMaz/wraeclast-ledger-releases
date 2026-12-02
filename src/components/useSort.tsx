import { useMemo, useState } from "react";

/** Sortable-table state: click a header to sort, click again to flip direction. */
export function useSort<T, K extends string>(rows: T[], initial: K, get: (row: T, key: K) => number | string | null) {
  const [sort, setSort] = useState<{ key: K; desc: boolean }>({ key: initial, desc: true });
  const sorted = useMemo(() => {
    const r = [...rows];
    r.sort((a, b) => {
      const av = get(a, sort.key);
      const bv = get(b, sort.key);
      if (av == null) return 1;
      if (bv == null) return -1;
      const c = typeof av === "string" ? av.localeCompare(bv as string) : av - (bv as number);
      return sort.desc ? -c : c;
    });
    return r;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, sort]);

  const th = (key: K, label: string, opts: { num?: boolean; title?: string } = {}) => (
    <th
      className={(opts.num ? "num" : "") + (sort.key === key ? " sorted" : "")}
      title={opts.title}
      onClick={() => setSort((s) => ({ key, desc: s.key === key ? !s.desc : true }))}
    >
      {label}
      {sort.key === key ? (sort.desc ? " ▾" : " ▴") : ""}
    </th>
  );
  return { sorted, th };
}
