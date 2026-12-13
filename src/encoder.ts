import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { Query } from "./db.ts";
import { check, RequestError } from "./input.ts";
import { backlog, pruneVectors, saveVectors, vector } from "./search.ts";
import type { Statistics } from "./statistics.ts";
import type { Timing } from "./query-cache.ts";

type WindowResult = { embedding: number[] | null; more: boolean };
type Job = {
  queued: number;
  timing?: Timing;
  payload: string;
  reuse: boolean;
  detach?: () => void;
  resolve: (value: WindowResult) => void;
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
      job.detach?.();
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
    // Once sent, consume the response to preserve pipe ordering.
    job.detach?.();
    if (job.timing) job.timing.queueMs = performance.now() - job.queued;
    child!.stdin.write(job.payload);
  }
  function encode(text: string, part: number, reuse: boolean, timing?: Timing, signal?: AbortSignal): Promise<WindowResult> {
    signal?.throwIfAborted();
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
          const result = JSON.parse(line);
          const job = pending[0];
          check(job && Array.isArray(result) && (job.timing ? result.length === 1 :
            result.length === 2 && typeof result[1] === "boolean"), "Unexpected encoder output");
          const [embedding, more = false] = result;
          if (!job.reuse || embedding !== null) vector(embedding);
          pending.shift();
          job.resolve({ embedding, more });
          dispatch();
        } catch { failed(); }
      });
    }
    return new Promise((resolve, reject) => {
      const job: Job = { reuse, resolve, reject, timing, queued: performance.now(),
        payload: JSON.stringify({ text, part, reuse, query: Boolean(timing) }) + "\n" };
      if (signal) {
        const abort = () => {
          const index = pending.indexOf(job);
          if (index < 1) return;
          pending.splice(index, 1);
          reject(signal.reason);
        };
        job.detach = () => signal.removeEventListener("abort", abort);
        signal.addEventListener("abort", abort, { once: true });
      }
      pending.push(job);
      if (pending.length === 1) dispatch();
    });
  }
  async function index(prune = false) {
    let delay = 60000;
    try {
      if (prune) await pruneVectors(q);
      const docs = await backlog(q);
      if (docs.length) stats.beginIndex();
      const batch = [];
      for (const doc of docs) {
        const windows = [];
        for (;;) {
          if (closed) return;
          const { embedding, more } = await encode(doc.body, windows.length, doc.reuse && !windows.length);
          if (closed) return;
          windows.push(embedding);
          if (!more) break;
        }
        batch.push({ key: doc.key, digest: doc.digest, windows });
        // Batch cheap tokenizer checks, but publish new embeddings promptly.
        if (batch.length >= 32 || windows.at(-1) || doc === docs.at(-1)) {
          const result = await saveVectors(q, batch);
          stats.indexed(result.updated);
          batch.length = 0;
        }
      }
      if (docs.length === 100) delay = 0;
      else stats.endIndex();
    } catch {
      if (!closed) {
        stats.endIndex();
        stats.indexError();
        console.error("Could not update the semantic index. Retrying in one minute.");
      }
    } finally {
      if (!closed) timer = setTimeout(index, delay, delay !== 0);
    }
  }
  timer = setTimeout(index, 0);
  return {
    encodeQuery: async (term: string, t: Timing, signal?: AbortSignal) =>
      (await encode(term, 0, false, t, signal)).embedding!,
    close() { closed = true; clearTimeout(timer); stopWorker(); },
  };
}
