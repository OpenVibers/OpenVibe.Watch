'use strict';
// Batch 12 review: the longer two-part home headline must wrap without pushing the primary action off a 390px screen.
const assert = require('assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
const { boot } = require('./helpers');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('home-390-chrome: skipped (no Chrome)'); process.exit(0); }
(async () => {
    const t = await boot(); const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-390-')); const browser = await h.launch({ tmpDir: tmp });
    try {
        const p = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
        await p.goto(t.origin + '/', { maxMs: 10000 });
        const r = await p.evaluate(`(() => { const h1=document.querySelector('.sc-hero h1'); const a=document.querySelector('.sc-hero a.btn, .sc-hero a.button, .sc-hero .sc-actions a'); const b=h1.getBoundingClientRect(); const ar=a&&a.getBoundingClientRect(); return {text:h1.innerText,height:b.height,top:b.top,actionTop:ar&&ar.top,actionBottom:ar&&ar.bottom,vh:innerHeight,sw:document.documentElement.scrollWidth,cw:document.documentElement.clientWidth}; })()`);
        assert.ok(r.text.includes('Watch a web page, feed or API') && r.text.includes('and get an alert'), 'two-part headline renders');
        assert.ok(r.height <= 220, `headline wraps within 4 lines (${r.height}px)`);
        assert.ok(r.actionTop != null && r.actionTop < r.vh && r.actionBottom <= r.vh, `primary action visible at 390px (${r.actionTop}..${r.actionBottom} in ${r.vh})`);
        assert.strictEqual(r.sw, r.cw, 'no horizontal overflow');
        console.log(`home-390-chrome: headline ${Math.round(r.height)}px; primary action ${Math.round(r.actionTop)}..${Math.round(r.actionBottom)}px in ${r.vh}px; width ${r.cw}px`);
    } finally { await browser.close(); await t.close?.(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch(e => { console.error(e); process.exit(1); });
