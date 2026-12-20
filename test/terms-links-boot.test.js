'use strict';
// The weekly link check runs with the service (server/terms-links.js): the first run happens when the last one is
// a week old (a deploy must not ask every target again), the timer repeats it, and two runs never overlap.
const assert = require('assert');
const { testDb } = require('./db');
const { createTermLinks } = require('../server/terms-links');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    const { db, close } = await testDb();
    try {
        const NOW = Date.parse('2026-12-19T12:00:00.000Z');
        // The rows of an earlier run are not this test's: the table starts empty, so the first run is the first.
        await db.prepare('DELETE FROM term_link_checks').run();
        let registryReads = 0;
        const fetchImpl = async (url) => {
            if (String(url).includes('/api/v1/terms')) {
                registryReads++;
                await sleep(20);
                return { status: 200, json: async () => ({ version: '7', terms: [
                    { id: 'rundown', label: 'The Rundown', url: 'https://openvibe.live/docs/rundown' },
                    { id: 'gone', label: 'A page that is gone', url: 'https://openvibe.live/docs/gone' },
                ] }) };
            }
            if (String(url).endsWith('/gone')) return { status: 404 };
            return { status: 200 };
        };

        // The service starts: the first run happens, because there is no run before it.
        const links = createTermLinks({ db, registryUrl: 'https://openvibe.network', fetchImpl, now: () => NOW, intervalMs: 25 });
        const booted = await links.start();
        assert.ok(booted, 'the first run happened with the service');
        assert.equal(booted.ran, true, 'the run happened');
        assert.equal(registryReads, 1, 'the registry was read once');
        const rows = await links.latest();
        assert.equal(rows.length, 2, 'a row per term');
        assert.equal(rows.find((r) => r.term_id === 'gone').healthy, false, 'the page that is gone is broken');
        assert.equal(rows.find((r) => r.term_id === 'rundown').healthy, true, 'the page that answers is healthy');

        // The timer repeats it.
        await sleep(140);
        assert.ok(registryReads >= 3, `the weekly run repeats (registry reads: ${registryReads})`);
        links.stop();
        const afterStop = registryReads;
        await sleep(120);
        assert.equal(registryReads, afterStop, 'a stopped check asks nothing more');

        // A deploy does not ask every target again: the last run is still fresh.
        const fresh = createTermLinks({ db, registryUrl: 'https://openvibe.network', fetchImpl, now: () => NOW, intervalMs: 10000 });
        const skipped = await fresh.start();
        fresh.stop();
        assert.equal(skipped, null, 'a fresh last run means no run now');
        assert.equal(registryReads, afterStop, 'and no target is asked');

        // A week later the run happens again.
        const later = createTermLinks({ db, registryUrl: 'https://openvibe.network', fetchImpl,
            now: () => NOW + 8 * 86400000, intervalMs: 10000 });
        const again = await later.start();
        later.stop();
        assert.ok(again, 'a week later the run happens again');
        assert.equal(again.ran, true, 'and it happened');
        assert.equal(registryReads, afterStop + 1, 'the registry was read once more');

        // Two runs never overlap: the second waits for the first.
        const before = registryReads;
        const [a, b] = await Promise.all([links.run(), links.run()]);
        assert.equal(a.ran, true, 'the first run answers');
        assert.equal(b.ran, true, 'the second waits for it and answers the same');
        assert.equal(registryReads, before + 1, 'the registry was read once for the two calls');

        console.log('terms links: the weekly run with the service, fresh, repeated and never overlapping');
    } finally {
        await close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
