-- phase: expand
-- The week the term link check is claimed in (plan-link-graph-1218.md, piece 7). One row: the last run. The first
-- process that finds the check due takes the week; the others find it taken and do nothing. The due date is a row and
-- not a timer, so a release inside the week does not push the next check a week out.
CREATE TABLE IF NOT EXISTS term_link_state (
    id          int PRIMARY KEY,
    last_run_at timestamptz
);
INSERT INTO term_link_state (id, last_run_at) VALUES (1, NULL) ON CONFLICT (id) DO NOTHING;
