(function () {
  "use strict";
  if (window.__GALLEY_STUDIO_INIT__) return;
  window.__GALLEY_STUDIO_INIT__ = true;

  function getArticleMain() {
    return (
      document.querySelector(".article-main") ||
      document.querySelector("article") ||
      document.querySelector("main") ||
      document.body
    );
  }

  async function init() {
    initCopyButtons();
    initTocHighlight();
    initParagraphNumbering();
    initAnnotations();
  }

  async function copyText(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (_) {
        // Fallback below
      }
    }
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch (_) {
      ok = false;
    }
    document.body.removeChild(ta);
    return ok;
  }

  let toastTimer = null;
  function showToast(msg, action) {
    let el = document.querySelector(".ann-toast");
    if (!el) {
      el = document.createElement("div");
      el.className = "ann-toast";
      document.body.appendChild(el);
    }
    el.innerHTML = "";
    const txt = document.createElement("span");
    txt.textContent = msg;
    el.appendChild(txt);
    if (action && typeof action.onClick === "function") {
      el.classList.add("has-action");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ann-toast-btn";
      btn.textContent = action.label || "Undo";
      btn.addEventListener("click", () => {
        if (toastTimer) clearTimeout(toastTimer);
        el.style.display = "none";
        action.onClick();
      });
      el.appendChild(btn);
    } else {
      el.classList.remove("has-action");
    }
    el.style.display = action ? "inline-flex" : "block";
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.style.display = "none";
    }, action ? 5500 : 2000);
  }

  const ORIG_PARA_HTML = new Map();

  function attachParaBadge(p, num) {
    let badge = p.querySelector(":scope > .para-num");
    if (!badge) {
      badge = document.createElement("a");
      badge.className = "para-num";
      badge.contentEditable = "false";
      badge.addEventListener("click", async (e) => {
        e.preventDefault();
        const curNum = p.dataset.para || String(num);
        if (history && history.replaceState) {
          history.replaceState(null, "", "#p-" + curNum);
        }
        p.classList.remove("para-flash");
        void p.offsetWidth;
        p.classList.add("para-flash");
        const ok = await copyText("\u00b6" + curNum);
        if (ok) showToast("Copied \u00b6" + curNum);
      });
      p.insertBefore(badge, p.firstChild);
    }
    badge.contentEditable = "false";
    badge.href = "#p-" + num;
    badge.textContent = "\u00b6" + num;
    badge.title = "Paragraph " + num + " (click to copy, right-click to annotate/edit/add)";
    badge.setAttribute("aria-label", "Paragraph " + num);
  }

  function renumberParagraphs() {
    const main = getArticleMain();
    if (!main) return [];
    // Clear stale p-N IDs on hidden/deleted paragraphs so DOM IDs never collide
    main.querySelectorAll("p.user-draft-hidden").forEach((hp) => {
      if (hp.id && hp.id.startsWith("p-")) hp.removeAttribute("id");
      delete hp.dataset.para;
    });
    const paras = Array.from(
      main.querySelectorAll("p:not(.article-deck):not(.user-draft-hidden)")
    ).filter((p) => !p.closest(".multi-edit-card") && !p.closest(".widget-box") && !p.closest(".table-footnotes"));
    paras.forEach((p, idx) => {
      const num = idx + 1;
      p.id = "p-" + num;
      p.dataset.para = String(num);
      p.classList.add("numbered-para");
      attachParaBadge(p, num);
    });
    return paras;
  }

  function initParagraphNumbering() {
    const main = getArticleMain();
    if (!main) return;
    const paras = Array.from(
      main.querySelectorAll("p:not(.article-deck)")
    ).filter((p) => !p.closest(".widget-box") && !p.closest(".table-footnotes"));
    paras.forEach((p, idx) => {
      const num = idx + 1;
      const origKey = "orig-" + num;
      p.dataset.origKey = origKey;
      if (!ORIG_PARA_HTML.has(origKey)) {
        ORIG_PARA_HTML.set(origKey, p.innerHTML);
      }
    });
    renumberParagraphs();

    const toc = document.querySelector(".toc-rail");
    if (toc && !toc.querySelector(".toc-tip")) {
      const tip = document.createElement("div");
      tip.className = "toc-tip";
      tip.textContent = "Select any text and right-click to annotate or edit, or click Edit Page to edit title, subtitle, section headings, and paragraphs freely.";
      toc.appendChild(tip);
    }
  }

  function initAnnotations() {
    const main = getArticleMain();
    if (!main) return;

    const STORAGE_KEY = "galley_annotations_v1:" + window.location.pathname;
    const DRAFT_STORAGE_KEY = "galley_draft_v1:" + window.location.pathname;
    const EDIT_MODE_KEY = "galley_edit_mode_v1:" + window.location.pathname;
    const VOICE_CFG_KEY = "galley_voice_cfg_v1";
    const BLOCK_SELECTOR = "h1, h2, p, li, td, th, figcaption, aside, .debate-voice, .ncert-graph, .math-step, .table-caption, .scale-callout";
    let blocks = [];
    function reindexAnnotationBlocks() {
      blocks = Array.from(main.querySelectorAll(BLOCK_SELECTOR)).filter(
        (el) => !el.classList.contains("user-draft-hidden") && !el.closest(".multi-edit-card")
      );
      blocks.forEach((el, idx) => {
        el.dataset.annBlock = String(idx);
      });
    }
    reindexAnnotationBlocks();

    let annotations = loadAnnotations();
    let draftState = loadDraft();
    let activeMenu = null;
    let activePopover = null;
    let activeVoiceCleanup = null;
    let activeInlineEdit = null;
    let activeMultiEditor = null;
    let freeEditMode = false;
    let lastFocusedEditable = null;
    let lastFocusedHeading = null;
    let pendingClearConfirm = false;
    let pendingRevertDraftConfirm = false;
    let cachedSelectionRange = null;
    let cachedSelectionAt = 0;
    let syncEndpoint = null;
    let draftSyncEndpoint = null;
    let syncReady = false;
    let draftSaveTimer = null;

    function loadDraft() {
      const empty = { version: 1, updatedAt: 0, meta: {}, headings: {}, sections: [], blocks: {}, inserts: [], snapshotParagraphs: [] };
      try {
        const raw = window.localStorage.getItem(DRAFT_STORAGE_KEY);
        if (!raw) return empty;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object") return empty;
        return {
          version: 1,
          updatedAt: Number(parsed.updatedAt || 0),
          meta: parsed.meta && typeof parsed.meta === "object" ? parsed.meta : {},
          headings: parsed.headings && typeof parsed.headings === "object" ? parsed.headings : {},
          sections: Array.isArray(parsed.sections) ? parsed.sections : [],
          blocks: parsed.blocks && typeof parsed.blocks === "object" ? parsed.blocks : {},
          inserts: Array.isArray(parsed.inserts) ? parsed.inserts : [],
          snapshotParagraphs: Array.isArray(parsed.snapshotParagraphs) ? parsed.snapshotParagraphs : [],
        };
      } catch (_) {
        return empty;
      }
    }

    async function discoverSyncEndpoint() {
      const bases = [];
      if (window.location.protocol === "http:" || window.location.protocol === "https:") {
        bases.push(window.location.origin);
      }
      const fallbackBase = "http://127.0.0.1:8766";
      if (!bases.includes(fallbackBase)) bases.push(fallbackBase);

      for (const base of bases) {
        try {
          const resp = await fetch(base + "/api/annotations", { method: "GET", cache: "no-store" });
          if (resp.ok) {
            const data = await resp.json();
            if (data && Array.isArray(data.annotations)) {
              syncEndpoint = base + "/api/annotations";
              draftSyncEndpoint = base + "/api/draft";
              syncReady = true;
              let remoteDraft = null;
              try {
                const dr = await fetch(draftSyncEndpoint, { method: "GET", cache: "no-store" });
                if (dr.ok) {
                  const dj = await dr.json();
                  if (dj && dj.draft && typeof dj.draft === "object") remoteDraft = dj.draft;
                }
              } catch (_) {}
              return { annotations: data.annotations, draft: remoteDraft };
            }
          }
        } catch (_) {
          // Try next base
        }
      }
      return null;
    }

    async function pushToSync(method, change) {
      if (!syncEndpoint) return;
      try {
        const resp = await fetch(syncEndpoint, {
          method: method || "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(change || { annotations }),
        });
        if (!resp.ok) throw new Error(await resp.text());
        const saved = new Map((await resp.json()).annotations.map(a => [a.id, a.resolved]));
        syncReady = true;
        for (const ann of annotations) {
          if (saved.has(ann.id)) setResolved(ann, saved.get(ann.id));
        }
        cacheAnnotations();
      } catch (_) {
        syncReady = false;
        showToast("Could not save annotations. Reload and try again.");
        updateCounts();
      }
    }

    async function pushDraftToSync(method, keepalive) {
      if (!draftSyncEndpoint) return;
      try {
        const resp = await fetch(draftSyncEndpoint, {
          method: method || "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ draft: draftState }),
          keepalive: Boolean(keepalive),
        });
        if (resp.ok) {
          syncReady = true;
          updateCounts();
        }
      } catch (_) {
        syncReady = false;
        updateCounts();
      }
    }

    async function initDiskSync() {
      const remote = await discoverSyncEndpoint();
      if (!remote) return;

      // 1. Lossless merge of free-form draft edits FIRST so annotations restore onto live edited text
      let draftApplied = false;
      if (remote.draft) {
        const rMeta = remote.draft.meta && typeof remote.draft.meta === "object" ? remote.draft.meta : {};
        const lMeta = draftState.meta && typeof draftState.meta === "object" ? draftState.meta : {};
        const rHeadings = remote.draft.headings && typeof remote.draft.headings === "object" ? remote.draft.headings : {};
        const lHeadings = draftState.headings && typeof draftState.headings === "object" ? draftState.headings : {};
        const rSections = Array.isArray(remote.draft.sections) ? remote.draft.sections : [];
        const lSections = Array.isArray(draftState.sections) ? draftState.sections : [];
        const rBlocks = remote.draft.blocks && typeof remote.draft.blocks === "object" ? remote.draft.blocks : {};
        const rInserts = Array.isArray(remote.draft.inserts) ? remote.draft.inserts : [];
        const lBlocks = draftState.blocks || {};
        const lInserts = draftState.inserts || [];
        const remoteNewer = Number(remote.draft.updatedAt || 0) > Number(draftState.updatedAt || 0);
        const mergedMeta = remoteNewer ? Object.assign({}, lMeta, rMeta) : Object.assign({}, rMeta, lMeta);
        const mergedHeadings = remoteNewer ? Object.assign({}, lHeadings, rHeadings) : Object.assign({}, rHeadings, lHeadings);
        const mergedBlocks = remoteNewer ? Object.assign({}, lBlocks, rBlocks) : Object.assign({}, rBlocks, lBlocks);
        const secMap = new Map();
        (remoteNewer ? lSections : rSections).forEach((x) => { if (x && x.id) secMap.set(x.id, x); });
        (remoteNewer ? rSections : lSections).forEach((x) => { if (x && x.id) secMap.set(x.id, x); });
        const insMap = new Map();
        (remoteNewer ? lInserts : rInserts).forEach((x) => { if (x && x.id) insMap.set(x.id, x); });
        (remoteNewer ? rInserts : lInserts).forEach((x) => { if (x && x.id) insMap.set(x.id, x); });
        const mergedSections = Array.from(secMap.values());
        const mergedInserts = Array.from(insMap.values());
        const hasRemoteAdditions =
          Object.keys(rMeta).some((k) => mergedMeta[k] !== lMeta[k]) ||
          Object.keys(rHeadings).some((k) => JSON.stringify(mergedHeadings[k]) !== JSON.stringify(lHeadings[k])) ||
          rSections.some((x) => x && x.id && JSON.stringify(secMap.get(x.id)) !== JSON.stringify(lSections.find((y) => y && y.id === x.id))) ||
          Object.keys(rBlocks).some((k) => JSON.stringify(mergedBlocks[k]) !== JSON.stringify(lBlocks[k])) ||
          rInserts.some((x) => x && x.id && JSON.stringify(insMap.get(x.id)) !== JSON.stringify(lInserts.find((y) => y && y.id === x.id)));
        const hasLocalAdditions =
          Object.keys(lMeta).some((k) => mergedMeta[k] !== rMeta[k]) ||
          Object.keys(lHeadings).some((k) => JSON.stringify(mergedHeadings[k]) !== JSON.stringify(rHeadings[k])) ||
          lSections.some((x) => x && x.id && JSON.stringify(secMap.get(x.id)) !== JSON.stringify(rSections.find((y) => y && y.id === x.id))) ||
          Object.keys(lBlocks).some((k) => JSON.stringify(mergedBlocks[k]) !== JSON.stringify(rBlocks[k])) ||
          lInserts.some((x) => x && x.id && JSON.stringify(insMap.get(x.id)) !== JSON.stringify(rInserts.find((y) => y && y.id === x.id)));

        draftState = {
          version: 1,
          updatedAt: Math.max(Number(remote.draft.updatedAt || 0), Number(draftState.updatedAt || 0)),
          meta: mergedMeta,
          headings: mergedHeadings,
          sections: mergedSections,
          blocks: mergedBlocks,
          inserts: mergedInserts,
          snapshotParagraphs: draftState.snapshotParagraphs.length
            ? draftState.snapshotParagraphs
            : Array.isArray(remote.draft.snapshotParagraphs)
              ? remote.draft.snapshotParagraphs
              : [],
        };
        if (hasRemoteAdditions) {
          applyDraftToDom();
          draftApplied = true;
        }
        try {
          window.localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(draftState));
        } catch (_) {}
        if (hasLocalAdditions) {
          await pushDraftToSync("POST");
        }
      }

      // 2. Lossless merge of annotations AFTER draft DOM is in place
      const byId = new Map();
      (remote.annotations || []).forEach((item) => {
        if (item && item.id) byId.set(item.id, item);
      });
      let localHadExtras = false;
      annotations.forEach((item) => {
        if (item && item.id) {
          if (!byId.has(item.id)) localHadExtras = true;
          else setResolved(item, byId.get(item.id).resolved);
          byId.set(item.id, item);
        }
      });

      const merged = Array.from(byId.values()).sort(
        (a, b) => (a.paraNum || 0) - (b.paraNum || 0) || (a.createdAt || 0) - (b.createdAt || 0)
      );

      const existingIds = new Set(annotations.map((a) => a.id));
      annotations = merged;
      reindexAnnotationBlocks();
      if (draftApplied) {
        restoreBatch(annotations);
      } else {
        const newOnes = merged.filter((ann) => !existingIds.has(ann.id));
        restoreBatch(newOnes);
      }

      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(annotations));
      } catch (_) {}

      if (localHadExtras || (annotations.length > 0 && (remote.annotations || []).length === 0)) {
        await pushToSync("POST");
      }

      updateCounts();
      renderDrawerList();
    }

    function loadVoiceConfig() {
      const defaults = {
        mode: "browser", // "browser" (Web Speech API) or "openai" (POST /v1/audio/transcriptions)
        endpoint: "https://api.openai.com/v1/audio/transcriptions",
        model: "gpt-4o-mini-transcribe",
        apiKey: "",
        language: "",
      };
      try {
        const raw = window.localStorage.getItem(VOICE_CFG_KEY);
        if (!raw) return defaults;
        return Object.assign(defaults, JSON.parse(raw));
      } catch (_) {
        return defaults;
      }
    }

    function saveVoiceConfig(cfg) {
      try {
        window.localStorage.setItem(VOICE_CFG_KEY, JSON.stringify(cfg));
      } catch (_) {
        // Ignore storage errors
      }
    }

    function insertTextAtCaret(ta, rawText) {
      const text = (rawText || "").trim();
      if (!text) return;
      const start = typeof ta.selectionStart === "number" ? ta.selectionStart : ta.value.length;
      const end = typeof ta.selectionEnd === "number" ? ta.selectionEnd : ta.value.length;
      const before = ta.value.slice(0, start);
      const after = ta.value.slice(end);
      const needLeadSpace = before.length > 0 && !/\s$/.test(before);
      const needTrailSpace = after.length > 0 && !/^\s/.test(after);
      const inserted = (needLeadSpace ? " " : "") + text + (needTrailSpace ? " " : "");
      ta.value = before + inserted + after;
      const nextPos = before.length + inserted.length;
      ta.focus();
      try {
        ta.setSelectionRange(nextPos, nextPos);
      } catch (_) {}
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    }

    function stopActiveVoice() {
      if (typeof activeVoiceCleanup === "function") {
        const fn = activeVoiceCleanup;
        activeVoiceCleanup = null;
        try {
          fn(true);
        } catch (_) {}
      }
    }

    const MIC_SVG =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0"/><line x1="12" y1="19" x2="12" y2="22"/></svg>';
    const GEAR_SVG =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>';

    function bindVoiceControls(container, ta) {
      const micBtn = container.querySelector(".ann-mic-btn");
      const cfgBtn = container.querySelector(".ann-voice-cfg-btn");
      const statusEl = container.querySelector(".ann-voice-status");
      const panelEl = container.querySelector(".ann-voice-panel");
      if (!micBtn || !cfgBtn || !statusEl || !panelEl) return;

      let cfg = loadVoiceConfig();
      let isRecording = false;
      let isBusy = false;

      function setStatus(msg, kind) {
        statusEl.textContent = msg || "";
        statusEl.className = "ann-voice-status" + (kind ? " " + kind : "");
      }

      function syncButtonState() {
        micBtn.classList.toggle("recording", isRecording);
        micBtn.classList.toggle("busy", isBusy);
        micBtn.disabled = isBusy;
        const lbl = micBtn.querySelector(".mic-lbl");
        if (lbl) lbl.textContent = isBusy ? "Transcribing..." : isRecording ? "Stop" : "Dictate";
      }

      function reclampPopover() {
        const curX = parseFloat(container.style.left);
        const curY = parseFloat(container.style.top);
        if (!Number.isNaN(curX) && !Number.isNaN(curY)) {
          clampPosition(container, curX, curY);
        }
      }

      function renderVoicePanel() {
        const isApi = cfg.mode === "openai";
        panelEl.innerHTML = `
          <label>Voice engine
            <select class="vc-mode">
              <option value="browser" ${!isApi ? "selected" : ""}>Browser Voice (built-in, no API key)</option>
              <option value="openai" ${isApi ? "selected" : ""}>OpenAI / Local STT (/v1/audio/transcriptions)</option>
            </select>
          </label>
          ${
            isApi
              ? `<label>Transcription endpoint URL
                  <input type="url" class="vc-endpoint" placeholder="https://api.openai.com/v1/audio/transcriptions">
                </label>
                <label>Model
                  <input type="text" class="vc-model" placeholder="gpt-4o-mini-transcribe">
                </label>
                <label>API key (optional for local Whisper/Parakeet servers; stored in browser only)
                  <input type="password" class="vc-key" placeholder="sk-...">
                </label>`
              : ""
          }
          <label>Language (optional, e.g. en-US or blank for auto)
            <input type="text" class="vc-lang" placeholder="en-US">
          </label>
          <div class="ann-voice-hint">${
            isApi
              ? "Records a short audio clip via MediaRecorder and posts multipart form data to your configured /v1/audio/transcriptions endpoint (same standard API omp uses for openai-transcriptions)."
              : "Uses your browser's built-in SpeechRecognition engine. On file:// pages, serve locally (python3 -m http.server 8765 --directory blog) if Chrome asks for localhost mic permission."
          }</div>`;

        panelEl.querySelector(".vc-mode").addEventListener("change", (ev) => {
          cfg.mode = ev.target.value;
          saveVoiceConfig(cfg);
          renderVoicePanel();
        });
        const langIn = panelEl.querySelector(".vc-lang");
        langIn.value = cfg.language || "";
        langIn.addEventListener("input", () => {
          cfg.language = langIn.value.trim();
          saveVoiceConfig(cfg);
        });
        if (isApi) {
          const epIn = panelEl.querySelector(".vc-endpoint");
          const modIn = panelEl.querySelector(".vc-model");
          const keyIn = panelEl.querySelector(".vc-key");
          epIn.value = cfg.endpoint || "";
          modIn.value = cfg.model || "";
          keyIn.value = cfg.apiKey || "";
          epIn.addEventListener("input", () => { cfg.endpoint = epIn.value.trim(); saveVoiceConfig(cfg); });
          modIn.addEventListener("input", () => { cfg.model = modIn.value.trim(); saveVoiceConfig(cfg); });
          keyIn.addEventListener("input", () => { cfg.apiKey = keyIn.value.trim(); saveVoiceConfig(cfg); });
        }
        reclampPopover();
      }

      cfgBtn.addEventListener("click", () => {
        const open = panelEl.style.display === "none";
        panelEl.style.display = open ? "grid" : "none";
        cfgBtn.classList.toggle("active", open);
        if (open) renderVoicePanel();
        else reclampPopover();
      });

      function startBrowserSpeech() {
        const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
        if (!SpeechRec) {
          setStatus("Browser SpeechRecognition unavailable here. Switch engine via the gear icon to OpenAI / Local STT.", "error");
          return;
        }
        const rec = new SpeechRec();
        rec.continuous = true;
        rec.interimResults = true;
        if (cfg.language) rec.lang = cfg.language;

        let stoppedByUser = false;
        isRecording = true;
        syncButtonState();
        setStatus("Listening (Browser Voice)... speak now, or click Stop.", "recording");

        rec.onresult = (ev) => {
          let interim = "";
          let finals = "";
          for (let i = ev.resultIndex; i < ev.results.length; i++) {
            const res = ev.results[i];
            if (res.isFinal) finals += res[0].transcript;
            else interim += res[0].transcript;
          }
          if (finals.trim()) insertTextAtCaret(ta, finals);
          if (interim.trim()) {
            setStatus("Hearing: " + interim.trim(), "recording");
          } else if (isRecording) {
            setStatus("Listening (Browser Voice)... speak now, or click Stop.", "recording");
          }
        };

        rec.onerror = (ev) => {
          isRecording = false;
          syncButtonState();
          activeVoiceCleanup = null;
          if (ev.error === "not-allowed" || ev.error === "service-not-allowed") {
            const fileTip =
              window.location.protocol === "file:"
                ? " Open via localhost (python3 -m http.server 8765 --directory blog) to allow mic access."
                : " Check browser microphone permissions.";
            setStatus("Microphone permission blocked." + fileTip, "error");
          } else if (ev.error !== "aborted") {
            setStatus("Voice input error: " + ev.error, "error");
          }
        };

        rec.onend = () => {
          isRecording = false;
          syncButtonState();
          activeVoiceCleanup = null;
          if (!stoppedByUser && statusEl.classList.contains("recording")) {
            setStatus("Voice capture finished.", "");
          }
        };

        activeVoiceCleanup = () => {
          stoppedByUser = true;
          isRecording = false;
          syncButtonState();
          try {
            rec.stop();
          } catch (_) {}
          setStatus("Voice capture stopped.", "");
        };

        try {
          rec.start();
        } catch (err) {
          isRecording = false;
          syncButtonState();
          activeVoiceCleanup = null;
          setStatus("Could not start voice capture: " + (err && err.message ? err.message : String(err)), "error");
        }
      }

      async function startOpenAiRecorder() {
        const endpoint = (cfg.endpoint || "").trim();
        if (!endpoint) {
          setStatus("Set a transcription endpoint URL in voice settings (gear icon).", "error");
          panelEl.style.display = "grid";
          cfgBtn.classList.add("active");
          renderVoicePanel();
          return;
        }
        if (endpoint.indexOf("api.openai.com") !== -1 && !(cfg.apiKey || "").trim()) {
          setStatus("Enter your OpenAI API key in voice settings (gear icon), or point to a local Whisper/Parakeet endpoint.", "error");
          panelEl.style.display = "grid";
          cfgBtn.classList.add("active");
          renderVoicePanel();
          return;
        }
        if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function" || typeof MediaRecorder === "undefined") {
          const fileTip =
            window.location.protocol === "file:"
              ? " Serve locally (python3 -m http.server 8765 --directory blog) so the browser enables microphone recording."
              : "";
          setStatus("Microphone recording is unavailable in this context." + fileTip, "error");
          return;
        }

        let stream;
        try {
          stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        } catch (err) {
          const fileTip =
            window.location.protocol === "file:"
              ? " Open via http://localhost:8765/ so the browser allows mic permission."
              : "";
          setStatus("Microphone access denied." + fileTip, "error");
          return;
        }

        const mimeType =
          MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
            ? "audio/webm;codecs=opus"
            : MediaRecorder.isTypeSupported("audio/webm")
              ? "audio/webm"
              : MediaRecorder.isTypeSupported("audio/mp4")
                ? "audio/mp4"
                : "";
        const ext = mimeType.indexOf("mp4") !== -1 ? "m4a" : "webm";
        const chunks = [];
        const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);

        let cancelled = false;
        isRecording = true;
        syncButtonState();
        setStatus("Recording audio... click Stop to transcribe.", "recording");

        recorder.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) chunks.push(ev.data);
        };

        recorder.onstop = async () => {
          stream.getTracks().forEach((t) => t.stop());
          isRecording = false;
          if (cancelled || !chunks.length) {
            isBusy = false;
            syncButtonState();
            return;
          }
          isBusy = true;
          syncButtonState();
          setStatus("Transcribing audio...", "");
          try {
            const blob = new Blob(chunks, { type: mimeType || "audio/webm" });
            const fd = new FormData();
            fd.append("file", blob, "annotation." + ext);
            fd.append("model", (cfg.model || "gpt-4o-mini-transcribe").trim());
            if (cfg.language) fd.append("language", cfg.language.split("-")[0]);

            const headers = { Accept: "application/json" };
            if (cfg.apiKey) headers.Authorization = "Bearer " + cfg.apiKey;

            const resp = await fetch(endpoint, { method: "POST", headers, body: fd });
            if (!resp.ok) {
              const errTxt = (await resp.text()).slice(0, 160);
              throw new Error("HTTP " + resp.status + (errTxt ? ": " + errTxt : ""));
            }
            const json = await resp.json();
            const transcript = (json && typeof json.text === "string" ? json.text : "").trim();
            if (!transcript) {
              setStatus("No speech detected.", "");
            } else {
              insertTextAtCaret(ta, transcript);
              setStatus("Transcribed into note.", "");
            }
          } catch (err) {
            setStatus("Transcription failed: " + (err && err.message ? err.message : String(err)), "error");
          } finally {
            isBusy = false;
            syncButtonState();
          }
        };

        activeVoiceCleanup = (abortOnly) => {
          cancelled = Boolean(abortOnly);
          if (recorder.state !== "inactive") {
            try {
              recorder.stop();
            } catch (_) {
              stream.getTracks().forEach((t) => t.stop());
            }
          } else {
            stream.getTracks().forEach((t) => t.stop());
          }
          activeVoiceCleanup = null;
        };

        recorder.start();
      }

      micBtn.addEventListener("click", () => {
        if (isBusy) return;
        if (isRecording) {
          if (typeof activeVoiceCleanup === "function") {
            const fn = activeVoiceCleanup;
            activeVoiceCleanup = null;
            fn(false); // Stop and transcribe
          }
          return;
        }
        stopActiveVoice();
        cfg = loadVoiceConfig();
        if (cfg.mode === "openai") startOpenAiRecorder();
        else startBrowserSpeech();
      });
    }

    function snapshotSelection() {
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0 && !sel.isCollapsed && sel.toString().trim().length > 0) {
        const r = sel.getRangeAt(0);
        if (main.contains(r.commonAncestorContainer)) {
          cachedSelectionRange = r.cloneRange();
          cachedSelectionAt = Date.now();
        }
      }
    }

    document.addEventListener("selectionchange", snapshotSelection);
    main.addEventListener("mouseup", (e) => {
      if (e.button === 0) {
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed || !sel.toString().trim()) {
          cachedSelectionRange = null;
        } else {
          snapshotSelection();
        }
      }
    });

    function loadAnnotations() {
      try {
        const raw = window.localStorage.getItem(STORAGE_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
      } catch (_) {
        return [];
      }
    }

    function cacheAnnotations() {
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(annotations));
      } catch (_) {
        // Ignore storage quota / privacy mode errors
      }
      updateCounts();
      renderDrawerList();
    }

    function saveAnnotations() {
      cacheAnnotations();
      if (syncEndpoint) pushToSync("PUT");
    }

    function isIgnoredTextNode(node) {
      let cur = node.parentElement;
      while (cur && cur !== main) {
        if (
          cur.classList.contains("para-num") ||
          cur.classList.contains("para-hover-tools") ||
          cur.classList.contains("section-hover-tools") ||
          cur.classList.contains("multi-edit-card") ||
          cur.classList.contains("user-draft-hidden") ||
          cur.classList.contains("copy-btn") ||
          cur.tagName === "SCRIPT" ||
          cur.tagName === "STYLE" ||
          cur.tagName === "SVG" ||
          cur.tagName === "BUTTON"
        ) {
          return true;
        }
        cur = cur.parentElement;
      }
      return false;
    }

    function getCleanTextNodes(root) {
      const out = [];
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          if (!node.nodeValue || node.nodeValue.length === 0) return NodeFilter.FILTER_REJECT;
          if (isIgnoredTextNode(node)) return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        },
      });
      let n;
      while ((n = walker.nextNode())) out.push(n);
      return out;
    }

    function getCleanText(root) {
      return getCleanTextNodes(root).map((n) => n.nodeValue).join("");
    }

    function findParaNumber(node) {
      let el = node && node.nodeType === Node.ELEMENT_NODE ? node : node && node.parentElement;
      const direct = el && el.closest ? el.closest("[data-para]") : null;
      if (direct) return Number(direct.dataset.para);

      // Find nearest preceding numbered paragraph in document order
      const paras = Array.from(main.querySelectorAll("[data-para]"));
      let best = null;
      for (const p of paras) {
        if (!el) break;
        const pos = p.compareDocumentPosition(el);
        if (pos & Node.DOCUMENT_POSITION_FOLLOWING) {
          best = Number(p.dataset.para);
        } else {
          break;
        }
      }
      return best || 0;
    }

    function findClosestBlock(node) {
      const el = node && node.nodeType === Node.ELEMENT_NODE ? node : node && node.parentElement;
      return el && el.closest ? el.closest("[data-ann-block]") : null;
    }

    function computeOffsetInRoot(root, targetNode, targetOffset) {
      const nodes = getCleanTextNodes(root);
      let acc = 0;
      for (const tn of nodes) {
        if (tn === targetNode) {
          return acc + Math.min(targetOffset, tn.nodeValue.length);
        }
        acc += tn.nodeValue.length;
      }
      // If targetNode is an element, measure via Range
      try {
        const r = document.createRange();
        r.selectNodeContents(root);
        r.setEnd(targetNode, targetOffset);
        const frag = r.cloneContents();
        frag.querySelectorAll(".para-num, .copy-btn, svg, script, style, button").forEach((x) => x.remove());
        return frag.textContent.length;
      } catch (_) {
        return -1;
      }
    }

    function rangeFromOffsets(root, startOffset, endOffset) {
      const nodes = getCleanTextNodes(root);
      let acc = 0;
      let startNode = null;
      let startOff = 0;
      let endNode = null;
      let endOff = 0;
      for (const tn of nodes) {
        const len = tn.nodeValue.length;
        if (!startNode && acc + len >= startOffset) {
          startNode = tn;
          startOff = Math.max(0, startOffset - acc);
        }
        if (acc + len >= endOffset) {
          endNode = tn;
          endOff = Math.max(0, endOffset - acc);
          break;
        }
        acc += len;
      }
      if (!startNode || !endNode) return null;
      const r = document.createRange();
      r.setStart(startNode, startOff);
      r.setEnd(endNode, endOff);
      return r;
    }

    function extractRangeQuote(range) {
      const frag = range.cloneContents();
      frag.querySelectorAll(".para-num, .para-hover-tools, .section-hover-tools, .multi-edit-card, .copy-btn, svg, script, style, button").forEach((x) => x.remove());
      return frag.textContent.replace(/\s+/g, " ").trim();
    }

    function serializeRange(range) {
      const quote = extractRangeQuote(range);
      if (!quote) return null;
      const paraNum = findParaNumber(range.startContainer);
      const startBlock = findClosestBlock(range.startContainer);
      const endBlock = findClosestBlock(range.endContainer);

      let scopeRoot = main;
      let blockIndex = -1;
      if (startBlock && endBlock && startBlock === endBlock) {
        scopeRoot = startBlock;
        blockIndex = Number(startBlock.dataset.annBlock);
      }

      const startOffset = computeOffsetInRoot(scopeRoot, range.startContainer, range.startOffset);
      const endOffset = computeOffsetInRoot(scopeRoot, range.endContainer, range.endOffset);
      const fullTxt = getCleanText(scopeRoot);
      const prefix = startOffset >= 0 ? fullTxt.slice(Math.max(0, startOffset - 32), startOffset) : "";
      const suffix = endOffset >= 0 ? fullTxt.slice(endOffset, endOffset + 32) : "";

      return { paraNum, blockIndex, startOffset, endOffset, quote, prefix, suffix };
    }

    function wrapRangeWithMarks(range, ann) {
      const textNodes = [];
      const common = range.commonAncestorContainer;
      if (common.nodeType === Node.TEXT_NODE) {
        if (!isIgnoredTextNode(common)) textNodes.push(common);
      } else {
        const walker = document.createTreeWalker(common, NodeFilter.SHOW_TEXT, {
          acceptNode(node) {
            if (!node.nodeValue || !node.nodeValue.length) return NodeFilter.FILTER_REJECT;
            if (isIgnoredTextNode(node)) return NodeFilter.FILTER_REJECT;
            try {
              if (!range.intersectsNode(node)) return NodeFilter.FILTER_REJECT;
            } catch (_) {
              return NodeFilter.FILTER_REJECT;
            }
            return NodeFilter.FILTER_ACCEPT;
          },
        });
        let n;
        while ((n = walker.nextNode())) textNodes.push(n);
      }

      const createdMarks = [];
      for (const tn of textNodes) {
        let target = tn;
        let start = 0;
        let end = target.nodeValue.length;
        if (target === range.startContainer) start = range.startOffset;
        if (target === range.endContainer) end = range.endOffset;
        if (end <= start) continue;

        if (end < target.nodeValue.length) {
          target.splitText(end);
        }
        if (start > 0) {
          target = target.splitText(start);
        }
        if (!target.nodeValue) continue;

        const mark = document.createElement("mark");
        mark.className = "user-ann ann-" + (ann.color || "yellow") + (ann.note ? " ann-has-note" : "");
        mark.dataset.annId = ann.id;
        mark.dataset.color = ann.color || "yellow";
        if (ann.note) mark.title = ann.note;
        target.parentNode.insertBefore(mark, target);
        mark.appendChild(target);
        createdMarks.push(mark);
      }
      if (createdMarks.length) {
        createdMarks[createdMarks.length - 1].classList.add("ann-last");
      }
      return createdMarks;
    }

    function unwrapMarks(annId) {
      const editSpan = main.querySelector('.user-inline-edit[data-ann-id="' + annId + '"]');
      if (editSpan) {
        revertInlineEditSpan(editSpan);
        return;
      }
      const marks = Array.from(main.querySelectorAll('mark.user-ann[data-ann-id="' + annId + '"]'));
      marks.forEach((mark) => {
        const parent = mark.parentNode;
        if (!parent) return;
        while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
        parent.removeChild(mark);
        parent.normalize();
      });
    }

    function revertInlineEditSpan(span) {
      const parent = span.parentNode;
      if (!parent) return;
      const origHtml = span.dataset.origHtml;
      if (typeof origHtml === "string" && origHtml.length > 0) {
        const tpl = document.createElement("template");
        tpl.innerHTML = origHtml;
        parent.insertBefore(tpl.content, span);
      } else {
        const origText = span.dataset.origText || span.textContent || "";
        parent.insertBefore(document.createTextNode(origText), span);
      }
      parent.removeChild(span);
      parent.normalize();
    }

    function applyInlineEditToRange(range, ann) {
      const origFrag = range.cloneContents();
      const wrapTmp = document.createElement("div");
      wrapTmp.appendChild(origFrag);
      const origHtml = wrapTmp.innerHTML;

      range.deleteContents();
      const span = document.createElement("span");
      span.className = "user-inline-edit";
      span.dataset.annId = ann.id;
      span.dataset.origHtml = origHtml;
      span.dataset.origText = ann.quote || "";
      span.title = 'Edited inline (click to inspect or revert). Original: "' + (ann.quote || "") + '"';
      if (typeof ann.replacementHtml === "string" && ann.replacementHtml.length > 0) {
        span.innerHTML = sanitizeHtmlString(ann.replacementHtml);
      } else {
        const replVal = ann.replacement != null ? String(ann.replacement) : String(ann.quote || "");
        replVal.split("\n").forEach((line, idx) => {
          if (idx > 0) span.appendChild(document.createElement("br"));
          if (line.length > 0) span.appendChild(document.createTextNode(line));
        });
      }
      range.insertNode(span);
      return span;
    }

    function cancelActiveInlineEdit() {
      if (!activeInlineEdit) return;
      const ctx = activeInlineEdit;
      activeInlineEdit = null;
      if (ctx.bar) ctx.bar.remove();
      if (ctx.isNew) {
        revertInlineEditSpan(ctx.span);
      } else {
        ctx.span.contentEditable = "false";
        ctx.span.classList.remove("is-editing");
        ctx.span.textContent = ctx.prevText;
      }
    }

    function beginInlineEdit(range, serialized, existingAnn, existingSpan) {
      closeMenus();
      cancelActiveInlineEdit();

      let span;
      let isNew = false;
      let prevText = "";

      if (existingAnn && existingSpan) {
        span = existingSpan;
        prevText = span.textContent;
      } else {
        if (serialized.blockIndex < 0) {
          showToast("Select text inside one paragraph or block to edit inline");
          return;
        }
        isNew = true;
        const origFrag = range.cloneContents();
        const wrapTmp = document.createElement("div");
        wrapTmp.appendChild(origFrag);
        const origHtml = wrapTmp.innerHTML;

        range.deleteContents();
        span = document.createElement("span");
        span.className = "user-inline-edit";
        span.dataset.origHtml = origHtml;
        span.dataset.origText = serialized.quote;
        span.textContent = serialized.quote;
        range.insertNode(span);
        const sel = window.getSelection();
        if (sel) sel.removeAllRanges();
      }

      span.classList.add("is-editing");
      span.contentEditable = "true";
      span.spellcheck = true;
      span.focus();

      // Place caret at end of editable span
      try {
        const caret = document.createRange();
        caret.selectNodeContents(span);
        caret.collapse(false);
        const s = window.getSelection();
        s.removeAllRanges();
        s.addRange(caret);
      } catch (_) {}

      const paraNum = existingAnn ? existingAnn.paraNum : serialized.paraNum;
      const paraLabel = paraNum ? "\u00b6" + paraNum : "Inline";

      const bar = document.createElement("div");
      bar.className = "ann-edit-bar";
      bar.innerHTML = `
        <span class="ann-para-badge">${paraLabel}</span>
        <span>Enter splits · Cmd+Enter saves</span>
        <button type="button" class="ann-btn cancel-inline-btn">Cancel</button>
        <button type="button" class="ann-btn primary apply-inline-btn">Apply</button>`;
      document.body.appendChild(bar);

      function positionBar() {
        const rect = span.getBoundingClientRect();
        clampPosition(bar, rect.left, rect.bottom + 8);
      }
      positionBar();

      function commitEdit() {
        if (!activeInlineEdit) return;
        const nextText = getTextWithBreaks(span);
        const nextHtml = sanitizeInlineHtml(span);
        const origText = span.dataset.origText || (existingAnn ? existingAnn.quote : serialized.quote);
        const origHtmlSanitized = sanitizeHtmlString(span.dataset.origHtml || "");
        span.contentEditable = "false";
        span.classList.remove("is-editing");
        bar.remove();
        activeInlineEdit = null;
        if (typeof hideFormatToolbar === "function") hideFormatToolbar();

        if (!nextText || (nextText === origText && nextHtml === origHtmlSanitized)) {
          if (isNew) {
            revertInlineEditSpan(span);
            showToast("No changes made");
          } else {
            revertInlineEditSpan(span);
            annotations = annotations.filter((a) => a.id !== existingAnn.id);
            saveAnnotations();
            showToast("Reverted to original text");
          }
          return;
        }

        span.innerHTML = nextHtml;
        span.title = 'Edited inline (click to inspect or revert). Original: "' + origText + '"';

        if (isNew) {
          const ann = {
            id: "ann-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6),
            kind: "edit",
            paraNum: serialized.paraNum,
            blockIndex: serialized.blockIndex,
            startOffset: serialized.startOffset,
            endOffset: serialized.endOffset,
            quote: origText,
            replacement: nextText,
            replacementHtml: nextHtml,
            prefix: serialized.prefix,
            suffix: serialized.suffix,
            note: "",
            color: "teal",
            createdAt: Date.now(),
          };
          span.dataset.annId = ann.id;
          annotations.push(ann);
          saveAnnotations();
          showToast("Saved inline edit on " + paraLabel);
        } else {
          existingAnn.replacement = nextText;
          existingAnn.replacementHtml = nextHtml;
          saveAnnotations();
          showToast("Updated inline edit on " + paraLabel);
        }
      }

      const onKeyDown = (ev) => {
        if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") {
          ev.preventDefault();
          span.removeEventListener("keydown", onKeyDown);
          commitEdit();
        } else if (ev.key === "Enter" && ev.shiftKey) {
          ev.preventDefault();
          insertLineBreakAtCaret(span, null);
        } else if (ev.key === "Enter" && !ev.shiftKey) {
          // Pressing Enter splits the paragraph cleanly right at the caret!
          const parentP = span.closest ? span.closest("p.numbered-para") : null;
          if (parentP) {
            ev.preventDefault();
            span.removeEventListener("keydown", onKeyDown);
            const sel = window.getSelection();
            let splitPos = -1;
            if (sel && sel.rangeCount > 0) {
              const rr = sel.getRangeAt(0);
              splitPos = computeOffsetInRoot(parentP, rr.startContainer, rr.startOffset);
            }
            // Exit inline edit wrapper first while keeping edited text intact
            span.contentEditable = "false";
            span.classList.remove("is-editing");
            bar.remove();
            activeInlineEdit = null;
            if (splitPos >= 0) {
              splitParagraphAtOffset(parentP, splitPos);
            }
          } else {
            ev.preventDefault();
            span.removeEventListener("keydown", onKeyDown);
            commitEdit();
          }
        } else if (ev.key === "Escape") {
          ev.preventDefault();
          span.removeEventListener("keydown", onKeyDown);
          cancelActiveInlineEdit();
        }
      };
      span.addEventListener("keydown", onKeyDown);
      bar.querySelector(".apply-inline-btn").addEventListener("click", () => {
        span.removeEventListener("keydown", onKeyDown);
        commitEdit();
      });
      bar.querySelector(".cancel-inline-btn").addEventListener("click", () => {
        span.removeEventListener("keydown", onKeyDown);
        cancelActiveInlineEdit();
      });

      activeInlineEdit = { span, bar, isNew, prevText, onKeyDown };
    }

    function updateMarkStyles(ann) {
      const marks = Array.from(main.querySelectorAll('mark.user-ann[data-ann-id="' + ann.id + '"]'));
      marks.forEach((mark, i) => {
        mark.className =
          "user-ann ann-" +
          (ann.color || "yellow") +
          (ann.note ? " ann-has-note" : "") +
          (i === marks.length - 1 ? " ann-last" : "");
        mark.dataset.color = ann.color || "yellow";
        if (ann.note) mark.title = ann.note;
        else mark.removeAttribute("title");
      });
    }

    function setResolved(ann, resolved) {
      if (ann.resolved === resolved) return;
      ann.resolved = resolved;
      if (resolved) {
        if (activeInlineEdit?.span.dataset.annId === ann.id) cancelActiveInlineEdit();
        unwrapMarks(ann.id);
      } else {
        restoreAnnotation(ann);
      }
    }

    function restoreAnnotation(ann) {
      if (!ann || !ann.id) return false;
      if (ann.resolved) return true;
      if (main.querySelector('[data-ann-id="' + ann.id + '"]')) return true;

      const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
      const candidates = [];
      if (ann.blockIndex >= 0 && blocks[ann.blockIndex] && main.contains(blocks[ann.blockIndex])) {
        candidates.push(blocks[ann.blockIndex]);
      }
      if (!candidates.includes(main)) candidates.push(main);

      let matchedRoot = null;
      let start = ann.startOffset;
      let end = ann.endOffset;

      for (const scopeRoot of candidates) {
        const cleanTxt = getCleanText(scopeRoot);
        let curStart = ann.startOffset;
        let curEnd = ann.endOffset;
        let matched =
          scopeRoot === candidates[0] &&
          typeof curStart === "number" &&
          typeof curEnd === "number" &&
          curStart >= 0 &&
          curEnd > curStart &&
          curEnd <= cleanTxt.length &&
          norm(cleanTxt.slice(curStart, curEnd)) === norm(ann.quote);

        if (!matched) {
          const needle = ann.quote || "";
          if (needle) {
            let idx = -1;
            if (ann.prefix) {
              const combo = ann.prefix + needle;
              const ci = cleanTxt.indexOf(combo);
              if (ci >= 0) idx = ci + ann.prefix.length;
            }
            if (idx < 0 && ann.suffix) {
              const combo = needle + ann.suffix;
              const ci = cleanTxt.indexOf(combo);
              if (ci >= 0) idx = ci;
            }
            if (idx < 0) idx = cleanTxt.indexOf(needle);
            if (idx >= 0) {
              curStart = idx;
              curEnd = idx + needle.length;
              matched = true;
            }
          }
        }
        if (matched) {
          matchedRoot = scopeRoot;
          start = curStart;
          end = curEnd;
          break;
        }
      }

      if (!matchedRoot) return false;
      const r = rangeFromOffsets(matchedRoot, start, end);
      if (!r) return false;
      if (ann.kind === "edit") {
        return Boolean(applyInlineEditToRange(r, ann));
      }
      return wrapRangeWithMarks(r, ann).length > 0;
    }

    function restoreBatch(list) {
      // Restore highlights first, then inline edits from highest startOffset downward so offsets never collide
      const highlights = list.filter((a) => a.kind !== "edit");
      const edits = list
        .filter((a) => a.kind === "edit")
        .sort((a, b) => (b.blockIndex || 0) - (a.blockIndex || 0) || (b.startOffset || 0) - (a.startOffset || 0));
      highlights.forEach((ann) => restoreAnnotation(ann));
      edits.forEach((ann) => restoreAnnotation(ann));
    }

    function closeMenus() {
      stopActiveVoice();
      if (activeMenu) {
        activeMenu.remove();
        activeMenu = null;
      }
      if (activePopover) {
        activePopover.remove();
        activePopover = null;
      }
    }

    function clampPosition(el, x, y) {
      const rect = el.getBoundingClientRect();
      const pad = 12;
      const left = Math.max(pad, Math.min(x, window.innerWidth - rect.width - pad));
      const top = Math.max(pad, Math.min(y, window.innerHeight - rect.height - pad));
      el.style.left = left + "px";
      el.style.top = top + "px";
    }

    function formatMarkdown() {
      const title = (document.querySelector("h1") && document.querySelector("h1").textContent.trim()) || "Article";
      const sorted = [...annotations].sort((a, b) => (a.paraNum || 0) - (b.paraNum || 0) || (a.createdAt || 0) - (b.createdAt || 0));
      const lines = ["### Annotations on " + title, ""];
      sorted.forEach((a) => {
        const tag = a.paraNum ? "**\u00b6" + a.paraNum + "**" : "**Note**";
        if (a.kind === "edit") {
          lines.push("- " + tag + " (inline edit)");
          lines.push('  - Original: "' + (a.quote || "").replace(/"/g, "'") + '"');
          lines.push('  - Replacement: "' + (a.replacement || "").replace(/"/g, "'") + '"');
        } else {
          lines.push("- " + tag + ' > "' + (a.quote || "").replace(/"/g, "'") + '"');
        }
        lines.push("  - ID: `" + a.id + "` · " + (a.resolved ? "Resolved" : "Open"));
        if (a.note) {
          lines.push("  - Comment: " + a.note.replace(/\n+/g, " "));
        }
      });
      return lines.join("\n");
    }

    function openComposer(range, serialized, x, y, initialColor) {
      closeMenus();
      let selectedColor = initialColor || "yellow";

      const pop = document.createElement("div");
      pop.className = "ann-popover";
      const paraLabel = serialized.paraNum ? "\u00b6" + serialized.paraNum : "Selection";
      pop.innerHTML = `
        <div class="ann-pop-top">
          <span class="ann-para-badge">${paraLabel}</span>
          <div class="ann-colors" role="radiogroup" aria-label="Highlight color">
            <button type="button" class="ann-swatch ${selectedColor === "yellow" ? "active" : ""}" data-color="yellow" title="Yellow"></button>
            <button type="button" class="ann-swatch ${selectedColor === "teal" ? "active" : ""}" data-color="teal" title="Teal"></button>
            <button type="button" class="ann-swatch ${selectedColor === "pink" ? "active" : ""}" data-color="pink" title="Pink"></button>
            <button type="button" class="ann-swatch ${selectedColor === "blue" ? "active" : ""}" data-color="blue" title="Blue"></button>
          </div>
        </div>
        <div class="ann-quote-preview"></div>
        <textarea class="ann-textarea" placeholder="Type a note or click Dictate to speak..."></textarea>
        <div class="ann-voice-status" aria-live="polite"></div>
        <div class="ann-voice-panel" style="display:none;"></div>
        <div class="ann-pop-actions">
          <div class="ann-pop-actions-left">
            <button type="button" class="ann-mic-btn" title="Click to dictate into note">${MIC_SVG}<span class="mic-lbl">Dictate</span></button>
            <button type="button" class="ann-voice-cfg-btn" title="Voice input settings" aria-label="Voice input settings">${GEAR_SVG}</button>
          </div>
          <div class="ann-pop-actions-right">
            <button type="button" class="ann-btn cancel-btn">Cancel</button>
            <button type="button" class="ann-btn primary save-btn">Save note</button>
          </div>
        </div>`;

      pop.querySelector(".ann-quote-preview").textContent = '"' + serialized.quote + '"';
      document.body.appendChild(pop);
      clampPosition(pop, x, y);
      activePopover = pop;

      const ta = pop.querySelector(".ann-textarea");
      bindVoiceControls(pop, ta);
      ta.focus();

      pop.querySelectorAll(".ann-swatch").forEach((sw) => {
        sw.addEventListener("click", () => {
          selectedColor = sw.dataset.color;
          pop.querySelectorAll(".ann-swatch").forEach((b) => b.classList.toggle("active", b === sw));
        });
      });

      function commit() {
        const ann = {
          id: "ann-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6),
          paraNum: serialized.paraNum,
          blockIndex: serialized.blockIndex,
          startOffset: serialized.startOffset,
          endOffset: serialized.endOffset,
          quote: serialized.quote,
          prefix: serialized.prefix,
          suffix: serialized.suffix,
          note: ta.value.trim(),
          color: selectedColor,
          createdAt: Date.now(),
        };
        const marks = wrapRangeWithMarks(range, ann);
        if (marks.length) {
          annotations.push(ann);
          saveAnnotations();
          const sel = window.getSelection();
          if (sel) sel.removeAllRanges();
          showToast(ann.note ? "Saved note on " + paraLabel : "Highlighted on " + paraLabel);
        }
        closeMenus();
      }

      pop.querySelector(".save-btn").addEventListener("click", commit);
      pop.querySelector(".cancel-btn").addEventListener("click", closeMenus);
      ta.addEventListener("keydown", (ev) => {
        if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") {
          ev.preventDefault();
          commit();
        } else if (ev.key === "Escape") {
          closeMenus();
        }
      });
    }

    function openViewer(annId, x, y, startInEdit) {
      const ann = annotations.find((a) => a.id === annId);
      if (!ann) return;
      closeMenus();

      const pop = document.createElement("div");
      pop.className = "ann-popover";
      const paraLabel = ann.paraNum ? "\u00b6" + ann.paraNum : "Selection";

      if (ann.kind === "edit") {
        pop.innerHTML = `
          <div class="ann-pop-top">
            <span class="ann-para-badge">${paraLabel}</span>
            <span class="ann-kind-pill">Inline edit</span>
          </div>
          <div class="ann-diff-orig"></div>
          <div class="ann-diff-new"></div>
          <div class="ann-pop-actions">
            <div class="ann-pop-actions-left">
              <button type="button" class="ann-btn danger revert-edit-btn">Revert</button>
            </div>
            <div class="ann-pop-actions-right">
              <button type="button" class="ann-btn copy-diff-btn">Copy diff</button>
              <button type="button" class="ann-btn primary reedit-btn">Edit again</button>
            </div>
          </div>`;
        pop.querySelector(".ann-diff-orig").textContent = ann.quote || "";
        pop.querySelector(".ann-diff-new").textContent = ann.replacement || "";
        document.body.appendChild(pop);
        activePopover = pop;
        clampPosition(pop, x, y);

        pop.querySelector(".revert-edit-btn").addEventListener("click", () => {
          unwrapMarks(ann.id);
          annotations = annotations.filter((a) => a.id !== ann.id);
          saveAnnotations();
          showToast("Reverted inline edit");
          closeMenus();
        });
        pop.querySelector(".copy-diff-btn").addEventListener("click", async () => {
          const txt = "[" + paraLabel + ' edit] "' + ann.quote + '" -> "' + ann.replacement + '"';
          if (await copyText(txt)) showToast("Copied edit diff");
        });
        pop.querySelector(".reedit-btn").addEventListener("click", () => {
          const span = main.querySelector('.user-inline-edit[data-ann-id="' + ann.id + '"]');
          if (span) beginInlineEdit(null, null, ann, span);
        });
        return;
      }

      function renderView(editing) {
        stopActiveVoice();
        pop.innerHTML = `
          <div class="ann-pop-top">
            <span class="ann-para-badge">${paraLabel}</span>
            <div class="ann-colors">
              <button type="button" class="ann-swatch ${ann.color === "yellow" ? "active" : ""}" data-color="yellow" title="Yellow"></button>
              <button type="button" class="ann-swatch ${ann.color === "teal" ? "active" : ""}" data-color="teal" title="Teal"></button>
              <button type="button" class="ann-swatch ${ann.color === "pink" ? "active" : ""}" data-color="pink" title="Pink"></button>
              <button type="button" class="ann-swatch ${ann.color === "blue" ? "active" : ""}" data-color="blue" title="Blue"></button>
            </div>
          </div>
          <div class="ann-quote-preview"></div>
          ${editing ? '<textarea class="ann-textarea" placeholder="Type a note or click Dictate to speak..."></textarea><div class="ann-voice-status" aria-live="polite"></div><div class="ann-voice-panel" style="display:none;"></div>' : '<div class="ann-pop-note"></div>'}
          <div class="ann-pop-actions">
            ${
              editing
                ? `<div class="ann-pop-actions-left"><button type="button" class="ann-mic-btn" title="Click to dictate into note">${MIC_SVG}<span class="mic-lbl">Dictate</span></button><button type="button" class="ann-voice-cfg-btn" title="Voice input settings" aria-label="Voice input settings">${GEAR_SVG}</button></div><div class="ann-pop-actions-right"><button type="button" class="ann-btn cancel-edit-btn">Cancel</button><button type="button" class="ann-btn primary save-edit-btn">Update</button></div>`
                : '<div class="ann-pop-actions-left"></div><div class="ann-pop-actions-right"><button type="button" class="ann-btn danger del-btn">Delete</button><button type="button" class="ann-btn copy-md-btn">Copy</button><button type="button" class="ann-btn primary edit-btn">Edit</button></div>'
            }
          </div>`;

        pop.querySelector(".ann-quote-preview").textContent = '"' + ann.quote + '"';
        pop.querySelectorAll(".ann-swatch").forEach((sw) => {
          sw.addEventListener("click", () => {
            ann.color = sw.dataset.color;
            updateMarkStyles(ann);
            saveAnnotations();
            pop.querySelectorAll(".ann-swatch").forEach((b) => b.classList.toggle("active", b === sw));
          });
        });

        if (editing) {
          const ta = pop.querySelector(".ann-textarea");
          ta.value = ann.note || "";
          bindVoiceControls(pop, ta);
          ta.focus();
          const saveEdit = () => {
            ann.note = ta.value.trim();
            updateMarkStyles(ann);
            saveAnnotations();
            showToast("Updated note");
            closeMenus();
          };
          pop.querySelector(".save-edit-btn").addEventListener("click", saveEdit);
          pop.querySelector(".cancel-edit-btn").addEventListener("click", () => renderView(false));
          ta.addEventListener("keydown", (ev) => {
            if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") {
              ev.preventDefault();
              saveEdit();
            } else if (ev.key === "Escape") {
              closeMenus();
            }
          });
        } else {
          const noteBox = pop.querySelector(".ann-pop-note");
          noteBox.textContent = ann.note || "Highlight only (click Edit to attach a comment).";
          if (!ann.note) noteBox.style.color = "#64748b";
          pop.querySelector(".edit-btn").addEventListener("click", () => renderView(true));
          pop.querySelector(".del-btn").addEventListener("click", () => {
            unwrapMarks(ann.id);
            annotations = annotations.filter((a) => a.id !== ann.id);
            saveAnnotations();
            showToast("Annotation removed");
            closeMenus();
          });
          pop.querySelector(".copy-md-btn").addEventListener("click", async () => {
            const txt = (ann.paraNum ? "[" + paraLabel + "] " : "") + '"' + ann.quote + '"' + (ann.note ? " — " + ann.note : "");
            if (await copyText(txt)) showToast("Copied annotation");
          });
        }
        clampPosition(pop, x, y);
      }

      document.body.appendChild(pop);
      activePopover = pop;
      renderView(Boolean(startInEdit));
    }

      // ---- Free-Edit Mode, Paragraph Insertion, Splits, & Multi-Paragraph Editor ----
      function getVisibleParagraphs() {
        return Array.from(
          main.querySelectorAll("p:not(.article-deck):not(.user-draft-hidden)")
        ).filter((p) => !p.closest(".multi-edit-card") && !p.closest(".widget-box") && !p.closest(".table-footnotes"));
      }

      function getOrigCleanText(origKey) {
        const html = ORIG_PARA_HTML.get(origKey);
        if (typeof html !== "string") return "";
        const tmp = document.createElement("div");
        tmp.innerHTML = html;
        return tmp.textContent.replace(/\s+/g, " ").trim();
      }

      function insertLineBreakAtCaret(container, p) {
        const sel = window.getSelection();
        if (!sel || !sel.rangeCount) return;
        const r = sel.getRangeAt(0);
        r.deleteContents();
        const br = document.createElement("br");
        r.insertNode(br);

        // If inserting right at the visual end of the block, add a trailing sentinel <br>
        // so the browser immediately moves the caret visibly onto the new blank line.
        const nextSig = br.nextSibling;
        const atEnd =
          !nextSig ||
          (nextSig.nodeType === Node.ELEMENT_NODE && nextSig.classList.contains("para-hover-tools")) ||
          (nextSig.nodeType === Node.TEXT_NODE && nextSig.nodeValue.length === 0);
        if (atEnd) {
          const pad = document.createElement("br");
          pad.dataset.trailBr = "1";
          br.parentNode.insertBefore(pad, br.nextSibling);
        }

        const nextRange = document.createRange();
        nextRange.setStartAfter(br);
        nextRange.collapse(true);
        sel.removeAllRanges();
        sel.addRange(nextRange);

        if (p) {
          p.dataset.freeEdited = "1";
          if (p.dataset.origKey) p.classList.add("user-draft-changed");
          scheduleDraftSave();
        }
      }

      function getTextWithBreaks(root) {
        let out = "";
        function walk(node) {
          if (node.nodeType === Node.TEXT_NODE) {
            if (!isIgnoredTextNode(node)) {
              out += node.nodeValue.replace(/[ \t\r]+/g, " ");
            }
            return;
          }
          if (node.nodeType !== Node.ELEMENT_NODE) return;
          if (
            node.classList.contains("para-num") ||
            node.classList.contains("para-hover-tools") ||
            node.classList.contains("section-hover-tools") ||
            node.classList.contains("multi-edit-card") ||
            node.classList.contains("user-draft-hidden") ||
            node.classList.contains("copy-btn") ||
            node.tagName === "SCRIPT" ||
            node.tagName === "STYLE" ||
            node.tagName === "SVG" ||
            node.tagName === "BUTTON"
          ) {
            return;
          }
          if (node.tagName === "BR") {
            if (node.dataset && node.dataset.trailBr === "1") return;
            out += "\n";
            return;
          }
          const isBlockChild = node !== root && (node.tagName === "DIV" || node.tagName === "P");
          if (isBlockChild && out.length > 0 && !out.endsWith("\n")) out += "\n";
          Array.from(node.childNodes).forEach(walk);
        }
        walk(root);
        return out
          .split("\n")
          .map((line) => line.replace(/[ \t]+/g, " ").trim())
          .join("\n")
          .replace(/^\n+|\n+$/g, "");
      }

      function escapeHtmlStr(str) {
        return String(str || "")
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;");
      }

      function isSafeHref(href) {
        const s = String(href || "").trim();
        if (!s) return false;
        if (/^(?:https?:\/\/|mailto:|#|\/|\.\.?\/)/i.test(s)) return true;
        return false;
      }

      function sanitizeInlineHtml(root) {
        function walk(node) {
          if (node.nodeType === Node.TEXT_NODE) {
            if (isIgnoredTextNode(node)) return "";
            return escapeHtmlStr(node.nodeValue.replace(/\r/g, ""));
          }
          if (node.nodeType !== Node.ELEMENT_NODE) return "";
          if (
            node.classList.contains("para-num") ||
            node.classList.contains("para-hover-tools") ||
            node.classList.contains("section-hover-tools") ||
            node.classList.contains("multi-edit-card") ||
            node.classList.contains("user-draft-hidden") ||
            node.classList.contains("copy-btn") ||
            node.tagName === "SCRIPT" ||
            node.tagName === "STYLE" ||
            node.tagName === "SVG" ||
            node.tagName === "BUTTON"
          ) {
            return "";
          }
          if (node.tagName === "BR") {
            if (node.dataset && node.dataset.trailBr === "1") return "";
            return "<br>";
          }
          const tag = node.tagName.toLowerCase();
          let inner = Array.from(node.childNodes).map(walk).join("");
          if (node !== root && (tag === "div" || tag === "p")) {
            return inner ? "<br>" + inner : "";
          }
          if (!inner) return "";
          if (tag === "strong" || tag === "b") return "<strong>" + inner + "</strong>";
          if (tag === "em" || tag === "i") return "<em>" + inner + "</em>";
          if (tag === "u") return "<u>" + inner + "</u>";
          if (tag === "s" || tag === "strike" || tag === "del") return "<s>" + inner + "</s>";
          if (tag === "code") return "<code>" + inner + "</code>";
          if (tag === "mark") {
            if (node.classList.contains("fmt-hl")) return '<mark class="fmt-hl">' + inner + "</mark>";
            return inner;
          }
          if (tag === "a") {
            const href = node.getAttribute("href") || "";
            if (isSafeHref(href)) {
              return '<a href="' + escapeHtmlStr(href.trim()) + '" target="_blank" rel="noopener noreferrer">' + inner + "</a>";
            }
            return inner;
          }
          if (tag === "span" && node.style) {
            const fw = node.style.fontWeight;
            const fs = node.style.fontStyle;
            const td = (node.style.textDecoration || node.style.textDecorationLine || "").toLowerCase();
            if (fw === "bold" || fw === "700" || Number(fw) >= 600) inner = "<strong>" + inner + "</strong>";
            if (fs === "italic") inner = "<em>" + inner + "</em>";
            if (td.includes("underline")) inner = "<u>" + inner + "</u>";
            if (td.includes("line-through")) inner = "<s>" + inner + "</s>";
          }
          return inner;
        }
        return Array.from(root.childNodes)
          .map(walk)
          .join("")
          .replace(/^(?:<br>|\s)+|(?:<br>|\s)+$/g, "");
      }

      function sanitizeHtmlString(rawHtml) {
        if (!rawHtml) return "";
        const tmp = document.createElement("div");
        tmp.innerHTML = String(rawHtml);
        return sanitizeInlineHtml(tmp);
      }

      function htmlToMarkdown(html) {
        const tmp = document.createElement("div");
        tmp.innerHTML = sanitizeHtmlString(html);
        function walk(node) {
          if (node.nodeType === Node.TEXT_NODE) return node.nodeValue;
          if (node.nodeType !== Node.ELEMENT_NODE) return "";
          const tag = node.tagName.toLowerCase();
          if (tag === "br") return "\n";
          const inner = Array.from(node.childNodes).map(walk).join("");
          if (!inner) return "";
          if (tag === "strong" || tag === "b") return "**" + inner + "**";
          if (tag === "em" || tag === "i") return "*" + inner + "*";
          if (tag === "code") return "`" + inner + "`";
          if (tag === "s" || tag === "del" || tag === "strike") return "~~" + inner + "~~";
          if (tag === "u") return "<u>" + inner + "</u>";
          if (tag === "mark") return "==" + inner + "==";
          if (tag === "a") {
            const href = node.getAttribute("href") || "";
            return href ? "[" + inner + "](" + href + ")" : inner;
          }
          return inner;
        }
        return Array.from(tmp.childNodes).map(walk).join("").replace(/[ \t]+/g, " ").trim();
      }

      function getOrigSanitizedHtml(origKey) {
        const html = ORIG_PARA_HTML.get(origKey);
        return typeof html === "string" ? sanitizeHtmlString(html) : "";
      }

      function getParagraphVisibleText(p) {
        return getTextWithBreaks(p);
      }

      function syncEmptyAttr(p) {
        if (!p || !p.classList || !p.classList.contains("numbered-para")) return;
        const empty = getParagraphVisibleText(p).length === 0;
        if (empty) p.dataset.empty = "1";
        else delete p.dataset.empty;
      }

      function ensureEditableSlot(p) {
        if (!p) return null;
        const badge = p.querySelector(":scope > .para-num");
        const tools = p.querySelector(":scope > .para-hover-tools, :scope > .section-hover-tools");
        const hasText = getCleanTextNodes(p).some((n) => n.nodeValue.length > 0);
        const hasBr = Array.from(p.childNodes).some((ch) => ch.nodeType === Node.ELEMENT_NODE && ch.tagName === "BR");
        if (!hasText && !hasBr) {
          const br = document.createElement("br");
          br.dataset.trailBr = "1";
          if (tools) p.insertBefore(br, tools);
          else if (badge && badge.nextSibling) p.insertBefore(br, badge.nextSibling);
          else p.appendChild(br);
          return br;
        }
        return null;
      }

      function setElementFormattedHtml(el, html) {
        const badge = el.querySelector(":scope > .para-num");
        const tools = el.querySelector(":scope > .para-hover-tools, :scope > .section-hover-tools");
        Array.from(el.childNodes).forEach((ch) => {
          if (ch !== badge && ch !== tools) el.removeChild(ch);
        });
        const cleanHtml = sanitizeHtmlString(html);
        const tpl = document.createElement("template");
        tpl.innerHTML = cleanHtml;
        if (!tpl.content.childNodes.length) {
          const br = document.createElement("br");
          br.dataset.trailBr = "1";
          tpl.content.appendChild(br);
        }
        if (tools) el.insertBefore(tpl.content, tools);
        else el.appendChild(tpl.content);
        if (el.classList && el.classList.contains("numbered-para")) {
          syncEmptyAttr(el);
        } else if (el.tagName === "H2") {
          if (getParagraphVisibleText(el).length === 0) el.dataset.empty = "1";
          else delete el.dataset.empty;
        }
      }

      function setParagraphPlainText(p, text) {
        const badge = p.querySelector(":scope > .para-num");
        const tools = p.querySelector(":scope > .para-hover-tools, :scope > .section-hover-tools");
        Array.from(p.childNodes).forEach((ch) => {
          if (ch !== badge && ch !== tools) p.removeChild(ch);
        });
        const clean = String(text || "");
        const lines = clean.split("\n");
        const frag = document.createDocumentFragment();
        let addedAny = false;
        lines.forEach((line, idx) => {
          if (idx > 0) {
            frag.appendChild(document.createElement("br"));
            addedAny = true;
          }
          if (line.length > 0) {
            frag.appendChild(document.createTextNode(line));
            addedAny = true;
          }
        });
        if (!addedAny) {
          const br = document.createElement("br");
          br.dataset.trailBr = "1";
          frag.appendChild(br);
        }
        if (tools) p.insertBefore(frag, tools);
        else p.appendChild(frag);
        if (p.classList && p.classList.contains("numbered-para")) {
          syncEmptyAttr(p);
        } else if (p.tagName === "H2") {
          if (getParagraphVisibleText(p).length === 0) p.dataset.empty = "1";
          else delete p.dataset.empty;
        }
      }

      function ensureParaHoverTools(p) {
        if (p.querySelector(":scope > .para-hover-tools")) return;
        const tools = document.createElement("span");
        tools.className = "para-hover-tools";
        tools.contentEditable = "false";
        tools.innerHTML =
          '<button type="button" class="para-tool-btn add-below-btn" title="Add paragraph below">+ Para</button>' +
          '<button type="button" class="para-tool-btn add-sec-btn" title="Insert new section below">+ Section</button>' +
          '<button type="button" class="para-tool-btn danger del-para-btn" title="Delete entire paragraph">Delete</button>';
        tools.querySelector(".add-below-btn").addEventListener("click", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          insertNewParagraphNear(p, "after", true);
        });
        tools.querySelector(".add-sec-btn").addEventListener("click", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          insertNewSectionNear(p, "after", true);
        });
        tools.querySelector(".del-para-btn").addEventListener("click", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          deleteParagraph(p);
        });
        p.appendChild(tools);
      }

      function ensureSectionHoverTools(h) {
        if (!h || h.querySelector(":scope > .section-hover-tools")) return;
        const isUserSec = h.dataset.userSection === "1";
        const tools = document.createElement("span");
        tools.className = "section-hover-tools";
        tools.contentEditable = "false";
        tools.innerHTML =
          '<button type="button" class="para-tool-btn add-sec-before-btn" title="Insert new section above this heading">+ Sec above</button>' +
          '<button type="button" class="para-tool-btn add-para-sec-btn" title="Insert paragraph under this heading">+ Para</button>' +
          '<button type="button" class="para-tool-btn add-sec-after-btn" title="Insert new section below this heading">+ Sec below</button>' +
          (isUserSec ? '<button type="button" class="para-tool-btn danger del-sec-btn" title="Delete added section">Delete</button>' : "");
        tools.querySelector(".add-sec-before-btn").addEventListener("click", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          insertNewSectionNear(h, "before", true);
        });
        tools.querySelector(".add-para-sec-btn").addEventListener("click", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          insertNewParagraphNear(h, "after", true);
        });
        tools.querySelector(".add-sec-after-btn").addEventListener("click", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          insertNewSectionNear(h, "after", true);
        });
        const delBtn = tools.querySelector(".del-sec-btn");
        if (delBtn) {
          delBtn.addEventListener("click", (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            deleteAddedSection(h);
          });
        }
        h.appendChild(tools);
      }

      function createInsertSlot(targetEl, position, extraClass) {
        const slot = document.createElement("div");
        slot.className = "edit-insert-slot" + (extraClass ? " " + extraClass : "");
        slot.contentEditable = "false";
        slot.innerHTML =
          '<button type="button" class="slot-btn slot-sec-btn" title="Insert new section here">+ Add section here</button>' +
          '<button type="button" class="slot-btn slot-para-btn" title="Insert new paragraph here">+ Add para</button>';
        slot.querySelector(".slot-sec-btn").addEventListener("click", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          insertNewSectionNear(targetEl, position, true);
        });
        slot.querySelector(".slot-para-btn").addEventListener("click", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          insertNewParagraphNear(targetEl, position, true);
        });
        return slot;
      }

      function rebuildInsertSlots() {
        main.querySelectorAll(".edit-insert-slot").forEach((el) => el.remove());
        if (!freeEditMode) return;
        const firstVis = Array.from(main.children).find(
          (el) => !el.classList.contains("user-draft-hidden") && !el.classList.contains("edit-insert-slot")
        );
        if (firstVis) {
          main.insertBefore(createInsertSlot(firstVis, "before", "slot-top"), firstVis);
        }
        Array.from(main.querySelectorAll(":scope > h2[id]")).forEach((h) => {
          if (h === firstVis) return;
          main.insertBefore(createInsertSlot(h, "before", ""), h);
        });
        const lastPara = getVisibleParagraphs().slice(-1)[0];
        if (lastPara) {
          main.appendChild(createInsertSlot(lastPara, "after", "slot-bottom"));
        }
      }

      function rebuildTocList() {
        const tocList = document.querySelector(".toc-list");
        if (!tocList) return;
        tocList.innerHTML = "";
        Array.from(main.querySelectorAll("h2[id]")).forEach((h) => {
          const li = document.createElement("li");
          const a = document.createElement("a");
          a.href = "#" + h.id;
          a.textContent = getParagraphVisibleText(h) || "Untitled section";
          li.appendChild(a);
          tocList.appendChild(li);
        });
      }

      function describeAnchor(targetEl) {
        if (!targetEl) return { anchorType: "orig", anchorKey: "orig-1", splitIndex: 0 };
        if (targetEl.tagName === "H2" && targetEl.id) {
          return {
            anchorType: targetEl.dataset.userSection === "1" ? "section" : "heading",
            anchorKey: targetEl.id,
            splitIndex: 0,
          };
        }
        if (targetEl.dataset && targetEl.dataset.origKey) {
          return { anchorType: "orig", anchorKey: targetEl.dataset.origKey, splitIndex: 0 };
        }
        if (targetEl.dataset && targetEl.dataset.splitOf) {
          const group = Array.from(
            main.querySelectorAll('p.user-split-para[data-split-of="' + targetEl.dataset.splitOf + '"]')
          );
          return {
            anchorType: "orig-split",
            anchorKey: targetEl.dataset.splitOf,
            splitIndex: Math.max(0, group.indexOf(targetEl)),
          };
        }
        if (targetEl.dataset && targetEl.dataset.insertId) {
          return { anchorType: "insert", anchorKey: targetEl.dataset.insertId, splitIndex: 0 };
        }
        return { anchorType: "orig", anchorKey: getAnchorOrigKey(targetEl), splitIndex: 0 };
      }

      function resolveAnchorNode(anchorType, anchorKey, splitIndex) {
        if (anchorType === "heading" || anchorType === "section") {
          return anchorKey ? document.getElementById(anchorKey) : null;
        }
        if (anchorType === "orig-split") {
          const splits = Array.from(main.querySelectorAll('p.user-split-para[data-split-of="' + anchorKey + '"]'));
          if (splits.length) return splits[Math.min(Math.max(0, Number(splitIndex || 0)), splits.length - 1)];
          return main.querySelector('p[data-orig-key="' + anchorKey + '"]');
        }
        if (anchorType === "insert") {
          return main.querySelector('p.user-inserted-para[data-insert-id="' + anchorKey + '"]');
        }
        return main.querySelector('p[data-orig-key="' + anchorKey + '"]');
      }

      function createAddedSection(text, html, meta) {
        const h = document.createElement("h2");
        const secId = (meta && meta.id) || "user-sec-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6);
        h.id = secId;
        h.className = "user-draft-added user-added-section";
        h.dataset.userSection = "1";
        h.dataset.anchorType = (meta && meta.anchorType) || "orig";
        h.dataset.anchorKey = (meta && meta.anchorKey) || "orig-1";
        h.dataset.splitIndex = String((meta && meta.splitIndex) || 0);
        h.dataset.insertPos = (meta && meta.position) || "after";
        if (typeof html === "string" && html.trim()) {
          setElementFormattedHtml(h, html);
        } else {
          setParagraphPlainText(h, text || "");
        }
        ensureSectionHoverTools(h);
        if (freeEditMode) {
          h.contentEditable = "true";
          h.spellcheck = true;
        }
        return h;
      }

      function insertNewSectionNear(targetEl, position, focusNow) {
        const prevDraftSnap = JSON.parse(JSON.stringify(draftState));
        const pos = position === "before" ? "before" : "after";
        const anchor = describeAnchor(targetEl);
        const h = createAddedSection("", "", {
          anchorType: anchor.anchorType,
          anchorKey: anchor.anchorKey,
          splitIndex: anchor.splitIndex,
          position: pos,
        });
        if (targetEl && targetEl.parentNode === main) {
          if (pos === "before") main.insertBefore(h, targetEl);
          else main.insertBefore(h, targetEl.nextSibling);
        } else if (targetEl && targetEl.parentNode) {
          const topBlock = targetEl.closest ? targetEl.closest(".article-main > *") : null;
          if (topBlock && topBlock.parentNode === main) {
            if (pos === "before") main.insertBefore(h, topBlock);
            else main.insertBefore(h, topBlock.nextSibling);
          } else {
            main.appendChild(h);
          }
        } else {
          main.appendChild(h);
        }

        // Also place a starter editable paragraph directly beneath the new section heading
        const insId = "ins-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6);
        const bodyP = createAddedParagraph("", {
          insertId: insId,
          anchorType: "section",
          anchorKey: h.id,
          position: "after",
        });
        main.insertBefore(bodyP, h.nextSibling);

        if (focusNow && !freeEditMode) {
          setFreeEditMode(true);
        } else {
          refreshParagraphChrome();
        }
        rebuildTocList();
        ensureSectionHoverTools(h);
        ensureEditableSlot(h);
        ensureEditableSlot(bodyP);

        if (focusNow) {
          h.contentEditable = "true";
          h.spellcheck = true;
          lastFocusedEditable = null;
          lastFocusedHeading = h;
          const focusNewSec = () => {
            if (!document.contains(h)) return;
            h.focus();
            placeCaretAtStart(h);
          };
          focusNewSec();
          requestAnimationFrame(focusNewSec);
          setTimeout(focusNewSec, 25);
          try {
            h.scrollIntoView({ behavior: "smooth", block: "center" });
          } catch (_) {}
        }
        captureDraftFromDom();
        showToast("Added new section \u2014 type heading, press Enter for body", {
          label: "Undo",
          onClick: () => {
            restoreDraftSnapshot(prevDraftSnap);
            showToast("Undid new section");
          },
        });
        return h;
      }

      function deleteAddedSection(h2El) {
        if (!h2El || h2El.dataset.userSection !== "1") {
          showToast("Built-in section headings can be edited, not deleted");
          return;
        }
        const prevDraftSnap = JSON.parse(JSON.stringify(draftState));
        const secId = h2El.id;
        // If the immediately following starter paragraph belongs to this section and is empty, remove it cleanly too
        const nextEl = h2El.nextElementSibling;
        if (
          nextEl &&
          nextEl.classList.contains("user-inserted-para") &&
          nextEl.dataset.anchorType === "section" &&
          nextEl.dataset.anchorKey === secId &&
          getParagraphVisibleText(nextEl).length === 0
        ) {
          nextEl.remove();
        }
        // Re-anchor any non-empty paragraphs that were anchored to this deleted section onto the preceding visible block
        let prevEl = h2El.previousElementSibling;
        while (prevEl && (prevEl.classList.contains("edit-insert-slot") || prevEl.classList.contains("user-draft-hidden"))) {
          prevEl = prevEl.previousElementSibling;
        }
        const prevAnchor = describeAnchor(prevEl);
        main.querySelectorAll('p.user-inserted-para[data-anchor-type="section"][data-anchor-key="' + secId + '"]').forEach((ip) => {
          ip.dataset.anchorType = prevAnchor.anchorType;
          ip.dataset.anchorKey = prevAnchor.anchorKey;
          ip.dataset.insertPos = "after";
        });
        h2El.remove();
        if (lastFocusedHeading === h2El) lastFocusedHeading = null;
        refreshParagraphChrome();
        rebuildTocList();
        captureDraftFromDom();
        showToast("Deleted added section", {
          label: "Undo",
          onClick: () => {
            restoreDraftSnapshot(prevDraftSnap);
            showToast("Restored section");
          },
        });
      }

      function createAddedParagraph(text, meta) {
        const np = document.createElement("p");
        np.className = "numbered-para user-draft-added";
        if (meta && meta.splitOf) {
          np.classList.add("user-split-para");
          np.dataset.splitOf = meta.splitOf;
        }
        if (meta && meta.insertId) {
          np.classList.add("user-inserted-para");
          np.dataset.insertId = meta.insertId;
          np.dataset.anchorType = (meta && meta.anchorType) || "orig";
          np.dataset.anchorKey = meta.anchorKey || "";
          np.dataset.insertPos = meta.position || "after";
        }
        if (meta && typeof meta.html === "string" && meta.html.trim()) {
          setElementFormattedHtml(np, meta.html);
        } else {
          setParagraphPlainText(np, text || "");
        }
        if (freeEditMode) np.contentEditable = "true";
        return np;
      }

      function getAnchorOrigKey(p) {
        if (!p || !p.dataset) return "orig-1";
        if (p.dataset.origKey) return p.dataset.origKey;
        if (p.dataset.splitOf) return p.dataset.splitOf;
        if (p.dataset.anchorKey && (!p.dataset.anchorType || p.dataset.anchorType === "orig")) return p.dataset.anchorKey;
        let cur = p.previousElementSibling;
        while (cur) {
          if (cur.dataset && (cur.dataset.origKey || cur.dataset.splitOf)) {
            return cur.dataset.origKey || cur.dataset.splitOf;
          }
          cur = cur.previousElementSibling;
        }
        return "orig-1";
      }

      function insertNewParagraphNear(targetEl, position, focusNow) {
        let np;
        if (targetEl && targetEl.tagName === "H2" && targetEl.id) {
          const insId = "ins-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6);
          np = createAddedParagraph("", {
            insertId: insId,
            anchorType: targetEl.dataset.userSection === "1" ? "section" : "heading",
            anchorKey: targetEl.id,
            position: position || "after",
          });
          if (position === "before") targetEl.parentNode.insertBefore(np, targetEl);
          else targetEl.parentNode.insertBefore(np, targetEl.nextSibling);
        } else if (targetEl && targetEl.classList && targetEl.classList.contains("user-inserted-para")) {
          const insId = "ins-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6);
          np = createAddedParagraph("", {
            insertId: insId,
            anchorType: targetEl.dataset.anchorType || "orig",
            anchorKey: targetEl.dataset.anchorKey || "orig-1",
            position: position === "before" && targetEl.dataset.insertPos === "before" ? "before" : "after",
          });
          if (position === "before") targetEl.parentNode.insertBefore(np, targetEl);
          else targetEl.parentNode.insertBefore(np, targetEl.nextSibling);
        } else {
          const anchorKey = getAnchorOrigKey(targetEl);
          if (
            (position === "after" && (targetEl.dataset.origKey || targetEl.dataset.splitOf)) ||
            (position === "before" && targetEl.dataset.splitOf)
          ) {
            np = createAddedParagraph("", { splitOf: anchorKey });
            if (position === "before") targetEl.parentNode.insertBefore(np, targetEl);
            else targetEl.parentNode.insertBefore(np, targetEl.nextSibling);
          } else {
            const insId = "ins-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6);
            np = createAddedParagraph("", { insertId: insId, anchorType: "orig", anchorKey, position });
            if (position === "before") {
              targetEl.parentNode.insertBefore(np, targetEl);
            } else {
              targetEl.parentNode.insertBefore(np, targetEl.nextSibling);
            }
          }
        }
        if (focusNow && !freeEditMode) {
          setFreeEditMode(true);
        } else {
          refreshParagraphChrome();
        }
        ensureEditableSlot(np);
        syncEmptyAttr(np);
        if (focusNow) {
          np.contentEditable = "true";
          np.spellcheck = true;
          lastFocusedEditable = np;
          lastFocusedHeading = null;
          const focusNew = () => {
            if (!document.contains(np)) return;
            np.focus();
            placeCaretAtStart(np);
          };
          focusNew();
          requestAnimationFrame(focusNew);
          setTimeout(focusNew, 20);
          try {
            np.scrollIntoView({ behavior: "smooth", block: "nearest" });
          } catch (_) {}
        }
        scheduleDraftSave();
        showToast("Added " + (np.dataset.para ? "\u00b6" + np.dataset.para : "new paragraph") + " \u2014 start typing");
        return np;
      }

      function restoreDraftSnapshot(snap) {
        draftState = JSON.parse(JSON.stringify(snap));
        applyDraftToDom();
        try {
          window.localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(draftState));
        } catch (_) {}
        restoreBatch(annotations);
        updateCounts();
        renderDrawerList();
        if (draftSyncEndpoint) pushDraftToSync("PUT");
      }

      function restoreDeletedParagraph(origKey) {
        const p = main.querySelector('p[data-orig-key="' + origKey + '"]');
        if (!p) return;
        p.classList.remove("user-draft-hidden", "user-draft-changed");
        const origHtml = ORIG_PARA_HTML.get(origKey);
        if (typeof origHtml === "string") p.innerHTML = origHtml;
        if (draftState.blocks) delete draftState.blocks[origKey];
        refreshParagraphChrome();
        restoreBatch(annotations);
        captureDraftFromDom();
        showToast("Restored paragraph");
      }

      function deleteParagraphs(targetParas) {
        const list = Array.from(new Set((targetParas || []).filter((p) => p && main.contains(p))));
        if (!list.length) return;
        const visBefore = getVisibleParagraphs();
        const firstIdx = visBefore.indexOf(list[0]);
        const delSet = new Set(list);
        const prevDraftSnap = JSON.parse(JSON.stringify(draftState));
        const firstNum = list[0].dataset.para || "";

        list.forEach((p) => {
          if (p.dataset.origKey) {
            const key = p.dataset.origKey;
            const survivingSplits = Array.from(
              main.querySelectorAll('p.user-split-para[data-split-of="' + key + '"]')
            ).filter((sp) => !delSet.has(sp));
            if (survivingSplits.length > 0) {
              const promoted = survivingSplits[0];
              setParagraphPlainText(p, getParagraphVisibleText(promoted));
              p.dataset.freeEdited = "1";
              p.classList.add("user-draft-changed");
              promoted.remove();
            } else {
              p.classList.add("user-draft-hidden");
              p.contentEditable = "false";
              draftState.blocks[key] = {
                origKey: key,
                paraNum: Number(p.dataset.para || 0),
                originalText: getOrigCleanText(key),
                deleted: true,
              };
            }
          } else {
            p.remove();
          }
        });

        refreshParagraphChrome();
        captureDraftFromDom();

        if (freeEditMode) {
          const visAfter = getVisibleParagraphs();
          const focusTarget = visAfter[Math.max(0, Math.min(firstIdx - 1, visAfter.length - 1))] || visAfter[0];
          if (focusTarget) {
            focusTarget.focus();
            placeCaretAtEnd(focusTarget);
            lastFocusedEditable = focusTarget;
          }
        }

        const label =
          list.length === 1
            ? "Deleted " + (firstNum ? "\u00b6" + firstNum : "paragraph")
            : "Deleted " + list.length + " paragraphs";
        showToast(label, {
          label: "Undo",
          onClick: () => {
            restoreDraftSnapshot(prevDraftSnap);
            showToast("Restored deleted paragraph" + (list.length === 1 ? "" : "s"));
          },
        });
      }

      function deleteParagraph(p) {
        if (p) deleteParagraphs([p]);
      }

      function placeCaretAtStart(p) {
        try {
          ensureEditableSlot(p);
          const nodes = getCleanTextNodes(p);
          const r = document.createRange();
          if (nodes.length) {
            r.setStart(nodes[0], 0);
          } else {
            const br = Array.from(p.childNodes).find((ch) => ch.nodeType === Node.ELEMENT_NODE && ch.tagName === "BR");
            if (br) {
              r.setStartBefore(br);
            } else {
              const badge = p.querySelector(":scope > .para-num");
              if (badge && badge.nextSibling) r.setStartBefore(badge.nextSibling);
              else r.selectNodeContents(p);
            }
          }
          r.collapse(true);
          const s = window.getSelection();
          s.removeAllRanges();
          s.addRange(r);
        } catch (_) {}
      }

      function placeCaretAtEnd(p) {
        try {
          const nodes = getCleanTextNodes(p);
          const r = document.createRange();
          if (nodes.length) {
            const last = nodes[nodes.length - 1];
            r.setStart(last, last.nodeValue.length);
          } else {
            r.selectNodeContents(p);
          }
          r.collapse(true);
          const s = window.getSelection();
          s.removeAllRanges();
          s.addRange(r);
        } catch (_) {}
      }

      function refreshParagraphChrome() {
        const paras = renumberParagraphs();
        paras.forEach((p) => {
          ensureParaHoverTools(p);
          syncEmptyAttr(p);
          if (freeEditMode) {
            p.contentEditable = "true";
            ensureEditableSlot(p);
          } else if (!p.querySelector(".user-inline-edit.is-editing")) {
            p.removeAttribute("contenteditable");
          }
        });
        Array.from(main.querySelectorAll("h2[id]")).forEach((h) => {
          ensureSectionHoverTools(h);
          if (freeEditMode) {
            h.contentEditable = "true";
            h.spellcheck = true;
          } else {
            h.removeAttribute("contenteditable");
          }
        });
        rebuildInsertSlots();
        reindexAnnotationBlocks();
      }

      const heroTitleEl = document.querySelector(".editorial-hero h1") || main.querySelector("h1");
      const heroSubtitleEl = document.querySelector(".editorial-hero .article-deck") || main.querySelector(".article-deck");
      const ORIG_HERO_META = {
        titleHtml: heroTitleEl ? heroTitleEl.innerHTML : "",
        titleSanitized: heroTitleEl ? sanitizeInlineHtml(heroTitleEl) : "",
        titleText: heroTitleEl ? getParagraphVisibleText(heroTitleEl) : "",
        subtitleHtml: heroSubtitleEl ? heroSubtitleEl.innerHTML : "",
        subtitleSanitized: heroSubtitleEl ? sanitizeInlineHtml(heroSubtitleEl) : "",
        subtitleText: heroSubtitleEl ? getParagraphVisibleText(heroSubtitleEl) : "",
      };
      const ORIG_HEADING_TEXT = new Map();
      const ORIG_HEADING_HTML = new Map();
      Array.from(main.querySelectorAll("h2[id]")).forEach((h) => {
        ORIG_HEADING_TEXT.set(h.id, getParagraphVisibleText(h));
        ORIG_HEADING_HTML.set(h.id, sanitizeInlineHtml(h));
      });

      function syncTocHeading(id, txt) {
        if (!id) return;
        const link = document.querySelector('.toc-list a[href="#' + id + '"]');
        if (link) link.textContent = txt || "Untitled section";
      }

      function getFreeEditableHeadings() {
        const list = Array.from(main.querySelectorAll("h1, h2"));
        if (heroTitleEl && !list.includes(heroTitleEl)) list.unshift(heroTitleEl);
        if (heroSubtitleEl && !list.includes(heroSubtitleEl)) list.push(heroSubtitleEl);
        return list;
      }

      function setFreeEditMode(on) {
        freeEditMode = Boolean(on);
        try {
          window.localStorage.setItem(EDIT_MODE_KEY, freeEditMode ? "1" : "0");
        } catch (_) {}
        document.body.classList.toggle("free-edit-mode", freeEditMode);
        if (editModeBtn) {
          editModeBtn.classList.toggle("active", freeEditMode);
          editModeBtn.textContent = freeEditMode ? "Edit Page: On" : "Edit Page";
        }
        const drawerEditBtn = drawer && drawer.querySelector ? drawer.querySelector(".drawer-edit-page-btn") : null;
        if (drawerEditBtn) {
          drawerEditBtn.classList.toggle("primary", freeEditMode);
          drawerEditBtn.textContent = freeEditMode ? "Edit Page: On" : "Edit Page";
        }
        if (freeEditMode) {
          closeMenus();
          cancelActiveInlineEdit();
        } else if (typeof hideFormatToolbar === "function") {
          hideFormatToolbar();
        }
        const paras = renumberParagraphs();
        paras.forEach((p) => {
          ensureParaHoverTools(p);
          syncEmptyAttr(p);
          if (freeEditMode) {
            p.contentEditable = "true";
            p.spellcheck = true;
            ensureEditableSlot(p);
          } else {
            p.removeAttribute("contenteditable");
          }
        });
        getFreeEditableHeadings().forEach((h) => {
          if (h.tagName === "H2") ensureSectionHoverTools(h);
          if (freeEditMode) {
            h.contentEditable = "true";
            h.spellcheck = true;
          } else {
            h.removeAttribute("contenteditable");
          }
        });
        rebuildInsertSlots();
        if (!freeEditMode) {
          captureDraftFromDom();
        }
      }

      function captureDraftFromDom() {
        const nextMeta = {};
        if (heroTitleEl) {
          const curTitle = getParagraphVisibleText(heroTitleEl);
          const curTitleHtml = sanitizeInlineHtml(heroTitleEl);
          if (curTitle && (curTitle !== ORIG_HERO_META.titleText || curTitleHtml !== ORIG_HERO_META.titleSanitized)) {
            nextMeta.title = curTitle;
            if (curTitleHtml && curTitleHtml !== escapeHtmlStr(curTitle)) nextMeta.titleHtml = curTitleHtml;
            nextMeta.originalTitle = ORIG_HERO_META.titleText;
            heroTitleEl.classList.add("user-draft-changed");
          } else {
            heroTitleEl.classList.remove("user-draft-changed");
          }
        }
        if (heroSubtitleEl) {
          const curSub = getParagraphVisibleText(heroSubtitleEl);
          const curSubHtml = sanitizeInlineHtml(heroSubtitleEl);
          if (curSub && (curSub !== ORIG_HERO_META.subtitleText || curSubHtml !== ORIG_HERO_META.subtitleSanitized)) {
            nextMeta.subtitle = curSub;
            if (curSubHtml && curSubHtml !== escapeHtmlStr(curSub)) nextMeta.subtitleHtml = curSubHtml;
            nextMeta.originalSubtitle = ORIG_HERO_META.subtitleText;
            heroSubtitleEl.classList.add("user-draft-changed");
          } else {
            heroSubtitleEl.classList.remove("user-draft-changed");
          }
        }

        const nextHeadings = {};
        Array.from(main.querySelectorAll("h2[id]:not(.user-added-section)")).forEach((h) => {
          const id = h.id;
          const origH = ORIG_HEADING_TEXT.get(id) || "";
          const origHtml = ORIG_HEADING_HTML.get(id) || "";
          const curH = getParagraphVisibleText(h);
          const curHtml = sanitizeInlineHtml(h);
          if (curH && (curH !== origH || curHtml !== origHtml)) {
            const rec = { text: curH, originalText: origH };
            if (curHtml && curHtml !== escapeHtmlStr(curH)) rec.html = curHtml;
            nextHeadings[id] = rec;
            h.classList.add("user-draft-changed");
            syncTocHeading(id, curH);
          } else {
            h.classList.remove("user-draft-changed");
            if (origH) syncTocHeading(id, origH);
          }
        });

        const nextSections = Array.from(main.querySelectorAll("h2.user-added-section")).map((h) => {
          const txt = getParagraphVisibleText(h);
          const html = sanitizeInlineHtml(h);
          const rec = {
            id: h.id,
            text: txt,
            anchorType: h.dataset.anchorType || "orig",
            anchorKey: h.dataset.anchorKey || "orig-1",
            splitIndex: Number(h.dataset.splitIndex || 0),
            position: h.dataset.insertPos || "after",
          };
          if (html && html !== escapeHtmlStr(txt)) rec.html = html;
          return rec;
        });

        const nextBlocks = {};
        const origParas = Array.from(main.querySelectorAll("p[data-orig-key]"));
        origParas.forEach((p) => {
          const key = p.dataset.origKey;
          const origTxt = getOrigCleanText(key);
          const origHtml = getOrigSanitizedHtml(key);
          const prevRec = draftState.blocks && draftState.blocks[key];
          if (p.classList.contains("user-draft-hidden")) {
            nextBlocks[key] = prevRec && (prevRec.deleted || prevRec.mergedInto)
              ? prevRec
              : { origKey: key, paraNum: Number(p.dataset.para || 0), originalText: origTxt, deleted: true };
            return;
          }
          // Collect any split paragraphs attached to this origKey
          const splits = Array.from(main.querySelectorAll('p.user-split-para[data-split-of="' + key + '"]'));
          const allEls = [p, ...splits].filter((el, i) => i === 0 || getParagraphVisibleText(el).length > 0);
          const allTexts = allEls.map((el) => getParagraphVisibleText(el));
          const allHtmls = allEls.map((el) => sanitizeInlineHtml(el));
          const curTxt = allTexts[0] || "";
          const curHtml = allHtmls[0] || "";
          const hasFormattingDiff = p.dataset.freeEdited === "1" && curHtml !== origHtml;
          const hasOnlyLegacyInlineSpan =
            splits.length === 0 &&
            !p.dataset.freeEdited &&
            p.querySelector(".user-inline-edit") !== null &&
            !(prevRec && prevRec.paragraphs);

          if (!hasOnlyLegacyInlineSpan && (allTexts.length > 1 || curTxt !== origTxt || hasFormattingDiff)) {
            p.classList.add("user-draft-changed");
            const rec = {
              origKey: key,
              paraNum: Number(p.dataset.para || 0),
              originalText: origTxt,
              paragraphs: allTexts,
            };
            if (allHtmls.some((hStr, i) => hStr && hStr !== escapeHtmlStr(allTexts[i]))) {
              rec.paragraphsHtml = allHtmls;
            }
            nextBlocks[key] = rec;
          } else {
            p.classList.remove("user-draft-changed");
          }
        });

        const nextInserts = Array.from(main.querySelectorAll("p.user-inserted-para")).map((ip) => {
          const txt = getParagraphVisibleText(ip);
          const html = sanitizeInlineHtml(ip);
          const rec = {
            id: ip.dataset.insertId,
            anchorType: ip.dataset.anchorType || "orig",
            anchorKey: ip.dataset.anchorKey || "orig-1",
            position: ip.dataset.insertPos || "after",
            text: txt,
          };
          if (html && html !== escapeHtmlStr(txt)) rec.html = html;
          return rec;
        }).filter((item) => item.text.length > 0 || item.anchorType === "section");

        const visibleTexts = getVisibleParagraphs().map((p) => getParagraphVisibleText(p));

        draftState = {
          version: 1,
          updatedAt: Date.now(),
          meta: nextMeta,
          headings: nextHeadings,
          sections: nextSections,
          blocks: nextBlocks,
          inserts: nextInserts,
          snapshotParagraphs: visibleTexts,
        };

        try {
          window.localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(draftState));
        } catch (_) {}
        updateCounts();
        renderDrawerList();
        if (draftSyncEndpoint) pushDraftToSync("PUT");
      }

      function scheduleDraftSave() {
        if (draftSaveTimer) clearTimeout(draftSaveTimer);
        draftSaveTimer = setTimeout(() => {
          draftSaveTimer = null;
          captureDraftFromDom();
        }, 400);
      }

      function applyDraftToDom() {
        // Restore edited title & subtitle if present in saved draft
        const meta = draftState.meta || {};
        if (heroTitleEl) {
          if (typeof meta.titleHtml === "string" && meta.titleHtml.trim()) {
            setElementFormattedHtml(heroTitleEl, meta.titleHtml);
            heroTitleEl.classList.add("user-draft-changed");
          } else if (typeof meta.title === "string" && meta.title.trim()) {
            setParagraphPlainText(heroTitleEl, meta.title);
            heroTitleEl.classList.add("user-draft-changed");
          } else if (typeof ORIG_HERO_META.titleHtml === "string") {
            heroTitleEl.innerHTML = ORIG_HERO_META.titleHtml;
            heroTitleEl.classList.remove("user-draft-changed");
          }
        }
        if (heroSubtitleEl) {
          if (typeof meta.subtitleHtml === "string" && meta.subtitleHtml.trim()) {
            setElementFormattedHtml(heroSubtitleEl, meta.subtitleHtml);
            heroSubtitleEl.classList.add("user-draft-changed");
          } else if (typeof meta.subtitle === "string" && meta.subtitle.trim()) {
            setParagraphPlainText(heroSubtitleEl, meta.subtitle);
            heroSubtitleEl.classList.add("user-draft-changed");
          } else if (typeof ORIG_HERO_META.subtitleHtml === "string") {
            heroSubtitleEl.innerHTML = ORIG_HERO_META.subtitleHtml;
            heroSubtitleEl.classList.remove("user-draft-changed");
          }
        }

        // Remove previous synthetic insert slots, sections, splits, and inserted paragraphs before re-applying cleanly
        main.querySelectorAll(".edit-insert-slot, h2.user-added-section, p.user-split-para, p.user-inserted-para").forEach((el) => el.remove());

        // Restore edited built-in section headings (h2)
        const hMap = draftState.headings || {};
        Array.from(main.querySelectorAll("h2[id]")).forEach((h) => {
          const rec = hMap[h.id];
          delete h.dataset.empty;
          if (rec && typeof rec.html === "string" && rec.html.trim()) {
            setElementFormattedHtml(h, rec.html);
            h.classList.add("user-draft-changed");
          } else if (rec && typeof rec.text === "string" && rec.text.trim()) {
            setParagraphPlainText(h, rec.text.trim());
            h.classList.add("user-draft-changed");
          } else if (ORIG_HEADING_HTML.has(h.id)) {
            setElementFormattedHtml(h, ORIG_HEADING_HTML.get(h.id));
            h.classList.remove("user-draft-changed");
          }
          ensureSectionHoverTools(h);
        });

        const normTxt = (s) => String(s || "").replace(/\s+/g, " ").trim();
        const bMap = draftState.blocks || {};
        const origParaList = Array.from(main.querySelectorAll("p[data-orig-key]"));
        origParaList.forEach((p) => {
          const k = p.dataset.origKey;
          if (!bMap[k] && (p.classList.contains("user-draft-hidden") || p.classList.contains("user-draft-changed"))) {
            p.classList.remove("user-draft-hidden", "user-draft-changed");
            delete p.dataset.freeEdited;
            const origHtml = ORIG_PARA_HTML.get(k);
            if (typeof origHtml === "string") p.innerHTML = origHtml;
          }
        });
        Object.keys(bMap).forEach((origKey) => {
          const rec = bMap[origKey];
          if (!rec) return;
          let p = main.querySelector('p[data-orig-key="' + origKey + '"]');
          const recOrig = normTxt(rec.originalText);
          // Guard against positional orig-N drift if HTML paragraphs above were added/removed
          if (recOrig && (!p || normTxt(getOrigCleanText(p.dataset.origKey)) !== recOrig)) {
            const byText = origParaList.find((cand) => normTxt(getOrigCleanText(cand.dataset.origKey)) === recOrig);
            if (byText) p = byText;
            else if (rec.deleted || rec.mergedInto) return;
          }
          if (!p) return;
          const targetKey = p.dataset.origKey || origKey;
          if (rec.deleted || rec.mergedInto) {
            p.classList.add("user-draft-hidden");
            return;
          }
          p.classList.remove("user-draft-hidden");
          const list = Array.isArray(rec.paragraphs) && rec.paragraphs.length ? rec.paragraphs : [rec.text || ""];
          const htmlList = Array.isArray(rec.paragraphsHtml) ? rec.paragraphsHtml : null;
          if (htmlList && typeof htmlList[0] === "string" && htmlList[0].trim()) {
            setElementFormattedHtml(p, htmlList[0]);
          } else {
            setParagraphPlainText(p, list[0] || "");
          }
          p.dataset.freeEdited = "1";
          p.classList.add("user-draft-changed");
          let cursor = p;
          for (let i = 1; i < list.length; i++) {
            const sp = createAddedParagraph(list[i], {
              splitOf: targetKey,
              html: htmlList && typeof htmlList[i] === "string" ? htmlList[i] : "",
            });
            cursor.parentNode.insertBefore(sp, cursor.nextSibling);
            cursor = sp;
          }
        });

        // Restore user-added sections in order (reconciling any section already promoted to a built-in <h2>)
        const builtInHeadingByText = new Map();
        Array.from(main.querySelectorAll("h2[id]:not(.user-added-section)")).forEach((bh) => {
          const key = normTxt(getParagraphVisibleText(bh)).toLowerCase();
          if (key && !builtInHeadingByText.has(key)) builtInHeadingByText.set(key, bh.id);
        });
        const promotedSectionMap = new Map();
        (draftState.sections || []).forEach((sec) => {
          if (!sec || !sec.id) return;
          const secKey = normTxt(sec.text).toLowerCase();
          if (secKey && builtInHeadingByText.has(secKey)) {
            promotedSectionMap.set(sec.id, builtInHeadingByText.get(secKey));
            return;
          }
          const anchor = resolveAnchorNode(sec.anchorType || "orig", sec.anchorKey || "orig-1", sec.splitIndex || 0);
          const h = createAddedSection(sec.text || "", sec.html || "", sec);
          if (anchor && anchor.parentNode === main) {
            if (sec.position === "before") main.insertBefore(h, anchor);
            else main.insertBefore(h, anchor.nextSibling);
          } else {
            main.appendChild(h);
          }
        });

        // Restore standalone inserted paragraphs (anchored to sections, headings, or orig paragraphs)
        const insertTails = new Map();
        (draftState.inserts || []).forEach((ins) => {
          if (!ins || !ins.anchorKey) return;
          let aType = ins.anchorType || "orig";
          let aKey = ins.anchorKey;
          if (aType === "section" && promotedSectionMap.has(aKey)) {
            aType = "heading";
            aKey = promotedSectionMap.get(aKey);
          }
          const anchor = resolveAnchorNode(aType, aKey, 0);
          if (!anchor || !anchor.parentNode) return;
          const ip = createAddedParagraph(ins.text || "", {
            insertId: ins.id || "ins-" + Math.random().toString(36).slice(2, 8),
            anchorType: aType,
            anchorKey: aKey,
            position: ins.position || "after",
            html: ins.html || "",
          });
          const chainKey = aType + ":" + aKey + ":" + (ins.position || "after");
          if (ins.position === "before") {
            anchor.parentNode.insertBefore(ip, anchor);
          } else {
            let tail = insertTails.get(chainKey) || anchor;
            if (aType === "orig" && !insertTails.has(chainKey)) {
              while (tail.nextElementSibling && tail.nextElementSibling.dataset && tail.nextElementSibling.dataset.splitOf === aKey) {
                tail = tail.nextElementSibling;
              }
            } else if (aType === "heading" && !insertTails.has(chainKey)) {
              // Keep leading figures directly after a section heading above inserted body paragraphs
              while (tail.nextElementSibling && tail.nextElementSibling.tagName === "FIGURE") {
                tail = tail.nextElementSibling;
              }
            }
            tail.parentNode.insertBefore(ip, tail.nextSibling);
            insertTails.set(chainKey, ip);
          }
        });

        refreshParagraphChrome();
        rebuildTocList();
      }

      function revertAllDraftEdits() {
        if (freeEditMode) setFreeEditMode(false);
        if (heroTitleEl && typeof ORIG_HERO_META.titleHtml === "string") {
          heroTitleEl.innerHTML = ORIG_HERO_META.titleHtml;
          heroTitleEl.classList.remove("user-draft-changed");
        }
        if (heroSubtitleEl && typeof ORIG_HERO_META.subtitleHtml === "string") {
          heroSubtitleEl.innerHTML = ORIG_HERO_META.subtitleHtml;
          heroSubtitleEl.classList.remove("user-draft-changed");
        }
        main.querySelectorAll("h2.user-added-section, p.user-split-para, p.user-inserted-para").forEach((el) => el.remove());
        Array.from(main.querySelectorAll("h2[id]")).forEach((h) => {
          if (ORIG_HEADING_HTML.has(h.id)) {
            setElementFormattedHtml(h, ORIG_HEADING_HTML.get(h.id));
            h.classList.remove("user-draft-changed");
          }
        });
        Array.from(main.querySelectorAll("p[data-orig-key]")).forEach((p) => {
          const origHtml = ORIG_PARA_HTML.get(p.dataset.origKey);
          p.classList.remove("user-draft-hidden", "user-draft-changed");
          delete p.dataset.freeEdited;
          if (typeof origHtml === "string") {
            p.innerHTML = origHtml;
          }
        });
        draftState = { version: 1, updatedAt: Date.now(), meta: {}, headings: {}, sections: [], blocks: {}, inserts: [], snapshotParagraphs: [] };
        try {
          window.localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(draftState));
        } catch (_) {}
        refreshParagraphChrome();
        rebuildTocList();
        restoreBatch(annotations);
        updateCounts();
        renderDrawerList();
        if (draftSyncEndpoint) pushDraftToSync("PUT");
        showToast("Reverted free-form page edits (notes preserved)");
      }

      function getSelectedParagraphs(range) {
        const vis = getVisibleParagraphs();
        const hit = vis.filter((p) => {
          try {
            return range.intersectsNode(p);
          } catch (_) {
            return false;
          }
        });
        return hit;
      }

      function closeMultiEditor() {
        if (!activeMultiEditor) return;
        stopActiveVoice();
        const ctx = activeMultiEditor;
        activeMultiEditor = null;
        ctx.paras.forEach((p) => {
          p.style.display = "";
        });
        if (ctx.card) ctx.card.remove();
      }

      function openMultiParagraphEditor(paras) {
        if (!paras || !paras.length) return;
        closeMenus();
        cancelActiveInlineEdit();
        closeMultiEditor();

        const firstP = paras[0];
        const lastP = paras[paras.length - 1];
        const pStart = firstP.dataset.para || "?";
        const pEnd = lastP.dataset.para || pStart;
        const label = pStart === pEnd ? "\u00b6" + pStart : "\u00b6" + pStart + "\u2013\u00b6" + pEnd;

        const card = document.createElement("div");
        card.className = "multi-edit-card";
        card.innerHTML = `
          <div class="multi-edit-head">
            <div><span class="ann-para-badge">${label}</span> <span>Edit freely · press Enter to split into new paragraphs</span></div>
          </div>
          <textarea class="multi-edit-ta"></textarea>
          <div class="ann-voice-status" aria-live="polite"></div>
          <div class="ann-voice-panel" style="display:none;"></div>
          <div class="ann-pop-actions">
            <div class="ann-pop-actions-left">
              <button type="button" class="ann-mic-btn" title="Click to dictate into editor">${MIC_SVG}<span class="mic-lbl">Dictate</span></button>
              <button type="button" class="ann-voice-cfg-btn" title="Voice input settings" aria-label="Voice input settings">${GEAR_SVG}</button>
            </div>
            <div class="ann-pop-actions-right">
              <button type="button" class="ann-btn cancel-multi-btn">Cancel</button>
              <button type="button" class="ann-btn primary apply-multi-btn">Apply edits</button>
            </div>
          </div>`;

        const ta = card.querySelector(".multi-edit-ta");
        ta.value = paras.map((p) => getParagraphVisibleText(p)).join("\n\n");
        firstP.parentNode.insertBefore(card, firstP);
        paras.forEach((p) => {
          p.style.display = "none";
        });
        bindVoiceControls(card, ta);
        ta.focus();
        ta.style.height = Math.min(460, Math.max(160, ta.scrollHeight + 16)) + "px";

        function commitMulti() {
          stopActiveVoice();
          const rawBlocks = ta.value
            .split(/\n+/)
            .map((s) => s.replace(/\s+/g, " ").trim())
            .filter(Boolean);

          card.remove();
          activeMultiEditor = null;

          if (!rawBlocks.length) {
            paras.forEach((p) => {
              p.style.display = "";
              deleteParagraph(p);
            });
            return;
          }

          const anchorKey = getAnchorOrigKey(firstP);
          // Clear any old split paragraphs belonging to these selected blocks
          paras.forEach((p, idx) => {
            p.style.display = "";
            if (idx === 0) {
              setParagraphPlainText(p, rawBlocks[0]);
              p.classList.add("user-draft-changed");
            } else if (p.dataset.origKey) {
              p.classList.add("user-draft-hidden");
              draftState.blocks[p.dataset.origKey] = {
                origKey: p.dataset.origKey,
                paraNum: Number(p.dataset.para || 0),
                originalText: getOrigCleanText(p.dataset.origKey),
                mergedInto: anchorKey,
              };
            } else {
              p.remove();
            }
          });

          let cursor = firstP;
          for (let i = 1; i < rawBlocks.length; i++) {
            const np = createAddedParagraph(rawBlocks[i], { splitOf: anchorKey });
            cursor.parentNode.insertBefore(np, cursor.nextSibling);
            cursor = np;
          }

          refreshParagraphChrome();
          captureDraftFromDom();
          showToast("Updated " + label + " (" + rawBlocks.length + " paragraph" + (rawBlocks.length === 1 ? "" : "s") + ")");
        }

        card.querySelector(".apply-multi-btn").addEventListener("click", commitMulti);
        card.querySelector(".cancel-multi-btn").addEventListener("click", closeMultiEditor);
        ta.addEventListener("keydown", (ev) => {
          if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") {
            ev.preventDefault();
            commitMulti();
          } else if (ev.key === "Escape") {
            ev.preventDefault();
            closeMultiEditor();
          }
        });

        activeMultiEditor = { card, paras };
      }

      function pastePlainInlineText(el, e) {
        const raw = e.clipboardData && e.clipboardData.getData("text/plain");
        if (typeof raw !== "string") return false;
        e.preventDefault();
        const clean = raw.replace(/\s+/g, " ").trim();
        if (!clean) return true;
        const sel = window.getSelection();
        if (sel && sel.rangeCount > 0) {
          const r = sel.getRangeAt(0);
          r.deleteContents();
          const tn = document.createTextNode(clean);
          r.insertNode(tn);
          const nextR = document.createRange();
          nextR.setStart(tn, tn.nodeValue.length);
          nextR.collapse(true);
          sel.removeAllRanges();
          sel.addRange(nextR);
        } else {
          el.textContent = (getParagraphVisibleText(el) + " " + clean).trim();
        }
        return true;
      }

      // Wire live input, paste, focus, blur, keyboard, and right-click edit on Title (h1) & Subtitle (.article-deck)
      [
        { el: heroTitleEl, kind: "title", label: "Edit title" },
        { el: heroSubtitleEl, kind: "subtitle", label: "Edit subtitle" },
      ].forEach(({ el, kind, label }) => {
        if (!el) return;
        el.addEventListener("focus", () => {
          if (freeEditMode) lastFocusedEditable = null;
        });
        el.addEventListener("paste", (e) => {
          if (!freeEditMode || el.contentEditable !== "true") return;
          if (pastePlainInlineText(el, e)) {
            el.classList.add("user-draft-changed");
            scheduleDraftSave();
          }
        });
        el.addEventListener("input", () => {
          if (!freeEditMode) return;
          el.classList.add("user-draft-changed");
          scheduleDraftSave();
        });
        el.addEventListener("blur", () => {
          if (!freeEditMode) return;
          if (draftSaveTimer) {
            clearTimeout(draftSaveTimer);
            draftSaveTimer = null;
          }
          captureDraftFromDom();
        });
        el.addEventListener("keydown", (e) => {
          if (!freeEditMode || el.contentEditable !== "true") return;
          if (e.key === "Enter" && e.shiftKey) {
            e.preventDefault();
            insertLineBreakAtCaret(el, el);
            scheduleDraftSave();
            return;
          }
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            captureDraftFromDom();
            el.blur();
          }
        });
        el.addEventListener("contextmenu", (e) => {
          e.preventDefault();
          closeMenus();
          const menu = document.createElement("div");
          menu.className = "ann-ctx-menu";
          const head = document.createElement("div");
          head.className = "ann-ctx-head";
          head.textContent = kind === "title" ? "Article Title" : "Article Subtitle";
          const btnEdit = document.createElement("button");
          btnEdit.type = "button";
          btnEdit.className = "ann-ctx-btn primary";
          btnEdit.innerHTML = `<span>${label}</span><span>\u270D</span>`;
          btnEdit.addEventListener("click", () => {
            closeMenus();
            if (!freeEditMode) setFreeEditMode(true);
            el.contentEditable = "true";
            el.focus();
            placeCaretAtEnd(el);
            showToast("Editing " + kind + " \u2014 changes sync automatically");
          });
          const btnToggle = document.createElement("button");
          btnToggle.type = "button";
          btnToggle.className = "ann-ctx-btn";
          btnToggle.innerHTML = `<span>${freeEditMode ? "Exit Edit Page" : "Edit Page (all paragraphs)"}</span>`;
          btnToggle.addEventListener("click", () => {
            closeMenus();
            setFreeEditMode(!freeEditMode);
          });
          menu.appendChild(head);
          menu.appendChild(btnEdit);
          menu.appendChild(btnToggle);
          document.body.appendChild(menu);
          activeMenu = menu;
          clampPosition(menu, e.clientX, e.clientY);
        });
      });

      // Free-Edit Mode keyboard & input listeners on .article-main
      main.addEventListener("focusin", (e) => {
        if (!freeEditMode) return;
        const h = e.target.closest ? e.target.closest("h2[id]") : null;
        if (h) {
          lastFocusedEditable = null;
          lastFocusedHeading = h;
          return;
        }
        const p = e.target.closest ? e.target.closest("p.numbered-para") : null;
        if (p) {
          lastFocusedEditable = p;
          lastFocusedHeading = null;
        }
      });

      main.addEventListener("input", (e) => {
        if (!freeEditMode) return;
        const h = e.target.closest ? e.target.closest("h2[id]") : null;
        if (h) {
          const curH = getParagraphVisibleText(h);
          if (curH.length === 0) {
            h.dataset.empty = "1";
            syncTocHeading(h.id, "Untitled section");
          } else {
            delete h.dataset.empty;
            h.classList.add("user-draft-changed");
            syncTocHeading(h.id, curH);
          }
          scheduleDraftSave();
          return;
        }
        const p = e.target.closest ? e.target.closest("p.numbered-para") : null;
        if (p) {
          p.dataset.freeEdited = "1";
          if (p.dataset.origKey) p.classList.add("user-draft-changed");
          syncEmptyAttr(p);
          if (getParagraphVisibleText(p).length > 0) {
            p.querySelectorAll('br[data-trail-br="1"]').forEach((br) => {
              if (br.previousSibling && br.previousSibling.nodeType === Node.TEXT_NODE && br.previousSibling.nodeValue.length > 0) {
                br.remove();
              }
            });
          } else {
            ensureEditableSlot(p);
          }
          scheduleDraftSave();
        }
      });

      main.addEventListener("focusout", (e) => {
        if (!freeEditMode) return;
        const h = e.target.closest ? e.target.closest("h2[id]") : null;
        if (h) {
          const curH = getParagraphVisibleText(h);
          if (!curH && h.dataset.userSection !== "1" && ORIG_HEADING_HTML.has(h.id)) {
            setElementFormattedHtml(h, ORIG_HEADING_HTML.get(h.id));
            delete h.dataset.empty;
            syncTocHeading(h.id, ORIG_HEADING_TEXT.get(h.id));
            showToast("Heading restored (built-in headings cannot be empty)");
          }
          if (draftSaveTimer) {
            clearTimeout(draftSaveTimer);
            draftSaveTimer = null;
          }
          captureDraftFromDom();
          return;
        }
        const p = e.target.closest ? e.target.closest("p.numbered-para") : null;
        if (p && draftSaveTimer) {
          clearTimeout(draftSaveTimer);
          draftSaveTimer = null;
          captureDraftFromDom();
        }
      });

      function flushPendingDraftNow() {
        if (!draftSaveTimer) return;
        clearTimeout(draftSaveTimer);
        draftSaveTimer = null;
        captureDraftFromDom();
        if (draftSyncEndpoint) pushDraftToSync("PUT", true);
      }
      window.addEventListener("beforeunload", flushPendingDraftNow);
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "hidden") flushPendingDraftNow();
      });

      main.addEventListener("paste", (e) => {
        if (!freeEditMode) return;
        const h = e.target.closest ? e.target.closest("h2[id]") : null;
        if (h && h.contentEditable === "true") {
          if (pastePlainInlineText(h, e)) {
            delete h.dataset.empty;
            h.classList.add("user-draft-changed");
            syncTocHeading(h.id, getParagraphVisibleText(h));
            captureDraftFromDom();
          }
          return;
        }
        const p = e.target.closest ? e.target.closest("p.numbered-para") : null;
        if (!p || p.contentEditable !== "true") return;
        const raw = e.clipboardData && e.clipboardData.getData("text/plain");
        if (typeof raw !== "string") return;
        e.preventDefault();
        const chunks = raw
          .replace(/\r\n/g, "\n")
          .split(/\n{2,}/)
          .map((s) => s.trim())
          .filter(Boolean);
        if (!chunks.length) return;

        const sel = window.getSelection();
        if (sel && sel.rangeCount > 0) {
          const r = sel.getRangeAt(0);
          r.deleteContents();
          const tn = document.createTextNode(chunks[0]);
          r.insertNode(tn);
          const nextR = document.createRange();
          nextR.setStart(tn, tn.nodeValue.length);
          nextR.collapse(true);
          sel.removeAllRanges();
          sel.addRange(nextR);
        } else {
          setParagraphPlainText(p, (getParagraphVisibleText(p) + " " + chunks[0]).trim());
        }
        p.dataset.freeEdited = "1";
        if (p.dataset.origKey) p.classList.add("user-draft-changed");
        syncEmptyAttr(p);

        if (chunks.length > 1) {
          let cursor = p;
          for (let i = 1; i < chunks.length; i++) {
            let np;
            if (p.classList.contains("user-inserted-para")) {
              const insId = "ins-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6);
              np = createAddedParagraph(chunks[i], {
                insertId: insId,
                anchorType: p.dataset.anchorType || "orig",
                anchorKey: p.dataset.anchorKey || "orig-1",
                position: p.dataset.insertPos || "after",
              });
            } else {
              np = createAddedParagraph(chunks[i], { splitOf: getAnchorOrigKey(p) });
            }
            cursor.parentNode.insertBefore(np, cursor.nextSibling);
            cursor = np;
          }
          refreshParagraphChrome();
          cursor.focus();
          placeCaretAtEnd(cursor);
          lastFocusedEditable = cursor;
          lastFocusedHeading = null;
        }
        captureDraftFromDom();
      });

      function getFragmentTextWithBreaks(frag) {
        const tmp = document.createElement("div");
        tmp.appendChild(frag);
        return getTextWithBreaks(tmp);
      }

      function getFragmentSanitizedHtml(frag) {
        const tmp = document.createElement("div");
        tmp.appendChild(frag);
        return sanitizeInlineHtml(tmp);
      }

      function splitParagraphAtCaret(p, caretRange) {
        const badge = p.querySelector(":scope > .para-num");
        const tools = p.querySelector(":scope > .para-hover-tools");

        const rHead = document.createRange();
        if (badge && badge.nextSibling) rHead.setStartBefore(badge.nextSibling);
        else rHead.setStart(p, 0);
        rHead.setEnd(caretRange.startContainer, caretRange.startOffset);

        const rTail = document.createRange();
        rTail.setStart(caretRange.endContainer, caretRange.endOffset);
        if (tools) rTail.setEndBefore(tools);
        else rTail.setEnd(p, p.childNodes.length);

        const headHtml = getFragmentSanitizedHtml(rHead.cloneContents());
        const tailHtml = getFragmentSanitizedHtml(rTail.cloneContents());
        const tailText = getFragmentTextWithBreaks(rTail.cloneContents());

        setElementFormattedHtml(p, headHtml);
        p.dataset.freeEdited = "1";
        if (p.dataset.origKey) p.classList.add("user-draft-changed");

        let np;
        if (p.classList.contains("user-inserted-para")) {
          const insId = "ins-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6);
          np = createAddedParagraph(tailText, {
            insertId: insId,
            anchorType: p.dataset.anchorType || "orig",
            anchorKey: p.dataset.anchorKey || "orig-1",
            position: p.dataset.insertPos || "after",
            html: tailHtml,
          });
        } else {
          const anchorKey = getAnchorOrigKey(p);
          np = createAddedParagraph(tailText, { splitOf: anchorKey, html: tailHtml });
        }
        p.parentNode.insertBefore(np, p.nextSibling);

        if (!freeEditMode) {
          setFreeEditMode(true);
        } else {
          refreshParagraphChrome();
        }
        ensureEditableSlot(np);
        syncEmptyAttr(np);
        np.contentEditable = "true";
        np.spellcheck = true;
        lastFocusedEditable = np;
        lastFocusedHeading = null;
        const focusNew = () => {
          if (!document.contains(np)) return;
          np.focus();
          placeCaretAtStart(np);
        };
        focusNew();
        requestAnimationFrame(focusNew);
        captureDraftFromDom();
        showToast(tailText ? "Split into \u00b6" + p.dataset.para + " and \u00b6" + np.dataset.para : "Added \u00b6" + np.dataset.para);
        return np;
      }

      function splitParagraphAtOffset(p, splitPos) {
        const fullText = getCleanText(p);
        const safePos = Math.max(0, Math.min(splitPos, fullText.length));
        const headText = fullText.slice(0, safePos).replace(/\s+/g, " ").trim();
        const tailText = fullText.slice(safePos).replace(/\s+/g, " ").trim();

        setParagraphPlainText(p, headText);
        p.dataset.freeEdited = "1";
        if (p.dataset.origKey) p.classList.add("user-draft-changed");

        const anchorKey = getAnchorOrigKey(p);
        const np = createAddedParagraph(tailText, { splitOf: anchorKey });
        p.parentNode.insertBefore(np, p.nextSibling);

        if (!freeEditMode) {
          setFreeEditMode(true);
        } else {
          refreshParagraphChrome();
        }
        ensureEditableSlot(np);
        syncEmptyAttr(np);
        np.contentEditable = "true";
        np.focus();
        placeCaretAtStart(np);
        lastFocusedEditable = np;
        lastFocusedHeading = null;
        captureDraftFromDom();
        showToast("Split into \u00b6" + p.dataset.para + " and \u00b6" + np.dataset.para);
        return np;
      }

      main.addEventListener("keydown", (e) => {
        if (!freeEditMode) return;
        const h = e.target.closest ? e.target.closest("h2[id]") : null;
        if (h && h.contentEditable === "true") {
          if (e.key === "Enter") {
            e.preventDefault();
            captureDraftFromDom();
            const nextEl = h.nextElementSibling;
            if (nextEl && nextEl.matches && nextEl.matches("p.numbered-para:not(.user-draft-hidden)")) {
              nextEl.focus();
              placeCaretAtStart(nextEl);
              lastFocusedEditable = nextEl;
              lastFocusedHeading = null;
            } else {
              insertNewParagraphNear(h, "after", true);
            }
            return;
          }
          if ((e.key === "Backspace" || e.key === "Delete") && h.dataset.userSection === "1" && getParagraphVisibleText(h).length === 0) {
            e.preventDefault();
            deleteAddedSection(h);
            return;
          }
          return;
        }
        const p = e.target.closest ? e.target.closest("p.numbered-para") : null;
        if (!p || p.contentEditable !== "true") return;

        // Shift+Enter inserts a persistent visible line break (press twice for blank-line spacing)
        if (e.key === "Enter" && e.shiftKey) {
          e.preventDefault();
          insertLineBreakAtCaret(p, p);
          return;
        }

        // Enter splits paragraph cleanly into two real numbered paragraphs right at the cursor
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          const sel = window.getSelection();
          if (!sel || !sel.rangeCount) return;
          const r = sel.getRangeAt(0);
          splitParagraphAtCaret(p, r);
          return;
        }

        // Cmd/Ctrl+Shift+Backspace deletes the entire current paragraph immediately
        if ((e.metaKey || e.ctrlKey) && e.shiftKey && (e.key === "Backspace" || e.key === "Delete")) {
          e.preventDefault();
          deleteParagraph(p);
          return;
        }

        // Backspace or Delete on an empty paragraph deletes that entire paragraph cleanly
        if ((e.key === "Backspace" || e.key === "Delete") && getParagraphVisibleText(p).length === 0) {
          e.preventDefault();
          deleteParagraph(p);
          return;
        }

        // Backspace at offset 0 of a split/added paragraph merges it cleanly into previous paragraph (preserving formatting)
        if (e.key === "Backspace" && !p.dataset.origKey) {
          const sel = window.getSelection();
          if (!sel || !sel.rangeCount || !sel.isCollapsed) return;
          const r = sel.getRangeAt(0);
          const offset = computeOffsetInRoot(p, r.startContainer, r.startOffset);
          if (offset === 0) {
            const vis = getVisibleParagraphs();
            const idx = vis.indexOf(p);
            if (idx > 0) {
              e.preventDefault();
              const prevP = vis[idx - 1];
              const prevHtml = sanitizeInlineHtml(prevP);
              const curHtml = sanitizeInlineHtml(p);
              const joined = prevHtml && curHtml ? prevHtml + " " + curHtml : prevHtml + curHtml;
              setElementFormattedHtml(prevP, joined);
              prevP.dataset.freeEdited = "1";
              p.remove();
              refreshParagraphChrome();
              prevP.focus();
              placeCaretAtEnd(prevP);
              lastFocusedEditable = prevP;
              scheduleDraftSave();
            }
          }
        }
      });

    function focusEditableHeading(h2El) {
      if (!h2El) return;
      cachedSelectionRange = null;
      if (!freeEditMode) setFreeEditMode(true);
      h2El.contentEditable = "true";
      h2El.spellcheck = true;
      lastFocusedEditable = null;
      lastFocusedHeading = h2El;
      const focusH = () => {
        if (!document.contains(h2El)) return;
        h2El.focus();
        placeCaretAtEnd(h2El);
      };
      focusH();
      requestAnimationFrame(focusH);
      setTimeout(focusH, 30);
      showToast("Editing section heading \u2014 changes sync automatically");
    }

    function openContextMenu(range, serialized, x, y, clickedH2) {
      closeMenus();
      const menu = document.createElement("div");
      menu.className = "ann-ctx-menu";
      const startNodeEl =
        range.startContainer.nodeType === Node.ELEMENT_NODE ? range.startContainer : range.startContainer.parentElement;
      const endNodeEl =
        range.endContainer.nodeType === Node.ELEMENT_NODE ? range.endContainer : range.endContainer.parentElement;
      const startH2 = startNodeEl && startNodeEl.closest ? startNodeEl.closest("h2[id]") : null;
      const endH2 = endNodeEl && endNodeEl.closest ? endNodeEl.closest("h2[id]") : null;
      // Triple-clicking an h2 in Chrome places endContainer at offset 0 of the following sibling element
      const selectedHeading =
        clickedH2 ||
        (startH2 && (endH2 === startH2 || range.endOffset === 0) ? startH2 : null);

      const selParas = selectedHeading ? [] : getSelectedParagraphs(range);
      const isMultiPara = selParas.length > 1;
      const pFirst = selParas.length ? selParas[0].dataset.para : serialized.paraNum;
      const pLast = selParas.length ? selParas[selParas.length - 1].dataset.para : serialized.paraNum;
      const paraLabel = selectedHeading
        ? "\u00a7 Heading"
        : isMultiPara
          ? "\u00b6" + pFirst + "\u2013\u00b6" + pLast
          : pFirst
            ? "\u00b6" + pFirst
            : "Selection";
      const snippet = serialized.quote.length > 36 ? serialized.quote.slice(0, 36) + "..." : serialized.quote;
      const anchorPara = selParas.length ? selParas[selParas.length - 1] : null;
      const firstPara = selParas.length ? selParas[0] : null;

      menu.innerHTML = `
        <div class="ann-ctx-head"></div>
        ${selectedHeading ? '<button type="button" class="ann-ctx-btn primary act-edit-heading"><span>Edit heading</span><span>\u270D</span></button>' : ""}
        <button type="button" class="ann-ctx-btn ${selectedHeading ? "" : "primary "}act-annotate"><span>Add annotation</span><span>\u270E</span></button>
        ${!selectedHeading ? '<button type="button" class="ann-ctx-btn act-edit-inline"><span>' + (isMultiPara ? "Edit paragraphs (" + paraLabel + ")" : "Edit text inline") + '</span><span>\u270D</span></button>' : ""}
        ${!isMultiPara && firstPara ? '<button type="button" class="ann-ctx-btn act-edit-para-box"><span>Edit / split paragraph</span></button>' : ""}
        ${anchorPara || selectedHeading ? '<button type="button" class="ann-ctx-btn act-add-below"><span>Insert paragraph below</span><span>+</span></button>' : ""}
        ${firstPara ? '<button type="button" class="ann-ctx-btn act-add-above"><span>Insert paragraph above</span><span>+</span></button>' : ""}
        ${anchorPara || selectedHeading ? '<button type="button" class="ann-ctx-btn act-add-sec-below"><span>Insert section below</span><span>+\u00a7</span></button>' : ""}
        ${firstPara || selectedHeading ? '<button type="button" class="ann-ctx-btn act-add-sec-above"><span>Insert section above</span><span>+\u00a7</span></button>' : ""}
        ${selectedHeading && selectedHeading.dataset.userSection === "1" ? '<button type="button" class="ann-ctx-btn danger act-del-sec"><span>Delete added section</span><span>\u00d7</span></button>' : ""}
        ${selParas.length ? '<button type="button" class="ann-ctx-btn danger act-delete-para"><span>' + (isMultiPara ? "Delete paragraphs (" + paraLabel + ")" : "Delete paragraph (" + paraLabel + ")") + '</span><span>\u00d7</span></button>' : ""}
        <button type="button" class="ann-ctx-btn act-highlight"><span>Highlight only</span><span>\u25CF</span></button>
        <button type="button" class="ann-ctx-btn act-copy-quote"><span>Copy quote with ${paraLabel}</span></button>
        <button type="button" class="ann-ctx-btn act-copy-plain"><span>Copy text</span></button>`;

      menu.querySelector(".ann-ctx-head").textContent = paraLabel + ' · "' + snippet + '"';
      document.body.appendChild(menu);
      clampPosition(menu, x, y);
      activeMenu = menu;

      const editHeadingBtn = menu.querySelector(".act-edit-heading");
      if (editHeadingBtn && selectedHeading) {
        editHeadingBtn.addEventListener("click", () => {
          closeMenus();
          focusEditableHeading(selectedHeading);
        });
      }

      menu.querySelector(".act-annotate").addEventListener("click", () => {
        openComposer(range, serialized, x, y, "yellow");
      });

      const editInlineBtn = menu.querySelector(".act-edit-inline");
      if (editInlineBtn) {
        editInlineBtn.addEventListener("click", () => {
          if (isMultiPara) {
            openMultiParagraphEditor(selParas);
          } else if (serialized.blockIndex < 0 && firstPara) {
            closeMenus();
            if (!freeEditMode) setFreeEditMode(true);
            firstPara.contentEditable = "true";
            firstPara.spellcheck = true;
            firstPara.focus();
            placeCaretAtEnd(firstPara);
            lastFocusedEditable = firstPara;
            showToast("Editing \u00b6" + firstPara.dataset.para + " freely");
          } else {
            beginInlineEdit(range, serialized, null, null);
          }
        });
      }

      const splitBtn = menu.querySelector(".act-edit-para-box");
      if (splitBtn && firstPara) {
        splitBtn.addEventListener("click", () => {
          openMultiParagraphEditor([firstPara]);
        });
      }

      const addBelowBtn = menu.querySelector(".act-add-below");
      if (addBelowBtn && (anchorPara || selectedHeading)) {
        addBelowBtn.addEventListener("click", () => {
          closeMenus();
          insertNewParagraphNear(anchorPara || selectedHeading, "after", true);
        });
      }

      const addAboveBtn = menu.querySelector(".act-add-above");
      if (addAboveBtn && firstPara) {
        addAboveBtn.addEventListener("click", () => {
          closeMenus();
          insertNewParagraphNear(firstPara, "before", true);
        });
      }

      const addSecBelowBtn = menu.querySelector(".act-add-sec-below");
      if (addSecBelowBtn && (anchorPara || selectedHeading)) {
        addSecBelowBtn.addEventListener("click", () => {
          closeMenus();
          insertNewSectionNear(anchorPara || selectedHeading, "after", true);
        });
      }

      const addSecAboveBtn = menu.querySelector(".act-add-sec-above");
      if (addSecAboveBtn && (firstPara || selectedHeading)) {
        addSecAboveBtn.addEventListener("click", () => {
          closeMenus();
          insertNewSectionNear(firstPara || selectedHeading, "before", true);
        });
      }

      const delSecBtn = menu.querySelector(".act-del-sec");
      if (delSecBtn && selectedHeading) {
        delSecBtn.addEventListener("click", () => {
          closeMenus();
          deleteAddedSection(selectedHeading);
        });
      }

      const delParaBtn = menu.querySelector(".act-delete-para");
      if (delParaBtn && selParas.length) {
        delParaBtn.addEventListener("click", () => {
          closeMenus();
          const sel = window.getSelection();
          if (sel) sel.removeAllRanges();
          deleteParagraphs(selParas);
        });
      }

      menu.querySelector(".act-highlight").addEventListener("click", () => {
        const ann = {
          id: "ann-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6),
          paraNum: serialized.paraNum,
          blockIndex: serialized.blockIndex,
          startOffset: serialized.startOffset,
          endOffset: serialized.endOffset,
          quote: serialized.quote,
          prefix: serialized.prefix,
          suffix: serialized.suffix,
          note: "",
          color: "yellow",
          createdAt: Date.now(),
        };
        const marks = wrapRangeWithMarks(range, ann);
        if (marks.length) {
          annotations.push(ann);
          saveAnnotations();
          const sel = window.getSelection();
          if (sel) sel.removeAllRanges();
          showToast("Highlighted on " + paraLabel);
        }
        closeMenus();
      });

      menu.querySelector(".act-copy-quote").addEventListener("click", async () => {
        if (await copyText("[" + paraLabel + '] "' + serialized.quote + '"')) {
          showToast("Copied quote with " + paraLabel);
        }
        closeMenus();
      });

      menu.querySelector(".act-copy-plain").addEventListener("click", async () => {
        if (await copyText(serialized.quote)) showToast("Copied text");
        closeMenus();
      });
    }

    // Build header Edit Page toggle, Notes trigger, floating dock, and slide-over drawer
    const headerMeta = document.querySelector(".header-meta");
    const editModeBtn = document.createElement("button");
    editModeBtn.type = "button";
    editModeBtn.className = "edit-mode-btn";
    editModeBtn.textContent = "Edit Page";
    editModeBtn.title = "Toggle free-form editing on all paragraphs (press Enter to split or add paragraphs)";
    editModeBtn.addEventListener("click", () => setFreeEditMode(!freeEditMode));
    if (headerMeta) headerMeta.appendChild(editModeBtn);

    const headerBtn = document.createElement("button");
    headerBtn.type = "button";
    headerBtn.className = "notes-trigger-btn";
    if (headerMeta) headerMeta.appendChild(headerBtn);

    const editDock = document.createElement("div");
    editDock.className = "free-edit-dock";
    editDock.innerHTML = `
      <span class="dock-pill">Edit</span>
      <span class="dock-fmt-group" role="group" aria-label="Text formatting">
        <button type="button" class="fmt-btn" data-fmt="bold" title="Bold (Cmd+B)"><strong>B</strong></button>
        <button type="button" class="fmt-btn" data-fmt="italic" title="Italic (Cmd+I)"><em>I</em></button>
        <button type="button" class="fmt-btn" data-fmt="underline" title="Underline (Cmd+U)"><u>U</u></button>
        <button type="button" class="fmt-btn" data-fmt="strike" title="Strikethrough (Cmd+Shift+X)"><s>S</s></button>
        <button type="button" class="fmt-btn fmt-mono" data-fmt="code" title="Inline code (Cmd+E)">&lt;/&gt;</button>
        <button type="button" class="fmt-btn" data-fmt="highlight" title="Highlight (Cmd+Shift+H)">HL</button>
        <button type="button" class="fmt-btn" data-fmt="link" title="Link (Cmd+K)">&#x1F517;</button>
        <button type="button" class="fmt-btn" data-fmt="clear" title="Clear formatting">T<sub>x</sub></button>
      </span>
      <button type="button" class="dock-btn dock-add-para" title="Insert paragraph below">+ Para</button>
      <button type="button" class="dock-btn dock-add-section" title="Insert new section below">+ Section</button>
      <button type="button" class="dock-btn danger dock-del-para" title="Delete focused paragraph or added section">Delete</button>
      <button type="button" class="dock-btn primary dock-done-btn">Done</button>`;
    document.body.appendChild(editDock);

    // Floating bubble rich-text formatting toolbar (works in title, subtitle, headings, paragraphs, and inline edits)
    const fmtBar = document.createElement("div");
    fmtBar.className = "fmt-toolbar";
    fmtBar.setAttribute("role", "toolbar");
    fmtBar.setAttribute("aria-label", "Formatting toolbar");
    fmtBar.innerHTML = `
      <div class="fmt-main-row">
        <button type="button" class="fmt-btn" data-fmt="bold" title="Bold (Cmd+B)"><strong>B</strong></button>
        <button type="button" class="fmt-btn" data-fmt="italic" title="Italic (Cmd+I)"><em>I</em></button>
        <button type="button" class="fmt-btn" data-fmt="underline" title="Underline (Cmd+U)"><u>U</u></button>
        <button type="button" class="fmt-btn" data-fmt="strike" title="Strikethrough (Cmd+Shift+X)"><s>S</s></button>
        <span class="fmt-sep"></span>
        <button type="button" class="fmt-btn fmt-mono" data-fmt="code" title="Inline code (Cmd+E)">&lt;/&gt;</button>
        <button type="button" class="fmt-btn" data-fmt="highlight" title="Highlight (Cmd+Shift+H)">HL</button>
        <button type="button" class="fmt-btn" data-fmt="link" title="Insert / edit link (Cmd+K)">&#x1F517;</button>
        <span class="fmt-sep"></span>
        <button type="button" class="fmt-btn" data-fmt="clear" title="Clear formatting">T<sub>x</sub></button>
      </div>
      <div class="fmt-link-row">
        <input type="url" class="fmt-link-input" placeholder="https://..." aria-label="Link URL">
        <button type="button" class="fmt-btn fmt-link-apply" title="Apply link">Apply</button>
        <button type="button" class="fmt-btn fmt-link-remove" title="Remove link">Unlink</button>
        <button type="button" class="fmt-btn fmt-link-cancel" title="Cancel">&times;</button>
      </div>`;
    document.body.appendChild(fmtBar);

    let savedFmtRange = null;
    let savedFmtHost = null;

    function getActiveEditableHost(node) {
      let el = node && node.nodeType === Node.ELEMENT_NODE ? node : node && node.parentElement;
      if (!el || !el.closest) return null;
      const ce = el.closest('[contenteditable="true"]');
      if (!ce) return null;
      if (
        ce === heroTitleEl ||
        ce === heroSubtitleEl ||
        ce.matches("h2[id]") ||
        ce.matches("p.numbered-para") ||
        ce.matches(".user-inline-edit.is-editing")
      ) {
        return ce;
      }
      return null;
    }

    function findAncestorTagInHost(node, host, selector) {
      let cur = node && node.nodeType === Node.ELEMENT_NODE ? node : node && node.parentElement;
      while (cur && cur !== host) {
        if (cur.matches && cur.matches(selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }

    function unwrapNodeKeepChildren(el) {
      if (!el || !el.parentNode) return;
      const parent = el.parentNode;
      while (el.firstChild) parent.insertBefore(el.firstChild, el);
      parent.removeChild(el);
    }

    function toggleInlineTag(tagName, className, host) {
      const sel = window.getSelection();
      if (!sel || !sel.rangeCount) return;
      const r = sel.getRangeAt(0);
      const selector = className ? tagName + "." + className : tagName;
      const existing = findAncestorTagInHost(r.commonAncestorContainer, host, selector);
      if (existing) {
        const nextR = document.createRange();
        nextR.selectNodeContents(existing);
        unwrapNodeKeepChildren(existing);
        host.normalize();
        return;
      }
      if (r.isCollapsed) {
        showToast("Select text first to apply " + (tagName === "code" ? "inline code" : "highlight"));
        return;
      }
      const wrapper = document.createElement(tagName);
      if (className) wrapper.className = className;
      try {
        const frag = r.extractContents();
        wrapper.appendChild(frag);
        r.insertNode(wrapper);
        const nr = document.createRange();
        nr.selectNodeContents(wrapper);
        sel.removeAllRanges();
        sel.addRange(nr);
      } catch (_) {}
    }

    function markEditableFormatted(host) {
      if (!host) return;
      if (host.classList.contains("user-inline-edit")) return;
      host.dataset.freeEdited = "1";
      host.classList.add("user-draft-changed");
      if (host.tagName === "H2" && host.id) {
        syncTocHeading(host.id, getParagraphVisibleText(host));
      }
      scheduleDraftSave();
    }

    function syncFormatActiveStates(host) {
      const sel = window.getSelection();
      const anchorNode = sel && sel.rangeCount ? sel.getRangeAt(0).commonAncestorContainer : null;
      const states = { bold: false, italic: false, underline: false, strike: false, code: false, highlight: false, link: false };
      if (host && anchorNode && host.contains(anchorNode)) {
        try {
          states.bold = document.queryCommandState("bold") || Boolean(findAncestorTagInHost(anchorNode, host, "strong, b"));
          states.italic = document.queryCommandState("italic") || Boolean(findAncestorTagInHost(anchorNode, host, "em, i"));
          states.underline = document.queryCommandState("underline") || Boolean(findAncestorTagInHost(anchorNode, host, "u"));
          states.strike = document.queryCommandState("strikeThrough") || Boolean(findAncestorTagInHost(anchorNode, host, "s, strike, del"));
        } catch (_) {}
        states.code = Boolean(findAncestorTagInHost(anchorNode, host, "code"));
        states.highlight = Boolean(findAncestorTagInHost(anchorNode, host, "mark.fmt-hl"));
        states.link = Boolean(findAncestorTagInHost(anchorNode, host, "a[href]"));
      }
      [fmtBar, editDock].forEach((container) => {
        container.querySelectorAll(".fmt-btn[data-fmt]").forEach((btn) => {
          const k = btn.dataset.fmt;
          if (k in states) btn.classList.toggle("is-active", Boolean(states[k]));
        });
      });
    }

    function hideFormatToolbar() {
      fmtBar.classList.remove("open", "link-open");
      savedFmtRange = null;
      savedFmtHost = null;
    }

    function positionFormatToolbar() {
      if (fmtBar.classList.contains("link-open")) return;
      const sel = window.getSelection();
      if (!sel || !sel.rangeCount || sel.isCollapsed || !sel.toString().trim()) {
        fmtBar.classList.remove("open");
        syncFormatActiveStates(getActiveEditableHost(document.activeElement));
        return;
      }
      const r = sel.getRangeAt(0);
      const startHost = getActiveEditableHost(r.startContainer);
      const endHost = getActiveEditableHost(r.endContainer);
      if (!startHost || startHost !== endHost) {
        fmtBar.classList.remove("open");
        return;
      }
      const rect = r.getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0)) {
        fmtBar.classList.remove("open");
        return;
      }
      fmtBar.classList.add("open");
      syncFormatActiveStates(startHost);
      const barRect = fmtBar.getBoundingClientRect();
      const targetX = rect.left + rect.width / 2 - barRect.width / 2;
      const targetY = rect.top > barRect.height + 16 ? rect.top - barRect.height - 10 : rect.bottom + 10;
      clampPosition(fmtBar, targetX, targetY);
    }

    function openInlineLinkPrompt(host) {
      const sel = window.getSelection();
      if (!sel || !sel.rangeCount) {
        showToast("Select text first to add a link");
        return;
      }
      const r = sel.getRangeAt(0);
      const existingA = findAncestorTagInHost(r.commonAncestorContainer, host, "a[href]");
      if (r.isCollapsed && !existingA) {
        showToast("Select text first to add a link");
        return;
      }
      savedFmtRange = r.cloneRange();
      savedFmtHost = host;
      const rect = r.getBoundingClientRect();
      fmtBar.classList.add("open", "link-open");
      const linkIn = fmtBar.querySelector(".fmt-link-input");
      linkIn.value = existingA ? existingA.getAttribute("href") || "" : "https://";
      const barRect = fmtBar.getBoundingClientRect();
      const targetX = rect.left + rect.width / 2 - barRect.width / 2;
      const targetY = rect.top > barRect.height + 16 ? rect.top - barRect.height - 10 : rect.bottom + 10;
      clampPosition(fmtBar, targetX, targetY);
      linkIn.focus();
      linkIn.select();
    }

    function commitInlineLink() {
      const linkIn = fmtBar.querySelector(".fmt-link-input");
      const rawUrl = (linkIn.value || "").trim();
      const host = savedFmtHost;
      const range = savedFmtRange;
      fmtBar.classList.remove("link-open");
      savedFmtRange = null;
      savedFmtHost = null;
      if (!host || !range) return;
      host.focus();
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      if (!rawUrl) {
        const existingA = findAncestorTagInHost(range.commonAncestorContainer, host, "a[href]");
        if (existingA) unwrapNodeKeepChildren(existingA);
        markEditableFormatted(host);
        positionFormatToolbar();
        return;
      }
      const normalizedUrl = /^(?:https?:\/\/|mailto:|#|\/|\.\.?\/)/i.test(rawUrl) ? rawUrl : "https://" + rawUrl;
      if (!isSafeHref(normalizedUrl)) {
        showToast("Invalid link URL");
        return;
      }
      const existingA = findAncestorTagInHost(range.commonAncestorContainer, host, "a[href]");
      if (existingA) {
        existingA.setAttribute("href", normalizedUrl);
        existingA.setAttribute("target", "_blank");
        existingA.setAttribute("rel", "noopener noreferrer");
      } else {
        const a = document.createElement("a");
        a.href = normalizedUrl;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        try {
          a.appendChild(range.extractContents());
          range.insertNode(a);
          const nr = document.createRange();
          nr.selectNodeContents(a);
          sel.removeAllRanges();
          sel.addRange(nr);
        } catch (_) {}
      }
      markEditableFormatted(host);
      positionFormatToolbar();
    }

    function applyFormatCommand(cmd) {
      const sel = window.getSelection();
      const rangeHost = sel && sel.rangeCount ? getActiveEditableHost(sel.getRangeAt(0).startContainer) : null;
      const host = rangeHost || getActiveEditableHost(document.activeElement);
      if (!host) {
        showToast("Click into any title, heading, or paragraph first");
        return;
      }
      if (cmd === "link") {
        openInlineLinkPrompt(host);
        return;
      }
      if (cmd === "bold") {
        document.execCommand("bold", false);
      } else if (cmd === "italic") {
        document.execCommand("italic", false);
      } else if (cmd === "underline") {
        document.execCommand("underline", false);
      } else if (cmd === "strike") {
        document.execCommand("strikeThrough", false);
      } else if (cmd === "code") {
        toggleInlineTag("code", "", host);
      } else if (cmd === "highlight") {
        toggleInlineTag("mark", "fmt-hl", host);
      } else if (cmd === "clear") {
        document.execCommand("removeFormat", false);
        if (sel && sel.rangeCount && !sel.isCollapsed) {
          const r = sel.getRangeAt(0);
          ["code", "mark.fmt-hl", "a[href]", "strong", "b", "em", "i", "u", "s", "strike", "del"].forEach((selTag) => {
            const anc = findAncestorTagInHost(r.commonAncestorContainer, host, selTag);
            if (anc) unwrapNodeKeepChildren(anc);
            Array.from(host.querySelectorAll(selTag)).forEach((node) => {
              try {
                if (r.intersectsNode(node)) unwrapNodeKeepChildren(node);
              } catch (_) {}
            });
          });
          host.normalize();
        }
      }
      markEditableFormatted(host);
      syncFormatActiveStates(host);
      positionFormatToolbar();
    }

    // Bind mousedown preventDefault + click on BOTH floating toolbar and dock format buttons
    [fmtBar, editDock].forEach((container) => {
      container.querySelectorAll(".fmt-btn[data-fmt]").forEach((btn) => {
        btn.addEventListener("mousedown", (ev) => {
          ev.preventDefault();
        });
        btn.addEventListener("click", (ev) => {
          ev.preventDefault();
          applyFormatCommand(btn.dataset.fmt);
        });
      });
    });

    fmtBar.querySelector(".fmt-link-apply").addEventListener("click", commitInlineLink);
    fmtBar.querySelector(".fmt-link-remove").addEventListener("click", () => {
      fmtBar.querySelector(".fmt-link-input").value = "";
      commitInlineLink();
    });
    fmtBar.querySelector(".fmt-link-cancel").addEventListener("click", () => {
      const host = savedFmtHost;
      const range = savedFmtRange;
      fmtBar.classList.remove("link-open");
      savedFmtRange = null;
      savedFmtHost = null;
      if (host && range) {
        host.focus();
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        positionFormatToolbar();
      } else {
        hideFormatToolbar();
      }
    });
    fmtBar.querySelector(".fmt-link-input").addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        commitInlineLink();
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        fmtBar.querySelector(".fmt-link-cancel").click();
      }
    });

    document.addEventListener("selectionchange", () => {
      if (!freeEditMode && !activeInlineEdit) return;
      positionFormatToolbar();
    });
    window.addEventListener("scroll", () => {
      if (fmtBar.classList.contains("open") && !fmtBar.classList.contains("link-open")) {
        positionFormatToolbar();
      }
    }, { passive: true });

    // Rich-text keyboard shortcuts wherever editing is active
    document.addEventListener("keydown", (e) => {
      if (!(e.metaKey || e.ctrlKey)) return;
      const host = getActiveEditableHost(document.activeElement);
      if (!host) return;
      const key = (e.key || "").toLowerCase();
      if (!e.shiftKey && key === "b") {
        e.preventDefault();
        applyFormatCommand("bold");
      } else if (!e.shiftKey && key === "i") {
        e.preventDefault();
        applyFormatCommand("italic");
      } else if (!e.shiftKey && key === "u") {
        e.preventDefault();
        applyFormatCommand("underline");
      } else if (!e.shiftKey && key === "e") {
        e.preventDefault();
        applyFormatCommand("code");
      } else if (!e.shiftKey && key === "k") {
        e.preventDefault();
        applyFormatCommand("link");
      } else if (e.shiftKey && key === "x") {
        e.preventDefault();
        applyFormatCommand("strike");
      } else if (e.shiftKey && key === "h") {
        e.preventDefault();
        applyFormatCommand("highlight");
      }
    });

    editDock.querySelector(".dock-add-para").addEventListener("click", () => {
      const target =
        (lastFocusedEditable && document.contains(lastFocusedEditable) && lastFocusedEditable) ||
        (lastFocusedHeading && document.contains(lastFocusedHeading) && lastFocusedHeading) ||
        getVisibleParagraphs()[0];
      if (target) insertNewParagraphNear(target, "after", true);
    });
    editDock.querySelector(".dock-add-section").addEventListener("click", () => {
      const target =
        (lastFocusedEditable && document.contains(lastFocusedEditable) && lastFocusedEditable) ||
        (lastFocusedHeading && document.contains(lastFocusedHeading) && lastFocusedHeading) ||
        getVisibleParagraphs()[0];
      insertNewSectionNear(target, "after", true);
    });
    editDock.querySelector(".dock-del-para").addEventListener("click", () => {
      if (lastFocusedHeading && document.contains(lastFocusedHeading)) {
        deleteAddedSection(lastFocusedHeading);
        return;
      }
      const target =
        (lastFocusedEditable && document.contains(lastFocusedEditable) && !lastFocusedEditable.classList.contains("user-draft-hidden") && lastFocusedEditable) ||
        null;
      if (target) deleteParagraph(target);
      else showToast("Click a paragraph or added section first to delete it");
    });
    editDock.querySelector(".dock-done-btn").addEventListener("click", () => setFreeEditMode(false));

    const fab = document.createElement("button");
    fab.type = "button";
    fab.className = "notes-fab";
    document.body.appendChild(fab);

    const drawer = document.createElement("aside");
    drawer.className = "ann-drawer";
    drawer.setAttribute("aria-label", "Annotations drawer");
    drawer.innerHTML = `
      <div class="ann-drawer-head">
        <div class="ann-drawer-title">Annotations</div>
        <button type="button" class="ann-btn close-drawer-btn">Close</button>
      </div>
      <div class="ann-drawer-bar">
        <button type="button" class="ann-btn drawer-edit-page-btn">Edit Page</button>
        <button type="button" class="ann-btn primary copy-all-md-btn">Copy Markdown</button>
        <button type="button" class="ann-btn export-json-btn">Export JSON</button>
        <button type="button" class="ann-btn import-json-btn">Import</button>
        <button type="button" class="ann-btn danger clear-all-btn">Clear all</button>
        <input type="file" accept="application/json" class="import-file-input" style="display:none;">
      </div>
      <div class="ann-drawer-list"></div>`;
    document.body.appendChild(drawer);

    function toggleDrawer(forceOpen) {
      const next = typeof forceOpen === "boolean" ? forceOpen : !drawer.classList.contains("open");
      drawer.classList.toggle("open", next);
      pendingClearConfirm = false;
      const clr = drawer.querySelector(".clear-all-btn");
      if (clr) clr.textContent = "Clear all";
    }

    headerBtn.addEventListener("click", () => toggleDrawer());
    fab.addEventListener("click", () => toggleDrawer());
    drawer.querySelector(".drawer-edit-page-btn").addEventListener("click", () => {
      toggleDrawer(false);
      setFreeEditMode(!freeEditMode);
    });
    drawer.querySelector(".close-drawer-btn").addEventListener("click", () => toggleDrawer(false));

    drawer.querySelector(".copy-all-md-btn").addEventListener("click", async () => {
      if (!annotations.length) {
        showToast("No annotations to copy yet");
        return;
      }
      if (await copyText(formatMarkdown())) showToast("Copied all annotations as Markdown");
    });

    drawer.querySelector(".export-json-btn").addEventListener("click", () => {
      const blob = new Blob([JSON.stringify(annotations, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "galley-annotations.json";
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast("Exported annotations JSON");
    });

    const importInput = drawer.querySelector(".import-file-input");
    drawer.querySelector(".import-json-btn").addEventListener("click", () => importInput.click());
    importInput.addEventListener("change", async () => {
      const file = importInput.files && importInput.files[0];
      if (!file) return;
      try {
        const parsed = JSON.parse(await file.text());
        if (!Array.isArray(parsed)) throw new Error("Expected array");
        let added = 0;
        parsed.forEach((item) => {
          if (!item || !item.quote || annotations.some((x) => x.id === item.id)) return;
          if (restoreAnnotation(item)) {
            annotations.push(item);
            added++;
          }
        });
        saveAnnotations();
        showToast("Imported " + added + " annotation(s)");
      } catch (_) {
        showToast("Could not import JSON file");
      }
      importInput.value = "";
    });

    const clearBtn = drawer.querySelector(".clear-all-btn");
    clearBtn.addEventListener("click", () => {
      if (!annotations.length) return;
      if (!pendingClearConfirm) {
        pendingClearConfirm = true;
        clearBtn.textContent = "Confirm clear?";
        return;
      }
      annotations.forEach((a) => unwrapMarks(a.id));
      annotations = [];
      pendingClearConfirm = false;
      clearBtn.textContent = "Clear all";
      saveAnnotations();
      showToast("Cleared all annotations");
    });

    function updateCounts() {
      const n = annotations.filter(a => !a.resolved).length;
      headerBtn.textContent = "Notes (" + n + ")" + (syncReady ? " · Synced" : "");
      fab.textContent = "\u270E Notes (" + n + ")";
      const titleEl = drawer.querySelector(".ann-drawer-title");
      if (titleEl) titleEl.textContent = "Annotations (" + n + " open)" + (syncReady ? " · Live Disk Sync" : "");
    }

    function jumpToAnnotation(annId) {
      const target =
        main.querySelector('.user-inline-edit[data-ann-id="' + annId + '"]') ||
        main.querySelector('mark.user-ann[data-ann-id="' + annId + '"]');
      if (!target) {
        showToast("Highlight location not found");
        return;
      }
      target.scrollIntoView({ behavior: "smooth", block: "center" });
      const group = main.querySelectorAll('[data-ann-id="' + annId + '"]');
      group.forEach((m) => {
        m.classList.remove("ann-pulse");
        void m.offsetWidth;
        m.classList.add("ann-pulse");
        setTimeout(() => m.classList.remove("ann-pulse"), 1400);
      });
    }

    function renderDrawerList() {
      const list = drawer.querySelector(".ann-drawer-list");
      list.innerHTML = "";

      const metaObj = draftState.meta || {};
      const metaCount = (metaObj.title ? 1 : 0) + (metaObj.subtitle ? 1 : 0);
      const headingCount = Object.keys(draftState.headings || {}).length;
      const sectionCount = (draftState.sections || []).length;
      const changedCount = Object.keys(draftState.blocks || {}).length;
      const insertedCount = (draftState.inserts || []).length;
      if (metaCount > 0 || headingCount > 0 || sectionCount > 0 || changedCount > 0 || insertedCount > 0) {
        const parts = [];
        if (metaCount > 0) parts.push(metaCount === 2 ? "title & subtitle" : (metaObj.title ? "title" : "subtitle"));
        if (headingCount > 0) parts.push(headingCount + " heading(s)");
        if (sectionCount > 0) parts.push(sectionCount + " added section(s)");
        if (changedCount > 0) parts.push(changedCount + " modified block(s)");
        if (insertedCount > 0) parts.push(insertedCount + " added paragraph(s)");
        const draftCard = document.createElement("div");
        draftCard.className = "ann-draft-summary";
        draftCard.innerHTML = `
          <div><strong>Free-form draft edits:</strong> ${parts.join(", ")}</div>
          <div class="ann-draft-summary-actions">
            <button type="button" class="ann-btn primary copy-draft-md-btn">Copy Draft MD</button>
            <button type="button" class="ann-btn danger revert-draft-btn">Revert draft</button>
          </div>`;
        draftCard.querySelector(".copy-draft-md-btn").addEventListener("click", async () => {
          const headLines = [];
          if (heroTitleEl) headLines.push("# " + htmlToMarkdown(sanitizeInlineHtml(heroTitleEl)));
          if (heroSubtitleEl) headLines.push("> " + htmlToMarkdown(sanitizeInlineHtml(heroSubtitleEl)));
          const visSet = new Set(getVisibleParagraphs());
          const flow = Array.from(main.querySelectorAll("h2[id], p:not(.article-deck):not(.user-draft-hidden)"));
          let pIdx = 0;
          const bodyParts = [];
          flow.forEach((node) => {
            if (node.tagName === "H2") {
              const hmd = htmlToMarkdown(sanitizeInlineHtml(node));
              if (hmd) bodyParts.push("## " + hmd);
            } else if (visSet.has(node)) {
              pIdx++;
              const pmd = htmlToMarkdown(sanitizeInlineHtml(node));
              if (pmd) bodyParts.push("**\u00b6" + pIdx + "** " + pmd);
            }
          });
          const md = (headLines.length ? headLines.join("\n\n") + "\n\n" : "") + bodyParts.join("\n\n");
          if (await copyText(md)) showToast("Copied full edited draft Markdown (with headings & formatting)");
        });
        const revBtn = draftCard.querySelector(".revert-draft-btn");
        revBtn.addEventListener("click", () => {
          if (!pendingRevertDraftConfirm) {
            pendingRevertDraftConfirm = true;
            revBtn.textContent = "Confirm revert?";
            return;
          }
          pendingRevertDraftConfirm = false;
          revertAllDraftEdits();
        });
        const deletedBlocks = Object.values(draftState.blocks || {}).filter((b) => b && b.deleted && b.origKey);
        if (deletedBlocks.length > 0) {
          const delList = document.createElement("div");
          delList.className = "ann-deleted-list";
          deletedBlocks.forEach((rec) => {
            const row = document.createElement("div");
            row.className = "ann-deleted-row";
            const snip = String(rec.originalText || "").slice(0, 56);
            row.innerHTML = `<span class="ann-deleted-snip"></span><button type="button" class="ann-btn restore-del-btn">Restore</button>`;
            row.querySelector(".ann-deleted-snip").textContent = '"' + snip + (String(rec.originalText || "").length > 56 ? "..." : "") + '"';
            row.querySelector(".restore-del-btn").addEventListener("click", () => restoreDeletedParagraph(rec.origKey));
            delList.appendChild(row);
          });
          draftCard.appendChild(delList);
        }
        list.appendChild(draftCard);
      }

      if (!annotations.length) {
        const emptyEl = document.createElement("div");
        emptyEl.className = "ann-drawer-empty";
        emptyEl.innerHTML =
          'No annotations yet.<br><br>Select any text (even multiple paragraphs) and <strong>right-click</strong> to annotate or edit, or toggle <strong>Edit Page</strong> to freely type, split with Enter, and add paragraphs.';
        list.appendChild(emptyEl);
        return;
      }
      const sorted = [...annotations].sort((a, b) => (a.paraNum || 0) - (b.paraNum || 0) || (a.createdAt || 0) - (b.createdAt || 0));
      sorted.forEach((ann) => {
        const card = document.createElement("div");
        card.className = "ann-card";
        card.dataset.color = ann.color || "yellow";
        const paraLabel = ann.paraNum ? "\u00b6" + ann.paraNum : "Selection";
        const isEdit = ann.kind === "edit";
        const isAnchored = Boolean(main.querySelector('[data-ann-id="' + ann.id + '"]'));
        card.innerHTML = `
          <div class="ann-card-top">
            <div><span class="ann-para-badge">${paraLabel}</span> ${isEdit ? '<span class="ann-kind-pill">Edit</span>' : ""}${ann.resolved ? ' <span class="ann-kind-pill">Resolved</span>' : !isAnchored ? ' <span class="ann-orphan-pill" title="Underlying original text was replaced or deleted in Free-Edit draft">Replaced in draft</span>' : ""}</div>
            <div class="ann-card-actions">
              <button type="button" class="ann-btn resolve-card-btn">${ann.resolved ? "Reopen" : "Resolve"}</button>
              ${isAnchored ? '<button type="button" class="ann-btn jump-btn">Jump</button>' : ""}
              ${isAnchored || !isEdit ? '<button type="button" class="ann-btn edit-card-btn">' + (isEdit ? "Re-edit" : "Edit") + "</button>" : ""}
              <button type="button" class="ann-btn danger del-card-btn">${isEdit ? "Remove" : "Delete"}</button>
            </div>
          </div>
          ${isEdit ? '<div class="ann-diff-orig"></div><div class="ann-diff-new"></div>' : '<div class="ann-card-quote"></div><div class="ann-card-note"></div>'}`;

        if (isEdit) {
          card.querySelector(".ann-diff-orig").textContent = ann.quote || "";
          card.querySelector(".ann-diff-new").textContent = ann.replacement || "";
          if (isAnchored) {
            card.querySelector(".ann-diff-new").style.cursor = "pointer";
            card.querySelector(".ann-diff-new").addEventListener("click", () => jumpToAnnotation(ann.id));
          }
        } else {
          card.querySelector(".ann-card-quote").textContent = '"' + ann.quote + '"';
          const noteEl = card.querySelector(".ann-card-note");
          if (ann.note) {
            noteEl.textContent = ann.note;
          } else {
            noteEl.remove();
          }
          if (isAnchored) {
            card.querySelector(".ann-card-quote").addEventListener("click", () => jumpToAnnotation(ann.id));
          }
        }

        const resolveBtn = card.querySelector(".resolve-card-btn");
        resolveBtn.addEventListener("click", async () => {
          const resolved = !ann.resolved;
          resolveBtn.disabled = true;
          await initialSync;
          if (syncEndpoint) {
            await pushToSync("PATCH", { id: ann.id, resolved });
          } else {
            setResolved(ann, resolved);
            cacheAnnotations();
          }
          resolveBtn.disabled = false;
        });
        const jumpBtn = card.querySelector(".jump-btn");
        if (jumpBtn) jumpBtn.addEventListener("click", () => jumpToAnnotation(ann.id));
        const editCardBtn = card.querySelector(".edit-card-btn");
        if (editCardBtn) {
          editCardBtn.addEventListener("click", () => {
            if (isAnchored) jumpToAnnotation(ann.id);
            if (isEdit) {
              const span = main.querySelector('.user-inline-edit[data-ann-id="' + ann.id + '"]');
              if (span) beginInlineEdit(null, null, ann, span);
              return;
            }
            const mark = main.querySelector('mark.user-ann[data-ann-id="' + ann.id + '"]');
            const rect = mark ? mark.getBoundingClientRect() : { left: 120, bottom: 120 };
            openViewer(ann.id, rect.left, rect.bottom + 8, true);
          });
        }
        card.querySelector(".del-card-btn").addEventListener("click", () => {
          unwrapMarks(ann.id);
          annotations = annotations.filter((a) => a.id !== ann.id);
          saveAnnotations();
          showToast(isEdit ? "Removed inline edit" : "Annotation removed");
        });
        list.appendChild(card);
      });
    }

    function openParagraphQuickMenu(p, x, y) {
      closeMenus();
      const paraLabel = p.dataset.para ? "\u00b6" + p.dataset.para : "Paragraph";
      const menu = document.createElement("div");
      menu.className = "ann-ctx-menu";
      menu.innerHTML = `
        <div class="ann-ctx-head">${paraLabel}</div>
        <button type="button" class="ann-ctx-btn primary act-edit-this"><span>Edit ${paraLabel}</span><span>\u270D</span></button>
        <button type="button" class="ann-ctx-btn act-add-below"><span>Insert paragraph below</span><span>+</span></button>
        <button type="button" class="ann-ctx-btn act-add-above"><span>Insert paragraph above</span><span>+</span></button>
        <button type="button" class="ann-ctx-btn act-add-sec-below"><span>Insert section below</span><span>+\u00a7</span></button>
        <button type="button" class="ann-ctx-btn act-add-sec-above"><span>Insert section above</span><span>+\u00a7</span></button>
        <button type="button" class="ann-ctx-btn danger act-del-this"><span>Delete paragraph (${paraLabel})</span><span>\u00d7</span></button>
        <button type="button" class="ann-ctx-btn act-toggle-edit"><span>${freeEditMode ? "Exit Edit Page" : "Edit Page (all paragraphs)"}</span></button>`;
      document.body.appendChild(menu);
      clampPosition(menu, x, y);
      activeMenu = menu;

      menu.querySelector(".act-edit-this").addEventListener("click", () => {
        closeMenus();
        if (!freeEditMode) setFreeEditMode(true);
        p.contentEditable = "true";
        p.spellcheck = true;
        lastFocusedEditable = p;
        lastFocusedHeading = null;
        const focusP = () => {
          if (!document.contains(p)) return;
          p.focus();
          placeCaretAtEnd(p);
        };
        focusP();
        requestAnimationFrame(focusP);
        showToast("Editing " + paraLabel);
      });
      menu.querySelector(".act-add-below").addEventListener("click", () => {
        closeMenus();
        insertNewParagraphNear(p, "after", true);
      });
      menu.querySelector(".act-add-above").addEventListener("click", () => {
        closeMenus();
        insertNewParagraphNear(p, "before", true);
      });
      menu.querySelector(".act-add-sec-below").addEventListener("click", () => {
        closeMenus();
        insertNewSectionNear(p, "after", true);
      });
      menu.querySelector(".act-add-sec-above").addEventListener("click", () => {
        closeMenus();
        insertNewSectionNear(p, "before", true);
      });
      menu.querySelector(".act-del-this").addEventListener("click", () => {
        closeMenus();
        deleteParagraph(p);
      });
      menu.querySelector(".act-toggle-edit").addEventListener("click", () => {
        closeMenus();
        setFreeEditMode(!freeEditMode);
      });
    }

    // Event wiring: Right-click on selected text (or on a ¶ badge / existing highlight)
    main.addEventListener("contextmenu", (e) => {
      // 1. Right-click directly on a ¶ number selects that whole paragraph cleanly
      const paraBadge = e.target.closest ? e.target.closest(".para-num") : null;
      if (paraBadge && paraBadge.parentElement) {
        e.preventDefault();
        const p = paraBadge.parentElement;
        const nodes = getCleanTextNodes(p);
        if (!nodes.length) {
          openParagraphQuickMenu(p, e.clientX, e.clientY);
          return;
        }
        const r = document.createRange();
        r.setStart(nodes[0], 0);
        r.setEnd(nodes[nodes.length - 1], nodes[nodes.length - 1].nodeValue.length);
        const serialized = serializeRange(r);
        if (serialized) openContextMenu(r, serialized, e.clientX, e.clientY);
        else openParagraphQuickMenu(p, e.clientX, e.clientY);
        return;
      }

      // 2. Right-click with an active non-empty text selection inside .article-main
      //    (includes macOS fallback when button=2 collapses selection before contextmenu fires)
      const clickedH2 = e.target.closest ? e.target.closest("h2[id]") : null;
      let rawRange = null;
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0 && !sel.isCollapsed && sel.toString().trim().length > 0) {
        const cand = sel.getRangeAt(0);
        if (main.contains(cand.commonAncestorContainer)) rawRange = cand.cloneRange();
      } else if (!clickedH2 && cachedSelectionRange && Date.now() - cachedSelectionAt < 10000) {
        const rect = cachedSelectionRange.getBoundingClientRect();
        const pad = 42;
        if (
          e.clientX >= rect.left - pad &&
          e.clientX <= rect.right + pad &&
          e.clientY >= rect.top - pad &&
          e.clientY <= rect.bottom + pad
        ) {
          rawRange = cachedSelectionRange.cloneRange();
        }
      }

      if (rawRange) {
        const serialized = serializeRange(rawRange);
        if (serialized && serialized.quote.length > 0) {
          e.preventDefault();
          openContextMenu(rawRange, serialized, e.clientX, e.clientY, clickedH2);
          return;
        }
      }

      // 3. Right-click on an existing highlight or inline edit opens its viewer/editor
      const existingEl = e.target.closest ? e.target.closest("mark.user-ann, .user-inline-edit") : null;
      if (existingEl && existingEl.dataset.annId && !existingEl.classList.contains("is-editing")) {
        e.preventDefault();
        openViewer(existingEl.dataset.annId, e.clientX, e.clientY, false);
        return;
      }

      // 4. Right-click anywhere inside a section heading (h2) or paragraph (except on links) opens quick actions
      const isLink = e.target.closest ? e.target.closest("a:not(.para-num)") : null;
      if (!isLink) {
        const h2El = e.target.closest ? e.target.closest("h2[id]") : null;
        if (h2El) {
          e.preventDefault();
          closeMenus();
          const isUserSec = h2El.dataset.userSection === "1";
          const menu = document.createElement("div");
          menu.className = "ann-ctx-menu";
          menu.innerHTML = `
            <div class="ann-ctx-head">${isUserSec ? "Added Section" : "Section Heading"}</div>
            <button type="button" class="ann-ctx-btn primary act-edit-h2"><span>Edit heading</span><span>\u270D</span></button>
            <button type="button" class="ann-ctx-btn act-add-para-h2"><span>Insert paragraph below</span><span>+</span></button>
            <button type="button" class="ann-ctx-btn act-add-sec-below-h2"><span>Insert section below</span><span>+\u00a7</span></button>
            <button type="button" class="ann-ctx-btn act-add-sec-above-h2"><span>Insert section above</span><span>+\u00a7</span></button>
            ${isUserSec ? '<button type="button" class="ann-ctx-btn danger act-del-sec-h2"><span>Delete added section</span><span>\u00d7</span></button>' : ""}
            <button type="button" class="ann-ctx-btn act-toggle-edit"><span>${freeEditMode ? "Exit Edit Page" : "Edit Page (all paragraphs)"}</span></button>`;
          document.body.appendChild(menu);
          clampPosition(menu, e.clientX, e.clientY);
          activeMenu = menu;
          menu.querySelector(".act-edit-h2").addEventListener("click", () => {
            closeMenus();
            focusEditableHeading(h2El);
          });
          menu.querySelector(".act-add-para-h2").addEventListener("click", () => {
            closeMenus();
            insertNewParagraphNear(h2El, "after", true);
          });
          menu.querySelector(".act-add-sec-below-h2").addEventListener("click", () => {
            closeMenus();
            insertNewSectionNear(h2El, "after", true);
          });
          menu.querySelector(".act-add-sec-above-h2").addEventListener("click", () => {
            closeMenus();
            insertNewSectionNear(h2El, "before", true);
          });
          const delSecBtn = menu.querySelector(".act-del-sec-h2");
          if (delSecBtn) {
            delSecBtn.addEventListener("click", () => {
              closeMenus();
              deleteAddedSection(h2El);
            });
          }
          menu.querySelector(".act-toggle-edit").addEventListener("click", () => {
            closeMenus();
            setFreeEditMode(!freeEditMode);
          });
          return;
        }
        const paraEl = e.target.closest ? e.target.closest("p.numbered-para") : null;
        if (paraEl) {
          e.preventDefault();
          openParagraphQuickMenu(paraEl, e.clientX, e.clientY);
          return;
        }
        const blockEl = e.target.closest ? e.target.closest(".article-main > figure, .article-main > .table-wrap, .article-main > .table-caption, .article-main > .scale-callout, .article-main > .widget-box") : null;
        if (blockEl) {
          e.preventDefault();
          closeMenus();
          let nearestPrev = blockEl.previousElementSibling;
          while (nearestPrev && !(nearestPrev.matches && nearestPrev.matches("h2[id], p.numbered-para:not(.user-draft-hidden)"))) {
            nearestPrev = nearestPrev.previousElementSibling;
          }
          let nearestNext = blockEl.nextElementSibling;
          while (nearestNext && !(nearestNext.matches && nearestNext.matches("h2[id], p.numbered-para:not(.user-draft-hidden)"))) {
            nearestNext = nearestNext.nextElementSibling;
          }
          const menu = document.createElement("div");
          menu.className = "ann-ctx-menu";
          menu.innerHTML = `
            <div class="ann-ctx-head">Article Block</div>
            ${nearestPrev ? '<button type="button" class="ann-ctx-btn primary act-blk-sec-above"><span>Insert section above</span><span>+\u00a7</span></button>' : ""}
            ${nearestNext ? '<button type="button" class="ann-ctx-btn act-blk-sec-below"><span>Insert section below</span><span>+\u00a7</span></button>' : ""}
            <button type="button" class="ann-ctx-btn act-toggle-edit"><span>${freeEditMode ? "Exit Edit Page" : "Edit Page (all paragraphs)"}</span></button>`;
          document.body.appendChild(menu);
          clampPosition(menu, e.clientX, e.clientY);
          activeMenu = menu;
          const bAbove = menu.querySelector(".act-blk-sec-above");
          if (bAbove && nearestPrev) {
            bAbove.addEventListener("click", () => {
              closeMenus();
              insertNewSectionNear(nearestPrev, "after", true);
            });
          }
          const bBelow = menu.querySelector(".act-blk-sec-below");
          if (bBelow && nearestNext) {
            bBelow.addEventListener("click", () => {
              closeMenus();
              insertNewSectionNear(nearestNext, "before", true);
            });
          }
          menu.querySelector(".act-toggle-edit").addEventListener("click", () => {
            closeMenus();
            setFreeEditMode(!freeEditMode);
          });
        }
      }
    });

    // Allow right-clicking any section heading in the left TOC to jump and edit that heading directly
    const tocListEl = document.querySelector(".toc-list");
    if (tocListEl) {
      tocListEl.addEventListener("contextmenu", (e) => {
        const link = e.target.closest ? e.target.closest('a[href^="#"]') : null;
        if (!link) return;
        const targetId = (link.getAttribute("href") || "").slice(1);
        const h2El = targetId ? document.getElementById(targetId) : null;
        if (!h2El || h2El.tagName !== "H2") return;
        e.preventDefault();
        closeMenus();
        const menu = document.createElement("div");
        menu.className = "ann-ctx-menu";
        menu.innerHTML = `
          <div class="ann-ctx-head">Section Heading</div>
          <button type="button" class="ann-ctx-btn primary act-edit-toc-h2"><span>Edit heading</span><span>\u270D</span></button>`;
        document.body.appendChild(menu);
        clampPosition(menu, e.clientX, e.clientY);
        activeMenu = menu;
        menu.querySelector(".act-edit-toc-h2").addEventListener("click", () => {
          closeMenus();
          h2El.scrollIntoView({ behavior: "smooth", block: "center" });
          focusEditableHeading(h2El);
        });
      });
    }

    // Left-click on an existing highlight or inline edit opens its viewer popover (disabled while Free-Edit Mode is on)
    main.addEventListener("click", (e) => {
      if (freeEditMode) return;
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) return;
      const target = e.target.closest ? e.target.closest("mark.user-ann, .user-inline-edit") : null;
      if (target && target.dataset.annId && !target.classList.contains("is-editing")) {
        e.stopPropagation();
        const rect = target.getBoundingClientRect();
        openViewer(target.dataset.annId, rect.left, rect.bottom + 8, false);
      }
    });

    // Dismiss menus/popovers on outside click or Escape
    document.addEventListener("mousedown", (e) => {
      if (activeMenu && !activeMenu.contains(e.target)) {
        activeMenu.remove();
        activeMenu = null;
      }
      if (fmtBar.classList.contains("open") && !fmtBar.contains(e.target) && !editDock.contains(e.target) && !getActiveEditableHost(e.target)) {
        hideFormatToolbar();
      }
      if (activePopover && !activePopover.contains(e.target) && !(e.target.closest && e.target.closest("mark.user-ann, .user-inline-edit"))) {
        stopActiveVoice();
        activePopover.remove();
        activePopover = null;
      }
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        closeMenus();
        hideFormatToolbar();
        cancelActiveInlineEdit();
        closeMultiEditor();
        toggleDrawer(false);
      }
    });

    // Restore free-form draft edits FIRST, re-index blocks, then restore highlights/inline edits onto live text
    applyDraftToDom();
    reindexAnnotationBlocks();
    restoreBatch(annotations);
    try {
      if (window.localStorage.getItem(EDIT_MODE_KEY) === "1") {
        setFreeEditMode(true);
      }
    } catch (_) {}
    updateCounts();
    renderDrawerList();
    const initialSync = initDiskSync();
  }

  function initCopyButtons() {
    document.querySelectorAll(".copy-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const pre = btn.parentElement.querySelector("pre");
        if (!pre) return;
        const text = pre.innerText;
        let copied = false;
        if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
          try {
            await navigator.clipboard.writeText(text);
            copied = true;
          } catch (_) {
            copied = false;
          }
        }
        if (!copied) {
          const ta = document.createElement("textarea");
          ta.value = text;
          ta.setAttribute("readonly", "");
          ta.style.position = "fixed";
          ta.style.opacity = "0";
          document.body.appendChild(ta);
          ta.select();
          try {
            copied = document.execCommand("copy");
          } catch (_) {
            copied = false;
          }
          document.body.removeChild(ta);
        }
        if (copied) {
          const orig = btn.textContent;
          btn.textContent = "Copied";
          setTimeout(() => { btn.textContent = orig; }, 1600);
        }
      });
    });
  }

  function initTocHighlight() {
    const links = Array.from(document.querySelectorAll(".toc-list a"));
    const targets = links
      .map((a) => document.querySelector(a.getAttribute("href")))
      .filter(Boolean);
    if (!targets.length || !("IntersectionObserver" in window)) return;
    const obs = new IntersectionObserver(
      (entries) => {
        entries.forEach((e) => {
          if (e.isIntersecting) {
            links.forEach((l) => l.classList.remove("active"));
            const active = links.find((l) => l.getAttribute("href") === "#" + e.target.id);
            if (active) active.classList.add("active");
          }
        });
      },
      { rootMargin: "-15% 0px -70% 0px" }
    );
    targets.forEach((t) => obs.observe(t));
  }


  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
