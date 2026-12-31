'use strict';
/**
 * The link health of the term registry (plan-link-graph-1218.md, piece 7: "OpenVibe.Watch checks term targets
 * weekly"). A term points at a page on OpenVibe - a site, a docs page, a tool, a Wiki article - and a term that
 * points at a page that is gone is a link that lies to a reader and to a search engine. This module is the check:
 * it reads the registry and answers which targets do not answer.
 *
 *   const { readRegistry, checkTargets } = require('./terms');
 *   const registry = await readRegistry({ url: 'https://openvibe.network', fetchImpl });
 *   const health = await checkTargets({ terms: registry?.terms || [], fetchImpl });
 *   health.checked            how many targets were asked
 *   health.outcomes           one explicit status or refusal, per validated term
 *   health.broken             [{ id, label, url, status }]  the ones that did not answer
 *   health.refused            [{ id, label, url, why }]     the ones that were never asked (not a public https
 *                                                             page, or the guard refused the address)
 *
 * The rules:
 * - **Only our own public pages are asked.** A target must be an https page on a public host. A plain http page,
 *   a private address (the ranges Watch's own outbound guard blocks, loopback and private v4 and v6 alike) and a
 *   name that is not a public one - none of them is asked, and none of them is called broken: it is refused, with the
 *   reason, so a bad row in the registry is visible and never fetched.
 * - **The guard asks the targets, not the raw fetch.** The check goes out through Watch's own outbound guard
 *   (server/net/guard.js), so a public *name* that answers with a private address is refused at connect time: it
 *   is never asked, and it is refused with the reason - never called broken.
 * - **One request at a time, gently.** A link check is a visit to someone's own page: the targets are asked one
 *   after another, never in a burst, and each one with a short timeout.
 * - **A page that answers is healthy.** The guarded fetch follows a redirect - every hop is checked again by the
 *   guard - and the page it lands on decides: a 404 or a 500 is broken; a page that cannot be reached at all is
 *   broken with the status 0.
 * - **Nothing about a person.** The registry carries sites and pages, never people, and this module only ever
 *   reports the term's id, its label and its url.
 */
const net = require('node:net');
const { LIMITS: TERM_LIMITS } = require('openvibe-shared/ov-terms');
const { createGuard } = require('./net/guard');
const { createFetcher, guardedFetch } = require('./net/fetcher');

const REGISTRY_PATH = '/api/v1/terms';
const DEFAULT_TIMEOUT_MS = 8000;
// Match the Shared term linker's public registry response budget.
const MAX_REGISTRY_BYTES = 2 * 1024 * 1024;

// The guard's refusals: the target was never asked (the address is not ours to reach), so it is refused with
// the reason and never called broken.
const REFUSALS = {
    address_refused: 'the host answers with a private address',
    port_refused: 'the port is not allowed',
    bad_url: 'not an address',
    hop_refused: 'a redirect hop was refused',
};

// The check's own fetcher, built the first time it is needed: the same guard the service uses, so a public
// name that answers with a private address is refused at connect time. The service hands in its own guarded
// fetcher (server/index.js); this is the fallback for a caller that does not.
let ownGuarded = null;
function guardedTargetFetch() {
    if (!ownGuarded) {
        const guard = createGuard({});
        ownGuarded = guardedFetch(createFetcher({ guard, userAgent: 'OpenVibe.Watch term link check', timeoutMs: DEFAULT_TIMEOUT_MS }));
    }
    return ownGuarded;
}

// The addresses that are never ours to fetch: the same list Watch's own outbound guard blocks (server/net/guard.js),
// so a link check can never be the thing that reaches inside the network.
const blocked = new net.BlockList();
for (const [addr, prefix] of [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
    ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
    ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(addr, prefix, 'ipv4');
for (const [addr, prefix] of [
    ['::', 128], ['::1', 128], ['100::', 64], ['2001:db8::', 32], ['2001::', 23],
    ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
]) blocked.addSubnet(addr, prefix, 'ipv6');

const PRIVATE_NAME = /^(?:localhost$|.*\.localhost$|.*\.local$|.*\.internal$|.*\.home\.arpa$)/i;

/**
 * Whether a host is an address of ours to refuse: a private address (in the blocked ranges above) or a name
 * that is not a public one. A public name passes here - the guard at connect time is what refuses a name that
 * answers with a private address, and this module never pretends to do that job.
 */
function privateHost(hostname) {
    let host = String(hostname || '').toLowerCase();
    if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(host);
    if (mapped) host = mapped[1];
    if (PRIVATE_NAME.test(host)) return true;
    const family = net.isIP(host);
    if (!family) return false;
    return blocked.check(host, family === 4 ? 'ipv4' : 'ipv6');
}

/** A target we are willing to ask. */
function allowed(url) {
    let target;
    try {
        target = new URL(String(url || '').trim());
    } catch {
        return { ok: false, why: 'not an address' };
    }
    if (target.protocol !== 'https:') return { ok: false, why: 'not https' };
    if (target.username || target.password) return { ok: false, why: 'carries credentials' };
    const host = target.hostname.toLowerCase();
    if (!host) return { ok: false, why: 'not a public host' };
    if (privateHost(host)) return { ok: false, why: 'not a public host' };
    return { ok: true, url: target.toString() };
}

// Validate before naming the run or moving its cursor. A partial/malformed registry is not an empty registry.
function registryTerms(value) {
    if (!Array.isArray(value) || value.length > TERM_LIMITS.terms) return null;
    const terms = [], ids = new Set();
    const text = (s) => typeof s === 'string' && s.trim() && !/[\u0000-\u001f\u007f]/.test(s) && s.trim();
    for (const term of value) {
        const id = text(term?.id), label = text(term?.label), url = text(term?.url);
        if (!id || !label || !url || ids.has(id)) return null;
        ids.add(id);
        terms.push({ ...term, id, label, url });
    }
    return terms;
}

async function askWithDeadline(signal, timeoutMs, ask) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    let abort;
    try {
        requestSignal.throwIfAborted();
        const canceled = new Promise((_, reject) => {
            abort = () => reject(requestSignal.reason);
            requestSignal.addEventListener('abort', abort, { once: true });
        });
        return await Promise.race([Promise.resolve().then(() => {
            requestSignal.throwIfAborted();
            return ask(requestSignal);
        }), canceled]);
    } finally {
        clearTimeout(timer);
        if (abort) requestSignal.removeEventListener('abort', abort);
    }
}

// Native fetch exposes a stream; Watch's already-buffered fetch adapter exposes text().
// Count decoded UTF-8 bytes before parsing, including when Content-Length is absent.
async function registryBody(res, signal) {
    const announced = res.headers?.get?.('content-length');
    if (announced != null && Number(announced) > MAX_REGISTRY_BYTES) {
        if (res.body?.cancel) void Promise.resolve(res.body.cancel()).catch(() => {});
        return null;
    }
    let raw;
    if (res.body?.getReader) {
        const reader = res.body.getReader();
        const cancel = () => { void Promise.resolve(reader.cancel()).catch(() => {}); };
        const chunks = [];
        let total = 0;
        signal.addEventListener('abort', cancel, { once: true });
        try {
            signal.throwIfAborted();
            for (;;) {
                const { done, value } = await reader.read();
                signal.throwIfAborted();
                if (done) break;
                total += value.byteLength;
                if (total > MAX_REGISTRY_BYTES) { cancel(); return null; }
                chunks.push(Buffer.from(value));
            }
            raw = Buffer.concat(chunks, total).toString('utf8');
        } finally {
            signal.removeEventListener('abort', cancel);
            reader.releaseLock();
        }
    } else if (typeof res.text === 'function') {
        raw = await res.text();
    } else if (typeof res.json === 'function') {
        // Some injected test responses provide only a decoded value. Neither native fetch nor
        // Watch's own adapter uses this path; preserve their fixture contract with the same cap.
        const value = await res.json();
        signal.throwIfAborted();
        raw = JSON.stringify(value);
    }
    signal.throwIfAborted();
    if (typeof raw !== 'string' || Buffer.byteLength(raw, 'utf8') > MAX_REGISTRY_BYTES) return null;
    return JSON.parse(raw);
}

/**
 * The registry, or null when it cannot be read. The registry is public and versioned; a version that changed
 * since the last read is the caller's business, this only reads it.
 */
async function readRegistry({ url, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS, signal = null } = {}) {
    let base;
    try {
        base = new URL(String(url || '').replace(/\/$/, ''));
    } catch {
        return null;
    }
    if (base.protocol !== 'https:' && !(base.protocol === 'http:' && (base.hostname === '127.0.0.1' || base.hostname === 'localhost'))) return null;
    try {
        return await askWithDeadline(signal, timeoutMs, async (requestSignal) => {
            const res = await fetchImpl(base.origin + REGISTRY_PATH, { signal: requestSignal, headers: { accept: 'application/json' } });
            if (!res || res.status !== 200) return null;
            const body = await registryBody(res, requestSignal);
            const terms = registryTerms(body?.terms);
            return terms ? { version: body.version ?? null, terms } : null;
        });
    } catch {
        signal?.throwIfAborted();
        return null;
    }
}

/**
 * Ask every target, one after another. The terms are asked in the order the registry gives them, and each answer
 * is recorded before the next target is asked.
 */
async function checkTargets({ terms = [], fetchImpl = guardedTargetFetch(), timeoutMs = DEFAULT_TIMEOUT_MS, now = () => Date.now(), log = null, signal = null } = {}) {
    const out = { checked: 0, broken: [], refused: [], outcomes: [], at: now() };
    const refuse = (row) => {
        out.refused.push(row);
        out.outcomes.push({ ...row, status: null, healthy: false, refused: true });
    };
    const list = Array.isArray(terms) ? terms : [];
    for (const term of list) {
        signal?.throwIfAborted();
        const id = String(term?.id || '').trim();
        const label = String(term?.label || '').trim();
        if (!id) continue;
        const verdict = allowed(term?.url);
        if (!verdict.ok) {
            refuse({ id, label, url: term?.url ?? null, why: verdict.why });
            continue;
        }
        let status = 0;
        try {
            const res = await askWithDeadline(signal, timeoutMs, (requestSignal) => fetchImpl(verdict.url, {
                method: 'GET', redirect: 'manual', signal: requestSignal, headers: { 'user-agent': 'OpenVibe.Watch term link check' },
                // The check wants the status, not the page: a working page larger than the fetcher's cap is healthy.
                skipBody: true,
                // The same policy at every hop: a redirect to a plain http page, a private host or a page with
                // credentials in it is not a page this check asks.
                beforeHop: (next) => { const hop = allowed(next.toString()); return hop.ok ? null : { refuse: hop.why }; },
            }));
            signal?.throwIfAborted();
            const code = res?.status;
            status = Number.isInteger(code) && code >= 100 && code <= 599 ? code : 0;
        } catch (err) {
            signal?.throwIfAborted();
            const why = REFUSALS[err?.code];
            if (why) {
                // The guard refused the address (a name that answers with a private address, a port that is
                // not allowed), or the policy refused a redirect hop: the page it would land on was never asked,
                // so it is refused with the reason.
                refuse({ id, label, url: verdict.url, why: err.code === 'hop_refused' && err.message ? `${why} (${err.message})` : why });
                continue;
            }
            status = 0;
            if (log) log.warn(`[terms] ${verdict.url}: ${err.message}`);
        }
        out.checked += 1;
        const healthy = status >= 200 && status < 400;
        const row = { id, label, url: verdict.url, status };
        if (!healthy) out.broken.push(row);
        out.outcomes.push({ ...row, healthy, refused: false, why: null });
    }
    return out;
}

module.exports = { readRegistry, checkTargets, allowed, privateHost, guardedTargetFetch, REGISTRY_PATH, DEFAULT_TIMEOUT_MS };
