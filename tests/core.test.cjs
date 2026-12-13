const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
require('../core.js');
const core = globalThis.SnapPromptCore;
const image = 'data:image/png;base64,aGVsbG8=';
const defaults = { apiKey: 'TEST_ONLY', model: 'custom-vision', baseUrl: 'https://api.example.test/v1' };

const { fixture } = require('./fixture.cjs');

function worker(fetchImpl = async () => Response.json({ choices: [{ message: { content: JSON.stringify(fixture()) }, finish_reason: 'stop' }] }), values = {}, fastTimeout = false) {
  const data = { ...defaults, ...values };
  let listener;
  const requests = [];
  const context = vm.createContext({ SnapPromptCore: core, URL, Blob, Response, TextEncoder, Uint8Array, AbortController, btoa, crypto: webcrypto,
    setTimeout: (fn, ms) => setTimeout(fn, fastTimeout && ms === 120000 ? 10 : ms), clearTimeout, setInterval, clearInterval,
    fetch: (...args) => { requests.push(args); return fetchImpl(...args); },
    chrome: { runtime: { onInstalled: { addListener() {} }, onMessage: { addListener(fn) { listener = fn; } }, getPlatformInfo: async () => ({}) },
      contextMenus: { onClicked: { addListener() {} } },
      storage: { local: { get: async () => structuredClone(data), set: async value => { Object.assign(data, structuredClone(value)); } } },
      tabs: { get: async id => ({ id, windowId: 1 }), query: async () => [{ id: 999 }] }
    }
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../background.js'), 'utf8').replace('import "./core.js";', ''), context);
  return { data, requests, context, call: (message, tab = 1) => new Promise(resolve => { if (!listener(message, { tab: { id: tab } }, resolve)) resolve(); }) };
}

test('four-result contract, fenced JSON and all visual fields survive parsing', () => {
  const parsed = core.parseResult('```json\n' + JSON.stringify(fixture()) + '\n```');
  assert.equal(parsed.reproduction_prompt, fixture().reproduction_prompt);
  assert.deepEqual(parsed.visual_analysis, fixture().visual_analysis);
});
test('empty, malformed, missing nested field, short caption and non-English prompts are rejected', () => {
  for (const raw of ['', '{', '{}', JSON.stringify({ ...fixture(), reproduction_prompt: 'A woman.' }), JSON.stringify({ ...fixture(), product_swap_prompt: fixture().product_swap_prompt + '中文' })]) assert.throws(() => core.parseResult(raw));
  const bad = fixture(); delete bad.visual_analysis.garments.neckline;
  assert.throws(() => core.parseResult(JSON.stringify(bad)), /neckline/);
});
test('swap scope overrides preserve non-target garments and enforce product fidelity', () => {
  const original = fixture();
  for (const [scope, expected] of [['top', 'upper garment only'], ['bottom', 'lower garment only'], ['outfit', 'entire main outfit']]) {
    const text = core.formatSwapPrompt(original, scope);
    assert.ok(text.includes(expected));
    assert.ok(text.includes('Do not redesign the garment'));
    assert.ok(text.includes('Preserve all non-target garments'));
    assert.ok(text.includes('attach BOTH images'));
    assert.ok(!text.includes('indigo'));
  }
  assert.equal(original.product_swap_prompt, fixture().product_swap_prompt);
});
test('settings migrate old three-field config, normalize endpoints and reject unsafe or invalid settings', () => {
  assert.equal(core.normalizeSettings(defaults).maxTokens, 8192);
  assert.equal(core.normalizeSettings({ ...defaults, baseUrl: 'https://x.test/v1/chat/completions/' }).endpoint, 'https://x.test/v1/chat/completions');
  assert.equal(core.normalizeSettings({ ...defaults, baseUrl: 'http://localhost:8000/v1' }).endpoint, 'http://localhost:8000/v1/chat/completions');
  for (const extra of [{ apiKey: '' }, { model: '' }, { baseUrl: 'http://remote.test' }, { baseUrl: 'https://user:pass@x.test' }, { baseUrl: 'https://x.test?key=secret' }, { maxTokens: 1 }, { maxTokens: 4096.5 }, { reasoningEffort: 'bogus' }]) assert.throws(() => core.normalizeSettings({ ...defaults, ...extra }));
});
test('request sends one image and four-result instruction, no incompatible forced options or retries', async () => {
  const w = worker();
  const response = await w.call({ type: 'SNAPPROMPT_ANALYZE', imageUrl: image, lang: 'zh', requestId: 'one' });
  assert.equal(response.ok, true); assert.equal(w.requests.length, 1);
  const body = JSON.parse(w.requests[0][1].body);
  assert.equal(body.messages[1].content[1].image_url.url, image);
  assert.match(body.messages[0].content, /Simplified Chinese/);
  assert.match(body.messages[0].content, /ALWAYS English/);
  assert.equal(body.temperature, undefined); assert.equal(body.reasoning_effort, undefined); assert.equal(body.response_format, undefined);
});
test('optional provider JSON and reasoning settings are opt-in', async () => {
  const w = worker(undefined, { jsonMode: true, reasoningEffort: 'low' });
  await w.call({ type: 'SNAPPROMPT_ANALYZE', imageUrl: image, requestId: 'two' });
  const body = JSON.parse(w.requests[0][1].body);
  assert.deepEqual(body.response_format, { type: 'json_object' }); assert.equal(body.reasoning_effort, 'low');
});
test('worker encodes remote image without FileReader and checks image HTTP/MIME/size', async () => {
  const w = worker(async () => new Response('abc', { headers: { 'content-type': 'image/png' } }));
  const payload = await vm.runInContext('resolveImagePayload("https://image.test/a.png", new AbortController().signal)', w.context);
  assert.equal(payload.image_url.url, 'data:image/png;base64,YWJj');
  for (const response of [new Response('x', { status: 403 }), new Response('<html>', { headers: { 'content-type': 'text/html' } }), new Response('x', { headers: { 'content-type': 'image/png', 'content-length': 13000000 } })]) {
    const bad = worker(async () => response);
    await assert.rejects(vm.runInContext('resolveImagePayload("https://image.test/a", new AbortController().signal)', bad.context));
  }
});
test('empty, oversized and unsupported image payloads fail before paid request', async () => {
  const w = worker();
  for (const imageUrl of ['', 'blob:https://x/123', 'data:image/svg+xml;base64,AAAA', 'data:image/png;base64,!']) {
    const result = await w.call({ type: 'SNAPPROMPT_ANALYZE', imageUrl, requestId: imageUrl }); assert.equal(result.ok, false);
  }
  assert.equal(w.requests.length, 0);
});
test('truncation, refusal, invalid provider JSON and content arrays handled', async () => {
  for (const choice of [{ finish_reason: 'length', message: { content: JSON.stringify(fixture()) } }, { message: { refusal: 'no' } }, { message: { content: '' } }]) {
    const w = worker(async () => Response.json({ choices: [choice] }));
    assert.equal((await w.call({ type: 'SNAPPROMPT_ANALYZE', imageUrl: image })).ok, false);
  }
  const bad = worker(async () => new Response('not json'));
  assert.equal((await bad.call({ type: 'SNAPPROMPT_ANALYZE', imageUrl: image })).ok, false);
  const good = worker(async () => Response.json({ choices: [{ message: { content: [{ type: 'text', text: JSON.stringify(fixture()) }] } }] }));
  assert.equal((await good.call({ type: 'SNAPPROMPT_ANALYZE', imageUrl: image })).ok, true);
});
test('provider errors do not echo secrets and never retry automatically', async () => {
  for (const status of [400, 401, 403, 404, 413, 429, 500]) {
    const w = worker(async () => new Response('SECRET_KEY_IMAGE', { status }));
    const res = await w.call({ type: 'SNAPPROMPT_ANALYZE', imageUrl: image });
    assert.equal(res.ok, false); assert.ok(res.error.includes(String(status))); assert.ok(!res.error.includes('SECRET')); assert.equal(w.requests.length, 1);
  }
});
test('cancel aborts only the owning tab request; timeout is distinct from cancel', async () => {
  const hanging = (_, { signal }) => new Promise((resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason), { once: true }); });
  const w = worker(hanging);
  const pending = w.call({ type: 'SNAPPROMPT_ANALYZE', imageUrl: image, requestId: 'same' }, 1);
  await new Promise(resolve => setImmediate(resolve));
  await w.call({ type: 'SNAPPROMPT_CANCEL', requestId: 'same' }, 2);
  assert.equal(w.requests[0][1].signal.aborted, false);
  await w.call({ type: 'SNAPPROMPT_CANCEL', requestId: 'same' }, 1);
  assert.equal((await pending).cancelled, true);
  const timeout = worker(hanging, {}, true);
  const result = await timeout.call({ type: 'SNAPPROMPT_ANALYZE', imageUrl: image });
  assert.match(result.error, /120/); assert.equal(result.cancelled, undefined);
});
test('history serializes concurrent changes and retains only bounded results', async () => {
  const w = worker();
  await Promise.all(Array.from({ length: 25 }, (_, i) => w.call({ type: 'SNAPPROMPT_HISTORY_SAVE', entry: { description: `result-${i}`, ts: i, imageUrl: i === 24 ? 'x'.repeat(1100000) : image } })));
  assert.equal(w.data.snapPromptHistory.length, 20);
  assert.equal(w.data.snapPromptHistory[0].description, 'result-24');
  assert.equal(w.data.snapPromptHistory[0].imageUrl, null);
  const id = w.data.snapPromptHistory[0].id;
  await w.call({ type: 'SNAPPROMPT_HISTORY_DELETE', id }); assert.equal(w.data.snapPromptHistory.length, 19);
  await w.call({ type: 'SNAPPROMPT_HISTORY_CLEAR' }); assert.equal(w.data.snapPromptHistory.length, 0);
});
test('screenshot rejects a tab that is no longer active', async () => {
  const w = worker();
  const res = await w.call({ type: 'SNAPPROMPT_CAPTURE_REGION', rect: { x: 0, y: 0, width: 10, height: 10 }, dpr: 1 });
  assert.equal(res.ok, false); assert.match(res.error, /切换/);
});



test('photographic estimates and independent English prompt survive validation', () => {
  const result = core.parseResult(JSON.stringify(fixture()));
  assert.equal(result.schema_version, 2);
  assert.equal(result.photography_reverse.focal_length.confidence, 'medium');
  assert.match(result.photography_prompt, /35 mm full-frame-equivalent/);
  assert.equal(Object.keys(result.photography_reverse).length, 11);
});
test('missing photography, invalid confidence, malformed evidence, short prompt and incomplete priorities fail', () => {
  const mutations = [r => delete r.photography_reverse, r => r.photography_reverse.lens.confidence = 'certain', r => r.photography_reverse.lighting.observed_evidence = '', r => r.photography_prompt = 'A photograph.', r => r.photography_reverse.likeness_priorities = [], r => r.photography_reverse.alternatives = ['a', 'b', 'c']];
  for (const mutate of mutations) { const result = fixture(); mutate(result); assert.throws(() => core.parseResult(JSON.stringify(result))); }
});
test('fresh network responses must use v2; no silent success missing photography output', () => {
  const old = fixture(); old.schema_version = 1; delete old.photography_reverse; delete old.photography_prompt;
  assert.throws(() => core.parseResult(JSON.stringify(old)), /schema_version/);
});
test('photographic instructions require best-fit estimates, consistency, visible anchors and no EXIF claims', () => {
  const system = core.buildSystemPrompt('zh');
  for (const rule of ['PHOTOGRAPHY_REVERSE', 'PHOTOGRAPHY_PROMPT', 'No EXIF has been provided', 'FULL-FRAME-EQUIVALENT', 'ONE coherent primary recipe', 'likeness_priorities', 'ALL THREE generation prompts are ALWAYS English']) assert.ok(system.includes(rule));
});
