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
    condition: { op: 'lt', value: 10 }, action: [{ kind: 'notification' }], project_id: P, ...over,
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

t('done', async () => { await svc.stop(); });

t.run();
