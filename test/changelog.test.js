'use strict';
/**
 * The update log (/updates, server/render/changelog.js): a bullet list is markup once, never escaped a second time
 * (2026-11-02 the page showed "&lt;ul&gt;&lt;li&gt;… watch&amp;#39;s"), and what the changelog says is still escaped.
 */
const assert = require('assert');
const { renderMarkdown } = require('../server/render/changelog');

const out = String(renderMarkdown([
    '## 2026-11-01 — the condition in words',
    '',
    "- The watch's condition in one sentence, with `code` and **bold**.",
    '- A second item <script>alert(1)</script>',
    '',
    'A paragraph after the list.',
].join('\n')));

assert.match(out, /<ul><li>The watch&#39;s condition in one sentence, with <code>code<\/code> and <strong>bold<\/strong>\.<\/li><li>/, out);
assert.ok(!out.includes('&lt;ul&gt;') && !out.includes('&amp;#39;'), `a list is escaped once: ${out}`);
assert.ok(out.includes('&lt;script&gt;') && !out.includes('<script>'), 'what the changelog says is still text');
assert.match(out, /<h2>2026-11-01 — the condition in words<\/h2>/);
assert.match(out, /<p>A paragraph after the list\.<\/p>/);
// A wrapped line continues its list item or paragraph (12-16, UI note #1284: fragments such as "a" and "webhook source"
// stood outside the list as paragraphs of their own).
const wrapped = String(renderMarkdown([
    '## 2026-12-16',
    '',
    '- **A schedule source** re-reads its page every',
    '  15 minutes, as it is for a cadence; a',
    '  webhook source waits for its call.',
    '- Second item.',
    '',
    'A paragraph that wraps',
    'onto a second line.',
].join('\n')));
assert.ok(wrapped.includes('<li><strong>A schedule source</strong> re-reads its page every 15 minutes, as it is for a cadence; a webhook source waits for its call.</li>'), wrapped);
assert.ok(!/<p>(?:a|webhook source[^<]*)<\/p>/.test(wrapped), 'no fragment stands alone');
assert.ok(wrapped.includes('<p>A paragraph that wraps onto a second line.</p>'), 'one paragraph, not two');
console.log('changelog: all checks passed');
