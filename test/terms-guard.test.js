'use strict';
// The term link check goes out through Watch's own outbound guard (plan-link-graph-1218.md, piece 7): a public
// name that answers with a private address is refused at connect time - never asked, and never called broken.
const assert = require('assert');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createGuard } = require('../server/net/guard');
const { createFetcher, guardedFetch } = require('../server/net/fetcher');
const { checkTargets } = require('../server/terms');
const { startTermLinks } = require('../server/terms-links');

(async () => {
    // ── the shape fetch() has ─────────────────────────────────────────────
    const fake = guardedFetch({ fetchUrl: async () => ({ status: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from('{"a":1}') }) });
    const res = await fake('https://openvibe.live/x');
    assert.equal(res.status, 200, 'the status comes through');
    assert.equal(res.ok, true, 'and so does the answer');
    assert.equal(res.headers.get('Content-Type'), 'application/json', 'the headers answer');
    assert.deepEqual(await res.json(), { a: 1 }, 'the body is json');
    assert.equal(await res.text(), '{"a":1}', 'the body is text');

    // ── the adapter really asks, through the guard ───────────────────────
    const server = http.createServer((req, reply) => { reply.writeHead(200, { 'content-type': 'application/json' }); reply.end('{"ok":true}'); });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    try {
        const localGuard = createGuard({ allowPrivateHosts: ['127.0.0.1'], allowedPorts: [port] });
        const localFetcher = createFetcher({ guard: localGuard, userAgent: 'OpenVibe.Watch term link check' });
        const answer = await guardedFetch(localFetcher)('http://127.0.0.1:' + port + '/terms');
        assert.equal(answer.status, 200, 'the page answered');
        assert.deepEqual(await answer.json(), { ok: true }, 'and the body came through');
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }

    // ── the caller's policy at every hop, and the status without the body ───
    const big = Buffer.alloc(6 * 1024 * 1024, 0x61);
    const hop = http.createServer((req, reply) => {
        if (req.url === '/moved') { reply.writeHead(302, { location: '/landing' }); return reply.end(); }
        if (req.url === '/big') { reply.writeHead(200, { 'content-type': 'text/html', 'content-length': String(big.length) }); return reply.end(big); }
        reply.writeHead(200, { 'content-type': 'text/html' }); reply.end('<p>ok</p>');
    });
    await new Promise((resolve) => hop.listen(0, '127.0.0.1', resolve));
    const hopPort = hop.address().port;
    try {
        const ask = guardedFetch(createFetcher({ guard: createGuard({ allowPrivateHosts: ['127.0.0.1'], allowedPorts: [hopPort] }), userAgent: 'OpenVibe.Watch term link check' }));
        const base = 'http://127.0.0.1:' + hopPort;
        assert.equal((await ask(base + '/moved')).status, 200, 'a redirect is followed when the caller has no policy');
        await assert.rejects(() => ask(base + '/moved', { beforeHop: (next) => next.pathname === '/landing' ? { refuse: 'not https' } : null }),
            (err) => err.code === 'hop_refused' && err.message === 'not https', 'and the caller\'s policy decides on the hop');
        await assert.rejects(() => ask(base + '/big'), (err) => err.code === 'too_large', 'a page over the cap is too large when the body is wanted');
        const statusOnly = await ask(base + '/big', { skipBody: true });
        assert.equal(statusOnly.status, 200, 'and a page over the cap answers with its status when only the status is wanted');
        assert.equal(await statusOnly.text(), '', 'with no body');
    } finally {
        await new Promise((resolve) => hop.close(resolve));
    }

    // ── a public name that answers with a private address ────────────────
    const looked = [];
    const guard = createGuard({ lookupImpl: (host, opts, cb) => { looked.push(host); cb(null, [{ address: '127.0.0.1', family: 4 }]); } });
    const fetcher = createFetcher({ guard, userAgent: 'OpenVibe.Watch term link check' });
    const health = await checkTargets({
        terms: [{ id: 'rebind', label: 'A public name with a private answer', url: 'https://rebind.example/docs' }],
        fetchImpl: guardedFetch(fetcher),
    });
    assert.deepEqual(looked, ['rebind.example'], 'the name was looked up');
    assert.equal(health.checked, 0, 'the target was never asked');
    assert.equal(health.broken.length, 0, 'and it is not called broken');
    assert.equal(health.refused.length, 1, 'it is refused');
    assert.equal(health.refused[0].id, 'rebind', 'the term is named');
    assert.equal(health.refused[0].why, 'the host answers with a private address', 'the reason says why');

    // ── the weekly timer, as the service starts it ───────────────────────
    const stubDb = { prepare: () => ({ get: async () => null, run: async () => ({ changes: 0 }), all: async () => [] }) };
    const started = startTermLinks({ db: stubDb, registryUrl: 'https://openvibe.network', targetFetchImpl: async () => ({ status: 200 }) });
    assert.equal(started.running(), true, 'the weekly run is on');
    await started.stop();
    assert.equal(started.running(), false, 'and it stops');
    const off = startTermLinks({ db: stubDb, registryUrl: 'https://openvibe.network', targetFetchImpl: async () => ({ status: 200 }), enabled: false });
    assert.equal(off.running(), false, 'a worker that is off starts no weekly run');

    // ── and the service is what starts it ────────────────────────────────
    // This repo has no test that boots the service, so the boot line itself is checked here: the weekly
    // check is started, and it goes out through the service's own guard.
    const boot = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
    assert.ok(boot.includes('startTermLinks('), 'the service starts the weekly term check');
    assert.ok(boot.includes('guardedFetch(spacedFetcher(fetcher, spacer))'), 'and the check goes out through the service\'s guard, spaced like every other fetch');
    assert.ok(boot.includes('enabled: config.worker.enabled'), 'and only when the worker is on');
    assert.ok(boot.includes('targetFetchImpl: guarded'), 'and the targets go out through that same guard');
    assert.ok(boot.includes('await termLinks.stop()'), 'and the service drains it before closing the database');
    assert.ok(boot.includes('termLinks, keys'), 'and hands out the handle');

    console.log('term guard: the adapter, the refused name, the timer and the boot line pass');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
