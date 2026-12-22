'use strict';
// The term registry's link health, checked weekly (plan-link-graph-1218.md, piece 7): the run reads the registry,
// asks the targets one after another and leaves one row per term; the rows are kept, so the history says how long
// a link has been broken.
const assert = require('assert');
const { testDb } = require('./db');
const { createTermLinks } = require('../server/terms-links');
const { DEFAULT_TIMEOUT_MS } = require('../server/terms');

(async () => {
    const { db, close } = await testDb();
    try {
        const terms = [
            { id: 'rundown', label: 'The Rundown', url: 'https://openvibe.live/docs/rundown' },
            { id: 'gone', label: 'A page that is gone', url: 'https://openvibe.live/docs/gone' },
            { id: 'private', label: 'A private page', url: 'https://127.0.0.1/docs' },
        ];
        const asked = [];
        const fetchImpl = async (url) => {
            asked.push(String(url));
            if (String(url).includes('/api/v1/terms')) return { status: 200, json: async () => ({ version: '7', terms }) };
            if (String(url).endsWith('/gone')) return { status: 404 };
            return { status: 200 };
        };
        const links = createTermLinks({ db, registryUrl: 'https://openvibe.network', fetchImpl,
            now: () => Date.parse('2026-12-19T12:00:00.000Z') });
        const run = await links.run();
        assert.equal(run.ran, true, 'the run happened');
        assert.equal(run.checked, 2, 'the two public targets were asked');
        assert.equal(run.broken, 1, 'one target is broken');
        assert.equal(run.rows, 3, 'one row per term in the registry');

        const rows = await links.latest();
        assert.equal(rows.length, 3, 'the newest row per term');
        const by = Object.fromEntries(rows.map((r) => [r.term_id, r]));
        assert.equal(by.rundown.healthy, true, 'a page that answers is healthy');
        assert.equal(by.rundown.status, 200, 'a healthy response keeps its explicit status');
        assert.equal(by.rundown.checked_at, '2026-12-19T12:00:00.000Z', 'the row says when it was checked');
        assert.equal(by.gone.healthy, false, 'a page that is gone is broken');
        assert.equal(by.gone.status, 404, 'the status is said');
        assert.equal(by.private.refused, true, 'a private page is never asked');
        assert.equal(by.private.healthy, false, 'and it is not healthy either');
        assert.ok(by.private.why, 'the reason is said');
        assert.ok(!asked.some((u) => u.includes('127.0.0.1')), 'it was never fetched');

        // The rows are kept: a second run adds a row, and the newest one per term is what is read.
        await links.run();
        assert.equal(Number(await db.prepare('SELECT count(*) AS n FROM term_link_checks').pluck().get()), 6, 'the history is kept');
        assert.equal((await links.latest()).length, 3, 'the newest row per term is what is read');

        // A target the guard refuses (a public name that answers with a private address) leaves a row that
        // says so: never asked, not healthy, and the reason.
        const rebind = createTermLinks({ db, registryUrl: 'https://openvibe.network', fetchImpl: async (url) => {
            if (String(url).includes('/api/v1/terms')) return { status: 200, json: async () => ({ version: '8',
                terms: [{ id: 'rebind', label: 'A public name with a private answer', url: 'https://rebind.example/docs' }] }) };
            throw Object.assign(new Error('rebind.example resolves to a non-public address'), { code: 'address_refused' });
        }, now: () => Date.parse('2026-12-19T13:00:00.000Z') });
        const rebindRun = await rebind.run();
        assert.equal(rebindRun.ran, true, 'the run happened');
        assert.equal(rebindRun.checked, 0, 'the target was never asked');
        assert.equal(rebindRun.broken, 0, 'and it is not broken');
        assert.equal(rebindRun.refused, 1, 'it is refused');
        const rebindRow = (await rebind.latest()).find((r) => r.term_id === 'rebind');
        assert.ok(rebindRow, 'the row is there');
        assert.equal(rebindRow.refused, true, 'the row says it was refused');
        assert.equal(rebindRow.healthy, false, 'and that it is not healthy');
        assert.equal(rebindRow.status, null, 'there is no status to report');
        assert.equal(rebindRow.why, 'the host answers with a private address', 'the reason says why');

        // The week is claimed in the database: the first process that finds the check due takes it, the others
        // find it taken. The due date is that row, so a release inside the week does not push the check out.
        const leaseFetch = async (url) => {
            if (String(url).includes('/api/v1/terms')) return { status: 200, json: async () => ({ version: '9',
                terms: [{ id: 'weekly', label: 'Weekly', url: 'https://openvibe.live/docs/weekly' }] }) };
            return { status: 200 };
        };
        const first = createTermLinks({ db, registryUrl: 'https://openvibe.network', fetchImpl: leaseFetch,
            now: () => Date.parse('2026-12-26T13:00:00.000Z') });
        assert.equal((await first.runIfDue()).ran, true, 'the first process runs the check');
        const second = createTermLinks({ db, registryUrl: 'https://openvibe.network', fetchImpl: leaseFetch,
            now: () => Date.parse('2026-12-26T13:15:00.000Z') });
        assert.equal((await second.runIfDue()).ran, false, 'the second process finds the claim taken');
        const later = createTermLinks({ db, registryUrl: 'https://openvibe.network', fetchImpl: leaseFetch,
            now: () => Date.parse('2027-01-02T13:00:00.000Z') });
        assert.equal((await later.runIfDue()).ran, true, 'a week later the check runs again');
        const brokenWeek = createTermLinks({ db, registryUrl: 'https://openvibe.network',
            fetchImpl: async () => { throw new Error('down'); }, now: () => Date.parse('2027-01-09T13:00:00.000Z') });
        assert.equal((await brokenWeek.runIfDue()).ran, false, 'a run that did not happen is not a run');
        const after = createTermLinks({ db, registryUrl: 'https://openvibe.network', fetchImpl: leaseFetch,
            now: () => Date.parse('2027-01-09T13:05:00.000Z') });
        assert.equal((await after.runIfDue()).ran, true, 'and the week is given back, so the next tick tries again');

        // A run that dies (the rows cannot be written) leaves the claim, and the claim expires: the week is a
        // retry and not a silent skip. The lease is longer than the longest a run can last, so a run that is still
        // alive is never taken over.
        const brokenRowFetch = async (url) => {
            if (String(url).includes('/api/v1/terms')) return { status: 200, json: async () => ({ version: '11', terms: [
                { id: 'good-row', label: 'Good', url: 'https://openvibe.live/docs/good' },
                { id: 'bad-row', label: 'Bad', url: 'https://openvibe.live/docs/bad' }] }) };
            return { status: 200 };
        };
        const refusingDb = {
            tx: (fn) => db.tx(fn),
            prepare(sql) {
                const stmt = db.prepare(sql);
                return sql.startsWith('INSERT INTO term_link_checks')
                    ? { run: (row) => row.term_id === 'good-row' ? Promise.reject(new Error('fixture refused second insert')) : stmt.run(row) }
                    : stmt;
            },
        };
        const interrupted = createTermLinks({ db: refusingDb, registryUrl: 'https://openvibe.network', fetchImpl: brokenRowFetch,
            now: () => Date.parse('2027-01-16T13:05:00.000Z') });
        await assert.rejects(() => interrupted.runIfDue(), 'the run that cannot write its rows fails');
        const stillClaimed = createTermLinks({ db, registryUrl: 'https://openvibe.network', fetchImpl: leaseFetch,
            now: () => Date.parse('2027-01-16T13:20:00.000Z') });
        assert.equal((await stillClaimed.runIfDue()).ran, false, 'and the claim is still held');
        const beforeLease = createTermLinks({ db, registryUrl: 'https://openvibe.network', fetchImpl: leaseFetch,
            now: () => Date.parse('2027-01-16T14:40:00.000Z') });
        assert.equal((await beforeLease.runIfDue()).ran, false, 'right up to the end of the lease');
        const afterLease = createTermLinks({ db, registryUrl: 'https://openvibe.network', fetchImpl: leaseFetch,
            now: () => Date.parse('2027-01-16T15:00:00.000Z') });
        assert.equal((await afterLease.runIfDue()).ran, true, 'until the claim expires, and then the week is taken again');

        // A run that is still asking its targets is never taken over: the hourly timer of another process finds the
        // claim held for as long as a valid run can last. Every target here uses the whole timeout the check gives
        // it, so this run lasts as long as a run can last.
        const slowTerms = Array.from({ length: 500 }, (_, i) => ({ id: 'slow-' + i, label: 'Slow ' + i, url: 'https://openvibe.live/docs/slow-' + i }));
        let slowClock = Date.parse('2027-01-23T15:00:00.000Z');
        const ticks = [];
        const other = createTermLinks({ db, registryUrl: 'https://openvibe.network', fetchImpl: leaseFetch, now: () => slowClock });
        const slowFetch = async (url) => {
            if (String(url).includes('/api/v1/terms')) return { status: 200, json: async () => ({ version: '12', terms: slowTerms }) };
            slowClock += DEFAULT_TIMEOUT_MS;
            ticks.push((await other.runIfDue()).ran);
            return { status: 200 };
        };
        const slow = createTermLinks({ db, registryUrl: 'https://openvibe.network', fetchImpl: slowFetch, now: () => slowClock });
        const slowRun = await slow.runIfDue();
        assert.equal(slowRun.ran, true, 'the slow run happened');
        assert.equal(slowRun.checked, 500, 'and it asked every target');
        assert.equal(ticks.length, 500, 'the other process asked at every target');
        assert.ok(!ticks.some(Boolean), 'and it never started a second run beside the first');
        const slowRows = Number(await db.prepare("SELECT count(*) AS n FROM term_link_checks WHERE term_id = 'slow-0'").pluck().get());
        assert.equal(slowRows, 1, 'one row per term, and nothing from a second run');

        // The terms the first run did not reach are checked in the next one: the run carries on where it stopped.
        const many = Array.from({ length: 505 }, (_, i) => ({ id: 'many-' + i, label: 'Many ' + i, url: 'https://openvibe.live/docs/' + i }));
        const manyFetch = async (url) => String(url).includes('/api/v1/terms') ? { status: 200, json: async () => ({ version: '10', terms: many }) } : { status: 200 };
        const bounded = createTermLinks({ db, registryUrl: 'https://openvibe.network', fetchImpl: manyFetch,
            now: () => Date.parse('2027-01-23T14:00:00.000Z') });
        const boundedRun = await bounded.run();
        assert.equal(boundedRun.checked, 500, 'one run asks at most five hundred targets');
        assert.equal(boundedRun.rows, 500, 'and leaves a row for each of them');
        const tail = createTermLinks({ db, registryUrl: 'https://openvibe.network', fetchImpl: manyFetch,
            now: () => Date.parse('2027-01-23T14:05:00.000Z') });
        const tailRun = await tail.run();
        assert.equal(tailRun.checked, 5, 'and the next run carries on where it stopped');

        // A run that reached the end of the registry starts the next one at the first term again: a term that joined
        // after it sorts after the last id the finished run saw, and every link that was already there still gets
        // its weekly row.
        const joined = [];
        const joinFetch = async (url) => {
            if (String(url).includes('/api/v1/terms')) return { status: 200, json: async () => ({ version: '13', terms: joined }) };
            return { status: 200 };
        };
        joined.push({ id: 'alpha', label: 'Alpha', url: 'https://openvibe.live/docs/alpha' },
            { id: 'beta', label: 'Beta', url: 'https://openvibe.live/docs/beta' });
        const firstPass = createTermLinks({ db, registryUrl: 'https://openvibe.network', fetchImpl: joinFetch,
            now: () => Date.parse('2027-02-01T12:00:00.000Z') });
        assert.equal((await firstPass.run()).checked, 2, 'the first run asks both terms');
        joined.push({ id: 'gamma', label: 'Gamma', url: 'https://openvibe.live/docs/gamma' });
        const secondPass = createTermLinks({ db, registryUrl: 'https://openvibe.network', fetchImpl: joinFetch,
            now: () => Date.parse('2027-02-08T12:00:00.000Z') });
        const secondRun = await secondPass.run();
        assert.equal(secondRun.checked, 3, 'the next run asks every term again, the new one with them');
        assert.equal(secondRun.rows, 3, 'and leaves a row for each');
        const alphaRows = Number(await db.prepare("SELECT count(*) AS n FROM term_link_checks WHERE term_id = 'alpha'").pluck().get());
        assert.equal(alphaRows, 2, 'the term that was already there has its weekly row');

        // A run that fails half way through leaves nothing behind: one run, one transaction.
        const brokenRow = createTermLinks({ db: refusingDb, registryUrl: 'https://openvibe.network', fetchImpl: brokenRowFetch,
            now: () => Date.parse('2027-01-06T12:00:00.000Z') });
        await assert.rejects(() => brokenRow.run(), 'the run that cannot write every row fails');
        assert.equal(Number(await db.prepare("SELECT count(*) AS n FROM term_link_checks WHERE term_id = 'bad-row'").pluck().get()), 0,
            'and the row of the term before it is not there either');

        // A registry that cannot be read is no run: no rows, and no zeros pretending otherwise - and the failed
        // read is said, so that a week without rows is not a silent week.
        const said = [];
        const unreachable = createTermLinks({ db, registryUrl: 'https://openvibe.network',
            fetchImpl: async () => { throw new Error('down'); }, now: () => Date.parse('2027-02-15T12:00:00Z'),
            log: { warn: (m) => said.push(m), error: (m) => said.push(m) } });
        const none = await unreachable.run();
        assert.equal(none.ran, false, 'no registry, no run');
        assert.equal(none.rows, 0, 'and no rows');
        assert.equal(said.length, 1, 'and the failed read is said once');
        assert.match(said[0], /could not be read/, 'with the reason');

        // The weekly run is a timer the service starts; it never keeps the process alive.
        const weekly = createTermLinks({ db, registryUrl: 'https://openvibe.network', fetchImpl, intervalMs: 50 });
        weekly.start();
        assert.equal(weekly.running(), true, 'the weekly run is on');
        await new Promise((resolve) => setTimeout(resolve, 120));
        await weekly.stop();
        assert.equal(weekly.running(), false, 'and it stops');
    } finally {
        await close();
    }
    console.log('term links: the weekly run, the rows and the history pass');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
