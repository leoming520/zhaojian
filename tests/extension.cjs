// Real MV3 extension test, with an isolated browser profile and local fake API.
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { fixture } = require('./fixture.cjs');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
const requests = [];
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII=';
const server = http.createServer((req, res) => {
  if (req.url === '/v1/chat/completions') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => { requests.push(JSON.parse(body)); res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(fixture()) } }] })); });
  } else if (req.url === '/image.png') { res.setHeader('Content-Type', 'image/png'); res.end(Buffer.from(png, 'base64')); }
  else { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><html><body style="background:#f1dec1"><h1>Local extension integration test</h1><img src="/image.png" width="300" height="300"><p>No paid API is contacted.</p></body></html>'); }
});
(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const profile = process.env.TEST_PROFILE;
  if (!profile) throw new Error('Set TEST_PROFILE to an isolated test directory.');
  const context = await chromium.launchPersistentContext(path.resolve(profile), { headless: true, executablePath: process.env.EXTENSION_BROWSER_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', viewport: { width: 1280, height: 900 }, args: [`--disable-extensions-except=${root}`, `--load-extension=${root}`] });
  try {
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    const id = new URL(worker.url()).host;
    assert.equal(await worker.evaluate(() => !!SnapPromptCore), true);
    console.log('PASS real MV3 module worker starts and imports shared contract');
    const options = await context.newPage();
    await options.goto(`chrome-extension://${id}/options.html`);
    await options.locator('#apiKey').fill('LOCAL_TEST_ONLY');
    await options.locator('#model').fill('mock-vision');
    await options.locator('#baseUrl').fill('http://remote.invalid/v1');
    await options.locator('#save').click();
    await options.getByText('远程 API 必须使用 HTTPS', { exact: false }).waitFor();
    await options.locator('#baseUrl').fill(`${origin}/v1`);
    await options.locator('#save').click();
    await options.getByText('已保存 ✓', { exact: true }).waitFor();
    const settings = await worker.evaluate(() => chrome.storage.local.get(['baseUrl', 'maxTokens']));
    assert.equal(settings.maxTokens, 8192); assert.equal(settings.baseUrl, `${origin}/v1`);
    console.log('PASS real options form validates and persists settings');
    const page = await context.newPage();
    await page.goto(origin + '/sample');
    await page.locator('#snapprompt-fab-host').waitFor();
    const tabId = await worker.evaluate(async url => (await chrome.tabs.query({})).find(tab => tab.url === url).id, origin + '/sample');
    await worker.evaluate(({ tabId, imageUrl }) => chrome.tabs.sendMessage(tabId, { type: 'SNAPPROMPT_SHOW', imageUrl }), { tabId, imageUrl: origin + '/image.png' });
    await page.waitForFunction(() => document.querySelector('#snapprompt-host').shadowRoot.querySelector('#card').dataset.state === 'success');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].messages[1].content[1].image_url.url, `data:image/png;base64,${png}`);
    console.log('PASS real remote-image fetch, worker base64 encoding, local API and four-result UI');
    await page.locator('[data-view="product_swap_prompt"]').click();
    await page.locator('#swapScope').selectOption('bottom');
    assert.match(await page.locator('#result').innerText(), /lower garment only/);
    await page.locator('[data-act="history"]').first().click();
    await page.locator('.hist-card').first().click();
    assert.match(await page.locator('#result').innerText(), /Do not redesign the garment/);
    await page.locator('[data-view="photography_prompt"]').click();
    assert.match(await page.locator('.photo-prompt').innerText(), /35 mm full-frame-equivalent/);
    await page.locator('.photo-details summary').click();
    assert.equal(await page.locator('.photo-field').count(), 9);
    const storedHistory = await worker.evaluate(() => chrome.storage.local.get('snapPromptHistory'));
    assert.equal(storedHistory.snapPromptHistory[0].schema_version, 2);
    assert.match(storedHistory.snapPromptHistory[0].photography_prompt, /phone-like depth of field/);
    console.log('PASS actual extension history restores v2 photographic estimates and prompt');
    await worker.evaluate(tabId => chrome.tabs.sendMessage(tabId, { type: 'SNAPPROMPT_CAPTURE_START' }), tabId);
    await page.locator('#snapprompt-capture-host').waitFor();
    await page.mouse.move(60, 160); await page.mouse.down(); await page.mouse.move(260, 310, { steps: 4 }); await page.mouse.up();
    await page.waitForFunction(() => document.querySelector('#snapprompt-host').shadowRoot.querySelector('#card').dataset.state === 'success');
    await page.waitForFunction(() => document.querySelector('#snapprompt-host').shadowRoot.querySelector('#card').dataset.state !== 'success');
    await page.waitForFunction(() => document.querySelector('#snapprompt-host').shadowRoot.querySelector('#card').dataset.state === 'success');
    assert.equal(requests.length, 2);
    const imageData = requests[1].messages[1].content[1].image_url.url;
    const bytes = Buffer.from(imageData.split(',')[1], 'base64');
    assert.equal(bytes.readUInt32BE(16), 200); assert.equal(bytes.readUInt32BE(20), 150);
    console.log('PASS real screenshot selection, captureVisibleTab, OffscreenCanvas crop (200 x 150) and recognition');
    console.log('5 real extension integration checks passed; zero paid API calls.');
  } finally { await context.close(); server.close(); }
})().catch(err => { console.error(err); server.close(); process.exitCode = 1; });
