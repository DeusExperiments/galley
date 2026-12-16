import * as pdfjsLib from "/__galley/pdfjs/pdf.min.mjs";

pdfjsLib.GlobalWorkerOptions.workerSrc = "/__galley/pdfjs/pdf.worker.min.mjs";

const pagesHost = document.getElementById("pdf-pages-host");
const viewerScroll = document.getElementById("pdf-viewer-scroll");
const outlineList = document.getElementById("pdf-outline-list");
const pageGrid = document.getElementById("pdf-page-grid");
const curPageEl = document.getElementById("pdf-cur-page");
const totalPagesEl = document.getElementById("pdf-total-pages");
const zoomValEl = document.getElementById("pdf-zoom-val");
const docTitleEl = document.getElementById("pdf-doc-title");
const modePillEl = document.getElementById("pdf-mode-pill");
const synctexPillEl = document.getElementById("pdf-synctex-pill");
const rebuildBtn = document.getElementById("pdf-rebuild-btn");
const buildBanner = document.getElementById("pdf-build-banner");
const boxToggleBtn = document.getElementById("pdf-box-toggle");
const notesBtn = document.getElementById("pdf-notes-btn");
const historyBtn = document.getElementById("pdf-history-btn");
const drawer = document.getElementById("pdf-drawer");
const drawerTitle = document.getElementById("pdf-drawer-title");
const drawerList = document.getElementById("pdf-drawer-list");
const toastEl = document.getElementById("pdf-toast");
const project = document.querySelector("script[data-galley-project]").dataset.galleyProject;
const headers = { "Content-Type": "application/json", "X-Galley-Project": project };

const readingPosition = 0.3;
let pdfDoc = null;
let pageJump;
let zoomTimer;
let renderId = 0;
let docInfo = { mode: "pdf", title: "PDF Proof", hasSyncTex: false, texEntry: null };
let scale = 1.25;
let boxMode = false;
let annotations = [];
let draftState = null;
const pageViews = new Map();
const nearby = new Set();
let activePopup = null;
let toastTimer = null;

function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add("show");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove("show"), 2200);
}

function closePopup() {
  if (activePopup) {
    activePopup.remove();
    activePopup = null;
  }
}

function clampPopup(el, x, y) {
  const r = el.getBoundingClientRect();
  const nx = Math.min(Math.max(10, x), window.innerWidth - r.width - 10);
  const ny = Math.min(Math.max(60, y), window.innerHeight - r.height - 10);
  el.style.left = `${nx}px`;
  el.style.top = `${ny}px`;
}

function formatTag(ann) {
  const p = ann.page ? `p.${ann.page}` : "Selection";
  if (ann.texFile && ann.texLine) {
    return `${p} · ${ann.texFile}:${ann.texLine}`;
  }
  return p;
}

async function copyText(txt) {
  try {
    if (navigator.clipboard) {
      await navigator.clipboard.writeText(txt);
      return true;
    }
  } catch {}
  return false;
}

let saving = false;
async function saveReview(url, body, method = "POST") {
  if (saving) return showToast("A save is in progress. Try again in a moment.");
  saving = true;
  try {
    const res = await fetch(url, { method, headers, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(await res.text());
    return await res.json();
  } catch (err) {
    notesBtn.textContent = "Notes · Save failed";
    drawerTitle.textContent = "Annotations · Save failed";
    showToast(`Could not save: ${err.message}`);
  } finally {
    saving = false;
  }
}

async function syncAnnotations(next, method = "PUT") {
  const data = await saveReview("/api/annotations", method === "PUT" ? { annotations: next } : next, method);
  if (!data) return false;
  annotations = data.annotations;
  updateNotesUi();
  await renderAllAnnotationOverlays();
  return true;
}

async function loadState() {
  const [infoRes, annRes, draftRes] = await Promise.all([
    fetch("/api/pdf/info", { headers }),
    fetch("/api/annotations", { headers }),
    fetch("/api/draft", { headers }),
  ]);
  if ([infoRes, annRes, draftRes].some((res) => res.status === 409)) {
    buildBanner.hidden = false;
    buildBanner.textContent = "The active Galley project changed. Reload before editing.";
    return false;
  }
  if (infoRes.ok) docInfo = await infoRes.json();
  if (annRes.ok) {
    const d = await annRes.json();
    annotations = d.annotations || [];
  }
  if (draftRes.ok) {
    const d = await draftRes.json();
    draftState = d.draft || null;
  }
  docTitleEl.textContent = docInfo.title || docInfo.pdfName || "Galley PDF Studio";
  document.title = `${docTitleEl.textContent} · Galley`;
  modePillEl.textContent = docInfo.mode === "latex" ? "LaTeX + PDF" : "PDF";
  synctexPillEl.hidden = !docInfo.hasSyncTex;
  rebuildBtn.hidden = docInfo.mode !== "latex";
  updateNotesUi();
  return true;
}

function updateNotesUi() {
  const openCount = annotations.filter(a => !a.resolved).length;
  notesBtn.textContent = `Notes (${openCount}) · Synced`;
  drawerTitle.textContent = `Annotations (${openCount} open) · Live Disk Sync`;
  renderDrawer();
}

function formatAllMarkdown() {
  if (!annotations.length) return "# Galley Review Annotations\n\n_No annotations yet._\n";
  const lines = ["# Galley Review Annotations", ""];
  for (const ann of annotations) {
    const tag = `**${formatTag(ann)}**`;
    const q = (ann.quote || "").replace(/\s+/g, " ").trim();
    if (ann.kind === "edit") {
      lines.push(`- ${tag} (inline edit)`);
      lines.push(`  - Original: "${q}"`);
      lines.push(`  - Replacement: "${(ann.replacement || "").trim()}"`);
      if (ann.note) lines.push(`  - Comment: ${ann.note}`);
    } else if (ann.kind === "region" && !q) {
      lines.push(`- ${tag} (${ann.color || "teal"}, region)`);
      if (ann.note) lines.push(`  - Comment: ${ann.note}`);
    } else {
      lines.push(`- ${tag} (${ann.color || "yellow"}) > "${q}"`);
      if (ann.note) lines.push(`  - Comment: ${ann.note}`);
    }
    lines.push("  - ID: `" + ann.id + "` · " + (ann.resolved ? "Resolved" : "Open"));
  }
  return `${lines.join("\n")}\n`;
}

function renderDrawer() {
  drawerList.innerHTML = "";
  const texPatches = Array.isArray(draftState?.texPatches) ? draftState.texPatches : [];
  if (texPatches.length > 0) {
    const patchCard = document.createElement("div");
    patchCard.className = "pdf-card kind-edit";
    patchCard.innerHTML = `
      <div class="pdf-card-head">
        <span class="pdf-tag-pill">LaTeX Draft Patches (${texPatches.length})</span>
      </div>
      <div class="pdf-card-note">Synced to <code>.galley/draft.json</code> &amp; <code>.galley/draft.md</code></div>
    `;
    drawerList.appendChild(patchCard);
  }

  if (!annotations.length) {
    const empty = document.createElement("div");
    empty.style.cssText = "font-size:13px;color:#525866;padding:18px 6px;text-align:center;";
    empty.textContent = "Select text on any page and right-click, or use Box mode to mark figures and equations.";
    drawerList.appendChild(empty);
    return;
  }

  annotations.forEach((ann) => {
    const card = document.createElement("div");
    card.className = `pdf-card color-${ann.color || "yellow"}${ann.kind === "edit" ? " kind-edit" : ""}`;
    card.innerHTML = `
      <div class="pdf-card-head">
        <span class="pdf-tag-pill"></span>
        <div class="pdf-card-actions">
          <button type="button" class="pdf-mini-btn resolve-btn">${ann.resolved ? "Reopen" : "Resolve"}</button>
          <button type="button" class="pdf-mini-btn jump-btn">Jump</button>
          <button type="button" class="pdf-mini-btn del-btn danger">Delete</button>
        </div>
      </div>
      ${
        ann.kind === "edit"
          ? `<div class="pdf-diff-orig"></div><div class="pdf-diff-new"></div>`
          : ann.quote
            ? `<div class="pdf-card-quote"></div>`
            : `<div class="pdf-card-quote">[Figure / region box]</div>`
      }
      ${ann.note ? `<div class="pdf-card-note"></div>` : ""}
    `;
    card.querySelector(".pdf-tag-pill").textContent = formatTag(ann) + (ann.resolved ? " · Resolved" : "");
    if (ann.kind === "edit") {
      card.querySelector(".pdf-diff-orig").textContent = ann.quote || "";
      card.querySelector(".pdf-diff-new").textContent = ann.replacement || "";
    } else if (ann.quote) {
      card.querySelector(".pdf-card-quote").textContent = `"${ann.quote}"`;
    }
    if (ann.note) {
      card.querySelector(".pdf-card-note").textContent = ann.note;
    }
    card.querySelector(".resolve-btn").addEventListener("click", () =>
      syncAnnotations({ id: ann.id, resolved: !ann.resolved }, "PATCH")
    );
    card.querySelector(".jump-btn").addEventListener("click", () => jumpToAnnotation(ann));
    card.querySelector(".del-btn").addEventListener("click", async () => {
      if (!await syncAnnotations(annotations.filter((a) => a.id !== ann.id))) return;
      showToast("Removed annotation");
    });
    drawerList.appendChild(card);
  });
}

async function resolveSyncTexInverse(pageNum, normX, normY) {
  if (!docInfo.hasSyncTex) return null;
  const pv = pageViews.get(pageNum);
  if (!pv) return null;
  const xPt = normX * pv.baseWidth;
  const yPt = normY * pv.baseHeight;
  try {
    const res = await fetch(
      `/api/synctex/inverse?page=${pageNum}&x=${xPt.toFixed(2)}&y=${yPt.toFixed(2)}`, { headers },
    );
    if (!res.ok) return null;
    const data = await res.json();
    return data.location || null;
  } catch {
    return null;
  }
}

async function resolveSyncTexForward(file, line) {
  if (!docInfo.hasSyncTex || !file || !line) return null;
  try {
    const res = await fetch(
      `/api/synctex/forward?file=${encodeURIComponent(file)}&line=${encodeURIComponent(line)}`, { headers },
    );
    if (!res.ok) return null;
    const data = await res.json();
    return data.box || null;
  } catch {
    return null;
  }
}

function findQuoteRectsOnPage(pageNum, quote) {
  const pv = pageViews.get(pageNum);
  if (!pv || !quote) return null;
  const needle = quote.replace(/\s+/g, " ").trim().toLowerCase();
  if (needle.length < 4) return null;
  const spans = Array.from(pv.textLayer.querySelectorAll("span"));
  if (!spans.length) return null;

  let full = "";
  const map = [];
  for (const sp of spans) {
    const t = (sp.textContent || "").replace(/\s+/g, " ");
    if (!t) continue;
    const start = full.length;
    full += (full && !full.endsWith(" ") && !t.startsWith(" ") ? " " : "") + t;
    map.push({ sp, start, end: full.length });
  }
  const idx = full.toLowerCase().indexOf(needle);
  if (idx < 0) return null;
  const endIdx = idx + needle.length;
  const pageRect = pv.wrap.getBoundingClientRect();
  if (!pageRect.width || !pageRect.height) return null;

  const rects = [];
  for (const entry of map) {
    if (entry.end <= idx || entry.start >= endIdx) continue;
    const r = entry.sp.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    rects.push([
      (r.left - pageRect.left) / pageRect.width,
      (r.top - pageRect.top) / pageRect.height,
      r.width / pageRect.width,
      r.height / pageRect.height,
    ]);
  }
  return rects.length ? rects : null;
}

async function resolveAnnotationGeometry(ann) {
  if (ann.kind === "region" && Array.isArray(ann.region)) {
    if (ann.texFile && ann.texLine && docInfo.hasSyncTex) {
      const box = await resolveSyncTexForward(ann.texFile, ann.texLine);
      if (box && box.page && box.page !== ann.page) {
        return { page: box.page, rects: [ann.region] };
      }
    }
    return { page: ann.page || 1, rects: [ann.region] };
  }

  let targetPage = ann.page || 1;
  if (ann.texFile && ann.texLine && docInfo.hasSyncTex) {
    const box = await resolveSyncTexForward(ann.texFile, ann.texLine);
    if (box && box.page) {
      targetPage = box.page;
      const byQuote = findQuoteRectsOnPage(targetPage, ann.quote);
      if (byQuote) return { page: targetPage, rects: byQuote };
    }
  }

  const candidatePages = [targetPage, targetPage - 1, targetPage + 1].filter(
    (p) => p >= 1 && p <= (pdfDoc ? pdfDoc.numPages : 0),
  );
  for (const p of candidatePages) {
    const matched = findQuoteRectsOnPage(p, ann.quote);
    if (matched) return { page: p, rects: matched };
  }

  if (Array.isArray(ann.rects) && ann.rects.length > 0) {
    return { page: targetPage, rects: ann.rects };
  }

  if (ann.texFile && ann.texLine && docInfo.hasSyncTex) {
    const box = await resolveSyncTexForward(ann.texFile, ann.texLine);
    const pv = box ? pageViews.get(box.page) : null;
    if (box && pv) {
      return {
        page: box.page,
        rects: [[box.x / pv.baseWidth, box.y / pv.baseHeight, box.width / pv.baseWidth, box.height / pv.baseHeight]],
      };
    }
  }

  return { page: targetPage, rects: [] };
}

let overlayId = 0;
async function renderAllAnnotationOverlays() {
  const id = ++overlayId;
  for (const pv of pageViews.values()) {
    pv.annLayer.innerHTML = "";
  }
  for (const ann of annotations) {
    if (ann.resolved) continue;
    const geom = await resolveAnnotationGeometry(ann);
    if (id !== overlayId) return;
    const pv = pageViews.get(geom.page);
    if (!pv || !geom.rects.length) continue;

    geom.rects.forEach((rect) => {
      const [x, y, w, h] = rect;
      const el = document.createElement("div");
      el.className = `pdf-hl-rect color-${ann.color || "yellow"}${ann.kind === "edit" ? " kind-edit" : ""}${ann.kind === "region" ? " kind-region" : ""}`;
      el.dataset.annId = ann.id;
      el.style.left = `${(x * 100).toFixed(3)}%`;
      el.style.top = `${(y * 100).toFixed(3)}%`;
      el.style.width = `${(w * 100).toFixed(3)}%`;
      el.style.height = `${(h * 100).toFixed(3)}%`;
      el.title = ann.note || ann.quote || formatTag(ann);
      el.addEventListener("click", (ev) => {
        ev.stopPropagation();
        openViewer(ann, ev.clientX, ev.clientY);
      });
      pv.annLayer.appendChild(el);
    });
  }
}

function jumpToAnnotation(ann) {
  const el = pagesHost.querySelector(`.pdf-hl-rect[data-ann-id="${ann.id}"]`);
  const target = el || pageViews.get(ann.page || 1)?.wrap;
  if (!target) return;
  target.scrollIntoView({ behavior: "smooth", block: "center" });
  if (el) {
    el.classList.add("pulse");
    setTimeout(() => el.classList.remove("pulse"), 1400);
  }
}

function openComposer(draftAnn, x, y) {
  closePopup();
  let selectedColor = draftAnn.color || (draftAnn.kind === "region" ? "teal" : "yellow");
  const pop = document.createElement("div");
  pop.className = "pdf-popover";
  const isEdit = draftAnn.kind === "edit";
  pop.innerHTML = `
    <div class="pdf-pop-top">
      <span class="pdf-tag-pill"></span>
      <div class="pdf-swatches">
        <button type="button" class="pdf-swatch ${selectedColor === "yellow" ? "active" : ""}" data-color="yellow"></button>
        <button type="button" class="pdf-swatch ${selectedColor === "teal" ? "active" : ""}" data-color="teal"></button>
        <button type="button" class="pdf-swatch ${selectedColor === "pink" ? "active" : ""}" data-color="pink"></button>
        <button type="button" class="pdf-swatch ${selectedColor === "blue" ? "active" : ""}" data-color="blue"></button>
      </div>
    </div>
    ${draftAnn.quote ? `<div class="pdf-quote-box"></div>` : ""}
    ${isEdit ? `<textarea class="pdf-textarea repl-ta" placeholder="Proposed replacement text..."></textarea>` : ""}
    <textarea class="pdf-textarea note-ta" placeholder="${isEdit ? "Optional comment explaining the change..." : "Write a margin note..."}"></textarea>
    <div class="pdf-pop-actions">
      <button type="button" class="pdf-btn cancel-btn">Cancel</button>
      <button type="button" class="pdf-btn primary save-btn">Save</button>
    </div>
  `;
  pop.querySelector(".pdf-tag-pill").textContent = formatTag(draftAnn);
  if (draftAnn.quote) {
    pop.querySelector(".pdf-quote-box").textContent = `"${draftAnn.quote}"`;
  }
  const replTa = pop.querySelector(".repl-ta");
  if (replTa) replTa.value = draftAnn.replacement || draftAnn.quote || "";
  const noteTa = pop.querySelector(".note-ta");
  noteTa.value = draftAnn.note || "";

  pop.querySelectorAll(".pdf-swatch").forEach((sw) => {
    sw.addEventListener("click", () => {
      selectedColor = sw.dataset.color;
      pop.querySelectorAll(".pdf-swatch").forEach((b) => b.classList.toggle("active", b === sw));
    });
  });

  pop.querySelector(".cancel-btn").addEventListener("click", closePopup);
  pop.querySelector(".save-btn").addEventListener("click", async () => {
    const ann = {
      ...draftAnn,
      id: draftAnn.id || `ann-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      color: selectedColor,
      note: noteTa.value.trim(),
      ...(isEdit ? { replacement: replTa.value.trim() } : {}),
      createdAt: draftAnn.createdAt || Date.now(),
    };
    const next = draftAnn.id ? annotations.map((a) => a.id === ann.id ? ann : a) : [...annotations, ann];
    if (!await syncAnnotations(next)) return;
    if (activePopup === pop) closePopup();
    showToast(`Saved on ${formatTag(ann)}`);
  });

  document.body.appendChild(pop);
  clampPopup(pop, x, y);
  activePopup = pop;
  (replTa || noteTa).focus();
}

function openViewer(ann, x, y) {
  closePopup();
  const pop = document.createElement("div");
  pop.className = "pdf-popover";
  pop.innerHTML = `
    <div class="pdf-pop-top">
      <span class="pdf-tag-pill"></span>
    </div>
    ${
      ann.kind === "edit"
        ? `<div class="pdf-diff-orig"></div><div class="pdf-diff-new"></div>`
        : ann.quote
          ? `<div class="pdf-quote-box"></div>`
          : `<div class="pdf-quote-box">[Figure / region box]</div>`
    }
    ${ann.note ? `<div class="pdf-card-note" style="margin-bottom:10px;"></div>` : ""}
    <div class="pdf-pop-actions">
      ${ann.texFile && ann.texLine && docInfo.mode === "latex" ? `<button type="button" class="pdf-btn edit-tex-btn">Edit LaTeX</button>` : ""}
      <button type="button" class="pdf-btn danger del-btn">Delete</button>
      <button type="button" class="pdf-btn edit-btn">Edit</button>
      <button type="button" class="pdf-btn primary close-btn">Close</button>
    </div>
  `;
  pop.querySelector(".pdf-tag-pill").textContent = formatTag(ann);
  if (ann.kind === "edit") {
    pop.querySelector(".pdf-diff-orig").textContent = ann.quote || "";
    pop.querySelector(".pdf-diff-new").textContent = ann.replacement || "";
  } else if (ann.quote) {
    pop.querySelector(".pdf-quote-box").textContent = `"${ann.quote}"`;
  }
  if (ann.note) pop.querySelector(".pdf-card-note").textContent = ann.note;

  const editTexBtn = pop.querySelector(".edit-tex-btn");
  if (editTexBtn) {
    editTexBtn.addEventListener("click", () => openTexSourceEditor(ann.texFile, ann.texLine, x, y));
  }
  pop.querySelector(".del-btn").addEventListener("click", async () => {
    if (!await syncAnnotations(annotations.filter((a) => a.id !== ann.id))) return;
    if (activePopup === pop) closePopup();
    showToast("Deleted annotation");
  });
  pop.querySelector(".edit-btn").addEventListener("click", () => openComposer(ann, x, y));
  pop.querySelector(".close-btn").addEventListener("click", closePopup);

  document.body.appendChild(pop);
  clampPopup(pop, x, y);
  activePopup = pop;
}

async function openTexSourceEditor(texFile, texLine, x, y) {
  closePopup();
  const res = await fetch(
    `/api/latex/source?file=${encodeURIComponent(texFile)}&line=${encodeURIComponent(texLine)}&radius=5`, { headers },
  );
  if (!res.ok) {
    showToast("Could not load LaTeX source");
    return;
  }
  const src = await res.json();
  const pop = document.createElement("div");
  pop.className = "pdf-popover";
  pop.style.width = "min(520px, 94vw)";
  pop.innerHTML = `
    <div class="pdf-pop-top">
      <span class="pdf-tag-pill"></span>
      <span style="font-size:11px;color:#525866;">Lines ${src.startLine}–${src.endLine}</span>
    </div>
    <textarea class="pdf-textarea mono tex-ta"></textarea>
    <div class="pdf-pop-actions">
      <button type="button" class="pdf-btn cancel-btn">Cancel</button>
      <button type="button" class="pdf-btn save-draft-btn">Queue in Draft</button>
      <button type="button" class="pdf-btn primary apply-rebuild-btn">Apply &amp; Rebuild</button>
    </div>
  `;
  pop.querySelector(".pdf-tag-pill").textContent = `${src.file}:${src.line}`;
  const ta = pop.querySelector(".tex-ta");
  ta.value = src.snippet;

  pop.querySelector(".cancel-btn").addEventListener("click", closePopup);
  pop.querySelector(".save-draft-btn").addEventListener("click", async () => {
    const patch = {
      id: `tex-${Date.now().toString(36)}`,
      file: src.file,
      startLine: src.startLine,
      endLine: src.endLine,
      original: src.snippet,
      replacement: ta.value,
      createdAt: Date.now(),
    };
    const nextPatches = [...(Array.isArray(draftState?.texPatches) ? draftState.texPatches : []), patch];
    const data = await saveReview("/api/draft", { draft: { updatedAt: Date.now(), texPatches: nextPatches } });
    if (!data) return;
    draftState = data.draft;
    updateNotesUi();
    showToast(`Queued TeX edit for ${src.file}:${src.startLine}`);
    if (activePopup === pop) closePopup();
  });

  pop.querySelector(".apply-rebuild-btn").addEventListener("click", async () => {
    const data = await saveReview("/api/latex/source", {
      file: src.file,
      startLine: src.startLine,
      endLine: src.endLine,
      original: src.snippet,
      replacement: ta.value,
    });
    if (!data) return;
    if (activePopup === pop) closePopup();
    showToast(`Updated ${src.file} — rebuilding PDF...`);
  });

  document.body.appendChild(pop);
  clampPopup(pop, x, y);
  activePopup = pop;
  ta.focus();
}

let selectionFrame;
let selectionDrag;

function queueSelectionInGap(ev) {
  if (ev.buttons !== 1 || !document.caretPositionFromPoint) return;
  cancelAnimationFrame(selectionFrame);
  if (boxMode || ev.shiftKey) return;
  const { currentTarget: layer, target, clientX, clientY } = ev;
  const drag = selectionDrag ??= {};
  selectionFrame = requestAnimationFrame(() => adjustSelectionInGap(layer, drag, target, clientX, clientY));
}

function adjustSelectionInGap(layer, drag, target, clientX, clientY) {
  const sel = window.getSelection();
  if (!layer.isConnected || !sel) return;
  const start = drag.start;
  if (!layer.contains(start?.offsetNode ?? sel.anchorNode)) return;
  const end = gapCaret(layer, drag, target, clientX, clientY);
  if (start) {
    const focus = end ?? document.caretPositionFromPoint(clientX, clientY);
    if (focus && layer.contains(focus.offsetNode)) {
      sel.setBaseAndExtent(start.offsetNode, start.offset, focus.offsetNode, focus.offset);
    }
  } else if (end) {
    sel.extend(end.offsetNode, end.offset);
  }
}

function gapCaret(layer, drag, target, clientX, clientY) {
  if (target.matches("span")) {
    const hit = target.getBoundingClientRect();
    if (clientY >= hit.top && clientY <= hit.bottom && clientX >= hit.left && clientX <= hit.right) return;
  }

  // Keep the first gap's coordinates and offset for scrolling during this drag.
  const bounds = layer.getBoundingClientRect();
  if (drag.layer !== layer || drag.scale !== scale) {
    drag.layer = layer;
    drag.scale = scale;
    drag.bounds = bounds;
    drag.rects = Array.from(layer.querySelectorAll("span"), (span) => span.getBoundingClientRect());
  }
  const dxScroll = bounds.left - drag.bounds.left;
  const dyScroll = bounds.top - drag.bounds.top;
  const x = clientX - dxScroll;
  const y = clientY - dyScroll;
  let nearest;
  let minY = Infinity;
  let minX = Infinity;
  for (const r of drag.rects) {
    if (!r.width || !r.height) continue;
    const dx = Math.max(r.left - x, x - r.right, 0);
    const dy = Math.max(r.top - y, y - r.bottom, 0);
    if (dy < minY || (dy === minY && dx < minX)) {
      minY = dy;
      minX = dx;
      nearest = r;
    }
  }
  if (!nearest) return;
  const caret = document.caretPositionFromPoint(
    Math.max(nearest.left + 1, Math.min(x, nearest.right - 1)) + dxScroll,
    (nearest.top + nearest.bottom) / 2 + dyScroll,
  );
  if (caret && layer.contains(caret.offsetNode)) return caret;
}

function captureSelectionOnPage(pageNum) {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const quote = sel.toString().replace(/\s+/g, " ").trim();
  if (!quote) return null;
  const pv = pageViews.get(pageNum);
  if (!pv) return null;
  const range = sel.getRangeAt(0);
  if (!pv.wrap.contains(range.commonAncestorContainer)) return null;
  const pageRect = pv.wrap.getBoundingClientRect();
  const rawRects = Array.from(range.getClientRects()).filter((r) => r.width > 1 && r.height > 1);
  if (!rawRects.length) return null;
  const rects = rawRects.map((r) => [
    Math.max(0, (r.left - pageRect.left) / pageRect.width),
    Math.max(0, (r.top - pageRect.top) / pageRect.height),
    Math.min(1, r.width / pageRect.width),
    Math.min(1, r.height / pageRect.height),
  ]);
  return { page: pageNum, quote, rects };
}

async function openContextMenu(selInfo, x, y) {
  closePopup();
  const firstRect = selInfo.rects[0];
  const syncLoc = firstRect
    ? await resolveSyncTexInverse(selInfo.page, firstRect[0] + firstRect[2] * 0.5, firstRect[1] + firstRect[3] * 0.5)
    : null;

  const baseAnn = {
    targetKind: docInfo.mode === "latex" ? "latex" : "pdf",
    page: selInfo.page,
    quote: selInfo.quote,
    rects: selInfo.rects,
    ...(syncLoc ? { texFile: syncLoc.file, texLine: syncLoc.line } : {}),
  };

  const menu = document.createElement("div");
  menu.className = "pdf-ctx-menu";
  const snip = selInfo.quote.length > 34 ? `${selInfo.quote.slice(0, 34)}...` : selInfo.quote;
  menu.innerHTML = `
    <div class="pdf-ctx-head"></div>
    <button type="button" class="pdf-ctx-btn primary act-ann"><span>Add annotation</span><span>✎</span></button>
    <button type="button" class="pdf-ctx-btn act-edit"><span>Propose replacement</span><span>✍</span></button>
    ${syncLoc && docInfo.mode === "latex" ? `<button type="button" class="pdf-ctx-btn act-tex"><span>Edit LaTeX (${syncLoc.file}:${syncLoc.line})</span><span>{}</span></button>` : ""}
    <button type="button" class="pdf-ctx-btn act-hl"><span>Highlight only</span><span>●</span></button>
    <button type="button" class="pdf-ctx-btn act-copy"><span>Copy quote with ${formatTag(baseAnn)}</span></button>
  `;
  menu.querySelector(".pdf-ctx-head").textContent = `${formatTag(baseAnn)} · "${snip}"`;

  menu.querySelector(".act-ann").addEventListener("click", () => {
    openComposer({ ...baseAnn, kind: "highlight", color: "yellow" }, x, y);
  });
  menu.querySelector(".act-edit").addEventListener("click", () => {
    openComposer({ ...baseAnn, kind: "edit", color: "teal" }, x, y);
  });
  const texBtn = menu.querySelector(".act-tex");
  if (texBtn && syncLoc) {
    texBtn.addEventListener("click", () => openTexSourceEditor(syncLoc.file, syncLoc.line, x, y));
  }
  menu.querySelector(".act-hl").addEventListener("click", async () => {
    if (!await syncAnnotations([...annotations, {
      ...baseAnn,
      id: `ann-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      kind: "highlight",
      color: "yellow",
      note: "",
      createdAt: Date.now(),
    }])) return;
    if (activePopup === menu) {
      closePopup();
      window.getSelection()?.removeAllRanges();
    }
    showToast(`Highlighted on ${formatTag(baseAnn)}`);
  });
  menu.querySelector(".act-copy").addEventListener("click", async () => {
    await copyText(`[${formatTag(baseAnn)}] "${selInfo.quote}"`);
    closePopup();
    showToast(`Copied quote with ${formatTag(baseAnn)}`);
  });

  document.body.appendChild(menu);
  clampPopup(menu, x, y);
  activePopup = menu;
}

function attachBoxDrawing(wrap, pageNum) {
  let startX = 0;
  let startY = 0;
  let dragEl = null;

  wrap.addEventListener("mousedown", (ev) => {
    if (ev.button !== 0) return;
    if (!boxMode && !ev.shiftKey) return;
    ev.preventDefault();
    closePopup();
    const r = wrap.getBoundingClientRect();
    startX = ev.clientX - r.left;
    startY = ev.clientY - r.top;
    dragEl = document.createElement("div");
    dragEl.className = "pdf-drag-box";
    dragEl.style.left = `${startX}px`;
    dragEl.style.top = `${startY}px`;
    dragEl.style.width = "0px";
    dragEl.style.height = "0px";
    wrap.appendChild(dragEl);

    const onMove = (me) => {
      if (!dragEl) return;
      const cx = Math.max(0, Math.min(r.width, me.clientX - r.left));
      const cy = Math.max(0, Math.min(r.height, me.clientY - r.top));
      dragEl.style.left = `${Math.min(startX, cx)}px`;
      dragEl.style.top = `${Math.min(startY, cy)}px`;
      dragEl.style.width = `${Math.abs(cx - startX)}px`;
      dragEl.style.height = `${Math.abs(cy - startY)}px`;
    };

    const onUp = async (ue) => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      if (!dragEl) return;
      const bx = parseFloat(dragEl.style.left);
      const by = parseFloat(dragEl.style.top);
      const bw = parseFloat(dragEl.style.width);
      const bh = parseFloat(dragEl.style.height);
      dragEl.remove();
      dragEl = null;
      if (bw < 10 || bh < 10) return;

      const region = [bx / r.width, by / r.height, bw / r.width, bh / r.height];
      const syncLoc = await resolveSyncTexInverse(
        pageNum,
        region[0] + region[2] * 0.5,
        region[1] + region[3] * 0.5,
      );
      openComposer(
        {
          targetKind: docInfo.mode === "latex" ? "latex" : "pdf",
          kind: "region",
          page: pageNum,
          region,
          color: "teal",
          ...(syncLoc ? { texFile: syncLoc.file, texLine: syncLoc.line } : {}),
        },
        ue.clientX,
        ue.clientY,
      );
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  });
}

function renderOutline(outline) {
  outlineList.innerHTML = "";
  if (!outline || !outline.length) {
    const li = document.createElement("li");
    li.style.cssText = "font-size:12px;color:#525866;padding:4px 8px;";
    li.textContent = "No embedded outline";
    outlineList.appendChild(li);
    return;
  }
  const addItems = (items, depth = 0) => {
    for (const item of items) {
      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.style.paddingLeft = `${8 + depth * 12}px`;
      btn.textContent = item.title;
      btn.addEventListener("click", async () => {
        let dest = item.dest;
        if (typeof dest === "string") dest = await pdfDoc.getDestination(dest);
        if (Array.isArray(dest) && dest[0]) {
          const idx = await pdfDoc.getPageIndex(dest[0]);
          scrollToPage(idx + 1);
        }
      });
      li.appendChild(btn);
      outlineList.appendChild(li);
      if (item.items && item.items.length) addItems(item.items, depth + 1);
    }
  };
  addItems(outline);
}

function renderPageChips(numPages) {
  pageGrid.innerHTML = "";
  for (let p = 1; p <= numPages; p++) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = `pdf-page-chip${p === Number(curPageEl.textContent) ? " active" : ""}`;
    chip.dataset.page = String(p);
    chip.textContent = `p.${p}`;
    chip.addEventListener("click", () => scrollToPage(p));
    pageGrid.appendChild(chip);
  }
}

function scrollToPage(pageNum) {
  const pv = pageViews.get(pageNum);
  if (!pv) return;
  let top = viewerScroll.scrollTop + pv.wrap.getBoundingClientRect().top - viewerScroll.getBoundingClientRect().top;
  const bottom = viewerScroll.scrollHeight - viewerScroll.clientHeight;
  if (pageNum < pageViews.size && top >= bottom - 1) {
    top -= viewerScroll.clientHeight * readingPosition;
  }
  // Several pages can share a scroll position, especially when the whole PDF fits.
  top = Math.max(0, Math.min(top, bottom));
  pageJump = { top, pageNum };
  viewerScroll.scrollTo({ top, behavior: "smooth" });
  if (Math.abs(viewerScroll.scrollTop - top) < 1) syncCurrentPageFromScroll();
}

function syncCurrentPageFromScroll() {
  const previous = Number(curPageEl.textContent);
  let best;
  if (pageJump && Math.abs(viewerScroll.scrollTop - pageJump.top) < 1) {
    best = pageJump.pageNum;
  } else if (viewerScroll.scrollTop > 0 && viewerScroll.scrollTop + viewerScroll.clientHeight >= viewerScroll.scrollHeight - 1) {
    best = pageViews.size;
  } else {
    best = pageAtReadingPosition(previous);
  }
  if (!best || previous === best) return;
  curPageEl.textContent = String(best);
  pageGrid.children[previous - 1]?.classList.remove("active");
  pageGrid.children[best - 1]?.classList.add("active");
}

function pageAtReadingPosition(previous) {
  const scrollRect = viewerScroll.getBoundingClientRect();
  const midY = scrollRect.top + scrollRect.height * readingPosition;
  const current = pageViews.get(previous)?.wrap.getBoundingClientRect();
  if (current && current.top <= midY && midY <= current.bottom) return previous;
  let best = 1;
  let bestDist = Infinity;
  for (const [p, pv] of pageViews.entries()) {
    const r = pv.wrap.getBoundingClientRect();
    const d = Math.max(r.top - midY, midY - r.bottom, 0);
    if (d >= bestDist) break;
    bestDist = d;
    best = p;
    if (d === 0) break;
  }
  return best;
}

function renderText(view) {
  // Keep text searchable even after the page bitmap is released.
  return view.textReady ??= new pdfjsLib.TextLayer({
    textContentSource: view.page.streamTextContent(),
    container: view.textLayer,
    viewport: view.page.getViewport({ scale }),
  }).render().catch((err) => {
    if (view.wrap.isConnected) showToast(`Text unavailable on page ${view.wrap.dataset.page}: ${err.message}`);
  });
}

async function paintPage(view) {
  if (view.paintScale === scale) return;
  view.task?.cancel();
  view.paintScale = scale;
  const viewport = view.page.getViewport({ scale });
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const canvas = document.createElement("canvas");
  canvas.width = Math.floor(viewport.width * dpr);
  canvas.height = Math.floor(viewport.height * dpr);
  const task = view.page.render({
    canvasContext: canvas.getContext("2d"),
    viewport,
    transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
  });
  view.task = task;
  try {
    await task.promise;
    if (view.task !== task) return;
    view.task = null;
    view.wrap.querySelector("canvas")?.remove();
    view.wrap.prepend(canvas);
  } catch (err) {
    if (view.task !== task) return;
    view.task = null;
    view.paintScale = null;
    showToast(`PDF rendering failed: ${err.message}`);
  }
}

function releasePage(view) {
  view.task?.cancel();
  view.task = null;
  view.paintScale = null;
  view.wrap.querySelector("canvas")?.remove();
}

const pageObserver = new IntersectionObserver((entries) => {
  for (const { target, isIntersecting } of entries) {
    const view = pageViews.get(Number(target.dataset.page));
    if (view?.wrap !== target) continue;
    if (isIntersecting) {
      nearby.add(view);
      renderText(view);
      paintPage(view);
    } else if (nearby.delete(view)) {
      releasePage(view);
    }
  }
}, { root: viewerScroll, rootMargin: "100% 0px" });

function restorePosition(current, anchor) {
  pageJump = null;
  const next = pageViews.get(current)?.wrap.getBoundingClientRect();
  if (viewerScroll.scrollTop && anchor?.height && next) {
    const top = viewerScroll.getBoundingClientRect().top;
    viewerScroll.scrollTop += next.top - top + (top - anchor.top) * next.height / anchor.height;
  }
  syncCurrentPageFromScroll();
}

function zoom(delta) {
  const next = Math.min(2.5, Math.max(0.65, Number((scale + delta).toFixed(2))));
  if (scale === next) return;
  const current = Number(curPageEl.textContent);
  const anchor = pageViews.get(current)?.wrap.getBoundingClientRect();
  scale = next;
  zoomValEl.textContent = `${Math.round(scale * 100)}%`;
  // Scale the existing bitmap and PDF.js text together until zooming settles.
  pagesHost.style.setProperty("--scale-factor", String(scale));
  restorePosition(current, anchor);
  clearTimeout(zoomTimer);
  zoomTimer = setTimeout(() => nearby.forEach(paintPage), 120);
}

async function renderPdf() {
  const id = ++renderId;
  const doc = await pdfjsLib.getDocument({ url: `/__galley/document.pdf?t=${Date.now()}`, httpHeaders: headers }).promise;
  const pages = await Promise.all(Array.from({ length: doc.numPages }, (_, i) => doc.getPage(i + 1)));
  const outline = await doc.getOutline();
  if (id !== renderId) return doc.destroy();

  const current = Number(curPageEl.textContent);
  const anchor = pageViews.get(current)?.wrap.getBoundingClientRect();
  pageObserver.disconnect();
  nearby.forEach(releasePage);
  nearby.clear();
  pdfDoc?.destroy();
  pdfDoc = doc;
  totalPagesEl.textContent = String(doc.numPages);
  pagesHost.style.setProperty("--scale-factor", String(scale));
  pagesHost.innerHTML = "";
  pageViews.clear();

  renderPageChips(doc.numPages);
  renderOutline(outline);

  // Lay out every page in order before any asynchronous painting starts.
  for (const [index, page] of pages.entries()) {
    const p = index + 1;
    const baseVp = page.getViewport({ scale: 1 });

    const wrap = document.createElement("div");
    wrap.className = `pdf-page-wrap${boxMode ? " box-mode" : ""}`;
    wrap.dataset.page = String(p);
    wrap.style.width = `calc(${baseVp.width}px * var(--scale-factor))`;
    wrap.style.height = `calc(${baseVp.height}px * var(--scale-factor))`;

    const badge = document.createElement("div");
    badge.className = "pdf-page-badge";
    badge.textContent = `p.${p}`;

    const textLayer = document.createElement("div");
    textLayer.className = "textLayer";
    textLayer.addEventListener("mousemove", queueSelectionInGap);

    const annLayer = document.createElement("div");
    annLayer.className = "pdf-ann-layer";

    wrap.appendChild(badge);
    wrap.appendChild(textLayer);
    wrap.appendChild(annLayer);
    pagesHost.appendChild(wrap);

    wrap.addEventListener("contextmenu", async (ev) => {
      const selInfo = captureSelectionOnPage(p);
      if (selInfo) {
        ev.preventDefault();
        await openContextMenu(selInfo, ev.clientX, ev.clientY);
        return;
      }
      if (docInfo.mode === "latex" && docInfo.hasSyncTex) {
        ev.preventDefault();
        const r = wrap.getBoundingClientRect();
        const loc = await resolveSyncTexInverse(p, (ev.clientX - r.left) / r.width, (ev.clientY - r.top) / r.height);
        if (loc) {
          await openTexSourceEditor(loc.file, loc.line, ev.clientX, ev.clientY);
        }
      }
    });

    attachBoxDrawing(wrap, p);
    pageViews.set(p, {
      wrap,
      page,
      textLayer,
      annLayer,
      baseWidth: baseVp.width,
      baseHeight: baseVp.height,
    });
    pageObserver.observe(wrap);
  }

  restorePosition(current, anchor);
  for (const view of pageViews.values()) {
    await renderText(view);
    if (id !== renderId) return;
  }
  await renderAllAnnotationOverlays();
}

function connectLatexEvents() {
  if (docInfo.mode !== "latex") return;
  const es = new EventSource(`/api/latex/events?project=${project}`);
  es.addEventListener("compiled", async (ev) => {
    const info = JSON.parse(ev.data || "{}");
    if (info.ok) {
      buildBanner.hidden = true;
      docInfo.hasSyncTex = Boolean(info.hasSyncTex);
      synctexPillEl.hidden = !docInfo.hasSyncTex;
      await renderPdf();
      showToast(`Rebuilt PDF (${info.durationMs || 0} ms)`);
    } else {
      buildBanner.hidden = false;
      buildBanner.classList.remove("ok");
      buildBanner.textContent = info.errorSummary || "LaTeX build failed";
    }
  });
}

document.getElementById("pdf-prev-page").addEventListener("click", () => {
  const cur = Number(curPageEl.textContent) || 1;
  if (cur > 1) scrollToPage(cur - 1);
});
document.getElementById("pdf-next-page").addEventListener("click", () => {
  const cur = Number(curPageEl.textContent) || 1;
  if (pdfDoc && cur < pdfDoc.numPages) scrollToPage(cur + 1);
});
document.getElementById("pdf-zoom-in").addEventListener("click", () => zoom(0.15));
document.getElementById("pdf-zoom-out").addEventListener("click", () => zoom(-0.15));
boxToggleBtn.addEventListener("click", () => {
  boxMode = !boxMode;
  boxToggleBtn.classList.toggle("active", boxMode);
  pageViews.forEach((pv) => pv.wrap.classList.toggle("box-mode", boxMode));
  showToast(boxMode ? "Box mode on — drag on any page" : "Box mode off");
});
notesBtn.addEventListener("click", () => drawer.classList.toggle("open"));
document.getElementById("pdf-drawer-close").addEventListener("click", () => drawer.classList.remove("open"));
historyBtn.addEventListener("click", () => {
  if (typeof window.__openGalleyHistory === "function") window.__openGalleyHistory();
});
document.getElementById("pdf-copy-md").addEventListener("click", async () => {
  if (await copyText(formatAllMarkdown())) showToast("Copied all annotations as Markdown");
});
document.getElementById("pdf-export-json").addEventListener("click", () => {
  const blob = new Blob([JSON.stringify(annotations, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "galley-annotations.json";
  a.click();
  URL.revokeObjectURL(url);
});
document.getElementById("pdf-clear-all").addEventListener("click", async () => {
  if (await syncAnnotations([])) showToast("Cleared annotations");
});
rebuildBtn.addEventListener("click", async () => {
  rebuildBtn.disabled = true;
  try {
    const res = await fetch("/api/latex/compile", { method: "POST", headers });
    if (!res.ok) return showToast(await res.text());
    const data = await res.json();
    if (!data.ok) {
      buildBanner.hidden = false;
      buildBanner.classList.remove("ok");
      buildBanner.textContent = data.errorSummary || "LaTeX build failed";
    } else {
      buildBanner.hidden = true;
    }
  } finally {
    rebuildBtn.disabled = false;
  }
});

viewerScroll.addEventListener("scroll", syncCurrentPageFromScroll, { passive: true });
viewerScroll.addEventListener("scrollend", () => { pageJump = null; });
document.addEventListener("mousedown", (ev) => {
  cancelAnimationFrame(selectionFrame);
  selectionDrag = null;
  if (activePopup && !activePopup.contains(ev.target)) closePopup();
  if (ev.button !== 0 || boxMode || ev.shiftKey || !document.caretPositionFromPoint) return;
  const layer = ev.target.closest(".textLayer");
  if (!layer) return;
  // A native drag from whitespace can start at the end of the entire page.
  selectionDrag = {};
  selectionDrag.start = gapCaret(layer, selectionDrag, ev.target, ev.clientX, ev.clientY);
});
document.addEventListener("mouseup", () => { selectionDrag = null; });
document.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape") closePopup();
});

(async () => {
  if (!await loadState()) return;
  connectLatexEvents();
  if (docInfo.buildError) {
    buildBanner.hidden = false;
    buildBanner.textContent = docInfo.buildError;
    pagesHost.textContent = "Fix the LaTeX source and rebuild to view the PDF.";
  } else {
    await renderPdf();
  }
})();
