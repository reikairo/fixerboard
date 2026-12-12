import { hash, type Viewer } from "./input.ts";
import { model, vector } from "./search.ts";

export type Timing = {
  queueMs: number;
  modelMs: number;
  sharedMs: number;
  sqlMs: number;
  cache?: "hit" | "miss" | "shared";
};
export function timing(): Timing {
  return { queueMs: 0, modelMs: 0, sharedMs: 0, sqlMs: 0 };
}
export type EncodeQuery = (text: string, timing: Timing) => Promise<number[]>;

// Only identical encoder inputs are reusable. Access checks and ranking always run.
export function queryCache(encode: EncodeQuery, capacity = 256) {
  const ready = new Map<string, number[]>();
  const pending = new Map<string, Promise<number[]>>();
  return {
    info: () => ({ capacity, entries: ready.size, pending: pending.size }),
    async get(viewer: Viewer, term: string, t: Timing) {
      const scope = viewer.role === "guest" ? viewer.project
        : viewer.role === "maintainer" ? viewer.id : viewer.name;
      const key = hash(JSON.stringify([model, viewer.role, scope, term]));
      const entry = ready.get(key);
      if (entry) {
        ready.delete(key);
        ready.set(key, entry);
        t.cache = "hit";
        return entry;
      }
      const other = pending.get(key);
      const start = performance.now();
      if (other) {
        t.cache = "shared";
        try { return await other; }
        finally { t.sharedMs = performance.now() - start; }
      }
      t.cache = "miss";
      const work = encode(term, t).then(result => {
        vector(result);
        if (ready.size >= capacity) ready.delete(ready.keys().next().value!);
        ready.set(key, result);
        return result;
      });
      pending.set(key, work);
      try { return await work; }
      finally {
        pending.delete(key);
        t.modelMs = Math.max(0, performance.now() - start - t.queueMs);
      }
    },
  };
}
