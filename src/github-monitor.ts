import { setTimeout as wait } from "node:timers/promises";
import type { Query } from "./db.ts";
import { issueURL } from "./github.ts";

const minute = 60_000;

// Poll each unique source once, regardless of how many cards reference it.
// Use a separate schedule from snapshot imports. Never send the owner's token.
export async function pollGitHub(db: Query, signal: AbortSignal, request = fetch) {
  const sources = await db.rows(`
    SELECT DISTINCT s.url, g.checked_at
    FROM tracker_github_sources s JOIN tracker_issues i ON i.id=s.issue_id
    LEFT JOIN tracker_github_status g ON g.url=s.url
    WHERE NOT i.withdrawn AND i.status<>'done'
      AND (g.checked_at IS NULL OR g.checked_at < now() - interval '1 hour')
    ORDER BY g.checked_at NULLS FIRST, s.url LIMIT 50`);
  for (const { url } of sources) {
    signal.throwIfAborted();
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
      if (remaining !== null && Number(remaining) <= 5) {
        const reset = Number(response.headers.get("x-ratelimit-reset")) * 1000;
        pause = Math.max(minute, reset - Date.now() + 1000) || minute;
      }
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 429 || (response.status === 403 && (pause || response.headers.has("retry-after"))))
          return Math.max(pause, minute, (Number(response.headers.get("retry-after")) || 0) * 1000);
        // A repository-specific 403 must not starve other URLs. Slow down
        // in case this was a secondary limit without a Retry-After header.
        if (response.status === 403) pause = minute;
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
      signal.throwIfAborted();
      console.warn("Could not refresh a GitHub issue status. Will retry later.");
    }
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
    if (pause) return pause;
    if (url !== sources.at(-1)?.url) await wait(1000, undefined, { signal });
  }
  return minute;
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
