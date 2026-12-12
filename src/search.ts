import type { Query } from "./db.ts";
import { check, projectScoped, str, type Viewer } from "./input.ts";

export const model = "Qwen/Qwen3-Embedding-4B-Q4_K_M";
const documents = `WITH source_docs AS (
 SELECT id AS issue_id,'i:'||id AS key,title||E'\\n'||description AS body,guest_visible FROM tracker_issues
 UNION ALL SELECT issue_id,'e:'||id,body,guest_visible FROM tracker_events WHERE kind='comment'
 UNION ALL SELECT issue_id,'g:'||id,concat_ws(' ',payload->>'title',payload->>'body'),guest_visible FROM tracker_snapshots
 UNION ALL SELECT s.issue_id,'gc:'||s.id||':'||(c->>'id'),c->>'body',s.guest_visible
 FROM tracker_snapshots s CROSS JOIN LATERAL jsonb_array_elements(s.payload->'comments') c
), docs AS (
 SELECT s.issue_id,s.key||':'||p AS key,substr(s.body,p,1000) AS body,s.guest_visible
 FROM source_docs s CROSS JOIN LATERAL generate_series(1,greatest(1,length(s.body)),850) p
)`;
async function cosineDistance(q: Query, ref: string) {
  const [extension] = await q.rows(
    "SELECT EXISTS(SELECT 1 FROM pg_extension WHERE extname='vector') AS available", [], "vectorSupport",
  );
  // An uncorrelated subquery makes PostgreSQL parse the query vector once,
  // even when the distance expression runs for every matching fragment.
  return extension.available
    ? `(v.embedding::vector <=> (SELECT (${ref}::text::real[])::vector))`
    : `(SELECT -sum(x::float8*y)/nullif(sqrt(sum(x::float8*x)*sum(y::float8*y)),0) FROM unnest(v.embedding,${ref}::text::real[]) AS dims(x,y))`;
}

export async function indexCoverage(q: Query, viewer: Viewer) {
  const guest = projectScoped(viewer);
  const [counts] = await q.rows(documents + `
    SELECT count(*)::int AS total, count(v.doc_key)::int AS indexed FROM docs d
    JOIN tracker_issues i ON i.id=d.issue_id
    LEFT JOIN tracker_vectors v ON v.doc_key=d.key AND v.model=$1 AND v.digest=md5(d.body)
    ` + (guest ? "WHERE d.guest_visible AND i.guest_visible AND i.project=$2" : ""),
    guest ? [model, viewer.project] : [model]);
  return counts;
}

// Apply issue filters before choosing the nearest issues. A private fragment
// must never affect the ranking of an otherwise guest-visible issue.
export async function rankedSearch(q: Query, eligible: string, guest: boolean,
  modelRef: string, embeddingRef: string, lexical: string, termRef: string) {
  const distance = await cosineDistance(q, embeddingRef);
  const lexicalRanks = lexical ? ` UNION ALL
    SELECT id, row_number() OVER (ORDER BY (lower(source_id)=lower(${termRef})) DESC,
      ts_rank_cd(to_tsvector('simple',title||' '||description),plainto_tsquery('simple',${termRef})) DESC,id)
    FROM eligible AS tracker_issues WHERE ${lexical}` : "";
  return documents + `, eligible AS (${eligible}), nearest AS (
    SELECT d.issue_id AS id,min(${distance}) AS distance FROM docs d
    JOIN eligible i ON i.id=d.issue_id
    JOIN tracker_vectors v ON v.doc_key=d.key AND v.model=${modelRef} AND v.digest=md5(d.body)
    ${guest ? "WHERE d.guest_visible" : ""}
    GROUP BY d.issue_id ORDER BY distance,id LIMIT 50
  ), ranks AS (
    SELECT id,row_number() OVER (ORDER BY distance,id) AS rank FROM nearest ${lexicalRanks}
  ), hits AS (SELECT id,sum(1.0/(60+rank)) AS relevance FROM ranks GROUP BY id) `;
}
export function vector(value: unknown) {
  check(
    Array.isArray(value) &&
      value.length === 2560 &&
      value.every(
        (x) => typeof x === "number" && Number.isFinite(x) && Math.abs(x) <= 2,
      ) &&
      value.some((x) => Math.abs(x) > 0.000001),
    "Expected a 2560-dimensional Qwen3-Embedding-4B vector",
  );
  return "{" + value.join(",") + "}";
}
export async function backlog(q: Query) {
  return q.rows(
    documents +
      ` SELECT key,body,md5(body) AS digest FROM docs
    WHERE NOT EXISTS(SELECT 1 FROM tracker_vectors v WHERE v.doc_key=docs.key AND v.model=$1 AND v.digest=md5(docs.body))
    ORDER BY issue_id,key LIMIT 100`,
    [model],
  );
}
export async function saveVectors(q: Query, items: unknown) {
  check(
    Array.isArray(items) && items.length <= 100,
    "Send at most 100 fragments at a time",
  );
  const entries = items.map((item) => {
    check(item && typeof item === "object", "Invalid fragment");
    return {
      key: str(item.key, 100),
      digest: str(item.digest, 32),
      embedding: vector(item.embedding),
    };
  });
  check(
    new Set(entries.map((e) => e.key)).size === entries.length,
    "Duplicate fragment",
  );
  const applied = await q.rows(
    documents +
      ` INSERT INTO tracker_vectors(doc_key,model,digest,embedding)
    SELECT item.key,$1,item.digest,item.embedding::real[]
    FROM jsonb_to_recordset($2::text::jsonb) AS item(key text,digest text,embedding text)
    JOIN docs ON docs.key=item.key AND md5(docs.body)=item.digest
    ON CONFLICT(doc_key,model) DO UPDATE SET digest=excluded.digest,embedding=excluded.embedding
    RETURNING doc_key`,
    [model, JSON.stringify(entries)],
  );
  return { updated: applied.length };
}
export async function similar(
  q: Query,
  project: string,
  query: string,
  embedding?: unknown,
) {
  const lexical = await q.rows(
    documents +
      `, best AS (
    SELECT DISTINCT ON (i.id) i.id,i.source_id,i.title,d.body,d.key,
    ts_rank_cd(to_tsvector('simple',d.body),plainto_tsquery('simple',$2)) +
    CASE WHEN strpos(lower(d.body),lower($2))>0 OR lower(i.source_id)=lower($2) THEN 1 ELSE 0 END AS score
    FROM source_docs d JOIN tracker_issues i ON i.id=d.issue_id WHERE i.project=$1 AND
    (to_tsvector('simple',d.body) @@ plainto_tsquery('simple',$2) OR strpos(lower(d.body),lower($2))>0 OR lower(i.source_id)=lower($2))
    ORDER BY i.id,score DESC,d.key
    ) SELECT id,source_id,title,
      CASE WHEN length(body)<=1000 THEN body
        WHEN strpos(lower(body),lower($2))>0 THEN substr(body,greatest(1,strpos(lower(body),lower($2))-200),1000)
        ELSE left(ts_headline('simple',body,plainto_tsquery('simple',$2),
          'StartSel="", StopSel="", MaxFragments=2, MaxWords=45, MinWords=10'),1000)
      END AS fragment
    FROM best ORDER BY score DESC,id LIMIT 100`,
    [project, query], "lexical",
  );
  let semantic: typeof lexical = [];
  if (embedding !== undefined) {
    const arr = vector(embedding);
    const cosine = await cosineDistance(q, "$3");
    semantic = await q.rows(
      documents +
        `, best AS (
      SELECT DISTINCT ON (i.id) i.id,i.source_id,i.title,d.body AS fragment,d.key,${cosine} AS distance
      FROM docs d
      JOIN tracker_vectors v ON v.doc_key=d.key AND v.digest=md5(d.body) AND v.model=$2
      JOIN tracker_issues i ON i.id=d.issue_id WHERE i.project=$1
      ORDER BY i.id,distance,d.key
      ) SELECT * FROM best ORDER BY distance,id LIMIT 100`,
      [project, model, arr], "nearest",
    );
  }
  const merged = new Map<
    string,
    {
      id: string;
      source_id: string;
      title: string;
      fragment: string;
      score: number;
    }
  >();
  for (const ranking of [lexical, semantic]) {
    for (const [index, row] of ranking.entries()) {
      const id = String(row.id);
      const hit = merged.get(id) ?? {
        id,
        source_id: row.source_id,
        title: row.title,
        fragment: row.fragment,
        score: 0,
      };
      hit.score += 1 / (61 + index);
      merged.set(id, hit);
    }
  }
  return [...merged.values()].sort((a, b) => b.score - a.score).slice(0, 10);
}
