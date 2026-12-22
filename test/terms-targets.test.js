'use strict';
// The link health of the term registry (plan-link-graph-1218.md, piece 7): a term that points at a page that is
// gone is a link that lies. The check asks the registry's targets and says which ones did not answer.
const assert = require('assert');
const { readRegistry, checkTargets, allowed, REGISTRY_PATH } = require('../server/terms');

const terms = [
    { id: 'rundown', label: 'The Rundown', url: 'https://openvibe.live/docs/rundown' },
    { id: 'gone', label: 'A page that is gone', url: 'https://openvibe.live/docs/gone' },
];

(async () => {
    // ── what may be asked ─────────────────────────────────────────────────
    assert.equal(allowed('https://openvibe.live/docs/rundown').ok, true, 'a public https page is asked');
    assert.equal(allowed('http://openvibe.live/docs/rundown').ok, false, 'a plain http page is not asked');
    assert.equal(allowed('https://127.0.0.1/docs').ok, false, 'a loopback page is not asked');
    assert.equal(allowed('https://192.168.1.4/docs').ok, false, 'a private page is not asked');
    assert.equal(allowed('https://10.1.2.3/docs').ok, false, 'a ten-range page is not asked');
    assert.equal(allowed('https://172.20.0.1/docs').ok, false, 'a 172.16-31 page is not asked');
    assert.equal(allowed('https://100.64.0.1/docs').ok, false, 'a carrier-grade page is not asked');
    assert.equal(allowed('https://198.18.0.1/docs').ok, false, 'a benchmark page is not asked');
    assert.equal(allowed('https://[::1]/docs').ok, false, 'a loopback v6 page is not asked');
    assert.equal(allowed('https://[::ffff:127.0.0.1]/docs').ok, false, 'a mapped loopback page is not asked');
    assert.equal(allowed('https://[fc00::1]/docs').ok, false, 'a unique-local v6 page is not asked');
    assert.equal(allowed('https://[fe80::1]/docs').ok, false, 'a link-local v6 page is not asked');
    assert.equal(allowed('https://printer.local/docs').ok, false, 'a local name is not asked');
    assert.equal(allowed('https://db.internal/docs').ok, false, 'an internal name is not asked');
    assert.equal(allowed('https://93.184.216.34/docs').ok, true, 'a public address is asked');
    assert.equal(allowed('https://user:pass@openvibe.live/').ok, false, 'a page with credentials in it is not asked');
    assert.equal(allowed('not an address').ok, false, 'a broken address is not asked');
    assert.equal(allowed('').ok, false, 'no address is not asked');

    // a public name is asked here; a name that answers with a private address is the guard's job at connect time
    assert.equal(allowed('https://openvibe.live/docs/rundown').ok, true, 'a public name is asked');
    assert.equal(allowed('https://localhost/docs').ok, false, 'the loopback name is not asked');

    // ── the registry ──────────────────────────────────────────────────────
    let asked = null;
    const got = await readRegistry({ url: 'https://openvibe.network', fetchImpl: async (url, opts) => { asked = { url, opts }; return { status: 200, json: async () => ({ version: '7', terms }) }; } });
    assert.ok(got && got.terms.length === 2, 'the registry is read');
    assert.equal(got.version, '7', 'the version comes with it');
    assert.equal(asked.url, 'https://openvibe.network' + REGISTRY_PATH, 'the registry is the one public path');
    assert.equal(await readRegistry({ url: 'https://openvibe.network', fetchImpl: async () => ({ status: 500, json: async () => ({}) }) }), null, 'a registry that fails is no registry');
    assert.equal(await readRegistry({ url: 'https://openvibe.network', fetchImpl: async () => { throw new Error('down'); } }), null, 'an unreachable registry is no registry');
    assert.equal(await readRegistry({ url: '', fetchImpl: async () => ({ status: 200, json: async () => ({}) }) }), null, 'no address is no registry');

    // ── the check ─────────────────────────────────────────────────────────
    const seen = [];
    const health = await checkTargets({
        terms,
        fetchImpl: async (url) => {
            seen.push(url);
            if (url.endsWith('/gone')) return { status: 404 };
            return { status: 200 };
        },
    });
    assert.equal(health.checked, 2, 'both targets were asked');
    assert.equal(health.broken.length, 1, 'one target is broken');
    assert.equal(health.broken[0].id, 'gone', 'the broken one is named');
    assert.equal(health.broken[0].status, 404, 'the status is said');
    assert.equal(health.broken[0].label, 'A page that is gone', 'the label comes with it');
    assert.deepEqual(seen, ['https://openvibe.live/docs/rundown', 'https://openvibe.live/docs/gone'], 'the targets are asked one after another, in order');

    // a redirect is healthy: the page moved, the link still works
    const moved = await checkTargets({ terms: [{ id: 'moved', label: 'Moved', url: 'https://openvibe.live/docs/new' }], fetchImpl: async () => ({ status: 301 }) });
    assert.equal(moved.broken.length, 0, 'a redirect is healthy');

    // the check asks for the status, not the page, and holds its own policy at every hop
    let askedOpts = null;
    const hopHealth = await checkTargets({ terms: [{ id: 'hop', label: 'Hop', url: 'https://openvibe.live/docs/hop' }], fetchImpl: async (url, opts) => {
        askedOpts = opts;
        const verdict = await opts.beforeHop(new URL('http://openvibe.live/docs/hop-landing'));
        if (verdict && verdict.refuse) throw Object.assign(new Error(verdict.refuse), { code: 'hop_refused' });
        return { status: 200 };
    } });
    assert.equal(askedOpts.skipBody, true, 'the check asks for the status, not the page');
    assert.equal(hopHealth.checked, 0, 'a redirect to a plain http page is never asked');
    assert.equal(hopHealth.refused.length, 1, 'it is refused');
    assert.equal(hopHealth.refused[0].why, 'a redirect hop was refused (not https)', 'and the reason says why');
    const httpsHop = await checkTargets({ terms: [{ id: 'hop', label: 'Hop', url: 'https://openvibe.live/docs/hop' }], fetchImpl: async (url, opts) => {
        const verdict = await opts.beforeHop(new URL('https://openvibe.live/docs/hop-landing'));
        if (verdict && verdict.refuse) throw Object.assign(new Error(verdict.refuse), { code: 'hop_refused' });
        return { status: 200 };
    } });
    assert.equal(httpsHop.checked, 1, 'a redirect that stays https is followed');
    assert.equal(httpsHop.broken.length, 0, 'and the page it lands on decides');

    // a page that cannot be reached is broken with the status 0
    const unreachable = await checkTargets({ terms: [{ id: 'dead', label: 'Dead', url: 'https://openvibe.live/docs/dead' }], fetchImpl: async () => { throw new Error('connection refused'); } });
    assert.equal(unreachable.broken.length, 1, 'a page that cannot be reached is broken');
    assert.equal(unreachable.broken[0].status, 0, 'and it has no status');

    // a target that may not be asked is refused, not called broken
    let askedAtAll = false;
    const refused = await checkTargets({
        terms: [{ id: 'local', label: 'Local', url: 'http://127.0.0.1:4000/docs' }],
        fetchImpl: async () => { askedAtAll = true; return { status: 200 }; },
    });
    assert.equal(refused.checked, 0, 'a refused target is not asked');
    assert.equal(refused.broken.length, 0, 'and it is not called broken');
    assert.equal(refused.refused.length, 1, 'it is refused with the reason');
    assert.equal(refused.refused[0].why, 'not https', 'the reason says why');
    assert.equal(askedAtAll, false, 'a refused target is never fetched');

    // nothing about a person
    const health2 = await checkTargets({ terms: [{ id: 'x', label: 'A page', url: 'https://openvibe.live/docs/x' }], fetchImpl: async () => ({ status: 500 }) });
    assert.deepEqual(Object.keys(health2.broken[0]).sort(), ['id', 'label', 'status', 'url'], 'the report carries the term, nothing else');

    console.log('term targets: all checks passed');
})().catch((err) => { console.error(err); process.exit(1); });
