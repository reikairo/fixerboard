import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { Query } from "./db.ts";
import { check, RequestError } from "./input.ts";
import { backlog, saveVectors, vector } from "./search.ts";
import type { Statistics } from "./statistics.ts";
import type { Timing } from "./query-cache.ts";

type Job = {
  queued: number;
  timing?: Timing;
  payload: string;
  count: number;
  resolve: (value: number[][]) => void;
  reject: (error: Error) => void;
};

export function semanticService(q: Query, python: string, socket: string, stats: Statistics) {
  let child: ChildProcessWithoutNullStreams | undefined;
  let closed = false;
  let timer: NodeJS.Timeout;
  let deadline: NodeJS.Timeout | undefined;
  const pending: Job[] = [];
  const script = fileURLToPath(new URL("../agent/semantic.py", import.meta.url));

  function stopWorker() {
    const current = child;
    child = undefined;
    current?.kill("SIGKILL");
    clearTimeout(deadline);
    for (const [i, job] of pending.splice(0).entries()) {
      if (i > 0 && job.timing) job.timing.queueMs = performance.now() - job.queued;
      job.reject(new RequestError(503, "Semantic search is temporarily unavailable"));
    }
  }
  function armDeadline() {
    clearTimeout(deadline);
    if (pending.length) deadline = setTimeout(stopWorker, 130000);
  }
  // Dispatch one job at a time so the Python pipe doesn't hide queue latency.
  function dispatch() {
    armDeadline();
    const job = pending[0];
    if (!job) return;
    if (job.timing) job.timing.queueMs = performance.now() - job.queued;
    child!.stdin.write(job.payload);
  }
  function encode(texts: string[], timing?: Timing): Promise<number[][]> {
    check(!closed && pending.length < 16, "Semantic search is busy", 503);
    if (!child) {
      const worker = spawn(python, [script, "--socket", socket, "worker"], {
        env: { PATH: process.env.PATH, LANG: "C.UTF-8" },
      });
      child = worker;
      const failed = () => { if (worker === child) stopWorker(); };
      worker.on("error", failed);
      worker.on("exit", failed);
      worker.stdin.on("error", failed);
      worker.stderr.resume();
      createInterface({ input: worker.stdout }).on("line", (line) => {
        if (worker !== child) return;
        try {
          const vectors = JSON.parse(line);
          const job = pending[0];
          check(job && Array.isArray(vectors) && vectors.length === job.count, "Unexpected encoder output");
          vectors.forEach(vector);
          pending.shift();
          job.resolve(vectors);
          dispatch();
        } catch { failed(); }
      });
    }
    return new Promise((resolve, reject) => {
      pending.push({ count: texts.length, resolve, reject, timing, queued: performance.now(),
        payload: JSON.stringify({ texts, query: Boolean(timing) }) + "\n" });
      if (pending.length === 1) dispatch();
    });
  }
  async function index() {
    let delay = 60000;
    try {
      const docs = await backlog(q);
      for (const doc of docs) {
        if (closed) return;
        const [embedding] = await encode([doc.body]);
        if (closed) return;
        const result = await saveVectors(q, [{ key: doc.key, digest: doc.digest, embedding }]);
        stats.indexed(result.updated);
      }
      if (docs.length === 100) delay = 0;
    } catch {
      if (!closed) {
        stats.indexError();
        console.error("Could not update the semantic index. Retrying in one minute.");
      }
    } finally {
      if (!closed) timer = setTimeout(index, delay);
    }
  }
  timer = setTimeout(index, 0);
  return {
    encodeQuery: async (term: string, t: Timing) => (await encode([term], t))[0],
    close() { closed = true; clearTimeout(timer); stopWorker(); },
  };
}
