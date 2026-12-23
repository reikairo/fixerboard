import { issueReference, projectAction, projectActions } from "./project-work.ts";
import type { Database, Params, Query, Row } from "./db.ts";
import { projectScoped, check, hash, integer, RequestError, str, type Maintainer, type Member, type Viewer } from "./input.ts";

import { model, rankedSearch, vector } from "./search.ts";

const summary =
  "id, project, source_id, title, withdrawn, status, component, bug_type, severity, version";
// Legacy duplicate closures and reopens could leave obsolete project details.
const collaboration = `,
  CASE WHEN project_state='' THEN '' ELSE project_contact END AS project_contact,
  CASE WHEN resolution='duplicate' THEN '' ELSE fix_revision END AS fix_revision,submission,resolution`;
const internal =
  ", verifier, revision, next_step, iteration_id, guest_visible, updated_at";
// The same expression drives the displayed column, lexical search and ordering,
// including ranked queries that use the eligible issues as their source.
function githubReview(v: Viewer) {
  return "(id IN (SELECT issue_id FROM tracker_github_pending" +
    (projectScoped(v) ? " WHERE shared" : "") + "))";
}
function projectWork(v: Viewer) {
  return `NULLIF(concat_ws(' · ',
    CASE WHEN ${githubReview(v)} THEN 'Closed on GitHub' END,
    CASE WHEN resolution='duplicate' THEN NULL
      WHEN project_state='active' THEN 'In progress'
      WHEN project_state='question' THEN 'Information requested'
      WHEN project_state='review' THEN 'Awaiting verification'
      WHEN project_state='returned' THEN 'Returned for work'
      WHEN project_state='verified' THEN 'Verified' END), '')`;
}
// Only changes visible to the project should invalidate a maintainer's form.
// The submission number distinguishes repeated submissions of the same commit.
const projectRevision = `md5(jsonb_build_array(id,title,description,withdrawn,status,component,bug_type,
  severity,version,assignee,project_priority::text,project_state,project_contact,fix_revision,submission,resolution,
  (SELECT jsonb_agg(jsonb_build_array(l.url,l.note) ORDER BY l.url)
   FROM tracker_issue_links l WHERE l.issue_id=id))::text)`;
function viewerFields(viewer: Viewer) {
  const columns = ",assignee,project_priority::text AS project_priority,project_state," +
    projectWork(viewer) + " AS project_work";
  if (viewer.role === "guest") return columns;
  return columns + collaboration +
    (viewer.role === "maintainer" ? ", " + projectRevision + " AS revision" : internal);
}
export async function event(
  q: Query,
  id: number,
  actor: string,
  kind: string,
  body: string,
  visible = false,
) {
  const [row] = await q.rows(
    "INSERT INTO tracker_events(issue_id,actor,kind,body,guest_visible) VALUES($1,$2,$3,$4,$5) RETURNING id",
    [id, actor, kind, body, visible],
  );
  await q.rows(
    "UPDATE tracker_issues SET updated_at=now(), revision=revision+1 WHERE id=$1",
    [id],
  );
  return row.id;
}
export async function listProjects(q: Query, v: Viewer, includeIssuePrefixes: boolean) {
  if (projectScoped(v)) return [{ name: v.project }];
  // Project pickers only need the catalog. Count existing IDs on the owner's
  // Projects page, independently of the prefixes configured for future imports.
  const counts = includeIssuePrefixes && v.role === "owner" ? `,
    (SELECT coalesce(json_agg(c ORDER BY c.prefix), '[]'::json) FROM (
       SELECT split_part(source_id, '-', 1) AS prefix, count(*) AS count
       FROM tracker_issues WHERE project=p.name GROUP BY 1
     ) c) AS "issuePrefixes"` : "";
  return q.rows(`SELECT p.name,
    ARRAY(SELECT prefix FROM tracker_report_prefixes WHERE project=p.name ORDER BY prefix) AS prefixes
    ${counts} FROM tracker_projects p ORDER BY p.name`);
}

export async function listFieldValues(q: Query, v: Viewer, field: "component" | "bug_type", byProject: boolean) {
  const guest = projectScoped(v);
  const columns = byProject ? field + ", project" : field;
  const rows = await q.rows(
    "SELECT DISTINCT " + columns + " FROM tracker_issues WHERE " + field + " <> ''" +
      (guest ? " AND project=$1 AND guest_visible" : "") +
      (field === "bug_type" && !guest ? " UNION SELECT " + columns + " FROM tracker_bug_types" : "") +
      " ORDER BY " + columns,
    guest ? [v.project] : [],
  );
  return byProject ? rows : rows.map((row) => row[field]);
}

// Accept the same public keys that the list displays. Numeric row IDs also
// identify imported issues whose source key occurs in more than one project.
export async function resolveSelection(q: Query, viewer: Viewer, input: unknown) {
  check(Array.isArray(input), "Expected a list of issue IDs");
  const keys = [...new Set(input.map(value => {
    const key = issueReference(value);
    return /^\d+$/.test(key) ? "#" + key : key;
  }))];
  const scope = projectScoped(viewer);
  // Resolve off-page IDs with the same revision a row would show this viewer.
  const revision = viewer.role === "maintainer"
    ? "(SELECT " + projectRevision + " FROM tracker_issues WHERE id=catalog.id)"
    : viewer.role === "guest" ? "NULL" : "revision";
  const rows = await q.rows(
    `WITH access AS (
       SELECT id, source_id, revision, ${scope ? "(project=$2 AND guest_visible)" : "TRUE"} AS allowed
       FROM tracker_issues
     ), catalog AS (
       SELECT *, count(*) FILTER (WHERE allowed) OVER (PARTITION BY source_id) AS copies FROM access
     ), requested AS (SELECT jsonb_array_elements_text($1::text::jsonb) AS key)
     SELECT requested.key, CASE WHEN allowed THEN id END AS id,
            CASE WHEN allowed THEN ${revision} END AS revision,
            CASE WHEN allowed THEN CASE WHEN copies=1 THEN source_id ELSE '#' || id END END AS identifier
     FROM catalog CROSS JOIN LATERAL (VALUES (source_id), ('#' || id)) AS refs(key)
     JOIN requested ON requested.key=refs.key`,
    scope ? [JSON.stringify(keys), viewer.project] : [JSON.stringify(keys)],
  );
  const visible = new Map<string, Row | null>();
  const restricted = new Set<string>();
  for (const row of rows) {
    if (row.id === null) restricted.add(row.key);
    else visible.set(row.key, visible.has(row.key) ? null : row);
  }
  const issues = new Map<number, Row>();
  const missing: string[] = [], denied: string[] = [], ambiguous: string[] = [];
  for (const key of keys) {
    const row = visible.get(key);
    if (row === null) ambiguous.push(key);
    else if (row) issues.set(row.id, { id: row.id, identifier: row.identifier,
      ...(viewer.role === "guest" ? {} : { revision: row.revision }) });
    else if (restricted.has(key)) denied.push(key);
    else missing.push(key);
  }
  return { issues: [...issues.values()], missing, denied, ambiguous };
}

export async function listIssues(q: Query, v: Viewer, input: URLSearchParams, ids?: number[], encodeQuery?: (term: string) => Promise<number[]>) {
  const args: Params = [],
    where: string[] = [];
  function bind(value: Params[number]) {
    args.push(value);
    return "$" + args.length;
  }
  if (projectScoped(v))
    where.push("guest_visible", "project=" + bind(v.project));
  if (ids) where.push("id = ANY(string_to_array(" + bind(ids.join(",")) + ", ',')::integer[])");
  const fields: Record<string, string> = {
    project: "project",
    component: "component",
    bug_type: "bug_type",
    version: "version",
  };
  const mine = input.get("view") === "mine" && !projectScoped(v);
  if (!projectScoped(v)) fields.iteration = "iteration_id";
  if (mine) where.push("assignee=" + bind(v.name));
  else fields.assignee = "assignee";
  for (const [key, col] of Object.entries(fields)) {
    const term = input.get(key);
    if (key === "iteration" && term === "none") where.push("iteration_id IS NULL");
    else if (term)
      where.push(
        col + "=" + bind(key === "iteration" ? integer(term) : str(term)),
      );
  }
  for (const field of ["component", "bug_type", "version"]) {
    if (input.get("empty_" + field) === "1") where.push(field + "=''");
  }
  if (input.get("empty_priority") === "1") where.push("project_priority IS NULL");
  const stage = input.get("project_state");
  if (stage) {
    if (stage === "none") where.push(projectWork(v) + " IS NULL");
    else if (stage === "review") where.push("(project_state='review' OR " + githubReview(v) + ")");
    else if (stage === "github") where.push(githubReview(v));
    else where.push("project_state=" + bind(stage === "submitted" ? "review" : str(stage)));
  }
  const state = input.get("status");
  if (state === "withdrawn") where.push("withdrawn");
  else if (state) where.push("NOT withdrawn", "status=" + bind(str(state)));
  else if (mine) where.push("NOT withdrawn", "status IN ('active','deferred')");
  if (!mine && input.get("free") === "1")
    where.push("assignee IS NULL", "status='open'", "NOT withdrawn");
  if (!mine && input.get("free") === "unassigned")
    where.push("NULLIF(assignee,'') IS NULL");
  if (input.has("severity") && input.get("severity") !== "")
    where.push("severity=" + bind(integer(input.get("severity"), 3, 0)));
  const term = input.get("q")?.trim();
  const mode = input.get("mode") || "text";
  check(["text", "semantic", "combined"].includes(mode), "Unknown search mode");
  const ranked = Boolean(term && mode !== "text");
  let lexical = "", ref = "";
  if (term && mode !== "semantic") {
    ref = bind(str(term, 500));
    // Only collaborators see current links and fix revisions on the card.
    const projectMatch = v.role === "guest" ? "" : `
      (resolution <> 'duplicate' AND strpos(lower(fix_revision),lower(${ref}))>0)
      OR EXISTS (SELECT 1 FROM tracker_issue_links l WHERE l.issue_id=tracker_issues.id
        AND (strpos(lower(l.url),lower(${ref}))>0 OR strpos(lower(l.note),lower(${ref}))>0)) OR `;
    lexical =
      `(strpos(lower(${projectWork(v)}),lower(${ref}))>0 OR ` +
      projectMatch + "strpos(lower(source_id||' '||component||' '||title||' '||description),lower(" +
        ref +
        "))>0 OR to_tsvector('simple',title||' '||description) @@ plainto_tsquery('simple'," +
        ref +
        ") OR EXISTS (SELECT 1 FROM tracker_events e WHERE e.issue_id=tracker_issues.id AND e.kind='comment' " +
        (projectScoped(v) ? "AND e.guest_visible " : "") +
        "AND strpos(lower(e.body),lower(" +
        ref +
        "))>0) OR EXISTS (SELECT 1 FROM tracker_snapshots s WHERE s.issue_id=tracker_issues.id " +
        (projectScoped(v) ? "AND s.guest_visible " : "") +
        "AND (strpos(lower(concat_ws(' ',s.url,s.payload->>'title',s.payload->>'body')),lower(" +
        ref +
        "))>0 OR EXISTS (SELECT 1 FROM jsonb_array_elements(s.payload->'comments') c WHERE strpos(lower(c->>'body'),lower(" +
        ref +
        "))>0))))";
    if (!ranked) where.push(lexical);
  }
  const sorts: Record<string, string> = {
    id: "id",
    assignee: "assignee",
    project_state: "project_work",
    priority: ranked ? "eligible.project_priority" : "tracker_issues.project_priority",
    severity: "severity",
    component: "component",
    bug_type: "bug_type",
    project: "project",
    status: "CASE WHEN withdrawn THEN 'Withdrawn' WHEN status='active' THEN 'In progress' WHEN status='deferred' THEN 'Deferred' WHEN status='done' THEN 'Done' ELSE 'Open' END",
    version: "version",
    source:
      "ROW(split_part(source_id,'-',1),substring(source_id from '[0-9]+$')::numeric,source_id)",
    title: "title",
  };
  if (!projectScoped(v)) sorts.updated = "updated_at";
  const order = (input.get("sort") || "-severity,source")
    .split(",")
    .slice(0, 5)
    .map((k) => {
      const desc = k.startsWith("-");
      const key = desc ? k.slice(1) : k;
      check(Object.hasOwn(sorts, key), "Unknown sort field");
      return sorts[key] + (desc ? " DESC NULLS LAST" : " ASC NULLS FIRST");
    });
  const page = integer(input.get("page") || 1, 1000000);
  const include = input.get("include");
  check(!include || include === "description", "Unknown issue list field");
  const from =
    " FROM tracker_issues" +
    (where.length ? " WHERE " + where.join(" AND ") : "");
  let prefix = "", source = from;
  if (ranked) {
    check(encodeQuery, "Semantic search is disabled on this server", 503);
    const embedding = await encodeQuery(str(term, 500));
    prefix = await rankedSearch(q, "SELECT *" + from, projectScoped(v),
      bind(model), bind(vector(embedding)), lexical, ref);
    source = " FROM eligible JOIN hits USING(id)";
    if (!input.get("sort")) order.unshift("relevance DESC");
  }
  const rows = await q.rows(
    prefix + "SELECT count(*) OVER() AS result_count," +
      summary +
      viewerFields(v) +
      (include === "description" ? ",description" : "") +
      source +
      " ORDER BY " +
      order.join(",") +
      ",id LIMIT 50 OFFSET " +
      bind((page - 1) * 50),
    args, ranked ? "rankedPage" : term ? "issuePage" : undefined,
  );
  let total = Number(rows[0]?.result_count || 0);
  if (!rows.length && page > 1) {
    const [count] = await q.rows(prefix + "SELECT count(*) AS total" + source, args.slice(0, -1), term ? "recount" : undefined);
    total = Number(count.total);
  }
  for (const row of rows) delete row.result_count;
  return { rows, total, page };
}
export async function detail(q: Query, v: Viewer, id: number) {
  const guest = projectScoped(v);
  const [issue] = await q.rows(
    "SELECT " +
      summary +
      ",description" +
      viewerFields(v) +
      " FROM tracker_issues WHERE id=$1" +
      (guest ? " AND guest_visible AND project=$2" : ""),
    guest ? [id, v.project] : [id],
  );
  check(issue, "Issue not found", 404);
  const history = await q.rows(
    "SELECT e.id, e.actor, e.kind, e.body, e.created_at, e.guest_visible, f.name AS filename FROM tracker_events e LEFT JOIN tracker_files f ON f.event_id=e.id WHERE issue_id=$1" +
      (guest ? " AND e.guest_visible" : "") +
      " ORDER BY e.id",
    [id],
  );
  const snapshots = await q.rows(
    "SELECT id,url,fetched_at,publicly_readable,guest_visible,payload FROM tracker_snapshots WHERE issue_id=$1" +
      (guest ? " AND guest_visible" : "") +
      " ORDER BY id",
    [id],
  );
  const links = v.role === "guest" ? [] : await q.rows("SELECT url,note FROM tracker_issue_links WHERE issue_id=$1 ORDER BY url", [id]);
  if (v.role !== "guest")
    issue.github_closures = await q.rows(
      "SELECT url,closed_at,reason FROM tracker_github_pending WHERE issue_id=$1" +
      (guest ? " AND shared" : "") + " ORDER BY url", [id]);
  return { issue, history, snapshots, links };
}
// Browsers normalize textarea line endings. Keep untouched imports byte-for-byte,
// including older titles that exceed the current limit.
function unchangedText(value: unknown, previous?: string) {
  return previous !== undefined && typeof value === "string" &&
    value.replace(/\r\n?/g, "\n") === previous.replace(/\r\n?/g, "\n");
}
function descriptionText(value: unknown, previous?: string): string {
  if (previous !== undefined && unchangedText(value, previous)) return previous;
  str(value, 200000);
  return value as string; // Indentation and trailing spaces are meaningful in Markdown.
}
export async function createIssue(q: Query, m: Member, data: Row) {
  const project = str(data.project),
    title = str(data.title, 500),
    body = descriptionText(data.description);
  check(
    (await q.rows("SELECT name FROM tracker_projects WHERE name=$1", [project]))
      .length,
    "Project not found",
    404,
  );
  const [issue] = await q.rows(
    "INSERT INTO tracker_issues(project,source_id,title,description,component,severity,version,bug_type) VALUES($1,'FB-'||nextval('tracker_source_seq'),$2,$3,$4,$5,$6,$7) RETURNING id",
    [
      project,
      title,
      body,
      str(data.component ?? "", 120, false),
      integer(data.severity ?? 0, 3, 0),
      str(data.version ?? "", 120, false),
      str(data.bug_type ?? "", 120, false),
    ],
  );
  await event(q, issue.id, m.name, "created", "Issue created");
  return issue;
}
export async function changeWithRevision(q: Query, m: Member | Maintainer, id: number, d: Row) {
  const result = await change(q, m, id, d);
  if (!d.returnRevision) return result;
  const version = m.role === "maintainer" ? projectRevision : "revision";
  const [row] = await q.rows("SELECT " + version + " AS revision FROM tracker_issues WHERE id=$1", [id]);
  return { ...result, revision: row.revision };
}
export async function lockIssue(q: Query, m: Member | Maintainer, id: number, revision: unknown) {
  const [old] = await q.rows(
    "SELECT *, project_priority::text AS priority_before FROM tracker_issues WHERE id=$1" + (m.role === "maintainer" ? " AND guest_visible AND project=$2" : "") + " FOR UPDATE",
    m.role === "maintainer" ? [id,m.project] : [id],
  );
  check(old, "Issue not found", 404);
  if (revision !== undefined) {
    // Read links in a fresh statement after acquiring the issue lock.
    const expected = m.role === "maintainer"
      ? (await q.rows("SELECT " + projectRevision + " AS revision FROM tracker_issues WHERE id=$1", [id]))[0].revision
      : Number(old.revision);
    check(
      expected === (m.role === "maintainer" ? revision : integer(revision)),
      "This issue has changed. Refresh it and try again.",
      409,
    );
  }
  return old;
}

export async function change(q: Query, m: Member | Maintainer, id: number, d: Row) {
  if (d.action === "duplicate" && m.role !== "maintainer") {
    // Lock both rows in a stable order, then recheck the target in projectAction
    // using a fresh snapshot after any concurrent closure has committed.
    await q.rows(
      `SELECT id FROM tracker_issues WHERE id=$1 OR
       (project=(SELECT project FROM tracker_issues WHERE id=$1) AND (source_id=$2 OR id::text=$2))
       ORDER BY id FOR UPDATE`,
      [id, issueReference(String(d.target ?? ""))],
    );
  }
  const old = await lockIssue(q, m, id, d.revision);
  const by = m.role === "maintainer" ? m.name + " (project maintainer)" : m.name;
  if (d.action === "keepOpen") {
    check(m.role === "owner" || (m.role === "agent" && m.name === old.verifier), "Reviewer access required", 403);
    const note = str(d.note, 3000);
    const [saved] = await q.rows(
      `INSERT INTO tracker_github_dismissals(issue_id,url,closed_at)
       SELECT issue_id,url,closed_at FROM tracker_github_pending
       WHERE issue_id=$1 AND url=$2 AND closed_at=$3
       ON CONFLICT(issue_id,url) DO UPDATE SET closed_at=excluded.closed_at RETURNING url`,
      [id, str(d.url, 500), str(d.closed_at)]);
    check(saved, "This closure has changed. Refresh the issue.", 409);
    return { event: await event(q,id,by,"keepOpen","Kept open after " + saved.url + " closed: " + note) };
  }
  if (d.action === "priority") {
    const raw = d.priority;
    const next =
      raw === null || raw === ""
        ? null
        : str(String(raw), 80).replace(",", ".");
    check(
      next === null || /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(next),
      "Enter a decimal priority",
    );
    const [row] = await q.rows(
      "UPDATE tracker_issues SET project_priority=$2::numeric WHERE id=$1 AND project_priority IS DISTINCT FROM $2::numeric RETURNING project_priority::text AS value",
      [id, next],
    );
    if (!row) return { ok: true, project_priority: old.priority_before };
    const message = "Project priority: " + (old.priority_before ?? "unset") + " → " + (row.value ?? "unset");
    return { event: await event(q, id, by, "priority", message, true), project_priority: row.value };
  }
  if (projectActions.has(d.action)) {
    const message = await projectAction(q,m,old,d);
    return message ? {event: await event(q,id,by,d.action,message,d.action !== "reviewer")} : {ok:true};
  }
  if (d.action === "setField" && d.field === "bug_type") {
    const value = str(d.value, 120, false);
    if (value === old.bug_type) return { ok: true };
    await q.rows("UPDATE tracker_issues SET bug_type=$2 WHERE id=$1", [id, value]);
    return { event: await event(q, id, by, "bug_type", "Bug type: " + (old.bug_type || "Unset") + " → " + (value || "Unset"), true) };
  }
  if (m.role === "maintainer") check(d.action === "comment" || d.action === "assign", "Team access required",403);
  if (d.action === "attachment") {
    const filename = str(d.filename, 180);
    const encoded = str(d.content, 7100000);
    check(
      /^[A-Za-z0-9+/]+={0,2}$/.test(encoded) &&
        Buffer.from(encoded, "base64").length <= 5 * 1024 * 1024,
      "Maximum file size is 5 MiB",
    );
    const eid = await event(q, id, m.name, "file", filename, d.visible === undefined || d.visible === true);
    await q.rows("INSERT INTO tracker_files VALUES($1,$2,decode($3,'base64'))", [eid, filename, encoded]);
    return { id: eid };
  }
  if (d.action === "snapshotVisibility") {
    check(m.role === "owner" && typeof d.visible === "boolean", "Owner access required", 403);
    const rows = await q.rows(
      "UPDATE tracker_snapshots SET guest_visible=$3 WHERE id=$1 AND issue_id=$2 AND (NOT $3 OR publicly_readable) RETURNING id",
      [integer(d.snapshot), id, d.visible],
    );
    check(rows.length, "Copy not found", 404);
    await event(q, id, m.name, "visibility",
      d.visible ? "GitHub copy shared with guests" : "GitHub copy hidden from guests");
    return { ok: true };
  }
  if (d.action === "comment") {
    str(d.body, 100000); // Validate without trimming Markdown indentation or hard breaks.
    return {
      event: await event(q, id, by, "comment", d.body, m.role === "maintainer" || d.visible === undefined || d.visible === true),
    };
  }
  if (d.action === "setField") {
    const field = d.field;
    check(["title", "description", "component", "severity", "version"].includes(field), "Unsupported issue field");
    const value = field === "severity" ? integer(d.value, 3, 0)
      : field === "description" ? descriptionText(d.value, old.description)
      : str(d.value, field === "title" ? 500 : 120, field === "title");
    if (old[field] === value) return { ok: true };
    await q.rows("UPDATE tracker_issues SET " + field + "=$2 WHERE id=$1", [id, value]);
    return { event: await event(q, id, by, "edited", JSON.stringify({previous: {[field]: old[field]}})) };
  }
  if (d.action === "edit") {
    const next = {
      title: unchangedText(d.title, old.title) ? old.title : str(d.title, 500),
      description: descriptionText(d.description, old.description),
      component: unchangedText(d.component, old.component) ? old.component : str(d.component ?? "", 120, false),
      version: unchangedText(d.version, old.version) ? old.version : str(d.version ?? "", 120, false),
      severity: integer(d.severity ?? 0, 3, 0),
      bug_type: unchangedText(d.bug_type, old.bug_type) ? old.bug_type : str(d.bug_type ?? old.bug_type, 120, false),
    };
    const previous: Row = {};
    for (const [key, value] of Object.entries(next))
      if (value !== old[key]) previous[key] = old[key];
    if (!Object.keys(previous).length) return { ok: true };
    await q.rows(
      "UPDATE tracker_issues SET title=$2,description=$3,component=$4,severity=$5,version=$6,bug_type=$7 WHERE id=$1",
      [id, next.title, next.description, next.component, next.severity, next.version, next.bug_type],
    );
    return { event: await event(q, id, m.name, "edited", JSON.stringify({ previous, changedOnly: true })) };
  }
  if (d.action === "visibility") {
    check(m.role === "owner", "Owner access required", 403);
    check(typeof d.visible === "boolean", "Specify visibility");
    if (old.guest_visible === d.visible) return { ok: true };
    await q.rows("UPDATE tracker_issues SET guest_visible=$2 WHERE id=$1", [
      id,
      d.visible,
    ]);
    return {
      event: await event(
        q,
        id,
        m.name,
        "visibility",
        d.visible ? "Issue shared with guests" : "Issue hidden from guests",
      ),
    };
  }
  if (d.action === "iteration") {
    const iteration = d.iteration === null ? null : integer(d.iteration);
    if (old.iteration_id === iteration) return { ok: true };
    if (iteration !== null)
      check(
        (
          await q.rows(
            "SELECT id FROM tracker_iterations WHERE project=$1 AND id=$2",
            [old.project, iteration],
          )
        ).length,
        "Choose an existing iteration in this project",
      );
    await q.rows("UPDATE tracker_issues SET iteration_id=$2 WHERE id=$1", [
      id,
      iteration,
    ]);
    return {
      event: await event(
        q,
        id,
        m.name,
        "iteration",
        iteration === null
          ? "Removed from iteration"
          : "Iteration #" + iteration,
      ),
    };
  }
  let status = old.status,
    assignee = old.assignee,
    step = old.next_step,
    message = "";
  switch (d.action) {
    case "claim":
      if (assignee === m.name && status === "active")
        return { status, assignee };
      check(
        !old.withdrawn &&
          (!assignee || assignee === m.name) &&
          status !== "done",
        assignee ? "Already claimed by " + assignee : "Issue is closed",
        409,
      );
      status = "active";
      assignee = m.name;
      message = "In progress";
      break;
    case "assign":
      check(m.role === "owner" || m.role === "maintainer", "Owner or maintainer access required", 403);
      check(!old.withdrawn && status !== "done", "Issue is closed", 409);
      assignee = str(d.assignee, 100, false) || null;
      if (old.assignee === assignee && (!assignee || status === "active")) return { ok: true, status, assignee };
      status = assignee ? "active" : "open";
      message = assignee ? "Assigned to: " + assignee : "Released";
      break;
    case "defer":
    case "release":
    case "reopen":
      check(
        !old.withdrawn &&
          (m.role === "owner" ||
            old.assignee === m.name ||
            (!old.assignee && d.action === "reopen")),
        "Another team member owns this issue",
        409,
      );
      if (d.action === "reopen") {
        check(status === "done", "Issue is already open", 409);
        status = "open";
        assignee = null;
        step = "";
        await q.rows("UPDATE tracker_issues SET resolution='',project_state='',project_contact='',fix_revision='' WHERE id=$1",[id]);
        message = "Reopened";
      }
      if (d.action === "defer") {
        check(assignee && status === "active", "Claim the issue first", 409);
        status = "deferred";
        step = str(d.note, 3000);
        message = "Deferred: " + step;
      }
      if (d.action === "release") {
        check(assignee && status !== "done", "No active assignee", 409);
        assignee = null;
        status = "open";
        step = str(d.note ?? "", 3000, false);
        message = "Released" + (step ? " — " + step : "");
      }
      break;
    default:
      check(false, "Unknown action");
  }
  await q.rows(
    "UPDATE tracker_issues SET status=$2,assignee=$3,next_step=$4 WHERE id=$1",
    [id, status, assignee, step],
  );
  await event(q, id, by, "status", message);
  return { status, assignee };
}

async function classifyBatch(db: Database, member: Member, items: unknown) {
  check(Array.isArray(items) && items.length > 0 && items.length <= 1000,
    "Provide 1 to 1,000 issue updates");
  const patches = new Map<number, { revision: number; component?: string; bug_type?: string; severity?: number }>();
  for (const item of items) {
    check(item && typeof item === "object" && !Array.isArray(item), "Expected an issue update");
    const id = integer(item.id);
    check(!patches.has(id), "Duplicate issue ID: " + id);
    check(Object.keys(item).every((key) => ["id", "revision", "component", "bug_type", "severity"].includes(key)),
      "Unknown classification field for issue " + id);
    check(item.component !== undefined || item.bug_type !== undefined || item.severity !== undefined, "Missing classification for issue " + id);
    patches.set(id, {
      revision: integer(item.revision),
      component: item.component === undefined ? undefined : str(item.component, 120, false),
      bug_type: item.bug_type === undefined ? undefined : str(item.bug_type, 120, false),
      severity: item.severity === undefined ? undefined : integer(item.severity, 3, 0),
    });
  }
  return db.transaction(async (q) => {
    const rows = await q.rows(
      `SELECT id,revision,component,bug_type,severity FROM tracker_issues
       WHERE id IN (SELECT value::bigint FROM jsonb_array_elements_text($1::text::jsonb))
       ORDER BY id FOR UPDATE`, [JSON.stringify([...patches.keys()])]);
    if (rows.length !== patches.size) {
      const found = new Set(rows.map((r) => Number(r.id)));
      throw new RequestError(404, "Issue not found: " + [...patches.keys()].filter((id) => !found.has(id)).join(", "));
    }
    const conflicts = rows.filter((r) => patches.get(Number(r.id))!.revision !== Number(r.revision))
      .map((r) => Number(r.id));
    if (conflicts.length) throw new RequestError(409, "Issue revisions have changed", conflicts);

    const labels = ["Unrated", "Low", "Medium", "High"];
    let updated = 0;
    for (const row of rows) {
      const id = Number(row.id);
      const patch = patches.get(id)!;
      const component = patch.component ?? row.component;
      const bugType = patch.bug_type ?? row.bug_type;
      const severity = patch.severity ?? row.severity;
      const changes: string[] = [];
      if (component !== row.component) changes.push("Component: " + (row.component || "—") + " → " + (component || "—"));
      if (bugType !== row.bug_type) changes.push("Bug type: " + (row.bug_type || "—") + " → " + (bugType || "—"));
      if (severity !== row.severity) changes.push("Severity: " + labels[row.severity] + " → " + labels[severity]);
      if (!changes.length) continue;
      await q.rows("UPDATE tracker_issues SET component=$2,severity=$3,bug_type=$4 WHERE id=$1", [id, component, severity, bugType]);
      await event(q, id, member.name, "classified", changes.join("\n"));
      updated++;
    }
    return { updated, unchanged: rows.length - updated };
  });
}
function batchIds(input: unknown) {
  check(Array.isArray(input) && input.length > 0 && input.length <= 1000, "Select 1 to 1,000 issues");
  return [...new Set(input.map(id => integer(id)))].sort((a, b) => a - b);
}

// Cover the entire selection, including pages the browser isn't displaying.
// Maintainers always get the project-visible digest, never the internal counter.
async function selectionRows(q: Query, member: Member | Maintainer, ids: number[], lock: boolean) {
  const scoped = member.role === "maintainer";
  const source = " FROM tracker_issues WHERE id IN (SELECT value::bigint FROM jsonb_array_elements_text($1::text::jsonb))" +
    (scoped ? " AND guest_visible AND project=$2" : "") + " ORDER BY id";
  const args = scoped ? [JSON.stringify(ids), member.project] : [JSON.stringify(ids)];
  const unavailable = "Some selected issues are no longer available. Review your selection.";
  if (lock && scoped) {
    const locked = await q.rows("SELECT id" + source + " FOR UPDATE", args);
    check(locked.length === ids.length, unavailable, 404);
  }
  const rows = await q.rows("SELECT id," + (scoped ? projectRevision + " AS revision" : "revision") +
    source + (lock && !scoped ? " FOR UPDATE" : ""), args);
  check(rows.length === ids.length, unavailable, 404);
  return rows;
}

function selectionRevision(rows: Row[]) {
  return hash(JSON.stringify(rows.map(row => [String(row.id), row.revision])));
}

export async function previewBatch(q: Query, member: Member | Maintainer, input: unknown) {
  return { selectionRevision: selectionRevision(await selectionRows(q, member, batchIds(input), false)) };
}

export async function batch(db: Database, m: Member | Maintainer, d: Row) {
  if (m.role === "maintainer") {
    check((d.action === "setField" && d.field === "bug_type") || ["priority", "take", "question", "link", "assign"].includes(d.action), "Team access required", 403);
  } else if (d.action === "classify") return classifyBatch(db, m, d.items);
  const ids = batchIds(d.ids);
  check(
    ["iteration", "assign", "visibility", "setField", "priority", "reviewer", "take", "question", "link"].includes(d.action),
    "Unsupported bulk action",
  );
  return db.transaction(async (q) => {
    if (m.role === "maintainer") {
      const accounts = await q.rows("SELECT id FROM tracker_maintainers WHERE id=$1 AND project=$2 FOR SHARE", [m.id, m.project]);
      check(accounts.length, "Maintainer access has been revoked", 403);
    }
    if (d.selectionRevision !== undefined || d.revisions !== undefined) {
      const rows = await selectionRows(q, m, ids, true);
      if (d.revisions !== undefined) {
        check(d.revisions && typeof d.revisions === "object" && !Array.isArray(d.revisions),
          "Expected revisions by issue ID");
        const stale = rows.find(row => d.revisions[row.id] !== row.revision);
        if (stale) throw new RequestError(409, "Issue #" + stale.id +
          " changed or needs review. Nothing was saved. Reload the list and reselect the issue.");
      }
      if (d.selectionRevision !== undefined)
        check(selectionRevision(rows) === d.selectionRevision,
          "The selection or its issues changed. Nothing was saved. Review the issues and reopen Set field.", 409);
    }
    let update = d;
    if (d.action === "iteration" && d.newName) {
      const [row] = await q.rows(
        "INSERT INTO tracker_iterations(project,name) VALUES($1,$2) ON CONFLICT(project,name) DO UPDATE SET name=excluded.name RETURNING id",
        [str(d.project), str(d.newName, 120)],
      );
      update = { ...d, iteration: row.id };
    }
    let updated = 0;
    for (const id of ids) {
      const result = await change(q, m, id, update);
      // A no-op returns ok without adding a history event or advancing the revision.
      if (!result.ok) updated++;
    }
    const counts = { updated, unchanged: ids.length - updated };
    if (d.revisions === undefined) return counts;
    // Return our own writes while locks are held, including issues on other pages.
    const rows = await selectionRows(q, m, ids, false);
    return { ...counts, revisions: Object.fromEntries(rows.map(row => [row.id, row.revision])) };
  });
}
