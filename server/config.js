'use strict';
/**
 * OpenVibe.Watch configuration. Everything comes from the environment (.env in development,
 * /etc/openvibe/watch.env in production); see .env.example for the documented list.
 *
 * load(env) is pure so tests can build a config without touching process.env. `env` is also kept
 * as config.secrets: a watch source's credential is read from it by environment-variable NAME at
 * fetch time and never stored, logged or returned.
 *
 * The carrier preference order is binding (plan T18): webhook/event → ETag/Last-Modified → feed →
 * API → and only then browser polling through OpenVibe.Run. `run` below is where that last rung
 * lives; nothing in this release executes it (steps 5-7).
 */
const pkg = require('../package.json');
const { parseGrants, createSecretGrants } = require('./secret-grants');

const int = (v, d) => {
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? n : d;
};
const list = (v, d) => (v == null || v === '' ? d : String(v).split(',').map(s => s.trim()).filter(Boolean));
const strip = (v) => String(v || '').replace(/\/$/, '');

function load(env = process.env) {
    const nodeEnv = env.NODE_ENV || 'development';
    const isProduction = nodeEnv === 'production';
    const port = int(env.PORT, 4730);
    const networkUrl = strip(env.OV_NETWORK_URL || 'https://openvibe.network');
    const networkInternalUrl = strip(env.OV_NETWORK_INTERNAL_URL || 'http://127.0.0.1:4000');
    const drill = env.WATCH_DRILL === '1' || env.WATCH_DRILL === 'true';
    // The JWKS the SDK's client (openvibe-sdk/auth jwksClient) fetches, caches and keeps fresh; one URL,
    // since the SDK keeps one client per URL. Defaults to Network's internal JWKS.
    const jwksUrl = strip(env.OV_NETWORK_JWKS_URL || `${networkInternalUrl}/api/.well-known/jwks`);
    const baseUrl = strip(env.BASE_URL || (isProduction ? 'https://openvibe.watch' : `http://localhost:${port}`));
    return {
        port,
        host: env.HOST || '127.0.0.1',
        nodeEnv,
        isProduction,
        serviceId: 'watch',
        baseUrl,
        // Restore drills (WATCH_DRILL=1): request analytics stays off (server/app.js).
        drill,
        // The public site is behind nginx (and Cloudflare): trust the proxy's forwarded address, as the
        // API's own limits and same-origin checks need the real client. 0 disables it (tests).
        trustProxy: env.TRUST_PROXY != null ? Number(env.TRUST_PROXY) : 1,

        networkUrl,
        networkInternalUrl,
        jwksUrl,
        issuer: strip(env.OV_NETWORK_ISSUER || env.OV_NETWORK_URL || 'https://openvibe.network'),
        // The issuer a person's Network session token carries (sign-in); the same Network as the API's.
        networkIssuer: strip(env.OV_NETWORK_ISSUER || env.OV_NETWORK_URL || 'https://openvibe.network'),
        audience: 'openvibe.watch',
        // Per-actor limits (server/api/actor-limits.js): the API reads one app or module may make per
        // minute and per hour. Writes and manual checks set their own numbers there.
        limits: {
            minute: Math.max(1, int(env.WATCH_LIMITS_MINUTE, 120)),
            hour: Math.max(1, int(env.WATCH_LIMITS_HOUR, 3000)),
        },
        oauth: {
            clientId: env.OV_OAUTH_CLIENT_ID || 'watch',
            clientSecret: env.OV_OAUTH_CLIENT_SECRET || '',
            // The site's redirect (BASE_URL + /auth/callback) and the scope and audience a person's
            // Network session token is verified for. The scope is 'profile': the site asks for nothing
            // beyond who the person is, because it acts on its own registry, not on Network.
            redirectUri: strip(env.OV_OAUTH_REDIRECT_URI || `${baseUrl}/auth/callback`),
            scope: env.OV_OAUTH_SCOPE || 'profile',
            sessionAudience: env.OV_SESSION_AUDIENCE || 'openvibe.network',
        },
        // The site's session cookie: Secure in production (https), off in development and tests.
        cookies: { secure: env.COOKIE_SECURE ? env.COOKIE_SECURE === 'true' : isProduction },

        // PostgreSQL (ADR-035): DATABASE_URL serves (PgBouncer), DATABASE_DIRECT_URL migrates (owner role).
        db: { url: env.DATABASE_URL || '', directUrl: env.DATABASE_DIRECT_URL || '' },
        // OpenVibe.Search, read anonymously for the home page's ready-made watches (server/http/network-reads.js).
        // Off outside production unless WATCH_SEARCH_URL names one, so tests and local runs fetch nothing.
        search: { url: strip(env.WATCH_SEARCH_URL || (isProduction ? 'https://search.openvibe.network' : '')) },

        events: {
            url: strip(env.EVENTS_URL || ''),
            relayIntervalMs: int(env.EVENTS_RELAY_INTERVAL_MS, 2000),
            // OpenVibe.Events → Watch (ADR-033 account export and deletion, server/account-data.js): the secret(s) that
            // sign a delivery to POST /internal/events (comma-separated for rotation, 32+ characters each; unset → 503,
            // and no subscription is created at boot).
            secrets: String(env.WATCH_EVENTS_SECRET || '').split(',').map((x) => x.trim()).filter(Boolean),
        },

        // Event sources (server/event-sources.js): at most WATCH_EVENT_MAX_PER_HOUR event checks per watch, and the
        // Events subscriptions re-synced every WATCH_EVENT_SYNC_MS (and soon after an event watch changes).
        eventSources: {
            maxPerWatchPerHour: int(env.WATCH_EVENT_MAX_PER_HOUR, 60),
            syncMs: int(env.WATCH_EVENT_SYNC_MS, 10 * 60_000),
        },
        // Webhook sources (server/webhook-sources.js): at most WATCH_WEBHOOK_MAX_PER_HOUR deliveries wake one watch.
        webhookSources: {
            maxPerWatchPerHour: int(env.WATCH_WEBHOOK_MAX_PER_HOUR, 60),
        },
        // Email in (agent plan A3, server/webhook-sources.js): addresses at WATCH_MAIL_DOMAIN; the Cloudflare mail Worker
        // signs what it posts to /hooks/email with WATCH_MAIL_INGRESS_SECRET. Without the secret there is no email in.
        mailIn: {
            domain: (env.WATCH_MAIL_DOMAIN || 'openvibe.watch').trim().toLowerCase(),
            ingressSecret: env.WATCH_MAIL_INGRESS_SECRET || null,
        },
        // YouTube (agent plan A5, server/webhook-sources.js): the WebSub hub a YouTube watch subscribes through.
        youtube: {
            hub: (env.WATCH_YOUTUBE_HUB || 'https://pubsubhubbub.appspot.com/subscribe').trim(),
        },

        // Actions (server/actions.js): every WATCH_ACTIONS_TICK_MS deliver up to WATCH_ACTIONS_BATCH queued actions of fired
        // watches. Notifications need the Network OAuth client secret (a token for network.notifications.push).
        actions: {
            enabled: env.WATCH_ACTIONS !== 'off',
            tickMs: int(env.WATCH_ACTIONS_TICK_MS, 5000),
            batch: int(env.WATCH_ACTIONS_BATCH, 20),
            // A webhook receiver answers within this, or the attempt is retried on the backoff.
            webhookTimeoutMs: int(env.WATCH_WEBHOOK_TIMEOUT_MS, 10000),
            // OpenVibe.Actor's internal address, for actor-task and actor-agent actions.
            actorUrl: (env.WATCH_ACTOR_URL || 'http://127.0.0.1:4950').replace(/\/+$/, ''),
            // OpenVibe.Run's internal address, for run-job actions (a job for the owner in the watch's project).
            runUrl: (env.WATCH_RUN_URL || 'http://127.0.0.1:4920').replace(/\/+$/, ''),
            // OpenVibe.Codes' internal address, for codes-run actions (a coding task on the owner's own machine).
            codesUrl: (env.WATCH_CODES_URL || 'http://127.0.0.1:4900').replace(/\/+$/, ''),
            // OpenVibe.Bot's internal address, for node sources (a probe from the owner's own machine).
            botUrl: (env.WATCH_BOT_URL || 'http://127.0.0.1:4630').replace(/\/+$/, ''),
        },

        // The run carrier (server/carriers/run.js): a run source checked by one bounded browser job on OpenVibe.Run. Off
        // unless WATCH_RUN_CARRIER=1; the job's limits and lifetime are WATCH_RUN_CARRIER_TIMEOUT_MS (5 s to 10 min).
        runCarrier: {
            enabled: env.WATCH_RUN_CARRIER === '1',
            timeoutMs: Math.min(600000, Math.max(5000, int(env.WATCH_RUN_CARRIER_TIMEOUT_MS, 120000))),
            pollMs: Math.max(50, int(env.WATCH_RUN_CARRIER_POLL_MS, 2000)),
        },

        // Who may use which named secret (server/secret-grants.js): a WATCH_CRED_* credential (owners and the origins
        // it may be sent to) or a WATCH_HOOK_* webhook key (owners). No grant, no use.
        secretGrants: createSecretGrants({ grants: parseGrants(env.WATCH_SECRET_GRANTS) }),

        // The check worker: every WATCH_TICK_MS, start checks for active watches whose turn has come.
        worker: {
            enabled: env.WATCH_WORKER !== 'off',
            tickMs: int(env.WATCH_TICK_MS, 5000),
            maxConcurrent: int(env.WATCH_MAX_CONCURRENT, 8),
            // Longest wait between checks of a failing watch (exponential backoff cap).
            maxBackoffMs: int(env.WATCH_MAX_BACKOFF_MS, 6 * 3600 * 1000),
        },
        fetch: {
            userAgent: env.WATCH_USER_AGENT || `OpenVibeWatch/${pkg.version} (+https://openvibe.watch; Contact@OpenVibe.Network)`,
            timeoutMs: int(env.WATCH_FETCH_TIMEOUT_MS, 20000),
            maxBytes: int(env.WATCH_MAX_BYTES, 5 * 1024 * 1024),
            maxRedirects: int(env.WATCH_MAX_REDIRECTS, 5),
            // Minimum gap between any two requests to one host, whatever the watches say.
            hostMinIntervalMs: int(env.WATCH_HOST_MIN_INTERVAL_MS, 1000),
            allowedPorts: list(env.WATCH_ALLOWED_PORTS, ['80', '443']).map(Number),
            // Exact hostnames/IPs that may resolve to private or loopback addresses (tests and
            // deliberate on-host watches only). Empty in production.
            allowPrivateHosts: list(env.WATCH_ALLOW_PRIVATE_HOSTS, []),
        },
        observations: {
            // How many observations one check may record (a mapped feed or API can yield several
            // values; the cap keeps one pathological check from writing thousands of rows).
            maxPerCheck: int(env.WATCH_OBSERVATIONS_MAX_PER_CHECK, 100),
            // A snapshot is a capped copy of the body the value came from (observation.v1.json).
            snapshotMax: 8 * 1024,
        },
        retention: {
            // observations_days when the watch states none; a watch may override it (watch.watch@1).
            defaultDays: int(env.WATCH_RETENTION_DEFAULT_DAYS, 90),
        },
        // How many watches one owner (a person, an agent or a service) may hold; the registry enforces
        // it on create, for the API and the form alike.
        watches: {
            maxPerOwner: Math.max(1, int(env.WATCH_MAX_PER_OWNER, 50)),
        },

        // OpenVibe.Run (plan T14): the expensive last rung — browser polling — and never used before
        // steps 5-7 exist. WATCH_RUN_URL is Run's loopback port.
        run: {
            url: strip(env.WATCH_RUN_URL || 'http://127.0.0.1:4920'),
            oauth: {
                clientId: env.OV_OAUTH_CLIENT_ID || 'watch',
                clientSecret: env.WATCH_RUN_OAUTH_CLIENT_SECRET || '',
            },
        },

        // The `ai` extraction (server/ai-extract.js): one bounded reading by OpenVibe.AI per check, for the owner. Off
        // unless WATCH_AI_EXTRACTION=1; each watch also needs its own authorized flag and monthly budget.
        aiExtraction: {
            enabled: env.WATCH_AI_EXTRACTION === '1',
            url: strip(env.WATCH_AI_URL || 'http://127.0.0.1:4700'),
            maxUsdPerCheck: Math.max(0.0001, Number(env.WATCH_AI_MAX_USD_PER_CHECK) || 0.02),
            maxChars: Math.min(200000, Math.max(200, int(env.WATCH_AI_MAX_CHARS, 8000))),
            timeoutMs: Math.max(1000, int(env.WATCH_AI_TIMEOUT_MS, 20000)),
        },

        // Provider-rate evidence (server/provider-rates.js, plan P6): the official price documents of DeepInfra and
        // Featherless AI, fetched only when the flag is on and a person has enabled the source. Off by default; the
        // module is not created when off. 8 MiB covers Featherless' ~3.2 MB model list; a fetch every 6 hours is
        // polite, and a source is stale after twice that. No rate card is written here (README).
        providerRates: {
            enabled: env.WATCH_PROVIDER_RATES === '1',
            tickMs: Math.max(1000, int(env.WATCH_PROVIDER_RATES_TICK_MS, 60_000)),
            maxBytes: Math.min(32 * 1024 * 1024, Math.max(1024, int(env.WATCH_PROVIDER_RATES_MAX_BYTES, 8 * 1024 * 1024))),
            pollIntervalSec: Math.max(300, int(env.WATCH_PROVIDER_RATES_POLL_SEC, 6 * 3600)),
            staleAfterSec: Math.max(600, int(env.WATCH_PROVIDER_RATES_STALE_SEC, 12 * 3600)),
        },

        // Usage readings → OpenVibe.Billing (server/billing.js, plan T5 step 14): one check-operation reading per
        // completed check, relayed every WATCH_BILLING_INTERVAL_MS with Watch's own client-credentials token. 0 (the
        // default) is off: nothing is queued and no timer starts. Without OV_BILLING_INTERNAL_URL or the client secret,
        // readings are queued and stay local.
        billing: {
            url: strip(env.OV_BILLING_INTERNAL_URL || ''),
            clientId: env.OV_OAUTH_CLIENT_ID || 'watch',
            clientSecret: env.OV_OAUTH_CLIENT_SECRET || '',
            audience: env.OV_BILLING_AUDIENCE || 'openvibe.billing',
            timeoutMs: int(env.WATCH_BILLING_TIMEOUT_MS, 5000),
            intervalMs: int(env.WATCH_BILLING_INTERVAL_MS, 0),
        },

        secrets: env,
    };
}

module.exports = { load };
