import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { readFile } from "node:fs/promises";
import { authService, cookie } from "./auth.ts";
import { statistics, type Statistics } from "./statistics.ts";
import { queryCache, type EncodeQuery } from "./query-cache.ts";
import { type Database, type Row } from "./db.ts";
import {
  batch,
  previewBatch,
  changeWithRevision,
  createIssue,
  detail,
  event,
  listIssues,
  resolveSelection,
  listFieldValues,
} from "./issues.ts";
import {
  attachSnapshot,
  fetchSnapshot,
  issueURL,
  InaccessibleIssue,
} from "./github.ts";
import {
  check,
  projectScoped,
  hash,
  integer,
  RequestError,
  secret,
  str,
  type Viewer,
} from "./input.ts";
import { authenticateMachine, type Machines } from "./machine.ts";
import { backlog, indexCoverage, model, saveVectors, similar } from "./search.ts";

async function rawBody(req: IncomingMessage) {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    check(size <= 8 * 1024 * 1024, "Request is too large", 413);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
function body(req: IncomingMessage, raw: Buffer): Row {
  check(
    req.headers["content-type"]?.split(";")[0] === "application/json",
    "Expected JSON",
    415,
  );
  let data;
  try {
    data = JSON.parse(raw.toString());
  } catch {
    throw new RequestError(400, "Invalid JSON");
  }
  check(
    data && typeof data === "object" && !Array.isArray(data),
    "Expected a JSON object",
  );
  return data;
}
export type Config = {
  origin: string;
  apiOrigin?: string;
  owner: string;
  bootstrap: string;
  machines?: Machines;
  encodeQuery?: EncodeQuery;
  stats?: Statistics;
};
const htmlAsset = { file: "index.html", mime: "text/html; charset=utf-8" };
const staticAssets = new Map([
  ["/app.js", { file: "app.js", mime: "text/javascript; charset=utf-8" }],
  ["/style.css", { file: "style.css", mime: "text/css; charset=utf-8" }],
  ["/fixerboard.png", { file: "fixerboard.png", mime: "image/png" }],
]);

export function server(db: Database, config: Config) {
  const stats = config.stats ?? statistics(db);
  const cache = config.encodeQuery ? queryCache(config.encodeQuery) : null;
  function search(res: ServerResponse, viewer: Viewer, params: URLSearchParams, ids?: number[]) {
    if (!params.get("q")?.trim()) return listIssues(db, viewer, params, ids);
    const controller = new AbortController();
    const cancel = () => controller.abort();
    res.once("close", cancel);
    if (res.destroyed) cancel();
    return stats.search(params.get("mode") || "text", (q, t) =>
      listIssues(q, viewer, params, ids, cache ? term => cache.get(viewer, term, t, controller.signal) : undefined),
      ids ? "selection" : "issues", controller.signal).finally(() => res.off("close", cancel));
  }
  const agentOrigin = config.apiOrigin ?? config.origin;
  const auth = authService(db, config.origin, config.owner, config.bootstrap);
  const apiBase = "/api/";
  return createServer(async (req, res) => {
    function send(data: unknown, code = 200) {
      res.writeHead(code, {
        "Content-Type": "application/json; charset=utf-8",
      });
      res.end(JSON.stringify(data));
    }
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'",
    );
    try {
      const url = new URL(req.url || "/", config.origin);
      const agentOnly = url.pathname.startsWith("/agent/api/");
      const path = agentOnly ? url.pathname.slice(6) : url.pathname;
      const get = req.method === "GET",
        post = req.method === "POST";
      check(get || post, "Method not allowed", 405);
      check(
        req.headers.host === new URL(agentOnly ? agentOrigin : config.origin).host,
        "Invalid Host header",
        403,
      );
      if (!agentOnly) {
        if (post)
          check(
            req.headers.origin === config.origin,
            "Invalid origin",
            403,
          );
      }
      if (!agentOnly && get) {
        const staticAsset = staticAssets.get(path);
        const shell =
          ["/", "/access", "/share", "/invite", "/statistics"].includes(path) ||
          /^\/(issues|iterations)\/\d+$/.test(path);
        const asset = staticAsset ?? (shell ? htmlAsset : undefined);
        if (asset) {
          const content = await readFile(
            new URL("../public/" + asset.file, import.meta.url),
          );
          res.writeHead(200, { "Content-Type": asset.mime });
          res.end(content);
          return;
        }
      }
      check(path.startsWith(apiBase), "Not found", 404);
      const raw = await rawBody(req);
      let v: Viewer | null;
      if (agentOnly) {
        v = await authenticateMachine(
          db,
          config.machines ?? {},
          agentOrigin,
          req.method!,
          req.url!,
          req.headers,
          raw,
        );
      } else v = await auth.viewer(req, res);
      if (!agentOnly && path.startsWith("/api/auth/") && post) {
        const d = body(req, raw);
        if (path === "/api/auth/logout") {
          await auth.logout(req, res);
          return send({ ok: true });
        }
        const m = /^\/api\/auth\/(login|register)\/(begin|finish)$/.exec(path);
        check(m, "Not found", 404);
        return send(
          m[2] === "begin"
            ? await auth.begin(m[1], d, res, v)
            : await auth.finish(m[1], d, req, res, v),
        );
      }
      if (!agentOnly && post && path === "/api/redeem") {
        const token = str(body(req, raw).token, 128);
        const [share] = await db.rows(
          "SELECT project FROM tracker_shares WHERE digest=$1",
          [hash(token)],
        );
        check(share, "Share link is invalid or revoked", 404);
        auth.write(res, "guest", token, 34560000);
        return send({ project: share.project });
      }
      check(v, "Sign in required", 401);
      if (path === "/api/statistics" && get) {
        check(v.role === "owner" || v.role === "agent", "Team access required", 403);
        return send({ ...await stats.report(url.searchParams.get("range") ?? "24h",
          integer(url.searchParams.get("offset") ?? 0, 2147483647, 0), url.searchParams.get("snapshot")), cache: cache?.info() ?? null });
      }
      if (path === "/api/me" && get) return send(config.encodeQuery ? { ...v, semanticSearch: true } : v);
      if (path === "/api/search/coverage" && get && config.encodeQuery) return send(await indexCoverage(db, v));
      if (path === "/api/projects" && get)
        return send(
          projectScoped(v)
            ? [{ name: v.project }]
            : await db.rows("SELECT name, ARRAY(SELECT prefix FROM tracker_report_prefixes WHERE project=name ORDER BY prefix) AS prefixes FROM tracker_projects ORDER BY name"),
        );
      if (get && (path === "/api/components" || path === "/api/bug-types"))
        return send(await listFieldValues(db, v, path === "/api/components" ? "component" : "bug_type", url.searchParams.get("group") === "project"));
      if (path === "/api/issues" && get)
        return send(await search(res, v, url.searchParams));
      const match = /^\/api\/issues\/(\d+)$/.exec(path);
      if (match && get) return send(await detail(db, v, integer(match[1])));
      const file = /^\/api\/files\/(\d+)$/.exec(path);
      if (file && get) {
        const guest = projectScoped(v);
        const [f] = await db.rows(
          "SELECT f.name,encode(f.content,'base64') AS content FROM tracker_files f JOIN tracker_events e ON e.id=f.event_id JOIN tracker_issues i ON i.id=e.issue_id WHERE f.event_id=$1" +
            (guest
              ? " AND e.guest_visible AND i.guest_visible AND i.project=$2"
              : ""),
          projectScoped(v)
            ? [integer(file[1]), v.project]
            : [integer(file[1])],
        );
        check(f, "Attachment not found", 404);
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Disposition":
            "attachment; filename*=UTF-8''" +
            encodeURIComponent(f.name).replaceAll("'", "%27"),
        });
        return res.end(Buffer.from(f.content, "base64"));
      }
      if (path === "/api/issues/resolve" && post)
        return send(await resolveSelection(db, v, body(req, raw).references));
      if (path === "/api/issues/selected" && post) {
        const { ids } = body(req, raw);
        check(Array.isArray(ids), "Expected selected issue IDs");
        return send(await search(res, v, url.searchParams, ids.map((id: unknown) => integer(id))));
      }
      if (path === "/api/batch/preview" && post) {
        check(v.role !== "guest", "Read-only access", 403);
        return send(await previewBatch(db, v, body(req, raw).ids));
      }
      if (path === "/api/batch" && post) {
        check(v.role !== "guest", "Read-only access", 403);
        return send(await batch(db, v, body(req, raw)));
      }
      if (match && post && v.role === "maintainer") {
        const actor = v;
        const data = body(req, raw);
        return send(
          await db.transaction(async (q) => {
            const account = await q.rows(
              "SELECT id FROM tracker_maintainers WHERE id=$1 FOR SHARE",
              [actor.id],
            );
            check(account.length, "Maintainer access has been revoked", 403);
            return changeWithRevision(q, actor, integer(match[1]), data);
          }),
        );
      }
      check(!projectScoped(v), "Read-only access", 403);
      const member = v;
      if (path === "/api/iterations" && get)
        return send(
          await db.rows("SELECT * FROM tracker_iterations ORDER BY id DESC"),
        );
      if (path === "/api/people" && get)
        return send(
          await db.rows(
            "SELECT assignee,status,count(*) AS count FROM tracker_issues WHERE assignee IS NOT NULL AND status IN ('active','deferred') GROUP BY assignee,status ORDER BY assignee,status",
          ),
        );
      if (path === "/api/maintainers" && get && v.role === "owner")
        return send(await db.rows("SELECT id,name,project,expires_at,invite_digest IS NULL AS registered FROM tracker_maintainers ORDER BY project,name"));
      if (path === "/api/devices" && get && v.role === "owner")
        return send(
          await db.rows(
            "SELECT id,label,created_at,(digest=$1) AS current FROM tracker_sessions ORDER BY created_at DESC",
            [hash(cookie(req, auth.key("session")))],
          ),
        );
      if (path === "/api/shares" && get && v.role === "owner")
        return send(
          await db.rows(
            "SELECT id,project,label,created_at FROM tracker_shares ORDER BY id",
          ),
        );
      if (path === "/api/embeddings" && get && agentOnly) {
        const documents = await backlog(db);
        if (documents.length) stats.beginIndex();
        else stats.endIndex();
        return send({ model, documents });
      }
      check(post, "Not found", 404);
      const d = body(req, raw);
      if (path === "/api/embeddings" && agentOnly) {
        check(d.model === model, "Embedding model does not match");
        const result = await db.transaction((q) => saveVectors(q, d.items)).catch(error => {
          stats.indexError();
          throw error;
        });
        stats.indexed(result.updated);
        return send(result);
      }
      if (path === "/api/similar") {
        if (d.embedding !== undefined)
          check(d.model === model, "Embedding model does not match");
        return send(
          await stats.search(d.embedding === undefined ? "text" : "combined",
            q => similar(q, str(d.project), str(d.query, 2000), d.embedding), "similar"),
        );
      }
      if (path === "/api/issues")
        return send(
          await db.transaction((q) => createIssue(q, member, d)),
          201,
        );
      if (path === "/api/github") {
        const { url: canonical } = issueURL(d.url);
        const project = str(d.project);
        const requested = d.issue ? integer(d.issue) : null;
        // Compare the row versions on either side of the network request.
        // Never hold a database lock while waiting for GitHub.
        const lookup = `SELECT s.issue_id AS id, s.payload->>'state' AS state, s.xmin::text AS version
          FROM tracker_snapshots s JOIN tracker_issues i ON i.id=s.issue_id
          WHERE i.project=$1 AND s.url=$2 AND ($3::bigint IS NULL OR i.id=$3)
          ORDER BY i.id LIMIT 1`;
        const args = [project, canonical, requested];
        const reusable = (state: string) => !d.refresh && (d.mode === "link" || state !== "link");
        const [existing] = await db.rows(lookup, args);
        if (existing && reusable(existing.state)) return send({ id: existing.id });
        // Credentials for private repositories are available only to the owner.

        const snap =
          d.mode === "link"
            ? {
                url: canonical,
                publicly_readable: false,
                payload: {
                  title: canonical,
                  body: "",
                  state: "link",
                  labels: [],
                  comments: [],
                  actor: undefined,
                },
              }
            : await fetchSnapshot(canonical, member.role === "owner").catch(
                async (error) => {
                  if (error instanceof InaccessibleIssue && d.refresh) {
                    await db.rows(
                      "UPDATE tracker_snapshots SET guest_visible=false, publicly_readable=false WHERE url=$1 AND issue_id IN (SELECT id FROM tracker_issues WHERE project=$2)",
                      [canonical, project],
                    );
                  }
                  throw error;
                },
              );
        return send(
          await db.transaction(async (q) => {
            const [locked] = await q.rows(
              "SELECT name FROM tracker_projects WHERE name=$1 FOR UPDATE",
              [project],
            );
            check(locked, "Project not found", 404);
            const [cached] = await q.rows(lookup + " FOR UPDATE OF s", args);
            if (cached && reusable(cached.state)) return { id: cached.id };
            check(cached?.id === existing?.id && cached?.version === existing?.version,
              "This GitHub copy changed during refresh. Review the latest copy.", 409);
            const id = requested ?? cached?.id ?? (await createIssue(q, member, {
              project,
              title: snap.payload.title,
              description: canonical,
            })).id;
            check(
              (
                await q.rows(
                  "SELECT id FROM tracker_issues WHERE id=$1 AND project=$2",
                  [id, project],
                )
              ).length,
              "Issue not found",
              404,
            );
            await attachSnapshot(q, id, member, snap);
            return { id };
          }),
        );
      }
      if (match) {
        const id = integer(match[1]);
        if (d.action === "attachment") {
          const filename = str(d.filename, 180);
          const encoded = str(d.content, 7100000);
          check(
            /^[A-Za-z0-9+/]+={0,2}$/.test(encoded) &&
              Buffer.from(encoded, "base64").length <= 5 * 1024 * 1024,
            "Maximum file size is 5 MiB",
          );
          return send(
            await db.transaction(async (q) => {
              check(
                (
                  await q.rows(
                    "SELECT id FROM tracker_issues WHERE id=$1 FOR UPDATE",
                    [id],
                  )
                ).length,
                "Issue not found",
                404,
              );
              const eid = await event(
                q,
                id,
                member.name,
                "file",
                filename,
                d.visible === undefined || d.visible === true,
              );
              await q.rows(
                "INSERT INTO tracker_files VALUES($1,$2,decode($3,'base64'))",
                [eid, filename, encoded],
              );
              return { id: eid };
            }),
          );
        }
        if (d.action === "snapshotVisibility") {
          check(
            member.role === "owner" && typeof d.visible === "boolean",
            "Owner access required",
            403,
          );
          return send(
            await db.transaction(async (q) => {
              check(
                (
                  await q.rows(
                    "UPDATE tracker_snapshots SET guest_visible=$3 WHERE id=$1 AND issue_id=$2 AND (NOT $3 OR publicly_readable) RETURNING id",
                    [integer(d.snapshot), id, d.visible],
                  )
                ).length,
                "Copy not found",
                404,
              );
              await event(
                q,
                id,
                member.name,
                "visibility",
                d.visible
                  ? "GitHub copy shared with guests"
                  : "GitHub copy hidden from guests",
              );
              return { ok: true };
            }),
          );
        }
        return send(await db.transaction(q => changeWithRevision(q, member, id, d)));
      }
      if (path === "/api/iterations") {
        const project = str(d.project),
          name = str(d.name, 120);
        check(
          (
            await db.rows("SELECT name FROM tracker_projects WHERE name=$1", [
              project,
            ])
          ).length,
          "Project not found",
          404,
        );
        const [i] = await db.rows(
          "INSERT INTO tracker_iterations(project,name) VALUES($1,$2) ON CONFLICT(project,name) DO UPDATE SET name=excluded.name RETURNING *",
          [project, name],
        );
        return send(i, 201);
      }
      check(member.role === "owner", "Owner access required", 403);
      if (path === "/api/projects") {
        const name = str(d.name, 120);
        const prefix = str(d.prefix ?? "", 120, false).toUpperCase();
        check(!prefix || (/^[A-Z][A-Z0-9]*$/.test(prefix) && prefix !== "FB"),
          "Use a report prefix starting with a letter, followed by letters or digits. FB is reserved.");
        await db.transaction(async (q) => {
          await q.rows("INSERT INTO tracker_projects(name) VALUES($1) ON CONFLICT DO NOTHING", [name]);
          if (prefix) {
            await q.rows("INSERT INTO tracker_report_prefixes(prefix, project) VALUES($1,$2) ON CONFLICT DO NOTHING", [prefix, name]);
            const [mapping] = await q.rows("SELECT project FROM tracker_report_prefixes WHERE prefix=$1", [prefix]);
            check(mapping?.project === name, "This report prefix belongs to another project", 409);
          }
        });
        return send({ ok: true });
      }
      if (path === "/api/maintainers") {
        if (d.revoke) {
          await db.rows("DELETE FROM tracker_maintainers WHERE id=$1", [
            integer(d.revoke),
          ]);
          return send({ ok: true });
        }
        const project = str(d.project),
          name = str(d.name, 100),
          token = secret();
        check(
          (
            await db.rows("SELECT name FROM tracker_projects WHERE name=$1", [
              project,
            ])
          ).length,
          "Project not found",
          404,
        );
        const [account] = await db.rows(
          "INSERT INTO tracker_maintainers(project,name,invite_digest) VALUES($1,$2,$3) ON CONFLICT(project,name) DO NOTHING RETURNING id",
          [project, name, hash(token)],
        );
        check(
          account,
          "This project already has an invitation or account for this name",
          409,
        );
        return send(
          { id: account.id, url: config.origin + "/invite#" + token },
          201,
        );
      }
      if (path === "/api/shares") {
        if (d.revoke) {
          await db.rows("DELETE FROM tracker_shares WHERE id=$1", [
            integer(d.revoke),
          ]);
          return send({ ok: true });
        }
        const token = secret(),
          project = str(d.project);
        check(
          (
            await db.rows("SELECT name FROM tracker_projects WHERE name=$1", [
              project,
            ])
          ).length,
          "Project not found",
          404,
        );
        const [s] = await db.rows(
          "INSERT INTO tracker_shares(project,label,digest) VALUES($1,$2,$3) RETURNING id",
          [project, str(d.label, 120), hash(token)],
        );
        return send({ id: s.id, url: config.origin + "/share#" + token }, 201);
      }
      if (path === "/api/devices") {
        await db.rows("DELETE FROM tracker_sessions WHERE id=$1", [
          integer(d.revoke),
        ]);
        return send({ ok: true });
      }
      throw new RequestError(404, "Not found");
    } catch (e) {
      if (res.destroyed) return;
      if (!(e instanceof RequestError))
        console.error("FixerBoard:", e instanceof Error ? e.name : "error");
      send(
        {
          ...(e instanceof RequestError && e.conflicts ? { conflicts: e.conflicts } : {}),
          error:
            e instanceof RequestError ? e.message : "Could not process the request",
        },
        e instanceof RequestError ? e.status : 500,
      );
    }
  });
}
