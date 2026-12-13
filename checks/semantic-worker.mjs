// Exercise the real worker protocol over a temporary Unix socket without model weights.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rmdir } from "node:fs/promises";
import { openDatabase, migrate } from "../src/db.ts";
import { semanticService } from "../src/encoder.ts";
import { indexCoverage, model } from "../src/search.ts";
import { timing } from "../src/query-cache.ts";

delete process.env.DATABASE_URL;
process.env.FIXERBOARD_LOCAL_DB = "memory://";
const db = await openDatabase();
const dir = await mkdtemp("/tmp/fixerboard-");
const socket = dir + "/model.sock";
const vector = [1, ...Array(2559).fill(0)];
const calls = [];
const tokenized = [];
const gate = Promise.withResolvers(), started = Promise.withResolvers();
const server = createServer(async (req, res) => {
  let data = "";
  for await (const chunk of req) data += chunk;
  const { input, content } = JSON.parse(data);
  if (req.url === "/tokenize") {
    tokenized.push(content);
    return res.end(JSON.stringify({ tokens: Array.from({length: 1350}, (_, i) => i) }));
  }
  calls.push(input);
  if (calls.length === 1) {
    started.resolve();
    await gate.promise;
  }
  res.end(JSON.stringify({ model, data: [{ embedding: vector }] }));
});
let service;
try {
  await migrate(db);
  await db.rows("INSERT INTO tracker_projects(name) VALUES('Sample')");
  await db.rows("INSERT INTO tracker_issues(project,source_id,title,description) VALUES('Sample','FB-1','Log',repeat('a',830))");
  await db.rows(`INSERT INTO tracker_vectors SELECT 'i:'||id||':1',$1,md5(title||chr(10)||description),
    $2::text::real[] FROM tracker_issues`, [model, "{" + vector.join(",") + "}"]);
  await new Promise((resolve, reject) => server.once("error", reject).listen(socket, resolve));
  const indexed = Promise.withResolvers();
  const deadline = AbortSignal.timeout(10000);
  const timeout = new Promise((_, reject) => deadline.addEventListener("abort", () => reject(deadline.reason)));
  service = semanticService(db, "python3", socket, {
    beginIndex() {}, endIndex() {}, indexed: indexed.resolve, indexError: () => indexed.reject(Error("Index failed")),
  });
  await Promise.race([started.promise, timeout, indexed.promise]);
  assert.equal(calls[0][0], 446);
  const cancel = new AbortController();
  const stale = service.encodeQuery("stale", timing(), cancel.signal);
  const latest = service.encodeQuery("latest", timing());
  cancel.abort();
  await assert.rejects(stale, { name: "AbortError" });
  gate.resolve();
  assert.equal(await Promise.race([indexed.promise, timeout]), 1);
  assert.deepEqual(await Promise.race([latest, timeout]), vector);
  assert.equal(calls.length, 3);
  assert.match(calls[1], /latest$/);
  assert.equal(calls[2][0], 892);
  assert.deepEqual(tokenized, ["Log\n" + "a".repeat(830)]);
  assert.deepEqual(await indexCoverage(db, { role: "owner", name: "Test" }), { total: 1, indexed: 1 });
  assert.equal((await db.rows("SELECT doc_key FROM tracker_vectors")).length, 3);
  console.log("Passed: legacy window reuse, worker output, queued cancellation and dispatch");
} finally {
  gate.resolve();
  service?.close();
  await new Promise(resolve => server.close(resolve));
  await rmdir(dir);
  await db.close();
}
