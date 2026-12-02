// An amulet's anointment picker (Craft emulator's Instill, the Solver's finished-item anoint): a name
// box with every notable poe2db lists for amulets, then the pick's three Distilled Emotions, their
// cost at the exchange valuation and the notable's lines.
import { useEffect, useId, useState } from "react";
import { fmtPrice } from "../../lib/format";
import type { Anoint } from "./craftSim";

/** The anointment's three emotions at the exchange valuation (Divine), or null when one isn't priced. */
export function anointCost(a: Anoint, prices: Map<string, number>): number | null {
  let sum = 0;
  for (const e of a.emotions) {
    const v = prices.get(e);
    if (v == null) return null;
    sum += v;
  }
  return sum;
}
/** "Ire, Ire, Guilt" (Diluted Liquid Ire → Ire). */
const emotionShort = (a: Anoint) =>
  a.emotions.map((e) => e.replace(/^(Diluted |Concentrated |Potent )?Liquid /, "")).join(", ");

export function AnointPicker({
  anoints,
  value,
  onChange,
  prices,
  placeholder = "Notable to anoint…",
}: {
  anoints: Anoint[];
  value: string;
  onChange: (v: string) => void;
  prices: Map<string, number>;
  placeholder?: string;
}) {
  const list = useId();
  const pick = anoints.find((a) => a.name.toLowerCase() === value.trim().toLowerCase()) ?? null;
  const cost = pick ? anointCost(pick, prices) : null;
  return (
    <div className="anoint-pick">
      <input
        list={list}
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        spellCheck={false}
      />
      <datalist id={list}>
        {anoints.map((a) => (
          <option key={a.name} value={a.name}>
            {emotionShort(a)}
            {a.only ? " · anoint only" : ""}
          </option>
        ))}
      </datalist>
      {pick ? (
        <div className="anoint-info muted" title={pick.lines.join("\n")}>
          {pick.emotions.join(" + ")} · {cost != null ? `${fmtPrice(cost)} div` : "not all priced"}
          {pick.only ? " · not on the tree" : ""}
          <div className="anoint-lines">{pick.lines.join(" · ")}</div>
        </div>
      ) : value.trim() ? (
        <div className="anoint-info muted">Not an anointment in the data ({anoints.length} listed).</div>
      ) : null}
    </div>
  );
}

/**
 * A Twisted / Distorted Amulet's notables (it drops with `n` random ones): one name box each, text kept
 * while typing, `onPick(i, name)` once it names a known notable ("" when cleared, where `allowAny`).
 */
export function NotablePicks({
  anoints,
  values,
  onPick,
  allowAny = false,
}: {
  anoints: Anoint[];
  values: (string | null)[];
  onPick: (i: number, name: string) => void;
  allowAny?: boolean;
}) {
  const list = useId();
  const [text, setText] = useState<string[]>(values.map((v) => v ?? ""));
  const sig = values.join("\n");
  useEffect(() => setText(values.map((v) => v ?? "")), [sig]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="anoint-picks">
      <datalist id={list}>
        {anoints.map((a) => (
          <option key={a.name} value={a.name}>
            {a.only ? "not on the tree" : ""}
          </option>
        ))}
      </datalist>
      {text.map((t, i) => {
        const a = anoints.find((x) => x.name.toLowerCase() === t.trim().toLowerCase());
        const dup = a && values.some((v, j) => j !== i && v === a.name);
        return (
          <div key={i} className="anoint-pick">
            <input
              list={list}
              value={t}
              placeholder={allowAny ? "any notable" : "notable…"}
              spellCheck={false}
              title={a ? a.lines.join("\n") : undefined}
              onChange={(e) => {
                const v = e.target.value;
                setText((x) => x.map((y, j) => (j === i ? v : y)));
                const hit = anoints.find((x) => x.name.toLowerCase() === v.trim().toLowerCase());
                if (hit && !values.some((w, j) => j !== i && w === hit.name)) onPick(i, hit.name);
                else if (!v.trim() && allowAny) onPick(i, "");
              }}
            />
            {dup ? (
              <div className="anoint-info muted">Already the other notable.</div>
            ) : t.trim() && !a ? (
              <div className="anoint-info muted">Not a notable in the data.</div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
