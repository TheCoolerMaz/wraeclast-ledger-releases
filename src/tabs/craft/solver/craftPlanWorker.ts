// The emulator check (src/craftCheck.ts) off the UI thread. The worker can't reach Rust, so its
// questions go to the page and back: it posts {ask, id, items | choices}, the page answers
// {answer, id, result | error}; at the end it posts {done, play} or {done, error}.
import { playCheck, type CheckJob, type CheckProgress } from "./craftCheck";
import type { Answer, Choice, PlanItem } from "./craftPlanner";

export type ToWorker = { job: CheckJob } | { answer: number; result?: unknown; error?: string };
export type FromWorker =
  | { ask: number; items?: PlanItem[]; choices?: PlanItem }
  | { progress: CheckProgress }
  | { done: true; play?: Awaited<ReturnType<typeof playCheck>>; error?: string };

let next = 0;
const waiting = new Map<number, { ok: (v: unknown) => void; fail: (e: Error) => void }>();
const ask = <T>(m: { items?: PlanItem[]; choices?: PlanItem }) =>
  new Promise<T>((ok, fail) => {
    const id = ++next;
    waiting.set(id, { ok: ok as (v: unknown) => void, fail });
    self.postMessage({ ask: id, ...m } satisfies FromWorker);
  });

self.onmessage = (e: MessageEvent<ToWorker>) => {
  const d = e.data;
  if ("answer" in d) {
    const w = waiting.get(d.answer);
    waiting.delete(d.answer);
    if (d.error != null) w?.fail(new Error(d.error));
    else w?.ok(d.result);
    return;
  }
  playCheck(
    d.job,
    { items: (items) => ask<Answer[]>({ items }), choices: (item) => ask<Choice[]>({ choices: item }) },
    (progress) => self.postMessage({ progress } satisfies FromWorker),
  ).then(
    (play) => self.postMessage({ done: true, play } satisfies FromWorker),
    (err) =>
      self.postMessage({ done: true, error: err instanceof Error ? err.message : String(err) } satisfies FromWorker),
  );
};
