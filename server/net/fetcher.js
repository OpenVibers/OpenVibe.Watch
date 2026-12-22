'use strict';
/**
 * The only way Watch reaches the internet: GET (or HEAD) with an address guard (server/net/guard.js),
 * manual redirects re-checked hop by hop, conditional headers, one overall deadline covering
 * connect + headers + body, a byte cap applied to the decoded body, and no cookies.
 *
 *   fetchUrl(url, { method, headers, etag, lastModified, beforeHop(url) }) →
 *     { kind: 'response', status, headers, body (Buffer|null), finalUrl, bytes }
 *   or throws FetchError { code: timeout | too_large | address_refused | port_refused | bad_url |
 *     too_many_redirects | network | hop_refused, detail }
 *
 * Copied from OpenVibe.Sources/server/net/fetcher.js; Watch adds `method: 'HEAD'`, which a
 * conditional watch uses to ask "has this changed?" without pulling the body (the dossier's
 * "HEAD first when only change is needed").
 */
const http = require('http');
const https = require('https');
const zlib = require('zlib');
const { GuardError } = require('./guard');

class FetchError extends Error {
    constructor(code, detail) { super(detail); this.code = code; }
}

function createFetcher({ guard, userAgent, timeoutMs = 20000, maxBytes = 5 * 1024 * 1024, maxRedirects = 5 }) {
    function once(url, method, headers, deadline, capBytes, skipBody) {
        return new Promise((resolve, reject) => {
            const mod = url.protocol === 'https:' ? https : http;
            const remaining = deadline - Date.now();
            if (remaining <= 0) return reject(new FetchError('timeout', 'deadline passed'));
            let settled = false;
            const done = (fn, v) => { if (!settled) { settled = true; clearTimeout(timer); fn(v); } };
            const req = mod.request(url, {
                method,
                headers,
                lookup: guard.lookup,
                agent: false,
                timeout: remaining,
            }, (res) => {
                const status = res.statusCode;
                if (status >= 300 && status < 400 && res.headers.location) {
                    res.resume();
                    return done(resolve, { redirect: res.headers.location, status, headers: res.headers });
                }
                // A HEAD answer carries no body by definition; nothing to cap or collect.
                if (method === 'HEAD') {
                    res.resume();
                    return done(resolve, { status, headers: res.headers, body: null, bytes: 0 });
                }
                // The caller wants the status only (the term link check): a page larger than the cap is still a page
                // that answers, so the body is dropped the moment the status is known.
                if (skipBody) {
                    done(resolve, { status, headers: res.headers, body: null, bytes: 0 });
                    return res.destroy();
                }
                const declared = Number(res.headers['content-length']);
                if (Number.isFinite(declared) && declared > capBytes && status === 200) {
                    req.destroy();
                    return done(reject, new FetchError('too_large', `content-length ${declared} exceeds ${capBytes} bytes`));
                }
                let stream = res;
                const enc = String(res.headers['content-encoding'] || '').trim().toLowerCase();
                if (enc === 'gzip' || enc === 'x-gzip') stream = res.pipe(zlib.createGunzip());
                else if (enc === 'deflate') stream = res.pipe(zlib.createInflate());
                else if (enc === 'br') stream = res.pipe(zlib.createBrotliDecompress());
                const chunks = [];
                let bytes = 0;
                stream.on('data', (c) => {
                    bytes += c.length;
                    if (bytes > capBytes) {
                        req.destroy();
                        done(reject, new FetchError('too_large', `body exceeds ${capBytes} bytes`));
                        return;
                    }
                    chunks.push(c);
                });
                stream.on('end', () => done(resolve, { status, headers: res.headers, body: Buffer.concat(chunks), bytes }));
                stream.on('error', (err) => done(reject, new FetchError('network', `body: ${err.message}`)));
                res.on('aborted', () => done(reject, new FetchError('network', 'response aborted')));
            });
            const timer = setTimeout(() => {
                req.destroy();
                done(reject, new FetchError('timeout', `no complete response within ${timeoutMs} ms`));
            }, remaining);
            req.on('timeout', () => {
                req.destroy();
                done(reject, new FetchError('timeout', `no complete response within ${timeoutMs} ms`));
            });
            req.on('error', (err) => {
                if (err instanceof GuardError) return done(reject, new FetchError(err.code, err.message));
                done(reject, new FetchError('network', `${err.code || 'error'}: ${err.message}`));
            });
            req.end();
        });
    }

    async function fetchUrl(input, { method = 'GET', headers = {}, etag = null, lastModified = null, beforeHop = null, capBytes = maxBytes, sensitiveHeaders = [], skipBody = false } = {}) {
        const verb = String(method).toUpperCase() === 'HEAD' ? 'HEAD' : 'GET';
        const deadline = Date.now() + timeoutMs;
        let url;
        try { url = guard.checkUrl(input); } catch (err) { throw new FetchError(err.code || 'bad_url', err.message); }
        const h = {
            'User-Agent': userAgent,
            Accept: headers.Accept || '*/*',
            'Accept-Encoding': 'gzip, deflate, br',
            ...headers,
        };
        if (etag) h['If-None-Match'] = etag;
        if (lastModified) h['If-Modified-Since'] = lastModified;
        for (let hop = 0; ; hop++) {
            const r = await once(url, verb, h, deadline, capBytes, skipBody);
            if (!r.redirect) return { kind: 'response', status: r.status, headers: r.headers, body: r.body, bytes: r.bytes, finalUrl: url.toString() };
            if (hop >= maxRedirects) throw new FetchError('too_many_redirects', `more than ${maxRedirects} redirects`);
            let next;
            try { next = guard.checkUrl(new URL(r.redirect, url).toString()); } catch (err) { throw new FetchError(err.code || 'bad_url', `redirect: ${err.message}`); }
            if (beforeHop) {
                const verdict = await beforeHop(next);
                if (verdict && verdict.refuse) throw new FetchError('hop_refused', verdict.refuse);
            }
            // Conditional headers belong to the original resource only; credentials never leave
            // the origin they were configured for.
            delete h['If-None-Match'];
            delete h['If-Modified-Since'];
            if (next.origin !== url.origin) for (const name of sensitiveHeaders) delete h[name];
            url = next;
        }
    }

    return { fetchUrl };
}

/**
 * A fetch-shaped view of the guarded fetcher, for the code that was written against fetch() and must not
 * go around the guard (the term link check). The same guard, the same refusals, the same deadline - only
 * the shape differs: { status, ok, headers.get(name), json(), text() }.
 *
 * A refusal by the guard - a name that answers with a private address, a port that is not allowed, a URL
 * that is not one - comes out as the fetcher's error with the guard's code on it, so the caller can tell
 * "never asked" from "asked and did not answer".
 */
function guardedFetch(fetcher) {
    return async function guarded(url, { method = 'GET', headers = {}, signal = null, beforeHop = null, skipBody = false } = {}) {
        const request = fetcher.fetchUrl(url, { method, headers, beforeHop, skipBody });
        request.catch(() => {});   // the loser of the race below must stay quiet
        const abort = signal ? aborted(signal) : null;
        if (abort) abort.catch(() => {});   // and so must the loser when the request answers first
        const res = abort ? await Promise.race([request, abort]) : await request;
        const body = res.body ? res.body.toString('utf8') : '';
        return {
            status: res.status,
            ok: res.status >= 200 && res.status < 300,
            headers: {
                get: (name) => {
                    const value = res.headers[String(name).toLowerCase()];
                    return value == null ? null : String(value);
                },
            },
            json: async () => JSON.parse(body),
            text: async () => body,
        };
    };
}

/** The promise that loses when the caller's signal fires: the caller stops waiting, the request ends by itself. */
function aborted(signal) {
    return new Promise((_, reject) => {
        if (signal.aborted) return reject(new FetchError('timeout', 'the caller gave up'));
        signal.addEventListener('abort', () => reject(new FetchError('timeout', 'the caller gave up')), { once: true });
    });
}

module.exports = { createFetcher, guardedFetch, FetchError };
