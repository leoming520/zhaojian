import "./core.js";

// SnapPrompt background service worker
// - context menus (analyze a clicked image / start a screenshot-region capture)
// - the actual API call to an OpenAI-compatible vision endpoint (BYOK)
// - cropping a captured tab screenshot down to the user's drag-selected region

const MENU_ID_IMAGE = "snapprompt-analyze";
const MENU_ID_CAPTURE = "snapprompt-capture";

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: MENU_ID_IMAGE,
    title: "用 AI 生成提示词 / Generate Prompt",
    contexts: ["image"]
  });
  chrome.contextMenus.create({
    id: MENU_ID_CAPTURE,
    title: "截图区域识别 / Screenshot Region",
    contexts: ["page"]
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (tab?.id == null) return;
  if (info.menuItemId === MENU_ID_IMAGE && info.srcUrl) {
    chrome.tabs.sendMessage(tab.id, { type: "SNAPPROMPT_SHOW", imageUrl: info.srcUrl }).catch(() => chrome.action.setBadgeText({ tabId: tab.id, text: "!" }));
  } else if (info.menuItemId === MENU_ID_CAPTURE) {
    chrome.tabs.sendMessage(tab.id, { type: "SNAPPROMPT_CAPTURE_START" }).catch(() => chrome.action.setBadgeText({ tabId: tab.id, text: "!" }));
  }
});

// requestId -> AbortController, so a cancel message from content.js can abort
// the in-flight fetch for that specific request.
const activeControllers = new Map();

let historyQueue = Promise.resolve();
async function updateHistory(message) {
  const stored = await chrome.storage.local.get("snapPromptHistory");
  let entries = Array.isArray(stored.snapPromptHistory) ? stored.snapPromptHistory : [];
  if (message.type === "SNAPPROMPT_HISTORY_CLEAR") entries = [];
  else if (message.type === "SNAPPROMPT_HISTORY_DELETE") entries = entries.filter(h => h.id !== message.id);
  else {
    const entry = message.entry;
    if (!entry || typeof entry.description !== "string") throw new Error("历史结果无效");
    entry.id = crypto.randomUUID();
    // Keep prompts even when a large screenshot cannot fit in local history.
    if ((entry.imageUrl || "").length > 1024 * 1024) entry.imageUrl = null;
    entries = [entry, ...entries].slice(0, 20);
    while (new TextEncoder().encode(JSON.stringify(entries)).length > 6 * 1024 * 1024 && entries.length > 1) entries.pop();
  }
  await chrome.storage.local.set({ snapPromptHistory: entries });
  return { ok: true };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (["SNAPPROMPT_HISTORY_SAVE", "SNAPPROMPT_HISTORY_DELETE", "SNAPPROMPT_HISTORY_CLEAR"].includes(message?.type)) {
    historyQueue = historyQueue.catch(() => {}).then(() => updateHistory(message));
    historyQueue.then(sendResponse, () => sendResponse({ ok: false, error: "本地历史存储失败" }));
    return true;
  }

  if (message?.type === "SNAPPROMPT_OPEN_OPTIONS") {
    chrome.runtime.openOptionsPage();
    return false;
  }

  if (message?.type === "SNAPPROMPT_ANALYZE") {
    const controller = new AbortController();
    const key = `${sender.tab?.id ?? "extension"}:${message.requestId}`;
    activeControllers.get(key)?.abort();
    activeControllers.set(key, controller);
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, 120000);
    const keepAlive = setInterval(() => chrome.runtime.getPlatformInfo().catch(() => {}), 20000);
    analyze(message.imageUrl, message.lang, controller.signal)
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((err) => {
        if (timedOut) {
          sendResponse({ ok: false, error: "分析超过 120 秒，已停止等待。请检查网络或调整模型后重试。" });
        } else if (controller.signal.aborted) {
          sendResponse({ ok: false, cancelled: true });
        } else {
          sendResponse({ ok: false, error: String(err?.message || err) });
        }
      })
      .finally(() => {
        clearTimeout(timeout);
        clearInterval(keepAlive);
        if (activeControllers.get(key) === controller) activeControllers.delete(key);
      });
    return true; // keep the message channel open for the async response
  }

  if (message?.type === "SNAPPROMPT_CANCEL") {
    const controller = activeControllers.get(`${sender.tab?.id ?? "extension"}:${message.requestId}`);
    if (controller) controller.abort();
    return false;
  }

  if (message?.type === "SNAPPROMPT_CAPTURE_REGION") {
    const tabId = sender?.tab?.id;
    captureRegion(tabId, message.rect, message.dpr || 1)
      .then((dataUrl) => sendResponse({ ok: true, dataUrl }))
      .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
    return true;
  }
});

// ---------- settings / request building ----------

async function getSettings() {
  return SnapPromptCore.normalizeSettings(await chrome.storage.local.get(["baseUrl", "apiKey", "model", "maxTokens", "jsonMode", "reasoningEffort"]));
}

const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const IMAGE_TYPE = /^image\/(png|jpeg|webp|gif)$/i;
async function resolveImagePayload(imageUrl, signal) {
  if (typeof imageUrl !== "string" || !imageUrl) throw new Error("图片地址为空，请重新选择图片。");
  if (/^data:/i.test(imageUrl)) {
    const match = imageUrl.match(/^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]*={0,2})$/i);
    if (!match || !match[2] || match[2].length % 4 !== 0) throw new Error("图片数据无效；请使用 PNG、JPEG、WebP、GIF 或截图。");
    if (match[2].length * 3 / 4 > MAX_IMAGE_BYTES) throw new Error("图片超过 12 MB，请改用较小截图。");
    return { type: "image_url", image_url: { url: imageUrl } };
  }
  if (!/^https?:\/\//i.test(imageUrl)) throw new Error("此图片地址无法直接读取，请使用截图区域识别。");
  let res;
  try { res = await fetch(imageUrl, { signal, credentials: "omit" }); }
  catch (err) {
    if (signal.aborted) throw err;
    throw new Error("无法读取图片，可能有防盗链或登录限制，请使用截图区域识别。");
  }
  if (!res.ok) throw new Error(`图片读取失败（HTTP ${res.status}），请使用截图区域识别。`);
  const type = (res.headers.get("content-type") || "").split(";")[0].trim();
  if (!IMAGE_TYPE.test(type)) throw new Error("链接未返回支持的图片格式，请使用截图区域识别。");
  if (Number(res.headers.get("content-length")) > MAX_IMAGE_BYTES) throw new Error("图片超过 12 MB，请改用较小截图。");
  // Bound streamed downloads even when Content-Length is missing or incorrect.
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_IMAGE_BYTES) { await reader.cancel(); throw new Error("图片超过 12 MB，请改用较小截图。"); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  if (!size) throw new Error("图片内容为空，请使用截图区域识别。");
  const dataUrl = await blobToDataUrl(new Blob(chunks, { type }));
  return { type: "image_url", image_url: { url: dataUrl } };
}

async function blobToDataUrl(blob) {
  // FileReader is not available in an extension service worker.
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return `data:${blob.type};base64,${btoa(binary)}`;
}

// ---------- screenshot-region capture ----------

async function captureRegion(tabId, rect, dpr) {
  if (tabId == null) throw new Error("找不到当前标签页，截图失败。");
  const tab = await chrome.tabs.get(tabId);
  const [activeTab] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
  if (activeTab?.id !== tabId) throw new Error("截图期间标签页已切换，请回到原页面重试。");
  const shotDataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
  const [stillActive] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
  if (stillActive?.id !== tabId) throw new Error("截图期间标签页已切换，请重新截图。");
  return cropDataUrl(shotDataUrl, rect, dpr);
}

async function cropDataUrl(dataUrl, rect, dpr) {
  if (!rect || ![rect.x, rect.y, rect.width, rect.height, dpr].every(Number.isFinite) || rect.width <= 0 || rect.height <= 0 || dpr <= 0) throw new Error("截图区域无效。");
  const blob = await (await fetch(dataUrl)).blob();
  const bitmap = await createImageBitmap(blob);
  const sx = Math.max(0, Math.min(bitmap.width - 1, Math.round(rect.x * dpr)));
  const sy = Math.max(0, Math.min(bitmap.height - 1, Math.round(rect.y * dpr)));
  const sw = Math.max(1, Math.min(bitmap.width - sx, Math.round(rect.width * dpr)));
  const sh = Math.max(1, Math.min(bitmap.height - sy, Math.round(rect.height * dpr)));
  const canvas = new OffscreenCanvas(sw, sh);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh);
  bitmap.close();
  const outBlob = await canvas.convertToBlob({ type: "image/png" });
  return blobToDataUrl(outBlob);
}

// ---------- analysis ----------

async function analyze(imageUrl, lang, signal) {
  const settings = await getSettings();
  const imagePayload = await resolveImagePayload(imageUrl, signal);
  const body = {
    model: settings.model,
    max_tokens: settings.maxTokens,
    messages: [
      { role: "system", content: SnapPromptCore.buildSystemPrompt(lang) },
      { role: "user", content: [{ type: "text", text: "Analyze Reference A and return all four required result categories, including photography_reverse and photography_prompt. Favor a coherent best-fit photographic recipe for visual likeness. Reference B will be supplied later, not in this request." }, imagePayload] }
    ]
  };
  // Provider defaults avoid rejecting custom models with unsupported parameters.
  if (settings.reasoningEffort !== "auto") body.reasoning_effort = settings.reasoningEffort;
  if (settings.jsonMode) body.response_format = { type: "json_object" };
  let res;
  try {
    res = await fetch(settings.endpoint, {
      method: "POST", redirect: "error",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${settings.apiKey}` },
      body: JSON.stringify(body), signal
    });
  } catch (err) {
    if (signal.aborted) throw err;
    throw new Error("无法连接 API，请检查网络、Base URL 和服务商可用性（不接受接口重定向）。");
  }
  if (!res.ok) throw new Error(humanizeError(res.status));
  let json;
  try { json = await res.json(); }
  catch { throw new Error("服务商返回了无效 JSON，请检查 Base URL 是否是 Chat Completions 接口。"); }
  const choice = json?.choices?.[0];
  if (choice?.finish_reason === "length") throw new Error("输出被截断，未保存不完整结果。请提高设置中的输出上限或降低推理强度后重试。");
  if (choice?.message?.refusal || choice?.finish_reason === "content_filter") throw new Error("服务商拒绝处理这张图片，请更换参考图。");
  const content = choice?.message?.content;
  const raw = typeof content === "string" ? content : Array.isArray(content) ? content.filter(x => x.type === "text").map(x => x.text || "").join("\n") : "";
  return { ...SnapPromptCore.parseResult(raw), lang: lang === "zh" ? "zh" : "en" };
}

function humanizeError(status) {
  const messages = {
    400: "请求格式被拒绝。请检查模型是否支持图片；若启用了 JSON 模式或推理强度，尝试恢复默认兼容设置。",
    401: "API Key 无效，请检查设置。", 403: "没有模型或接口访问权限，请检查账号权限。",
    404: "接口地址或模型不存在，请按服务商文档核对 Base URL 和模型名。",
    413: "图片或请求过大，请改用较小截图。",
    429: "触发限流或额度不足，请检查额度或稍后手动重试。"
  };
  return `请求失败（HTTP ${status}）：${messages[status] || (status >= 500 ? "服务商暂时出错，请稍后重试。" : "请检查服务商接口设置。")}`;
}
