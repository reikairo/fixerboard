import { test } from "node:test";
import assert from "node:assert/strict";
import { queryCache, timing } from "../src/query-cache.ts";
import { modelReads, readDelta } from "../src/statistics.ts";

const viewer = { role: "owner", name: "Operator" };
const embedding = [1, ...Array(2559).fill(0)];

test("model disk reads use the service process when IOAccounting is off and skip resets", async () => {
  const read = (pid, value) => modelReads(async path => {
    if (path.endsWith("cgroup.procs")) return pid + "\n";
    if (path === "/proc/" + pid + "/io") return "rchar: 20000\nread_bytes: " + value + "\n";
    return "";
  });
  const a = await read("32", 4096);
  assert.equal(readDelta(a, await read("32", 12288)), 8192);
  assert.equal(readDelta(a, await read("32", 4096)), 0);
  assert.equal(readDelta(a, await read("33", 12288)), null);
  assert.equal(readDelta(a, await read("32", 0)), null);
  assert.equal(await read("32\n34", 500), null);
  assert.equal(await modelReads(async () => ""), null);
  const group = await modelReads(async () => "8:0 rbytes=4096 wbytes=0\n8:1 rbytes=1024");
  assert.equal(group.bytes, 5120);
  assert.equal(readDelta(a, group), null);
});

test("256 embeddings survive idle time and entry 257 evicts the least recently used", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  let calls = 0;
  const cache = queryCache(async () => { calls++; return embedding; });
  for (let i = 0; i < 256; i++) await cache.get(viewer, String(i), timing());
  t.mock.timers.tick(365 * 86400000);
  await cache.get(viewer, "0", timing());
  assert.equal(calls, 256);
  await cache.get(viewer, "256", timing());
  await cache.get(viewer, "0", timing());
  assert.equal(calls, 257);
  await cache.get(viewer, "1", timing());
  assert.equal(calls, 258);
  assert.deepEqual(cache.info(), { capacity: 256, entries: 256, pending: 0 });
});

test("a pending computation is shared within scope and failures can be retried", async () => {
  let calls = 0;
  const pending = Promise.withResolvers();
  const cache = queryCache(async () => {
    if (++calls === 1) return pending.promise;
    if (calls === 2) return [NaN];
    return embedding;
  });
  const a = timing(), b = timing();
  const pair = [cache.get(viewer, "term", a), cache.get(viewer, "term", b)];
  assert.equal(calls, 1);
  assert.equal(b.cache, "shared");
  pending.reject(new Error("Worker unavailable"));
  assert((await Promise.allSettled(pair)).every(r => r.status === "rejected"));
  await assert.rejects(cache.get(viewer, "term", timing()));
  assert.equal(cache.info().entries, 0);
  await cache.get(viewer, "term", timing());
  await cache.get(viewer, "term", timing());
  await cache.get({ role: "guest", project: "Example" }, "term", timing());
  await cache.get(viewer, "Term", timing());
  assert.equal(calls, 5);
});

test("cancelling a shared query only drops work after the last caller leaves", async () => {
  const jobs = [];
  const cache = queryCache(async (_, t, signal) => {
    const job = Promise.withResolvers();
    jobs.push({ ...job, signal });
    signal.addEventListener("abort", () => job.reject(signal.reason), { once: true });
    return job.promise;
  });
  const a = new AbortController(), b = new AbortController();
  const first = cache.get(viewer, "shared", timing(), a.signal);
  const second = cache.get(viewer, "shared", timing(), b.signal);
  a.abort();
  await assert.rejects(first, { name: "AbortError" });
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].signal.aborted, false);
  jobs[0].resolve(embedding);
  assert.equal(await second, embedding);
  const c = new AbortController();
  const abandoned = cache.get(viewer, "abandoned", timing(), c.signal);
  c.abort();
  await assert.rejects(abandoned, { name: "AbortError" });
  assert(jobs[1].signal.aborted);
  assert.equal(cache.info().pending, 0);
  const retried = cache.get(viewer, "abandoned", timing());
  jobs[2].resolve(embedding);
  assert.equal(await retried, embedding);
});
