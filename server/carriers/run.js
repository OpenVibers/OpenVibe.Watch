'use strict';
/**
 * The run carrier (plan T18 step 6): the last, expensive rung. A `run` source is checked by ONE bounded browser job on
 * OpenVibe.Run, for the watch's owner inside the watch's project; Watch itself never drives a browser.
 *
 *   source: { kind: 'run', runtime: 'browser', url?, steps: [...], workload? }
 *
 * Off unless WATCH_RUN_CARRIER=1 and Watch has a Run client; then choose() (carriers/index.js) answers
 * watch.carrier_unavailable and nothing leaves this process, exactly as before. When on:
 *
 *   - the owner must be a person (usr_…) and the watch must name a project: the job is billed to that project and Run
 *     asks Network again that the person may use it. Neither is sent otherwise.
 *   - the job is { class: 'browser', args: { url, steps } }, its limits and ttl_ms both the carrier's timeout, so Run
 *     ends it on its own even if Watch is gone; egress public; the idempotency key is the watch and this check's start,
 *     so a repeated submit answers the same job. A submit that got no answer (a timeout, a lost connection, a 5xx) may
 *     still have made the job: it is sent once more, identical, and Run answers that job instead of a second one.
 *   - Watch reads the job (run.job.read) until an end state or the timeout. Before every read and before using the
 *     result it reads the watch again: a watch paused, deleted, given to another project or owner, or whose source was
 *     edited (another URL or steps, or no longer a run source) cancels the job and states nothing; so does a read of
 *     the watch that fails. A timeout cancels the job (run.job.cancel) and is `timeout`.
 *   - succeeded → ok with the job's result (a string is the body; anything else is a JSON document); failed and
 *     cancelled → http_error, expired → timeout, each with Run's own code. A read that fails is http_error, never "still
 *     queued" and never a value. A job of another project is refused.
 *
 * Cost and budget (plan 234): every answer after a job may have been made carries `run_seconds`, what the job used as
 * Run's usage.seconds says, or the job's whole limit when Run did not say (a timeout, a lost reply, a failed read):
 * an unknown cost is never counted as free, and a refusal of the repeated submit does not undo the unanswered first
 * one. check.js records it on the check run (check_runs.run_seconds). Before a job is sent the watch's budget is read:
 *   - budget.checks_per_day is required (watch.run_budget_required): at most that many Run jobs in the last 24 hours,
 *     counted from check_runs; one more is budget_exceeded (watch.run_budget_spent). A count that fails sends nothing.
 *   - budget.max_runtime_ms, when set, shortens the job's limits, its ttl_ms and Watch's wait below the carrier's timeout.
 *   - a budget edited while the job waits is a changed watch, like an edited source.
 */
const { sha256 } = require('../util');

const PERSON = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const END = new Set(['succeeded', 'failed', 'cancelled', 'expired']);
const base = { http_status: null, bytes: null, raw_body_hash: null, etag: null, last_modified: null, body: null, content_type: null, detail: null, error_code: null, notBefore: null };
const MEM_BYTES = 1024 * 1024 * 1024;

const DAY_MS = 24 * 3600 * 1000;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const said = (err, fallback) => String((err && (err.detail || err.message)) || fallback).slice(0, 500);
// Run did not answer (no status, a timeout, a 5xx): the job may exist all the same. A 4xx is Run's answer.
const unanswered = (err) => !err || err.status == null || err.status === 408 || err.status >= 500;
// The same JSON whatever order its keys were stored in (jsonb reorders them).
const canonical = (v) => (Array.isArray(v) ? `[${v.map(canonical).join(',')}]`
    : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
        : JSON.stringify(v === undefined ? null : v));

/** What this watch's Run jobs used in the 24 hours before `at`: { jobs, seconds } from check_runs (a row with run_seconds). */
function createRunSpent(db) {
    const q = db.prepare("SELECT count(*)::int AS jobs, COALESCE(SUM(run_seconds), 0) AS seconds FROM check_runs WHERE watch_id = ? AND carrier = 'run' AND run_seconds IS NOT NULL AND started_at >= ?");
    return async (watchId, at) => {
        const row = await q.get(watchId, at - DAY_MS);
        return { jobs: Number(row.jobs), seconds: Number(row.seconds) };
    };
}

const parsed = (v) => (typeof v === 'string' ? JSON.parse(v) : v);

function createRunCarrier({ run, timeoutMs, pollMs = 2000, now = Date.now, sleep = wait, spent = null }) {
    return {
        name: 'run',
        run: async ({ watch, owner, current = null }) => {
            const src = watch.source || {};
            const projectId = watch.project_id || null;
            if (!PERSON.test(String(owner || ''))) return { ...base, state: 'disabled', error_code: 'run_person_only', detail: 'a run source is a job for a person in their project: the watch must belong to a person. Nothing was sent.' };
            if (!projectId) return { ...base, state: 'disabled', error_code: 'watch.project_required', detail: 'a run source is billed to a project: set project_id to a project you are an admin or owner of. Nothing was sent.' };
            const scope = { subjectId: owner, projectId };
            const budget = watch.budget || {};
            const perDay = budget.checks_per_day;
            if (!(Number.isInteger(perDay) && perDay >= 1)) return { ...base, state: 'skipped', error_code: 'watch.run_budget_required', detail: 'a run source needs a daily limit: set budget.checks_per_day to 1 or more. Nothing was sent.' };
            const startedAt = now();
            // The watch's own limit for one check, never longer than the carrier's.
            const limitMs = Number.isInteger(budget.max_runtime_ms) && budget.max_runtime_ms > 0 ? Math.min(timeoutMs, budget.max_runtime_ms) : timeoutMs;
            const deadline = startedAt + limitMs;
            const limitSeconds = limitMs / 1000;
            // What the job used: Run's usage.seconds, or the whole limit when Run did not say.
            const usedBy = (j) => {
                const s = j && j.usage ? Number(j.usage.seconds) : NaN;
                return typeof (j && j.usage && j.usage.seconds) === 'number' && Number.isFinite(s) && s >= 0 ? s : limitSeconds;
            };
            let used = null;
            try {
                if (typeof spent !== 'function') throw new Error('no usage reader');
                used = await spent(watch.id, startedAt);
                if (!used || !Number.isFinite(used.jobs)) throw new Error('no count');
            } catch {
                return { ...base, state: 'http_error', error_code: 'watch.run_budget_unreadable', detail: "this watch's Run jobs of the last 24 hours could not be counted. Nothing was sent." };
            }
            if (used.jobs >= perDay) {
                return { ...base, state: 'budget_exceeded', error_code: 'watch.run_budget_spent', detail: `this watch's Run budget is spent: ${used.jobs} of ${perDay} jobs in the last 24 hours (${Math.round(used.seconds * 10) / 10} s). Nothing was sent.` };
            }
            // The watch as it is now: still active, still this owner's run source in this project, the same source the job
            // checks. A read that fails is not "unchanged": it throws, and the caller cancels the job.
            const asked = canonical(src);
            const askedBudget = canonical(budget);
            const unchanged = async () => {
                if (!current) return true;
                const row = await current();
                if (!row || row.status !== 'active' || row.owner_sub !== owner || (row.project_id || null) !== projectId) return false;
                const source = parsed(row.source);
                return !!source && source.kind === 'run' && canonical(source) === asked && canonical(parsed(row.budget) || {}) === askedBudget;
            };
            const changed = { ...base, state: 'disabled', error_code: 'watch_changed', detail: 'the watch was paused, deleted, moved or edited while Run checked it: its job was cancelled and nothing was stated' };
            // Watch's own database error is not the owner's to read: the run says what happened, not the driver's words.
            const unreadable = () => ({ ...base, state: 'http_error', error_code: 'watch_unreadable', detail: 'the watch could not be read again while Run checked it: its job was cancelled and nothing was stated' });

            try {
                if (!(await unchanged())) return { ...changed, detail: 'the watch changed before its Run job was sent. Nothing was sent.' };
            } catch {
                return { ...unreadable(), detail: 'the watch could not be read again before its Run job was sent. Nothing was sent.' };
            }
            const job = {
                class: 'browser',
                args: { url: src.url || null, steps: src.steps },
                limits: { wall_ms: limitMs, cpu_ms: limitMs, mem_bytes: MEM_BYTES },
                ttl_ms: limitMs,
                egress: 'public',
                ...(src.workload ? { requirements: src.workload } : {}),
            };
            let id;
            let seen;
            const submit = () => run.submit({ ...scope, job, idempotencyKey: `watch:${watch.id}:${startedAt}` });
            // A submit that got no answer may have made the job. That stays true until Run hands the job back: a refusal
            // of the second ask (a 429, a 4xx) says nothing about the first, so it does not make the check free.
            let uncertain = false;
            try {
                let out;
                try {
                    out = await submit();
                } catch (err) {
                    // No answer is not "no job": ask again with the same key and body, which answers the job Run made.
                    if (!unanswered(err) || now() >= deadline) throw err;
                    uncertain = true;
                    out = await submit();
                }
                id = out.id;
                seen = out.job;
            } catch (err) {
                const code = err && err.code ? String(err.code) : 'run_unreachable';
                // Run's refusal of the only ask made no job; a submit that never got an answer may have, and counts as the
                // whole limit, whatever the ask after it was answered.
                const mayExist = uncertain || unanswered(err);
                const detail = said(err, 'OpenVibe.Run did not take the job');
                return {
                    ...base, state: err && err.status === 429 ? 'rate_limited' : 'http_error', error_code: code,
                    detail: uncertain && !unanswered(err) ? `${detail} (after a submit that got no answer, which may have made the job: it counts as the whole limit)`.slice(0, 500) : detail,
                    run_seconds: mayExist ? limitSeconds : null,
                };
            }
            if (!id) return { ...base, state: 'http_error', error_code: 'run_no_job', detail: 'OpenVibe.Run answered without a job', run_seconds: limitSeconds };
            // The job after the cancel says what it used, when Run answers it; otherwise the whole limit counts.
            let cancelled = null;
            const cancel = async () => { try { const j = await run.cancel({ ...scope, id }); if (j && END.has(j.state)) cancelled = j; } catch { /* Run ends it at ttl_ms anyway */ } };
            const after = (out) => ({ ...out, run_seconds: cancelled ? usedBy(cancelled) : limitSeconds });
            try {
                return await follow();
            } catch {
                // Whatever broke here, the job was sent: it is cancelled and still counted.
                await cancel();
                return after({ ...base, state: 'http_error', error_code: 'internal', detail: `job ${id} could not be followed; it was cancelled` });
            }

            async function follow() {
                for (;;) {
                    if (seen && seen.project_id && seen.project_id !== projectId) {
                        await cancel();
                        return after({ ...base, state: 'http_error', error_code: 'run_project_mismatch', detail: `OpenVibe.Run answered job ${id} of another project; its result is not used` });
                    }
                    if (seen && END.has(seen.state)) break;
                    if (now() >= deadline) {
                        await cancel();
                        return after({ ...base, state: 'timeout', error_code: 'run_timeout', detail: `job ${id} did not finish within ${Math.round(limitMs / 1000)} s; it was cancelled` });
                    }
                    await sleep(Math.max(0, Math.min(pollMs, deadline - now())));
                    try {
                        if (!(await unchanged())) { await cancel(); return after(changed); }
                    } catch { await cancel(); return after(unreadable()); }
                    try {
                        seen = await run.read({ ...scope, id });
                    } catch (err) {
                        await cancel();
                        return after({ ...base, state: 'http_error', error_code: err && err.code ? String(err.code) : 'run_read_failed', detail: said(err, `job ${id} could not be read from OpenVibe.Run`) });
                    }
                    if (!seen || !seen.state) {
                        await cancel();
                        return after({ ...base, state: 'http_error', error_code: 'run_read_failed', detail: `OpenVibe.Run answered job ${id} without a state` });
                    }
                }

                const err = seen.error || {};
                const run_seconds = usedBy(seen);
                if (seen.state === 'expired') return { ...base, state: 'timeout', error_code: err.code || 'run.job.ttl', detail: said({ detail: err.detail }, `job ${id} expired`), run_seconds };
                if (seen.state !== 'succeeded') return { ...base, state: 'http_error', error_code: err.code || `run.job.${seen.state}`, detail: said({ detail: err.detail }, `job ${id} ${seen.state}`), run_seconds };
                try {
                    if (!(await unchanged())) return { ...changed, run_seconds };
                } catch { return { ...unreadable(), run_seconds }; }
                const result = seen.result === undefined ? null : seen.result;
                const text = typeof result === 'string';
                const body = text ? result : JSON.stringify(result);
                return {
                    ...base, state: 'ok', body, content_type: text ? 'text/plain' : 'application/json',
                    ...(text ? {} : { document: result }), bytes: Buffer.byteLength(body), raw_body_hash: sha256(body), run_seconds,
                };
            }
        },
    };
}

module.exports = { createRunCarrier, createRunSpent };
