// SnapPrompt content script: injects a floating Shadow-DOM panel next to
// the image the user right-clicked (or the region they drag-selected), and
// drives the analyze/copy/history/format flow.
//
// Visual/motion language: "Aperture Motion System" — the loading indicator is
// a camera-aperture ring that breathes at rest, spins while analyzing, and
// closes into a checkmark/× on completion. See design doc for the full spec.

(() => {
  if (window.__snapPromptInjected) return;
  window.__snapPromptInjected = true;

  let lastClickedEl = null;
  let currentImageUrl = null;
  let currentLang = "en";
  let currentStructured = false;
  let currentDescriptionText = "";
  let currentResult = null;
  let currentView = "reproduction_prompt";
  let currentScope = "outfit";
  let host = null;
  let shadow = null;
  let dragState = null;
  let captureHost = null;
  let fabHost = null;
  let fabShadow = null;
  let hintHost = null;
  let isLoading = false;
  let activeRequestId = null;
  let pickModeActive = false;
  let hoveredImg = null;
  let foldMotion = null;

  const STATUS_LABELS = {
    idle: "就绪",
    trigger: "激活中",
    executing: "分析中…",
    success: "完成",
    fail: "失败",
    cancel: "已取消"
  };

  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // A reloaded extension cannot reconnect an old content script. The user must
  // refresh the page; never reload automatically and risk losing page edits.
  async function sendRuntimeMessage(message) {
    return chrome.runtime.sendMessage(message);
  }

  function runtimeErrorText(error) {
    const message = String(error?.message || error || "未知错误");
    if (/extension context invalidated/i.test(message)) {
      return "插件连接已失效，通常是扩展更新或重新加载后，当前网页还在使用旧连接。请刷新当前网页（F5 或 Ctrl+R），然后重试截图或识别。";
    }
    return message;
  }


  document.addEventListener(
    "contextmenu",
    (e) => {
      lastClickedEl = e.target;
    },
    true
  );

  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === "SNAPPROMPT_SHOW") {
      openPanel(message.imageUrl);
    } else if (message?.type === "SNAPPROMPT_CAPTURE_START") {
      startCaptureOverlay();
    }
  });

  async function openPanel(imageUrl, anchorRect) {
    if (activeRequestId) cancelAnalyze();
    currentImageUrl = imageUrl;
    await ensurePanel();
    positionPanel(anchorRect);
    runAnalyze();
  }

  async function ensurePanel() {
    if (host) {
      host.style.display = "block";
      const card = shadow.getElementById("card");
      settleFold(false);
      card.classList.remove("is-closing", "is-collapsed");
      requestAnimationFrame(() => card.classList.add("is-open"));
      return;
    }

    host = document.createElement("div");
    host.id = "snapprompt-host";
    host.style.cssText = "all:initial;position:fixed;z-index:2147483647;top:24px;right:24px;";
    document.documentElement.appendChild(host);
    shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = `
      <style>${STYLES}</style>
      <div class="layout">
      <div class="card" id="card" data-state="idle">
        <div class="topbar" id="dragHandle">
          <div class="brand"><span class="dot"></span><b>照见</b></div>
          <div class="icons">
            <button data-act="history" title="历史记录">🕘</button>
            <button data-act="refresh" title="重新生成">↻</button>
            <button data-act="settings" title="设置">⚙</button>
            <button data-act="toggle-collapse" title="收起" aria-label="收起面板" aria-expanded="true" aria-controls="collapseContent">
              <svg viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <path d="M5 8l5 5 5-5"/>
              </svg>
            </button>
            <button data-act="close" title="关闭">×</button>
          </div>
        </div>
        <div class="fold-light" id="foldLight" aria-hidden="true"></div>
        <div class="collapse-content" id="collapseContent">
        <div class="status-row"><span class="status-chip" id="statusChip">就绪</span></div>
        <div class="view-row" role="group" aria-label="识别结果类型">
          <button class="fmt-pill" data-view="visual_analysis">视觉拆解</button>
          <button class="fmt-pill active" data-view="reproduction_prompt">复现提示词</button>
          <button class="fmt-pill" data-view="product_swap_prompt">商品换装</button>
          <button class="fmt-pill" data-view="photography_prompt">摄影反推</button>
        </div>
        <div class="swap-row" id="swapControls" hidden>
          <label for="swapScope">替换范围</label>
          <select id="swapScope"><option value="outfit">整套服装</option><option value="top">仅上衣</option><option value="bottom">仅下装</option></select>
          <p>在生图工具中附上 A：原图、B：商品图。此处生成提示词，不生成图片。</p>
        </div>
        <div class="fmt-row" id="formatControls" hidden>
          <span class="fmt-label">输出格式</span>
          <button class="fmt-pill active" data-fmt="paragraph">段落</button>
          <button class="fmt-pill" data-fmt="structured">结构化</button>
        </div>
        <div class="body">
          <div class="section-title" id="resultTitle">复现提示词</div><p class="notice" id="notice" role="status"></p>
          <div class="stage">
            <div class="aperture">
              <div class="aperture-glow"></div>
              <div class="aperture-ring"></div>
              <div class="aperture-core"></div>
              <div class="aperture-glyph">
                <svg viewBox="0 0 24 24"><path class="check-path" d="M5 12.5 L10 17.5 L19 6.5"/></svg>
                <span class="x-glyph">×</span>
              </div>
            </div>
          </div>
          <p class="hint-idle">右键图片，或点击悬浮球开始分析</p>
          <div class="skeleton"><span></span><span></span><span></span></div>
          <div class="cancel-row"><button class="btn-cancel" data-act="cancel">取消</button></div>
          <div class="result" id="result"></div>
          <p class="result-error" id="errorText"></p>
          <p class="result-cancel">已取消</p>
          <div class="tags" id="tags"></div>
        </div>
        <div class="langs" title="更改分析语言会重新调用模型；两类生图提示词始终为英文"><span class="fmt-label">分析语言 ↻</span>
          <button data-lang="zh" class="lang">中</button>
          <button data-lang="en" class="lang active">EN</button>
        </div>
        <div class="footer">
          <button class="btn ghost" data-act="copy" disabled>复制当前</button><button class="btn ghost" data-act="copy-json" disabled>复制 JSON</button>
          <button class="btn primary" data-act="refresh">重新生成</button>
        </div>
        </div>
        <div class="card-scrim" id="cardScrim" data-act="history"></div>
      </div>
      <div class="history" id="history" hidden></div>
      </div>
    `;

    shadow.addEventListener("click", (e) => {
      Promise.resolve(onShadowClick(e)).catch(err => showNotice("操作失败：" + runtimeErrorText(err)));
    });
    shadow.addEventListener("pointermove", e => {
      const tile = e.target.closest(".hist-card");
      if (!tile || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
      const bounds = tile.getBoundingClientRect();
      tile.style.setProperty("--light-x", `${((e.clientX - bounds.left) / bounds.width) * 100}%`);
      tile.style.setProperty("--light-y", `${Math.max(0, e.clientY - bounds.top)}px`);
    });
    shadow.addEventListener("keydown", e => {
      if (e.target.matches(".hist-card") && ["Enter", " "].includes(e.key)) {
        e.preventDefault();
        loadHistoryItem(e.target.dataset.histId).catch(err => showNotice(err.message));
      }
    });
    shadow.getElementById("swapScope").addEventListener("change", e => {
      currentScope = e.target.value;
      renderResult();
    });
    shadow.getElementById("dragHandle").addEventListener("mousedown", onDragStart);
    requestAnimationFrame(() => shadow.getElementById("card").classList.add("is-open"));

    const { snapPromptStructured } = await chrome.storage.local.get("snapPromptStructured").catch(() => ({}));
    currentStructured = !!snapPromptStructured;
    shadow.querySelectorAll("[data-fmt]").forEach((b) => {
      b.classList.toggle("active", (b.dataset.fmt === "structured") === currentStructured);
    });
  }

  function onShadowClick(e) {
    const btn = e.target.closest("[data-act]");
    if (btn) {
      const act = btn.dataset.act;
      if (act === "cancel") return cancelAnalyze();
      if (act === "close") { cancelAnalyze(); return closePanel(); }
      if (isLoading) return; // ignore other actions while a request is in flight
      if (act === "close") return closePanel();
      if (act === "toggle-collapse") return toggleCollapse();
      if (act === "settings")
        return sendRuntimeMessage({ type: "SNAPPROMPT_OPEN_OPTIONS" });
      if (act === "refresh") return runAnalyze();
      if (act === "copy") return copyResult();
      if (act === "copy-json") return copyResult(true);
      if (act === "history") return toggleHistory();
      if (act === "clear-history") return clearHistory();
      if (act === "delete-history") return deleteHistoryItem(btn.dataset.histId);
    }
    if (isLoading) return;
    const viewBtn = e.target.closest("[data-view]");
    if (viewBtn && !viewBtn.disabled && [1, 2].includes(currentResult?.schema_version)) {
      currentView = viewBtn.dataset.view;
      renderResult();
      return;
    }
    const langBtn = e.target.closest("[data-lang]");
    if (langBtn) {
      if (currentLang === langBtn.dataset.lang) return;
      currentLang = langBtn.dataset.lang;
      shadow.querySelectorAll(".lang").forEach((b) => b.classList.toggle("active", b === langBtn));
      runAnalyze();
      return;
    }
    const fmtBtn = e.target.closest("[data-fmt]");
    if (fmtBtn) {
      currentStructured = fmtBtn.dataset.fmt === "structured";
      shadow.querySelectorAll("[data-fmt]").forEach((b) => b.classList.toggle("active", b === fmtBtn));
      chrome.storage.local.set({ snapPromptStructured: currentStructured }).catch(() => {});
      renderResult();
      return;
    }
    const histItem = e.target.closest("[data-hist-id]");
    if (histItem) {
      loadHistoryItem(histItem.dataset.histId);
    }
  }

  // Plays the shared "is-open" (animation) -> "is-closing" (transition) exit
  // sequence and calls onDone once it's actually finished.
  //
  // Bug this works around: swapping an animation-driven class for a
  // transition-driven class in the same synchronous tick does not reliably
  // fire `transitionend` — verified directly (built a throwaway repro of the
  // exact same two rules: transitionend never fired without a forced reflow
  // in between, every time). Without the reflow, `hidden`/display cleanup in
  // onDone never runs, so the panel looks closed but is actually stuck —
  // every later click matches the "still open" branch of its toggle instead
  // of ever reopening. The `void el.offsetWidth` forces the browser to
  // register the "is-open removed" state before "is-closing" is added. A
  // timeout fallback is kept anyway as a safety net against any other case
  // that skips transitionend (reduced-motion, a future style change, etc.).
  function playClose(el, onDone) {
    el.classList.remove("is-open");
    void el.offsetWidth; // force a reflow so the transition actually registers
    el.classList.add("is-closing");
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      el.removeEventListener("transitionend", handler);
      clearTimeout(fallback);
      el.classList.remove("is-closing");
      onDone();
    };
    const handler = (e) => {
      if (e.target === el) finish();
    };
    el.addEventListener("transitionend", handler);
    const fallback = setTimeout(finish, 250);
  }

  function closePanel() {
    if (!host) return;
    const card = shadow.getElementById("card");
    settleFold(foldMotion?.collapsed ?? card.classList.contains("is-collapsed"));
    playClose(card, () => {
      host.style.display = "none";
    });
  }

  function settleFold(collapsed) {
    const card = shadow.getElementById("card");
    const content = shadow.getElementById("collapseContent");
    if (foldMotion) {
      foldMotion.animations.forEach(animation => animation.cancel());
      foldMotion = null;
    }
    card.classList.toggle("is-collapsed", collapsed);
    card.classList.remove("is-folding");
    content.inert = collapsed;
    const button = shadow.querySelector('[data-act="toggle-collapse"]');
    button.setAttribute("aria-expanded", String(!collapsed));
    button.setAttribute("aria-label", collapsed ? "展开面板" : "收起面板");
    button.title = collapsed ? "展开" : "收起";
  }

  function toggleCollapse() {
    const card = shadow.getElementById("card");
    const content = shadow.getElementById("collapseContent");
    const collapsed = !(foldMotion?.collapsed ?? card.classList.contains("is-collapsed"));
    // Capture the current animated size before cancelling, so rapid clicks reverse smoothly.
    // Layout height excludes the card squash/stretch, including during reversal.
    const fromHeight = parseFloat(getComputedStyle(content).height) || 0;
    const fromOpacity = fromHeight < 1 ? "0" : getComputedStyle(content).opacity;
    const fromRadius = getComputedStyle(card).borderRadius;
    const fromScale = getComputedStyle(card).scale;
    settleFold(false);
    if (collapsed) {
      const history = shadow.getElementById("history");
      history.hidden = true;
      history.classList.remove("is-open");
      card.classList.remove("history-open");
    }
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) { settleFold(collapsed); return; }
    const fullHeight = parseFloat(getComputedStyle(content).height) || 0;
    card.classList.add("is-folding");
    content.inert = collapsed;
    shadow.querySelector('[data-act="toggle-collapse"]').setAttribute("aria-expanded", String(!collapsed));
    const duration = collapsed ? 560 : 680;
    const timing = { duration, easing: "cubic-bezier(.22,.85,.22,1)", fill: "both" };
    const springTiming = { duration, easing: "linear", fill: "both" };
    const frame = (height, opacity, offset) => ({ height: `${height}px`, opacity, offset, easing: "cubic-bezier(.3,0,.2,1)" });
    // A short anticipation, squash/stretch and two diminishing rebounds feel soft,
    // while measured height keeps text sharp and the final layout exact.
    const fold = content.animate(collapsed ? [
      frame(fromHeight, fromOpacity, 0),
      frame(fromHeight * .98, fromOpacity, .14),
      frame(0, 0, .66),
      frame(0, 0, 1)
    ] : [
      frame(fromHeight, fromOpacity, 0),
      frame(fullHeight * 1.025, 1, .57),
      frame(fullHeight * .988, 1, .77),
      frame(fullHeight, 1, 1)
    ], springTiming);
    const jellyScales = collapsed ? [
      [fromScale, 0], [".965 1.035", .17], ["1.06 .90", .56],
      [".985 1.065", .74], ["1.01 .98", .88], ["1 1", 1]
    ] : [
      [fromScale, 0], ["1.045 .955", .16], [".965 1.025", .53],
      ["1.023 .985", .73], [".994 1.007", .88], ["1 1", 1]
    ];
    const animations = [fold,
      card.animate(jellyScales.map(([scale, offset]) => ({ scale, offset, easing: "cubic-bezier(.3,0,.2,1)" })), springTiming),
      card.animate([{ borderRadius: fromRadius }, { borderRadius: collapsed ? "28px" : "18px" }], timing),
      shadow.getElementById("foldLight").animate([
        { opacity: 0, transform: `scaleX(${collapsed ? 1 : .08})` },
        { opacity: 1, offset: .35 },
        { opacity: 0, transform: `scaleX(${collapsed ? .08 : 1})` }
      ], { duration: duration + 80, easing: "ease-in-out" }),
      card.animate([
        { boxShadow: "0 20px 48px rgba(56,60,89,.12), 0 0 0 rgba(255,111,18,0)" },
        { boxShadow: "0 20px 48px rgba(56,60,89,.12), 0 0 32px rgba(255,111,18,.34)", offset: .4 },
        { boxShadow: "0 20px 48px rgba(56,60,89,.12), 0 0 0 rgba(255,111,18,0)" }
      ], { duration, easing: "ease-out" })
    ];
    const motion = { collapsed, animations };
    foldMotion = motion;
    fold.finished.then(() => { if (foldMotion === motion) settleFold(collapsed); }).catch(() => {});
  }

  function positionPanel(anchorRect) {
    if (!host) return;
    const rect = anchorRect || (lastClickedEl && lastClickedEl.getBoundingClientRect());
    if (!rect) { host.style.top = "16px"; return; }
    const top = Math.max(16, Math.min(rect.top, window.innerHeight - 680));
    let left = rect.right != null ? rect.right + 16 : rect.left + (rect.width || 0) + 16;
    if (left + 396 > window.innerWidth) left = Math.max(16, rect.left - 396);
    host.style.top = `${top}px`;
    host.style.left = `${Math.max(16, Math.min(left, window.innerWidth - 396))}px`;
    host.style.right = "auto";
  }

  function onDragStart(e) {
    if (e.target.closest("button")) return;
    const rect = host.getBoundingClientRect();
    dragState = { dx: e.clientX - rect.left, dy: e.clientY - rect.top };
    window.addEventListener("mousemove", onDragMove);
    window.addEventListener("mouseup", onDragEnd);
  }
  function onDragMove(e) {
    if (!dragState) return;
    const margin = 8;
    const rect = host.getBoundingClientRect();
    const maxLeft = window.innerWidth - rect.width - margin;
    const maxTop = window.innerHeight - rect.height - margin;
    const left = Math.min(Math.max(e.clientX - dragState.dx, margin), Math.max(margin, maxLeft));
    const top = Math.min(Math.max(e.clientY - dragState.dy, margin), Math.max(margin, maxTop));
    host.style.left = `${left}px`;
    host.style.top = `${top}px`;
    host.style.right = "auto";
  }
  function onDragEnd() {
    dragState = null;
    window.removeEventListener("mousemove", onDragMove);
    window.removeEventListener("mouseup", onDragEnd);
  }

  // Drives every visual transition off a single attribute — CSS owns idle
  // breathing, the trigger ripple, the spinning/breathing "executing" ring,
  // and the success/fail/cancel settle animations. This is also what makes
  // cancel instant: switching the attribute cuts the animation immediately,
  // no JS timeline to unwind.
  function setState(state, payload) {
    const card = shadow.getElementById("card");
    card.dataset.state = state;
    const chip = shadow.getElementById("statusChip");
    if (chip) chip.textContent = STATUS_LABELS[state] || state;

    shadow.querySelectorAll('[data-act="copy"], [data-act="copy-json"]').forEach(b => b.disabled = state !== "success");
    shadow.querySelectorAll('[data-view], [data-fmt], [data-lang], #swapScope').forEach(b => b.disabled = isLoading);
    if (state === "success") {
      currentResult = payload;
      renderResult();
    } else if (state === "fail") {
      shadow.getElementById("errorText").textContent = payload || "生成失败，请重试。";
    }
  }

  function showNotice(message = "") {
    if (shadow) shadow.getElementById("notice").textContent = message;
  }

  const SECTION_LABELS = { subject: "人物", garments: "服装结构与面料", composition: "构图", camera: "机位与镜头观感", environment: "场景", lighting: "光线", photography: "摄影语言", uncertainties: "不确定信息", negative_constraints: "负面约束" };
  const DETAIL_LABELS = { appearance: "外观", hair: "发型", makeup: "妆容", expression: "表情", body_proportions: "比例", pose: "姿势", categories: "品类", neckline: "领口", sleeves: "袖型", fit_silhouette: "版型", length: "衣长", construction: "结构细节", fabric_appearance: "面料观感", texture_weight_drape: "纹理 / 厚度 / 垂坠", colors_patterns: "颜色 / 图案", headwear_coverage: "头饰与覆盖", footwear_accessories: "鞋袜与配饰", framing: "景别", subject_placement: "主体位置", headroom_floor: "留白与地面", aspect_ratio: "画幅", height_angle: "高度 / 角度", distance_impression: "距离观感", focal_length_impression: "焦段观感", depth_of_field: "景深", setting: "环境类型", walls_floor: "墙面 / 地板", objects_positions: "物品及位置", clutter: "杂物密度", source_direction: "光源 / 方向", softness_shadows: "柔硬与阴影", exposure_contrast: "曝光 / 反差", color_temperature: "色温", style: "风格", skin_processing: "皮肤与修饰", color_palette: "色彩", social_media_language: "社媒摄影语言" };

  function exportResult() {
    if (![1, 2].includes(currentResult?.schema_version)) return currentResult;
    return { schema_version: currentResult.schema_version, ...(currentResult.photography_prompt ? { photography_reverse: currentResult.photography_reverse, photography_prompt: currentResult.photography_prompt } : {}), visual_analysis: currentResult.visual_analysis, reproduction_prompt: currentResult.reproduction_prompt, product_swap_prompt: SnapPromptCore.formatSwapPrompt(currentResult, currentScope), tags: currentResult.tags, lang: currentLang, swap_scope: currentScope };
  }

  function renderResult() {
    if (!currentResult) return;
    const modern = [1, 2].includes(currentResult.schema_version);
    if (currentView === "photography_prompt" && !currentResult.photography_prompt) currentView = "reproduction_prompt";
    const resultEl = shadow.getElementById("result");
    resultEl.classList.toggle("is-photography", modern && currentView === "photography_prompt");
    const title = { visual_analysis: "视觉拆解", reproduction_prompt: "复现提示词 · EN", product_swap_prompt: "商品换装 · EN", photography_prompt: "摄影效果反推" };
    shadow.getElementById("resultTitle").textContent = modern ? title[currentView] : "历史结果（旧版）";
    shadow.querySelectorAll("[data-view]").forEach(b => { b.classList.toggle("active", modern && b.dataset.view === currentView); b.disabled = !modern || (b.dataset.view === "photography_prompt" && !currentResult.photography_prompt); b.title = b.dataset.view === "photography_prompt" && !currentResult.photography_prompt ? "此历史尚无摄影反推，请重新生成" : ""; });
    shadow.getElementById("swapControls").hidden = !modern || currentView !== "product_swap_prompt";
    shadow.getElementById("formatControls").hidden = !modern || currentView !== "visual_analysis";
    if (!modern) {
      currentDescriptionText = currentResult.description || "";
      resultEl.textContent = currentDescriptionText;
      showNotice("旧版历史可查看和复制；点击重新生成可升级为四类结果。");
    } else if (currentView === "photography_prompt") {
      currentDescriptionText = currentResult.photography_prompt;
      const photo = currentResult.photography_reverse;
      const labels = { camera_system: "相机类型 / 成像方式", lens: "镜头类型", focal_length: "等效焦段", aperture_depth: "光圈 / 景深", camera_position: "机位 / 角度 / 距离", focus_motion: "对焦 / 运动表现", lighting: "布光方案", exposure_color: "曝光 / 色温", processing: "色彩 / 肤质 / 后期" };
      const confidence = { low: "低", medium: "中", high: "高" };
      resultEl.innerHTML = `<div class="photo-intro">以接近原图观感为目标。以下为摄影方案推测，非拍摄参数读取。复制当前仅复制英文生图提示词。</div>
        <details class="photo-details"><summary>查看相机、镜头、焦段与布光推测</summary>
        ${Object.keys(SnapPromptCore.PHOTO_FIELDS).map(key => {
          const f = photo[key];
          return `<section class="photo-field"><div class="photo-field-head"><b>${escapeHtml(labels[key])}</b><span class="photo-confidence">置信度 ${escapeHtml(confidence[f.confidence])}</span></div><p>${escapeHtml(f.estimated_setup)}</p><small>画面依据：${escapeHtml(f.observed_evidence)}</small></section>`;
        }).join("")}
        ${photo.alternatives.length ? `<p class="photo-alternatives">其他可能：${photo.alternatives.map(escapeHtml).join("；")}</p>` : ""}</details>
        <div class="photo-priorities"><b>接近原图的关键</b><ol>${photo.likeness_priorities.map(item => `<li>${escapeHtml(item)}</li>`).join("")}</ol></div>
        <h3>摄影生图提示词 · EN</h3><div class="photo-prompt">${escapeHtml(currentDescriptionText)}</div>`;
    } else if (currentView === "visual_analysis") {
      currentDescriptionText = JSON.stringify(currentResult.visual_analysis, null, 2);
      if (currentStructured) {
        resultEl.innerHTML = Object.entries(currentResult.visual_analysis).map(([section, values]) => {
          const label = currentLang === "zh" ? SECTION_LABELS[section] : section;
          const lines = Array.isArray(values) ? values.map(escapeHtml).join("<br>") || "—" : Object.entries(values).map(([key, value]) => `<div class="field-row"><span class="field-key">${escapeHtml(currentLang === "zh" ? DETAIL_LABELS[key] || key : key)}</span><span class="field-val">${escapeHtml(value)}</span></div>`).join("");
          return `<h3>${escapeHtml(label)}</h3>${lines}`;
        }).join("");
      } else {
        currentDescriptionText = Object.entries(currentResult.visual_analysis).map(([key, value]) => `${currentLang === "zh" ? SECTION_LABELS[key] : key}: ${Array.isArray(value) ? value.join("; ") || "—" : Object.values(value).join("; ")}`).join("\n\n");
        resultEl.textContent = currentDescriptionText;
      }
    } else {
      currentDescriptionText = currentView === "product_swap_prompt" ? SnapPromptCore.formatSwapPrompt(currentResult, currentScope) : currentResult.reproduction_prompt;
      resultEl.textContent = currentDescriptionText;
    }
    shadow.getElementById("tags").innerHTML = (currentResult.tags || []).map(t => `<span class="chip">${escapeHtml(t)}</span>`).join("");
  }

  async function runAnalyze() {
    if (!currentImageUrl) { showNotice("此历史图片未保留，请重新选择原图后识别。"); return; }
    if (activeRequestId) cancelAnalyze();
    isLoading = true;
    const requestId = crypto.randomUUID();
    activeRequestId = requestId;
    const imageUrl = currentImageUrl;
    const lang = currentLang;
    showNotice();
    setState("trigger");
    await wait(200);
    if (activeRequestId !== requestId) return;
    setState("executing");
    let watchdog;
    try {
      const resp = await Promise.race([
        sendRuntimeMessage({ type: "SNAPPROMPT_ANALYZE", imageUrl, lang, requestId }),
        new Promise((_, reject) => { watchdog = setTimeout(() => {
          sendRuntimeMessage({ type: "SNAPPROMPT_CANCEL", requestId }).catch(() => {});
          reject(new Error("等待后台响应超时，请重新生成；若扩展刚更新，请刷新网页。"));
        }, 125000); })
      ]);
      if (activeRequestId !== requestId) return;
      isLoading = false;
      activeRequestId = null;
      if (resp?.cancelled) { setState("cancel"); return; }
      if (!resp?.ok) { setState("fail", resp?.error || "生成失败，请重试。"); return; }
      setState("success", resp);
      const saved = await sendRuntimeMessage({ type: "SNAPPROMPT_HISTORY_SAVE", entry: { ...resp, imageUrl, lang, swap_scope: currentScope, ts: Date.now() } }).catch(() => ({ ok: false }));
      if (currentResult === resp && !isLoading && !saved?.ok) showNotice("结果已生成，但历史保存失败；请先复制结果。");
    } catch (err) {
      if (activeRequestId !== requestId) return;
      isLoading = false;
      activeRequestId = null;
      setState("fail", "无法完成识别：" + runtimeErrorText(err));
    } finally { clearTimeout(watchdog); }
  }

  function cancelAnalyze() {
    if (!activeRequestId) return;
    sendRuntimeMessage({ type: "SNAPPROMPT_CANCEL", requestId: activeRequestId }).catch(() => {});
    isLoading = false;
    activeRequestId = null;
    setState("cancel");
  }

  async function copyResult(asJson = false) {
    if (!currentResult || shadow.getElementById("card").dataset.state !== "success") return;
    try {
      await navigator.clipboard.writeText(asJson ? JSON.stringify(exportResult(), null, 2) : currentDescriptionText);
      const btn = shadow.querySelector(asJson ? '[data-act="copy-json"]' : '[data-act="copy"]');
      const original = btn.textContent;
      btn.textContent = "已复制 ✓";
      setTimeout(() => (btn.textContent = original), 1200);
    } catch { showNotice("浏览器阻止了剪贴板访问，请选中结果文字后手动复制。"); }
  }

  // History is a right-edge drawer: plain two-state transform transition
  // (translateX 100% <-> 0), asymmetric in/out duration+easing per spec, so
  // it doesn't need the animation->transition reflow workaround playClose()
  // exists for — removing "is-open" reverts straight to the base rule's own
  // transition. Kept the same transitionend+timeout-fallback shape anyway
  // for consistency and because the safety net is cheap insurance either way.
  async function toggleHistory() {
    const panel = shadow.getElementById("history");
    const card = shadow.getElementById("card");
    if (!panel.hidden) {
      panel.classList.remove("is-open");
      card.classList.remove("history-open");
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        panel.removeEventListener("transitionend", handler);
        clearTimeout(fallback);
        panel.hidden = true;
      };
      const handler = (e) => {
        if (e.target === panel) finish();
      };
      panel.addEventListener("transitionend", handler);
      const fallback = setTimeout(finish, 260);
      return;
    }
    await renderHistory();
    const bounds = card.getBoundingClientRect();
    const fitsRight = bounds.right + 284 <= window.innerWidth;
    const fitsLeft = bounds.left >= 284;
    panel.style.left = fitsRight ? "calc(100% + 12px)" : fitsLeft ? "auto" : "0px";
    panel.style.right = !fitsRight && fitsLeft ? "calc(100% + 12px)" : "auto";
    panel.hidden = false;
    card.classList.add("history-open");
    requestAnimationFrame(() => panel.classList.add("is-open"));
  }

  async function renderHistory() {
    const panel = shadow.getElementById("history");
    const { snapPromptHistory = [] } = await chrome.storage.local.get("snapPromptHistory");
    panel.innerHTML =
      `<div class="hist-head">
        <span>历史记录 · ${snapPromptHistory.length}/20</span>
        <div class="hist-head-actions">
          <button class="hist-clear" data-act="clear-history">清空</button>
          <button class="hist-close" data-act="history" title="关闭">×</button>
        </div>
      </div>` +
      `<div class="hist-list">` +
      (snapPromptHistory
        .map(
          (h, i) => `
        <div class="hist-card" tabindex="0" aria-label="打开历史记录" data-hist-id="${escapeHtml(h.id)}" style="animation-delay:${i * 40}ms">
          <button class="hist-del" data-act="delete-history" data-hist-id="${escapeHtml(h.id)}" title="删除这条记录">×</button>
          ${safeHistoryImage(h.imageUrl)}
          <span>${escapeHtml((h.description || "").slice(0, 60))}…</span>
        </div>`
        )
        .join("") || `<div class="hist-empty">暂无历史</div>`) +
      `</div>`;
  }

  function safeHistoryImage(url) {
    if (typeof url !== "string" || !/^(https?:\/\/|data:image\/(png|jpeg|webp|gif);base64,)/i.test(url)) return "";
    return `<div class="hist-photo"><img src="${escapeHtml(url)}" loading="lazy" referrerpolicy="no-referrer" alt="历史参考图" /></div>`;
  }

  async function deleteHistoryItem(id) {
    const response = await sendRuntimeMessage({ type: "SNAPPROMPT_HISTORY_DELETE", id });
    if (!response?.ok) throw new Error("无法删除历史记录");
    await renderHistory();
  }

  async function clearHistory() {
    const response = await sendRuntimeMessage({ type: "SNAPPROMPT_HISTORY_CLEAR" });
    if (!response?.ok) throw new Error("无法清空历史记录");
    await renderHistory();
  }

  async function loadHistoryItem(id) {
    const { snapPromptHistory = [] } = await chrome.storage.local.get("snapPromptHistory");
    const item = snapPromptHistory.find((h) => h.id === id);
    if (!item) return;
    currentImageUrl = item.imageUrl;
    currentLang = item.lang || "en";
    currentScope = item.swap_scope || "outfit";
    shadow.getElementById("swapScope").value = currentScope;
    shadow.querySelectorAll("[data-lang]").forEach(b => b.classList.toggle("active", b.dataset.lang === currentLang));
    showNotice();
    setState("success", item);
    const history = shadow.getElementById("history");
    history.hidden = true;
    history.classList.remove("is-open");
    shadow.getElementById("card").classList.remove("history-open");
  }

  function escapeHtml(s) {
    return String(s).replace(
      /[&<>"']/g,
      (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])
    );
  }

  // ---------- screenshot-region capture ----------

  function startCaptureOverlay() {
    if (captureHost) return;
    captureHost = document.createElement("div");
    captureHost.id = "snapprompt-capture-host";
    captureHost.style.cssText = "all:initial;position:fixed;inset:0;z-index:2147483647;";
    document.documentElement.appendChild(captureHost);
    const cshadow = captureHost.attachShadow({ mode: "open" });
    cshadow.innerHTML = `
      <style>
        .veil { position:fixed; inset:0; cursor:crosshair; }
        .hint {
          position:fixed; top:16px; left:50%; transform:translateX(-50%);
          background:#14161D; color:#F3F4F6; padding:6px 14px; border-radius:999px;
          border:1px solid rgba(255,255,255,.14);
          font:12px "Avenir Next","SF Pro Display","Segoe UI Variable","Segoe UI",sans-serif;
          pointer-events:none;
        }
        .sel {
          box-sizing: border-box;
          position:fixed; border:1.5px solid #ff6f12;
          box-shadow:0 0 0 9999px rgba(0,0,0,.5); display:none; pointer-events:none;
        }
      </style>
      <div class="veil" id="veil"></div>
      <div class="hint">拖拽选择区域，Esc 取消</div>
      <div class="sel" id="sel"></div>
    `;
    const veilEl = cshadow.getElementById("veil");
    const selEl = cshadow.getElementById("sel");
    let startX = 0;
    let startY = 0;
    let dragging = false;

    function onDown(e) {
      dragging = true;
      startX = e.clientX;
      startY = e.clientY;
      Object.assign(selEl.style, {
        display: "block",
        left: `${startX}px`,
        top: `${startY}px`,
        width: "0px",
        height: "0px"
      });
    }
    function onMove(e) {
      if (!dragging) return;
      const x = Math.min(e.clientX, startX);
      const y = Math.min(e.clientY, startY);
      const w = Math.abs(e.clientX - startX);
      const h = Math.abs(e.clientY - startY);
      Object.assign(selEl.style, { left: `${x}px`, top: `${y}px`, width: `${w}px`, height: `${h}px` });
    }
    async function onUp() {
      if (!dragging) return;
      dragging = false;
      const rect = selEl.getBoundingClientRect();
      cleanup();
      if (rect.width < 6 || rect.height < 6) return; // treated as cancel
      const dpr = window.devicePixelRatio || 1;
      const overlays = [host, fabHost, hintHost].filter(Boolean);
      const displays = overlays.map(el => el.style.display);
      overlays.forEach(el => el.style.display = "none");
      let resp;
      try {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        resp = await sendRuntimeMessage({ type: "SNAPPROMPT_CAPTURE_REGION", rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height }, dpr });
      } catch (err) { resp = { ok: false, error: runtimeErrorText(err) }; }
      finally { overlays.forEach((el, i) => el.style.display = displays[i]); }
      if (!resp?.ok) { alert("截图失败：" + runtimeErrorText(resp?.error)); return; }
      openPanel(resp.dataUrl, rect);
    }
    function onKey(e) {
      if (e.key === "Escape") cleanup();
    }
    function cleanup() {
      veilEl.removeEventListener("mousedown", onDown);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      window.removeEventListener("keydown", onKey);
      captureHost?.remove();
      captureHost = null;
    }
    veilEl.addEventListener("mousedown", onDown);
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    window.addEventListener("keydown", onKey);
  }

  // ---------- floating launcher button (FAB) + click-to-pick ----------

  function initFab() {
    chrome.storage.local.get("snapPromptFabHidden").then(({ snapPromptFabHidden }) => {
      if (!snapPromptFabHidden) showFab();
    });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && changes.snapPromptFabHidden) {
        if (changes.snapPromptFabHidden.newValue) hideFab();
        else showFab();
      }
    });
  }

  function showFab() {
    if (fabHost) {
      fabHost.style.display = "block";
      return;
    }
    fabHost = document.createElement("div");
    fabHost.id = "snapprompt-fab-host";
    fabHost.style.cssText = "all:initial;position:fixed;z-index:2147483646;right:20px;bottom:20px;";
    document.documentElement.appendChild(fabHost);
    fabShadow = fabHost.attachShadow({ mode: "open" });
    fabShadow.innerHTML = `
      <style>
        .fab {
          position:relative; width:48px; height:48px; border-radius:50%;
          background: linear-gradient(180deg, #ffffffe6, #ffffffb3);
          backdrop-filter: blur(20px) saturate(1.18); -webkit-backdrop-filter: blur(20px) saturate(1.18);
          border:1px solid rgba(255,255,255,.72); color:#ff6f12;
          display:flex; align-items:center; justify-content:center;
          box-shadow:0 18px 42px rgba(255,111,18,.09), 0 10px 28px rgba(56,60,89,.08), inset 0 1px #ffffffdb;
          cursor:grab; user-select:none;
        }
        .fab:active { cursor:grabbing; }
        .fab::before {
          content:""; position:absolute; inset:-14px; border-radius:50%; z-index:-1;
          background:radial-gradient(circle, rgba(255,111,18,.28), transparent 68%);
          animation: fab-breathe 2.8s cubic-bezier(.45,0,.55,1) infinite;
        }
        @keyframes fab-breathe { 0%,100%{ opacity:.4; transform:scale(1); } 50%{ opacity:.75; transform:scale(1.12); } }
        .menu {
          position:absolute; bottom:56px; right:0;
          background: linear-gradient(180deg, #ffffffe6, #ffffffb3);
          backdrop-filter: blur(22px) saturate(1.18); -webkit-backdrop-filter: blur(22px) saturate(1.18);
          border:1px solid rgba(255,255,255,.68); border-radius:21px;
          padding:6px; display:flex; flex-direction:column; gap:2px; min-width:172px;
          box-shadow:0 24px 54px rgba(56,60,89,.12), 0 14px 36px rgba(255,111,18,.08), inset 0 1px #ffffffdb;
          transform-origin: bottom right;
          opacity: 0;
          transform: scale(.85) translateY(6px);
          transition: opacity .18s cubic-bezier(.16,1,.3,1), transform .18s cubic-bezier(.16,1,.3,1);
        }
        .menu.is-open { opacity: 1; transform: scale(1) translateY(0); }
        .menu.is-closing { transition-duration: .12s; transition-timing-function: ease-in; }
        .menu button {
          display:flex; align-items:center; gap:9px;
          background:none; border:none; color:#1f2230; text-align:left; padding:9px 11px;
          border-radius:7px; font-size:12px; cursor:pointer;
          font-family:"Avenir Next","SF Pro Display","Segoe UI Variable","Segoe UI",sans-serif;
        }
        .menu button svg { flex:none; color:#6c728a; transition:color .15s; }
        .menu button:hover { background:rgba(31,34,48,.06); }
        .menu button:hover svg { color:#ff6f12; }
        .menu-divider { height:1px; background:rgba(31,34,48,.1); margin:4px 6px; }
        @media (prefers-reduced-motion: reduce) {
          .fab::before { animation: none !important; }
          .menu, .menu.is-open, .menu.is-closing { transition: none !important; }
        }
      </style>
      <div class="fab" id="fabBtn" title="照见">
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2">
          <circle cx="12" cy="12" r="7"/>
          <circle cx="12" cy="12" r="2" fill="currentColor" stroke="none"/>
        </svg>
      </div>
      <div class="menu" id="fabMenu" hidden>
        <button data-fab-act="capture">
          <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
            <path d="M2 6V3a1 1 0 0 1 1-1h3"/>
            <path d="M18 6V3a1 1 0 0 1-1-1h-3"/>
            <path d="M2 14v3a1 1 0 0 0 1 1h3"/>
            <path d="M18 14v3a1 1 0 0 0-1 1h-3"/>
          </svg>
          截图区域识别
        </button>
        <button data-fab-act="pick">
          <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round">
            <path d="M4 3l11 11-4.2 1-2 4.2L4 3z"/>
          </svg>
          点选图片识别
        </button>
        <div class="menu-divider"></div>
        <button data-fab-act="hide">
          <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
            <path d="M2 10s3-5.5 8-5.5 8 5.5 8 5.5-3 5.5-8 5.5S2 10 2 10z"/>
            <circle cx="10" cy="10" r="2.2"/>
            <path d="M3 3l14 14"/>
          </svg>
          隐藏悬浮球
        </button>
      </div>
    `;
    const btn = fabShadow.getElementById("fabBtn");
    const menu = fabShadow.getElementById("fabMenu");
    let dragged = false;

    btn.addEventListener("mousedown", (e) => {
      dragged = false;
      const rect = fabHost.getBoundingClientRect();
      const dx = e.clientX - rect.left;
      const dy = e.clientY - rect.top;
      const onMove = (ev) => {
        dragged = true;
        const margin = 4;
        const size = 48;
        const maxLeft = window.innerWidth - size - margin;
        const maxTop = window.innerHeight - size - margin;
        const left = Math.min(Math.max(ev.clientX - dx, margin), Math.max(margin, maxLeft));
        const top = Math.min(Math.max(ev.clientY - dy, margin), Math.max(margin, maxTop));
        fabHost.style.left = `${left}px`;
        fabHost.style.top = `${top}px`;
        fabHost.style.right = "auto";
        fabHost.style.bottom = "auto";
      };
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        if (!dragged) toggleFabMenu();
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    });

    function openFabMenu() {
      menu.hidden = false;
      menu.classList.remove("is-closing");
      requestAnimationFrame(() => menu.classList.add("is-open"));
    }
    function closeFabMenu() {
      if (menu.hidden) return;
      playClose(menu, () => { menu.hidden = true; });
    }
    function toggleFabMenu() {
      if (menu.hidden) openFabMenu();
      else closeFabMenu();
    }

    fabShadow.addEventListener("click", (e) => {
      const actBtn = e.target.closest("[data-fab-act]");
      if (!actBtn) return;
      closeFabMenu();
      const act = actBtn.dataset.fabAct;
      if (act === "capture") startCaptureOverlay();
      if (act === "pick") enterPickMode();
      if (act === "hide") chrome.storage.local.set({ snapPromptFabHidden: true });
    });
  }

  function hideFab() {
    if (fabHost) fabHost.style.display = "none";
  }

  function showHint(text) {
    hideHint();
    hintHost = document.createElement("div");
    hintHost.id = "snapprompt-hint-host";
    hintHost.style.cssText =
      "all:initial;position:fixed;z-index:2147483647;top:16px;left:50%;transform:translateX(-50%);";
    document.documentElement.appendChild(hintHost);
    const s = hintHost.attachShadow({ mode: "open" });
    s.innerHTML = `<style>.h{background:#14161D;color:#F3F4F6;border:1px solid rgba(255,255,255,.14);padding:6px 14px;border-radius:999px;font:12px "Avenir Next","SF Pro Display","Segoe UI Variable","Segoe UI",sans-serif;}</style><div class="h">${text}</div>`;
  }
  function hideHint() {
    hintHost?.remove();
    hintHost = null;
  }

  // Reverse-engineered from PromptCard's real webImagePulse keyframe: a
  // pulsing white inset ring + orange outer glow, not a static outline.
  function injectPickStyles() {
    if (document.getElementById("snapprompt-pick-styles")) return;
    const style = document.createElement("style");
    style.id = "snapprompt-pick-styles";
    style.textContent = `
      @keyframes snapprompt-image-pulse {
        0%, 13%, 48%, 53%, 90%, 100% { box-shadow: inset 0 0 0 2px rgba(255,255,255,.34); }
        21%, 42%, 61%, 84% {
          box-shadow: inset 0 0 0 2px rgba(255,255,255,.42),
                      0 0 0 4px rgba(255,111,18,.12),
                      0 0 28px rgba(255,111,18,.2);
        }
      }
      .snapprompt-pick-hover {
        animation: snapprompt-image-pulse 1.8s ease-in-out infinite !important;
        outline: none !important;
      }
      @media (prefers-reduced-motion: reduce) {
        .snapprompt-pick-hover {
          animation: none !important;
          box-shadow: inset 0 0 0 2px rgba(255,255,255,.42), 0 0 0 4px rgba(255,111,18,.12) !important;
        }
      }
    `;
    document.head.appendChild(style);
  }

  function enterPickMode() {
    if (pickModeActive) return;
    pickModeActive = true;
    injectPickStyles();
    document.documentElement.style.cursor = "crosshair";
    showHint("点击图片进行识别，Esc 取消");
    document.addEventListener("mouseover", onPickHover, true);
    document.addEventListener("mouseout", onPickOut, true);
    document.addEventListener("click", onPickClick, true);
    document.addEventListener("keydown", onPickKey, true);
  }
  function exitPickMode() {
    pickModeActive = false;
    document.documentElement.style.cursor = "";
    hideHint();
    document.removeEventListener("mouseover", onPickHover, true);
    document.removeEventListener("mouseout", onPickOut, true);
    document.removeEventListener("click", onPickClick, true);
    document.removeEventListener("keydown", onPickKey, true);
    if (hoveredImg) {
      hoveredImg.classList.remove("snapprompt-pick-hover");
      hoveredImg = null;
    }
  }
  function onPickHover(e) {
    if (e.target.tagName === "IMG") {
      hoveredImg = e.target;
      hoveredImg.classList.add("snapprompt-pick-hover");
    }
  }
  function onPickOut(e) {
    if (e.target === hoveredImg) {
      hoveredImg.classList.remove("snapprompt-pick-hover");
      hoveredImg = null;
    }
  }
  function onPickClick(e) {
    if (e.target.tagName === "IMG") {
      e.preventDefault();
      e.stopPropagation();
      const src = e.target.currentSrc || e.target.src;
      const rect = e.target.getBoundingClientRect();
      exitPickMode();
      openPanel(src, rect);
    } else {
      exitPickMode();
    }
  }
  function onPickKey(e) {
    if (e.key === "Escape") exitPickMode();
  }

  initFab();

  const STYLES = `
    /* Every token below is lifted from PromptCard's real compiled CSS
       (style-DKa3ERW8.css) — light frosted glass, not the dark "instrument
       panel" theme this file used to ship. See the extraction notes in the
       chat history: :root blocks, box-shadow/color literals, font-size
       scale, and the servicePanelExpand / webImagePulse keyframes. */
    :host {
      all: initial;
      --page-bg:#f6f5fb;
      --glass-top:#ffffffe6;
      --glass-bottom:#ffffffb3;
      --surface-solid:#fff;
      --surface-2:#ffffffcc;
      --surface-3:#f1f1f5;
      --edge-glass: rgba(255,255,255,.7);
      --hairline: rgba(31,34,48,.10);
      --hairline-strong: rgba(31,34,48,.16);
      --text-hi:#1F2329;
      --text-lo:#666666;
      --text-faint:#666666;
      --teal:#009688;
      --teal-bg:#E6F4F1;
      --signal:#ff6f12;
      --signal-2:#ff7a1a;
      --signal-text:#b84900;
      --signal-dim: rgba(255,111,18,.16);
      --spec-cyan:#33E6D2;
      --spec-violet:#9C6BFF;
      --good:#26d17c;
      --good-text:#389E0D;
      --good-dim: rgba(38,209,124,.14);
      --bad:#c62a34;
      --bad-dim: rgba(198,42,52,.12);
      --font-display:'Chakra Petch',"Avenir Next","SF Pro Display","Segoe UI Variable",sans-serif;
      --font-body:'PingFang SC',-apple-system,'Inter','Microsoft YaHei',sans-serif;
      --font-result:'Inter',-apple-system,'PingFang SC','Microsoft YaHei',"Segoe UI",sans-serif;
      --font-mono:'IBM Plex Mono', ui-monospace, "SF Mono", "Cascadia Code", monospace;
      --ease-spring: cubic-bezier(.34,1.56,.64,1);
      --ease-out-expo: cubic-bezier(.16,1,.3,1);
      --ease-in-out-sine: cubic-bezier(.45,0,.55,1);
      --ease-sharp: cubic-bezier(.36,.07,.19,.97);
      --ease-panel: cubic-bezier(.22,.82,.2,1);
    }
    [hidden] { display: none !important; }
    button:disabled { opacity: .45; cursor: default; }
    button:focus-visible, select:focus-visible { outline: 2px solid var(--signal); outline-offset: 2px; }
    .view-row { display: flex; gap: 4px; padding: 12px 14px 0; flex-wrap: wrap; }
    .view-row .fmt-pill { padding: 5px 8px; font-size: 12px; }
    .swap-row { padding: 10px 14px 0; font-size: 12px; }
    .swap-row select { margin-left: 8px; padding: 5px; border: 1px solid var(--hairline-strong); border-radius: 6px; background: white; }
    .swap-row p, .notice { font: 12px/1.5 var(--font-body); color: var(--text-lo); margin: 8px 0; }
    .notice:empty { display: none; }
    .result.is-photography { white-space: normal; max-height: 360px; }
    .photo-intro { color: var(--text-lo); font-size: 12px; line-height: 1.5; margin-bottom: 10px; white-space: normal; }
    .photo-details { white-space: normal; border: 1px solid var(--hairline); border-radius: 10px; padding: 10px; }
    .photo-details summary { cursor: pointer; color: var(--signal-text); font-size: 13px; font-weight: 600; }
    .photo-field { padding: 10px 0; border-bottom: 1px solid var(--hairline); }
    .photo-field-head { display: flex; justify-content: space-between; gap: 8px; font-size: 12px; }
    .photo-confidence { color: var(--text-lo); white-space: nowrap; font-size: 11px; }
    .photo-field p { margin: 6px 0; font-size: 13px; }
    .photo-field small, .photo-alternatives { font-size: 12px; color: var(--text-lo); }
    .photo-priorities { padding: 10px; margin-top: 10px; border-radius: 10px; background: #fff5e9; font-size: 12px; white-space: normal; }
    .photo-priorities ol { padding-left: 20px; margin: 5px 0 0; }
    .photo-prompt { white-space: pre-wrap; }
    .result h3 { font-size: 14px; margin: 10px 0 4px; }
    .result { overflow-wrap: anywhere; }
    .field-row { white-space: normal; }
    .card.is-collapsed .view-row, .card.is-collapsed .swap-row { display: none; }
    .card {
      max-width: calc(100vw - 32px); max-height: calc(100vh - 32px); overflow-y: auto !important;
      position: relative;
      width: 380px;
      font-family: var(--font-body);
      background: linear-gradient(180deg, var(--glass-top), var(--glass-bottom));
      backdrop-filter: blur(24px) saturate(1.18);
      -webkit-backdrop-filter: blur(24px) saturate(1.18);
      border: 1px solid var(--edge-glass);
      border-radius: 18px;
      box-shadow: 0 24px 54px rgba(56,60,89,.12), 0 14px 36px rgba(255,111,18,.08), inset 0 1px #ffffffdb;
      overflow: hidden;
      color: var(--text-hi);
      transform-origin: top;
      opacity: 0;
    }
    /* PromptCard's real servicePanelExpand keyframe: drops in from above
       with a vertical-only scale and a clip-path wipe, .34s, no bounce. */
    @keyframes panel-expand {
      0% { opacity: 0; transform: translateY(-8px) scaleY(.96); clip-path: inset(0 0 14% 0 round 18px); }
      70% { opacity: 1; transform: translateY(1px) scaleY(1.006); clip-path: inset(0 0 1% 0 round 18px); }
      100% { opacity: 1; transform: translateY(0) scaleY(1); clip-path: inset(0 0 0 0 round 18px); }
    }
    .card.is-open { animation: panel-expand .34s var(--ease-panel) both; }
    .card.is-closing {
      transition: opacity .15s cubic-bezier(.4,0,1,1), transform .15s cubic-bezier(.4,0,1,1);
      opacity: 0;
      transform: translateY(-4px) scaleY(.97);
    }
    .collapse-content { display: flow-root; }
    .card.is-collapsed { border-radius: 28px; }
    .card.is-collapsed .collapse-content { display: none; }
    .card.is-folding { overflow: hidden !important; }
    .card.is-folding .collapse-content { overflow: hidden; }
    .fold-light {
      position: absolute; top: 44px; left: 8%; right: 8%; height: 2px; z-index: 4;
      background: linear-gradient(90deg, transparent, #ff9b4a 22%, #fff5cf 50%, #ff9b4a 78%, transparent);
      box-shadow: 0 0 10px 2px #ff9b4a80, 0 0 26px 5px #ff6f1230;
      pointer-events: none; opacity: 0; transform-origin: center;
    }
    [data-act="toggle-collapse"][aria-expanded="false"] svg { transform: rotate(180deg); }
    .card.is-collapsed .status-row,
    .card.is-collapsed .fmt-row,
    .card.is-collapsed .body,
    .card.is-collapsed .langs,
    .card.is-collapsed .footer { display: none; }
    [data-act="toggle-collapse"] svg { transition: transform .2s var(--ease-out-expo); }
    .card.is-collapsed [data-act="toggle-collapse"] svg { transform: rotate(180deg); }
    .topbar {
      border-bottom: 1px solid var(--hairline);
      display: flex; align-items: center; justify-content: space-between;
      padding: 12px 14px; cursor: move; user-select: none;
    }
    .brand { display: flex; align-items: center; gap: 8px; }
    .brand .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--signal); box-shadow: 0 0 10px rgba(255,111,18,.6); flex: none; }
    .brand b { font-family: var(--font-display); font-weight: 600; font-size: 13px; letter-spacing: .02em; color: var(--text-hi); }
    .icons button {
      background: none; border: none; color: var(--text-lo); opacity: .9;
      font-size: 14px; cursor: pointer; padding: 2px 6px; transition: color .15s;
    }
    .icons button:hover { color: var(--text-hi); }

    .status-row { padding: 10px 14px 0; }
    .status-chip {
      font-family: var(--font-mono); font-size: 12px; font-weight: 500; letter-spacing: .08em; text-transform: uppercase;
      color: var(--text-lo); background: transparent; border: 1px solid var(--hairline-strong); border-radius: 999px; padding: 4px 10px;
      transition: color .2s, border-color .2s, background .2s;
    }
    [data-state="executing"] .status-chip, [data-state="trigger"] .status-chip { color: var(--signal-text); border-color: transparent; background: var(--signal-dim); }
    [data-state="success"] .status-chip { color: var(--good-text); border-color: transparent; background: var(--good-dim); }
    [data-state="fail"] .status-chip { color: var(--bad); border-color: transparent; background: var(--bad-dim); }

    .fmt-row { display: flex; align-items: center; gap: 6px; padding: 10px 14px 0; }
    .fmt-label { font-size: 13px; font-weight: 400; color: #595959; margin-right: 2px; }
    .fmt-pill {
      font-size: 13px; font-weight: 400; padding: 4px 10px; border-radius: 999px;
      border: 1px solid var(--hairline-strong); background: transparent; cursor: pointer; color: #8C8C8C;
      transition: all .15s var(--ease-out-expo);
    }
    .fmt-pill.active { background: var(--teal-bg); color: var(--teal); border-color: transparent; font-weight: 500; }

    .body { padding: 14px; }
    .section-title {
      font-family: 'Noto Serif SC', 'PingFang SC', serif; font-size: 26px; font-weight: 900;
      color: var(--signal-text); margin-bottom: 10px; letter-spacing: .01em;
    }

    .stage { display: flex; align-items: center; justify-content: center; padding: 4px 0 16px; }
    .aperture { position: relative; width: 64px; height: 64px; display: grid; place-items: center; }
    .aperture-glow {
      position: absolute; inset: -16px; border-radius: 50%;
      background: radial-gradient(circle, var(--signal-dim), transparent 68%); opacity: .35;
    }
    .aperture-ring {
      position: absolute; inset: 0; border-radius: 50%; opacity: 0;
      background: conic-gradient(from 0deg, var(--signal), var(--spec-violet), var(--spec-cyan), var(--signal));
      -webkit-mask: radial-gradient(farthest-side, transparent calc(100% - 3px), #000 calc(100% - 3px));
              mask: radial-gradient(farthest-side, transparent calc(100% - 3px), #000 calc(100% - 3px));
    }
    .aperture-core {
      width: 13px; height: 13px; border-radius: 50%; background: #fff;
      border: 1px solid var(--hairline-strong); position: relative; z-index: 2;
    }
    .aperture-glyph { position: absolute; inset: 0; display: grid; place-items: center; z-index: 3; }
    .aperture-glyph > * { grid-area: 1 / 1; }
    .aperture-glyph svg { width: 26px; height: 26px; }
    .check-path { stroke: var(--good-text); stroke-width: 3; fill: none; stroke-linecap: round; stroke-linejoin: round; stroke-dasharray: 40; stroke-dashoffset: 40; opacity: 0; }
    .x-glyph { color: var(--bad); font-size: 20px; font-weight: 600; opacity: 0; transform: scale(.5); display: block; }

    [data-state="idle"] .aperture-glow { animation: breathe 2.8s var(--ease-in-out-sine) infinite; }
    [data-state="trigger"] .aperture-ring { opacity: 1; animation: ripple-in .35s var(--ease-out-expo) forwards; }
    [data-state="executing"] .aperture-ring { opacity: 1; animation: spin 1.6s linear infinite; }
    [data-state="executing"] .aperture-core { animation: core-breathe 2.4s var(--ease-in-out-sine) infinite; }
    [data-state="executing"] .aperture-glow { animation: breathe 2.8s var(--ease-in-out-sine) infinite; opacity: .55; }
    [data-state="success"] .stage { display: none; }
    [data-state="success"] .aperture-ring { opacity: 0; transition: opacity .22s var(--ease-out-expo); }
    [data-state="success"] .check-path { animation: draw-check .34s var(--ease-sharp) .12s forwards; }
    [data-state="success"] .aperture-glow { opacity: .5; background: radial-gradient(circle, var(--good-dim), transparent 68%); }
    [data-state="fail"] .aperture-ring { animation: jitter .18s var(--ease-sharp) 3, ring-fade .16s ease-out .54s forwards; }
    [data-state="fail"] .x-glyph { animation: pop-in .3s var(--ease-spring) .5s forwards; }
    [data-state="fail"] .aperture-glow { opacity: .5; background: radial-gradient(circle, var(--bad-dim), transparent 68%); }
    [data-state="cancel"] .aperture-ring { opacity: 0; transition: opacity .2s ease-out; }
    [data-state="cancel"] .aperture-glow { opacity: .25; }

    @keyframes breathe { 0%,100% { opacity: .35; transform: scale(1); } 50% { opacity: .7; transform: scale(1.1); } }
    @keyframes spin { to { transform: rotate(360deg); } }
    @keyframes core-breathe { 0%,100% { transform: scale(1); } 50% { transform: scale(1.22); } }
    @keyframes ripple-in { 0% { transform: scale(.25); opacity: 0; } 55% { opacity: .9; } 100% { transform: scale(1); opacity: 1; } }
    @keyframes draw-check { to { stroke-dashoffset: 0; opacity: 1; } }
    @keyframes jitter { 0%,100% { transform: rotate(0); } 25% { transform: rotate(5deg); } 75% { transform: rotate(-5deg); } }
    @keyframes ring-fade { to { opacity: 0; } }
    @keyframes pop-in { to { opacity: 1; transform: scale(1); } }

    .hint-idle { display: none; text-align: center; color: var(--text-faint); font-size: 12px; margin: 0; }
    [data-state="idle"] .hint-idle { display: block; }
    [data-state="trigger"] .hint-idle { display: block; opacity: .3; transition: opacity .2s; }

    .skeleton { display: none; flex-direction: column; gap: 8px; }
    [data-state="executing"] .skeleton { display: flex; }
    .skeleton span {
      height: 9px; border-radius: 5px;
      background: linear-gradient(90deg, #eef0f5 25%, #f8f9fc 37%, #eef0f5 63%);
      background-size: 400% 100%; animation: shimmer 1.3s linear infinite;
    }
    .skeleton span:nth-child(1) { width: 100%; } .skeleton span:nth-child(2) { width: 90%; } .skeleton span:nth-child(3) { width: 65%; }
    @keyframes shimmer { 0% { background-position: 100% 0; } 100% { background-position: -100% 0; } }

    .cancel-row { display: none; justify-content: center; margin-top: 14px; }
    [data-state="executing"] .cancel-row { display: flex; }
    .btn-cancel {
      font-family: var(--font-mono); font-size: 11px; letter-spacing: .04em; padding: 5px 14px; border-radius: 999px;
      border: 1px solid var(--hairline-strong); background: transparent; color: var(--text-lo); cursor: pointer;
      transition: all .15s;
    }
    .btn-cancel:hover { color: var(--text-hi); border-color: var(--text-lo); }

    .result { display: none; font-family: var(--font-result); font-size: 14px; line-height: 1.6; max-height: 240px; overflow-y: auto; white-space: pre-wrap; color: var(--text-hi); }
    [data-state="success"] .result { display: block; animation: rise-in .3s var(--ease-out-expo) both; }
    @keyframes rise-in { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: translateY(0); } }

    .field-row { display: flex; gap: 8px; padding: 5px 0; border-bottom: 1px dashed var(--hairline); }
    .field-row:last-child { border-bottom: none; }
    .field-key { flex: 0 0 76px; font-weight: 600; color: var(--text-lo); font-size: 11px; font-family: var(--font-mono); }
    .field-val { flex: 1; font-family: var(--font-result); font-size: 14px; line-height: 1.6; color: var(--text-hi); }

    .result-error { display: none; font-size: 12.5px; color: var(--bad); white-space: pre-wrap; margin: 0; line-height: 1.6; }
    [data-state="fail"] .result-error { display: block; animation: rise-in .2s ease-out both; }
    .result-cancel { display: none; font-size: 12.5px; color: var(--text-faint); text-align: center; margin: 0; }
    [data-state="cancel"] .result-cancel { display: block; }

    .tags { display: none; flex-wrap: wrap; gap: 6px; margin-top: 12px; }
    [data-state="success"] .tags { display: flex; }
    .chip {
      background: var(--surface-3); border: 1px solid var(--hairline); border-radius: 999px; padding: 4px 10px;
      font-size: 12px; color: var(--text-lo); opacity: 0; transform: translateY(4px);
      animation: chip-in .22s var(--ease-spring) forwards;
    }
    [data-state="success"] .chip:nth-child(1) { animation-delay: .05s; }
    [data-state="success"] .chip:nth-child(2) { animation-delay: .09s; }
    [data-state="success"] .chip:nth-child(3) { animation-delay: .13s; }
    [data-state="success"] .chip:nth-child(4) { animation-delay: .17s; }
    [data-state="success"] .chip:nth-child(5) { animation-delay: .21s; }
    [data-state="success"] .chip:nth-child(6) { animation-delay: .25s; }
    @keyframes chip-in { from { opacity: 0; transform: translateY(4px) scale(.9); } to { opacity: 1; transform: translateY(0) scale(1); } }

    .langs { display: flex; gap: 6px; padding: 0 14px 10px; }
    .lang {
      border: 1px solid var(--hairline-strong); background: transparent; border-radius: 8px;
      font-size: 12px; padding: 4px 9px; cursor: pointer; color: var(--text-lo); transition: all .15s;
    }
    .lang.active { background: var(--teal-bg); color: var(--teal); border-color: transparent; }

    .footer { display: flex; gap: 8px; padding: 0 14px 14px; }
    .btn { flex: 1; border: none; border-radius: 10px; padding: 10px 0; font-size: 14px; cursor: pointer; font-weight: 500; transition: all .15s; }
    .btn.ghost { background: var(--surface-3); color: var(--text-hi); }
    .btn.ghost:hover { background: #e7e7ee; }
    .btn.primary { background: linear-gradient(135deg, var(--signal), var(--signal-2)); color: #fff; font-weight: 600; }
    .btn.primary:hover { filter: brightness(1.04); }

    .layout { position: relative; display: flex; align-items: flex-start; gap: 12px; }

    /* Dims + disables the main panel while the history drawer is out, to
       pull focus onto it — click it to dismiss the drawer (reuses the same
       data-act="history" toggle as the topbar icon). */
    .card-scrim {
      position: absolute; inset: 0; background: #000; opacity: 0;
      pointer-events: none; transition: opacity .25s ease; z-index: 5; border-radius: inherit;
    }
    .card.history-open .card-scrim { opacity: .3; pointer-events: auto; cursor: pointer; }

    /* History is a right-edge drawer: translateX only (GPU-friendly),
       decelerate in / accelerate out, asymmetric duration on purpose —
       closing should feel snappier than opening. */
    .history {
      position: absolute; top: 0; z-index: 5;
      width: 260px; max-width: calc(100vw - 32px); max-height: min(580px, calc(100vh - 48px)); overflow-y: auto;
      background: linear-gradient(180deg, var(--glass-top), var(--glass-bottom));
      backdrop-filter: blur(24px) saturate(1.18);
      -webkit-backdrop-filter: blur(24px) saturate(1.18);
      border: 1px solid var(--edge-glass); border-radius: 18px;
      box-shadow: 0 24px 54px rgba(56,60,89,.12), 0 14px 36px rgba(255,111,18,.08), inset 0 1px #ffffffdb;
      transform: translateX(100%);
      transition: transform .2s cubic-bezier(.4,0,1,1);
      will-change: transform;
    }
    .history.is-open {
      transform: translateX(0);
      transition: transform .3s cubic-bezier(.2,.8,.2,1);
    }
    .hist-head {
      display: flex; align-items: center; justify-content: space-between;
      font-family: var(--font-mono); font-size: 10.5px; letter-spacing: .05em; color: var(--text-lo); padding: 12px 14px 6px;
    }
    .hist-head-actions { display: flex; align-items: center; gap: 8px; }
    .hist-clear {
      font-family: var(--font-mono); font-size: 10.5px; padding: 3px 9px; border-radius: 999px;
      border: 1px solid var(--hairline-strong); background: transparent; color: var(--text-lo); cursor: pointer;
    }
    .hist-clear:hover { color: var(--text-hi); border-color: var(--text-lo); }
    .hist-close { background: none; border: none; color: var(--text-lo); font-size: 15px; cursor: pointer; padding: 0 2px; line-height: 1; }
    .hist-close:hover { color: var(--text-hi); }
    .hist-list { display: flex; flex-direction: column; gap: 10px; padding: 0 14px 14px; }
    .hist-card {
      position: relative; cursor: pointer; border-radius: 10px; overflow: hidden;
      background: linear-gradient(180deg, rgba(255,255,255,.6), rgba(255,255,255,.32));
      border: 1px solid rgba(255,255,255,.6);
      box-shadow: 0 8px 20px rgba(56,60,89,.08);
      isolation: isolate;
      transition: border-color .35s ease, box-shadow .35s ease;
      opacity: 0; transform: translateY(10px);
      animation: hist-card-in .3s var(--ease-panel) forwards;
    }
    @keyframes hist-card-in { to { opacity: 1; transform: translateY(0); } }
    .hist-photo { position: relative; height: 150px; overflow: hidden; background: #25222a; }
    .hist-card img {
      width: 100%; height: 150px; object-fit: cover; display: block;
      filter: brightness(.70) saturate(.78); transform: scale(1);
      transition: filter .4s ease, transform .65s cubic-bezier(.2,.8,.2,1);
    }
    .hist-photo::before {
      content: ""; position: absolute; inset: 0; z-index: 1; pointer-events: none; opacity: 0;
      background: radial-gradient(circle 110px at var(--light-x, 50%) var(--light-y, 45%), rgba(255,244,217,.36), rgba(255,164,82,.12) 45%, transparent 75%), linear-gradient(150deg, rgba(255,184,102,.18), transparent 45%, rgba(255,111,18,.28));
      transition: opacity .4s ease;
    }
    .hist-photo::after {
      content: ""; position: absolute; inset: -40%; z-index: 2; pointer-events: none;
      background: linear-gradient(110deg, transparent 40%, rgba(255,255,255,.36) 49%, rgba(255,221,173,.16) 55%, transparent 63%);
      transform: translateX(-100%); opacity: 0;
    }
    .hist-card:is(:hover, :focus-within) { border-color: #ffad66; box-shadow: 0 0 0 1px #ffbd7540, 0 0 22px #ff8b3d45, 0 12px 24px #5b352024; }
    .hist-card:is(:hover, :focus-within) img { filter: brightness(1.06) saturate(1.08); transform: scale(1.045); }
    .hist-card:is(:hover, :focus-within) .hist-photo::before { opacity: 1; }
    .hist-card:is(:hover, :focus-within) .hist-photo::after { animation: photo-shine .85s ease-out both; }
    .hist-list:has(.hist-card:hover) .hist-card:not(:hover):not(:focus-within) img { filter: brightness(.52) saturate(.6); }
    .hist-card:focus-visible { outline: 2px solid #ff9b4a; outline-offset: 3px; }
    @keyframes photo-shine { 0% { transform: translateX(-85%); opacity: 0; } 18% { opacity: 1; } 100% { transform: translateX(85%); opacity: 0; } }
    .hist-card span {
      display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden;
      font-size: 12px; color: var(--text-lo); padding: 7px 9px; line-height: 1.4;
    }

    .hist-del {
      position: absolute; z-index: 3; top: 6px; right: 6px; width: 20px; height: 20px; border-radius: 50%;
      background: rgba(31,34,48,.55); border: 1px solid rgba(255,255,255,.5); color: #fff;
      font-size: 13px; line-height: 1; display: flex; align-items: center; justify-content: center;
      cursor: pointer; opacity: 0; transition: opacity .15s, background .15s, border-color .15s;
    }
    .hist-card:is(:hover, :focus-within) .hist-del { opacity: 1; }
    .hist-del:hover { background: var(--bad); border-color: var(--bad); }
    .hist-empty { font-size: 12px; color: var(--text-faint); padding: 16px 0; text-align: center; }

    @media (hover: none) { .hist-del { opacity: 1; } .hist-card img { filter: brightness(.85); } }
    @media (prefers-reduced-motion: reduce) {
      .hist-card, .hist-card img, .hist-photo::before { transition: none !important; }
      .hist-card:is(:hover, :focus-within) img { transform: none; }
      .hist-photo::after { animation: none !important; }
      .fold-light { display: none; }
      .aperture-glow, .aperture-ring, .aperture-core, .skeleton span, .hist-card { animation: none !important; opacity: 1 !important; transform: none !important; }
      .card, .card.is-closing { transition: none !important; }
      .card.is-open { animation: none !important; opacity: 1; transform: none; clip-path: none; }
      .history, .history.is-open, .card-scrim { transition: none !important; }
    }
  `;
})();
