'use strict';
const assert = require('node:assert/strict');
const { testDb } = require('./db');
const { createTermLinks } = require('../server/terms-links');

const epoch = Date.parse('2026-12-19T12:00:00Z');
const overLease = 2 * 60 * 60 * 1000;
const quiet = { warn() {}, error() {} };
const term = (id) => ({ id, label: 'Fixture ' + id, url: 'https://fixture.example/' + id });
const answer = (terms) => ({ status: 200, json: async () => ({ terms }) });
const deferred = () => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
};
const paused = () => {
    const entered = deferred(), reply = deferred();
    let signal;
    return {
        entered: entered.promise, reply: reply.resolve, get signal() { return signal; },
        fetch: async (_url, opts) => { signal = opts.signal; entered.resolve(); return reply.promise; },
    };
};

(async () => {
    const { db, close } = await testDb();
    const state = () => db.prepare('SELECT * FROM term_link_state WHERE id = 1').get();
    const reset = async () => {
        await db.prepare('DELETE FROM term_link_checks').run();
        await db.prepare('UPDATE term_link_state SET last_run_at = NULL, claimed_at = NULL, cursor = NULL WHERE id = 1').run();
    };
    const make = (opts = {}) => createTermLinks({ db, now: () => epoch, log: quiet,
        fetchImpl: async () => answer([term('test')]), targetFetchImpl: async () => ({ status: 200 }), ...opts });
    try {
        for (const newFirst of [true, false]) {
            await reset();
            const before = paused(), after = paused();
            const old = make({ targetFetchImpl: before.fetch });
            const newer = make({ now: () => epoch + overLease, targetFetchImpl: after.fetch });
            const oldRun = old.runIfDue();
            await before.entered;
            assert.equal((await make().run()).ran, false, 'manual run cannot steal a current lease');
            const newRun = newer.runIfDue();
            await after.entered;
            const held = await state();
            if (newFirst) {
                after.reply({ status: 202 });
                assert.equal((await newRun).ran, true);
            }
            before.reply({ status: 200 });
            assert.equal((await oldRun).ran, false, 'expired work cannot claim completion');
            if (!newFirst) {
                assert.deepEqual(await state(), held, 'the old run cannot clear the new lease or move its cursor');
                assert.deepEqual(await old.latest(), [], 'the old run strictly wrote no history');
                after.reply({ status: 202 });
                assert.equal((await newRun).ran, true);
            }
            assert.equal((await newer.latest())[0].status, 202);
            assert.equal(Number(await db.prepare('SELECT COUNT(*) AS n FROM term_link_checks').pluck().get()), 1);
        }

        await reset();
        let clock = epoch;
        const expiryDuringInsert = {
            tx: (fn) => db.tx(fn),
            prepare(sql) {
                const stmt = db.prepare(sql);
                if (!sql.startsWith('INSERT INTO term_link_checks')) return stmt;
                return { async run(row) {
                    await stmt.run(row);
                    clock += overLease;
                } };
            },
        };
        const expires = make({ db: expiryDuringInsert, now: () => clock });
        assert.equal((await expires.runIfDue()).ran, false, 'expiry before the final write rolls back history');
        assert.equal((await state()).last_run_at, null);
        assert.deepEqual(await expires.latest(), []);
        assert.equal((await make({ now: () => clock }).runIfDue()).ran, true, 'it is due immediately again');

        // Stop interrupts both kinds of await. Even an injector ignoring the signal cannot delay or write after stop.
        for (const stage of ['registry', 'registry-body', 'target']) {
            await reset();
            const hold = paused(), body = deferred(), pendingBody = deferred();
            let targetCalls = 0;
            const links = make({
                fetchImpl: stage === 'registry' ? hold.fetch : stage === 'registry-body'
                    ? async (_url, { signal }) => ({ status: 200, json() { pendingBody.resolve(signal); return body.promise; } })
                    : async () => answer([term('one'), term('two')]),
                targetFetchImpl: async (...args) => { targetCalls++; return hold.fetch(...args); },
            });
            const run = links.runIfDue();
            const signal = stage === 'registry-body' ? await pendingBody.promise : (await hold.entered, hold.signal);
            await links.stop();
            assert.equal(signal.aborted, true);
            assert.equal((await run).interrupted, true);
            assert.equal((await links.runIfDue()).ran, false, 'a stopped worker cannot start more work');
            assert.equal((await state()).last_run_at, null);
            assert.deepEqual(await links.latest(), []);
            assert.equal(targetCalls, stage === 'target' ? 1 : 0);
            hold.reply(stage === 'registry' ? answer([term('one')]) : { status: 200 });
            body.resolve({ terms: [term('one')] });
            assert.equal((await make().runIfDue()).ran, true, 'another worker can retry at the same clock instant');
        }

        await reset();
        const entered = deferred(), resume = deferred();
        const gatedInsert = {
            tx: (fn) => db.tx(fn),
            prepare(sql) {
                const stmt = db.prepare(sql);
                if (!sql.startsWith('INSERT INTO term_link_checks')) return stmt;
                return { async run(row) {
                    await stmt.run(row);
                    entered.resolve();
                    await resume.promise;
                } };
            },
        };
        const stopping = make({ db: gatedInsert });
        const run = stopping.runIfDue();
        await entered.promise;
        let settled = false;
        const drain = stopping.stop().then(() => { settled = true; });
        await Promise.resolve();
        assert.equal(settled, false, 'stop waits for the outstanding database transaction');
        resume.resolve();
        await drain;
        assert.equal((await run).interrupted, true);
        assert.deepEqual(await stopping.latest(), [], 'the canceled transaction rolled back its first insert');
        assert.equal((await state()).last_run_at, null);
        assert.equal((await make().runIfDue()).ran, true, 'interrupted writes do not consume the week');

        await reset();
        for (const invalid of [null, {}, { ...term(''), id: '  ' }, { ...term('numeric'), id: 5 },
            { ...term('nul'), id: 'a\u0000b' }, { ...term('bad-label'), label: {} }, { ...term('bad-url'), url: null },
            { ...term('valid'), id: ' valid ' }]) {
            let asked = 0;
            const invalidRegistry = make({ fetchImpl: async () => answer([term('valid'), invalid]),
                targetFetchImpl: async () => { asked++; return { status: 200 }; } });
            assert.equal((await invalidRegistry.runIfDue()).ran, false, 'a partial/malformed registry is not a successful run');
            assert.equal(asked, 0);
            assert.equal((await state()).last_run_at, null);
            assert.equal((await state()).claimed_at, null);
            assert.deepEqual(await invalidRegistry.latest(), []);
        }
        const empty = make({ fetchImpl: async () => answer([]) });
        assert.deepEqual(await empty.runIfDue(), { ran: true, checked: 0, broken: 0, refused: 0, rows: 0 });
        const statuses = make({
            fetchImpl: async () => answer([term('success'), term('redirect'), term('missing'), term('error'),
                term('unavailable'), term('malformed-result'), { ...term('refused'), url: 'not an address' }]),
            targetFetchImpl: async (url) => {
                const name = new URL(url).pathname.slice(1);
                if (name === 'unavailable') throw new Error('fixture unavailable');
                return { status: { success: 204, redirect: 301, missing: 404, error: 503, 'malformed-result': true }[name] };
            },
        });
        assert.deepEqual(await statuses.run(), { ran: true, checked: 6, broken: 4, refused: 1, rows: 7 });
        const latest = Object.fromEntries((await statuses.latest()).map((r) => [r.term_id, [r.status, r.healthy, r.refused]]));
        assert.deepEqual(latest, {
            error: [503, false, false], 'malformed-result': [0, false, false], missing: [404, false, false],
            redirect: [301, true, false], refused: [null, false, true], success: [204, true, false], unavailable: [0, false, false],
        });
        console.log('term links lifecycle: both takeover orders, expiry rollback, shutdown drains, and explicit outcomes pass');
    } finally {
        await close();
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
