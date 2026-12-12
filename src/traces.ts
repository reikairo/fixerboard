import { randomUUID } from "node:crypto";
import type { Query, SearchStatement } from "./db.ts";
import { timing } from "./query-cache.ts";

type Stage = SearchStatement | "application" | "lookup" | "queue" | "model" | "shared";
type Span = [Stage, number];
export type Source = "issues" | "selection" | "similar";
export type Profile = { count: number; stages: Partial<Record<Stage, number>> };

export function mergeProfile(to: Profile, from: Profile) {
  to.count += from.count;
  for (const stage of Object.keys(from.stages) as Stage[])
    to.stages[stage] = (to.stages[stage] ?? 0) + from.stages[stage]!;
}

// The search handler awaits each operation in sequence. Record boundaries
// on one monotonic clock so the leaves partition the measured request exactly.
export function recording(db: Query) {
  const t = timing(), spans: Span[] = [];
  const start = performance.now();
  let cursor = 0;
  function until(stage: Stage, end: number) {
    const us = Math.round((end - start) * 1000);
    if (us > cursor) {
      spans.push([stage, us - cursor]);
      cursor = us;
    }
  }
  t.embedding = (begin, lookupEnd, end) => {
    until("application", begin);
    until("lookup", lookupEnd);
    if (t.cache === "miss") {
      until("queue", Math.min(end, lookupEnd + t.queueMs));
      until("model", end);
    } else if (t.cache === "shared") until("shared", end);
  };
  const q: Query = {
    async rows(sql, args, statement = "statement") {
      const begin = performance.now();
      until("application", begin);
      try { return await db.rows(sql, args, statement); }
      finally {
        const end = performance.now();
        t.sqlMs += end - begin;
        until(statement, end);
      }
    },
  };
  function finish(mode: string, source: Source, failed: boolean, at: number, profile: Profile) {
    until("application", performance.now());
    if (!cursor) until("application", start + .001);
    profile.count++;
    for (const [stage, us] of spans) profile.stages[stage] = (profile.stages[stage] ?? 0) + us;
    return { id: randomUUID(), at, mode, source, failed, cache: t.cache, us: cursor, spans };
  }
  return { q, t, finish };
}
export type Trace = ReturnType<ReturnType<typeof recording>["finish"]>;

export const pageSize = 50;
export async function tracePage(db: Query, start: number, end: number, offset: number,
  local: { id: string; traces?: Trace[] }[]) {
  // A minute can commit while the report is reading. Use the same local
  // snapshot and exclusions as the totals, including during a flush retry.
  const rows = await db.rows(`SELECT detail FROM (
    (SELECT duration_us, id, detail FROM tracker_search_traces
      WHERE minute BETWEEN $1 AND $2
      AND sample_id NOT IN (SELECT value::uuid FROM jsonb_array_elements_text($3::text::jsonb))
      ORDER BY duration_us DESC, id LIMIT $4::bigint + $5::bigint)
    UNION ALL
    SELECT (value->>'us')::bigint, (value->>'id')::uuid, value
      FROM jsonb_array_elements($6::text::jsonb)
    ) page ORDER BY duration_us DESC, id LIMIT $4 OFFSET $5`,
    [start, end, JSON.stringify(local.map(s => s.id)), pageSize + 1, offset,
      JSON.stringify(local.flatMap(s => s.traces ?? []))]);
  return { offset, pageSize, more: rows.length > pageSize, items: rows.slice(0, pageSize).map(row => row.detail as Trace) };
}
