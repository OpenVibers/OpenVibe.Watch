'use strict';
// M6-1: the layout fallback description is the one shared summary the home
// route, JSON-LD and llms.txt already serve, and the default title leads
// with the tagline and carries the brand suffix instead of the colon form.
delete process.env.NODE_USE_ENV_PROXY;
process.env.NO_PROXY = '127.0.0.1,localhost';
const assert = require('assert');
const http = require('http');
const express = require('express');
const { renderPage } = require('../server/render/layout');
const { createDiscoveryRoutes, homeJsonLd, DESCRIPTION } = require('../server/http/discovery');

const SHARED = 'Get told when a page, a price, a feed or an API changes, or when a channel goes live. Watch checks politely on your schedule and keeps every check.';
const config = { baseUrl: 'https://openvibe.watch' };
const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const titleOf = (html) => decode((html.match(/<title>([^<]*)<\/title>/) || [])[1] || '');
const metaOf = (html, name) => decode((html.match(new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`)) || [])[1] || '');

function get(server, path) {
    return new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: server.address().port, path, agent: false }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (d) => { body += d; });
            res.on('end', () => resolve({ status: res.statusCode, body }));
        }).on('error', reject);
    });
}

let failed = 0;
const check = async (name, fn) => {
    try { await fn(); console.log(`  ✓ ${name}`); }
    catch (e) { failed++; console.log(`  ✗ ${name}\n      ${e.message}`); }
};

(async () => {
    await check('the layout default title and description are the shared searched forms', () => {
        const html = String(renderPage({ config, index: true, viewer: { kind: 'anonymous' }, path: '/', body: '<p>x</p>' }));
        assert.strictEqual(titleOf(html), 'Get told when a page or a feed changes · OpenVibe.Watch');
        assert.ok(titleOf(html).length <= 60, `default title too long (${titleOf(html).length})`);
        assert.strictEqual(metaOf(html, 'description'), SHARED);
        assert.strictEqual(metaOf(html, 'og:description'), SHARED);
        assert.strictEqual(metaOf(html, 'twitter:description'), SHARED);
        assert.ok(SHARED.length <= 160, `shared summary too long (${SHARED.length})`);
        assert.strictEqual(DESCRIPTION, SHARED, 'discovery DESCRIPTION is the shared summary');
        assert.ok(JSON.stringify(homeJsonLd(config)).includes(SHARED), 'homeJsonLd carries the shared summary');
    });

    await check('a short title still carries the site suffix', () => {
        const html = String(renderPage({ config, index: true, viewer: { kind: 'anonymous' }, path: '/x', title: 'Price watches', body: '<p>x</p>' }));
        assert.strictEqual(titleOf(html), 'Price watches · OpenVibe.Watch');
    });

    await check('served llms.txt summary is the shared summary', async () => {
        const app = express();
        app.use(createDiscoveryRoutes({ config }));
        const server = app.listen(0, '127.0.0.1');
        await new Promise((r) => server.once('listening', r));
        try {
            const llms = await get(server, '/llms.txt');
            assert.strictEqual(llms.status, 200);
            assert.ok(llms.body.includes(`> ${SHARED}`), 'llms.txt summary is the shared summary');
            assert.ok(llms.body.includes('## Command line'), 'llms.txt has a Command line section');
            assert.ok(llms.body.includes(`curl -fsS "https://openvibe.watch/openapi.json" | jq '.paths | keys | length'`));
            assert.ok(llms.body.includes(`curl -fsS "https://openvibe.watch/api/health" | jq '.'`));
            assert.ok(llms.body.includes(`curl -fsS -H "Accept: text/markdown" "https://openvibe.watch/how-it-works" | head -20`));
            assert.ok(llms.body.indexOf('## Command line') < llms.body.indexOf('## Optional'), 'command line comes before Optional');
        } finally { server.close(); }
    });

    if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
    console.log('\nall passed');
})().catch((e) => { console.error(e); process.exit(1); });
