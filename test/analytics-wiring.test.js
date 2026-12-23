'use strict';
/**
 * Watch is wired to openvibe-sdk's analytics.forService (server/app.js, server/index.js): with ANALYTICS_INGEST_URL set,
 * the booted service counts its requests under Watch's site and route labels (the /auth router's prefix included), and
 * close() sends what it holds with no flush of its own; WATCH_DRILL mounts nothing. The SDK tests the collector itself.
 */
const assert = require('assert');
const { boot } = require('./helpers');

const INGEST = 'https://network.test/api/v1/analytics/ingest';
const env = { ANALYTICS_INGEST_URL: INGEST, ANALYTICS_VISITOR_KEY: Buffer.alloc(32, 23).toString('base64url') };

function stubNetwork(seen) {
    return async (url, init = {}) => {
        const u = String(url);
        if (u.endsWith('/oauth/token')) {
            seen.scopes.push(new URLSearchParams(String(init.body || '')).get('scope'));
            return new Response(JSON.stringify({ access_token: 'svc-token', token_type: 'Bearer', expires_in: 300 }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (u === INGEST) {
            seen.events.push(...JSON.parse(String(init.body)).events);
            return new Response(null, { status: 202 });
        }
        return globalThis.fetch(url, init);
    };
}

(async () => {
    const seen = { scopes: [], events: [] };
    const t = await boot({ env, fetchImpl: stubNetwork(seen) });
    try {
        assert.strictEqual(typeof t.app.locals.traffic, 'function', 'the collector is mounted');
        assert.strictEqual((await t.get('/api/health')).status, 200);
        assert.strictEqual((await fetch(`${t.base}/auth/login`, { redirect: 'manual' })).status, 302);
    } finally { await t.stop(); }
    const routes = seen.events.map((e) => `${e.site} ${e.method} ${e.route}`);
    assert.ok(routes.includes('openvibe.watch GET /api/health'), `health counted: ${routes}`);
    assert.ok(routes.includes('openvibe.watch GET /auth/login'), `the /auth mount is in the label: ${routes}`);
    assert.deepStrictEqual([...new Set(seen.scopes)], ['network.analytics.ingest'], 'the token asks only for ingest');

    const drill = { scopes: [], events: [] };
    const d = await boot({ env: { ...env, WATCH_DRILL: '1' }, fetchImpl: stubNetwork(drill) });
    try {
        assert.strictEqual(d.app.locals.traffic, null, 'a restore drill mounts nothing');
        await d.get('/api/health');
    } finally { await d.stop(); }
    assert.deepStrictEqual(drill, { scopes: [], events: [] }, 'a restore drill sends nothing');

    console.log('analytics-wiring: Watch counts its requests through forService, sends on close, and a drill sends nothing');
})().catch((e) => { console.error(e); process.exit(1); });
