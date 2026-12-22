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
const { randomUUID } = require('node:crypto');
const { readRegistry, checkTargets, guardedTargetFetch, DEFAULT_TIMEOUT_MS } = require('./terms');

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
// One run never asks more than this many targets: the registry is the registry's business, and a run that asks
// everything it finds is a run without an end.
const MAX_TERMS = 500;
// Every ask of a run - the registry, and each target - is given this long before the check gives up on it. The run
// passes it in, so the bound the lease is sized from is the bound the run really uses.
const ASK_TIMEOUT_MS = DEFAULT_TIMEOUT_MS;
// The lease of a run: a run that died (a rejected transaction, a process that was restarted) lets go of it, so a
// broken week is a retry and not a silent skip. It has to outlive the longest a run that is still alive can last,
// or the next tick takes the week from under it and asks every target a second time: the registry read and every
// target with its whole timeout (MAX_TERMS + 1 asks), and half an hour for the database.
const CLAIM_MS = (MAX_TERMS + 1) * ASK_TIMEOUT_MS + 30 * 60 * 1000;

/** The terms in the order the registry gives them: by their id, so the cursor means the same thing every run. */
function byId(a, b) {
    const x = String(a?.id || '');
    const y = String(b?.id || '');
    return x < y ? -1 : x > y ? 1 : 0;
}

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
    //
    // The claim is a lease - longer than the longest a run can last - and the last success is written with the rows,
    // so a run that died does not hold the week: the lease expires and the next process takes it again.
    const claim = db.prepare(`UPDATE term_link_state SET claimed_at = @at, claim_id = @lease
        WHERE id = 1 AND (claimed_at IS NULL OR claimed_at <= @expired)
          AND (@force OR last_run_at IS NULL OR last_run_at <= @due) RETURNING cursor`);
    const release = db.prepare('UPDATE term_link_state SET claimed_at = NULL, claim_id = NULL WHERE id = 1 AND claim_id = @lease');
    const lock = db.prepare('SELECT id FROM term_link_state WHERE id = 1 AND claim_id = @lease FOR UPDATE');
    const finish = db.prepare(`UPDATE term_link_state SET last_run_at = @at, claimed_at = NULL, claim_id = NULL, cursor = @cursor
        WHERE id = 1 AND claim_id = @lease AND claimed_at > @expired RETURNING id`);
    const skipped = (detail = {}) => ({ ran: false, checked: 0, broken: 0, refused: 0, rows: 0, ...detail });
    const iso = (ms) => new Date(ms).toISOString();
    const lost = new Error('term link lease no longer held');
    let timer = null, active = null, stopped = false;

    /** Every run, including a manual run, takes the same lease. Only the interval can be bypassed. */
    async function runClaimed(force, signal) {
        const lease = randomUUID();
        const claimedAt = now();
        const claimed = await claim.get({
            lease, at: iso(claimedAt), expired: iso(claimedAt - CLAIM_MS), due: iso(claimedAt - intervalMs), force,
        });
        if (!claimed) return skipped({ due: false });
        try {
            signal.throwIfAborted();
            const registry = await readRegistry({ url: registryUrl, fetchImpl: readWith, timeoutMs: ASK_TIMEOUT_MS, signal });
            signal.throwIfAborted();
            if (!registry) {
                log.warn('[terms] the registry could not be read; no run this time');
                await release.run({ lease });
                return skipped();
            }
            const all = registry.terms;
            const cursor = claimed.cursor ?? null;
            const sorted = all.slice().sort(byId);
            const start = cursor ? sorted.findIndex((t) => byId(t, { id: cursor }) > 0) : 0;
            const rest = start < 0 ? sorted : sorted.slice(start);
            const terms = rest.slice(0, MAX_TERMS);
            // At the end, start next time at the first term. Otherwise continue from this batch's last id.
            const last = terms.length && terms.length < rest.length ? terms[terms.length - 1].id : null;
            if (all.length > terms.length) log.warn('[terms] the registry carries ' + all.length + ' terms; this run asked ' + terms.length + ' of them, from ' + (cursor || 'the first'));
            const health = await checkTargets({ terms, fetchImpl: askWith, timeoutMs: ASK_TIMEOUT_MS, signal });
            signal.throwIfAborted();
            // Lock before any history insert, then recheck expiry on completion within the same transaction.
            // A takeover and these writes cannot both win. Shutdown or lease loss rolls back all rows.
            await db.tx(async () => {
                if (!await lock.get({ lease }) || now() - claimedAt >= CLAIM_MS) throw lost;
                const checkedAt = iso(now());
                const outcomes = new Map(health.outcomes.map((r) => [r.id, r]));
                for (const t of terms) {
                    signal.throwIfAborted();
                    const r = outcomes.get(t.id);
                    await insert.run({
                        term_id: t.id, label: t.label, url: t.url, checked_at: checkedAt,
                        status: r.status, healthy: r.healthy ? 1 : 0, refused: r.refused ? 1 : 0, why: r.why,
                    });
                }
                signal.throwIfAborted();
                const finishedAt = now();
                if (!await finish.get({ lease, at: iso(finishedAt), expired: iso(finishedAt - CLAIM_MS), cursor: last })) throw lost;
                signal.throwIfAborted();
            });
            return { ran: true, checked: health.checked, broken: health.broken.length, refused: health.refused.length, rows: terms.length };
        } catch (err) {
            if (signal.aborted || err === lost) {
                await release.run({ lease });
                return skipped(signal.aborted ? { interrupted: true } : { due: false });
            }
            // A failed transaction is not success. Its lease still expires if the connection or process died.
            throw err;
        }
    }

    function launch(force) {
        if (stopped || active) return Promise.resolve(skipped({ due: false }));
        const controller = new AbortController();
        const task = runClaimed(force, controller.signal).finally(() => { active = null; });
        active = { controller, task };
        return task;
    }

    const run = () => launch(true);
    const runIfDue = () => launch(false);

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
        stopped = false;
        const kick = () => { runIfDue().catch((err) => log.error(`[terms] the weekly link check: ${err.message}`)); };
        // The first tick is now, and every tick after it asks the row whether the week is up: the check happens when
        // it is due, and not seven days after this process happened to start.
        kick();
        timer = setInterval(kick, tickMs);
        timer.unref?.();
    }
    async function stop() {
        stopped = true;
        if (timer) clearInterval(timer);
        timer = null;
        const current = active;
        if (current) {
            current.controller.abort();
            // The caller/timer reports any run failure; shutdown must still drain the other services.
            await current.task.catch(() => {});
        }
    }

    return { run, runIfDue, latest, start, stop, running: () => Boolean(timer) };
}

/**
 * The weekly check, as the service starts it: the run and its timer, ready to be stopped with the service.
 * The service starts this one (server/index.js); the timer never keeps the process alive.
 */
function startTermLinks({ db, registryUrl = 'https://openvibe.network', fetchImpl = null, targetFetchImpl = null,
    now = null, intervalMs = null, tickMs = null, log = console, enabled = true }) {
    // The clock and the periods come from the caller: the service starts this one, and the service is what knows
    // what time it is and how often the check may ask the registry. A caller that says nothing gets the defaults.
    const options = { db, registryUrl, fetchImpl, targetFetchImpl, log };
    if (now) options.now = now;
    if (intervalMs) options.intervalMs = intervalMs;
    if (tickMs) options.tickMs = tickMs;
    const links = createTermLinks(options);
    // A worker that is off asks nothing: no claim, no targets, no rows. The service passes its own switch
    // (server/index.js); a caller that passes none gets the weekly run.
    if (enabled) links.start();
    return links;
}

module.exports = { createTermLinks, startTermLinks, WEEK_MS };
