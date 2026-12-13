import { hash, type Viewer } from "./input.ts";
import { model, vector } from "./search.ts";

export type Timing = {
  queueMs: number;
  modelMs: number;
  sharedMs: number;
  sqlMs: number;
  cache?: "hit" | "miss" | "shared";
  embedding?: (start: number, lookupEnd: number, end: number) => void;
};
export function timing(): Timing {
  return { queueMs: 0, modelMs: 0, sharedMs: 0, sqlMs: 0 };
}
export type EncodeQuery = (text: string, timing: Timing, signal?: AbortSignal) => Promise<number[]>;

// Only identical encoder inputs are reusable. Access checks and ranking always run.
export function queryCache(encode: EncodeQuery, capacity = 256) {
  const ready = new Map<string, number[]>();
  const pending = new Map<string, {
    work: Promise<number[]>;
    controller: AbortController;
    waiters: number;
  }>();
  return {
    info: () => ({ capacity, entries: ready.size, pending: pending.size }),
    async get(viewer: Viewer, term: string, t: Timing, signal?: AbortSignal) {
      signal?.throwIfAborted();
      const begin = performance.now();
      const scope = viewer.role === "guest" ? viewer.project
        : viewer.role === "maintainer" ? viewer.id : viewer.name;
      const key = hash(JSON.stringify([model, viewer.role, scope, term]));
      const entry = ready.get(key);
      if (entry) {
        ready.delete(key);
        ready.set(key, entry);
        t.cache = "hit";
        const end = performance.now();
        t.embedding?.(begin, end, end);
        return entry;
      }
      const start = performance.now();
      let job = pending.get(key);
      if (job) t.cache = "shared";
      else {
        t.cache = "miss";
        const controller = new AbortController();
        const work = encode(term, t, controller.signal).then(result => {
          vector(result);
          if (!controller.signal.aborted) {
            if (ready.size >= capacity) ready.delete(ready.keys().next().value!);
            ready.set(key, result);
          }
          return result;
        });
        job = { work, controller, waiters: 0 };
        pending.set(key, job);
      }
      job.waiters++;
      let cancel: (() => void) | undefined;
      try {
        if (!signal) return await job.work;
        const cancelled = new Promise<never>((_, reject) => {
          cancel = () => reject(signal.reason);
          if (signal.aborted) cancel();
          else signal.addEventListener("abort", cancel, { once: true });
        });
        return await Promise.race([job.work, cancelled]);
      } finally {
        if (cancel) signal?.removeEventListener("abort", cancel);
        if (--job.waiters === 0) {
          pending.delete(key);
          if (signal?.aborted) job.controller.abort();
        }
        const end = performance.now();
        if (t.cache === "shared") t.sharedMs = end - start;
        else t.modelMs = Math.max(0, end - start - t.queueMs);
        t.embedding?.(begin, start, end);
      }
    },
  };
}
