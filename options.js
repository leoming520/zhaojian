const fields = Object.fromEntries(["baseUrl", "apiKey", "model", "maxTokens", "reasoningEffort", "jsonMode"].map(key => [key, document.getElementById(key)]));
const statusEl = document.getElementById("saved");
const saveEl = document.getElementById("save");
function showStatus(text, error = false) {
  statusEl.textContent = text;
  statusEl.style.color = error ? "#b42318" : "#188550";
  statusEl.style.display = "block";
}
saveEl.disabled = true;
chrome.storage.local.get(Object.keys(fields)).then(values => {
  fields.baseUrl.value = values.baseUrl || "https://api.openai.com/v1";
  fields.apiKey.value = values.apiKey || "";
  fields.model.value = values.model || "";
  fields.maxTokens.value = values.maxTokens ?? 8192;
  fields.reasoningEffort.value = values.reasoningEffort || "auto";
  fields.jsonMode.checked = values.jsonMode === true;
  saveEl.disabled = false;
}).catch(() => showStatus("读取设置失败，请重新打开设置页。", true));
document.getElementById("baseUrlPreset").addEventListener("change", e => { if (e.target.value) fields.baseUrl.value = e.target.value; });
document.getElementById("modelPreset").addEventListener("change", e => { if (e.target.value) fields.model.value = e.target.value; });
saveEl.addEventListener("click", async () => {
  saveEl.disabled = true;
  try {
    const values = Object.fromEntries(Object.entries(fields).map(([key, el]) => [key, el.type === "checkbox" ? el.checked : el.value]));
    const { endpoint, ...normalized } = SnapPromptCore.normalizeSettings(values);
    await chrome.storage.local.set(normalized);
    showStatus("已保存 ✓");
  } catch (err) { showStatus(err.message || "保存失败，请重试。", true); }
  finally { saveEl.disabled = false; }
});
