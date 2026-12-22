'use strict';
// The weekly link check runs with the service (server/terms-links.js): the service starts it, the first run happens
// when the week is due, the timer repeats it, a stopped check asks nothing more, and a deploy inside the week does
// not ask every target again (the week is a row, and the service's own clock says when it is due).
const assert = require('assert');
const { testDb } = require('./db');
const { startTermLinks } = require('../server/terms-links');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Wait until the condition holds: a timer on a busy machine may be late, and a run that never comes is still a failure.
const until = async (what, holds, ms = 5000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        if (await holds()) return;
        await sleep(10);
    }
    assert.fail(`${what} (waited ${ms} ms)`);
};

(async () => {
    const { db, close } = await testDb();
    try {
        const NOW = Date.parse('2026-12-19T12:00:00.000Z');
        // The rows and the week of an earlier run are not this test's: the first run here is the first.
        await db.prepare('DELETE FROM term_link_checks').run();
        await db.prepare('UPDATE term_link_state SET last_run_at = NULL, claimed_at = NULL, cursor = NULL WHERE id = 1').run();

        let registryReads = 0;
        const terms = [
            { id: 'rundown', label: 'The Rundown', url: 'https://openvibe.live/docs/rundown' },
            { id: 'gone', label: 'A page that is gone', url: 'https://openvibe.live/docs/gone' },
        ];
        const fetchImpl = async (url) => {
            if (String(url).includes('/api/v1/terms')) {
                registryReads++;
                await sleep(20);
                return { status: 200, json: async () => ({ version: '7', terms }) };
            }
            if (String(url).endsWith('/gone')) return { status: 404 };
            return { status: 200 };
        };

        // The service starts the check: the first run happens, because there is no run before it. The clock is the
        // service's own, so the week is measured with it.
        const started = Date.now();
        const clock = () => NOW + (Date.now() - started);
        const links = startTermLinks({ db, registryUrl: 'https://openvibe.network', fetchImpl, now: clock, intervalMs: 25, tickMs: 25 });

        await until(`the first run happened with the service (registry reads: ${registryReads})`, () => registryReads >= 1);
        let rows = [];
        await until('a row per term is written', async () => (rows = await links.latest()).length === 2);
        assert.equal(rows.length, 2, 'a row per term');
        assert.equal(rows.find((r) => r.term_id === 'gone').healthy, false, 'the page that is gone is broken');
        assert.equal(rows.find((r) => r.term_id === 'rundown').healthy, true, 'the page that answers is healthy');

        // The timer repeats it: the week is due again once the clock has moved past it.
        const afterFirst = registryReads;
        await until(`the weekly run repeats (registry reads: ${registryReads})`, () => registryReads > afterFirst);

        // A stopped check asks nothing more.
        links.stop();
        assert.equal(links.running(), false, 'the check is stopped');
        await sleep(100);                                    // a run that had already started finishes; nothing new is asked
        const afterStop = registryReads;
        await sleep(150);
        assert.equal(registryReads, afterStop, 'a stopped check asks nothing more');

        // A deploy inside the week does not ask every target again: the last run is still fresh.
        const fresh = startTermLinks({ db, registryUrl: 'https://openvibe.network', fetchImpl, now: clock, intervalMs: 10000, tickMs: 25 });
        await sleep(100);
        assert.equal(registryReads, afterStop, 'and no target is asked');
        fresh.stop();

        // A week later the run happens again.
        const later = startTermLinks({ db, registryUrl: 'https://openvibe.network', fetchImpl,
            now: () => NOW + 8 * 86400000, intervalMs: 10000, tickMs: 25 });
        await sleep(100);
        assert.equal(registryReads, afterStop + 1, 'the registry is read once more');
        later.stop();

        console.log('term links boot: the weekly run with the service, the fresh one and the week later pass');
    } finally {
        await close();
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
