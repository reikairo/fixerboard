import { isUtf8 } from "node:buffer";
import { parse as parseCsv } from "csv-parse/sync";

export type Finding = {
  project: string;
  source_id: string;
  title: string;
  description: string;
  withdrawn: boolean;
};
type ReportFormat = "markdown" | "csv" | "json";

export function decodeReport(bytes: Buffer): string {
  if (!isUtf8(bytes)) {
    let line = 1, start = 0;
    while (start < bytes.length) {
      const end = bytes.indexOf(10, start);
      if (end < 0 || !isUtf8(bytes.subarray(start, end))) break;
      start = end + 1;
      line++;
    }
    throw new Error("Invalid UTF-8 on line " + line + ". Save the report as UTF-8 and try again.");
  }
  return bytes.toString("utf8");
}

export function reportFormat(filename: string): ReportFormat {
  if (/\.csv$/i.test(filename)) return "csv";
  if (/\.json$/i.test(filename)) return "json";
  return "markdown";
}

function markdownRecords(markdown: string) {
  const records: Omit<Finding, "project">[] = [];
  let current: Omit<Finding, "project"> | undefined;
  let body: string[] = [];
  let fence = "";
  let fenceLine = 0;
  function finish() {
    if (!current) return;
    // Remove separator lines without changing indentation or Markdown hard breaks.
    while (body.length && !body.at(-1)!.trim()) body.pop();
    current.description = body.join("\n");
    records.push(current);
  }
  for (const [index, line] of markdown.replace(/\r\n?/g, "\n").split("\n").entries()) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (marker) {
      if (!fence) {
        if (marker[1][0] !== "`" || !marker[2].includes("`")) {
          fence = marker[1];
          fenceLine = index + 1;
        }
      } else if (marker[1].startsWith(fence) && marker[2].trim() === "") fence = "";
    }
    if (fence || !line.startsWith("## ")) {
      if (current && (body.length || line.trim())) body.push(line);
      continue;
    }
    const match = /^## (?:(\[withdrawn\]) )?([A-Z][A-Z0-9]*-\d+)\. (\S.*)$/.exec(line);
    if (!match) throw new Error("Unknown report section: " + line);
    finish();
    const [, withdrawnMarker, source_id, title] = match;
    current = { source_id, title, description: "", withdrawn: Boolean(withdrawnMarker) };
    body = [];
  }
  if (fence) throw new Error("Unclosed Markdown code fence on line " + fenceLine);
  finish();
  return records;
}

const requiredFields = ["source_id", "title", "description"];
function checkFields(fields: string[]) {
  for (const field of requiredFields)
    if (!fields.includes(field)) throw new Error("Missing report field: " + field);
  for (const field of fields)
    if (!requiredFields.includes(field) && field !== "withdrawn")
      throw new Error("Unknown report field: " + field);
}

function parseJsonReport(text: string): unknown {
  const records = JSON.parse(text);
  // JSON.parse validates the syntax but retains only the last value of each key.
  // Consume whole strings so quoted text inside a description cannot become a key.
  const objects: Set<string>[] = [];
  for (const [token, key, colon] of text.matchAll(/[{}]|("(?:[^"\\]|\\.)*")\s*(:)?/g)) {
    if (token === "{") objects.push(new Set());
    else if (token === "}") objects.pop();
    else if (colon) {
      const fields = objects.at(-1)!;
      const name: string = JSON.parse(key);
      if (fields.has(name)) throw new Error("Duplicate JSON field " + JSON.stringify(name));
      fields.add(name);
    }
  }
  return records;
}

export function parseReport(text: string, projectForPrefix: (prefix: string) => string | undefined,
  format: ReportFormat = "markdown"): Finding[] {
  text = text.replace(/^\uFEFF/, "");
  let records: unknown;
  if (format === "json") {
    records = parseJsonReport(text);
  } else if (format === "csv") {
    records = parseCsv(text, {
      skip_empty_lines: true,
      columns(headers: string[]) {
        if (new Set(headers).size !== headers.length) throw new Error("Duplicate CSV column");
        checkFields(headers);
        return headers;
      },
    });
  } else {
    records = markdownRecords(text);
  }
  if (!Array.isArray(records)) throw new Error("Expected a JSON array of findings");
  if (!records.length) throw new Error("No report entries found");
  const seen = new Set<string>();
  return records.map((record, index) => {
    if (!record || typeof record !== "object" || Array.isArray(record))
      throw new Error("Expected an object for finding " + (index + 1));
    checkFields(Object.keys(record));
    const { source_id, title, description } = record;
    const match = typeof source_id === "string" && /^([A-Z][A-Z0-9]*)-\d+$/.exec(source_id);
    if (!match) throw new Error("Invalid source ID in finding " + (index + 1));
    const project = projectForPrefix(match[1]);
    if (!project) throw new Error("Unknown report prefix " + match[1] + ". Register it under Projects.");
    if (seen.has(source_id)) throw new Error("Duplicate source ID: " + source_id);
    seen.add(source_id);
    if (typeof title !== "string" || !title.trim()) throw new Error("Empty or invalid title: " + source_id);
    if (typeof description !== "string" || !description.trim()) throw new Error("Empty or invalid description: " + source_id);
    for (const [field, value] of Object.entries({ title, description })) {
      if (value.includes("\0")) throw new Error("NUL character in " + field + " of " + source_id);
      if (/\p{Surrogate}/u.test(value)) throw new Error("Invalid Unicode in " + field + " of " + source_id);
    }
    if (title.length > 500) throw new Error("Title exceeds 500 characters: " + source_id);
    let withdrawn = record.withdrawn;
    if (format === "csv" && ["", "true", "false"].includes(withdrawn)) withdrawn = withdrawn === "true";
    if (withdrawn !== undefined && typeof withdrawn !== "boolean") throw new Error("Invalid withdrawn flag: " + source_id);
    return { project, source_id, title, description, withdrawn: withdrawn ?? false };
  });
}
