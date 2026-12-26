'use strict';

/**
 * Account export and deletion → Watch (ADR-033; openvibe-sdk/account-data). What Watch holds about a person:
 *
 *   watches       their watches (owner_sub), with everything that hangs under a watch: its check runs, observations
 *                 and conditional-GET state. Exported (the watch definitions, and how many checks and observations
 *                 each has) and deleted whole.
 *   web_sessions  their sign-in sessions on openvibe.watch (hashed cookie tokens): deleted, never exported.
 *
 * The watches go in extraErase, not the table map: their rows are found by watch id, so the children go first.
 * updated_by on someone else's watch (a staff edit) becomes NULL, and so does updated_by on a provider-rate source (the
 * person who last enabled or paused it): the source stays, the name goes. No secret is exported.
 */
const { createAccountData, TOPICS } = require('openvibe-sdk/account-data');

const TABLES = [
    { table: 'web_sessions', subject: 'subject', file: null },
    { table: 'watches', subject: 'updated_by', file: null, erase: { anonymize: {} } },
    { table: 'provider_rate_sources', subject: 'updated_by', file: null, erase: { anonymize: {} } },
];

async function extraExport(db, subject) {
    const watches = await db.many(`SELECT w.id, w.project_id, w.name, w.status, w.source, w.cadence, w.extraction, w.comparison, w.condition,
            w.action, w.budget, w.retention, w.labels, w.last_check_at, w.last_success_at, w.last_state, w.created_at, w.updated_at, w.deleted_at,
            (SELECT count(*)::int FROM check_runs c WHERE c.watch_id = w.id) AS check_runs,
            (SELECT count(*)::int FROM observations o WHERE o.watch_id = w.id) AS observations
        FROM watches w WHERE w.owner_sub = $1 ORDER BY w.created_at DESC LIMIT 5000`, [subject]);
    return watches.length ? [{ name: 'watches.json', content: watches }] : [];
}

async function extraErase(t, subjects, counts) {
    // Sharing (design 2026-11-06, step 6): the person's share rows and default go, and so do their memberships in
    // somebody else's shared watch, or a deleted account would linger in a member list. Children first.
    for (const subject of subjects) {
        const id = String(subject).replace(/^user:/, '');
        await t.exec('DELETE FROM watch_share_defaults WHERE subject = $1', [id]);
        await t.exec("DELETE FROM share_members WHERE service='watch' AND subject->>'id' = $1", [id]);
        await t.exec("DELETE FROM share_transfers WHERE service='watch' AND (from_subject->>'id' = $1 OR to_subject->>'id' = $1)", [id]);
        await t.exec("DELETE FROM share_access_requests WHERE service='watch' AND subject->>'id' = $1", [id]);
    }
    for (const subject of subjects) {
        const id = String(subject).replace(/^user:/, '');
        const owned = await t.many("SELECT resource_id FROM shares WHERE service='watch' AND owner_subject->>'id' = $1", [id]);
        for (const row of owned) {
            await t.exec("DELETE FROM share_members WHERE service='watch' AND resource_id=$1", [row.resource_id]);
            await t.exec("DELETE FROM share_transfers WHERE service='watch' AND resource_id=$1", [row.resource_id]);
            await t.exec("DELETE FROM share_access_requests WHERE service='watch' AND resource_id=$1", [row.resource_id]);
            await t.exec("DELETE FROM shares WHERE service='watch' AND resource_id=$1", [row.resource_id]);
        }
    }
    const mine = '(SELECT id FROM watches WHERE owner_sub = ANY($1::text[]))';
    counts.add(counts.erased, 'observations', await t.exec(`DELETE FROM observations WHERE watch_id IN ${mine}`, [subjects]));
    counts.add(counts.erased, 'check_runs', await t.exec(`DELETE FROM check_runs WHERE watch_id IN ${mine}`, [subjects]));
    counts.add(counts.erased, 'action_runs', await t.exec(`DELETE FROM action_runs WHERE watch_id IN ${mine}`, [subjects]));
    counts.add(counts.erased, 'watch_endpoint_state', await t.exec(`DELETE FROM watch_endpoint_state WHERE watch_id IN ${mine}`, [subjects]));
    counts.add(counts.erased, 'webhook_secrets', await t.exec(`DELETE FROM webhook_secrets WHERE watch_id IN ${mine}`, [subjects]));
    counts.add(counts.erased, 'watches', await t.exec('DELETE FROM watches WHERE owner_sub = ANY($1::text[])', [subjects]));
}

/** The account-data handle for Watch's database (server/db.js). */
function create({ db, log = console } = {}) {
    return createAccountData({ db, service: 'watch', tables: TABLES, extraExport, extraErase, log });
}

module.exports = { create, TABLES, TOPICS };
