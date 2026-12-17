'use strict';
// Batch 12 review: measure the longer two-part home headline and keep the primary action on a 390px screen.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');
const showcase = require('openvibe-shared/showcase');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('home-390-chrome: skipped (no Chrome)'); process.exit(0); }
const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
const css = fs.readFileSync(path.join(shared, 'showcase.css'), 'utf8') + fs.readFileSync(path.join(shared, 'kit.css'), 'utf8') + fs.readFileSync(path.join(shared, 'room.css'), 'utf8');
const hero = showcase.hero({ eyebrow: 'OpenVibe.Watch · pages, feeds, APIs and webhooks', title: 'Watch a web page, feed or API', accent: 'and get an alert when the information you care about changes.', lede: 'Give Watch a page, a feed or a JSON API, or pick something on OpenVibe.', actions: [{ label: 'Sign in to start', href: '/auth/login', primary: true }, { label: 'How it checks', href: '#h-check' }], note: 'Free while it is in alpha.', aside: { html: '' } });
const page = `<!doctype html><html lang="en" data-theme="abyss"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>t</title><link rel="stylesheet" href="/s.css"><style>body{margin:0;font:16px system-ui}.wrap{max-width:1120px;margin:0 auto;padding:0 16px}</style></head><body><div class="wrap">${hero}<div style="height:1200px"></div></div></body></html>`;
const server = http.createServer((req,res)=>{ if(req.url==='/s.css'){res.writeHead(200,{'content-type':'text/css'});return res.end(css);} res.writeHead(200,{'content-type':'text/html'});res.end(page); });
(async()=>{
 await new Promise(ok=>server.listen(0,'127.0.0.1',ok)); const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'watch390-')); const browser=await h.launch({tmpDir:tmp});
 try { const p=await h.openPage(browser,await browser.newContext(),{width:390,height:844}); await p.goto(`http://127.0.0.1:${server.address().port}/`,{maxMs:8000});
  const r=await p.evaluate(`(() => { const h1=document.querySelector('.sc-hero h1').getBoundingClientRect(); const a=document.querySelector('.sc-hero .sc-primary').getBoundingClientRect(); return {h:Math.round(h1.height),top:Math.round(h1.top),bottom:Math.round(h1.bottom),at:Math.round(a.top),ab:Math.round(a.bottom),vh:innerHeight,sw:document.documentElement.scrollWidth,cw:document.documentElement.clientWidth}; })()`);
  assert.ok(r.h <= 220, 'headline wraps within four lines: '+JSON.stringify(r)); assert.ok(r.at >= 0 && r.ab <= r.vh, 'primary action visible: '+JSON.stringify(r)); assert.strictEqual(r.sw,r.cw,'no horizontal overflow: '+JSON.stringify(r));
  console.log('home-390-chrome: headline '+r.h+'px at '+r.top+'..'+r.bottom+'; primary action '+r.at+'..'+r.ab+' in '+r.vh+'; width '+r.cw);
 } finally { await browser.close(); server.close(); fs.rmSync(tmp,{recursive:true,force:true}); }
})().catch(e=>{console.error(e);process.exit(1);});
