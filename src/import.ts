import { readFile } from "node:fs/promises";
import { migrate, openDatabase } from "./db.ts";
import { decodeReport, parseReport, reportFormat } from "./catalog.ts";

const args = process.argv.slice(2);
const dryRun = args[0] === "--dry-run";
if (args.length !== (dryRun ? 2 : 1)) {
  throw new Error("Usage: npm run import -- [--dry-run] report.{csv,json,md}");
}
const filename = args.at(-1)!;
const report = decodeReport(await readFile(filename));
const db = await openDatabase();
try {
  if (!dryRun) await migrate(db);
  const mappings = await db.rows("SELECT prefix, project FROM tracker_report_prefixes");
  const projects = new Map(mappings.map((row) => [row.prefix, row.project]));
  const entries = parseReport(report, (prefix) => projects.get(prefix), reportFormat(filename));
  const byProject: Record<string, number> = Object.create(null);
  for (const entry of entries)
    byProject[entry.project] = (byProject[entry.project] ?? 0) + 1;
  console.log(JSON.stringify({
    parsed: entries.length, byProject, withdrawn: entries.filter((x) => x.withdrawn).length,
  }));
  if (!dryRun) {
    const insert = await readFile(new URL("./import-findings.sql", import.meta.url), "utf8");
    const created = await db.transaction(
      async (q) => (await q.rows(insert, [JSON.stringify(entries)])).length,
    );
    console.log(JSON.stringify({ created, alreadyPresent: entries.length - created }));
  }
} finally {
  await db.close();
}
