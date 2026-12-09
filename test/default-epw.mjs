// The built-in Tirana EPW is the default location: radiation runs without uploading anything.
import { chromium } from 'playwright-core'; import fs from 'fs';
const b = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'] });
const p = await b.newPage({ viewport: { width: 1440, height: 900 } });
await p.route('https://fonts.**', (r) => r.fulfill({ body: '', contentType: 'text/css' }));
p.on('pageerror', (e) => console.log('[pageerror]', e.message));
await p.goto('http://localhost:8123/index.html');
await p.waitForFunction(() => document.getElementById('locInfo').textContent.startsWith('EPW'), null, { timeout: 30000 });
console.log('location:', await p.$eval('#loc', (s) => s.selectedOptions[0].textContent), '| E', await p.inputValue('#eext'), '|', await p.textContent('#locInfo'));
await p.click('#demo'); await p.waitForTimeout(300);
await p.click('#run-rad');
await p.waitForFunction(() => window.__daylight.result && window.__daylight.result.rad && !document.querySelector('#run-rad').classList.contains('busy'), null, { timeout: 120000 });
console.log('radiation:', await p.textContent('#status'));
console.log('sun box:', (await p.innerText('#sunSummary')).split('\n')[0]);
await b.close();
