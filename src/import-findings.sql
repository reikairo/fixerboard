INSERT INTO tracker_issues (project, source_id, title, description, withdrawn)
SELECT project, source_id, title, description, withdrawn
FROM jsonb_to_recordset($1::text::jsonb) AS entry(
    project text, source_id text, title text, description text, withdrawn boolean
)
ON CONFLICT (project, source_id) DO NOTHING
RETURNING source_id;
