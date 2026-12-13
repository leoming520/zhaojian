document.getElementById("capture").addEventListener("click", async () => {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id != null) {
      await chrome.tabs.sendMessage(tab.id, { type: "SNAPPROMPT_CAPTURE_START" });
      await chrome.action.setBadgeText({ tabId: tab.id, text: "" });
    }
  } catch (e) {
    document.getElementById("popupError").textContent = "此页面无法截图。请切换到普通网页；扩展更新后需先刷新网页。";
    return;
  }
  window.close();
});

document.getElementById("settings").addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
  window.close();
});

const fabToggleEl = document.getElementById("fabToggle");
chrome.storage.local.get("snapPromptFabHidden", ({ snapPromptFabHidden }) => {
  fabToggleEl.checked = !snapPromptFabHidden;
});
fabToggleEl.addEventListener("change", () => {
  chrome.storage.local.set({ snapPromptFabHidden: !fabToggleEl.checked });
});
