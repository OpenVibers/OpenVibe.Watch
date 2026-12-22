-- phase: expand
-- The week the term link check is claimed in (plan-link-graph-1218.md, piece 7). One row: the last successful run,
-- the claim (a short lease, so a run that died does not hold the week) and the cursor (where the next run carries
-- on). The first process that finds the check due claims it; the others find it taken and do nothing. The due date is
-- a row and not a timer, so a release inside the week does not push the next check a week out.
CREATE TABLE IF NOT EXISTS term_link_state (
    id          int PRIMARY KEY,
    last_run_at timestamptz,
    claimed_at  timestamptz,
    claim_id    uuid,
    cursor      text
);
INSERT INTO term_link_state (id, last_run_at, claimed_at, cursor) VALUES (1, NULL, NULL, NULL) ON CONFLICT (id) DO NOTHING;
