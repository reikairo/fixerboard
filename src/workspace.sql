CREATE TABLE IF NOT EXISTS tracker_projects (name text PRIMARY KEY);
INSERT INTO tracker_projects(name) SELECT DISTINCT project FROM tracker_issues ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS tracker_report_prefixes (
  prefix text PRIMARY KEY CHECK (prefix ~ '^[A-Z][A-Z0-9]*$' AND prefix <> 'FB'),
  project text NOT NULL REFERENCES tracker_projects(name)
);
INSERT INTO tracker_report_prefixes(prefix, project)
SELECT split_part(source_id, '-', 1), min(project) FROM tracker_issues
WHERE source_id ~ '^[A-Z][A-Z0-9]*-[0-9]+$' AND source_id NOT LIKE 'FB-%'
GROUP BY split_part(source_id, '-', 1) HAVING count(DISTINCT project) = 1
ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS tracker_iterations (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project text NOT NULL REFERENCES tracker_projects,
  name text NOT NULL,
  UNIQUE(project, name),
  UNIQUE(project, id)
);
ALTER TABLE tracker_issues ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'open'
  CHECK (status IN ('open','active','deferred','done'));
ALTER TABLE tracker_issues ADD COLUMN IF NOT EXISTS assignee text;
ALTER TABLE tracker_issues ADD COLUMN IF NOT EXISTS next_step text NOT NULL DEFAULT '';
ALTER TABLE tracker_issues ADD COLUMN IF NOT EXISTS component text NOT NULL DEFAULT '';
ALTER TABLE tracker_issues ADD COLUMN IF NOT EXISTS bug_type text NOT NULL DEFAULT '';
CREATE TABLE IF NOT EXISTS tracker_bug_types (
  project text NOT NULL REFERENCES tracker_projects(name),
  bug_type text NOT NULL CHECK (length(bug_type) BETWEEN 1 AND 120),
  code text NOT NULL DEFAULT '',
  category text NOT NULL DEFAULT '',
  description text NOT NULL,
  example text NOT NULL DEFAULT '',
  distinction text NOT NULL DEFAULT '',
  revision integer NOT NULL DEFAULT 1,
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(project, bug_type)
);
CREATE UNIQUE INDEX IF NOT EXISTS tracker_bug_type_code ON tracker_bug_types(project, lower(code)) WHERE code <> '';
ALTER TABLE tracker_issues ADD COLUMN IF NOT EXISTS severity integer NOT NULL DEFAULT 0 CHECK (severity BETWEEN 0 AND 3);
ALTER TABLE tracker_issues ADD COLUMN IF NOT EXISTS version text NOT NULL DEFAULT '';
ALTER TABLE tracker_issues ADD COLUMN IF NOT EXISTS guest_visible boolean NOT NULL DEFAULT false;
ALTER TABLE tracker_issues ALTER COLUMN guest_visible SET DEFAULT true;
ALTER TABLE tracker_issues ADD COLUMN IF NOT EXISTS iteration_id integer REFERENCES tracker_iterations;
ALTER TABLE tracker_issues ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE tracker_issues ADD COLUMN IF NOT EXISTS revision integer NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS tracker_queue ON tracker_issues(project,status,assignee);
CREATE INDEX IF NOT EXISTS tracker_search ON tracker_issues USING gin
  (to_tsvector('simple', title || ' ' || description));
CREATE TABLE IF NOT EXISTS tracker_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  issue_id bigint NOT NULL REFERENCES tracker_issues,
  actor text NOT NULL, kind text NOT NULL, body text NOT NULL, guest_visible boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tracker_history ON tracker_events(issue_id,id);
CREATE TABLE IF NOT EXISTS tracker_files (
  event_id bigint PRIMARY KEY REFERENCES tracker_events,
  name text NOT NULL, content bytea NOT NULL
);
CREATE TABLE IF NOT EXISTS tracker_shares (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project text NOT NULL REFERENCES tracker_projects,
  label text NOT NULL, digest text UNIQUE NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS tracker_credentials (
  id text PRIMARY KEY, public_key text NOT NULL, counter bigint NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS tracker_challenges (
  token text PRIMARY KEY, kind text NOT NULL, challenge text NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS tracker_sessions (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  digest text NOT NULL UNIQUE, label text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS tracker_snapshots (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  issue_id bigint NOT NULL REFERENCES tracker_issues,
  url text NOT NULL, payload jsonb NOT NULL, fetched_at timestamptz NOT NULL DEFAULT now(),
  publicly_readable boolean NOT NULL, guest_visible boolean NOT NULL DEFAULT false,
  UNIQUE(issue_id,url)
);
CREATE TABLE IF NOT EXISTS tracker_vectors (
  doc_key text NOT NULL, model text NOT NULL, digest text NOT NULL, embedding real[] NOT NULL,
  PRIMARY KEY(doc_key,model)
);
DELETE FROM tracker_vectors WHERE model IN ('intfloat/multilingual-e5-small','BAAI/bge-m3');
CREATE SEQUENCE IF NOT EXISTS tracker_source_seq;
CREATE TABLE IF NOT EXISTS tracker_nonces (
  device text NOT NULL, nonce text NOT NULL, expires_at timestamptz NOT NULL, PRIMARY KEY(device,nonce)
);
CREATE INDEX IF NOT EXISTS tracker_nonce_expiry ON tracker_nonces(expires_at);
CREATE TABLE IF NOT EXISTS tracker_maintainers (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project text NOT NULL REFERENCES tracker_projects,
  name text NOT NULL,
  invite_digest text UNIQUE,
  expires_at timestamptz NOT NULL DEFAULT now()+interval '7 days',
  UNIQUE(project,name)
);
CREATE TABLE IF NOT EXISTS tracker_maintainer_keys (
  id text PRIMARY KEY, public_key text NOT NULL, counter bigint NOT NULL,
  maintainer_id integer NOT NULL REFERENCES tracker_maintainers ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS tracker_maintainer_sessions (
  digest text PRIMARY KEY, maintainer_id integer NOT NULL REFERENCES tracker_maintainers ON DELETE CASCADE
);
ALTER TABLE tracker_challenges ADD COLUMN IF NOT EXISTS maintainer_id integer REFERENCES tracker_maintainers ON DELETE CASCADE;
ALTER TABLE tracker_issues ADD COLUMN IF NOT EXISTS project_priority numeric;
ALTER TABLE tracker_issues ADD COLUMN IF NOT EXISTS project_state text NOT NULL DEFAULT '';
ALTER TABLE tracker_issues ADD COLUMN IF NOT EXISTS project_contact text NOT NULL DEFAULT '';
ALTER TABLE tracker_issues ADD COLUMN IF NOT EXISTS fix_revision text NOT NULL DEFAULT '';
ALTER TABLE tracker_issues ADD COLUMN IF NOT EXISTS submission integer NOT NULL DEFAULT 0;
ALTER TABLE tracker_issues ADD COLUMN IF NOT EXISTS verifier text NOT NULL DEFAULT '';
ALTER TABLE tracker_issues ADD COLUMN IF NOT EXISTS resolution text NOT NULL DEFAULT '';
CREATE TABLE IF NOT EXISTS tracker_issue_links (
  issue_id bigint NOT NULL REFERENCES tracker_issues,
  url text NOT NULL, note text NOT NULL, PRIMARY KEY(issue_id,url)
);

CREATE TABLE IF NOT EXISTS tracker_statistics (
  minute integer NOT NULL,
  sample_id uuid NOT NULL,
  activity jsonb,
  cpu_percent real,
  memory_bytes bigint,
  model_read_bytes bigint,
  PRIMARY KEY(minute, sample_id)
);

CREATE TABLE IF NOT EXISTS tracker_search_traces (
  minute integer NOT NULL,
  sample_id uuid NOT NULL,
  id uuid NOT NULL,
  duration_us bigint NOT NULL,
  detail jsonb NOT NULL,
  PRIMARY KEY(minute, sample_id, id),
  FOREIGN KEY(minute, sample_id) REFERENCES tracker_statistics ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS tracker_traces_longest ON tracker_search_traces(duration_us DESC, id);

-- Imported reports use a labelled original issue. Ignore incidental links in prose.
ALTER TABLE tracker_issues ADD COLUMN IF NOT EXISTS original_github_issue text
  GENERATED ALWAYS AS (lower((regexp_match(description,
    $pattern$\[Original (?:[a-zA-Z0-9_.-]+ )?issue #([1-9][0-9]*)\]\((https://github[.]com/[a-zA-Z0-9_-]+/[a-zA-Z0-9_.-]+/issues/\1)/?\)$pattern$, 'i'))[2])) STORED;

CREATE TABLE IF NOT EXISTS tracker_github_poll (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  next_at timestamptz NOT NULL
);
INSERT INTO tracker_github_poll(next_at) VALUES ('epoch') ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS tracker_github_status (
  url text PRIMARY KEY,
  checked_at timestamptz NOT NULL DEFAULT now(),
  closed_at text,
  reason text
);
CREATE TABLE IF NOT EXISTS tracker_github_dismissals (
  issue_id bigint NOT NULL REFERENCES tracker_issues ON DELETE CASCADE,
  url text NOT NULL,
  closed_at text NOT NULL,
  PRIMARY KEY (issue_id, url)
);

CREATE OR REPLACE VIEW tracker_github_sources AS
  SELECT issue_id, url, true AS shared FROM tracker_issue_links WHERE url LIKE '%/issues/%'
  UNION ALL
  SELECT issue_id, url, guest_visible FROM tracker_snapshots
    WHERE publicly_readable OR payload->>'state'='link'
  UNION ALL
  SELECT id, original_github_issue, true FROM tracker_issues WHERE original_github_issue IS NOT NULL;

CREATE OR REPLACE VIEW tracker_github_pending AS
  SELECT s.issue_id, s.url, g.closed_at, g.reason, bool_or(s.shared) AS shared
  FROM tracker_github_sources s
  JOIN tracker_issues i ON i.id=s.issue_id
  JOIN tracker_github_status g ON g.url=s.url
  WHERE NOT i.withdrawn AND i.status<>'done' AND g.closed_at IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM tracker_github_dismissals d WHERE d.issue_id=s.issue_id
                    AND d.url=s.url AND d.closed_at=g.closed_at)
  GROUP BY s.issue_id, s.url, g.closed_at, g.reason;
