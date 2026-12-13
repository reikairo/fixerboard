import { readFile } from "node:fs/promises";
import postgres from "postgres";
import { pruneVectors } from "./search.ts";

export type Params = (string | number | boolean | null)[];
export type Row = Record<string, any>;
// Static labels only. Profiling must never capture SQL or its parameters.
export type SearchStatement = "vectorSupport" | "issuePage" | "rankedPage" | "recount" | "lexical" | "nearest" | "statement";
export interface Query {
  rows(sql: string, params?: Params, statement?: SearchStatement): Promise<Row[]>;
}
export interface Database extends Query {
  transaction<T>(work: (q: Query) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export async function openDatabase(): Promise<Database> {
  if (process.env.DATABASE_URL) {
    const pg = postgres(process.env.DATABASE_URL);
    const adapter = (conn: Pick<typeof pg, "unsafe">): Query => ({
      rows: async (sql, params = []) =>
        Array.from(await conn.unsafe(sql, params)),
    });
    const direct = adapter(pg);
    return {
      async rows(sql, params, statement) {
        switch (statement) {
          case "issuePage":
          case "rankedPage":
          case "recount":
          case "lexical":
          case "nearest":
            // Compilation can dominate ranking. Keep the setting on the same
            // connection as this statement and release it on commit or rollback.
            return pg.begin("read only", async tx => {
              await tx.unsafe("SET LOCAL jit = off");
              return adapter(tx).rows(sql, params);
            });
          default:
            return direct.rows(sql, params);
        }
      },
      transaction: async (work) =>
        (await pg.begin((tx) => work(adapter(tx)))) as any,
      close: () => pg.end(),
    };
  }
  if (!process.env.FIXERBOARD_LOCAL_DB)
    throw new Error("Set DATABASE_URL or FIXERBOARD_LOCAL_DB");
  const { PGlite } = await import("@electric-sql/pglite");
  const pg = new PGlite(process.env.FIXERBOARD_LOCAL_DB);
  const adapter = (conn: Pick<typeof pg, "query">): Query => ({
    rows: async (sql, params = []) => (await conn.query<Row>(sql, params)).rows,
  });
  return {
    ...adapter(pg),
    transaction: (work) => pg.transaction((tx) => work(adapter(tx))),
    close: () => pg.close(),
  };
}
export async function migrate(db: Database) {
  const schemas = await Promise.all(
    ["catalog.sql", "workspace.sql"].map((name) =>
      readFile(new URL(name, import.meta.url), "utf8"),
    ),
  );
  await db.transaction(async (q) => {
    for (const statement of schemas
      .join("\n")
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean))
      await q.rows(statement);
    await pruneVectors(q);
  });
}
