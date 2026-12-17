import { setTimeout as wait } from "node:timers/promises";
import type { Query } from "./db.ts";
import { issueURL } from "./github.ts";

const minute = 60_000;

async function nextDelay(db: Query) {
  const [row] = await db.rows(`SELECT ceil(extract(epoch FROM (next_at - clock_timestamp())) * 1000) AS ms
    FROM tracker_github_poll`);
  const remaining = Number(row.ms);
  return remaining > 0 ? Math.min(remaining, 2_147_483_647) : minute;
}

// Reserve the next request before contacting GitHub, even across workers and restarts.
// Use a separate schedule from snapshot imports. Never send the owner's token.
export async function pollGitHub(db: Query, signal: AbortSignal, request = fetch) {
  signal.throwIfAborted();
  const [source] = await db.rows(`
    UPDATE tracker_github_poll SET next_at=clock_timestamp() + interval '2 minutes'
    FROM (
      SELECT s.url
      FROM tracker_github_sources s JOIN tracker_issues i ON i.id=s.issue_id
      LEFT JOIN tracker_github_status g ON g.url=s.url
      WHERE NOT i.withdrawn AND i.status<>'done'
        AND (g.checked_at IS NULL OR g.checked_at < now() - interval '1 hour')
      ORDER BY g.checked_at NULLS FIRST, s.url LIMIT 1
    ) due
    WHERE next_at <= clock_timestamp() RETURNING due.url`);
  if (!source) return nextDelay(db);
  const { url } = source;
  let limited = false;
  let pause = 0;
  let status: { closedAt: string | null; reason: string | null } | undefined;
  try {
    const { path } = issueURL(url);
    const response = await request("https://api.github.com" + path, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "FixerBoard" },
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    const remaining = response.headers.get("x-ratelimit-remaining");
    const low = remaining !== null && Number(remaining) <= 5;
    const retry = response.headers.get("retry-after");
    limited = response.status === 429 || (response.status === 403 && (low || retry !== null));
    if (retry) pause = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now() || 0;
    if (low) {
      const reset = Number(response.headers.get("x-ratelimit-reset")) * 1000;
      if (Number.isFinite(reset)) pause = Math.max(pause, reset - Date.now() + 1000);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("GitHub unavailable");
    }
    const issue = await response.json() as Record<string, unknown>;
    const closed = issue.state === "closed";
    if (issue.pull_request || (!closed && issue.state !== "open") ||
        issue.number !== Number(path.split("/").pop()) ||
        (closed && (typeof issue.closed_at !== "string" || !Number.isFinite(Date.parse(issue.closed_at)))))
      throw new Error("Not an issue status");
    status = {
      closedAt: closed ? String(issue.closed_at) : null,
      reason: closed && typeof issue.state_reason === "string" ? issue.state_reason : null,
    };
  } catch {
    if (!limited && !signal.aborted) console.warn("Could not refresh a GitHub issue status. Will retry later.");
  }
  if (pause > 0 && Number.isFinite(pause)) await db.rows(`UPDATE tracker_github_poll
    SET next_at=greatest(next_at, clock_timestamp() + $1::float8 * interval '1 millisecond')`, [pause]);
  signal.throwIfAborted();
  if (limited) return nextDelay(db);
  if (status) {
    await db.rows(`INSERT INTO tracker_github_status(url,closed_at,reason) VALUES($1,$2,$3)
      ON CONFLICT(url) DO UPDATE SET checked_at=now(), closed_at=excluded.closed_at, reason=excluded.reason`,
      [url, status.closedAt, status.reason]);
  } else {
    // A missing issue or an incomplete response says nothing about closure.
    // Move past it without replacing an earlier successful observation.
    await db.rows(`INSERT INTO tracker_github_status(url) VALUES($1)
      ON CONFLICT(url) DO UPDATE SET checked_at=now()`, [url]);
  }
  return nextDelay(db);
}

export function monitorGitHub(db: Query) {
  const controller = new AbortController();
  const { signal } = controller;
  const running = (async () => {
    while (!signal.aborted) {
      let delay = minute;
      try {
        delay = await pollGitHub(db, signal);
      } catch {
        if (signal.aborted) return;
        console.error("GitHub status polling failed. Will retry later.");
      }
      await wait(delay, undefined, { signal }).catch(() => {});
    }
  })();
  return () => {
    controller.abort();
    return running;
  };
}
