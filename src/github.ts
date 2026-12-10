import { check, str, RequestError } from "./input.ts";
import type { Query, Row } from "./db.ts";
import { event } from "./issues.ts";
import type { Member } from "./input.ts";

export function issueURL(value: unknown) {
  const url = str(value, 500);
  const m =
    /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/(\d+)\/?$/i.exec(
      url,
    );
  check(
    m && ![m[1], m[2]].some((s) => s === "." || s === ".."),
    "Enter an issue URL such as https://github.com/owner/repo/issues/123",
  );
  return {
    url:
      "https://github.com/" +
      m[1].toLowerCase() +
      "/" +
      m[2].toLowerCase() +
      "/issues/" +
      m[3],
    path: "/repos/" + m[1] + "/" + m[2] + "/issues/" + m[3],
  };
}
export async function fetchSnapshot(value: unknown, allowPrivate = false) {
  const { path, url } = issueURL(value);
  let token = "";
  async function get(path: string) {
    const response = await fetch("https://api.github.com" + path, {
      redirect: "error",
      signal: AbortSignal.timeout(15000),
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "FixerBoard",
        ...(token ? { Authorization: "Bearer " + token } : {}),
      },
    });
    return response;
  }
  let response = await get(path);
  const publicly_readable = response.ok;
  if (
    response.status === 404 &&
    allowPrivate &&
    process.env.GITHUB_READ_TOKEN
  ) {
    token = process.env.GITHUB_READ_TOKEN;
    response = await get(path);
  }
  if (response.status === 404 || response.status === 410)
    throw new InaccessibleIssue();
  check(
    response.ok,
    "Could not retrieve the GitHub issue (HTTP " + response.status + ")",
    502,
  );
  const issue = (await response.json()) as any;
  check(
    !issue.pull_request && typeof issue.title === "string",
    "Expected a GitHub issue",
  );
  const comments: Row[] = [];
  for (let page = 1; ; page++) {
    const r = await get(path + "/comments?per_page=100&page=" + page);
    check(r.ok, "Could not retrieve the GitHub discussion", 502);
    const items = (await r.json()) as any[];
    for (const item of items)
      comments.push({
        id: item.id,
        actor: item.user?.login,
        body: item.body,
        date: item.created_at,
      });
    if (!r.headers.get("link")?.includes('rel="next"')) break;
  }
  return {
    url,
    publicly_readable,
    payload: {
      title: issue.title,
      body: issue.body || "",
      state: issue.state,
      actor: issue.user?.login,
      labels: issue.labels.map((l: any) => l.name),
      comments,
    },
  };
}
export async function attachSnapshot(
  q: Query,
  id: number,
  m: Member,
  s: Awaited<ReturnType<typeof fetchSnapshot>>,
) {
  const [snapshot] = await q.rows(
    `INSERT INTO tracker_snapshots(issue_id,url,payload,publicly_readable,guest_visible)
    VALUES($1,$2,$3::text::jsonb,$4,$4)
    ON CONFLICT(issue_id,url) DO UPDATE SET payload=excluded.payload,publicly_readable=excluded.publicly_readable,
      fetched_at=now(),guest_visible=(tracker_snapshots.guest_visible AND excluded.publicly_readable) RETURNING id`,
    [id, s.url, JSON.stringify(s.payload), s.publicly_readable],
  );
  await event(q, id, m.name, "github", "Refreshed copy of " + s.url);
  return snapshot;
}

export class InaccessibleIssue extends RequestError {
  constructor() {
    super(
      404,
      "GitHub issue unavailable. The saved copy is hidden from guests.",
    );
  }
}
