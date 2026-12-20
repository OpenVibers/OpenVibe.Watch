'use strict';
/**
 * The term registry's link health, checked weekly (plan-link-graph-1218.md, piece 7: "OpenVibe.Watch checks term
 * targets weekly"). One row per term per run: when it was checked, what answered, and whether the link still works.
 *
 *   const { createTermLinks } = require('./terms-links');
 *   const links = createTermLinks({ db, registryUrl: 'https://openvibe.network', fetchImpl });
 *   await links.run();        // one run: the registry is read, the targets are asked, the rows are written
 *   links.latest();           // the newest row per term (the rows the next slice reads)
 *   links.start();            // the same run, every week
 *
 * The rules:
 * - **The registry is the list.** Only the terms the registry itself publishes are checked; a term that is not in it
 *   is not checked and gets no row.
 * - **A broken link is a row, not an alarm.** Nothing here wakes anybody: the row says what answered, and the history
 *   says how long it has been that way.
 * - **Nothing about a person.** A row carries the term's id, its label and its url - the registry's own fields.
 * - **The rows are kept.** A run never deletes an older row: the history is what says "broken since".
 * - **A registry that cannot be read is no run.** No rows and no zeros: the run says it did not happen.
 * - **The targets are asked through the guard.** The registry's urls are the registry's content, so they go out
 *   through Watch's own outbound guard (server/terms.js): a public name that answers with a private address is
 *   refused at connect time and never asked.
 */
const { readRegistry, checkTargets, guardedTargetFetch } = require('./terms');

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
// One run never asks more than this many targets: the registry is the registry's business, and a run that asks
// everything it finds is a run without an end.
const MAX_TERMS = 500;

function createTermLinks({ db, registryUrl = 'https://openvibe.network', fetchImpl = null, targetFetchImpl = null,
    now = () => Date.now(), intervalMs = WEEK_MS, tickMs = HOUR_MS, log = console }) {
    // The registry is read with the caller's fetch (the registry's address is ours); the targets are asked with
    // the guarded fetch (their addresses are the registry's content, and the guard refuses one that answers with
    // a private address). A caller that hands in one fetch for both keeps that one - it is the caller's own fetch;
    // a caller that hands in none gets the guarded one for the targets.
    const readWith = fetchImpl || globalThis.fetch;
    const askWith = targetFetchImpl || fetchImpl || guardedTargetFetch();
    const insert = db.prepare(`INSERT INTO term_link_checks
        (term_id, label, url, checked_at, status, healthy, refused, why)
        VALUES (@term_id, @label, @url, @checked_at, @status, @healthy, @refused, @why)`);
    const newest = db.prepare(`SELECT DISTINCT ON (term_id) term_id, label, url, checked_at, status, healthy, refused, why
        FROM term_link_checks ORDER BY term_id, checked_at DESC, id DESC`);
    // The week is claimed in the database: the first process that finds the check due takes it, the others find it
    // taken and do nothing. And the due date is that row, not a timer: a release inside the week does not push the
    // next check a week out.
    const claim = db.prepare(`UPDATE term_link_state SET last_run_at = @at
        WHERE id = 1 AND (last_run_at IS NULL OR last_run_at <= @due) RETURNING last_run_at`);
    const release = db.prepare('UPDATE term_link_state SET last_run_at = NULL WHERE id = 1 AND last_run_at = @at');
    let timer = null;

    /** One run: the registry is read, the targets are asked, one row per term is written. */
    async function run() {
        const registry = await readRegistry({ url: registryUrl, fetchImpl: readWith });
        if (!registry) return { ran: false, checked: 0, broken: 0, refused: 0, rows: 0 };
        const all = Array.isArray(registry.terms) ? registry.terms : [];
        const terms = all.slice(0, MAX_TERMS);
        if (all.length > terms.length) log.warn(`[terms] the registry carries ${all.length} terms; this run asked the first ${terms.length}`);
        const health = await checkTargets({ terms, fetchImpl: askWith });
        const broken = new Map((health.broken || []).map((t) => [t.id, t]));
        const refused = new Map((health.refused || []).map((t) => [t.id, t]));
        const at = new Date(now()).toISOString();
        // One run, one transaction: a failure half way through leaves no half run behind.
        let rows = 0;
        await db.tx(async () => {
            for (const t of terms) {
                const b = broken.get(t.id);
                const r = refused.get(t.id);
                await insert.run({
                    term_id: String(t.id), label: String(t.label || t.id), url: String(t.url || ''), checked_at: at,
                    status: b ? (Number(b.status) || 0) : null,
                    healthy: b || r ? 0 : 1,
                    refused: r ? 1 : 0,
                    why: r ? String(r.why || '') : null,
                });
                rows++;
            }
        });
        return { ran: true, checked: health.checked, broken: broken.size, refused: refused.size, rows };
    }

    /**
     * The run, when it is due. The week is claimed first: the first process that finds the check due takes it, the
     * others find it taken and do nothing. A run that did not happen (the registry could not be read) gives the week
     * back, so the next tick tries again.
     */
    async function runIfDue() {
        const at = now();
        const claimed = await claim.get({ at: new Date(at).toISOString(), due: new Date(at - intervalMs).toISOString() });
        if (!claimed) return { ran: false, due: false, checked: 0, broken: 0, refused: 0, rows: 0 };
        const result = await run();
        if (!result.ran) await release.run({ at: claimed.last_run_at });
        return result;
    }

    /** The newest row per term: what the page and the API read. */
    async function latest() {
        return (await newest.all()).map((row) => ({
            term_id: row.term_id, label: row.label, url: row.url,
            checked_at: new Date(row.checked_at).toISOString(),
            status: row.status == null ? null : Number(row.status),
            healthy: Boolean(row.healthy), refused: Boolean(row.refused), why: row.why || null,
        }));
    }

    /** The weekly run. The timer never keeps the process alive. */
    function start() {
        if (timer) return;
        const kick = () => { runIfDue().catch((err) => log.error(`[terms] the weekly link check: ${err.message}`)); };
        // The first tick is now, and every tick after it asks the row whether the week is up: the check happens when
        // it is due, and not seven days after this process happened to start.
        kick();
        timer = setInterval(kick, tickMs);
        timer.unref?.();
    }
    function stop() { if (timer) clearInterval(timer); timer = null; }

    return { run, runIfDue, latest, start, stop, running: () => Boolean(timer) };
}

/**
 * The weekly check, as the service starts it: the run and its timer, ready to be stopped with the service.
 * The service starts this one (server/index.js); the timer never keeps the process alive.
 */
function startTermLinks({ db, registryUrl = 'https://openvibe.network', fetchImpl = null, targetFetchImpl = null, log = console }) {
    const links = createTermLinks({ db, registryUrl, fetchImpl, targetFetchImpl, log });
    links.start();
    return links;
}

module.exports = { createTermLinks, startTermLinks, WEEK_MS };
