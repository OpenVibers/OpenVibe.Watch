'use strict';
/**
 * The update log (/updates) renders Watch's own CHANGELOG.md. Only the few markdown shapes a
 * changelog uses are understood — headings, bullet lists and paragraphs, with **bold** and `code`
 * inline — and the text is escaped first, so nothing a changelog says can become markup.
 */
const fs = require('fs');
const path = require('path');
const { html, raw, esc } = require('./html');

const FILE = path.join(__dirname, '..', '..', 'CHANGELOG.md');
let cache = null;

function read() {
    if (cache) return cache;
    try { cache = fs.readFileSync(FILE, 'utf8'); } catch { cache = '# Changelog\n\nNothing has been recorded yet.\n'; }
    return cache;
}

const inline = (s) => raw(String(s)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code>$1</code>'));

/** Render the changelog as escaped HTML: h2/h3, <ul><li>, <p>. A wrapped line continues the list item or paragraph above
 *  it (12-16, UI note #1284: one item broke into paragraphs mid-sentence, "a", "minutes, as it is for a cadence" and
 *  "webhook source" standing outside the list). */
function renderMarkdown(md) {
    const out = [];
    let items = null;   // the open list's items, each one's text joined across its wrapped lines
    let para = null;    // the open paragraph's lines
    // The list is markup already (each item escaped by html``): raw, or the page escapes it a second time (/updates showed
    // "&lt;ul&gt;&lt;li&gt;… watch&amp;#39;s", 2026-11-02).
    const flushList = () => { if (items) { out.push(raw(`<ul>${items.map((t) => html`<li>${inline(esc(t))}</li>`).join('')}</ul>`)); items = null; } };
    const flushPara = () => { if (para) { out.push(html`<p>${inline(esc(para.join(' ')))}</p>`); para = null; } };
    const flush = () => { flushList(); flushPara(); };
    for (const line of String(md).split(/\r?\n/)) {
        const t = line.trim();
        if (!t) { flush(); continue; }
        if (t.startsWith('### ')) { flush(); out.push(html`<h3>${inline(esc(t.slice(4)))}</h3>`); continue; }
        if (t.startsWith('## ')) { flush(); out.push(html`<h2>${inline(esc(t.slice(3)))}</h2>`); continue; }
        if (t.startsWith('# ')) { flush(); out.push(html`<h2>${inline(esc(t.slice(2)))}</h2>`); continue; }
        if (/^[-*] /.test(t)) { flushPara(); items = items || []; items.push(t.slice(2)); continue; }
        if (items) { items[items.length - 1] += ` ${t}`; continue; }
        para = para || [];
        para.push(t);
    }
    flush();
    return html`${out}`;
}

const body = () => renderMarkdown(read());

module.exports = { body, renderMarkdown };
