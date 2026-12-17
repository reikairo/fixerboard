import { readFile } from "node:fs/promises";
import { openDatabase, migrate } from "./db.ts";
import { server } from "./http.ts";
import { semanticService } from "./encoder.ts";
import { statistics } from "./statistics.ts";
import { monitorGitHub } from "./github-monitor.ts";

function configuredOrigin(value: string): string {
  const url = new URL(value);
  if (url.origin !== value)
    throw new Error("Use an origin without a trailing slash or path");
  const local = ["localhost", "127.0.0.1"].includes(url.hostname);
  if (url.protocol !== "https:" && !(local && url.protocol === "http:"))
    throw new Error("HTTPS required");
  return url.origin;
}
const origin = configuredOrigin(process.env.FIXERBOARD_ORIGIN || "http://localhost:3040");
const apiOrigin = configuredOrigin(process.env.FIXERBOARD_API_ORIGIN || origin);
const machines = process.env.FIXERBOARD_MACHINES
  ? JSON.parse(await readFile(process.env.FIXERBOARD_MACHINES, "utf8"))
  : {};
const config = {
  machines,
  origin,
  apiOrigin,
  owner: process.env.FIXERBOARD_OWNER || "Owner",
  bootstrap: process.env.FIXERBOARD_BOOTSTRAP_FILE
    ? (await readFile(process.env.FIXERBOARD_BOOTSTRAP_FILE, "utf8")).trim()
    : process.env.FIXERBOARD_BOOTSTRAP || "",
};
const db = await openDatabase();
await migrate(db);
const stats = statistics(db);
stats.start();
const stopGitHub = process.env.FIXERBOARD_GITHUB_MONITOR === "off" ? null : monitorGitHub(db);
const semantic = process.env.FIXERBOARD_EMBEDDING_SOCKET
  ? semanticService(db, process.env.FIXERBOARD_PYTHON || "python3", process.env.FIXERBOARD_EMBEDDING_SOCKET, stats)
  : undefined;
const web = server(db, { ...config, stats, encodeQuery: semantic?.encodeQuery });
const port = Number(process.env.PORT || 3040);
web.listen(port, "127.0.0.1", () =>
  console.log("FixerBoard: " + origin),
);
async function stop() {
  await stopGitHub?.();
  semantic?.close();
  await new Promise<void>((resolve) => web.close(() => resolve()));
  await stats.close().catch(() => console.error("Could not flush final statistics."));
  await db.close();
}
process.once("SIGTERM", () => void stop());
process.once("SIGINT", () => void stop());
