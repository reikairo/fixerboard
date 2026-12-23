import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, randomBytes } from "node:crypto";
import { openDatabase, migrate } from "../src/db.ts";
import { bugTypeDictionary, saveBugType } from "../src/bug-types.ts";
import { parseReport } from "../src/catalog.ts";
import {
  change,
  changeWithRevision,
  createIssue,
  batch,
  detail,
  listIssues,
  listProjects,
  previewBatch,
  listFieldValues,
  resolveSelection,
} from "../src/issues.ts";
import { backlog, indexCoverage, model, pruneVectors, saveVectors, similar } from "../src/search.ts";
import { signedMessage, authenticateMachine } from "../src/machine.ts";
import { fetchSnapshot, attachSnapshot } from "../src/github.ts";

let db;
const owner = { role: "owner", name: "Operator" },
  one = { role: "agent", name: "Alpha" },
  two = { role: "agent", name: "Beta" };
const project = "Workbench",
  guest = { role: "guest", project };
const create = (title, projectName = project) =>
  db.transaction((q) =>
    createIssue(q, one, {
      project: projectName,
      title,
      description: title + " details",
      component: "Renderer",
    }),
  );
const act = (who, id, action, fields = {}) =>
  db.transaction((q) => change(q, who, id, { action, ...fields }));
before(async () => {
  if (!process.env.FIXERBOARD_TEST_DATABASE_URL)
    delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = process.env.FIXERBOARD_TEST_DATABASE_URL;
  process.env.FIXERBOARD_LOCAL_DB = "memory://";
  db = await openDatabase();
  await migrate(db);
  await db.rows("INSERT INTO tracker_projects(name) VALUES($1)", [project]);
});
after(async () => {
  await db?.close();
});

test("project dictionaries preserve labels, count visible issues and protect concurrent edits", async () => {
  const project = "Type reference";
  const other = "Other reference";
  await db.rows("INSERT INTO tracker_projects(name) VALUES($1),($2)", [project, other]);
  const entry = { project, bug_type: "Slowdown", revision: 0, description: "Slower than expected.",
    category: "Performance", code: "S1", example: "Long export", distinction: "Still progresses" };
  const a = await create("Export", project);
  const b = await create("Private export", project);
  await db.rows("UPDATE tracker_issues SET bug_type='Slowdown', guest_visible=(id=$1) WHERE project=$2", [a.id,project]);
  const [label] = await bugTypeDictionary(db, one, project);
  assert.equal(label.issues, 2);
  assert.equal(label.revision, 0);
  const saved = await saveBugType(db, one, entry);
  assert.equal(saved.revision, 1);
  await assert.rejects(saveBugType(db, two, entry), {status:409});
  await assert.rejects(saveBugType(db, two, {...entry, bug_type:"Other", code:"s1"}), {status:409});
  await saveBugType(db, two, {...entry, project:other, description:"Other meaning"});
  const edits = await Promise.allSettled(["First","Second"].map(description =>
    saveBugType(db, two, {project, bug_type: entry.bug_type, revision:1, description})));
  assert.equal(edits.filter(e => e.status === "fulfilled").length, 1);
  assert.equal(edits.find(e => e.status === "rejected").reason.status, 409);
  const [edited] = await bugTypeDictionary(db, owner, project);
  assert.equal(edited.revision, 2);
  assert.equal(edited.updated_by, two.name);
  assert.equal(edited.code, entry.code);
  assert.equal(edited.distinction, entry.distinction);
  await saveBugType(db, one, {...entry, code:"", bug_type:"Unused"});
  await migrate(db);
  assert((await listFieldValues(db, one, "bug_type", true)).some(r => r.project === project && r.bug_type === "Unused"));
  for (const role of ["guest","maintainer"]) {
    const viewer = {role,project};
    const rows = await bugTypeDictionary(db, viewer);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].issues, 1);
    assert.equal(rows[0].description, edited.description);
    assert(!("updated_by" in rows[0]));
    assert.deepEqual(await bugTypeDictionary(db, viewer, other), []);
    assert.deepEqual(await listFieldValues(db, viewer, "bug_type", false), ["Slowdown"]);
  }
  await db.rows("UPDATE tracker_issues SET bug_type='' WHERE id=$1", [a.id]);
  assert.deepEqual(await bugTypeDictionary(db, {role:"guest",project}), []);
  await db.rows("UPDATE tracker_issues SET bug_type='' WHERE id=$1", [b.id]);
  assert((await bugTypeDictionary(db, owner, project)).every(r => r.issues === 0));
  for (const change of [{revision:undefined},{description:" "},{example:42},{bug_type:"a".repeat(121)},{actor:"Beta"}])
    await assert.rejects(saveBugType(db, one, {...entry,...change}), {status:400});
  await assert.rejects(saveBugType(db, one, {...entry,project:"Missing project"}), {status:404});
});

test("simultaneous claims give one assignee, preserved when deferred and resumed", async () => {
  const { id } = await create("Rendering");
  const attempts = await Promise.allSettled([
    act(one, id, "claim"),
    act(two, id, "claim"),
  ]);
  assert.equal(attempts.filter((a) => a.status === "fulfilled").length, 1);
  assert.equal(
    attempts.find((a) => a.status === "rejected").reason.status,
    409,
  );
  const who = attempts[0].status === "fulfilled" ? one : two;
  await act(who, id, "defer", { note: "Compare saved frame" });
  const mine = await listIssues(
    db,
    who,
    new URLSearchParams({ assignee: who.name, status: "deferred" }),
  );
  assert.equal(String(mine.rows[0].id), String(id));
  assert.equal(mine.rows[0].next_step, "Compare saved frame");
  await act(who, id, "claim");
  const result = await detail(db, who, id);
  assert.equal(result.issue.status, "active");
  assert.equal(result.history.length, 4);
  await assert.rejects(
    act(who, id, "comment", { revision: 1, body: "stale" }),
    { status: 409 },
  );
});

test("batch assignment is atomic, and private comments are absent from guest search and history", async () => {
  const { id } = await create("Window");
  await assert.rejects(
    batch(db, owner, {
      ids: [id, 2147483647],
      action: "assign",
      assignee: "Operator",
    }),
    { status: 404 },
  );
  assert.equal((await detail(db, owner, id)).issue.assignee, null);
  await act(one, id, "comment", { body: "internal-words", visible: false });
  await act(one, id, "comment", { body: "shared-words" });
  assert.equal((await detail(db, guest, id)).issue.title, "Window");
  await act(owner, id, "visibility", { visible: false });
  await migrate(db);
  await assert.rejects(detail(db, guest, id), { status: 404 });
  await act(owner, id, "visibility", { visible: true });
  const found = await detail(db, guest, id);
  assert.deepEqual(
    found.history.map((e) => e.body),
    ["shared-words"],
  );
  assert(!Object.hasOwn(found.issue, "revision"));
  for (const [q, total] of [
    ["internal-words", 0],
    ["shared-words", 1],
    ["Renderer", 1],
  ]) {
    assert.equal(
      (await listIssues(db, guest, new URLSearchParams({ q }), [id])).total,
      total,
    );
  }
});

test("pgvector converts the query once for issue lists and similarity search", async () => {
  const embedding = [1, ...Array(2559).fill(0)];
  const seen = [];
  const query = {
    async rows(sql, args, stage) {
      if (stage === "vectorSupport") return [{ available: true }];
      if (stage === "rankedPage" || stage === "nearest") {
        const param = args.findIndex(arg => typeof arg === "string" && arg.startsWith("{")) + 1;
        assert(param > 0);
        assert(sql.includes(`v.embedding::vector <=> (SELECT ($${param}::text::real[])::vector)`));
        seen.push(stage);
      }
      return [];
    },
  };
  await listIssues(query, guest, new URLSearchParams({ mode: "combined", q: "sample" }),
    [1], async () => embedding);
  await similar(query, project, "sample", embedding);
  assert.deepEqual(seen, ["rankedPage", "nearest"]);
});

test("each overlapping fragment contributes new text and obsolete tails are pruned", async () => {
  const name = "Overlap boundaries";
  await db.rows("INSERT INTO tracker_projects(name) VALUES($1)", [name]);
  const { id } = await create("T", name);
  const key = "i:" + id + ":";
  for (const length of [850, 851, 970, 1000, 1001, 1701, 1850, 1851]) {
    const body = "T\n" + "字".repeat(length - 3) + ".";
    await act(one, id, "setField", { field: "description", value: body.slice(2) });
    const docs = (await backlog(db)).filter(d => d.key.startsWith(key))
      .sort((a, b) => Number(a.key.slice(key.length)) - Number(b.key.slice(key.length)));
    assert.equal(docs.length, 1 + Math.max(0, Math.ceil((length - 1000) / 850)));
    assert.equal(docs.map((d, i) => d.body.slice(i ? 150 : 0)).join(""), body);
    for (const [i, d] of docs.entries()) assert.equal(d.key, key + (1 + 850 * i));
  }
  await act(one, id, "setField", { field: "description", value: "a".repeat(848) + "." });
  const first = (await backlog(db)).find(d => d.key === key + "1");
  const embedding = [1, ...Array(2559).fill(0)];
  await saveVectors(db, [{ ...first, windows: [embedding] }]);
  await db.rows("INSERT INTO tracker_vectors VALUES($1,$2,md5('.'),$3::text::real[])",
    [key + "851", model, "{" + embedding.join(",") + "}"]);
  await pruneVectors(db);
  assert.deepEqual((await db.rows("SELECT doc_key FROM tracker_vectors WHERE doc_key LIKE $1", [key + "%"]))
    .map(row => row.doc_key), [key + "1"]);
  assert.equal((await backlog(db)).some(d => d.key.startsWith(key)), false);
});

test("long fragments keep the legacy first window until every window is ready", async () => {
  const name = "Diagnostic logs";
  await db.rows("INSERT INTO tracker_projects(name) VALUES($1)", [name]);
  const { id } = await db.transaction(q => createIssue(q, one, {
    project: name, title: "Log", description: "a".repeat(1200),
  }));
  const prefix = "i:" + id + ":";
  const pending = async () => (await backlog(db)).filter(doc => doc.key.startsWith(prefix));
  const [doc, tail] = await pending();
  const first = [1, ...Array(2559).fill(0)], second = [0, 1, ...Array(2558).fill(0)];
  assert.match(doc.digest, /^w2:/);
  const before = await indexCoverage(db, owner);
  await db.rows("INSERT INTO tracker_vectors VALUES($1,$2,md5($3),$4::text::real[])",
    [doc.key, model, doc.body, "{" + first.join(",") + "}"]);
  assert.deepEqual(await indexCoverage(db, owner), before);
  assert.equal((await pending())[0].reuse, true);
  assert.equal((await similar(db, name, "unknown", first))[0].id, String(id));
  await assert.rejects(saveVectors(db, [{ ...doc, embedding: first }]), /token window/);
  const upgrade = { ...doc, windows: [null, second] };
  assert.equal((await saveVectors(db, [upgrade, { ...tail, windows: [first] }])).updated, 2);
  assert.equal((await saveVectors(db, [upgrade])).updated, 0);
  assert.deepEqual(await indexCoverage(db, owner), { ...before, indexed: before.indexed + 2 });
  assert.deepEqual(await pending(), []);
  const best = await similar(db, name, "unknown", second);
  assert.equal(best.length, 1);
  assert.equal(best[0].fragment, doc.body);
  const keys = async () => (await db.rows(
    "SELECT doc_key FROM tracker_vectors WHERE doc_key LIKE $1 ORDER BY doc_key", [prefix + "%"],
  )).map(row => row.doc_key);
  assert.deepEqual(await keys(), [doc.key, doc.key + "#1", tail.key]);
  await act(one, id, "setField", { field: "description", value: "short" });
  assert.equal((await saveVectors(db, [{ ...doc, windows: [first, second] }])).updated, 0);
  assert.deepEqual(await similar(db, name, "unknown", second), []);
  const [short] = await pending();
  await saveVectors(db, [{ ...short, windows: [first] }]);
  await pruneVectors(db);
  assert.deepEqual(await keys(), [short.key]);
});

test("hybrid search includes closed issues and drops embeddings of superseded content", async () => {
  const { id } = await create("Picker colours");
  await act(one, id, "claim");
  await act(one, id, "submit", {fix_revision:"v2",note:"Corrected colours"});
  await act(owner,id,"done",{submission:1,fix_revision:"v2",note:"Compared the saved palette"});
  const doc = (await backlog(db)).find((d) => d.key === "i:" + id + ":1");
  const embedding = [1, ...Array(2559).fill(0)];
  const item = { key: doc.key, digest: doc.digest, embedding };
  assert.equal((await saveVectors(db, [item])).updated, 1);
  const result = await similar(db, project, "Palette", embedding);
  assert.equal(result[0].id, String(id));
  await act(owner, id, "edit", {
    title: "New heading",
    description: "Changed description",
  });
  assert.equal((await saveVectors(db, [item])).updated, 0);
  assert.equal((await similar(db, project, "Palette", embedding)).length, 0);
});

test("upgrading retires E5 and BGE vectors and schedules their documents for Qwen3", async () => {
  const { id } = await create("Model upgrade");
  const key = "i:" + id + ":1";
  const doc = (await backlog(db)).find(row => row.key === key);
  const oldVector = Array(384).fill(0.05);
  await db.rows("INSERT INTO tracker_vectors VALUES($1,$2,$3,$4::text::real[])", [
    key, "intfloat/multilingual-e5-small", doc.digest, "{" + oldVector.join(",") + "}",
  ]);
  const bgeVector = Array(1024).fill(0.03125);
  await db.rows("INSERT INTO tracker_vectors VALUES($1,$2,$3,$4::text::real[])", [
    key, "BAAI/bge-m3", doc.digest, "{" + bgeVector.join(",") + "}",
  ]);
  await migrate(db);
  assert.equal((await db.rows("SELECT doc_key FROM tracker_vectors WHERE doc_key=$1", [key])).length, 0);
  assert.ok((await backlog(db)).some(row => row.key === key));
  for (const embedding of [oldVector, bgeVector])
    await assert.rejects(saveVectors(db, [{ ...doc, embedding }]), /2560-dimensional/);
});

test("browser search ranks visible current fragments and counts index coverage", async () => {
  const a = await create("Frozen canvas");
  const b = await create("Brush latency");
  const ids = [a.id, b.id];
  await act(owner, a.id, "visibility", { visible: true });
  await act(owner, b.id, "visibility", { visible: true });
  const before = await indexCoverage(db, guest);
  await act(one, b.id, "comment", { body: "Private diagnosis", visible: false });
  assert.deepEqual(await indexCoverage(db, guest), before);
  const pending = await backlog(db);
  const embedding = [1, ...Array(2559).fill(0)];
  const saved = pending.filter(d => d.key === "i:" + a.id + ":1" || d.body === "Private diagnosis");
  assert.equal((await saveVectors(db, saved.map(d => ({ ...d, embedding })))).updated, 2);
  assert.deepEqual(await indexCoverage(db, guest), { ...before, indexed: before.indexed + 1 });
  const run = async (viewer, mode, extra = {}) => {
    const result = await listIssues(db, viewer, new URLSearchParams({ q: "latency", mode, ...extra }),
      ids, mode === "text" ? undefined : async () => embedding);
    return result.rows.map(row => String(row.id));
  };
  assert.deepEqual(await run(guest, "text"), [String(b.id)]);
  assert.deepEqual(await run(guest, "semantic"), [String(a.id)]);
  assert.deepEqual(new Set(await run(owner, "semantic")), new Set(ids.map(String)));
  assert.deepEqual(new Set(await run(guest, "combined")), new Set(ids.map(String)));
  assert.deepEqual(await run(guest, "combined", { component: "Other" }), []);
  await act(owner, a.id, "edit", { title: "Updated canvas", description: "Updated details" });
  assert.deepEqual(await indexCoverage(db, guest), before);
  assert.deepEqual(await run(guest, "semantic"), []);
});

test("a machine request authenticates once and binds its actor, endpoint and body", async () => {
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" }),
    origin = "https://tracker.example",
    method = "POST",
    path = "/agent/api/issues";
  const keys = { mac: pair.publicKey.export({ type: "spki", format: "pem" }) };
  const body = Buffer.from("{}"),
    time = String(Math.floor(Date.now() / 1000)),
    nonce = randomBytes(24).toString("base64url");
  const headers = {
    "x-fb-device": "mac",
    "x-fb-actor": Buffer.from("Alpha").toString("base64url"),
    "x-fb-time": time,
    "x-fb-nonce": nonce,
    "x-fb-signature": sign(
      "sha256",
      signedMessage(origin, method, path, "mac", "Alpha", time, nonce, body),
      pair.privateKey,
    ).toString("base64url"),
  };
  await assert.rejects(
    authenticateMachine(
      db,
      keys,
      origin,
      method,
      path,
      headers,
      Buffer.from("other"),
    ),
    { status: 401 },
  );
  await assert.rejects(
    authenticateMachine(
      db,
      keys,
      origin,
      method,
      path,
      { ...headers, "x-fb-actor": "QmV0YQ" },
      body,
    ),
    { status: 401 },
  );
  await assert.rejects(
    authenticateMachine(db, keys, origin, method, path + "/1", headers, body),
    { status: 401 },
  );
  assert.deepEqual(
    await authenticateMachine(db, keys, origin, method, path, headers, body),
    one,
  );
  await assert.rejects(
    authenticateMachine(db, keys, origin, method, path, headers, body),
    { status: 409 },
  );
});

test("GitHub copy retains public discussion locally and becomes private on private refresh", async (t) => {
  const url = "https://github.com/example/project/issues/12";
  const network = t.mock.method(globalThis, "fetch", async (input) =>
    Response.json(
      String(input).includes("/comments?")
        ? [{ id: 1, user: { login: "Author" }, body: "Original comment" }]
        : {
            title: "Example",
            body: "Original body",
            state: "open",
            labels: [],
          },
    ),
  );
  const snap = await fetchSnapshot(url);
  assert.equal(network.mock.callCount(), 2);
  const { id } = await create("Source issue");
  await act(owner, id, "visibility", { visible: true });
  await db.transaction((q) => attachSnapshot(q, id, one, snap));
  assert.equal(
    (await detail(db, guest, id)).snapshots[0].payload.comments[0].body,
    "Original comment",
  );
  await db.transaction((q) =>
    attachSnapshot(q, id, owner, { ...snap, publicly_readable: false }),
  );
  assert.equal((await detail(db, guest, id)).snapshots.length, 0);
  assert.equal(network.mock.callCount(), 2);
});

test("issue history preserves comments and the wording of a deferral note", async () => {
  const title = "A row is missing after reloading";
  const note = "Check the source file — résumé.csv";
  const { id } = await create(title);
  await act(one, id, "claim");
  await act(one, id, "defer", { note });
  await act(one, id, "comment", { body: "Issue created" });
  const { issue, history } = await detail(db, owner, id);
  assert.equal(issue.title, title);
  assert.deepEqual(history.map(e => [e.kind, e.body]), [
    ["created", "Issue created"],
    ["status", "In progress"],
    ["status", "Deferred: " + note],
    ["comment", "Issue created"],
  ]);
});

test("classification patches only supplied fields and rejects a stale batch atomically", async () => {
  const a = await create("Classify primary");
  const b = await create("Classify secondary");
  const classify = (items) => batch(db, one, { action: "classify", items });
  const get = async (id) => (await detail(db, one, id)).issue;
  const first = await get(a.id);
  const second = await get(b.id);
  const fields = { id: a.id, revision: first.revision, severity: 3 };
  const area = { id: b.id, revision: second.revision, component: "CSV" };
  await assert.rejects(classify([fields, { ...area, revision: second.revision + 1 }]),
    (e) => e.status === 409 && e.conflicts[0] === Number(b.id));
  assert.deepEqual(await get(a.id), first);
  await assert.rejects(classify([fields, fields]), { status: 400 });
  await assert.rejects(classify([{ ...fields, title: "ignored?" }]), { status: 400 });
  assert.deepEqual(await classify([area, fields]), { updated: 2, unchanged: 0 });
  const updated = await get(a.id);
  assert.equal(updated.component, first.component);
  assert.equal(updated.description, first.description);
  assert.equal(updated.severity, 3);
  assert.equal(updated.revision, first.revision + 1);
  assert.equal((await get(b.id)).severity, second.severity);
  assert.deepEqual(await classify([{ ...fields, revision: updated.revision }]), { updated: 0, unchanged: 1 });
  assert.equal((await get(a.id)).revision, updated.revision);
  const history = (await detail(db, one, a.id)).history.at(-1);
  assert.equal(history.actor, one.name);
  assert.equal(history.kind, "classified");
  assert.equal(history.guest_visible, false);
  const list = await listIssues(db, one, new URLSearchParams({ include: "description", q: first.title }));
  assert.equal(list.rows[0].description, first.description);
  assert.equal(list.rows[0].revision, updated.revision);
});

test("maintainers can assign free text only on shared issues in their project", async () => {
  const project = "Project assignments";
  await db.rows("INSERT INTO tracker_projects(name) VALUES($1)", [project]);
  const [account] = await db.rows("INSERT INTO tracker_maintainers(project,name) VALUES($1,'Coordinator') RETURNING id", [project]);
  const maint = { ...account, role: "maintainer", name: "Coordinator", project };
  const { id } = await create("Assign this", project);
  const second = await create("Another task", project);
  const outside = await create("Different project");
  const ids = [id, second.id];
  const assignee = "<Сборка & QA> / @partner + 7";
  const read = async () => (await detail(db, maint, id)).issue;
  const assign = value => act(maint, id, "assign", { assignee: value });
  await act(one, id, "claim");
  await act(one, id, "defer", { note: "Private next step" });
  const saved = await assign(assignee);
  assert.equal(saved.status, "active");
  const internal = await detail(db, owner, id);
  assert.equal(internal.issue.assignee, assignee);
  assert.equal(internal.issue.next_step, "Private next step");
  assert.equal(internal.history.at(-1).actor, "Coordinator (project maintainer)");
  const current = await read();
  const visitor = { ...guest, project };
  for (const who of [maint, visitor]) {
    const list = await listIssues(db, who, new URLSearchParams({ assignee, sort: "assignee" }));
    assert.equal(list.total, 1);
    for (const row of [(await detail(db, who, id)).issue, list.rows[0]]) {
      assert.equal(row.assignee, assignee);
      for (const key of ["next_step", "verifier", "iteration_id", "guest_visible"]) assert.ok(!(key in row));
      if (who === visitor) {
        for (const key of ["revision", "submission", "resolution", "fix_revision", "project_contact"])
          assert.ok(!(key in row));
      }
    }
    assert.deepEqual((await listIssues(db, who, new URLSearchParams("free=1"))).rows.map(r => r.id), [second.id]);
  }
  await assert.rejects(act(one, id, "assign", { assignee }), { status: 403 });
  await assert.rejects(act(maint, id, "reviewer", { name: one.name }), { status: 403 });
  await assert.rejects(assign(undefined), { status: 400 });
  await assert.rejects(assign("a".repeat(101)), { status: 400 });
  const preview = await previewBatch(db, maint, ids);
  await act(owner, id, "assign", { assignee: "Someone else" });
  await assert.rejects(act(maint, id, "assign", { revision: current.revision, assignee }), { status: 409 });
  const update = { action: "assign", ids, assignee };
  await assert.rejects(batch(db, maint, { ...update, ...preview }), { status: 409 });
  assert.deepEqual(await batch(db, maint, update), { updated: 2, unchanged: 0 });
  assert.deepEqual(await batch(db, maint, update), { updated: 0, unchanged: 2 });
  await act(maint, id, "priority", { priority: "10" });
  await act(maint, second.id, "priority", { priority: "2" });
  assert.equal((await detail(db, visitor, id)).issue.project_priority, "10");
  const byPriority = who => listIssues(db, who, new URLSearchParams("sort=priority"), ids);
  for (const who of [owner, one, maint, visitor]) {
    assert.deepEqual((await byPriority(who)).rows.map(r => r.project_priority), ["2", "10"]);
  }
  await act(owner, second.id, "visibility", { visible: false });
  const selected = await listIssues(db, visitor, new URLSearchParams("sort=priority"), [...ids, outside.id]);
  assert.deepEqual(selected.rows.map(r => r.id), [id]);
  for (const other of [second.id, outside.id]) {
    await assert.rejects(act(maint, other, "assign", { assignee }), { status: 404 });
    await assert.rejects(batch(db, maint, { ...update, ids: [id, other], assignee: "" }), { status: 404 });
    assert.equal((await read()).assignee, assignee);
  }
  await assign("  ");
  assert.equal((await read()).assignee, null);
  assert.equal((await read()).status, "open");
  await db.rows("UPDATE tracker_issues SET withdrawn=true WHERE id=$1", [id]);
  await assert.rejects(assign(assignee), { status: 409 });
  await db.rows("UPDATE tracker_issues SET withdrawn=false,status='done' WHERE id=$1", [id]);
  await assert.rejects(assign(assignee), { status: 409 });
});

test("maintainer writes check the visible revision under lock and return its replacement", async () => {
  const maint = { role: "maintainer", id: 123, name: "Project contributor", project: "Revision checks" };
  await db.rows("INSERT INTO tracker_projects(name) VALUES($1)", [maint.project]);
  const { id } = await create("Maintainer version check", maint.project);
  const read = async () => (await detail(db, maint, id)).issue;
  const write = (revision, data) => db.transaction(q =>
    changeWithRevision(q, maint, id, { ...data, revision, returnRevision: true }));
  const initial = await read();
  assert.equal(typeof initial.revision, "string");
  const list = await listIssues(db, maint, new URLSearchParams(), [id]);
  assert.equal(list.rows[0].revision, initial.revision);
  await act(owner, id, "comment", { body: "Private note", visible: false });
  assert.equal((await read()).revision, initial.revision);
  const saved = await write(initial.revision, { action: "priority", priority: "23.01" });
  assert.notEqual(saved.revision, initial.revision);
  assert.equal(saved.revision, (await read()).revision);
  await assert.rejects(write(initial.revision, { action: "priority", priority: "17" }), { status: 409 });
  const next = await write(saved.revision, { action: "setField", field: "bug_type", value: "Timeout" });
  const proposal = { action: "submit", fix_revision: "v2", note: "Initial" };
  const first = await write(next.revision, proposal);
  const second = await write(first.revision, { ...proposal, note: "Revised explanation" });
  assert.notEqual(first.revision, second.revision);
  await assert.rejects(write(first.revision, { ...proposal, fix_revision: "v1" }), { status: 409 });
  const current = await read();
  assert.equal(current.submission, 2);
  assert.equal(current.fix_revision, "v2");
  assert.equal(current.project_priority, "23.01");
});

test("relinking updates a changed note once and preserves it on blank or repeated input", async () => {
  const { id } = await create("Revised reference");
  const url = "https://github.com/example/project/pull/48";
  await act(owner, id, "link", { url, note: "Initial" });
  const before = await detail(db, owner, id);
  await act(owner, id, "link", { url, note: "Corrected", revision: before.issue.revision });
  const after = await detail(db, owner, id);
  assert.deepEqual(after.links, [{ url, note: "Corrected" }]);
  assert.equal(after.history.length, before.history.length + 1);
  assert.match(after.history.at(-1).body, /Corrected/);
  await assert.rejects(act(owner, id, "link", { url, note: "Old", revision: before.issue.revision }), { status: 409 });
  for (const note of ["Corrected", " ", undefined]) await act(owner, id, "link", { url, note });
  assert.deepEqual(await detail(db, owner, id), after);
});

test("a stale maintainer cannot remove a replacement link with a different note", async () => {
  const maint = { role: "maintainer", id: 123, name: "Project contributor", project };
  const { id } = await create("Link replacement");
  const url = "https://github.com/example/repo/issues/40";
  await act(owner, id, "link", { url, note: "Earlier" });
  const { revision } = (await detail(db, maint, id)).issue;
  await act(owner, id, "unlink", { url });
  await act(owner, id, "link", { url, note: "Updated" });
  await assert.rejects(act(maint, id, "unlink", { url, revision }), { status: 409 });
  const current = await detail(db, maint, id);
  assert.deepEqual(current.links, [{ url, note: "Updated" }]);
  const list = await listIssues(db, maint, new URLSearchParams(), [id]);
  assert.equal(list.rows[0].revision, current.issue.revision);
  await act(maint, id, "unlink", { url, revision: current.issue.revision });
  assert.deepEqual((await detail(db, maint, id)).links, []);
});

test("empty filters distinguish missing fields from literals, zero and available work", async () => {
  const project = "Empty filters";
  await db.rows("INSERT INTO tracker_projects(name) VALUES($1)", [project]);
  const a = (await create("Missing values",project)).id;
  const b = (await create("Literal labels",project)).id;
  const c = (await create("Withdrawn report",project)).id;
  const ids = [a,b,c];
  const [iteration] = await db.rows("INSERT INTO tracker_iterations(project,name) VALUES($1,'Triage') RETURNING id", [project]);
  await db.rows("UPDATE tracker_issues SET component='' WHERE id=$1", [a]);
  await db.rows(`UPDATE tracker_issues SET component='none',bug_type='—',version='-',project_priority=0,
    iteration_id=$1 WHERE id=$2`, [iteration.id,b]);
  await act(one,b,"claim");
  await db.rows("UPDATE tracker_issues SET withdrawn=true WHERE id=$1", [c]);
  const find = async (filters, who = owner) => (await listIssues(db, who,
    new URLSearchParams({ sort:"id", ...filters }), ids)).rows.map(r => r.id);
  assert.deepEqual(await find({empty_component:"1"}), [a]);
  for (const key of ["empty_bug_type","empty_version","empty_priority"]) {
    assert.deepEqual(await find({[key]:"1"}), [a,c]);
    assert.deepEqual(await find({[key]:"1",component:"Renderer"}), [c]);
  }
  assert.deepEqual(await find({component:"none",bug_type:"—",version:"-"}), [b]);
  assert.deepEqual(await find({iteration:"none"}), [a,c]);
  assert.deepEqual(await find({iteration:String(iteration.id)}), [b]);
  assert.deepEqual(await find({iteration:"none"},{role:"guest",project}), ids);
  assert.deepEqual(await find({free:"unassigned"}), [a,c]);
  assert.deepEqual(await find({free:"1"}), [a]);
  assert.deepEqual(await find({view:"mine",free:"unassigned"},one), [b]);
});

test("missing issue values sort below filled values in each sort column", async () => {
  const a = (await create("No priority")).id;
  const b = (await create("Zero priority")).id;
  const c = (await create("Assigned")).id;
  await act(owner, b, "priority", { priority: "0" });
  await act(owner, c, "priority", { priority: "2" });
  await act(one, c, "claim");
  const sorted = async sort => (await listIssues(db, owner, new URLSearchParams({ sort }), [a,b,c]))
    .rows.map(row => row.id);
  assert.deepEqual(await sorted("priority"), [a,b,c]);
  assert.deepEqual(await sorted("-priority"), [c,b,a]);
  assert.deepEqual(await sorted("assignee,-priority"), [b,a,c]);
  assert.deepEqual(await sorted("-assignee,priority"), [c,a,b]);
});

test("comments retain Markdown whitespace but reject blank text", async () => {
  const { id } = await create("Code sample");
  const body = "    alpha()\n    beta()  ";
  await act(one, id, "comment", { body });
  assert.equal((await detail(db, guest, id)).history.at(-1).body, body);
  await assert.rejects(act(one, id, "comment", { body: " \n  " }), { status: 400 });
});

test("maintainer proposals keep original issue data and require independent, revision-bound verification", async () => {
  const maint = { role: "maintainer", id: 123, name: "Alpha", project };
  const { id } = await create("Bounds check");
  const foreign = { ...maint, project: "Another project" };
  await assert.rejects(act(foreign, id, "comment", { body: "test" }), {
    status: 404,
  });
  await act(owner, id, "visibility", { visible: false });
  await assert.rejects(act(maint, id, "priority", { priority: "1" }), {
    status: 404,
  });
  await act(owner, id, "visibility", { visible: true });
  const savedPriority = await act(maint, id, "priority", { priority: "10,05" });
  assert.equal(savedPriority.project_priority, "10.05");
  assert.deepEqual(await act(maint, id, "priority", { priority: "10.050" }), {ok:true, project_priority:"10.05"});
  assert.equal(
    (await listIssues(db, maint, new URLSearchParams({ sort: "-priority" })))
      .rows[0].project_priority,
    "10.05",
  );
  await act(maint, id, "priority", { priority: "0" });
  assert.equal((await detail(db, maint, id)).issue.project_priority, "0");
  await act(maint, id, "priority", { priority: null });
  assert.equal((await detail(db, maint, id)).issue.project_priority, null);
  await assert.rejects(act(maint, id, "priority", { priority: "NaN" }));
  await act(maint, id, "take");
  await act(maint, id, "question", { note: "Which version?" });
  await act(maint, id, "suggest", { note: "Try the storage component" });
  await act(maint, id, "comment", { body: "Public observation" });
  await act(owner, id, "comment", { body: "Internal only", visible: false });
  const url = "https://github.com/Example/Engine/pull/42";
  await act(maint, id, "link", { url, note: "main fix" });
  await act(maint, id, "link", { url });
  await act(maint, id, "link", {
    url: "https://github.com/example/engine/issues/14",
  });
  await assert.rejects(
    act(maint, id, "link", { url: "https://example.org/engine/pull/2" }),
  );
  const data = await detail(db, maint, id);
  assert.equal(data.links.length, 2);
  assert.equal(data.issue.component, "Renderer");
  assert.equal(
    data.history.some((e) => e.body === "Internal only"),
    false,
  );
  await assert.rejects(act(maint, id, "edit", { title: "Changed" }), {
    status: 403,
  });
  await act(maint, id, "submit", {
    fix_revision: "v1",
    note: "First attempt",
    url,
  });
  await act(owner, id, "reviewer", { name: "Alpha" });
  const verdict = {
    submission: 1,
    fix_revision: "v1",
    note: "Checked both paths",
  };
  await assert.rejects(act(maint, id, "done", verdict), { status: 403 });
  await assert.rejects(act(two, id, "done", verdict), { status: 403 });
  await act(one, id, "return", {
    submission: 1,
    note: "Second path still fails",
  });
  await act(maint, id, "submit", {
    fix_revision: "v2",
    note: "Second path covered",
  });
  await assert.rejects(act(one, id, "done", verdict), { status: 409 });
  await assert.rejects(act(one, id, "done", { ...verdict, submission: 2 }), {
    status: 409,
  });
  await assert.rejects(
    act(one, id, "done", {
      ...verdict,
      submission: 2,
      fix_revision: "v2",
      note: "",
    }),
  );
  assert(
    (
      await listIssues(
        db,
        owner,
        new URLSearchParams({ project_state: "review" }),
      )
    ).rows.some((r) => r.id === id),
  );
  await act(one, id, "done", { ...verdict, submission: 2, fix_revision: "v2" });
  const closed = await detail(db, owner, id);
  assert.equal(closed.issue.resolution, "verified");
  assert.equal(closed.history.at(-1).actor, one.name);
  await act(owner, id, "reopen");
  const canonical = await create("Original report");
  await act(owner, id, "duplicate", {
    target: canonical.id,
    note: "Same call site",
  });
  assert.equal((await detail(db, owner, id)).issue.resolution, "duplicate");
});

test("selection round trips beyond one page, including duplicate source keys and restricted projects", async () => {
  const { id: first } = await create("First visible");
  const { id: hidden } = await create("Hidden");
  await act(owner, hidden, "visibility", { visible: false });
  const [original] = await db.rows("SELECT source_id FROM tracker_issues WHERE id=$1", [first]);
  await db.rows("INSERT INTO tracker_projects(name) VALUES('Another selection project')");
  const [foreign] = await db.rows("INSERT INTO tracker_issues(project,source_id,title,description) VALUES('Another selection project',$1,'Foreign','') RETURNING id", [original.source_id]);
  const imported = await db.rows(`INSERT INTO tracker_issues(project,source_id,title,description)
    SELECT $1,'ROUND-' || n,'Round trip','' FROM generate_series(1,65) n RETURNING id`, [project]);
  const refs = [first, foreign.id, ...imported.map(i => i.id)].map(String);
  const exported = await resolveSelection(db, owner, refs);
  assert.equal(exported.issues.length, refs.length);
  assert.equal(exported.issues[0].identifier, "#" + first);
  assert.deepEqual(await resolveSelection(db, owner, exported.issues.map(i => i.identifier.toLowerCase())), exported);
  assert.deepEqual((await resolveSelection(db, owner, [original.source_id])).ambiguous, [original.source_id]);
  const limited = await resolveSelection(db, guest, [String(first),original.source_id,String(hidden),String(foreign.id),"NO-1"]);
  assert.deepEqual(limited.issues, [{ id:first, identifier:original.source_id }]);
  assert.deepEqual(limited.missing, ["NO-1"]);
  assert.deepEqual(limited.denied, ["#" + hidden, "#" + foreign.id]);
});

test("selection and duplicate closure accept long imported keys and # row IDs", async () => {
  const key = "ENG-" + "1".repeat(205);
  const [record] = parseReport("## " + key + ". Long ID\nBody", () => project);
  const [target] = await db.rows(
    "INSERT INTO tracker_issues(project,source_id,title,description) VALUES($1,$2,$3,$4) RETURNING id",
    [record.project, record.source_id, record.title, record.description]);
  const exported = await resolveSelection(db, owner, ["#" + target.id]);
  assert.equal(exported.issues[0].identifier, key);
  assert.deepEqual(await resolveSelection(db, owner, [key]), exported);
  for (const reference of [key, "#" + target.id]) {
    const { id } = await create("Same issue");
    await act(owner, id, "duplicate", { target: reference, note: "Same cause" });
    assert.equal((await detail(db, owner, id)).issue.resolution, "duplicate");
  }
});

test("bulk edits preserve other fields and apply maintainer permissions to every issue atomically", async () => {
  const a = await create("A title"), b = await create("B title");
  const ids = [a.id, b.id];
  const [account] = await db.rows("INSERT INTO tracker_maintainers(project,name) VALUES($1,'Batch maintainer') RETURNING id", [project]);
  const maintainer = { ...account, name:"Batch maintainer", project, role:"maintainer" };
  const preview = await previewBatch(db, maintainer, ids);
  assert.deepEqual(Object.keys(preview), ["selectionRevision"]);
  await act(owner, a.id, "comment", { body: "Internal only", visible: false });
  const priorityEdit = { action: "priority", priority: "18", ids, ...preview };
  assert.deepEqual(await batch(db, maintainer, priorityEdit), { updated: 2, unchanged: 0 });
  await assert.rejects(batch(db, maintainer, priorityEdit), { status: 409 });
  const update = {action:"setField", field:"component", value:"Delivery", ids};
  await act(one, a.id, "setField", {field:"component", value:"Delivery"});
  const before = (await detail(db, owner, a.id)).issue.revision;
  assert.deepEqual(await batch(db, one, update), {updated:1, unchanged:1});
  assert.deepEqual(await batch(db, one, update), {updated:0, unchanged:2});
  assert.equal((await detail(db, owner, a.id)).issue.revision, before);
  for (const issue of [a,b]) {
    const {issue: row} = await detail(db, one, issue.id);
    assert.equal(row.component,"Delivery");
    assert.equal(row.description, row.title + " details");
  }
  for (const priority of ["1.75","0",null]) {
    const request = {action:"priority", priority, ids};
    assert.deepEqual(await batch(db, maintainer, request), {updated:2, unchanged:0});
    assert.deepEqual(await batch(db, maintainer, request), {updated:0, unchanged:2});
    for (const id of ids) assert.equal((await detail(db,owner,id)).issue.project_priority, priority);
  }
  for (const patch of [
    {action:"assign", assignee:"Alpha"}, {action:"reviewer", name:"Beta"},
    {action:"iteration", project, newName:"Sprint"}, {action:"take"},
    {action:"link", url:"https://github.com/example/example/issues/2"},
    {action:"visibility", visible:false}, {action:"visibility", visible:true},
  ]) {
    const request = {...patch, ids};
    assert.deepEqual(await batch(db, owner, request), {updated:2, unchanged:0});
    assert.deepEqual(await batch(db, owner, request), {updated:0, unchanged:2});
  }
  await act(owner,b.id,"visibility",{visible:false});
  await assert.rejects(previewBatch(db, maintainer, ids), {status:404});
  await assert.rejects(batch(db, maintainer, {action:"priority", priority:"5", ids, ...preview}), {status:404});
  await assert.rejects(batch(db,maintainer,{action:"priority",priority:"5",ids}),{status:404});
  assert.equal((await detail(db,owner,a.id)).issue.project_priority,null);
  await assert.rejects(batch(db,maintainer,{action:"setField",field:"severity",value:3,ids}),{status:403});
  await assert.rejects(batch(db,owner,{action:"setField",field:"status",value:"done",ids}),{status:400});
  await db.rows("DELETE FROM tracker_maintainers WHERE id=$1",[account.id]);
  await assert.rejects(batch(db,maintainer,{action:"priority",priority:"5",ids:[a.id]}),{status:403});
});

test("bulk edits check the original selection and return committed revisions even off page", async () => {
  const a = await create("First row"), b = await create("Last row");
  const ids = [a.id, b.id];
  const picked = async viewer => Object.fromEntries((await resolveSelection(db, viewer, ids.map(String)))
    .issues.map(row => [row.id, row.revision]));
  const revisions = await picked(owner);
  await act(one, b.id, "setField", { field: "title", value: "Another edit" });
  const edit = { action: "setField", field: "title", value: "Both", ids,
    ...await previewBatch(db, owner, ids) };
  for (const stale of [revisions, { [a.id]: revisions[a.id] }])
    await assert.rejects(batch(db, owner, { ...edit, revisions: stale }), { status: 409 });
  assert.equal((await detail(db, owner, a.id)).issue.title, "First row");
  assert.equal((await detail(db, owner, b.id)).issue.title, "Another edit");
  const saved = await batch(db, owner, { ...edit, revisions: await picked(owner) });
  assert.deepEqual(saved.revisions, await picked(owner));
  const [account] = await db.rows("INSERT INTO tracker_maintainers(project,name) VALUES($1,'Selection') RETURNING id", [project]);
  const maintainer = { ...account, role: "maintainer", project, name: "Selection" };
  const selected = await picked(maintainer);
  assert.equal(selected[a.id], (await detail(db, maintainer, a.id)).issue.revision);
  await act(one, a.id, "comment", { body: "Team note", visible: false });
  const priority = { action: "priority", priority: "42", ids, revisions: selected };
  const result = await batch(db, maintainer, priority);
  assert.deepEqual(result.revisions, await picked(maintainer));
  await assert.rejects(batch(db, maintainer, priority), { status: 409 });
  await db.rows("DELETE FROM tracker_maintainers WHERE id=$1", [account.id]);
});

test("text and combined search match only current project links, notes and fixes visible to the viewer", async () => {
  const { id } = await create("Linked card");
  const url = "https://github.com/example/renderer/pull/9501";
  const maintainer = { role: "maintainer", project, name: "Maintainer", id: 1 };
  await act(owner, id, "link", { url, note: "RareMarker" });
  await act(owner, id, "submit", { fix_revision: "8beac9e", note: "Check rendering" });
  const find = async (viewer, q, mode = "text") => (await listIssues(db, viewer,
    new URLSearchParams({ q, mode }), [id], async () => [1, ...Array(2559).fill(0)])).total;
  for (const mode of ["text", "combined"]) {
    for (const query of [url, "raremarker", "8BEAC9E"]) {
      for (const viewer of [owner, one, maintainer]) assert.equal(await find(viewer, query, mode), 1);
      assert.equal(await find(guest, query, mode), 0);
      assert.equal(await find({ ...maintainer, project: "Elsewhere" }, query, mode), 0);
    }
  }
  await act(owner, id, "unlink", { url });
  assert.equal(await find(owner, "RareMarker"), 0);
  assert.equal(await find(owner, url), 0);
  await act(owner, id, "visibility", { visible: false });
  assert.equal(await find(maintainer, "8beac9e"), 0);
});

test("a bulk preview binds all selected IDs and revisions, independent of order", async () => {
  const a = await create("First selected"), b = await create("Last selected");
  const ids = [a.id, b.id];
  const preview = await previewBatch(db, owner, ids);
  assert.deepEqual(await previewBatch(db, owner, [b.id, a.id]), preview);
  const update = { action: "setField", field: "description", value: "Batch text", ids, ...preview };
  await assert.rejects(batch(db, owner, { ...update, ids: [a.id] }), { status: 409 });
  await act(one, b.id, "setField", { field: "description", value: "Concurrent text" });
  await assert.rejects(batch(db, owner, update), { status: 409 });
  assert.equal((await detail(db, owner, a.id)).issue.description, "First selected details");
  assert.equal((await detail(db, owner, b.id)).issue.description, "Concurrent text");
  const fresh = await previewBatch(db, owner, ids);
  assert.deepEqual(await batch(db, owner, { ...update, ...fresh }), { updated: 2, unchanged: 0 });
  await assert.rejects(batch(db, owner, { ...update, ...fresh }), { status: 409 });
});

test("bug types survive legacy edits, filter lists and only suggest values from visible issues", async () => {
  const { id } = await create("Range result");
  const set = (value) => act(owner, id, "setField", {field: "bug_type", value});
  assert.equal((await detail(db, owner, id)).issue.bug_type, "");
  await set("  Incorrect result  ");
  await act(one, id, "edit", {title:"Range result", description:"Updated details"});
  assert.equal((await detail(db, guest, id)).issue.bug_type, "Incorrect result");
  const filter = new URLSearchParams({bug_type:"Incorrect result", sort:"-bug_type"});
  assert.deepEqual((await listIssues(db, guest, filter)).rows.map(r => r.id), [id]);
  assert.deepEqual(await listFieldValues(db, guest, "bug_type", false), ["Incorrect result"]);
  await act(owner, id, "visibility", {visible:false});
  assert.deepEqual(await listFieldValues(db, guest, "bug_type", true), []);
  assert.equal((await listIssues(db, guest, filter)).total, 0);
  await assert.rejects(set("x".repeat(121)));
  const {issue} = await detail(db, owner, id);
  await batch(db, one, {action:"classify", items:[{id, revision:issue.revision, bug_type:""}]});
  assert.equal((await detail(db, owner, id)).issue.bug_type, "");
});

test("similar issues rank once per issue before limiting text and vector matches", async () => {
  const project = "Search ranking";
  await db.rows("INSERT INTO tracker_projects(name) VALUES($1)", [project]);
  const first = await createIssue(db, owner, {project, title:"Long discussion", description:"First"});
  const second = await createIssue(db, owner, {project, title:"Short discussion", description:"Second"});
  const comments = await db.rows(`INSERT INTO tracker_events(issue_id,actor,kind,body)
    SELECT CASE WHEN n <= 100 THEN $1::bigint ELSE $2::bigint END,'Reader','comment','blueberry'
    FROM generate_series(1,101) n RETURNING id,md5(body) AS digest`, [first.id, second.id]);
  const expected = [String(first.id), String(second.id)];
  const text = await similar(db, project, "blueberry");
  assert.deepEqual(text.map(hit => hit.id), expected);
  const embedding = [1, ...Array(2559).fill(0)];
  const vectors = comments.map(row => ({key: "e:" + row.id + ":1", digest: row.digest, embedding}));
  await saveVectors(db, vectors.slice(0, 100));
  await saveVectors(db, vectors.slice(100));
  const semantic = await similar(db, project, "unmatched keyword", embedding);
  assert.deepEqual(semantic.map(hit => hit.id), expected);
});

test("reciprocal duplicate closures leave one original", async () => {
  const a = await create("Duplicate A"), b = await create("Duplicate B");
  const [target] = await db.rows("SELECT source_id FROM tracker_issues WHERE id=$1", [b.id]);
  await db.transaction(async q => {
    await change(q, owner, a.id, { action: "duplicate", target: target.source_id, note: "Same issue" });
    if (process.env.FIXERBOARD_TEST_DATABASE_URL) {
      // With independent connections, the original must stay locked until commit.
      await assert.rejects(db.transaction(async other => {
        await other.rows("SET LOCAL lock_timeout='250ms'");
        await change(other, owner, b.id, { action: "duplicate", target: a.id, note: "Reversed" });
      }), { code: "55P03" });
    }
  });
  await assert.rejects(act(owner, b.id, "duplicate", { target: a.id, note: "Reversed" }), { status: 404 });
  assert.equal((await detail(db, owner, b.id)).issue.status, "open");
  assert.equal((await detail(db, owner, a.id)).issue.resolution, "duplicate");
});

test("duplicate closure retires active project fields without erasing submissions or history", async () => {
  const { id } = await create("Submitted duplicate"), original = await create("Original issue");
  await act(one, id, "take");
  await act(one, id, "submit", { fix_revision: "old-v1", note: "Attempt" });
  await act(owner, id, "duplicate", { target: "#" + original.id, note: "Same problem" });
  const fields = async () => (await db.rows(
    "SELECT project_contact,fix_revision,project_state,submission FROM tracker_issues WHERE id=$1", [id]))[0];
  const inactive = { project_contact: "", fix_revision: "", project_state: "", submission: 1 };
  assert.deepEqual(await fields(), inactive);
  const closed = await detail(db, owner, id);
  assert.equal(closed.issue.resolution, "duplicate");
  assert(closed.history.some(row => row.kind === "submit" && row.body.includes("old-v1")));
  // Simulate a legacy record and verify both read paths before reopening.
  await db.rows("UPDATE tracker_issues SET project_contact='Alpha',fix_revision='old-v1' WHERE id=$1", [id]);
  const legacy = (await detail(db, owner, id)).issue;
  assert.equal(legacy.fix_revision, "");
  const list = await listIssues(db, owner, new URLSearchParams(), [id]);
  assert.equal(list.rows[0].project_contact, "");
  await act(owner, id, "reopen");
  assert.deepEqual(await fields(), inactive);
  await act(one, id, "submit", { fix_revision: "old-v1", note: "Second submission" });
  await assert.rejects(act(owner, id, "done", { submission: 1, fix_revision: "old-v1", note: "Stale" }), { status: 409 });
  assert.equal((await fields()).submission, 2);
});

test("mine always filters by the caller, including explicit status and assignee filters", async () => {
  const a = await create("Mine fixture A"), b = await create("Mine fixture B");
  await act(one, a.id, "claim");
  await act(two, b.id, "claim");
  for (const extra of ["", "&status=active&assignee=Beta"]) {
    const result = await listIssues(db, one, new URLSearchParams("view=mine&q=Mine+fixture" + extra));
    assert.deepEqual(result.rows.map(r => r.id), [a.id]);
  }
});

test("full edits record only changed fields and preserve Markdown and unchanged revisions", async () => {
  const description = "    first line\r\n    second line  ";
  const { id } = await createIssue(db, owner, { project, title: "Before", description });
  const fields = { title: "After", description: description.replace("\r\n", "\n"), severity: 2 };
  await act(owner, id, "edit", fields);
  const edited = await detail(db, owner, id);
  assert.equal(edited.issue.description, description);
  assert.deepEqual(JSON.parse(edited.history.at(-1).body).previous, { title: "Before", severity: 0 });
  await act(owner, id, "edit", fields);
  assert.equal((await detail(db, owner, id)).issue.revision, edited.issue.revision);
  await assert.rejects(act(owner, id, "setField", { field: "description", value: "   " }), { status: 400 });
});

test("lexical similarity finds words in different fragments of the same report", async () => {
  const description = "starlight " + "echo ".repeat(260) + "telescope";
  const { id } = await createIssue(db, owner, { project, title: "Long report", description });
  const hits = await similar(db, project, "starlight telescope");
  assert.deepEqual(hits.map(hit => hit.id), [String(id)]);
  assert.ok(hits[0].fragment.length <= 1000);
  assert.match(hits[0].fragment, /starlight.*telescope/s);
});

test("index estimates measure the active run and discard idle time", async () => {
  const { statistics } = await import("../src/statistics.ts");
  let now = Date.now();
  const stats = statistics(db, () => now);
  const index = async () => (await stats.report("1h")).index;
  stats.beginIndex();
  assert.equal((await index()).etaMinutes, null);
  now += 10000;
  stats.indexed(30);
  const early = await index();
  assert.equal(early.activePerMinute, 180);
  assert.equal(early.etaMinutes, Math.ceil(early.waiting / 180));
  now += 50000;
  stats.indexed(30);
  assert.equal((await index()).activePerMinute, 60);
  stats.endIndex();
  now += 60000;
  stats.beginIndex();
  assert.equal((await index()).etaMinutes, null);
  now += 30000;
  stats.indexed(10);
  assert.equal((await index()).activePerMinute, 20);
  now += 16 * 60000;
  assert.equal((await index()).etaMinutes, null);
});

test("statistics combine active and persisted minutes, exclude query data, and expire after 30 days", async () => {
  const { statistics } = await import("../src/statistics.ts");
  let now = Date.now();
  const instance = () => statistics(db, () => now);
  const stats = instance();
  await stats.search("semantic", async (q, t) => {
    t.cache = "miss";
    await q.rows("SELECT $1::text", ["private term"]);
  });
  stats.indexed(3);
  stats.indexError();
  await assert.rejects(stats.search("text", async () => { throw Error("private failure"); }));
  await assert.rejects(stats.report("all"), { status: 400 });
  assert.equal((await stats.report("1h")).searches.errors, 1);
  now += 60000;
  await stats.flush();
  const restarted = instance();
  await restarted.search("combined", async (_, t) => { t.cache = "hit"; });
  const report = await restarted.report("24h");
  assert.equal(report.modes.combined.hit, 1);
  assert.equal(report.modes.semantic.miss, 1);
  assert.equal(report.searches.count, 3);
  assert.equal(report.searches.errors, 1);
  assert.equal(report.series.reduce((sum, s) => sum + s.count, 0), 3);
  assert.equal(report.index.indexed, 3);
  assert.equal(report.index.errors, 1);
  assert(!JSON.stringify(report).includes("private"));
  assert(!JSON.stringify(await db.rows("SELECT * FROM tracker_statistics")).includes("private"));
  await restarted.close();
  now += 3600000;
  assert.equal((await instance().report("1h")).searches.count, 0);
  assert.equal((await instance().report("7d")).searches.count, 3);
  now += 30 * 86400000;
  await instance().flush();
  assert.deepEqual(await db.rows("SELECT * FROM tracker_statistics"), []);
});

test("search traces cover the full range, keep stable pages and avoid request data", async () => {
  const { statistics } = await import("../src/statistics.ts");
  const { queryCache } = await import("../src/query-cache.ts");
  let now = Date.now();
  const stats = statistics(db, () => now);
  const cache = queryCache(async () => [1, ...Array(2559).fill(0)]);
  async function query() {
    await stats.search("semantic", async (q, t) => {
      await cache.get(owner, "private phrase", t);
      await q.rows("SELECT $1::text AS secret_column", ["private argument"], "issuePage");
    });
  }
  await query();
  const first = (await stats.report("1h")).traces.items[0];
  assert.equal(first.cache, "miss");
  assert(first.spans.some(([name]) => name === "model"));
  now += 60000;
  await stats.flush();
  await query();
  await assert.rejects(stats.search("private mode", async () => { throw Error("private failure"); }, "similar"));
  for (let i = 0; i < 51; i++) await stats.search("text", async () => {});
  const { traces } = await stats.report("24h");
  assert.equal(traces.count, 54);
  assert.equal(traces.items.length, 50);
  assert.equal(traces.more, true);
  const page = (await stats.report("24h", 50)).traces;
  assert.equal(page.more, false);
  const items = traces.items.concat(page.items);
  assert.equal(new Set(items.map(x => x.id)).size, 54);
  assert(items.some(x => x.id === first.id));
  assert(items.some(x => x.failed && x.mode === "text" && x.source === "similar"));
  assert(items.some(x => x.cache === "hit" && !x.spans.some(([s]) => s === "model")));
  assert(items.every((x, i) => x.us > 0 && (i === 0 || items[i-1].us >= x.us)));
  for (const x of items) assert.equal(x.us, x.spans.reduce((sum, [, us]) => sum + us, 0));
  for (const [mode, profile] of Object.entries(traces.profiles)) {
    const group = items.filter(x => x.mode === mode);
    assert.equal(profile.count, group.length);
    assert.equal(Object.values(profile.stages).reduce((s, v) => s + v, 0), group.reduce((s, x) => s + x.us, 0));
  }
  await stats.close();
  const fresh = statistics(db, () => now);
  assert.deepEqual((await fresh.report("24h")).traces, traces);
  assert.doesNotMatch(JSON.stringify(await db.rows("SELECT * FROM tracker_search_traces")), /private|secret_column|SELECT/);
  now += 59 * 60000;
  assert.equal((await fresh.report("1h")).traces.count, 53);
  now += 30 * 86400000;
  await fresh.flush();
  assert.deepEqual(await db.rows("SELECT * FROM tracker_search_traces"), []);
});

test("trace snapshots freeze the live minute across paging and database flushes", async () => {
  const { statistics } = await import("../src/statistics.ts");
  let now = Date.now();
  const stats = statistics(db, () => now);
  for (let i = 0; i < 51; i++) await stats.search("text", async () => {});
  const first = await stats.report("1h", 0, "new");
  assert(first.snapshot);
  await stats.search("text", async () => new Promise(resolve => setTimeout(resolve, 20)));
  const second = await stats.report("1h", 50, first.snapshot);
  assert.equal(second.traces.count, 51);
  assert.equal(second.traces.items.length, 1);
  assert.equal(new Set([...first.traces.items, ...second.traces.items].map(t => t.id)).size, 51);
  now += 60000;
  await stats.flush();
  assert.deepEqual((await stats.report("1h", 50, first.snapshot)).traces, second.traces);
  assert.equal((await stats.report("1h")).traces.count, 52);
  await assert.rejects(stats.report("7d", 50, first.snapshot), { status: 409 });
  now += 10 * 60000;
  await assert.rejects(stats.report("1h", 50, first.snapshot), { status: 409 });
  now += 30 * 86400000;
  await stats.flush();
});

test("pre-tracing summaries and retried flushes cannot duplicate or invent traces", async () => {
  const { statistics } = await import("../src/statistics.ts");
  let now = Date.now();
  let interrupt = true;
  const stats = statistics({
    async rows(sql, args) {
      const rows = await db.rows(sql, args);
      if (interrupt && sql.includes("INSERT INTO tracker_search_traces")) {
        interrupt = false;
        throw Error("Lost the acknowledgement");
      }
      return rows;
    },
  }, () => now);
  await stats.search("text", async () => {});
  now += 60000;
  await assert.rejects(stats.flush(), /Lost the acknowledgement/);
  const retry = await stats.report("1h");
  assert.equal(retry.traces.items.length, 1);
  assert.equal(retry.searches.count, 1);
  await stats.flush();
  assert.deepEqual((await stats.report("1h")).traces, retry.traces);
  const [{activity}] = await db.rows("SELECT activity FROM tracker_statistics WHERE activity IS NOT NULL LIMIT 1");
  delete activity.searches.text.profile;
  await db.rows("INSERT INTO tracker_statistics(minute,sample_id,activity) VALUES ($1,$2,$3::text::jsonb)",
    [Math.floor(now/60000), randomBytes(16).toString("hex"), JSON.stringify(activity)]);
  const report = await stats.report("1h");
  assert.equal(report.searches.count, 2);
  assert.deepEqual(report.traces, retry.traces);
  now += 30 * 86400000;
  await stats.close();
});

test("attachments and snapshot visibility check and return the locked revision", async () => {
  const { id } = await create("Revision checks for uploads");
  const read = () => detail(db, owner, id);
  const changeAt = (revision, data) => db.transaction(q =>
    changeWithRevision(q, owner, id, { ...data, revision, returnRevision: true }));
  const initial = (await read()).issue.revision;
  const snapshot = await db.transaction(q => attachSnapshot(q, id, owner, {
    url: "https://github.com/example/sample/issues/8", publicly_readable: true,
    payload: { title: "Test", body: "", state: "open", labels: [], comments: [] },
  }));
  const file = { action: "attachment", filename: "note.txt", content: "dGVzdA==" };
  const hide = { action: "snapshotVisibility", snapshot: snapshot.id, visible: false };
  const before = await read();
  await assert.rejects(changeAt(initial, file), {status: 409});
  await assert.rejects(changeAt(initial, hide), {status: 409});
  assert.deepEqual(await read(), before);
  const uploaded = await changeAt(before.issue.revision, file);
  assert.equal(uploaded.revision, before.issue.revision + 1);
  assert.equal((await read()).history.at(-1).id, uploaded.id);
  await assert.rejects(act(one, id, "snapshotVisibility", hide), {status: 403});
  const hidden = await changeAt(uploaded.revision, hide);
  const after = await read();
  assert.equal(hidden.revision, uploaded.revision + 1);
  assert.equal(after.issue.revision, hidden.revision);
  assert.equal(after.snapshots[0].guest_visible, false);
});

test("project import settings stay separate from per-project issue ID counts", async () => {
  const name = "Prefix example";
  await db.rows("INSERT INTO tracker_projects(name) VALUES($1)", [name]);
  await db.rows("INSERT INTO tracker_report_prefixes(prefix,project) VALUES('EX',$1),('NEXT',$1)", [name]);
  const find = async (viewer, counts) =>
    (await listProjects(db, viewer, counts)).find(row => row.name === name);
  const catalog = { name, prefixes: ["EX", "NEXT"] };
  assert.deepEqual(await find(owner, true), { ...catalog, issuePrefixes: [] });
  await create("Local issue", name);
  await db.rows(`INSERT INTO tracker_issues(project,source_id,title,description,withdrawn)
    VALUES ($1,'EX-1','One','Details',false),($1,'EX-2','Two','Details',true),
           ($1,'OLD-3','Legacy','Details',false)`, [name]);
  assert.deepEqual(await find(owner, true), { ...catalog, issuePrefixes: [
    { prefix: "EX", count: 2 }, { prefix: "FB", count: 1 }, { prefix: "OLD", count: 1 },
  ] });
  assert.deepEqual(await find(owner, false), catalog);
  assert.deepEqual(await find(one, true), catalog);
  assert.deepEqual(await listProjects(db, guest, true), [{ name: project }]);
});

test("plain issue browsing does not opt into search transactions", async () => {
  const stages = [];
  const q = { async rows(sql, args, stage) {
    stages.push(stage);
    return stages.length % 2 ? [] : [{ total: 1 }];
  } };
  await listIssues(q, owner, new URLSearchParams("page=2"));
  await listIssues(q, owner, new URLSearchParams("page=2&q=+++&mode=semantic"));
  await listIssues(q, owner, new URLSearchParams("page=2&q=sample"));
  assert.deepEqual(stages, [undefined, undefined, undefined, undefined, "issuePage", "recount"]);
});

test("PostgreSQL restores JIT on the same connection after search success and failure",
  { skip: !process.env.FIXERBOARD_TEST_DATABASE_URL }, async () => {
    const { statistics } = await import("../src/statistics.ts");
    const database = await openDatabase();
    try {
      // Use a fresh pool with a single sequential client for reuse checks.
      await database.rows("SET jit = on");
      const probe = "SELECT pg_backend_pid() AS pid, current_setting('jit') AS jit, current_setting('transaction_read_only') AS ro";
      const [initial] = await database.rows(probe);
      assert.equal(initial.jit, "on");
      const stats = statistics(database);
      for (const stage of ["rankedPage", "issuePage", "recount", "nearest", "lexical"]) {
        const [inside] = await stats.search("semantic", q => q.rows(probe, [], stage));
        assert.deepEqual(inside, { ...initial, jit: "off", ro: "on" });
        assert.deepEqual((await database.rows(probe))[0], initial);
      }
      await assert.rejects(stats.search("semantic", q =>
        q.rows("SELECT 1 / (current_setting('jit') = 'on')::int", [], "rankedPage")), { code: "22012" });
      assert.deepEqual((await database.rows(probe, [], "vectorSupport"))[0], initial);
      assert.deepEqual((await database.transaction(q => q.rows(probe)))[0], initial);
    } finally { await database.close(); }
  });

test("GitHub closures flag the verification queue independently of submitted fixes", async () => {
  const { pollGitHub } = await import("../src/github-monitor.ts");
  const url = "https://github.com/example/demo/issues/57";
  const a = (await create("Imported report")).id;
  const b = (await create("Linked report")).id;
  const c = (await create("Report with hidden snapshot")).id;
  const maint = { role:"maintainer", name:"Maintainer", project, id:1 };
  const ids = [a,b,c];
  await act(one,a,"setField",{field:"description",value:
    "See https://github.com/example/demo/issues/23\n[Original Demo issue #57](" + url + ")"});
  await act(one,b,"link",{url});
  await act(one,b,"link",{url:"https://github.com/example/demo/pull/88"});
  await act(one,b,"submit",{fix_revision:"v3",note:"Retest"});
  await act(owner,a,"reviewer",{name:one.name});
  await db.rows(`INSERT INTO tracker_snapshots(issue_id,url,payload,publicly_readable)
    VALUES($1,$2,'{"state":"link"}',false)`,[c,url]);
  await db.rows(`INSERT INTO tracker_github_status(url) SELECT DISTINCT url FROM tracker_github_sources
    WHERE url<>$1 ON CONFLICT DO NOTHING`,[url]);
  const before = (await detail(db,owner,b)).issue;
  const list = async (who, filters) => (await listIssues(db,who,new URLSearchParams(filters),ids,
    async () => [1,...Array(2559).fill(0)])).rows;
  const queue = async who => (await list(who,{project_state:"review",sort:"id"})).map(r=>r.id);
  assert.deepEqual(await queue(owner),[b]);
  const signal = new AbortController().signal;
  const first = "2026-02-13T11:10:00Z", second = "2026-02-14T12:00:00Z";
  const closed = {number:57,state:"closed",closed_at:first,state_reason:"not_planned"};
  async function poll(body, status=200, headers={}) {
    await db.rows("UPDATE tracker_github_poll SET next_at='epoch'");
    await db.rows("UPDATE tracker_github_status SET checked_at=now()-interval '2 hours' WHERE url=$1",[url]);
    const calls = [];
    const delay = await pollGitHub(db,signal,async (path,opts) => {
      calls.push([path,opts.redirect,new Headers(opts.headers).has("authorization")]);
      return Response.json(body,{status,headers});
    });
    assert.deepEqual(calls,[["https://api.github.com/repos/example/demo/issues/57","error",false]]);
    return delay;
  }
  await poll({...closed,pull_request:{}});
  assert.deepEqual(await queue(owner),[b]);
  await poll(closed);
  await poll(closed);
  assert.deepEqual(await queue(owner),ids);
  assert.deepEqual(await queue(maint),[a,b]);
  assert.deepEqual((await list(owner,{project_state:"submitted"})).map(r=>r.id),[b]);
  const current = (await detail(db,owner,b)).issue;
  assert.equal(current.project_work,"Closed on GitHub · Awaiting verification");
  assert.deepEqual(current.github_closures,[{url,closed_at:first,reason:"not_planned"}]);
  for (const field of ["status","project_state","fix_revision","submission","assignee","revision"])
    assert.equal(current[field],before[field]);
  assert.equal((await detail(db,owner,a)).issue.status,"open");
  assert.equal((await detail(db,guest,a)).issue.project_work,"Closed on GitHub");
  assert.equal((await detail(db,guest,b)).issue.project_work,current.project_work);
  assert.equal((await detail(db,guest,c)).issue.project_work,null);
  assert.equal((await detail(db,guest,a)).issue.github_closures,undefined);
  assert.deepEqual(await queue(guest),[a,b]);
  assert.deepEqual(await list(owner,{project_state:"none"}),[]);
  for (const who of [maint,guest]) {
    for (const mode of ["text","combined"]) {
      const empty = await list(who,{q:"report",mode,project_state:"none"});
      assert.deepEqual(empty.map(r=>r.id),[c]);
      const all = sort => list(who,{q:"report",mode,sort});
      assert.deepEqual((await all("project_state")).map(r=>r.id),[c,a,b]);
      assert.deepEqual((await all("-project_state")).map(r=>r.id),[b,a,c]);
      const find = sort => list(who,{q:"closed ON github",mode,sort});
      assert.deepEqual((await find("project_state")).map(r=>r.id),[a,b]);
      assert.deepEqual((await find("-project_state")).map(r=>r.id),[b,a]);
    }
  }
  await act(owner,b,"visibility",{visible:false});
  assert.deepEqual(await queue(guest),[a]);
  assert.deepEqual((await list(guest,{q:"Closed on GitHub"})).map(r=>r.id),[a]);
  await act(owner,b,"visibility",{visible:true});
  const delay = await poll({},429,{"retry-after":"180"});
  assert(delay > 175000 && delay <= 180000);
  await poll({},404);
  assert.deepEqual(await queue(owner),ids);
  const decision = {url,closed_at:first,note:"Reproduced on current version"};
  await assert.rejects(act(two,a,"keepOpen",decision),{status:403});
  await assert.rejects(act(maint,a,"keepOpen",decision),{status:403});
  await act(one,a,"keepOpen",decision);
  await poll(closed);
  assert.deepEqual(await queue(owner),[b,c]);
  await poll({state:"open",number:57});
  assert.deepEqual(await queue(owner),[b]);
  await poll({...closed,closed_at:second});
  await assert.rejects(act(one,a,"keepOpen",decision),{status:409});
  assert.deepEqual(await queue(owner),ids);
  await act(one,b,"unlink",{url});
  assert.equal((await detail(db,owner,b)).issue.project_work,"Awaiting verification");
  await act(owner,b,"done",{submission:1,fix_revision:"v3",note:"Verified"});
  await act(one,b,"link",{url});
  await db.rows("UPDATE tracker_issues SET withdrawn=true WHERE id=$1",[c]);
  assert.deepEqual(await queue(owner),[a]);
  await act(one,a,"setField",{field:"description",value:"[Original Demo issue #58](" + url + ")"});
  assert.deepEqual(await queue(owner),[]);
});

test("GitHub checks share a two-minute interval across workers, failures and restarts", async () => {
  const { pollGitHub } = await import("../src/github-monitor.ts");
  for (const n of [71,72,73]) {
    const card = await create("Monitor " + n);
    await act(one,card.id,"link",{url:"https://github.com/example/demo/issues/" + n});
  }
  const due = () => db.rows("UPDATE tracker_github_poll SET next_at='epoch'");
  const calls = [];
  let reply = () => { throw new Error("offline"); };
  const poll = () => pollGitHub(db,new AbortController().signal,async path => {
    const number = Number(path.split("/").pop());
    calls.push(number);
    return reply(number);
  });
  await due();
  const delays = await Promise.all([poll(),poll()]);
  assert.deepEqual(calls,[71]);
  assert(delays.every(ms=>ms>115000 && ms<=120000));
  await db.rows("UPDATE tracker_github_poll SET next_at=clock_timestamp()+interval '10 seconds'");
  const remaining = await poll();
  assert(remaining>0 && remaining<=10000);
  assert.deepEqual(calls,[71]);
  await due();
  reply = () => new Response(null,{status:403,headers:{"retry-after":"10"}});
  const short = await poll();
  assert(short>115000 && short<=120000);
  await due();
  reply = () => new Response(null,{status:429,headers:{"retry-after":"300"}});
  assert(await poll()>295000);
  await migrate(db);
  assert(await poll()>290000);
  assert.deepEqual(calls,[71,72,72]);
  await due();
  reply = number => Response.json({number,state:"open"},{headers:{
    "x-ratelimit-remaining":"5","x-ratelimit-reset":String(Math.floor(Date.now()/1000)+600),
  }});
  assert(await poll()>595000);
  assert(await poll()>595000);
  await due();
  await poll();
  assert.deepEqual(calls,[71,72,72,72,73]);
});
