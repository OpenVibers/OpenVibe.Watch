'use strict';

/**
 * Server request analytics for OpenVibe.Watch (plan-analytics-1219 P1, module 1).
 *
 * One bounded event per finished request, posted to Network's P1 ingest (`network.analytics.ingest`)
 * through openvibe-sdk/analytics. Off unless ANALYTICS_INGEST_URL is set: a missing 32-byte
 * ANALYTICS_VISITOR_KEY or service token turns the collector off with one warning, never the service.
 * Restore drills start nothing. The collector hashes visitor identity itself (daily-rotating salted
 * HMAC); no raw IP or user agent enters the queue, and an account is never named without an identify
 * hook. Turning it on for real is the operator's step: Network's ingest grant for Watch's principal,
 * then ANALYTICS_INGEST_URL + ANALYTICS_VISITOR_KEY in Watch's env.
 */
const { collect } = require('openvibe-sdk/analytics');
const { serviceAuth } = require('openvibe-contracts');

const SITE = 'openvibe.watch';
const INGEST_SCOPE = 'network.analytics.ingest';

/**
 * @returns {null | Function} the SDK collector middleware (with .stats/.flush/.stop), or null when off.
 */
function createAnalyticsCollector({ config, fetchImpl = globalThis.fetch, log = console } = {}) {
    const cfg = config || {};
    if (cfg.drill) return null;
    const analytics = cfg.analytics || {};
    const ingestUrl = String(analytics.ingestUrl || '').trim().replace(/\/+$/, '');
    if (!ingestUrl) return null;
    const oauth = cfg.oauth || {};
    if (!oauth.clientId || !oauth.clientSecret || !cfg.networkInternalUrl) {
        log.warn('[Analytics] collector off: ANALYTICS_INGEST_URL is set but Watch has no OAuth client secret / Network internal URL');
        return null;
    }
    const visitorKey = String(analytics.visitorKey || '').trim();
    if (!visitorKey) {
        log.warn('[Analytics] collector off: ANALYTICS_INGEST_URL is set but ANALYTICS_VISITOR_KEY is not');
        return null;
    }
    try {
        const tokens = serviceAuth.createTokenClient({
            tokenUrl: `${String(cfg.networkInternalUrl).replace(/\/$/, '')}/oauth/token`,
            clientId: oauth.clientId,
            clientSecret: oauth.clientSecret,
            audience: 'openvibe.network',
            scope: INGEST_SCOPE,
            fetchImpl,
        });
        return collect({
            site: SITE,
            ingestUrl,
            fetch: fetchImpl,
            visitorKey,
            getServiceToken: async () => {
                const headers = await tokens.authHeaders();
                const m = /^Bearer (.+)$/.exec((headers && headers.Authorization) || '');
                if (!m) throw new Error('analytics service token unavailable');
                return m[1];
            },
        });
    } catch (e) {
        log.warn(`[Analytics] collector off: ${e.message} (set ANALYTICS_INGEST_URL and a 32-byte ANALYTICS_VISITOR_KEY to turn it on)`);
        return null;
    }
}

module.exports = { createAnalyticsCollector, SITE, INGEST_SCOPE };
