import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { Query } from "./db.ts";
import { check, RequestError } from "./input.ts";
import { backlog, saveVectors, vector } from "./search.ts";

type Job = {
  count: number;
  resolve: (value: number[][]) => void;
  reject: (error: Error) => void;
};

export function semanticService(q: Query, python: string, socket: string) {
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
    for (const job of pending.splice(0)) job.reject(new RequestError(503, "Semantic search is temporarily unavailable"));
  }
  function armDeadline() {
    clearTimeout(deadline);
    if (pending.length) deadline = setTimeout(stopWorker, 130000);
  }
  function encode(texts: string[], query = false): Promise<number[][]> {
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
          armDeadline();
        } catch { failed(); }
      });
    }
    return new Promise((resolve, reject) => {
      pending.push({ count: texts.length, resolve, reject });
      if (pending.length === 1) armDeadline();
      child!.stdin.write(JSON.stringify({ texts, query }) + "\n");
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
        await saveVectors(q, [{ key: doc.key, digest: doc.digest, embedding }]);
      }
      if (docs.length === 100) delay = 0;
    } catch {
      if (!closed) console.error("Could not update the semantic index. Retrying in one minute.");
    } finally {
      if (!closed) timer = setTimeout(index, delay);
    }
  }
  timer = setTimeout(index, 0);
  return {
    encodeQuery: async (term: string) => (await encode([term], true))[0],
    close() { closed = true; clearTimeout(timer); stopWorker(); },
  };
}
