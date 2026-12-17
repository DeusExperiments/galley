import * as pdfjsLib from "/__galley/pdfjs/pdf.min.mjs";
import { createProofInline } from "/__galley/proof-inline.js";
import "/__galley/review-ui.js";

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

let pdfDoc = null;
let docInfo = {
  mode: "pdf",
  title: "PDF Proof",
  hasSyncTex: false,
  texEntry: null,
};
let scale = 1.25;
let fitInitialPage = true;
let boxMode = false;
let annotations = [];
let persistedAnnotations = [];
let draftState = null;
let pageViews = new Map();
let activePopup = null;
let toastTimer = null;
const embedded = window.parent !== window;
const proofInline = createProofInline({
  embedded,
  mode: () => docInfo.mode,
  pages: () => pageViews,
  scale: () => scale,
  boxMode: () => boxMode,
  inverse: resolveSyncTexInverse,
  toast: showToast,
  render: () => renderPdf(true),
});
window.GalleyProofInline = proofInline;
if (embedded) {
  document.body.classList.add("pdf-embedded");
  const contents = document.createElement("button");
  contents.className = "pdf-btn";
  contents.textContent = "Contents";
  contents.onclick = () => document.body.classList.toggle("pdf-show-outline");
  document.querySelector(".pdf-controls").prepend(contents);
}
function notifyParent(type, annotation) {
  if (embedded)
    window.parent.postMessage({ type, annotation }, location.origin);
}
function appendMedia(host, ann) {
  if (!/^assets\/galley\/[\w.-]+$/.test(ann.mediaPath || "")) return;
  const img = document.createElement("img");
  img.src = "/" + ann.mediaPath;
  img.alt = ann.note || "Attached media";
  img.style.cssText = "max-width:100%;max-height:240px;object-fit:contain";
  host.append(img);
}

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

async function syncAnnotations(method = "PUT") {
  const res = await fetch("/api/annotations", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      changes: {
        upsert: annotations.filter(
          (a) =>
            JSON.stringify(a) !==
            JSON.stringify(persistedAnnotations.find((old) => old.id === a.id)),
        ),
        deleteIds: persistedAnnotations
          .filter((old) => !annotations.some((a) => a.id === old.id))
          .map((a) => a.id),
      },
    }),
  });
  if (res.ok) {
    const data = await res.json();
    annotations = data.annotations || annotations;
    persistedAnnotations = structuredClone(annotations);
  }
  updateNotesUi();
  await renderAllAnnotationOverlays();
  notifyParent("galley:notes-changed");
}

async function loadState() {
  const [infoRes, annRes, draftRes] = await Promise.all([
    fetch("/api/pdf/info"),
    fetch("/api/annotations"),
    fetch("/api/draft"),
  ]);
  if (infoRes.ok) docInfo = await infoRes.json();
  if (annRes.ok) {
    const d = await annRes.json();
    annotations = d.annotations || [];
    persistedAnnotations = structuredClone(annotations);
  }
  if (draftRes.ok) {
    const d = await draftRes.json();
    draftState = d.draft || null;
  }
  docTitleEl.textContent =
    docInfo.title || docInfo.pdfName || "Galley PDF Studio";
  document.title = `${docTitleEl.textContent} · Galley`;
  modePillEl.textContent = docInfo.mode === "latex" ? "LaTeX + PDF" : "PDF";
  synctexPillEl.hidden = !docInfo.hasSyncTex;
  rebuildBtn.hidden = docInfo.mode !== "latex";
  updateNotesUi();
}

function updateNotesUi() {
  notesBtn.textContent = `Notes (${annotations.length}) · Synced`;
  drawerTitle.textContent = `Annotations (${annotations.length}) · Live Disk Sync`;
  renderDrawer();
}

function formatAllMarkdown() {
  if (!annotations.length)
    return "# Galley Review Annotations\n\n_No annotations yet._\n";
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
  }
  return `${lines.join("\n")}\n`;
}

function renderDrawer() {
  drawerList.innerHTML = "";
  const texPatches = Array.isArray(draftState?.texPatches)
    ? draftState.texPatches
    : [];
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
    empty.style.cssText =
      "font-size:13px;color:#525866;padding:18px 6px;text-align:center;";
    empty.textContent =
      "Select text on any page and right-click, or use Box mode to mark figures and equations.";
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
    card.querySelector(".pdf-tag-pill").textContent = formatTag(ann);
    if (ann.kind === "edit") {
      card.querySelector(".pdf-diff-orig").textContent = ann.quote || "";
      card.querySelector(".pdf-diff-new").textContent = ann.replacement || "";
    } else if (ann.quote) {
      card.querySelector(".pdf-card-quote").textContent = `"${ann.quote}"`;
    }
    if (ann.note) {
      card.querySelector(".pdf-card-note").textContent = ann.note;
    }
    card
      .querySelector(".jump-btn")
      .addEventListener("click", () => jumpToAnnotation(ann));
    card.querySelector(".del-btn").addEventListener("click", async () => {
      annotations = annotations.filter((a) => a.id !== ann.id);
      await syncAnnotations("PUT");
      showToast("Removed annotation");
    });
    appendMedia(card, ann);
    drawerList.appendChild(card);
  });
}

async function resolveSyncTexInverse(pageNum, normX, normY, quote = "") {
  if (!docInfo.hasSyncTex) return null;
  const pv = pageViews.get(pageNum);
  if (!pv) return null;
  const xPt = normX * pv.baseWidth;
  const yPt = normY * pv.baseHeight;
  try {
    const res = await fetch(
      `/api/synctex/inverse?page=${pageNum}&x=${xPt.toFixed(2)}&y=${yPt.toFixed(2)}&quote=${encodeURIComponent(quote)}`,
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
      `/api/synctex/forward?file=${encodeURIComponent(file)}&line=${encodeURIComponent(line)}`,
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
        rects: [
          [
            box.x / pv.baseWidth,
            box.y / pv.baseHeight,
            box.width / pv.baseWidth,
            box.height / pv.baseHeight,
          ],
        ],
      };
    }
  }

  return { page: targetPage, rects: [] };
}

async function renderAllAnnotationOverlays() {
  for (const pv of pageViews.values()) {
    pv.annLayer.innerHTML = "";
  }
  for (const ann of annotations) {
    const geom = await resolveAnnotationGeometry(ann);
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

function openInlineEditor(annotation, x, y) {
  closePopup();
  void proofInline.start(annotation, { x, y });
}
function openComposer(draftAnn, x, y) {
  draftAnn.document ||= draftAnn.texFile || docInfo.texEntry || docInfo.pdfName;
  notifyParent("galley:selection", draftAnn);
  closePopup();
  let selectedColor =
    draftAnn.color || (draftAnn.kind === "region" ? "teal" : "yellow");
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
      pop
        .querySelectorAll(".pdf-swatch")
        .forEach((b) => b.classList.toggle("active", b === sw));
    });
  });

  pop.querySelector(".cancel-btn").addEventListener("click", closePopup);
  pop.querySelector(".save-btn").addEventListener("click", async () => {
    const ann = {
      ...draftAnn,
      id:
        draftAnn.id ||
        `ann-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      color: selectedColor,
      note: noteTa.value.trim(),
      ...(isEdit ? { replacement: replTa.value.trim() } : {}),
      createdAt: draftAnn.createdAt || Date.now(),
    };
    const idx = annotations.findIndex((a) => a.id === ann.id);
    if (idx >= 0) annotations[idx] = ann;
    else annotations.push(ann);
    closePopup();
    await syncAnnotations("PUT");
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

  appendMedia(pop, ann);
  const editTexBtn = pop.querySelector(".edit-tex-btn");
  if (editTexBtn) {
    editTexBtn.addEventListener("click", () =>
      openTexSourceEditor(ann.texFile, ann.texLine, x, y),
    );
  }
  pop.querySelector(".del-btn").addEventListener("click", async () => {
    annotations = annotations.filter((a) => a.id !== ann.id);
    closePopup();
    await syncAnnotations("PUT");
    showToast("Deleted annotation");
  });
  pop
    .querySelector(".edit-btn")
    .addEventListener("click", () => openComposer(ann, x, y));
  pop.querySelector(".close-btn").addEventListener("click", closePopup);

  document.body.appendChild(pop);
  clampPopup(pop, x, y);
  activePopup = pop;
}

async function openTexSourceEditor(texFile, texLine, x, y) {
  closePopup();
  const res = await fetch(
    `/api/latex/source?file=${encodeURIComponent(texFile)}&line=${encodeURIComponent(texLine)}&radius=5`,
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
    const nextPatches = [
      ...(Array.isArray(draftState?.texPatches) ? draftState.texPatches : []),
      patch,
    ];
    const r = await fetch("/api/draft", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        draft: { updatedAt: Date.now(), texPatches: nextPatches },
      }),
    });
    if (r.ok) {
      const d = await r.json();
      draftState = d.draft;
      updateNotesUi();
      showToast(`Queued TeX edit for ${src.file}:${src.startLine}`);
    }
    closePopup();
  });

  pop
    .querySelector(".apply-rebuild-btn")
    .addEventListener("click", async () => {
      const r = await fetch("/api/latex/source", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          file: src.file,
          startLine: src.startLine,
          endLine: src.endLine,
          original: src.snippet,
          replacement: ta.value,
        }),
      });
      closePopup();
      if (r.ok) {
        showToast(`Updated ${src.file} — rebuilding PDF...`);
      } else {
        showToast(`Edit failed: ${await r.text()}`);
      }
    });

  document.body.appendChild(pop);
  clampPopup(pop, x, y);
  activePopup = pop;
  ta.focus();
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
  const rawRects = Array.from(range.getClientRects()).filter(
    (r) => r.width > 1 && r.height > 1,
  );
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
    ? await resolveSyncTexInverse(
        selInfo.page,
        firstRect[0] + firstRect[2] * 0.5,
        firstRect[1] + firstRect[3] * 0.5,
        selInfo.quote,
      )
    : null;

  const baseAnn = {
    targetKind: docInfo.mode === "latex" ? "latex" : "pdf",
    document: syncLoc?.file || docInfo.texEntry || docInfo.pdfName,
    page: selInfo.page,
    quote: selInfo.quote,
    rects: selInfo.rects,
    ...(syncLoc ? { texFile: syncLoc.file, texLine: syncLoc.line } : {}),
  };

  const menu = document.createElement("div");
  menu.className = "pdf-ctx-menu";
  const snip =
    selInfo.quote.length > 34
      ? `${selInfo.quote.slice(0, 34)}...`
      : selInfo.quote;
  menu.innerHTML = `
    <div class="pdf-ctx-head"></div>
    ${embedded ? `<button type="button" class="pdf-ctx-btn act-agent">Ask agent</button><button type="button" class="pdf-ctx-btn act-direct">Edit text inline</button>` : ""}
    <button type="button" class="pdf-ctx-btn primary act-ann"><span>Add annotation</span><span>✎</span></button>
    <button type="button" class="pdf-ctx-btn act-edit"><span>Propose replacement</span><span>✍</span></button>
    ${syncLoc && docInfo.mode === "latex" ? `<button type="button" class="pdf-ctx-btn act-tex"><span>Edit LaTeX (${syncLoc.file}:${syncLoc.line})</span><span>{}</span></button>` : ""}
    <button type="button" class="pdf-ctx-btn act-hl"><span>Highlight only</span><span>●</span></button>
    <button type="button" class="pdf-ctx-btn act-copy"><span>Copy quote with ${formatTag(baseAnn)}</span></button>
  `;
  menu.querySelector(".pdf-ctx-head").textContent =
    `${formatTag(baseAnn)} · "${snip}"`;

  menu.querySelector(".act-direct")?.addEventListener("click", () => {
    openInlineEditor(baseAnn, x, y);
  });
  menu.querySelector(".act-agent")?.addEventListener("click", () => {
    closePopup();
    notifyParent("galley:ask", baseAnn);
  });
  menu.querySelector(".act-ann").addEventListener("click", () => {
    openComposer({ ...baseAnn, kind: "highlight", color: "yellow" }, x, y);
  });
  menu.querySelector(".act-edit").addEventListener("click", () => {
    openComposer({ ...baseAnn, kind: "edit", color: "teal" }, x, y);
  });
  const texBtn = menu.querySelector(".act-tex");
  if (texBtn && syncLoc) {
    texBtn.addEventListener("click", () =>
      openTexSourceEditor(syncLoc.file, syncLoc.line, x, y),
    );
  }
  menu.querySelector(".act-hl").addEventListener("click", async () => {
    annotations.push({
      ...baseAnn,
      id: `ann-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      kind: "highlight",
      color: "yellow",
      note: "",
      createdAt: Date.now(),
    });
    closePopup();
    window.getSelection()?.removeAllRanges();
    await syncAnnotations("PUT");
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

async function renderOutline() {
  outlineList.innerHTML = "";
  const outline = await pdfDoc.getOutline();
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
    chip.className = `pdf-page-chip${p === 1 ? " active" : ""}`;
    chip.dataset.page = String(p);
    chip.textContent = `p.${p}`;
    chip.addEventListener("click", () => scrollToPage(p));
    pageGrid.appendChild(chip);
  }
}

function scrollToPage(pageNum) {
  const pv = pageViews.get(pageNum);
  if (pv) pv.wrap.scrollIntoView({ behavior: "smooth", block: "start" });
}

function syncCurrentPageFromScroll() {
  const scrollRect = viewerScroll.getBoundingClientRect();
  const midY = scrollRect.top + scrollRect.height * 0.3;
  let best = 1;
  let bestDist = Infinity;
  for (const [p, pv] of pageViews.entries()) {
    const r = pv.wrap.getBoundingClientRect();
    const d = Math.abs(r.top - midY);
    if (d < bestDist) {
      bestDist = d;
      best = p;
    }
  }
  curPageEl.textContent = String(best);
  pageGrid.querySelectorAll(".pdf-page-chip").forEach((c) => {
    c.classList.toggle("active", Number(c.dataset.page) === best);
  });
}

async function renderPdf(preserveScroll = false) {
  if (proofInline.isEditing()) {
    proofInline.deferRender();
    return;
  }
  const prevScrollTop = viewerScroll.scrollTop;
  const cacheBust = Date.now();
  const loadingTask = pdfjsLib.getDocument(
    `/ __galley/document.pdf?t=${cacheBust}`.replace("/ ", "/"),
  );
  pdfDoc = await loadingTask.promise;

  totalPagesEl.textContent = String(pdfDoc.numPages);
  zoomValEl.textContent = `${Math.round(scale * 100)}%`;
  pagesHost.innerHTML = "";
  pageViews.clear();

  renderPageChips(pdfDoc.numPages);
  await renderOutline();

  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  for (let p = 1; p <= pdfDoc.numPages; p++) {
    const page = await pdfDoc.getPage(p);
    const baseVp = page.getViewport({ scale: 1 });
    if (embedded && fitInitialPage) {
      scale = Math.max(
        0.35,
        Math.min(1.25, (viewerScroll.clientWidth - 48) / baseVp.width),
      );
      fitInitialPage = false;
      zoomValEl.textContent = `${Math.round(scale * 100)}%`;
    }
    const vp = page.getViewport({ scale });

    const wrap = document.createElement("div");
    wrap.className = `pdf-page-wrap${boxMode ? " box-mode" : ""}`;
    wrap.dataset.page = String(p);
    wrap.style.width = `${vp.width}px`;
    wrap.style.height = `${vp.height}px`;
    wrap.style.setProperty("--scale-factor", String(scale));

    const badge = document.createElement("div");
    badge.className = "pdf-page-badge";
    badge.textContent = `p.${p}`;

    const canvas = document.createElement("canvas");
    canvas.width = Math.floor(vp.width * dpr);
    canvas.height = Math.floor(vp.height * dpr);
    canvas.style.width = `${vp.width}px`;
    canvas.style.height = `${vp.height}px`;

    const textLayer = document.createElement("div");
    textLayer.className = "textLayer";

    const annLayer = document.createElement("div");
    annLayer.className = "pdf-ann-layer";

    wrap.appendChild(badge);
    wrap.appendChild(canvas);
    wrap.appendChild(textLayer);
    wrap.appendChild(annLayer);
    pagesHost.appendChild(wrap);

    const ctx = canvas.getContext("2d");
    await page.render({
      canvasContext: ctx,
      viewport: vp,
      transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
    }).promise;

    const textContent = await page.getTextContent();
    const tl = new pdfjsLib.TextLayer({
      textContentSource: textContent,
      container: textLayer,
      viewport: vp,
    });
    await tl.render();
    textContent.items
      .filter((item) => "str" in item)
      .forEach((item, index) => {
        const span = tl.textDivs[index];
        if (!span) return;
        try {
          const font = page.commonObjs.get(item.fontName);
          if (
            font.fallbackName === "serif" ||
            /Times|Roman|CMR|CMTI|CMBX|Palatino|Garamond|Georgia/i.test(
              font.name || "",
            )
          )
            span.dataset.proofFont = '"Times New Roman", serif';
          else if (/Courier|Mono|CMTT/i.test(font.name || ""))
            span.dataset.proofFont = "ui-monospace, monospace";
        } catch {
          /* Keep PDF.js's fallback when a font has no accessible metadata. */
        }
      });

    wrap.addEventListener("mouseup", () => {
      const annotation = captureSelectionOnPage(p);
      if (annotation) notifyParent("galley:selection", annotation);
    });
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
        const loc = await resolveSyncTexInverse(
          p,
          (ev.clientX - r.left) / r.width,
          (ev.clientY - r.top) / r.height,
        );
        if (loc) {
          await openTexSourceEditor(loc.file, loc.line, ev.clientX, ev.clientY);
        }
      }
    });

    wrap.addEventListener("dragover", (e) => {
      if (e.dataTransfer.types.includes("text/galley-figure"))
        e.preventDefault();
    });
    wrap.addEventListener("drop", (e) => {
      const id = e.dataTransfer.getData("text/galley-figure");
      if (!id) return;
      e.preventDefault();
      const r = wrap.getBoundingClientRect();
      window.parent.postMessage(
        {
          type: "galley:latex-move",
          id,
          position: {
            page: p,
            x: ((e.clientX - r.left) / r.width) * baseVp.width,
            y: ((e.clientY - r.top) / r.height) * baseVp.height,
          },
        },
        location.origin,
      );
    });
    attachBoxDrawing(wrap, p);
    pageViews.set(p, {
      wrap,
      textLayer,
      annLayer,
      baseWidth: baseVp.width,
      baseHeight: baseVp.height,
    });
    proofInline.attach(p, pageViews.get(p));
  }

  if (preserveScroll) viewerScroll.scrollTop = prevScrollTop;
  await renderAllAnnotationOverlays();
  syncCurrentPageFromScroll();
  paintLayout();
  proofInline.paintReview();
  notifyParent("galley:proof-ready");
}

function connectLatexEvents() {
  if (docInfo.mode !== "latex") return;
  const es = new EventSource("/api/latex/events");
  es.addEventListener("compiled", async (ev) => {
    const info = JSON.parse(ev.data || "{}");
    if (info.ok) {
      buildBanner.hidden = true;
      docInfo.hasSyncTex = Boolean(info.hasSyncTex);
      synctexPillEl.hidden = !docInfo.hasSyncTex;
      await renderPdf(true);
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
document.getElementById("pdf-zoom-in").addEventListener("click", () => {
  scale = Math.min(2.5, Number((scale + 0.15).toFixed(2)));
  renderPdf(true);
});
document.getElementById("pdf-zoom-out").addEventListener("click", () => {
  scale = Math.max(0.65, Number((scale - 0.15).toFixed(2)));
  renderPdf(true);
});
boxToggleBtn.addEventListener("click", () => {
  boxMode = !boxMode;
  boxToggleBtn.classList.toggle("active", boxMode);
  pageViews.forEach((pv) => pv.wrap.classList.toggle("box-mode", boxMode));
  showToast(boxMode ? "Box mode on — drag on any page" : "Box mode off");
});
notesBtn.addEventListener("click", () => drawer.classList.toggle("open"));
document
  .getElementById("pdf-drawer-close")
  .addEventListener("click", () => drawer.classList.remove("open"));
historyBtn.addEventListener("click", () => {
  if (typeof window.__openGalleyHistory === "function")
    window.__openGalleyHistory();
});
document.getElementById("pdf-copy-md").addEventListener("click", async () => {
  if (await copyText(formatAllMarkdown()))
    showToast("Copied all annotations as Markdown");
});
document.getElementById("pdf-export-json").addEventListener("click", () => {
  const blob = new Blob([JSON.stringify(annotations, null, 2)], {
    type: "application/json",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "galley-annotations.json";
  a.click();
  URL.revokeObjectURL(url);
});
document.getElementById("pdf-clear-all").addEventListener("click", async () => {
  annotations = [];
  await syncAnnotations("PUT");
  showToast("Cleared annotations");
});
rebuildBtn.addEventListener("click", async () => {
  rebuildBtn.disabled = true;
  try {
    const res = await fetch("/api/latex/compile", { method: "POST" });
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

viewerScroll.addEventListener("scroll", syncCurrentPageFromScroll, {
  passive: true,
});
document.addEventListener("mousedown", (ev) => {
  if (activePopup && !activePopup.contains(ev.target)) closePopup();
});
document.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape") closePopup();
});

let editableLayout = { objects: [] };
function paintLayout() {
  document
    .querySelectorAll(".pdf-edit-object,.pdf-text-cover")
    .forEach((el) => el.remove());
  for (const object of editableLayout.objects) {
    const pv = pageViews.get(object.page);
    if (!pv) continue;
    const el = document.createElement("div");
    el.className = "pdf-edit-object";
    el.dataset.objectId = object.id;
    el.dataset.kind = object.kind;
    const [x, y, w, h] = object.box;
    el.style.cssText = `position:absolute;left:${x * 100}%;top:${y * 100}%;width:${w * 100}%;height:${h * 100}%;z-index:9;border:1px dashed #168078;box-sizing:border-box;cursor:move;${object.cover ? "background:white;" : ""}`;
    if (object.coverBox) {
      const mask = document.createElement("div");
      mask.className = "pdf-text-cover";
      const [cx, cy, cw, ch] = object.coverBox;
      mask.style.cssText = `position:absolute;left:${cx * 100}%;top:${cy * 100}%;width:${cw * 100}%;height:${ch * 100}%;background:white;z-index:8`;
      pv.wrap.append(mask);
    }
    if (object.kind === "image") {
      const img = document.createElement("img");
      img.src = "/" + object.path;
      img.draggable = false;
      img.style.cssText = "width:100%;height:100%;pointer-events:none";
      el.append(img);
    } else {
      const text = document.createElement("div");
      text.className = "pdf-object-text";
      text.textContent = object.lines?.join("\n") || object.text;
      text.style.fontFamily =
        object.font === "serif"
          ? "Times New Roman, serif"
          : "Helvetica, Arial, sans-serif";
      text.style.fontSize = `${(object.size || 12) * scale}px`;
      text.onclick = (e) => {
        e.stopPropagation();
        void proofInline.start(
          {
            id: object.anchorId || `object-${object.id}`,
            page: object.page,
            quote: object.text,
            rects: [object.box],
          },
          { x: e.clientX, y: e.clientY },
        );
      };
      el.append(text);
    }
    const moveHandle = document.createElement("button");
    moveHandle.title = "Move object";
    moveHandle.textContent = "↕";
    moveHandle.style.cssText = "position:absolute;left:0;top:-24px;cursor:move";
    el.append(moveHandle);
    const resize = document.createElement("button");
    resize.title = "Resize object";
    resize.textContent = "↘";
    resize.style.cssText =
      "position:absolute;bottom:0;right:0;cursor:nwse-resize";
    el.append(resize);
    const remove = document.createElement("button");
    remove.textContent = "×";
    remove.title = "Remove object";
    remove.style.cssText = "position:absolute;right:0;top:-24px";
    remove.onclick = (e) => {
      e.stopPropagation();
      window.parent.postMessage(
        { type: "galley:object-delete", id: object.id },
        location.origin,
      );
    };
    el.append(remove);
    el.onpointerdown = (e) => {
      if (
        e.target === remove ||
        (object.kind === "text" &&
          e.target !== resize &&
          e.target !== moveHandle)
      )
        return;
      e.preventDefault();
      e.stopPropagation();
      el.setPointerCapture(e.pointerId);
      const startX = e.clientX,
        startY = e.clientY,
        rect = pv.wrap.getBoundingClientRect(),
        box = [...object.box],
        sizing = e.target === resize;
      let next = [...box];
      const move = (event) => {
        const dx = (event.clientX - startX) / rect.width,
          dy = (event.clientY - startY) / rect.height;
        next = sizing
          ? [
              box[0],
              box[1],
              Math.max(0.03, Math.min(1 - box[0], box[2] + dx)),
              Math.max(0.02, Math.min(1 - box[1], box[3] + dy)),
            ]
          : [
              Math.max(0, Math.min(1 - box[2], box[0] + dx)),
              Math.max(0, Math.min(1 - box[3], box[1] + dy)),
              box[2],
              box[3],
            ];
        el.style.left = next[0] * 100 + "%";
        el.style.top = next[1] * 100 + "%";
        el.style.width = next[2] * 100 + "%";
        el.style.height = next[3] * 100 + "%";
      };
      const end = () => {
        el.removeEventListener("pointermove", move);
        el.removeEventListener("pointerup", end);
        window.parent.postMessage(
          { type: "galley:object-change", object: { ...object, box: next } },
          location.origin,
        );
      };
      el.addEventListener("pointermove", move);
      el.addEventListener("pointerup", end);
    };
    pv.wrap.append(el);
  }
}
window.addEventListener("message", async (event) => {
  if (
    !embedded ||
    event.origin !== location.origin ||
    event.source !== window.parent
  )
    return;
  if (event.data?.type === "galley:latex-figures") {
    document
      .querySelectorAll(".latex-figure-handle")
      .forEach((el) => el.remove());
    for (const figure of event.data.figures) {
      const g = figure.geometry,
        pv = g ? pageViews.get(g.page) : null;
      if (!pv) continue;
      const el = document.createElement("div");
      el.className = "latex-figure-handle";
      el.style.cssText = `position:absolute;left:${(g.x / pv.baseWidth) * 100}%;top:${(g.y / pv.baseHeight) * 100}%;width:${Math.min((g.width / pv.baseWidth) * 100, 85)}%;min-width:120px;z-index:10;background:#e1f5ef;border:1px dashed #168078;padding:4px;cursor:grab;font:12px system-ui`;
      el.textContent = "↕ Move figure ";
      el.draggable = true;
      el.ondragstart = (e) =>
        e.dataTransfer.setData("text/galley-figure", figure.id);
      const resize = document.createElement("input");
      resize.type = "range";
      resize.min = "10";
      resize.max = "100";
      resize.value = "85";
      resize.title = "Figure width (% of line)";
      resize.onchange = () =>
        window.parent.postMessage(
          {
            type: "galley:latex-move",
            id: figure.id,
            width: Number(resize.value) / 100,
          },
          location.origin,
        );
      el.append(resize);
      pv.wrap.append(el);
    }
  }
  if (event.data?.type === "galley:layout") {
    editableLayout = event.data.layout;
    paintLayout();
  }
  if (event.data?.type === "galley:refresh-notes") {
    await loadState();
    await renderAllAnnotationOverlays();
  }
  if (event.data?.type === "galley:jump")
    pageViews
      .get(Number(event.data.page))
      ?.wrap.scrollIntoView({ block: "start", behavior: "smooth" });
});
(async () => {
  await loadState();
  await renderPdf(false);
  connectLatexEvents();
})();
