import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { parseReport, reportFormat } from "../src/catalog.ts";

const mapping = new Map([["ENG", "Example Engine"], ["WORK2", "Workbench"]]);
const parse = (text) => parseReport(text, prefix => mapping.get(prefix));
const report = "## ENG-001. First finding\n\nObserved result\n\n## WORK2-002. Second finding\n\nAnother observation";

test("duplicate or missing source identifiers abort parsing", () => {
  assert.throws(() => parse(report + "\n" + report), /Duplicate/);
  assert.deepEqual(parse(report).map(row => row.project), ["Example Engine", "Workbench"]);
  assert.throws(() => parse(report.replace("WORK2-", "UNKNOWN-")), /Unknown report prefix UNKNOWN/);
  assert.throws(() => parse("No headings"), /No report entries/);
});

test("reimport preserves identity and later edits", async () => {
  const db = new PGlite();
  try {
    await db.exec(await readFile(new URL("../src/catalog.sql", import.meta.url), "utf8"));
    const insert = await readFile(new URL("../src/import-findings.sql", import.meta.url), "utf8");
    const payload = JSON.stringify(parse(report.replace("## ENG-001", "## [withdrawn] ENG-001")));
    assert.equal((await db.query(insert, [payload])).rows.length, 2);
    await db.query("UPDATE tracker_issues SET title = 'Edited' WHERE source_id = 'ENG-001'");
    const schema = await readFile(new URL("../src/workspace.sql", import.meta.url), "utf8");
    await db.exec(`INSERT INTO tracker_issues(project,source_id,title,description) VALUES
      ('Example Engine','FB-1','Manual','Body'), ('Example Engine','OLD-1','First','Body'),
      ('Workbench','OLD-2','Second','Body')`);
    await db.exec(schema);
    await db.exec(schema);
    const prefixes = await db.query("SELECT prefix, project FROM tracker_report_prefixes ORDER BY prefix");
    assert.deepEqual(prefixes.rows, [
      { prefix: "ENG", project: "Example Engine" },
      { prefix: "WORK2", project: "Workbench" },
    ]);
    assert.equal((await db.query(insert, [JSON.stringify(parse(report))])).rows.length, 0);
    assert.deepEqual((await db.query("SELECT title, withdrawn FROM tracker_issues WHERE source_id = 'ENG-001'")).rows,
      [{ title: "Edited", withdrawn: true }]);
  } finally {
    await db.close();
  }
});

test("only an explicit report marker withdraws a finding", () => {
  const title = "Withdrawn after review";
  const description = "The example contains the literal text [withdrawn].";
  const entries = parse(`## ENG-001. ${title}\n\n${description}\n\n## [withdrawn] ENG-002. ${title}\n\n${description}`);
  assert.deepEqual(entries.map(e => [e.source_id, e.withdrawn, e.title, e.description]), [
    ["ENG-001", false, title, description],
    ["ENG-002", true, title, description],
  ]);
  assert.throws(() => parse("## [withdraw] ENG-001. Example\n\nDetails"), /Unknown report section/);
});

test("CSV and JSON preserve multiline fields, quotes, commas and Unicode", () => {
  const findings = [
    { source_id: "ENG-001", title: 'Read "notes", then save', description: 'First line.\r\nSecond line, with "café".', withdrawn: true },
    { source_id: "WORK2-002", title: "Another finding", description: "Trailing space " },
  ];
  const csv = '\uFEFFtitle,source_id,description,withdrawn\r\n"Read ""notes"", then save",ENG-001,"First line.\r\nSecond line, with ""café"".",true\r\nAnother finding,WORK2-002,Trailing space ,\r\n';
  const expected = findings.map(f => ({ withdrawn: false, ...f, project: mapping.get(f.source_id.split("-")[0]) }));
  for (const [filename, input] of [["sample.CSV", csv], ["sample.json", JSON.stringify(findings)]]) {
    assert.deepEqual(parseReport(input, prefix => mapping.get(prefix), reportFormat(filename)), expected);
  }
});

test("structured imports reject malformed rows and ambiguous flags", () => {
  const read = (content, format) => parseReport(content, prefix => mapping.get(prefix), format);
  const fields = "source_id,title,description";
  assert.throws(() => read(fields + ',title\nENG-1,A,B,C', "csv"), /Duplicate CSV column/);
  assert.throws(() => read(fields + '\nENG-1,A,"unfinished', "csv"), /Quote/i);
  assert.throws(() => read(fields + '\nENG-1,A', "csv"), /length/i);
  assert.throws(() => read(fields + ',withdrawn\nENG-1,A,B,yes', "csv"), /Invalid withdrawn/);
  assert.throws(() => read("{}", "json"), /array/);
  const finding = { source_id: "ENG-1", title: "A", description: "B" };
  assert.throws(() => read(JSON.stringify([{ ...finding, withdrawn: "false" }]), "json"), /Invalid withdrawn/);
  assert.throws(() => read(JSON.stringify([finding, finding]), "json"), /Duplicate source ID/);
});
