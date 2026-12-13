import type { Query, Row } from "./db.ts";
import { check, integer, projectScoped, str, type Member, type Viewer } from "./input.ts";

// A label on an issue is valid even before anyone writes its definition.
// Project readers see only labels and counts from their shared issues.
export async function bugTypeDictionary(q: Query, viewer: Viewer, project?: string | null) {
  const scoped = projectScoped(viewer);
  const filter = scoped ? viewer.project : project;
  if (scoped && project && project !== viewer.project) return [];
  return q.rows(`
    WITH usage_counts AS (
      SELECT project, bug_type, count(*)::integer AS issues
      FROM tracker_issues
      WHERE bug_type <> '' ${scoped ? "AND guest_visible" : ""}
        ${filter ? "AND project=$1" : ""}
      GROUP BY project, bug_type
    )
    SELECT project, bug_type, coalesce(issues, 0) AS issues,
      coalesce(code, '') AS code, coalesce(category, '') AS category,
      coalesce(description, '') AS description, coalesce(example, '') AS example,
      coalesce(distinction, '') AS distinction
      ${scoped ? "" : ", coalesce(revision, 0) AS revision, updated_by, updated_at"}
    FROM usage_counts ${scoped ? "LEFT" : "FULL"} JOIN tracker_bug_types USING (project, bug_type)
    ${filter ? "WHERE project=$1" : ""}
    ORDER BY project, category, code, bug_type`, filter ? [filter] : []);
}

export async function saveBugType(q: Query, member: Member, d: Row) {
  check(Object.keys(d).every(k => ["project", "bug_type", "code", "category", "description", "example", "distinction", "revision"].includes(k)),
    "Unknown bug type field");
  const project = str(d.project, 120);
  const name = str(d.bug_type, 120);
  check(!/[\r\n]/.test(name), "Use one line for the bug type");
  const revision = integer(d.revision, 2147483646, 0);
  const description = str(d.description, 4000);
  const example = d.example === undefined ? null : str(d.example, 2000, false);
  const distinction = d.distinction === undefined ? null : str(d.distinction, 2000, false);
  const code = d.code === undefined ? null : str(d.code, 32, false);
  const category = d.category === undefined ? null : str(d.category, 120, false);
  check(!/[\r\n]/.test((code ?? "") + (category ?? "")), "Use one line for the code and group");
  const values = [project, name, description, example, distinction, member.name, code, category];
  const returning = " RETURNING project,bug_type,code,category,description,example,distinction,revision,updated_at,updated_by";
  function conflict(error: unknown): never {
    check((error as { code?: string }).code !== "23505", "This code is already in use in this project.", 409);
    throw error;
  }
  let rows: Row[];
  if (revision === 0) {
    check((await q.rows("SELECT 1 FROM tracker_projects WHERE name=$1", [project])).length, "Project not found", 404);
    rows = await q.rows(`INSERT INTO tracker_bug_types(project,bug_type,description,example,distinction,updated_by,code,category)
      VALUES ($1,$2,$3,coalesce($4,''),coalesce($5,''),$6,coalesce($7,''),coalesce($8,''))
      ON CONFLICT (project,bug_type) DO NOTHING` + returning, values).catch(conflict);
  } else {
    rows = await q.rows(`UPDATE tracker_bug_types SET description=$3,
        example=coalesce($4,example), distinction=coalesce($5,distinction),
        updated_by=$6, code=coalesce($7,code), category=coalesce($8,category), updated_at=now(), revision=revision+1
      WHERE project=$1 AND bug_type=$2 AND revision=$9` + returning, [...values, revision]).catch(conflict);
  }
  check(rows.length, "Bug type changed. Read the latest definition before saving again.", 409);
  return rows[0];
}
