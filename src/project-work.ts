import { check, integer, str, type Maintainer, type Member } from "./input.ts";
import type { Query, Row } from "./db.ts";
import { issueURL } from "./github.ts";

export const projectActions = new Set([
  "take",
  "question",
  "suggest",
  "link",
  "unlink",
  "submit",
  "return",
  "done",
  "duplicate",
  "reviewer",
]);

// Imported source IDs have no fixed width. Accept numeric IDs with or without #.
export function issueReference(value: unknown) {
  const key = str(value, Number.MAX_SAFE_INTEGER).toUpperCase();
  return /^#?\d+$/.test(key) ? key.replace(/^#/, "").replace(/^0+(?=\d)/, "") : key;
}

function githubLink(value: unknown) {
  const text = str(value, 500);
  const pull = /\/pull\/[1-9][0-9]*\/?$/.test(text);
  const result = issueURL(
    pull ? text.replace(/\/pull\/(\d+)\/?$/, "/issues/$1") : text,
  );
  check(/\/[1-9][0-9]*$/.test(result.url), "Invalid GitHub issue or PR number");
  return pull ? result.url.replace(/\/issues\/(\d+)$/, "/pull/$1") : result.url;
}

export async function projectAction(
  q: Query,
  actor: Maintainer | Member,
  issue: Row,
  data: Row,
) {
  const id = issue.id;
  const canVerify =
    actor.role === "owner" ||
    (actor.role === "agent" && issue.verifier === actor.name);
  if (["done", "return", "duplicate"].includes(data.action))
    check(canVerify, "Reviewer access required", 403);
  if (data.action === "reviewer")
    check(actor.role === "owner", "Owner access required", 403);
  if (!["link", "unlink"].includes(data.action))
    check(!issue.withdrawn && issue.status !== "done", "Issue is closed", 409);
  switch (data.action) {
    case "link":
    case "unlink": {
      const url = githubLink(data.url);
      if (data.action === "unlink") {
        const rows = await q.rows(
          "DELETE FROM tracker_issue_links WHERE issue_id=$1 AND url=$2 RETURNING url",
          [id, url],
        );
        return rows.length ? "Removed GitHub link: " + url : null;
      }
      const note = str(data.note ?? "", 500, false);
      const rows = await q.rows(
        "INSERT INTO tracker_issue_links(issue_id,url,note) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING url",
        [id, url, note],
      );
      if (rows.length) return "Linked " + url + (note ? " — " + note : "");
      if (!note) return null;
      const updated = await q.rows(
        "UPDATE tracker_issue_links SET note=$3 WHERE issue_id=$1 AND url=$2 AND note<>$3 RETURNING url",
        [id, url, note],
      );
      return updated.length ? "Updated note for " + url + " — " + note : null;
    }
    case "suggest":
      return "Suggested correction: " + str(data.note, 3000);
    case "question":
    case "take": {
      check(
        issue.project_state !== "review",
        "Return the submitted fix before changing its state",
        409,
      );
      const question = data.action === "question";
      if (!question && issue.project_state === "active" && issue.project_contact === actor.name) return null;
      const note = question ? str(data.note, 3000) : "";
      await q.rows(
        "UPDATE tracker_issues SET project_state=$2,project_contact=$3 WHERE id=$1",
        [id, question ? "question" : "active", actor.name],
      );
      return question
        ? "Information requested: " + note
        : "Taken up by the project";
    }
    case "reviewer": {
      const who = str(data.name ?? "", 100, false);
      if (issue.verifier === who) return null;
      await q.rows("UPDATE tracker_issues SET verifier=$2 WHERE id=$1", [
        id,
        who,
      ]);
      return who ? "Assigned reviewer: " + who : "Reviewer assignment removed";
    }
    case "submit": {
      const revision = str(data.fix_revision, 250),
        note = str(data.note, 3000);
      const url = data.url ? githubLink(data.url) : "";
      if (url)
        await q.rows(
          "INSERT INTO tracker_issue_links(issue_id,url,note) VALUES($1,$2,'') ON CONFLICT DO NOTHING",
          [id, url],
        );
      await q.rows(
        "UPDATE tracker_issues SET project_state='review',project_contact=CASE WHEN project_state='' THEN '' ELSE project_contact END,fix_revision=$2,submission=submission+1 WHERE id=$1",
        [id, revision],
      );
      return (
        "Submitted " +
        revision +
        (url ? " (" + url + ")" : "") +
        " for verification: " +
        note
      );
    }
    case "duplicate": {
      const target = issueReference(String(data.target ?? ""));
      const [canonical] = await q.rows(
        "SELECT id,source_id FROM tracker_issues WHERE (source_id=$1 OR id::text=$1) AND project=$2 AND resolution<>'duplicate' AND (NOT $3::boolean OR guest_visible)",
        [target, issue.project, issue.guest_visible],
      );
      check(
        !canonical || String(canonical.id) !== String(id),
        "Choose a different issue",
      );
      check(canonical, "Related issue not found", 404);
      const reason = str(data.note, 3000);
      await q.rows(
        "UPDATE tracker_issues SET resolution='duplicate',status='done',project_state='',project_contact='',fix_revision='',next_step='' WHERE id=$1",
        [id],
      );
      return "Closed as duplicate of " + canonical.source_id + ": " + reason;
    }
    case "return":
    case "done": {
      check(
        issue.project_state === "review" &&
          integer(data.submission) === issue.submission,
        "The proposed fix has changed. Refresh the issue before reviewing.",
        409,
      );
      const note = str(data.note, 3000);
      if (data.action === "return") {
        await q.rows(
          "UPDATE tracker_issues SET project_state='returned' WHERE id=$1",
          [id],
        );
        return "Returned " + issue.fix_revision + " for further work: " + note;
      }
      check(
        str(data.fix_revision, 250) === issue.fix_revision,
        "The verified revision differs from the submitted revision",
        409,
      );
      await q.rows(
        "UPDATE tracker_issues SET status='done',resolution='verified',project_state='verified',next_step='' WHERE id=$1",
        [id],
      );
      return "Verified " + issue.fix_revision + " and closed: " + note;
    }
    default:
      throw new Error("Unknown project action");
  }
}
