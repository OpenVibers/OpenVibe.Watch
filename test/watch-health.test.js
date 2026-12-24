'use strict';
/**
 * A watch's page tells its owner how it checks, from the recorded state (plan new 81):
 *
 *   - the validator Watch holds for the source (ETag, Last-Modified, none, not known yet) and the site's last answer;
 *   - a failed fetch is never read as "the site gave no validator", and a failed lookup never as "none";
 *   - the real wait: Retry-After while the site asked, the backoff after failures, gone when the clock passes;
 *   - nobody else sees it: a stranger gets 404, and a reader of a shared watch gets no validator or backoff.
 */
const assert = require('assert');
const { boot, site, suite, watchDef } = require('./helpers');

const t = suite('watch-health');
let svc;
let web;
let kim;
let bo;

const make = async (path, overrides = {}) => (await svc.registry.create(watchDef({
    name: `Health ${path}`, source: { kind: 'http', url: `${web.origin}${path}`, format: null }, ...overrides,
}), { sub: kim.subject })).id;
const pageOf = async (id, as = kim) => {
    const res = await svc.get(`/watches/${id}`, { as });
    return res;
};
const section = (text) => (text.match(/<h2 id="h-checking">How this watch checks<\/h2>[\s\S]*?<\/section>/) || [''])[0];

t('boot', async () => {
    web = await site({
        '/tagged': () => ({ headers: { etag: '"v1"', 'last-modified': 'Tue, 01 Dec 2026 10:00:00 GMT' }, body: 'one' }),
        '/plain': () => ({ body: 'two' }),
        '/down': () => ({ status: 500, body: 'broken' }),
        '/busy': () => ({ status: 429, headers: { 'retry-after': '3600' }, body: 'slow down' }),
        '/crowded': () => ({ status: 429, body: 'slow down' }),
        '/unavailable': () => ({ status: 503, headers: { 'retry-after': '600' }, body: 'later' }),
        '/head-tagged': () => ({ headers: { etag: '"h1"' }, body: '' }),
        '/head-plain': () => ({ body: '' }),
    });
    svc = await boot();
    kim = svc.network.addUser('kim');
    bo = svc.network.addUser('bo');
});

t('the owner sees the validator the site gave, and the site\'s last answer', async () => {
    const tagged = await make('/tagged');
    const before = section((await pageOf(tagged)).text);
    assert.match(before, /Not known yet: the first good answer/, 'never checked: not known, not "none"');
    await svc.check.run(tagged, { trigger: 'manual' });
    const page = await pageOf(tagged);
    assert.strictEqual(page.status, 200, page.text);
    const s = section(page.text);
    assert.match(s, /<dt>Asks first<\/dt><dd>Yes, with its ETag and Last-Modified/);
    assert.match(s, /The site last answered HTTP 200 at <time/);
    assert.ok(!s.includes('"v1"') && !s.includes('Tue, 01 Dec'), 'the validator values themselves are not printed');
    assert.ok(!/Backoff|Waiting/.test(s), 'a healthy watch has no wait to explain');

    // The address edited: what Watch held for the old one is not shown for the new one.
    await svc.registry.patch(tagged, { source: { kind: 'http', url: `${web.origin}/plain`, format: null } }, { sub: kim.subject });
    assert.match(section((await pageOf(tagged)).text), /Not known yet/);

    const plain = await make('/plain');
    await svc.check.run(plain, { trigger: 'manual' });
    assert.match(section((await pageOf(plain)).text), /No: the site gave no ETag or Last-Modified/);

    const off = await make('/tagged', { source: { kind: 'http', url: `${web.origin}/tagged`, format: null, conditional: false } });
    await svc.check.run(off, { trigger: 'manual' });
    assert.match(section((await pageOf(off)).text), /Off for this watch/);
});

t('a failing site: backoff from the recorded next check, and no "the site gave none" from a failed fetch', async () => {
    const down = await make('/down');
    await svc.check.run(down, { trigger: 'manual' });
    let s = section((await pageOf(down)).text);
    assert.match(s, /<dt>Backoff<\/dt><dd>Not yet: the next check keeps every 15 minutes/);
    assert.match(s, /Not known yet/, 'a 500 is not "the site gave no validator"');
    assert.match(s, /HTTP 500/);
    await svc.check.run(down, { trigger: 'manual' });
    s = section((await pageOf(down)).text);
    assert.match(s, /The next check waits 30 minutes, not 15 minutes, because the last ones failed/);
    await svc.check.run(down, { trigger: 'manual' });
    assert.match(section((await pageOf(down)).text), /waits 1 hour, not 15 minutes/);
});

t('Retry-After is shown while it holds, and gone once the clock passes it', async () => {
    const busy = await make('/busy');
    await svc.check.run(busy, { trigger: 'manual' });
    let s = section((await pageOf(busy)).text);
    // The run cannot tell a 429 with Retry-After from one without (Watch then waits ten minutes): it says what it knows.
    assert.match(s, /<dt>Waiting<\/dt><dd>The site answered HTTP 429 \(too many requests\): no check before <time/);
    await svc.db.prepare('UPDATE watches SET not_before = ? WHERE id = ?').run(Date.now() - 1000, busy);
    s = section((await pageOf(busy)).text);
    assert.ok(!/<dt>Waiting<\/dt>/.test(s), 'a wait that has passed is not shown');
    assert.match(s, /<dt>Backoff<\/dt>/);
});

t('a lookup that fails is said as such, never as "none"', async () => {
    const tagged = await make('/tagged');
    await svc.check.run(tagged, { trigger: 'manual' });
    const real = svc.check.endpointOf;
    svc.check.endpointOf = async () => { throw new Error('test: the database is away'); };
    try {
        const page = await pageOf(tagged);
        assert.strictEqual(page.status, 200, page.text);
        const s = section(page.text);
        assert.match(s, /Could not be read just now/);
        assert.ok(!/No: the site gave no|Not known yet/.test(s));
    } finally {
        svc.check.endpointOf = real;
    }
});

t('nobody else sees it: a stranger gets 404, a reader of a shared watch no validator or backoff', async () => {
    const down = await make('/down');
    await svc.check.run(down, { trigger: 'manual' });
    await svc.check.run(down, { trigger: 'manual' });
    const stranger = await pageOf(down, bo);
    assert.strictEqual(stranger.status, 404);
    assert.ok(!stranger.text.includes('h-checking') && !stranger.text.includes(`Health /down`));

    await pageOf(down);   // its owner opens it once: the share row
    await svc.db.prepare('UPDATE shares SET audience = ? WHERE service = ? AND kind = ? AND resource_id = ?').run('link', 'watch', 'watch', down);
    const reader = await svc.get(`/watches/${down}`);
    assert.strictEqual(reader.status, 200, reader.text);
    assert.ok(reader.text.includes('Health /down'), 'the shared page itself is shown');
    for (const word of ['h-checking', 'Asks first', 'Backoff', 'Retry-After', 'The site last answered']) {
        assert.ok(!reader.text.includes(word), `a reader does not see "${word}"`);
    }
});

t('a watch that does not poll has nothing to explain', async () => {
    const id = (await svc.registry.create(watchDef({
        name: 'Health event', source: { kind: 'event', pattern: 'live.stream.started' }, cadence: null,
    }), { sub: kim.subject })).id;
    const page = await pageOf(id);
    assert.strictEqual(page.status, 200, page.text);
    assert.ok(!page.text.includes('h-checking'));
});

t('a HEAD source holds its validator too: no body hash is not "not known yet"', async () => {
    const head = (path) => make(path, { source: { kind: 'http', url: `${web.origin}${path}`, method: 'HEAD', format: null }, extraction: { kind: 'json', value_path: 'status' } });
    const tagged = await head('/head-tagged');
    const out = await svc.check.run(tagged, { trigger: 'manual' });
    assert.ok(['ok', 'changed', 'condition_met'].includes(out.run.state), JSON.stringify(out.run));
    assert.match(section((await pageOf(tagged)).text), /<dt>Asks first<\/dt><dd>Yes, with its ETag:/, 'Watch sends this ETag with the next HEAD');
    const plain = await head('/head-plain');
    await svc.check.run(plain, { trigger: 'manual' });
    assert.match(section((await pageOf(plain)).text), /No: the site gave no ETag or Last-Modified/, 'a good HEAD answer without validators');
});

t('an edit after failures re-arms the cadence: the page does not call that wait a backoff', async () => {
    const down = await make('/down');
    await svc.check.run(down, { trigger: 'manual' });
    await svc.check.run(down, { trigger: 'manual' });
    // The clock moves on 40 minutes past the last check, then its owner renames it: the next check is 15 minutes away.
    const last = Date.now() - 40 * 60 * 1000;
    await svc.db.prepare('UPDATE watches SET last_check_at = ?, last_success_at = NULL WHERE id = ?').run(last, down);
    await svc.registry.patch(down, { name: 'Health /down renamed' }, { sub: kim.subject });
    const s = section((await pageOf(down)).text);
    assert.ok(!/because the last ones failed/.test(s), `an edit's fresh cadence is not a backoff: ${s}`);
    assert.match(s, /<dt>Backoff<\/dt><dd>Not now: the watch was changed after its last check, so the next check keeps every 15 minutes/);
});

t('a 429 without Retry-After is not said to carry one; a passed Retry-After is not a backoff', async () => {
    const crowded = await make('/crowded');
    await svc.check.run(crowded, { trigger: 'manual' });
    let s = section((await pageOf(crowded)).text);
    assert.ok(!s.includes('Retry-After'), `the site sent no Retry-After: ${s}`);
    assert.match(s, /<dt>Waiting<\/dt><dd>The site answered HTTP 429 \(too many requests\): no check before <time/);
    const unavailable = await make('/unavailable');
    await svc.check.run(unavailable, { trigger: 'manual' });
    assert.match(section((await pageOf(unavailable)).text), /<dt>Waiting<\/dt><dd>The site asked Watch to wait \(<code>Retry-After<\/code>\): no check before <time/, 'a 503 waits only on its Retry-After');

    // The site asked for two hours; the two hours have passed and the scheduler has not run it yet.
    const busy = await make('/busy');
    await svc.check.run(busy, { trigger: 'manual' });
    const last = Date.now() - 2 * 3600 * 1000;
    await svc.db.prepare('UPDATE watches SET last_check_at = ?, updated_at = ?, next_due_at = ?, not_before = ? WHERE id = ?').run(last, last - 1000, last + 900 * 1000, Date.now() - 1000, busy);
    s = section((await pageOf(busy)).text);
    assert.ok(!/because the last ones failed/.test(s), `the site's wait is not a backoff: ${s}`);
    assert.ok(!/<dt>Waiting<\/dt>/.test(s), 'a wait that has passed is not shown');
});

t('stop', async () => { await svc.stop(); await web.close(); });

t.run();
