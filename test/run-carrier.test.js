'use strict';
/**
 * The run carrier (plan T18 step 6, server/carriers/run.js): a run source checked by one bounded browser job on
 * OpenVibe.Run, for the watch's person owner in the watch's project. Off by default, and then nothing is sent; on, the
 * job carries the owner, the project and the timeout, a timeout cancels it, a watch paused while it waits states
 * nothing, a failed read is a failure (never a value), and two checks at once send one job.
 */
const assert = require('assert');
const { boot, suite, newUser, newAgent } = require('./helpers');
const { createCarriers } = require('../server/carriers');
const { createRunCarrier } = require('../server/carriers/run');

const t = suite('run-carrier');
const P = 'prj_01JAB2C3D4E5F6G7H8J9K0MNPQ';
const PERSON = { sub: newUser() };
const TIMEOUT = 5000;

// A clock the carrier's waits move on: each poll's sleep advances it, so a timeout needs no real time.
let clock = Date.parse('2026-12-23T10:00:00Z');
let onSleep = null;
const runSleep = async (ms) => { clock += ms; if (onSleep) await onSleep(); };

// OpenVibe.Run, as server/run-jobs.js createRunJobs would reach it.
const calls = [];
let reads = [];          // what each read answers, in order (an Error is thrown); the last one repeats
let submitGate = null;   // a promise the submit waits for (two checks at once)
let submitFails = [];    // what the next submits throw, in order (the job is still made, as when Run's reply is lost)
const JOB = 'job_01JAB2C3D4E5F6G7H8J9K0MN01';
const job = (state, over = {}) => ({ id: JOB, project_id: P, state, result: null, error: null, ...over });
const runChecks = {
    async submit(req) {
        calls.push(['submit', req]);
        if (submitGate) await submitGate;
        const fail = submitFails.shift();
        if (fail) throw fail;
        return { id: JOB, state: 'queued', created: true, job: job('queued') };
    },
    async read(req) {
        calls.push(['read', req]);
        const next = reads.length > 1 ? reads.shift() : reads[0];
        if (next instanceof Error) throw next;
        return next;
    },
    async cancel(req) { calls.push(['cancel', req]); return job('cancelled'); },
};
const projects = { async check(project, subject) { return { ok: project === P && subject === PERSON.sub }; } };
const kinds = () => calls.map((c) => c[0]);

let svc;
const source = (over = {}) => ({ kind: 'run', runtime: 'browser', url: 'https://shop.example/widget', steps: [{ goto: 'https://shop.example/widget' }, { read: '.price' }], ...over });
const create = async (over = {}, owner = PERSON) => (await svc.registry.create({
    name: 'widget price', source: source(), cadence: { every_sec: 900 }, extraction: { kind: 'json', value_path: 'price' },
    condition: { op: 'lt', value: 10 }, action: [{ kind: 'notification' }], project_id: P, budget: { checks_per_day: 100 }, ...over,
}, owner));
const check = async (id) => await svc.check.run(id, { trigger: 'manual' });
const observations = async (id) => await svc.db.prepare('SELECT * FROM observations WHERE watch_id = ?').all(id);

t('off by default, or without a Run client: the ordinary watch.carrier_unavailable, and nothing is sent', async () => {
    const watch = { id: 'wch_x', project_id: P, source: source() };
    const off = createCarriers({ fetcher: null, config: {}, runJobs: runChecks });
    assert.strictEqual(off.choose(watch).unavailable.code, 'watch.carrier_unavailable');
    assert.match(off.choose(watch).unavailable.detail, /step 6/);
    const noClient = createCarriers({ fetcher: null, config: { runCarrier: { enabled: true, timeoutMs: TIMEOUT, pollMs: 1000 } }, runJobs: null });
    assert.strictEqual(noClient.choose(watch).unavailable.code, 'watch.carrier_unavailable');
    assert.strictEqual(require('../server/config').load({ NODE_ENV: 'test' }).runCarrier.enabled, false, 'WATCH_RUN_CARRIER is off unless set');
    assert.strictEqual(off.PREFERENCE.at(-1), 'run', 'Run is the last rung');
    assert.strictEqual(calls.length, 0);
});

t('boot with the run carrier on and a stand-in Run', async () => {
    svc = await boot({
        env: { WATCH_RUN_CARRIER: '1', WATCH_RUN_CARRIER_TIMEOUT_MS: String(TIMEOUT), WATCH_RUN_CARRIER_POLL_MS: '1000' },
        now: () => clock, runChecks, runSleep, projects,
    });
});

t('one bounded job for the owner in the project, read until it ends, and its result is the value', async () => {
    const w = await create();
    calls.length = 0;
    reads = [job('running'), job('succeeded', { result: { price: 7.5 } })];
    const out = await check(w.id);
    assert.deepStrictEqual(kinds(), ['submit', 'read', 'read']);
    const [, sent] = calls[0];
    assert.strictEqual(sent.subjectId, PERSON.sub);
    assert.strictEqual(sent.projectId, P);
    assert.strictEqual(sent.job.class, 'browser');
    assert.deepStrictEqual(sent.job.args, { url: source().url, steps: source().steps });
    assert.strictEqual(sent.job.ttl_ms, TIMEOUT, 'Run ends the job itself at the timeout');
    assert.strictEqual(sent.job.limits.wall_ms, TIMEOUT);
    assert.match(sent.idempotencyKey, new RegExp(`^watch:${w.id}:\\d+$`));
    for (const [, r] of calls.slice(1)) assert.deepStrictEqual([r.subjectId, r.projectId, r.id], [PERSON.sub, P, JOB]);
    assert.deepStrictEqual([out.run.carrier, out.run.state], ['run', 'condition_met']);
    assert.strictEqual(out.value, 7.5);
});

t('a job still running at the timeout is cancelled and recorded as timeout, with no value', async () => {
    const w = await create();
    calls.length = 0;
    reads = [job('running')];
    const startedAt = clock;
    const out = await check(w.id);
    assert.strictEqual(out.run.state, 'timeout');
    assert.strictEqual(out.run.error_code, 'run_timeout');
    assert.strictEqual(kinds().at(-1), 'cancel');
    assert.ok(clock - startedAt <= TIMEOUT, 'never read past the timeout');
    assert.strictEqual((await observations(w.id)).length, 0);
});

t('a watch paused while Run works: the job is cancelled and nothing is stated, even though Run then succeeded', async () => {
    const w = await create();
    calls.length = 0;
    reads = [job('succeeded', { result: { price: 1 } })];
    onSleep = async () => { await svc.db.prepare('UPDATE watches SET status = ? WHERE id = ?').run('paused', w.id); };
    const out = await check(w.id);
    onSleep = null;
    assert.strictEqual(out.run.error_code, 'watch_changed');
    assert.deepStrictEqual(kinds(), ['submit', 'cancel'], 'the result was never read');
    assert.strictEqual(out.met, false);
    assert.strictEqual((await observations(w.id)).length, 0);
});

t('a read that fails, an expired job, a job of another project: recorded failures, never a value', async () => {
    const w = await create();
    reads = [Object.assign(new Error('Run answered 503'), { status: 503, code: 'run.unavailable' })];
    let out = await check(w.id);
    assert.deepStrictEqual([out.run.state, out.run.error_code], ['http_error', 'run.unavailable']);
    assert.strictEqual(kinds().at(-1), 'cancel');
    reads = [job('expired', { error: { code: 'run.job.unplaceable', detail: 'no node runs worker:browser' } })];
    out = await check(w.id);
    assert.deepStrictEqual([out.run.state, out.run.error_code], ['timeout', 'run.job.unplaceable']);
    reads = [job('succeeded', { project_id: 'prj_01JAB2C3D4E5F6G7H8J9K0MNPV', result: { price: 1 } })];
    out = await check(w.id);
    assert.deepStrictEqual([out.run.state, out.run.error_code], ['http_error', 'run_project_mismatch']);
    assert.strictEqual((await observations(w.id)).length, 0);
});

t('without a project, for an agent, or another runtime: nothing is sent', async () => {
    calls.length = 0;
    const plain = await create({ project_id: undefined });
    let out = await check(plain.id);
    assert.deepStrictEqual([out.run.state, out.run.error_code], ['disabled', 'watch.project_required']);
    const agent = await create({ project_id: undefined }, { sub: newAgent() });
    out = await check(agent.id);
    assert.strictEqual(out.run.error_code, 'run_person_only');
    const code = await create({ source: source({ runtime: 'code' }) });
    out = await check(code.id);
    assert.strictEqual(out.run.error_code, 'watch.carrier_unavailable');
    assert.strictEqual(calls.length, 0);
});

t('two checks at once send one job', async () => {
    const w = await create();
    calls.length = 0;
    reads = [job('succeeded', { result: { price: 20 } })];
    let open;
    submitGate = new Promise((resolve) => { open = resolve; });
    const first = check(w.id);
    const second = await check(w.id);
    open();
    submitGate = null;
    assert.deepStrictEqual(second, { busy: true });
    assert.strictEqual((await first).run.state, 'changed');
    assert.strictEqual(kinds().filter((k) => k === 'submit').length, 1);
});

t('a submit whose reply is lost is asked again with the same key: one job, read to its end, never left running', async () => {
    const w = await create();
    calls.length = 0;
    // Run made the job, but its answer timed out on the way back (the SDK's deadline), then Run answers the same job.
    submitFails = [Object.assign(new Error('the request timed out'), { code: 'sdk.timeout' })];
    reads = [job('succeeded', { result: { price: 3 } })];
    const out = await check(w.id);
    const submits = calls.filter((c) => c[0] === 'submit');
    assert.strictEqual(submits.length, 2, 'asked again once');
    assert.strictEqual(submits[1][1].idempotencyKey, submits[0][1].idempotencyKey, 'with the same key, so Run answers the first job');
    assert.deepStrictEqual(submits[1][1].job, submits[0][1].job, 'and the identical body');
    assert.deepStrictEqual([out.run.state, out.value], ['condition_met', 3]);
    // A refusal is an answer, not a lost reply: it is never sent again.
    calls.length = 0;
    submitFails = [Object.assign(new Error('over the project tier'), { status: 422, code: 'run.limits.exceeded' })];
    const refused = await check(w.id);
    assert.deepStrictEqual([refused.run.state, refused.run.error_code], ['http_error', 'run.limits.exceeded']);
    assert.deepStrictEqual(kinds(), ['submit']);
    // Lost twice: the check fails and says so; nothing was stated.
    calls.length = 0;
    const lost = () => Object.assign(new Error('Run answered 502'), { status: 502, code: 'sdk.http_502' });
    submitFails = [lost(), lost()];
    const twice = await check(w.id);
    assert.strictEqual(twice.run.state, 'http_error');
    assert.deepStrictEqual(kinds(), ['submit', 'submit']);
    submitFails = [];
});

t('a watch that cannot be read again while Run works: the job is cancelled, nothing is stated', async () => {
    const w = await create();
    calls.length = 0;
    reads = [job('succeeded', { result: { price: 1 } })];
    const get = svc.registry.get;
    onSleep = async () => { svc.registry.get = async () => { throw new Error('the database is gone'); }; };
    let out;
    try { out = await check(w.id); } finally { svc.registry.get = get; onSleep = null; }
    assert.strictEqual(out.run.state, 'http_error');
    assert.deepStrictEqual(kinds(), ['submit', 'cancel'], 'cancelled, and the result was never read');
    assert.strictEqual((await observations(w.id)).length, 0);
});

t('a source edited while Run works (another URL or steps): the old job is cancelled and its result never stated', async () => {
    const w = await create();
    calls.length = 0;
    reads = [job('succeeded', { result: { price: 1 } })];
    onSleep = async () => {
        await svc.db.prepare('UPDATE watches SET source = ? WHERE id = ?').run(JSON.stringify(source({ url: 'https://other.example/', steps: [{ goto: 'https://other.example/' }] })), w.id);
    };
    const out = await check(w.id);
    onSleep = null;
    assert.strictEqual(out.run.error_code, 'watch_changed');
    assert.deepStrictEqual(kinds(), ['submit', 'cancel']);
    assert.strictEqual((await observations(w.id)).length, 0);
});

const ranRows = async (id) => (await svc.db.prepare('SELECT state, error_code, run_seconds FROM check_runs WHERE watch_id = ? ORDER BY rid').all(id))
    .map((r) => [r.state, r.error_code, r.run_seconds == null ? null : Number(r.run_seconds)]);

t('a watch without a daily Run limit (as every watch made before this) sends nothing', async () => {
    const w = await create({ budget: {} });
    calls.length = 0;
    const out = await check(w.id);
    assert.deepStrictEqual([out.run.state, out.run.error_code], ['skipped', 'watch.run_budget_required']);
    assert.match(out.run.detail, /checks_per_day/);
    assert.strictEqual(calls.length, 0);
    assert.deepStrictEqual(await ranRows(w.id), [['skipped', 'watch.run_budget_required', null]]);
});

t("each job's usage.seconds is the check's recorded cost, and the day's limit stops the next job before it is sent", async () => {
    const w = await create({ budget: { checks_per_day: 2 } });
    calls.length = 0;
    reads = [job('succeeded', { result: { price: 20 }, usage: { seconds: 3.25, wall_ms: 3250, cpu_ms: 900, mem_peak_bytes: null } })];
    assert.strictEqual((await check(w.id)).run.state, 'changed');
    // A job Run refused made no job: it is not counted.
    submitFails = [Object.assign(new Error('over the project tier'), { status: 422, code: 'run.limits.exceeded' })];
    assert.strictEqual((await check(w.id)).run.error_code, 'run.limits.exceeded');
    reads = [job('failed', { error: { code: 'run.job.step_failed', detail: 'no .price' }, usage: { seconds: 1.5, wall_ms: 1500, cpu_ms: null, mem_peak_bytes: null } })];
    assert.strictEqual((await check(w.id)).run.error_code, 'run.job.step_failed');
    calls.length = 0;
    const out = await check(w.id);
    assert.deepStrictEqual([out.run.state, out.run.error_code], ['budget_exceeded', 'watch.run_budget_spent']);
    assert.match(out.run.detail, /2 of 2 jobs in the last 24 hours \(4\.8 s\)\. Nothing was sent\./);
    assert.strictEqual(calls.length, 0, 'nothing was sent to Run');
    assert.deepStrictEqual(await ranRows(w.id), [
        ['changed', null, 3.25], ['http_error', 'run.limits.exceeded', null], ['http_error', 'run.job.step_failed', 1.5],
        ['budget_exceeded', 'watch.run_budget_spent', null],
    ]);
    // A day later the oldest jobs no longer count.
    clock += 24 * 3600 * 1000 + 1;
    reads = [job('succeeded', { result: { price: 20 }, usage: { seconds: 2, wall_ms: 2000, cpu_ms: null, mem_peak_bytes: null } })];
    assert.strictEqual((await check(w.id)).run.state, 'ok');
});

t("the watch's max_runtime_ms bounds the job; a job whose use Run never said counts as its whole limit", async () => {
    const w = await create({ budget: { checks_per_day: 5, max_runtime_ms: 2000 } });
    calls.length = 0;
    reads = [job('running')];
    const startedAt = clock;
    const out = await check(w.id);
    const [, sent] = calls[0];
    assert.deepStrictEqual([sent.job.ttl_ms, sent.job.limits.wall_ms, sent.job.limits.cpu_ms], [2000, 2000, 2000]);
    assert.deepStrictEqual([out.run.state, out.run.error_code], ['timeout', 'run_timeout']);
    assert.ok(clock - startedAt <= 2000, 'Watch stops waiting at the watch\'s own limit');
    // Lost twice: the job may exist, so it counts too.
    const lost = () => Object.assign(new Error('Run answered 502'), { status: 502, code: 'sdk.http_502' });
    submitFails = [lost(), lost()];
    await check(w.id);
    submitFails = [];
    assert.deepStrictEqual(await ranRows(w.id), [['timeout', 'run_timeout', 2], ['http_error', 'sdk.http_502', 2]]);
});

t('lost-then-refused: a submit with no answer still counts when the repeated submit is refused, and the day counts it', async () => {
    const w = await create({ budget: { checks_per_day: 2, max_runtime_ms: 2000 } });
    const lost = () => Object.assign(new Error('Run answered 502'), { status: 502, code: 'sdk.http_502' });
    const refused = () => Object.assign(new Error('too many jobs'), { status: 429, code: 'run.rate_limited' });
    // A 429 on the only submit: Run's answer, no job, not counted.
    calls.length = 0;
    submitFails = [refused()];
    assert.strictEqual((await check(w.id)).run.state, 'rate_limited');
    assert.deepStrictEqual(kinds(), ['submit']);
    // Lost, then refused with the same key: the first may have made a job, so the whole limit counts.
    calls.length = 0;
    submitFails = [lost(), refused()];
    const mixed = (await check(w.id)).run;
    assert.deepStrictEqual(kinds(), ['submit', 'submit']);
    assert.strictEqual(calls[0][1].idempotencyKey, calls[1][1].idempotencyKey);
    assert.deepStrictEqual([mixed.state, mixed.error_code], ['rate_limited', 'run.rate_limited']);
    assert.match(mixed.detail, /may have made the job/);
    // Lost, then recovered: Run's own usage is the cost.
    calls.length = 0;
    submitFails = [lost()];
    reads = [job('succeeded', { result: { price: 20 }, usage: { seconds: 0.7, wall_ms: 700, cpu_ms: null, mem_peak_bytes: null } })];
    assert.strictEqual((await check(w.id)).run.state, 'changed');
    submitFails = [];
    assert.deepStrictEqual(await ranRows(w.id), [
        ['rate_limited', 'run.rate_limited', null], ['rate_limited', 'run.rate_limited', 2], ['changed', null, 0.7],
    ]);
    // Two jobs counted (the uncertain one and the recovered one): the day's limit of 2 stops the next.
    calls.length = 0;
    const out = await check(w.id);
    assert.deepStrictEqual([out.run.state, out.run.error_code], ['budget_exceeded', 'watch.run_budget_spent']);
    assert.match(out.run.detail, /2 of 2 jobs in the last 24 hours \(2\.7 s\)/);
    assert.strictEqual(calls.length, 0);
});

t('a budget edited while Run works is a changed watch: the job is cancelled, nothing is stated, the job still counts', async () => {
    const w = await create({ budget: { checks_per_day: 3 } });
    calls.length = 0;
    reads = [job('succeeded', { result: { price: 1 } })];
    onSleep = async () => { await svc.db.prepare('UPDATE watches SET budget = ? WHERE id = ?').run(JSON.stringify({ checks_per_day: 1 }), w.id); };
    const out = await check(w.id);
    onSleep = null;
    assert.strictEqual(out.run.error_code, 'watch_changed');
    assert.deepStrictEqual(kinds(), ['submit', 'cancel']);
    assert.strictEqual((await observations(w.id)).length, 0);
    assert.deepStrictEqual(await ranRows(w.id), [['disabled', 'watch_changed', 5]]);
});

t("a count of the day's jobs that fails is not zero: nothing is sent", async () => {
    calls.length = 0;
    const carrier = createRunCarrier({ run: runChecks, timeoutMs: TIMEOUT, now: () => clock, sleep: runSleep, spent: async () => { throw new Error('the database is gone'); } });
    const out = await carrier.run({ watch: { id: 'wch_x', project_id: P, source: source(), budget: { checks_per_day: 9 } }, owner: PERSON.sub });
    assert.deepStrictEqual([out.state, out.error_code], ['http_error', 'watch.run_budget_unreadable']);
    assert.doesNotMatch(out.detail, /database/);
    const none = createRunCarrier({ run: runChecks, timeoutMs: TIMEOUT, now: () => clock, sleep: runSleep });
    assert.strictEqual((await none.run({ watch: { id: 'wch_x', project_id: P, source: source(), budget: { checks_per_day: 9 } }, owner: PERSON.sub })).error_code, 'watch.run_budget_unreadable');
    assert.strictEqual(calls.length, 0);
});

t('done', async () => { await svc.stop(); });

t.run();
