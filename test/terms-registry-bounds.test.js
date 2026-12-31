'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { LIMITS } = require('openvibe-shared/ov-terms');
const { readRegistry } = require('../server/terms');

// In-memory responses only. No network, registry service or target checks.
const MAX_BYTES = 2 * 1024 * 1024;
const term = { id: 'fixture', label: 'Fixture', url: 'https://example.invalid/fixture' };
const doc = { version: 'fixture', terms: [term] };
const read = (response) => readRegistry({ url: 'https://example.invalid', fetchImpl: async () => response });
const raw = (size) => {
    const empty = JSON.stringify({ ...doc, padding: '' });
    const remaining = size - Buffer.byteLength(empty);
    const padding = 'é'.repeat(Math.floor(remaining / 2)) + 'x'.repeat(remaining % 2);
    const body = JSON.stringify({ ...doc, padding });
    assert.equal(Buffer.byteLength(body), size);
    return body;
};

for (const size of [MAX_BYTES - 1, MAX_BYTES, MAX_BYTES + 1]) {
    test(`registry response bytes ${size}`, async () => {
        const body = raw(size);
        const expected = size > MAX_BYTES ? null : doc;
        // Native Response has a readable body, and the service's buffered adapter has text().
        for (const response of [new Response(body), { status: 200, text: async () => body }]) {
            const result = await read(response);
            if (expected === null) assert.equal(result === null, true, 'over-budget reply is unavailable');
            else assert.deepEqual(result, expected);
        }
    });
}

test('declared oversized registry is refused without decoding', async () => {
    let decoded = 0;
    const response = { status: 200, headers: new Headers({ 'content-length': String(MAX_BYTES + 1) }),
        text: async () => { decoded++; return JSON.stringify(doc); },
        json: async () => { decoded++; return doc; } };
    assert.equal(await read(response), null);
    assert.equal(decoded, 0);
});

test('stream stops at the byte bound without decoding', async () => {
    const bytes = Buffer.from(raw(MAX_BYTES + 1));
    let cancelled = 0;
    const body = new ReadableStream({
        start(c) { c.enqueue(bytes.subarray(0, MAX_BYTES)); c.enqueue(bytes.subarray(MAX_BYTES)); },
        cancel() { cancelled++; },
    });
    assert.equal(await read({ status: 200, body }), null);
    assert.equal(cancelled, 1);
});

for (const count of [LIMITS.terms - 1, LIMITS.terms, LIMITS.terms + 1]) {
    test(`registry term count ${count}`, async () => {
        const terms = Array.from({ length: count }, (_, i) => ({ ...term, id: String(i) }));
        const result = await read(new Response(JSON.stringify({ version: 'fixture', terms })));
        if (count > LIMITS.terms) assert.equal(result === null, true, 'too many terms is not a partial registry');
        else assert.equal(result?.terms.length, count);
    });
}

test('empty registry is valid but partial registry is not', async () => {
    assert.deepEqual(await read(new Response('{"version":"fixture","terms":[]}')), { version: 'fixture', terms: [] });
    assert.equal(await read(new Response('{"terms":[')), null);
    assert.equal(await read(new Response(JSON.stringify({ terms: [term, term] }))), null);
    assert.deepEqual(await read({ status: 200, json: async () => doc }), doc, 'legacy injected fixture shape still works');
});
