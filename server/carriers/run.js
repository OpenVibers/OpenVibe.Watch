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
 */
const { sha256 } = require('../util');

const PERSON = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const END = new Set(['succeeded', 'failed', 'cancelled', 'expired']);
const base = { http_status: null, bytes: null, raw_body_hash: null, etag: null, last_modified: null, body: null, content_type: null, detail: null, error_code: null, notBefore: null };
const MEM_BYTES = 1024 * 1024 * 1024;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const said = (err, fallback) => String((err && (err.detail || err.message)) || fallback).slice(0, 500);
// Run did not answer (no status, a timeout, a 5xx): the job may exist all the same. A 4xx is Run's answer.
const unanswered = (err) => !err || err.status == null || err.status === 408 || err.status >= 500;
// The same JSON whatever order its keys were stored in (jsonb reorders them).
const canonical = (v) => (Array.isArray(v) ? `[${v.map(canonical).join(',')}]`
    : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
        : JSON.stringify(v === undefined ? null : v));

function createRunCarrier({ run, timeoutMs, pollMs = 2000, now = Date.now, sleep = wait }) {
    return {
        name: 'run',
        run: async ({ watch, owner, current = null }) => {
            const src = watch.source || {};
            const projectId = watch.project_id || null;
            if (!PERSON.test(String(owner || ''))) return { ...base, state: 'disabled', error_code: 'run_person_only', detail: 'a run source is a job for a person in their project: the watch must belong to a person. Nothing was sent.' };
            if (!projectId) return { ...base, state: 'disabled', error_code: 'watch.project_required', detail: 'a run source is billed to a project: set project_id to a project you are an admin or owner of. Nothing was sent.' };
            const scope = { subjectId: owner, projectId };
            const startedAt = now();
            const deadline = startedAt + timeoutMs;
            // The watch as it is now: still active, still this owner's run source in this project, the same source the job
            // checks. A read that fails is not "unchanged": it throws, and the caller cancels the job.
            const asked = canonical(src);
            const unchanged = async () => {
                if (!current) return true;
                const row = await current();
                if (!row || row.status !== 'active' || row.owner_sub !== owner || (row.project_id || null) !== projectId) return false;
                const source = typeof row.source === 'string' ? JSON.parse(row.source) : row.source;
                return !!source && source.kind === 'run' && canonical(source) === asked;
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
                limits: { wall_ms: timeoutMs, cpu_ms: timeoutMs, mem_bytes: MEM_BYTES },
                ttl_ms: timeoutMs,
                egress: 'public',
                ...(src.workload ? { requirements: src.workload } : {}),
            };
            let id;
            let seen;
            const submit = () => run.submit({ ...scope, job, idempotencyKey: `watch:${watch.id}:${startedAt}` });
            try {
                let out;
                try {
                    out = await submit();
                } catch (err) {
                    // No answer is not "no job": ask again with the same key and body, which answers the job Run made.
                    if (!unanswered(err) || now() >= deadline) throw err;
                    out = await submit();
                }
                id = out.id;
                seen = out.job;
            } catch (err) {
                const code = err && err.code ? String(err.code) : 'run_unreachable';
                return { ...base, state: err && err.status === 429 ? 'rate_limited' : 'http_error', error_code: code, detail: said(err, 'OpenVibe.Run did not take the job') };
            }
            if (!id) return { ...base, state: 'http_error', error_code: 'run_no_job', detail: 'OpenVibe.Run answered without a job' };
            const cancel = async () => { try { await run.cancel({ ...scope, id }); } catch { /* Run ends it at ttl_ms anyway */ } };

            for (;;) {
                if (seen && seen.project_id && seen.project_id !== projectId) {
                    await cancel();
                    return { ...base, state: 'http_error', error_code: 'run_project_mismatch', detail: `OpenVibe.Run answered job ${id} of another project; its result is not used` };
                }
                if (seen && END.has(seen.state)) break;
                if (now() >= deadline) {
                    await cancel();
                    return { ...base, state: 'timeout', error_code: 'run_timeout', detail: `job ${id} did not finish within ${Math.round(timeoutMs / 1000)} s; it was cancelled` };
                }
                await sleep(Math.max(0, Math.min(pollMs, deadline - now())));
                try {
                    if (!(await unchanged())) { await cancel(); return changed; }
                } catch { await cancel(); return unreadable(); }
                try {
                    seen = await run.read({ ...scope, id });
                } catch (err) {
                    await cancel();
                    return { ...base, state: 'http_error', error_code: err && err.code ? String(err.code) : 'run_read_failed', detail: said(err, `job ${id} could not be read from OpenVibe.Run`) };
                }
                if (!seen || !seen.state) {
                    await cancel();
                    return { ...base, state: 'http_error', error_code: 'run_read_failed', detail: `OpenVibe.Run answered job ${id} without a state` };
                }
            }

            const err = seen.error || {};
            if (seen.state === 'expired') return { ...base, state: 'timeout', error_code: err.code || 'run.job.ttl', detail: said({ detail: err.detail }, `job ${id} expired`) };
            if (seen.state !== 'succeeded') return { ...base, state: 'http_error', error_code: err.code || `run.job.${seen.state}`, detail: said({ detail: err.detail }, `job ${id} ${seen.state}`) };
            try {
                if (!(await unchanged())) return changed;
            } catch { return unreadable(); }
            const result = seen.result === undefined ? null : seen.result;
            const text = typeof result === 'string';
            const body = text ? result : JSON.stringify(result);
            return {
                ...base, state: 'ok', body, content_type: text ? 'text/plain' : 'application/json',
                ...(text ? {} : { document: result }), bytes: Buffer.byteLength(body), raw_body_hash: sha256(body),
            };
        },
    };
}

module.exports = { createRunCarrier };
