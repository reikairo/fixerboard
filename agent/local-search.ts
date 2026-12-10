// Offline administration of the index, through the same queries as the signed API.
import { createInterface } from "node:readline";
import { openDatabase, migrate } from "../src/db.ts";
import { backlog, model, saveVectors, similar } from "../src/search.ts";
const db = await openDatabase();
try {
  await migrate(db);
  for await (const line of createInterface({ input: process.stdin })) {
    const [op, data] = JSON.parse(line);
    let result;
    if (op === "next") result = { model, documents: await backlog(db) };
    else if (op === "save" && data.model === model)
      result = await db.transaction((q) => saveVectors(q, data.items));
    else if (op === "search" && data.model === model)
      result = await similar(db, data.project, data.query, data.embedding);
    else throw new Error("Unknown index operation");
    console.log(JSON.stringify(result));
  }
} finally {
  await db.close();
}
