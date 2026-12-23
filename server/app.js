'use strict';
/**
 * Express app: the public site (pages, sign-in, discovery), the v1 API, health/readiness and metrics.
 *
 *   /, /watches, /watches/:id, /how-it-works, /updates   the pages (http/pages.js)
 *   /auth/*                                              Network SSO with PKCE (auth/sso.js)
 *   /api/v1/*                                            the API (api/watches.js, api/checks.js), loopback-only at the vhost
 *   /api/health, /api/ready, /release.json, /metrics     (loopback only)
 *
 * The site is server-rendered and complete without JavaScript; it acts on the registry in-process as
 * the signed-in person's subject, with exactly the API's ownership rules. The API keeps working
 * unchanged: bearer tokens, one capability per route, problem+json.
 */
const path = require('path');
const express = require('express');
const { http } = require('openvibe-contracts');
const { instrument } = require('openvibe-shared/metrics');
const { createRelease } = require('openvibe-shared/release');
const cache = require('openvibe-shared/cache-policy');
const { createWatchReadiness, registerWatchGauges } = require('./observability');
const { analytics } = require('openvibe-sdk');
const { createSso } = require('./auth/sso');
const { createPageRoutes } = require('./http/pages');
const { createSharing } = require('./sharing');
const { watchesRouter } = require('./api/watches');
const { resourceIndexRouter } = require('./api/resource-index');
const { resourceControlRouter } = require('./api/resource-control');
const { checksRouter } = require('./api/checks');
const { providerRatesRouter } = require('./api/provider-rates');
const createProviderRatesConfig = require('./provider-rates-config').create;
const { createActorLimits } = require('./api/actor-limits');
const { assetVersion, send, setRelease, SITE_NAME, TAGLINE } = require('./render/layout');
const { html } = require('./render/html');
const pkg = require('../package.json');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

/** The text index non-HTML clients get for `/`; the site itself is at the same address for browsers. */
const TEXT_INDEX = [
    'OpenVibe.Watch: persistent user-defined observations and conditions over pages, feeds, APIs, webhooks and OpenVibe events.',
    'A watch states what it observes (source), how often or what pushes to it (cadence / event pattern),',
    'what value it takes (extraction), how that value is compared and when the condition fires, and what',
    'it wakes. A watch never polls when an event or a webhook will do, and it never fabricates a value:',
    'a check that failed is recorded as failed, and an absent value stays absent.',
    '',
    'Pages (HTML, server-rendered): /, /watches, /how-it-works, /updates. Sign in at /auth/login.',
    'This text index is what a client that asks for text/plain gets here.',
    '',
    'GET  /api/v1/watches, /api/v1/watches/:id                                      (watch.watch.read)',
    'POST/PATCH/DELETE /api/v1/watches[/:id], POST /api/v1/watches/:id/pause, /resume (watch.watch.manage)',
    'POST /api/v1/watches/:id/schedule                                             (watch.watch.manage)',
    'GET  /api/v1/watches/:id/observations, /api/v1/watches/:id/checks               (watch.observation.read)',
    'POST /api/v1/watches/:id/check                                                 (watch.check.run)',
    'GET  /api/health, /api/ready, /release.json',
    '',
    'Source: https://github.com/OpenVibers/OpenVibe.Watch',
    '',
].join('\n');

/** Content-Security-Policy for the site's HTML: the OpenVibe Frame (navbar, footer) is loaded from Network. */
const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline' https://openvibe.network https://static.cloudflareinsights.com; "
    + "style-src 'self' 'unsafe-inline' https://openvibe.network https://fonts.googleapis.com https://cdnjs.cloudflare.com; "
    + "font-src 'self' data: https://fonts.gstatic.com https://cdnjs.cloudflare.com; img-src 'self' data: https://openvibe.network https://openvibe.media; "
    + "connect-src 'self' https://openvibe.network https://openvibe.media https://openvibe.chat https://openvibe.events https://cloudflareinsights.com; "
    + "frame-src 'self' https://openvibe.network https://openvibe.chat; frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self' https://openvibe.network";

async function createApp({ config, db, registry, check, observations, scheduler, auth, outbox, actions = null, now, log = console, limitsNow = null, sessions, keyStore, siteLimits, fetchImpl = globalThis.fetch, accountData = null, accountSend = null, eventSources = null, webhookSources = null, billing = null, providerRates = null, env = process.env, onConfigActivate = null, sharing = null }) {
    const app = express();
    // GET /openapi.json (SEO-3): this service's public API as OpenAPI 3.1, generated from the contracts
    // (openvibe-contracts); the operations they mark internal-only are left out.
    app.get('/openapi.json', (_req, res) => {
        const doc = require('openvibe-contracts').openapi.document('watch');
        if (!doc) return res.status(404).type('text/plain').send('No API document.');
        const METHODS = new Set(['get', 'put', 'post', 'delete', 'patch', 'head', 'options']);
        const paths = {};
        for (const [p, item] of Object.entries(doc.paths || {})) {
            const kept = {};
            for (const [k, op] of Object.entries(item || {})) {
                if (!METHODS.has(k)) { kept[k] = op; continue; }
                const vis = [].concat((op && op['x-openvibe-visibility']) || []);
                if (vis.length && vis.every((v) => v === 'internal')) continue;
                kept[k] = op;
            }
            if (Object.keys(kept).some((k) => METHODS.has(k))) paths[p] = kept;
        }
        res.set('Cache-Control', 'public, max-age=3600').set('Access-Control-Allow-Origin', '*').json({ ...doc, paths });
    });
    app.disable('x-powered-by');
    app.set('trust proxy', config.trustProxy != null ? config.trustProxy : 'loopback');
    const release = createRelease({ service: 'watch', root: path.join(__dirname, '..') });
    setRelease(release.release);
    // HTTP golden signals by route template, process metrics, release_info and the Watch gauges;
    // GET /metrics answers direct loopback callers only (Track O).
    const metrics = instrument(app, { service: 'watch', release: release.release });
    app.use(require('openvibe-sdk/service').telemetryMiddleware);   // request telemetry: a no-op until server/index.js calls telemetry.init()
    // Request analytics (plan-analytics-1219, openvibe-sdk analytics.forService): one event per finished request to
    // Network's ingest. Null, nothing mounted, without ANALYTICS_INGEST_URL or in a restore drill; server/index.js stops it last.
    const traffic = analytics.forService({
        service: 'Watch', baseUrl: config.baseUrl, networkUrl: config.networkInternalUrl,
        clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret,
        mounts: ['/auth', '/shared'], drill: config.drill, env, log, fetch: fetchImpl,
    });
    app.locals.traffic = traffic;
    if (traffic) app.use(traffic);
    registerWatchGauges(metrics.registry, { db, watches: registry, check, observations, outbox, now });
    // D11 owner settings (watch.provider_rates): the switch is read through the store, env pins winning.
    const providerRatesConfig = await createProviderRatesConfig({ db, auth, config, env, log, onActivate: onConfigActivate });
    Object.defineProperty(config.providerRates, 'enabled', { enumerable: true, configurable: true, get: () => providerRatesConfig.get('enabled') });
    providerRatesConfig.mount(app);

    app.use(http.middleware());
    // One W3C trace across services (openvibe-shared/trace): calls made while serving a request carry its traceparent.
    require('openvibe-shared/trace').install(app);
    app.use((req, res, next) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
        // The API and sign-in are never cached; a page decides for itself.
        if (req.path.startsWith('/api') || req.path.startsWith('/auth')) res.setHeader('Cache-Control', 'no-store');
        next();
    });
    // ── OpenVibe.Events → Watch (loopback only: nginx answers 404 for /internal/) ──
    // network.account.export_requested and network.account.deleted (ADR-033), answered by openvibe-sdk/account-data's
    // consumer over server/account-data.js. It reads the raw body itself (the v2 signature covers it), so no body
    // parser runs before it; a request that came through a proxy is refused.
    if (accountData) {
        const send = accountSend || (async () => { throw new Error('OV_OAUTH_CLIENT_SECRET is not set: Watch cannot answer account events'); });
        // Every other event type is an event source's (plan T18 step 5, server/event-sources.js).
        app.post('/internal/events', accountData.consumer({ secrets: config.events.secrets || [], send, log, onEvent: eventSources ? eventSources.onEvent : null }));
    }
    // Webhook sources (plan T18 step 5, server/webhook-sources.js): public, signed with the watch's own secret, read raw
    // (the signature covers the exact bytes), so no body parser runs before it.
    // Email in (A3): the Cloudflare mail Worker posts each message here, signed with WATCH_MAIL_INGRESS_SECRET.
    if (webhookSources) app.post('/hooks/email', (req, res) => { webhookSources.receiveMail(req, res).catch((err) => { log.error(`[webhook-sources] mail: ${err.message}`); if (!res.headersSent) res.status(500).end(); }); });
    // YouTube's hub checks a subscription with a GET before it sends anything (server/webhook-sources.js verifyIntent).
    if (webhookSources) app.get('/hooks/:id', (req, res) => { webhookSources.verifyIntent(req, res).catch((err) => { log.error(`[webhook-sources] verify: ${err.message}`); if (!res.headersSent) res.status(500).end(); }); });
    if (webhookSources) app.post('/hooks/:id', (req, res) => { webhookSources.receive(req, res).catch((err) => { log.error(`[webhook-sources] ${err.message}`); if (!res.headersSent) res.status(500).end(); }); });
    app.use('/api', express.json({ limit: '256kb', type: ['application/json', 'application/*+json'] }));

    app.get('/api/health', (_req, res) => {
        res.json({ status: 'ok', service: 'openvibe-watch', version: pkg.version });
    });

    // Readiness (openvibe-shared/ready): 503 only when the database fails; the Network key and the
    // check worker (running, queue keeping up) are optional and degrade it (see observability.js).
    const readiness = createWatchReadiness({ db, config, registry, check, observations, scheduler, outbox, actions, billing, now, release: release.release });
    app.get('/api/ready', readiness.handler);
    // GET /release.json (ADR-016) and POST /release-metrics (open tabs' update reports into /metrics).
    release.mount(app, { registry: metrics.registry });

    // ── Who is signed in (the session cookie; never a Network token) ──
    const sso = createSso({ config, keys: keyStore, sessions, fetchImpl, now: now || (() => Date.now()), log });
    app.use(sso.middleware());
    // The one sharing system (design 2026-11-06): a watch is its owner's until the Share sheet says otherwise.
    const sharingSystem = sharing || createSharing({ db, config, fetchImpl, log });

    // ── Sign-in (OAuth2 + PKCE client of OpenVibe.Network) ──
    app.use('/auth', sso.routes());

    // ── Static assets (content-hashed ?v= → immutable) ──
    app.use('/shared', require('openvibe-shared/serve').handler());
    // ── /api/v1/watch/:id/share — the one Share sheet's API (openvibe-sdk/share) ──
    // GET/PUT .../share, .../share/requests, .../share/transfer[/accept|decline|cancel], GET /api/v1/share/people
    // and /api/v1/shared-with-me. Access is still decided by canView on the watch's page; the router answers only its
    // own paths. The sheet is a browser, so it presents the session cookie (req.viewer).
    {
        const shareApi = express.Router();
        shareApi.use(sharingSystem.shares.router({
            service: 'watch',
            authenticate: (req) => sharingSystem.shareViewer(req.viewer),
            describe: sharingSystem.describe,
        }));
        const SHARE_PATH = /^\/api\/v1\/(?:shared-with-me$|share\/people$|[^/]+\/[^/]+\/share(?:\/|$))/;
        app.use((req, res, next) => (SHARE_PATH.test(req.path) ? shareApi(req, res, next) : next()));
    }
    // Expire members and transfers and send queued share events/notifications. Unref'd: it never holds a test open.
    {
        const timer = setInterval(() => { sharingSystem.work().catch(() => { /* logged inside */ }); }, 15_000);
        if (timer.unref) timer.unref();
        app.locals.sharingTimer = timer;
    }
    // Terms, Privacy and DMCA in this site's own words (openvibe-shared/legal, profile 'service'; 11-03: the footer's
    // legal links answered 404 here). The facts must match the code: change both together.
    const legal = require('openvibe-shared/legal');
    app.get(legal.PATHS.filter((p) => p !== '/how-it-works'), legal.handler({
        "host": "openvibe.watch",
        "name": "OpenVibe.Watch",
        "id": "watch",
        "service": "watch",
        "profile": "service",
        "what": "Watch a page, a feed or a JSON API and get told when the value you care about changes or crosses the line you set, checked politely on your cadence.",
        "makes": [
                "the watches you set",
                "what each check found, and the alerts it sent"
        ],
        "fetches": true
    }));
    app.use(express.static(PUBLIC_DIR, {
        index: false, redirect: false,
        setHeaders(res, filePath) {
            const rel = path.relative(PUBLIC_DIR, filePath).split(path.sep).join('/');
            const v = res.req && res.req.query && res.req.query.v;
            res.setHeader('Cache-Control', cache.assetHeaders(rel, { hashed: !!v && v === assetVersion(rel) }));
        },
    }));

    // ── The API (unchanged: bearer tokens, one capability per route, problem+json) ──
    const limits = createActorLimits({ config, now: limitsNow || (() => Date.now()), registry: metrics.registry, log });
    // OpenVibe.Services' resource index (watch.resource.read, service tokens only): read on loopback; the public vhost 404s it.
    app.use(resourceIndexRouter({ db, auth }));
    // ...and its control API (watch.resource.control, ADR-048): suspend, resume and delete a person's watch.
    app.use(resourceControlRouter({ db, auth, registry, now }));
    app.use(watchesRouter({ registry, auth, limits, webhookSources, sharing: sharingSystem }));
    app.use(checksRouter({ registry, check, observations, auth, limits }));
    // Provider-rate evidence (plan P6, server/api/provider-rates.js): mounted only with WATCH_PROVIDER_RATES=1. With
    // the flag off every path below is the API's ordinary 404 and no timer exists.
    if (providerRates) app.use(providerRatesRouter({ providerRates, auth, limits }));
    app.use('/api', (req, res) => http.sendProblem(res, 404, 'watch.not_found', { detail: `no route ${req.method} ${req.path}`, ctx: req.ov }));

    // ── Pages ───────────────────────────────────────────────────────────────────────────────
    // `/` answers the text index only to a client that asks for plain text (the service's own index, kept from before the
    // site existed). Everyone else gets the home page: bingbot and GPTBot say "Accept: */*", and until 2026-12-06 they were
    // given this text, marked noindex, for the site's own front page.
    app.get('/', (req, res, next) => {
        const accept = String(req.get('accept') || '');
        if (!/\btext\/plain\b/.test(accept) || /\btext\/html\b/.test(accept)) return next();
        res.setHeader('Vary', 'Accept');
        return res.type('text/plain').send(TEXT_INDEX);
    });
    app.use((req, res, next) => {
        // A page is HTML; the CSP is the site's, and every page is complete without script.
        if (!req.path.startsWith('/api') && !req.path.startsWith('/auth')) res.setHeader('Content-Security-Policy', CSP);
        next();
    });

    const pageRoutes = createPageRoutes({ config, db, registry, check, observations, sessions, siteLimits, actions, log, webhookSources, sharing: sharingSystem });
    // The agent layer (openvibe-shared/agent-layer): /.well-known/agent.json and the Markdown twins of the
    // public pages. Mounted before the page routes but gated to twin requests only, so a browser keeps the
    // page's own render (signed in or out) and only a twin request reaches the agent layer. The manifest
    // path is matched exactly, so /.well-known/security.txt and the rest of /.well-known/ are untouched.
    const agentLayer = require('openvibe-shared/agent-layer');
    agentLayer.mount({ use: (mw) => app.use((req, res, next) => {
        const p = req.path || '';
        const twin = p.endsWith('.md') || req.query.format === 'markdown' || /text\/markdown/.test(String(req.get('accept') || ''));
        if (p !== '/.well-known/agent.json' && !twin) return next();
        return mw(req, res, next);
    }) }, {
        descriptor: require('./agent-descriptor'),
        render: require('./agent-pages').createAgentPages({ router: pageRoutes }).renderPublicPage,
    });

    app.use(require('./link-header').linkHeader());   // SEO-24: the head's twin and llms.txt links, as a Link: header
    app.use(pageRoutes);

    app.use((req, res) => send(res, 404, {
        viewer: req.viewer, config, path: req.originalUrl, title: 'Not found',
        body: html`<h1>Not found</h1><p>No page here. Try <a href="/">the home page</a> or <a href="/watches">your watches</a>.</p>`,
    }));

    // eslint-disable-next-line no-unused-vars
    app.use((err, req, res, _next) => {
        if (err.type === 'entity.parse.failed') return http.sendProblem(res, 400, 'watch.bad_json', { detail: 'request body is not valid JSON', ctx: req.ov });
        if (err.type === 'entity.too.large') return http.sendProblem(res, 413, 'watch.too_large', { detail: 'request body too large', ctx: req.ov });
        log.error(`[app] ${req.method} ${req.path}: ${err.stack || err}`);
        if (res.headersSent) return res.end();
        if (req.path.startsWith('/api')) return http.sendProblem(res, 500, 'watch.internal', { detail: 'internal error', ctx: req.ov });
        return res.status(500).type('text/plain').send(`Something went wrong on ${SITE_NAME}. ${TAGLINE}`);
    });

    app.locals.metrics = metrics;
    app.locals.sso = sso;
    return app;
}

module.exports = { createApp, TEXT_INDEX, CSP };
