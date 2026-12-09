// End-to-end check: layers switched off in Rhino (and their sub-layers) start off,
// hidden objects are left out, and switching a layer on includes it again.
// Run with the static server on :8123 (node test/serve.mjs .) and test/vis.3dm present.
import { chromium } from 'playwright-core'; import fs from 'fs';
const b = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'] });
const p = await b.newPage({ viewport: { width: 1440, height: 900 } });
await p.route('https://cdn.jsdelivr.net/npm/three@0.187.0/**', async (r) => { const u = new URL(r.request().url()); r.fulfill({ body: fs.readFileSync('node_modules/three' + u.pathname.replace('/npm/three@0.187.0', '')), contentType: 'text/javascript' }); });
await p.route('https://fonts.**', (r) => r.fulfill({ body: '', contentType: 'text/css' }));
p.on('pageerror', (e) => console.log('[pageerror]', e.message));
await p.goto('http://localhost:8123/index.html');
await p.setInputFiles('#file', 'test/vis.3dm');
await p.waitForFunction(() => window.__daylight.model && window.__daylight.model.name === 'vis.3dm', null, { timeout: 60000 });
await p.waitForTimeout(300);
const state = () => p.evaluate(() => window.__daylight.model.layers.map((l) => `${l.name}:${l.on ? 'on' : 'off'}:${l.role}:${l.tris}`).join(' | '));
console.log('layers  :', await state());
console.log('info    :', (await p.innerText('#modelInfo')).replace(/\n/g, ' | '));
console.log('objects :', await p.evaluate(() => window.__daylight.model.objects.length), '(7 in file, 1 hidden)');
await p.screenshot({ path: 'test/shot_layers_visibility.png', clip: { x: 0, y: 0, width: 380, height: 720 } });
// run DF with off layers, then switch Trees on and check it joins the calculation scene
await p.click('#run-df');
await p.waitForFunction(() => window.__daylight.result && window.__daylight.result.df && !document.querySelector('#run-df').classList.contains('busy'), null, { timeout: 120000 });
console.log('DF run  :', await p.textContent('#status'));
const rows = p.locator('#layerRows tr');
const n = await rows.count();
for (let i = 0; i < n; i++) if ((await rows.nth(i).innerText()).includes('Trees')) await rows.nth(i).locator('td.on input').check();
console.log('after ticking Trees:', await state());
await b.close();
