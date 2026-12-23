'use strict';
/**
 * The `ai` extraction (server/ai-extract.js) with WATCH_AI_EXTRACTION=1 and a stand-in OpenVibe.AI: a watch needs its
 * own yes, a monthly budget and a public source; only the selected text goes, for the owner; a spent budget, a late
 * or lost answer, a refusal and a watch changed mid-check are recorded honestly; a failed budget lookup never allows.
 */
const assert = require('assert');
const { boot, site, suite, newUser, newAgent } = require('./helpers');
const { createAiExtraction } = require('../server/ai-extract');

const t = suite('ai-extract');
let svc;
let web;
let clock = Date.UTC(2026, 11, 20, 12, 0, 0);
const person = { sub: newUser() };
const PAGE = '<html><body><nav>Secret menu of the shop</nav><p class="price">Now 19,99 EUR</p></body></html>';

// The stand-in AI: every create is recorded; `next` decides the answer.
const calls = [];
const cancels = [];
let next = () => ({ run: { id: 'run_1', status: 'succeeded', output: { data: { value: 19.99 } }, usage: { cost_usd: 0.004, tokens_in: 1, tokens_out: 1, attempts: 1 } } });
const ai = { runs: {
    create: async (workflow, input, o) => { calls.push({ workflow, input, o }); return await next(input, o); },
    cancel: async (id) => { cancels.push(id); return {}; },
} };

const def = (overrides = {}) => ({
    name: 'price by AI',
    source: { kind: 'http', url: `${web.origin}/page`, format: null },
    cadence: { every_sec: 900 },
    extraction: { kind: 'ai', selector: '.price', ai: { authorized: true, prompt: 'the price in euros, as a number' } },
    condition: { op: 'changed' },
    action: [{ kind: 'notification' }],
    budget: { usd_per_month: 0.01 },
    ...overrides,
});
const create = async (overrides, principal = person) => await svc.registry.create(def(overrides), principal);
const check = async (id) => await svc.check.run(id, { trigger: 'manual' });
const obs = async (id) => await svc.db.prepare('SELECT * FROM observations WHERE watch_id = ? ORDER BY rid').all(id);

t('boot', async () => {
    web = await site({ '/page': () => ({ headers: { 'content-type': 'text/html' }, body: PAGE }) });
    svc = await boot({ env: { WATCH_AI_EXTRACTION: '1', WATCH_AI_MAX_USD_PER_CHECK: '0.005' }, ai, now: () => clock });
});

t('without its own yes, a budget or a public source, nothing is fetched and nothing is sent', async () => {
    const cases = [
        [{ extraction: { kind: 'ai', ai: { prompt: 'read the price' } } }, 'watch.ai_not_authorized'],   // a watch from before
        [{ budget: {} }, 'watch.ai_budget_required'],
        [{ source: { kind: 'http', url: `${web.origin}/page`, format: null, headers: { 'x-session': '1' } } }, 'watch.ai_ineligible'],
    ];
    for (const [overrides, code] of cases) {
        const w = await create(overrides);
        const before = web.requests.length;
        const out = await check(w.id);
        assert.strictEqual(out.run.state, 'skipped', code);
        assert.strictEqual(out.unavailable.code, code);
        assert.strictEqual(web.requests.length, before, `${code}: nothing fetched`);
    }
    const agentWatch = await create({}, { sub: newAgent() });
    assert.strictEqual((await check(agentWatch.id)).unavailable.code, 'watch.ai_ineligible');
    assert.strictEqual(calls.length, 0, 'AI was never asked');
});

t('an allowed reading sends only the selected text, for the owner, once, and records value and cost', async () => {
    const w = await create();
    const out = await check(w.id);
    assert.strictEqual(out.run.state, 'condition_met', 'the first value is a change');
    assert.strictEqual(calls.length, 1);
    const c = calls[0];
    assert.strictEqual(c.workflow, 'ai.extract');
    assert.strictEqual(c.input.text, 'Now 19,99 EUR', 'only what the selector picked');
    assert.ok(!JSON.stringify(c.input).includes('Secret menu') && !JSON.stringify(c.input).includes(web.origin), 'no other page text, no URL');
    assert.strictEqual(c.o.onBehalfOf, person.sub);
    assert.strictEqual(c.input.max_cost_usd, 0.005, 'capped by the per-check cap');
    assert.match(c.o.idempotencyKey, new RegExp(`^watch\\.${w.id}\\.`));
    assert.strictEqual(Number(out.run.cost_usd), 0.004);
    assert.strictEqual((await obs(w.id))[0].value, 19.99);
});

t('a spent monthly budget stops the next check before any fetch, and a new month allows it again', async () => {
    calls.length = 0;
    const w = await create();
    await check(w.id);                                   // 0.004
    await check(w.id);                                   // no_change: the page did not move, nothing sent
    next = () => ({ run: { id: 'run_2', status: 'succeeded', output: { data: { value: 18 } }, usage: { cost_usd: 0.005, tokens_in: 1, tokens_out: 1, attempts: 1 } } });
    web.routes['/page'] = () => ({ headers: { 'content-type': 'text/html' }, body: PAGE.replace('19,99', '18,00') });
    const second = await check(w.id);                    // 0.009 of 0.01
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(calls[1].input.max_cost_usd, 0.005);
    assert.strictEqual(second.run.state, 'condition_met');
    next = () => ({ run: { id: 'run_3', status: 'succeeded', output: { data: { value: 17.5 } }, usage: { cost_usd: 0.001, tokens_in: 1, tokens_out: 1, attempts: 1 } } });
    web.routes['/page'] = () => ({ headers: { 'content-type': 'text/html' }, body: PAGE.replace('19,99', '17,50') });
    const third = await check(w.id);                     // 0.001 left: the cap shrinks to what is left
    assert.strictEqual(calls[2].input.max_cost_usd, 0.001);
    assert.strictEqual(Number(third.run.cost_usd), 0.001, 'the cost AI reported is what is recorded');
    const before = web.requests.length;
    const spent = await check(w.id);
    assert.strictEqual(spent.run.state, 'budget_exceeded');
    assert.strictEqual(web.requests.length, before, 'nothing fetched');
    assert.strictEqual(calls.length, 3, 'nothing sent');
    clock = Date.UTC(2027, 0, 1, 0, 0, 1);
    web.routes['/page'] = () => ({ headers: { 'content-type': 'text/html' }, body: PAGE.replace('19,99', '17,00') });
    assert.notStrictEqual((await check(w.id)).run.state, 'budget_exceeded', 'a new month, a new budget');
    assert.strictEqual(calls.length, 4);
    web.routes['/page'] = () => ({ headers: { 'content-type': 'text/html' }, body: PAGE });
});

t('a late answer is cancelled and counted at its cap; a lost one too; neither keeps a value', async () => {
    const w = await create({ budget: { usd_per_month: 1 } });
    next = () => ({ run: { id: 'run_late', status: 'running' } });
    const late = await check(w.id);
    assert.strictEqual(late.run.state, 'timeout');
    assert.deepStrictEqual(cancels, ['run_late']);
    assert.strictEqual(Number(late.run.cost_usd), 0.005);
    next = () => { const e = new Error('upstream'); e.status = 503; throw e; };
    const lost = await check(w.id);
    assert.strictEqual(lost.run.state, 'timeout', 'a 503 is not "nothing happened"');
    assert.strictEqual(Number(lost.run.cost_usd), 0.005);
    next = () => ({ run: { id: 'run_nousage', status: 'succeeded', output: { data: { value: 1 } } } });
    const unknown = await check(w.id);
    assert.strictEqual(Number(unknown.run.cost_usd), 0.005, 'a missing cost is counted at the cap, not as free');
    assert.strictEqual((await obs(w.id)).length, 1, 'only the reading that answered kept a value');
    next = () => { const e = new Error('slow down'); e.status = 429; throw e; };
    const limited = await check((await create()).id);
    assert.strictEqual(limited.run.state, 'rate_limited');
    assert.strictEqual(Number(limited.run.cost_usd), 0);
});

t('a watch paused while AI read it keeps no value; paused while its page was fetched, nothing is sent', async () => {
    const w = await create();
    next = async () => {
        await svc.registry.patch(w.id, { status: 'paused' }, person);
        return { run: { id: 'run_3', status: 'succeeded', output: { data: { value: 5 } }, usage: { cost_usd: 0.002, tokens_in: 1, tokens_out: 1, attempts: 1 } } };
    };
    const out = await check(w.id);
    assert.strictEqual(out.run.state, 'skipped');
    assert.strictEqual(out.run.error_code, 'watch.changed_during_check');
    assert.strictEqual(Number(out.run.cost_usd), 0.002, 'what it cost still counts');
    assert.strictEqual((await obs(w.id)).length, 0);

    const v = await create();
    const sent = calls.length;
    web.routes['/page'] = async () => { await svc.registry.patch(v.id, { status: 'paused' }, person); return { headers: { 'content-type': 'text/html' }, body: PAGE }; };
    const paused = await check(v.id);
    assert.strictEqual(paused.run.error_code, 'watch.changed_during_check');
    assert.strictEqual(calls.length, sent, 'nothing was sent to AI');
});

t('a budget lookup that fails refuses, it never reads as nothing spent', async () => {
    const db = { prepare: () => ({ get: async () => { throw new Error('db down'); } }) };
    const x = createAiExtraction({ db, ai, config: { aiExtraction: { enabled: true, maxUsdPerCheck: 1, maxChars: 100, timeoutMs: 1000 }, observations: { snapshotMax: 100 } } });
    const watch = { id: 'wat_x', source: { kind: 'http', url: 'https://example.org' }, extraction: { kind: 'ai', ai: { authorized: true, prompt: 'p' } }, budget: { usd_per_month: 1 } };
    await assert.rejects(() => x.gate(watch, person.sub, Date.now()), /db down/);
});

t('stop', async () => {
    await svc.stop();
    await web.close();
});
t.run();
