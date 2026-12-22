-- phase: expand
-- The term registry's link health: one row per term per weekly run (plan-link-graph-1218.md, piece 7). The rows are
-- kept, so the history says how long a link has been broken and when it came back.
CREATE TABLE IF NOT EXISTS term_link_checks (
    id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    term_id     text NOT NULL,
    label       text NOT NULL,
    url         text NOT NULL,
    checked_at  timestamptz NOT NULL,
    status      smallint,                              -- the HTTP status; 0 when the page could not be reached at all
    healthy     boolean NOT NULL,
    refused     boolean NOT NULL DEFAULT false,        -- never asked (not a public https page): the reason is in why
    why         text
);
CREATE INDEX IF NOT EXISTS term_link_checks_term ON term_link_checks (term_id, checked_at DESC);
