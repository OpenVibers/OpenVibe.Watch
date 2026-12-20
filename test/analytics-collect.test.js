'use strict';
/**
 * Analytics P1 collector wiring (server/analytics.js, plan-analytics-1219 module 1):
 * - with ANALYTICS_INGEST_URL + ANALYTICS_VISITOR_KEY configured, a finished request becomes one bounded
 *   event posted to Network's ingest with Watch's service token scoped network.analytics.ingest; the
 *   visitor is a daily-rotating salted hash, no account is named, and no raw address enters the batch;
 * - unset ingest URL: off (null), nothing mounted or sent;
 * - half-configured or drill mode: off with one warning, never a boot failure.
 */
const assert = require('assert');
const express = require('express');
const configLib = require('../server/config');
const { createAnalyticsCollector, SITE, INGEST_SCOPE } = require('../server/analytics');
const { boot } = require('./helpers');

const INGEST = 'https://network.test/api/v1/analytics/ingest';
const VISITOR_KEY = Buffer.alloc(32, 23).toString('base64url');
const silent = { warn() {}, log() {}, error() {} };
const baseEnv = {
    NODE_ENV: 'test',
    BASE_URL: 'https://openvibe.watch',
    OV_NETWORK_INTERNAL_URL: 'http://network.test',
    OV_OAUTH_CLIENT_ID: 'watch',
    OV_OAUTH_CLIENT_SECRET: 'watch-secret',
};
const configFor = (over = {}) => configLib.load({ ...baseEnv, ...over });

function fakeFetch(calls) {
    return async (url, init = {}) => {
        const u = String(url);
        if (u.includes('/oauth/token')) {
            calls.tokens.push({ url: u, body: String(init.body || '') });
            return new Response(JSON.stringify({ access_token: 'svc-token-1', expires_in: 300 }), {
                status: 200, headers: { 'content-type': 'application/json' },
            });
        }
        if (u.includes('/api/v1/analytics/ingest')) {
            calls.ingest.push({
                url: u,
                auth: new Headers(init.headers).get('authorization'),
                body: JSON.parse(String(init.body || '{}')),
            });
            return new Response(null, { status: 202 });
        }
        return globalThis.fetch(url, init);
    };
}

(async () => {
    // Unset: off, nothing mounted or sent.
    assert.strictEqual(createAnalyticsCollector({ config: configFor(), fetchImpl: fakeFetch({ tokens: [], ingest: [] }), log: silent }), null,
        'no ingest URL: no collector');

    // Half-configured: off with a warning, never a throw.
    const warnings = [];
    const logged = { warn: (m) => warnings.push(String(m)), log() {}, error() {} };
    assert.strictEqual(createAnalyticsCollector({ config: configFor({ ANALYTICS_INGEST_URL: INGEST }), fetchImpl: fakeFetch({ tokens: [], ingest: [] }), log: logged }), null,
        'ingest without a visitor key: no collector');
    assert.match(warnings.join('\n'), /ANALYTICS_VISITOR_KEY/, 'the missing visitor key is warned');
    warnings.length = 0;
    assert.strictEqual(createAnalyticsCollector({
        config: configFor({ ANALYTICS_INGEST_URL: INGEST, ANALYTICS_VISITOR_KEY: VISITOR_KEY, OV_OAUTH_CLIENT_SECRET: '' }),
        fetchImpl: fakeFetch({ tokens: [], ingest: [] }), log: logged,
    }), null, 'ingest without a service token: no collector');
    assert.match(warnings.join('\n'), /OAuth client secret/, 'the missing client secret is warned');
    warnings.length = 0;
    assert.strictEqual(createAnalyticsCollector({
        config: configFor({ ANALYTICS_INGEST_URL: INGEST, ANALYTICS_VISITOR_KEY: VISITOR_KEY, WATCH_DRILL: '1' }),
        fetchImpl: fakeFetch({ tokens: [], ingest: [] }), log: logged,
    }), null, 'restore drill: no outbound collector');

    // Configured: one request becomes one ingest event, token scoped, visitor hashed, no account, no raw IP.
    const calls = { tokens: [], ingest: [] };
    const collector = createAnalyticsCollector({
        config: configFor({ ANALYTICS_INGEST_URL: INGEST + '/', ANALYTICS_VISITOR_KEY: VISITOR_KEY }),
        fetchImpl: fakeFetch(calls), log: silent,
    });
    assert.ok(collector && typeof collector === 'function', 'configured env: collector middleware built');
    const app = express();
    app.use(collector);
    app.get('/api/health', (_req, res) => res.json({ ok: true }));
    const server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/api/health`);
        assert.strictEqual(res.status, 200);
        await res.text();
        await collector.flush();
        await collector.stop();
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
    assert.strictEqual(calls.tokens.length, 1, 'one service token fetched');
    assert.ok(calls.tokens[0].body.includes(INGEST_SCOPE), `token scoped to ingest: ${calls.tokens[0].body}`);
    assert.strictEqual(calls.ingest.length, 1, 'one ingest batch');
    assert.strictEqual(calls.ingest[0].url, INGEST, 'trailing slash trimmed');
    assert.strictEqual(calls.ingest[0].auth, 'Bearer svc-token-1', 'service token presented');
    const events = calls.ingest[0].body.events;
    assert.strictEqual(events.length, 1, 'one event in the batch');
    const e = events[0];
    assert.strictEqual(e.site, SITE);
    assert.strictEqual(e.site, 'openvibe.watch');
    assert.strictEqual(e.route, '/api/health', 'route template, not the requested query');
    assert.strictEqual(e.method, 'GET');
    assert.strictEqual(e.status, 200);
    assert.match(e.visitor, /^[0-9a-f]{64}$/, 'visitor is a salted hash');
    assert.strictEqual(e.account, null, 'no account named by the collector alone');
    assert.ok(!JSON.stringify(calls.ingest[0].body).includes('127.0.0.1'), 'no raw address in the batch');
    assert.deepStrictEqual([collector.stats().captured, collector.stats().delivered], [1, 1], 'stats count the captured and delivered event');

    // Wired into the real app: env turns it on, a request reaches the ingest, and close stops it.
    const bootCalls = { tokens: [], ingest: [] };
    const t = await boot({
        env: { ANALYTICS_INGEST_URL: INGEST, ANALYTICS_VISITOR_KEY: VISITOR_KEY },
        fetchImpl: fakeFetch(bootCalls),
    });
    try {
        assert.ok(typeof t.app.locals.analytics === 'function', 'createApp mounts the collector when env is configured');
        assert.strictEqual((await t.get('/api/health')).status, 200);
        await new Promise((resolve) => setTimeout(resolve, 25));
        await t.app.locals.analytics.flush();
        const bootEvents = bootCalls.ingest.flatMap((entry) => (entry.body && entry.body.events) || []);
        assert.ok(bootEvents.length >= 1, 'a booted request reaches the ingest endpoint');
        const hit = bootEvents.find((e) => e.route === '/api/health' && e.site === 'openvibe.watch');
        assert.ok(hit, `health event captured: ${JSON.stringify(bootEvents.slice(0, 3))}`);
        assert.strictEqual(hit.account, null, 'boot event names no account');
        const index = require('fs').readFileSync(require('path').join(__dirname, '..', 'server', 'index.js'), 'utf8');
        assert.match(index, /if \(app\.locals\.analytics\) await app\.locals\.analytics\.stop\(\)/, 'close stops the collector');
    } finally { await t.stop(); }

    console.log('analytics-collect: env-gated Watch collector posts one hashed event with its ingest token; unset, half-configured and drills stay off');
})().catch((e) => { console.error(e); process.exit(1); });
