// Reproduce a real extension reload with a stale page, then prove page refresh recovers capture.
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
const server = http.createServer((req, res) => { res.setHeader('Content-Type', 'text/html'); res.end('<html><body style="background:#ead5b2"><h1>Reload recovery test</h1></body></html>'); });
(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  if (!process.env.TEST_PROFILE) throw new Error('TEST_PROFILE must be an isolated test directory');
  const context = await chromium.launchPersistentContext(path.resolve(process.env.TEST_PROFILE), {
    headless: true, executablePath: process.env.EXTENSION_BROWSER_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    viewport: { width: 1000, height: 750 }, args: [`--disable-extensions-except=${root}`, `--load-extension=${root}`]
  });
  try {
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.locator('#snapprompt-fab-host').waitFor();
    const nextWorker = context.waitForEvent('serviceworker');
    await worker.evaluate(() => { setTimeout(() => chrome.runtime.reload(), 100); });
    await nextWorker;
    await page.locator('#fabBtn').click();
    await page.locator('[data-fab-act="capture"]').click();
    await page.locator('#snapprompt-capture-host').waitFor();
    const dialogPromise = page.waitForEvent('dialog');
    await page.mouse.move(70, 150); await page.mouse.down(); await page.mouse.move(270, 300); await page.mouse.up();
    const dialog = await dialogPromise;
    const message = dialog.message();
    await dialog.accept();
    console.log('Stale-page screenshot message:', message);
    assert.match(message, /刷新当前网页/);
    assert.ok(!message.includes('Extension context invalidated'));
    await page.reload();
    await page.locator('#snapprompt-fab-host').waitFor();
    await page.locator('#fabBtn').click();
    await page.locator('[data-fab-act="capture"]').click();
    await page.mouse.move(70, 150); await page.mouse.down(); await page.mouse.move(270, 300); await page.mouse.up();
    await page.locator('#snapprompt-host').waitFor();
    // A missing test API key is expected: reaching analysis proves screenshot capture recovered.
    await page.waitForFunction(() => document.querySelector('#snapprompt-host').shadowRoot.querySelector('#card').dataset.state === 'fail');
    assert.match(await page.locator('#errorText').innerText(), /API Key/);
    console.log('PASS real reload reports refresh action; refresh restores screenshot and reaches analysis. No API called.');
  } finally { await context.close(); server.close(); }
})().catch(err => { console.error(err); server.close(); process.exitCode = 1; });
