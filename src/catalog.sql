CREATE TABLE IF NOT EXISTS tracker_issues (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    project text NOT NULL,
    source_id text NOT NULL,
    title text NOT NULL,
    description text NOT NULL,
    withdrawn boolean NOT NULL DEFAULT false,
    UNIQUE (project, source_id)
);
