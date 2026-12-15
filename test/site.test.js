'use strict';
/**
 * The public site (plan T18 step 8): sign-in with the stand-in Network, the signed-out pages, the
 * four create templates against what the API would store, validation errors that keep the input,
 * ownership 404 on every page and form, pause/resume/delete/check-now, cross-site refusal, and
 * hostile names/values escaped everywhere.
 */
const assert = require('assert');
const { boot, request, site, suite, userToken } = require('./helpers');

const t = suite('site');
let svc;
let web;
let me;
let other;
let ME;
let OTHER;
let session;   // the cookie from a real sign-in

const create = (fields) => svc.get('/watches/new', { cookie: session, form: fields });
const indexOf = (res) => (String(res.location || '').match(/\/watches\/(wch_[0-9A-HJKMNP-TV-Z]{26})/) || [])[1] || null;
const agentId = 'agt_01JAB2C3D4E5F6G7H8J9K0MNPQ';

t('boot', async () => {
    web = await site({ '/price': () => ({ body: '<html><body><span class="price">19.99</span></body></html>' }) });
    // The quiet test runs on create, so an example.org address must fail fast and never reach the internet.
    svc = await boot({
        lookupImpl: (hostname, _options, callback) => (hostname === '127.0.0.1'
            ? callback(null, [{ address: '127.0.0.1', family: 4 }])
            : callback(Object.assign(new Error(`test: ${hostname} is not fetched`), { code: 'ENOTFOUND' }))),
    });
    me = svc.network.addUser('ada');
    other = svc.network.addUser('grace');
    ME = userToken(me.subject);
    OTHER = userToken(other.subject);
});

t('the signed-out pages say what Watch is and ask for a sign-in', async () => {
    const home = await svc.get('/', { headers: { accept: 'text/html' } });
    assert.strictEqual(home.status, 200);
    assert.match(home.text, /OpenVibe\.Watch/);
    assert.match(home.text, /template=page/);
    assert.match(home.text, /template=price/);
    assert.match(home.text, /template=feed/);
    assert.match(home.text, /template=json/);
    assert.match(home.text, /Sign in with OpenVibe/);
    assert.strictEqual(home.headers.get('content-type').split(';')[0], 'text/html');

    // bingbot and GPTBot say "Accept: */*": they get the same front page, open to search engines, not the service's text index.
    const crawler = await svc.get('/', { headers: { accept: '*/*' } });
    assert.strictEqual(crawler.headers.get('content-type').split(';')[0], 'text/html');
    assert.ok(!/noindex/.test(crawler.headers.get('x-robots-tag') || '') && /<meta name="robots" content="index, follow/.test(crawler.text), 'the home is open to every crawler');

    const watches = await svc.get('/watches');
    assert.strictEqual(watches.status, 200);
    assert.match(watches.text, /Sign in with OpenVibe/);

    const redirect = await svc.get('/watches/new');
    assert.strictEqual(redirect.status, 303);
    assert.match(redirect.headers.get('location'), /^\/auth\/login\?next=/);

    const one = await svc.get('/watches/wch_01J0000000000000000000000');
    assert.strictEqual(one.status, 303, 'a signed-out watch page asks for a sign-in');

    const how = await svc.get('/how-it-works');
    assert.strictEqual(how.status, 200);
    assert.match(how.text, /If-None-Match/);
    assert.match(how.text, /15 minutes/);
    assert.match(how.text, /signed <code>\/hooks\/<\/code> address/, 'event and webhook watches are built: the page says how they run');
    assert.doesNotMatch(how.text, /Not built yet/);
});

t('silent first visit: prompt=none and a guest returns without a login form', async () => {
    const started = await svc.get('/auth/login?silent=1&next=%2Fwatches%3Fview%3Dall%23latest');
    const u = new URL(started.location);
    assert.strictEqual(u.searchParams.get('prompt'), 'none');
    assert.strictEqual(u.searchParams.get('code_challenge_method'), 'S256');
    const flow = started.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
    const guest = await svc.get('/auth/callback?error=login_required&state='+u.searchParams.get('state'), { cookie: flow });
    assert.strictEqual(guest.status, 302);
    assert.strictEqual(guest.location, '/watches?view=all&sso=none#latest');
    assert.ok(!guest.headers.getSetCookie().some(c => c.startsWith('watch_session=')));
    const badState = await svc.get('/auth/callback?error=login_required&state=wrong', { cookie: flow });
    assert.strictEqual(badState.status, 400);
    const html = require('../server/render/layout').renderPage({ config: svc.config, body: '' });
    assert.ok(html.includes('/auth/login?silent=1&next={url}'));
});

t('sign-in with the stand-in Network: PKCE, a session, and /auth/me', async () => {
    const who = svc.network.addUser('ada');   // same username, distinct subject for this flow test
    who.avatar_url = 'https://openvibe.media/o/med_01JABCDEFGHJKMNPQRSTVWXYZ0';
    who.profile_color = '#0af';
    const out = await svc.login(who);
    assert.strictEqual(out.status, 302);
    assert.strictEqual(out.location, '/watches');
    assert.ok(out.cookie && out.cookie.startsWith('watch_session='), 'a session cookie is set');

    // /auth/me answers the signed-in person's identity and nothing more.
    const meRes = await svc.get('/auth/me', { cookie: out.cookie });
    assert.strictEqual(meRes.status, 200);
    assert.strictEqual(meRes.json().user.subject_id, who.subject);
    assert.strictEqual(meRes.json().user.username, 'ada');
    // The navbar's avatar and colour come along, from Network's token at sign-in (it drew an initial before 2026-10-22).
    assert.deepStrictEqual([meRes.json().user.avatar_url, meRes.json().user.profile_color], [who.avatar_url, '#0af']);

    // A garbage session cookie is a guest, not an error.
    const guest = await svc.get('/auth/me', { cookie: 'watch_session=nonsense' });
    assert.strictEqual(guest.status, 401);

    // The token exchange really ran, with the PKCE verifier, against the stand-in Network.
    assert.ok(svc.network.requests.some((r) => r.path === '/oauth/token'));

    // Sign-out revokes the session: the same cookie no longer reads a person.
    const bye = await svc.get('/auth/logout', { cookie: out.cookie, method: 'POST', form: {} });
    assert.strictEqual(bye.status, 303);
    assert.strictEqual(bye.headers.get('clear-site-data'), null, 'no Clear-Site-Data: Chrome holds such an answer until its cache is cleared (phones hung, 2026-10-28)');
    const after = await svc.get('/watches', { cookie: out.cookie });
    assert.match(after.text, /Sign in with OpenVibe/);

    // The navbar's quiet sign-in sends the whole page address: it comes back to that page, not the home page.
    const { sanitizeNext } = require('../server/auth/sso');
    const cfg = { baseUrl: 'https://openvibe.watch' };
    assert.strictEqual(sanitizeNext('https://openvibe.watch/watches/w1?tab=runs', cfg), '/watches/w1?tab=runs');
    for (const v of ['https://evil.com/x', 'https://openvibe.watch.evil.com/x', 'https://openvibe.watch//evil.com', 'http://openvibe.watch/x']) assert.strictEqual(sanitizeNext(v, cfg), '/', v);

    // A state that does not match never sets a session: the SDK's recovery starts a fresh sign-in once, then shows
    // the page with "Try again" (it does not loop).
    const started = await svc.get('/auth/login?next=%2Fwatches');
    const flow = started.headers.getSetCookie().map((c) => c.split(';')[0]).find((c) => c.startsWith('watch_oauth='));
    const bad = await svc.get('/auth/callback?code=code_x&state=not-the-state', { cookie: flow });
    assert.strictEqual(bad.status, 302);
    assert.match(bad.headers.get('location'), /^\/auth\/login/);
    const retry = bad.headers.getSetCookie().map((c) => c.split(';')[0]).find((c) => c.startsWith('ov_oauth_retry='));
    assert.ok(retry, 'the recovery cookie');
    const badAgain = await svc.get('/auth/callback?code=code_x&state=not-the-state', { cookie: retry });
    assert.strictEqual(badAgain.status, 400);
    assert.match(badAgain.text, /Try again/);

    // GET /auth/health: the Network accepts this client (a code that never existed is invalid_grant, not invalid_client).
    const health = await svc.get('/auth/health');
    assert.strictEqual(health.status, 200);
    assert.deepStrictEqual(health.json(), { ok: true, client: 'ok' });
});

t('a person signs in for the rest of the tests', async () => {
    session = await svc.signIn(me);
    const mine = await svc.get('/watches', { cookie: session });
    assert.strictEqual(mine.status, 200);
    assert.match(mine.text, /no watches yet/i);
});

t('each template creates exactly what the API would store, and the API reads it back', async () => {
    const cases = [
        ['page', { template: 'page', name: 'Home page', url: `${web.origin}/price`, selector: '.price', cadence: '3600', notify: 'on' }, {
            name: 'Home page', source: { kind: 'http', url: `${web.origin}/price`, format: null },
            cadence: { every_sec: 3600, jitter_sec: 0 }, extraction: { kind: 'html', selector: '.price' },
            condition: { op: 'changed' }, action: [{ kind: 'notification', category: 'service', priority: 'normal' }],
        }],
        ['price', { template: 'price', name: 'Laptop price', url: `${web.origin}/price`, extraction: 'css', selector: '.price', op: 'lt', value: '20', cadence: '900', notify: 'on' }, {
            name: 'Laptop price', source: { kind: 'http', url: `${web.origin}/price`, format: null },
            cadence: { every_sec: 900, jitter_sec: 0 }, extraction: { kind: 'css', selector: '.price' },
            condition: { op: 'lt', value: 20 }, action: [{ kind: 'notification', category: 'service', priority: 'normal' }],
        }],
        ['feed', { template: 'feed', name: 'Releases', url: 'https://example.org/releases.atom', cadence: '21600', notify: 'on' }, {
            name: 'Releases', source: { kind: 'feed', url: 'https://example.org/releases.atom', format: null },
            cadence: { every_sec: 21600, jitter_sec: 0 }, extraction: { kind: 'json', value_path: 'latest' },
            condition: { op: 'changed' }, action: [{ kind: 'notification', category: 'service', priority: 'normal' }],
        }],
        ['json', { template: 'json', name: 'Stock', url: 'https://api.example.org/stock', value_path: 'data.count', op: 'gt', value: '0', cadence: '86400', notify: 'on' }, {
            name: 'Stock', source: { kind: 'api', url: 'https://api.example.org/stock', format: null },
            cadence: { every_sec: 86400, jitter_sec: 0 }, extraction: { kind: 'json', value_path: 'data.count' },
            condition: { op: 'gt', value: 0 }, action: [{ kind: 'notification', category: 'service', priority: 'normal' }],
        }],
    ];
    for (const [label, form, expected] of cases) {
        const created = await create(form);
        assert.strictEqual(created.status, 303, `${label}: ${created.text}`);
        const id = indexOf(created);
        assert.ok(id, `${label}: a watch id came back`);
        // The API, as the same person, reads it back and sees exactly the request the form meant.
        const read = await request(svc.base, 'GET', `/api/v1/watches/${id}`, { token: ME });
        assert.strictEqual(read.status, 200, `${label}: ${read.text}`);
        for (const [k, v] of Object.entries(expected)) assert.deepStrictEqual(read.body.watch[k], v, `${label}.${k}`);
        assert.strictEqual(read.body.watch.owner, me.subject);
    }
});

t('notify me off stores an event action instead of a notification, and says so', async () => {
    const created = await create({ template: 'page', name: 'Quiet', url: 'https://example.org/quiet', cadence: '3600' });
    assert.strictEqual(created.status, 303);
    const read = await request(svc.base, 'GET', `/api/v1/watches/${indexOf(created)}`, { token: ME });
    assert.deepStrictEqual(read.body.watch.action, [{ kind: 'event', event_type: 'watch.watch.triggered' }]);
});

t('a link can start the form filled in, with bounded values only', async () => {
    const q = new URLSearchParams({ template: 'json', url: 'https://openvibe.host/api/v1/catalog/plans/hpl_x', value_path: 'plan.price_monthly', op: 'changed', name: 'Linode Nanode 1GB price' });
    const form = await svc.get(`/watches/new?${q}`, { cookie: session });
    assert.strictEqual(form.status, 200);
    assert.match(form.text, /value="https:\/\/openvibe\.host\/api\/v1\/catalog\/plans\/hpl_x"/);
    assert.match(form.text, /value="plan\.price_monthly"/);
    assert.match(form.text, /value="Linode Nanode 1GB price"/);
    assert.match(form.text, /<option value="changed" selected/);
    const odd = new URLSearchParams({ template: 'json', value_path: 'a b<script>', op: 'drop-table' });
    const ignored = await svc.get(`/watches/new?${odd}`, { cookie: session });
    assert.strictEqual(ignored.status, 200);
    assert.doesNotMatch(ignored.text, /a b&lt;script&gt;|a b<script>/, 'a malformed path is dropped');
    assert.doesNotMatch(ignored.text, /<option value="drop-table"/, 'an op the template does not have is dropped');
    assert.match(ignored.text, /<option value="changed" selected/, "the template default op (changes, 12-09) stays selected");
});

t('the plain create and edit forms save an Actor agent action', async () => {
    const form = await svc.get('/watches/new?template=page', { cookie: session });
    assert.match(form.text, /Run one of my agents on OpenVibe\.Actor/);
    assert.match(form.text, /name="agent_id"/);
    const made = await create({ template: 'page', url: `${web.origin}/price`, cadence: '3600', agent_on: 'on', agent_id: agentId, agent_note: 'Check this value.' });
    assert.strictEqual(made.status, 303);
    const id = indexOf(made);
    const view = await request(svc.base, 'GET', `/api/v1/watches/${id}`, { token: ME });
    assert.deepStrictEqual(view.body.watch.action, [{ kind: 'actor-agent', agent_id: agentId, note: 'Check this value.' }]);
    const page = await svc.get(`/watches/${id}`, { cookie: session });
    assert.ok(page.text.includes(`https://openvibe.actor/me/agents/${agentId}`));
    const edit = await svc.get(`/watches/${id}/edit`, { cookie: session });
    assert.match(edit.text, /name="agent_on"[^>]*checked/);
    assert.ok(edit.text.includes('Check this value.'));
    const saved = await svc.get(`/watches/${id}/edit`, { cookie: session, form: { template: 'page', url: `${web.origin}/price`, cadence: '3600', agent_on: 'on', agent_id: agentId, agent_note: 'New note.' } });
    assert.strictEqual(saved.status, 303);
    const updated = await request(svc.base, 'GET', `/api/v1/watches/${id}`, { token: ME });
    assert.strictEqual(updated.body.watch.action[0].note, 'New note.');
});

t('the plain create and edit forms save a coding task on the owner\'s machine (OpenVibe.Codes)', async () => {
    const form = await svc.get('/watches/new?template=page', { cookie: session });
    assert.match(form.text, /Start a coding task on my own machine/);
    const bad = await create({ template: 'page', url: `${web.origin}/price`, cadence: '3600', codes_on: 'on', codes_repo: 'git@github.com:a/b.git', codes_brief: '' });
    assert.strictEqual(bad.status, 422);
    assert.match(bad.text, /https address/);
    assert.match(bad.text, /Say what the coding task should do/);
    const made = await create({ template: 'page', url: `${web.origin}/price`, cadence: '3600', codes_on: 'on', codes_repo: 'https://github.com/you/project', codes_brief: 'Update it and run the tests.' });
    assert.strictEqual(made.status, 303);
    const id = indexOf(made);
    const view = await request(svc.base, 'GET', `/api/v1/watches/${id}`, { token: ME });
    assert.deepStrictEqual(view.body.watch.action, [{ kind: 'codes-run', repo: 'https://github.com/you/project', brief: 'Update it and run the tests.' }]);
    const page = await svc.get(`/watches/${id}`, { cookie: session });
    assert.match(page.text, /Coding task on <code>https:\/\/github\.com\/you\/project<\/code>/);
    const edit = await svc.get(`/watches/${id}/edit`, { cookie: session });
    assert.match(edit.text, /name="codes_on"[^>]*checked/);
    assert.ok(edit.text.includes('Update it and run the tests.'));
});

t('the event template: a channel going live (or a blog post) wakes the watch, with an Actor agent as its action', async () => {
    const form = await svc.get('/watches/new?template=event', { cookie: session });
    assert.strictEqual(form.status, 200);
    assert.match(form.text, /A channel goes live on OpenVibe\.Live/);
    assert.doesNotMatch(form.text, /name="url"/, 'no address to give');
    const made = await create({ template: 'event', name: 'goosely is live', event: 'live.stream.started', event_filter: 'goosely', notify: '', agent_on: 'on', agent_id: agentId, agent_note: 'Clip the first minute.' });
    assert.strictEqual(made.status, 303, made.text);
    const id = indexOf(made);
    const view = await request(svc.base, 'GET', `/api/v1/watches/${id}`, { token: ME });
    const w = view.body.watch;
    assert.deepStrictEqual(w.source, { kind: 'event', pattern: 'live.stream.started', filter: { channel: 'goosely' } });
    assert.strictEqual(w.cadence, null);
    assert.deepStrictEqual(w.extraction, { kind: 'json', value_path: 'payload.stream_id' });
    assert.deepStrictEqual(w.condition, { op: 'changed' });
    assert.deepStrictEqual(w.action, [{ kind: 'actor-agent', agent_id: agentId, note: 'Clip the first minute.' }]);
    const edit = await svc.get(`/watches/${id}/edit`, { cookie: session });
    assert.match(edit.text, /value="goosely"/);
    assert.match(edit.text, /<option value="live\.stream\.started" selected/);
    const any = await create({ template: 'event', event: 'blog.post.published', event_filter: '' });
    assert.strictEqual(any.status, 303);
    const anyView = await request(svc.base, 'GET', `/api/v1/watches/${indexOf(any)}`, { token: ME });
    assert.deepStrictEqual(anyView.body.watch.source, { kind: 'event', pattern: 'blog.post.published', filter: null });
    const linked = await svc.get(`/watches/new?template=event&agent_id=${agentId}&event=blog.post.published`, { cookie: session });
    assert.match(linked.text, /name="agent_on"[^>]*checked/);
    assert.ok(linked.text.includes(`value="${agentId}"`));
    assert.match(linked.text, /<option value="blog\.post\.published" selected/);
    const bad = await create({ template: 'event', event: 'network.account.deleted' });
    assert.strictEqual(bad.status, 422, 'only the offered public events');
});

t('the AI plan template: a coding agent\'s window resets soon with room left (plan AD.37)', async () => {
    const owner = svc.network.addUser('usage-owner');
    const own = await svc.signIn(owner);
    const create = (fields) => svc.get('/watches/new', { cookie: own, form: fields });
    const ME = userToken(owner.subject);
    const form = await svc.get('/watches/new?template=usage', { cookie: own });
    assert.strictEqual(form.status, 200);
    assert.match(form.text, /name="usage_agent"/);
    assert.match(form.text, /name="usage_within"/);
    const made = await create({ template: 'usage', name: 'Use my Claude week', usage_agent: 'claude-code', usage_window: 'week', usage_within: '12', value: '15', notify: 'on' });
    assert.strictEqual(made.status, 303, made.text);
    const w = (await request(svc.base, 'GET', `/api/v1/watches/${indexOf(made)}`, { token: ME })).body.watch;
    assert.deepStrictEqual(w.source, { kind: 'usage', agent: 'claude-code', window: 'week', reset_within_hours: 12 });
    assert.deepStrictEqual([w.extraction, w.condition], [{ kind: 'json', value_path: 'left_pct' }, { op: 'gte', value: 15 }]);
    const page = await svc.get(`/watches/${indexOf(made)}`, { cookie: own });
    assert.match(page.text, /your Claude Code’s <b>weekly window<\/b> resets within 12 hours with at least 15% left/);
    const bad = await create({ template: 'usage', usage_within: '900', value: '0' });
    assert.strictEqual(bad.status, 422);
    assert.match(bad.text, /Between 1 and 168 hours/);
});

t('the network template: a device at home stops answering, checked from the person\'s own machine', async () => {
    // A second person, so this test's writes do not count against the first one's budget of 30 a minute.
    const owner = svc.network.addUser('lan-owner');
    const own = await svc.signIn(owner);
    const create = (fields) => svc.get('/watches/new', { cookie: own, form: fields });
    const ME = userToken(owner.subject);
    const session = own;
    const form = await svc.get('/watches/new?template=lan', { cookie: session });
    assert.strictEqual(form.status, 200);
    assert.match(form.text, /name="machine"/);
    assert.match(form.text, /name="lan_address"/);
    assert.match(form.text, /openvibe\.link\/machines/);
    const made = await create({ template: 'lan', name: 'The NAS', machine: 'dev_01M4XTHNFFAWWZQHB4XTMSN1YB', lan_address: '192.168.1.20:5000', cadence: '3600', notify: 'on' });
    assert.strictEqual(made.status, 303, made.text);
    const w = (await request(svc.base, 'GET', `/api/v1/watches/${indexOf(made)}`, { token: ME })).body.watch;
    assert.deepStrictEqual(w.source, { kind: 'node', node_id: 'dev_01M4XTHNFFAWWZQHB4XTMSN1YB', probe: { target: 'tcp://192.168.1.20:5000', timeout_s: 10 } });
    assert.deepStrictEqual([w.extraction, w.condition], [{ kind: 'json', value_path: 'status' }, { op: 'eq', value: 'down' }]);
    const page = await svc.get(`/watches/${indexOf(made)}`, { cookie: session });
    assert.match(page.text, /192\.168\.1\.20:5000<\/b> stops answering, seen from your computer/);
    const edit = await svc.get(`/watches/${indexOf(made)}/edit`, { cookie: session });
    assert.match(edit.text, /value="192\.168\.1\.20:5000"/);
    const bad = await create({ template: 'lan', machine: 'nope', lan_address: 'not an address', cadence: '3600' });
    assert.strictEqual(bad.status, 422);
    assert.match(bad.text, /openvibe\.link\/machines \(dev_/);
    assert.match(bad.text, /address and port/);
});

t('validation errors re-render the form with the registry\'s message and the person\'s input', async () => {
    const badUrl = await create({ template: 'page', name: 'Keep me', url: 'not-a-url', selector: '.x', cadence: '3600' });
    assert.strictEqual(badUrl.status, 422);
    assert.match(badUrl.text, /must start with http/);
    assert.match(badUrl.text, /value="Keep me"/, 'the name is kept');
    assert.match(badUrl.text, /value="\.x"/, 'the selector is kept');

    const badCadence = await create({ template: 'page', url: 'https://example.org/a', cadence: '60' });
    assert.strictEqual(badCadence.status, 422);
    assert.match(badCadence.text, /shortest cadence here is 15 minutes/);

    // A url the schema refuses (the registry's own message, mapped to the field).
    const refused = await create({ template: 'json', url: 'ftp://example.org/x', cadence: '3600', op: 'gt', value: '1', value_path: 'n' });
    assert.strictEqual(refused.status, 422);
    assert.match(refused.text, /must start with http|url/);

    // A condition that needs a value, and one outside the template's ops.
    const noValue = await create({ template: 'price', url: 'https://example.org/p', extraction: 'css', selector: '.p', op: 'lt', value: '' });
    assert.strictEqual(noValue.status, 422);
    assert.match(noValue.text, /needs a value/);

    // A regex the registry refuses as unsafe (a nested quantifier) re-renders next to the selector.
    const unsafe = await create({ template: 'price', name: 'Unsafe', url: 'https://example.org/p', extraction: 'regex', selector: '(a+)+$', op: 'lt', value: '20', cadence: '900' });
    assert.strictEqual(unsafe.status, 422);
    assert.match(unsafe.text, /quantified group/);
    assert.match(unsafe.text, /value="\(a\+\)\+\$"/, 'the pattern is kept');
});

t('another person\'s watch is 404 on every page and form', async () => {
    const created = await create({ template: 'page', name: 'Mine', url: 'https://example.org/mine', cadence: '3600' });
    const id = indexOf(created);
    for (const [method, path] of [['GET', ''], ['GET', '/edit'], ['POST', '/edit'], ['POST', '/pause'], ['POST', '/resume'], ['POST', '/check'], ['POST', '/delete']]) {
        const res = await svc.get(`/watches/${id}${path}`, { as: other, method, form: method === 'POST' ? {} : undefined });
        assert.strictEqual(res.status, 404, `${method} ${path}`);
        assert.match(res.text, /Watch not found/);
    }
    // The owner still sees it.
    const mine = await svc.get(`/watches/${id}`, { cookie: session });
    assert.strictEqual(mine.status, 200);
    assert.match(mine.text, /Mine/);
});

t('a polling watch is created paused, tested quietly once, and armed by the person', async () => {
    const owner = svc.network.addUser('quiet-tester');
    const cookie = await svc.signIn(owner);
    const token = userToken(owner.subject);
    const hitsBefore = web.hits('/price').length;
    const made = await svc.get('/watches/new', {
        cookie,
        form: { template: 'price', name: 'Quiet price', url: `${web.origin}/price`, extraction: 'css', selector: '.price', op: 'lt', value: '20', cadence: '900', notify: 'on' },
    });
    assert.strictEqual(made.status, 303, made.text);
    const id = indexOf(made);
    assert.match(made.headers.get('location'), /\?tested=1$/, 'the created watch opens its test result');
    assert.strictEqual(web.hits('/price').length, hitsBefore + 1, 'the test check fetched the page once, not twice');

    const view = (await request(svc.base, 'GET', `/api/v1/watches/${id}`, { token })).body.watch;
    assert.strictEqual(view.status, 'paused', 'nothing checks on a cadence until the person arms it');
    assert.ok(view.health.last_check_at, 'the test check is recorded');
    assert.strictEqual(Number((await svc.db.prepare('SELECT COUNT(*) AS n FROM action_runs WHERE watch_id = ?').get(id)).n), 0, 'no action was queued by the test');
    const run = await svc.db.prepare('SELECT * FROM check_runs WHERE watch_id = ? ORDER BY rid DESC LIMIT 1').get(id);
    assert.deepStrictEqual([run.trigger, Number(run.observations), Number(run.triggers)], ['manual', 1, 0]);

    const page = await svc.get(`/watches/${id}?tested=1`, { cookie });
    assert.match(page.text, /Test check:/);
    assert.match(page.text, /It read <code[^>]*>19\.99<\/code> from <code>[^<]*\/price<\/code> at <time/);
    assert.match(page.text, /This value already satisfies the condition/);
    assert.match(page.text, /Nothing was sent/);
    assert.match(page.text, /Arm this watch/);
    assert.match(page.text, /Not armed yet/, 'the watch says it has not started its cadence');
    const plain = await svc.get(`/watches/${id}`, { cookie });
    assert.match(plain.text, /Test check:/, 'the test result stays visible until the watch is armed');

    // The watch list says the structured condition in words, not just the operator.
    const list = await svc.get('/watches', { cookie });
    assert.match(list.text, /the text of <code>\.price<\/code> on <b>127\.0\.0\.1:\d+<\/b> drops below <b>20<\/b>/);
    assert.match(list.text, /Not armed yet/, 'the list says a tested watch has not started its cadence');

    const armed = await svc.get(`/watches/${id}/resume`, { cookie, form: {} });
    assert.strictEqual(armed.status, 303);
    const armedView = (await request(svc.base, 'GET', `/api/v1/watches/${id}`, { token })).body.watch;
    assert.strictEqual(armedView.status, 'active');
    assert.ok(armedView.health.next_due_at, 'arming starts the cadence');
    assert.ok((await svc.db.prepare('SELECT armed_at FROM watches WHERE id = ?').get(id)).armed_at, 'arming is recorded');
});

t('a quiet test that reads nothing shows the failure and no value line', async () => {
    const owner = svc.network.addUser('quiet-failer');
    const cookie = await svc.signIn(owner);
    const made = await svc.get('/watches/new', {
        cookie,
        form: { template: 'page', name: 'Nowhere', url: 'https://nowhere.example/page', cadence: '3600' },
    });
    assert.strictEqual(made.status, 303, made.text);
    const id = indexOf(made);
    const page = await svc.get(`/watches/${id}?tested=1`, { cookie });
    assert.match(page.text, /Test check:/);
    assert.match(page.text, /The site answered an error/, 'the failure is stated, not hidden');
    assert.doesNotMatch(page.text, /It read /, 'no value is claimed when the check read none');
    assert.match(page.text, /Nothing was sent/);
    assert.match(page.text, /Arm this watch/, 'the person may still arm it after seeing a failed test');
});

t('pause, resume, check now (against a stub site), and delete', async () => {
    const created = await create({ template: 'price', name: 'Stub price', url: `${web.origin}/price`, extraction: 'css', selector: '.price', op: 'lt', value: '20', cadence: '900' });
    const id = indexOf(created);

    const paused = await svc.get(`/watches/${id}/pause`, { cookie: session, form: {} });
    assert.strictEqual(paused.status, 303);
    let view = (await request(svc.base, 'GET', `/api/v1/watches/${id}`, { token: ME })).body.watch;
    assert.strictEqual(view.status, 'paused');

    // check-now of a paused watch is the API's 409, said in words.
    const refused = await svc.get(`/watches/${id}/check`, { cookie: session, form: {} });
    assert.strictEqual(refused.status, 409);
    assert.match(refused.text, /is paused, so it is not checked/);

    const resumed = await svc.get(`/watches/${id}/resume`, { cookie: session, form: {} });
    assert.strictEqual(resumed.status, 303);

    const hitsBefore = web.hits('/price').length;
    const ran = await svc.get(`/watches/${id}/check`, { cookie: session, form: {} });
    assert.strictEqual(ran.status, 303);
    assert.match(ran.headers.get('location'), /ran=condition_met/, '19.99 is below 20: the condition fired');
    assert.strictEqual(web.hits('/price').length, hitsBefore + 1, 'the manual check fetched the page once');

    const detail = await svc.get(`/watches/${id}`, { cookie: session });
    assert.match(detail.text, /19\.99/, 'the observation history shows the value');
    assert.match(detail.text, /Condition met/);
    assert.match(detail.text, /Observation history/);

    const gone = await svc.get(`/watches/${id}/delete`, { cookie: session, form: {} });
    assert.strictEqual(gone.status, 303);
    assert.strictEqual((await svc.get(`/watches/${id}`, { cookie: session })).status, 404);
});

t('edit is the same form with PATCH semantics, and the home summary counts the person\'s watches', async () => {
    const created = await create({ template: 'price', name: 'Before', url: `${web.origin}/price`, extraction: 'css', selector: '.price', op: 'lt', value: '20', cadence: '900' });
    const id = indexOf(created);

    const form = await svc.get(`/watches/${id}/edit`, { cookie: session });
    assert.strictEqual(form.status, 200);
    assert.match(form.text, /value="Before"/);
    assert.match(form.text, /value="20"/);

    const saved = await svc.get(`/watches/${id}/edit`, {
        cookie: session,
        form: { template: 'price', name: 'After', url: `${web.origin}/price`, extraction: 'css', selector: '.price', op: 'lt', value: '15', cadence: '21600', notify: 'on' },
    });
    assert.strictEqual(saved.status, 303, saved.text);
    assert.strictEqual(saved.headers.get('location'), `/watches/${id}`);
    const view = (await request(svc.base, 'GET', `/api/v1/watches/${id}`, { token: ME })).body.watch;
    assert.strictEqual(view.name, 'After');
    assert.deepStrictEqual(view.condition, { op: 'lt', value: 15 });
    assert.strictEqual(view.cadence.every_sec, 21600);

    // An invalid edit keeps the input and changes nothing.
    const bad = await svc.get(`/watches/${id}/edit`, {
        cookie: session, form: { template: 'price', name: 'Broken', url: `${web.origin}/price`, extraction: 'css', selector: '.price', op: 'lt', value: '', cadence: '900' },
    });
    assert.strictEqual(bad.status, 422);
    assert.match(bad.text, /needs a value/);
    assert.match(bad.text, /value="Broken"/);
    const unchanged = (await request(svc.base, 'GET', `/api/v1/watches/${id}`, { token: ME })).body.watch;
    assert.strictEqual(unchanged.name, 'After');

    const home = await svc.get('/', { cookie: session, headers: { accept: 'text/html' } });
    assert.strictEqual(home.status, 200);
    assert.match(home.text, /Your watches/);
    assert.match(home.text, /You have <strong>\d+<\/strong> watch/);
});

t('the watches list pages with before, newest first', async () => {
    // Enough watches to fill a page (PAGE = 25), made through the API so the site's write budget is
    // not spent. The pager is the last id of the page, since a wch_ id is a ULID (creation order).
    for (let i = 0; i < 26; i++) {
        const made = await request(svc.base, 'POST', '/api/v1/watches', { token: ME, body: {
            name: `Page ${i}`,
            source: { kind: 'http', url: `https://example.org/page/${i}`, format: null },
            cadence: { every_sec: 86400, jitter_sec: 0 },
            extraction: { kind: 'text' },
            condition: { op: 'changed' },
            action: [{ kind: 'notification', category: 'service', priority: 'normal' }],
        } });
        assert.strictEqual(made.status, 201, made.text);
    }
    const first = await svc.get('/watches', { cookie: session });
    assert.strictEqual(first.status, 200);
    assert.match(first.text, /Older watches/);
    const before = (first.text.match(/\/watches\?before=(wch_[0-9A-HJKMNP-TV-Z]{26})/) || [])[1];
    assert.ok(before, 'the pager carries the last id of the page');
    const second = await svc.get(`/watches?before=${before}`, { cookie: session });
    assert.strictEqual(second.status, 200);
    assert.match(second.text, /Newest first/);
    // The union of the two pages lists no id twice, and neither lists the cursor's watch again.
    const ids = (text) => [...text.matchAll(/\/watches\/(wch_[0-9A-HJKMNP-TV-Z]{26})"/g)].map((m) => m[1]);
    const listed = [...ids(first.text), ...ids(second.text)];
    assert.strictEqual(new Set(listed).size, listed.length, 'no watch appears twice');
    assert.ok(!ids(second.text).includes(before), 'the second page starts after the cursor');
    assert.strictEqual(ids(first.text).length, 25, 'a full first page');
});

t('a kind whose carrier is not built is never fetched: check-now is 422 with the reason', async () => {
    const body = {
        name: 'Event watch',
        source: { kind: 'event', pattern: 'host.release.published', filter: null },
        cadence: null,
        extraction: { kind: 'json', value_path: '$.release' },
        condition: { op: 'changed' },
        action: [{ kind: 'notification', category: 'service', priority: 'normal' }],
    };
    const made = await request(svc.base, 'POST', '/api/v1/watches', { token: ME, body });
    assert.strictEqual(made.status, 201, made.text);
    const res = await svc.get(`/watches/${made.body.watch.id}/check`, { cookie: session, form: {} });
    assert.strictEqual(res.status, 422);
    assert.match(res.text, /event arrives|not checked yet|carrier/i, 'an event source is checked when its event arrives');
});

t('check-now is limited per person, with a friendly 429 and Retry-After', async () => {
    const u = svc.network.addUser('hurried');
    const cookie = await svc.signIn(u);
    const made = await svc.get('/watches/new', { cookie, form: { template: 'page', name: 'Hurried', url: `${web.origin}/price`, cadence: '3600' } });
    const id = indexOf(made);
    let refused = null;
    for (let i = 0; i < 12 && !refused; i++) {
        const res = await svc.get(`/watches/${id}/check`, { cookie, form: {} });
        if (res.status === 429) refused = res;
    }
    assert.ok(refused, 'the 11th manual check in a minute is refused');
    assert.match(refused.text, /Slow down/);
    assert.ok(Number(refused.headers.get('retry-after')) > 0);
});

t('a signed-in write from another site is refused', async () => {
    const before = (await request(svc.base, 'GET', '/api/v1/watches', { token: ME })).body.watches.length;
    const res = await svc.get('/watches/new', { cookie: session, form: { template: 'page', url: 'https://example.org/x', cadence: '3600' }, origin: 'https://evil.example' });
    assert.strictEqual(res.status, 403);
    assert.match(res.text, /Cross-site request refused/);
    const after = (await request(svc.base, 'GET', '/api/v1/watches', { token: ME })).body.watches.length;
    assert.strictEqual(after, before, 'nothing was created');

    const made = await create({ template: 'page', url: 'https://example.org/owned', cadence: '3600' });
    const id = indexOf(made);
    for (const path of ['/pause', '/resume', '/delete', '/check']) {
        const r = await svc.get(`/watches/${id}${path}`, { cookie: session, form: {}, origin: 'https://evil.example' });
        assert.strictEqual(r.status, 403, path);
    }
});

t('hostile names, values and details are escaped on every page that shows them', async () => {
    const hostile = '<script>alert(1)</script>" onmouseover="alert(2)';
    const created = await create({ template: 'json', name: hostile, url: 'https://api.example.org/x', value_path: 'a', op: 'contains', value: '<img src=x onerror=alert(3)>', cadence: '3600' });
    assert.strictEqual(created.status, 303);
    const id = indexOf(created);
    for (const url of ['/watches', `/watches/${id}`, `/watches/${id}/edit`]) {
        const res = await svc.get(url, { cookie: session });
        assert.strictEqual(res.status, 200, url);
        assert.ok(!res.text.includes('<script>alert(1)</script>'), `${url}: the name is not raw script`);
        assert.ok(!res.text.includes('<img src=x onerror'), `${url}: the value is not a raw image tag`);
        assert.match(res.text, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/, `${url}: the name is escaped`);
    }
    assert.ok(!(await svc.get('/watches', { cookie: session })).text.includes('onmouseover="alert(2)"'));
});

t('discovery files describe the site and keep the person pages out of the sitemap', async () => {
    const robots = await svc.get('/robots.txt');
    assert.strictEqual(robots.status, 200);
    assert.match(robots.text, /Disallow: \/watches/);
    assert.match(robots.text, /Disallow: \/auth/);
    const sitemap = await svc.get('/sitemap.xml');
    assert.strictEqual(sitemap.status, 200);
    assert.match(sitemap.text, /<loc>[^<]*\/<\/loc>/);
    assert.match(sitemap.text, /how-it-works/);
    assert.match(sitemap.text, /<loc>[^<]*\/updates<\/loc>/, 'the update log (12-15)');
    assert.ok(!/watches/.test(sitemap.text), 'no watches in the sitemap');
    const llms = await svc.get('/llms.txt');
    assert.strictEqual(llms.status, 200);
    assert.match(llms.text, /OpenVibe\.Watch/);
    // AGT-5: own pages at their Markdown twins, files as they are, ## Optional last.
    assert.match(llms.text, /\(https?:\/\/[^)]*\/index\.md\)/);
    assert.match(llms.text, /\(https?:\/\/[^)]*\/how-it-works\.md\)/);
    assert.match(llms.text, /\(https?:\/\/[^)]*\/sitemap\.xml\)/);
    assert.ok(llms.text.includes('\n## Optional\n') && llms.text.lastIndexOf('\n## ') === llms.text.indexOf('\n## Optional\n'), 'Optional is last');
});

t('the webhook template: no address to give, the address and secret shown once, a new secret, deliveries, edit', async () => {
    const form = await svc.get('/watches/new?template=webhook', { cookie: session });
    assert.strictEqual(form.status, 200);
    assert.ok(form.text.includes('name="template" value="webhook"') && !form.text.includes('name="url"'), 'no address field');
    assert.ok(!form.text.includes('name="cadence"'), 'no cadence: it is pushed to');
    const made = await create({ template: 'webhook', name: 'Releases', value_path: 'release.tag_name', op: 'changed', notify: 'on' });
    assert.strictEqual(made.status, 201, made.text.slice(0, 300));
    assert.strictEqual(made.headers.get('cache-control'), 'no-store', 'the secret page is never cached');
    const id = (made.text.match(/\/watches\/(wch_[0-9A-HJKMNP-TV-Z]{26})/) || [])[1];
    const secret = (made.text.match(/whk_[A-Za-z0-9_-]{43}/) || [])[0];
    assert.ok(id && secret, 'the page shows the watch and its secret');
    assert.ok(made.text.includes(`/hooks/${id}`));
    const watchPage = await svc.get(`/watches/${id}`, { cookie: session });
    assert.ok(watchPage.text.includes(`/hooks/${id}`) && !watchPage.text.includes(secret), 'the address, never the secret');
    assert.ok(watchPage.text.includes('when a delivery arrives'));
    assert.match(watchPage.text, /the value at <code>release\.tag_name<\/code> in a webhook delivery/);
    // A delivery wakes it.
    const body = JSON.stringify({ release: { tag_name: 'v1.0.0' } });
    const res = await fetch(`${svc.base}/hooks/${id}`, { method: 'POST', body, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` } });
    assert.strictEqual((await res.json()).triggered, true);
    // Check now has nothing to read.
    const now = await svc.get(`/watches/${id}/check`, { cookie: session, form: {} });
    assert.strictEqual(now.status, 422);
    assert.match(now.text, /signed delivery/);
    // A new secret replaces the old one at once.
    const rotated = await svc.get(`/watches/${id}/webhook-secret`, { cookie: session, form: {} });
    assert.strictEqual(rotated.status, 200);
    const fresh = (rotated.text.match(/whk_[A-Za-z0-9_-]{43}/) || [])[0];
    assert.ok(fresh && fresh !== secret);
    const old = await fetch(`${svc.base}/hooks/${id}`, { method: 'POST', body, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` } });
    assert.strictEqual(old.status, 401);
    assert.strictEqual((await svc.get(`/watches/${id}/webhook-secret`, { cookie: session, form: {}, origin: 'https://evil.example' })).status, 403);
    // The edit form keeps it a webhook watch.
    const editForm = await svc.get(`/watches/${id}/edit`, { cookie: session });
    assert.ok(editForm.text.includes('name="template" value="webhook"') && editForm.text.includes('value="release.tag_name"'));
    const saved = await svc.get(`/watches/${id}/edit`, { cookie: session, form: { template: 'webhook', name: 'Releases', value_path: 'release.name', op: 'changed', notify: 'on' } });
    assert.strictEqual(saved.status, 303, saved.text.slice(0, 300));
    const view = await request(svc.base, 'GET', `/api/v1/watches/${id}`, { token: ME });
    assert.deepStrictEqual(view.body.watch.source, { kind: 'webhook', endpoint: `/internal/hooks/${id}` });
    assert.deepStrictEqual(view.body.watch.extraction, { kind: 'json', value_path: 'release.name' });
});

t('done', async () => { await web.close(); await svc.stop(); });

t.run();
