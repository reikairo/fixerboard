import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { cpus, freemem, totalmem } from "node:os";
import type { Query } from "./db.ts";
import { check } from "./input.ts";
import { indexCoverage, model } from "./search.ts";
import type { Timing } from "./query-cache.ts";
import { recording, mergeProfile, tracePage, type Profile, type Source, type Trace } from "./traces.ts";

const ranges = { "1h": [60, 1], "24h": [1440, 30], "7d": [10080, 180], "30d": [43200, 720] };
const modes = ["text", "semantic", "combined"] as const;
type Mode = typeof modes[number];
function counters() {
  return {
    profile: { count: 0, stages: {} } as Profile,
    count: 0, errors: 0, maxMs: 0, totalMs: 0, sqlMs: 0, queueMs: 0, modelMs: 0, sharedMs: 0,
    hit: 0, miss: 0, shared: 0, histogram: {} as Record<number, number>,
  };
}
type Counts = ReturnType<typeof counters>;
type Activity = {
  searches: Partial<Record<Mode, Counts>>;
  indexed: number;
  indexErrors: number;
};
type Host = { cpu: number | null; memory: number; reads: number | null };
type Sample = { minute: number; id: string; activity?: Activity; traces?: Trace[]; host?: Host };

function merge(to: Counts, from: Counts) {
  for (const key of ["count","errors","totalMs","sqlMs","modelMs","queueMs","sharedMs","hit","miss","shared"] as const)
    to[key] += from[key];
  if (from.profile) mergeProfile(to.profile, from.profile); // Older minutes have no traces.
  to.maxMs = Math.max(to.maxMs, from.maxMs);
  for (const [ms, n] of Object.entries(from.histogram))
    to.histogram[+ms] = (to.histogram[+ms] || 0) + n;
}
function summary(c: Counts) {
  function percentile(p: number) {
    let rank = Math.ceil(c.count * p);
    // Nonnegative integer keys are enumerated in ascending order.
    for (const [ms, n] of Object.entries(c.histogram))
      if ((rank -= n) <= 0) return Math.min(+ms, c.maxMs);
    return null;
  }
  const mean = (total: number) => c.count ? Math.round(total / c.count) : null;
  return {
    count: c.count, errors: c.errors, p50Ms: percentile(.5), p95Ms: percentile(.95),
    maxMs: c.count ? c.maxMs : null, meanMs: mean(c.totalMs),
    queueMs: mean(c.queueMs), modelMs: mean(c.modelMs), sqlMs: mean(c.sqlMs),
    sharedMs: mean(c.sharedMs), hit: c.hit, miss: c.miss, shared: c.shared,
  };
}
function cpuTimes() {
  let idle = 0, total = 0;
  for (const { times } of cpus()) {
    idle += times.idle;
    total += times.idle + times.user + times.nice + times.sys + times.irq;
  }
  return { idle, total };
}
export async function modelReads(read: (file: string) => Promise<string>) {
  const dir = "/sys/fs/cgroup/system.slice/fixerboard-embeddings.service";
  const bytes = [...(await read(dir + "/io.stat")).matchAll(/\brbytes=(\d+)/g)];
  if (bytes.length) return { source: "cgroup", bytes: bytes.reduce((n, m) => n + Number(m[1]), 0) };
  // With IOAccounting off, Linux still exposes per-process storage reads.
  // Only sample the dedicated single-process model service, never an arbitrary PID.
  const pid = (await read(dir + "/cgroup.procs")).trim();
  if (!/^[1-9]\d*$/.test(pid)) return null;
  const count = (await read("/proc/" + pid + "/io")).match(/^read_bytes:\s+(\d+)/m);
  return count ? { source: pid, bytes: Number(count[1]) } : null;
}
export function readDelta(previous: Awaited<ReturnType<typeof modelReads>>, current: Awaited<ReturnType<typeof modelReads>>) {
  if (!current || !previous || current.source !== previous.source || current.bytes < previous.bytes) return null;
  return current.bytes - previous.bytes;
}
async function hostCounters() {
  const read = (file: string) => readFile(file, "utf8").catch(() => "");
  const [memory, reads] = await Promise.all([
    read("/proc/meminfo"), modelReads(read),
  ]);
  const available = memory.match(/^MemAvailable:\s+(\d+)/m);
  return {
    ...cpuTimes(), memory: totalmem() - (available ? Number(available[1]) * 1024 : freemem()),
    reads,
  };
}

export function statistics(db: Query, now = Date.now) {
  const minute = () => Math.floor(now() / 60000);
  const pending = new Map<number, Sample>();
  let previous: Awaited<ReturnType<typeof hostCounters>> | undefined;
  let latest: Host | undefined;
  let timer: NodeJS.Timeout | undefined;
  let flushing: Promise<void> | undefined;
  function sample(at = minute()) {
    let row = pending.get(at);
    if (!row) {
      row = { minute: at, id: randomUUID() };
      pending.set(at, row);
    }
    return row;
  }
  function activity(): Activity {
    return sample().activity ??= { searches: {}, indexed: 0, indexErrors: 0 };
  }
  async function search<T>(mode: string, run: (q: Query, t: Timing) => Promise<T>, source: Source = "issues", signal?: AbortSignal) {
    const { q, t, finish } = recording(db);
    let failed = false;
    try { return await run(q, t); }
    catch (error) { failed = true; throw error; }
    finally {
      if (!signal?.aborted) record();
    }
    function record() {
      const at = now();
      const key = modes.includes(mode as Mode) ? mode as Mode : "text";
      const row = sample(Math.floor(at / 60000));
      const data: Activity = row.activity ??= { searches: {}, indexed: 0, indexErrors: 0 };
      const c = data.searches[key] ??= counters();
      const trace = finish(key, source, failed, at, c.profile);
      (row.traces ??= []).push(trace);
      const ms = Math.round(trace.us / 1000);
      c.count++;
      if (failed) c.errors++;
      if (t.cache) c[t.cache]++;
      c.totalMs += ms;
      c.maxMs = Math.max(ms, c.maxMs);
      for (const stage of ["sqlMs","modelMs","queueMs","sharedMs"] as const) c[stage] += t[stage];
      // Sparse buckets, exact through 20 ms and within 5% above that.
      const bin = ms <= 20 ? ms : Math.floor(1.05 ** Math.ceil(Math.log(ms) / Math.log(1.05)));
      c.histogram[bin] = (c.histogram[bin] || 0) + 1;
    }
  }
  async function persist(final: boolean) {
    const cutoff = minute();
    const batch = [...pending.values()].filter(s => final || s.minute < cutoff);
    if (batch.length) {
      // Use a stable ID on retries, and a new ID if the service restarts mid-minute.
      await db.rows(`WITH batch AS (
        SELECT * FROM jsonb_to_recordset($1::text::jsonb)
          AS s(minute int,id uuid,activity jsonb,host jsonb,traces jsonb)
      ), saved AS (
        INSERT INTO tracker_statistics
        SELECT minute,id,activity,(host->>'cpu')::real,(host->>'memory')::bigint,(host->>'reads')::bigint
        FROM batch ON CONFLICT DO NOTHING RETURNING minute, sample_id
      ) INSERT INTO tracker_search_traces
        SELECT b.minute,b.id,(t->>'id')::uuid,(t->>'us')::bigint,t
        FROM batch b JOIN saved s ON s.minute=b.minute AND s.sample_id=b.id
        CROSS JOIN LATERAL jsonb_array_elements(b.traces) t`, [JSON.stringify(batch)]);
      for (const s of batch) pending.delete(s.minute);
    }
    await db.rows("DELETE FROM tracker_statistics WHERE minute <= $1", [cutoff - 43200]);
  }
  async function flush(final = false) {
    while (flushing) await flushing.catch(() => {});
    flushing = persist(final);
    try { await flushing; } finally { flushing = undefined; }
  }
  let sampling: Promise<void> | undefined;
  async function tick() {
    const current = await hostCounters();
    if (previous) {
      const total = current.total - previous.total;
      latest = {
        cpu: total > 0 ? Math.max(0, Math.min(100, Math.round(100 * (1 - (current.idle - previous.idle) / total)))) : null,
        memory: current.memory,
        reads: readDelta(previous.reads, current.reads),
      };
      sample(minute() - 1).host = latest;
    }
    previous = current;
    // Bound memory even during prolonged database outages.
    for (const at of pending.keys()) if (at < minute() - 1440) pending.delete(at);
    await flush();
  }
  async function capture(range: string, offset: number, freeze: boolean) {
    check(Object.hasOwn(ranges, range), "Choose 1h, 24h, 7d or 30d");
    const [span, step] = ranges[range as keyof typeof ranges];
    const end = minute(), start = end - span + 1;
    const groups = Array.from({ length: span / step }, (_, i) => ({
      at: (start + i * step) * 60000, counts: counters(), indexed: 0, indexErrors: 0,
      cpuPercent: null as number | null, memoryBytes: null as number | null, modelReadBytes: null as number | null,
    }));
    const totals = counters(), byMode = { text: counters(), semantic: counters(), combined: counters() };
    let indexed = 0, indexErrors = 0, recent = 0;
    function add(at: number, activity: Activity) {
      const group = groups[Math.floor((at - start) / step)];
      indexed += activity.indexed;
      indexErrors += activity.indexErrors;
      group.indexed += activity.indexed;
      group.indexErrors += activity.indexErrors;
      if (at > end - 15) recent += activity.indexed;
      for (const mode of modes) {
        const c = activity.searches[mode];
        if (c) {
          merge(group.counts, c);
          merge(byMode[mode], c);
          merge(totals, c);
        }
      }
    }
    // Exclude this process's unflushed samples even if a flush commits during the read.
    // Reserve this minute's ID even if the next search will be its first.
    // A later flush must not add that search to a previously frozen page.
    if (freeze) sample(end);
    const local = [...pending.values()].filter(s => s.minute >= start && s.minute <= end)
      .map(s => ({ ...s, traces: s.traces?.slice() }));
    for (const s of local) if (s.activity) add(s.minute, s.activity);
    const rows = await db.rows(`SELECT (minute-$1::int)/$2::int AS bucket,
      round(avg(cpu_percent))::int AS cpu, avg(memory_bytes)::float8 AS memory,
      sum(model_read_bytes)::float8 AS reads,
      jsonb_agg(jsonb_build_array(minute,activity)) FILTER (WHERE activity IS NOT NULL) AS samples
      FROM tracker_statistics WHERE minute BETWEEN $1 AND $3
      AND sample_id NOT IN (SELECT value::uuid FROM jsonb_array_elements_text($4::text::jsonb))
      GROUP BY 1`, [start, step, end, JSON.stringify(local.map(s => s.id))]);
    for (const row of rows) {
      const group = groups[row.bucket];
      group.cpuPercent = row.cpu;
      group.memoryBytes = row.memory;
      group.modelReadBytes = row.reads;
      for (const [at, data] of row.samples ?? []) add(at, data);
    }
    const coverage = await indexCoverage(db, { role: "owner", name: "" });
    const [size] = await db.rows(`SELECT pg_database_size(current_database())::float8 AS database,
      pg_total_relation_size('tracker_vectors')::float8 AS vectors`);
    const waiting = coverage.total - coverage.indexed;
    const rate = indexRate();
    const data = {
      range, bucketMinutes: step, generatedAt: now(),
      searches: summary(totals),
      traces: { ...await tracePage(db, start, end, offset, local), count: totals.profile.count,
        profiles: Object.fromEntries(modes.map(mode => [mode, byMode[mode].profile])) },
      modes: Object.fromEntries(modes.map(mode => [mode, summary(byMode[mode])])),
      index: { model, ready: coverage.indexed, total: coverage.total, waiting, indexed, errors: indexErrors,
        perMinute: recent / 15, activePerMinute: rate, etaMinutes: !waiting ? 0 : rate ? Math.ceil(waiting / rate) : null },
      server: { cpuPercent: latest?.cpu ?? null, cpuCount: cpus().length, memoryBytes: latest?.memory ?? (await hostCounters()).memory,
        totalMemoryBytes: totalmem(), modelReadBytes: latest?.reads ?? null, databaseBytes: size.database, vectorBytes: size.vectors },
      series: groups.map(({ counts, ...info }) => ({ ...info, ...summary(counts) })),
    };
    return { data, start, end, local };
  }

  // Retain only the first report and its unflushed samples. Historical traces
  // stay in PostgreSQL and are paged using the original window and exclusions.
  const snapshots = new Map<string, Awaited<ReturnType<typeof capture>>>();
  async function report(range: string, offset = 0, snapshot?: string | null) {
    const cutoff = now() - 10 * 60000;
    for (const [id, entry] of snapshots)
      if (entry.data.generatedAt <= cutoff) snapshots.delete(id);
    if (snapshot && snapshot !== "new") {
      const saved = snapshots.get(snapshot);
      check(saved && saved.data.range === range, "Trace selection expired. Refresh statistics.", 409);
      const { data, start, end, local } = saved;
      const page = await tracePage(db, start, end, offset, local);
      check(page.items.length === Math.max(0, Math.min(page.pageSize, data.traces.count - offset)),
        "Trace selection expired. Refresh statistics.", 409);
      return { ...data, snapshot, traces: { ...data.traces, ...page } };
    }
    const entry = await capture(range, offset, snapshot === "new");
    if (snapshot !== "new" || !entry.data.traces.more) return entry.data;
    const id = randomUUID();
    if (snapshots.size >= 16) snapshots.delete(snapshots.keys().next().value!);
    snapshots.set(id, entry);
    return { ...entry.data, snapshot: id };
  }

  // Use elapsed work time, including time spent waiting for the shared model.
  // Combine saves in one-second buckets and smooth over at most 15 minutes.
  let started: number | undefined;
  const progress = new Map<number, number>();
  function beginIndex() {
    started ??= now();
  }
  function endIndex() {
    started = undefined;
    progress.clear();
  }
  function indexRate() {
    if (started === undefined || !progress.size) return null;
    const at = now();
    const since = Math.max(started, at - 15 * 60000);
    if (at - since < 1000) return null;
    let count = 0;
    for (const [second, n] of progress)
      if (second >= Math.floor(since / 1000)) count += n;
    return count ? count * 60000 / (at - since) : null;
  }
  return {
    search, report, flush, beginIndex, endIndex,
    indexed(count: number) {
      if (!count) return;
      activity().indexed += count;
      beginIndex();
      const second = Math.floor(now() / 1000);
      progress.set(second, (progress.get(second) ?? 0) + count);
      for (const old of progress.keys()) {
        if (old >= second - 900) break;
        progress.delete(old);
      }
    },
    indexError() { activity().indexErrors++; },
    start() {
      const update = () => {
        if (sampling) return;
        sampling = tick().catch(() => console.error("Statistics sampling failed. Retrying next minute."))
          .finally(() => { sampling = undefined; });
      };
      void update();
      timer = setInterval(update, 60000);
      timer.unref();
    },
    async close() {
      snapshots.clear();
      clearInterval(timer);
      await sampling;
      await flush(true);
    },
  };
}
export type Statistics = ReturnType<typeof statistics>;
