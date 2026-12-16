(function () {
  if (window.__galleyHistoryMounted || new URLSearchParams(location.search).has("galley-preview")) return;
  window.__galleyHistoryMounted = true;

  let revisions = [];
  let headId = null;
  let selectedId = null;
  let namedOnly = false;
  let showRawHtml = false;
  let includeAnnotations = false;
  let lastDiff = null;

  function formatTime(ts) {
    try {
      return new Date(ts).toLocaleString([], {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
    } catch {
      return String(ts);
    }
  }

  function stripHtmlToReadable(raw) {
    if (!raw) return "";
    const doc = new DOMParser().parseFromString(raw, "text/html");
    const root =
      doc.querySelector(".article-main") ||
      doc.querySelector("article") ||
      doc.querySelector("main") ||
      doc.body;
    const h1 = doc.querySelector("h1");
    const parts = [];
    if (h1 && h1.textContent.trim()) parts.push(h1.textContent.trim());
    if (root) {
      root.querySelectorAll("h2, h3, p, li, blockquote").forEach((el) => {
        const t = el.textContent.replace(/\s+/g, " ").trim();
        if (t) parts.push(t);
      });
    }
    return parts.join("\n\n");
  }

  function buildBackdrop() {
    const backdrop = document.createElement("div");
    backdrop.className = "galley-hist-backdrop";
    backdrop.setAttribute("role", "dialog");
    backdrop.setAttribute("aria-label", "Version history");
    backdrop.innerHTML = `
      <div class="galley-hist-shell">
        <div class="galley-hist-main">
          <div class="galley-hist-topbar">
            <div>
              <div class="galley-hist-heading">Version History</div>
              <div class="galley-hist-meta" id="gh-meta">Loading timeline...</div>
            </div>
            <div class="galley-hist-actions">
              <button type="button" class="galley-hist-action-btn" id="gh-prev">← Older</button>
              <button type="button" class="galley-hist-action-btn" id="gh-next">Newer →</button>
              <button type="button" class="galley-hist-action-btn" id="gh-copy-md">Copy Diff MD</button>
              <button type="button" class="galley-hist-action-btn primary" id="gh-restore" disabled>Restore Version</button>
              <button type="button" class="galley-hist-action-btn" id="gh-close">Close</button>
            </div>
          </div>
          <div class="galley-hist-subbar">
            <label class="galley-hist-check">
              <input type="checkbox" id="gh-include-ann">
              <span>Also restore annotations from this version</span>
            </label>
            <label class="galley-hist-check">
              <input type="checkbox" id="gh-raw-toggle">
              <span>Show raw HTML/source diff</span>
            </label>
          </div>
          <div class="galley-hist-diff-scroll" id="gh-diff-body"></div>
        </div>
        <aside class="galley-hist-rail">
          <div class="galley-hist-rail-head">
            <div class="galley-hist-rail-row">
              <strong>Revisions</strong>
              <label class="galley-hist-check" style="font-size:12px;">
                <input type="checkbox" id="gh-named-only">
                <span>Named only</span>
              </label>
            </div>
            <form class="galley-hist-save-form" id="gh-save-form">
              <input class="galley-hist-input" id="gh-label-input" type="text" placeholder="Name current version...">
              <button type="submit" class="galley-hist-action-btn primary">Save</button>
            </form>
          </div>
          <div class="galley-hist-list" id="gh-list"></div>
        </aside>
      </div>
    `;
    document.body.appendChild(backdrop);
    return backdrop;
  }

  const headers = {
    "Content-Type": "application/json",
    "X-Galley-Project": document.querySelector("script[data-galley-project]")?.dataset.galleyProject,
  };
  async function apiJson(url, opts) {
    const res = await fetch(url, { headers, ...opts });
    if (!res.ok) throw new Error(await res.text());
    return res.json();
  }

  function mount() {
    const backdrop = buildBackdrop();
    const listEl = backdrop.querySelector("#gh-list");
    const diffEl = backdrop.querySelector("#gh-diff-body");
    const metaEl = backdrop.querySelector("#gh-meta");
    const prevBtn = backdrop.querySelector("#gh-prev");
    const nextBtn = backdrop.querySelector("#gh-next");
    const restoreBtn = backdrop.querySelector("#gh-restore");
    const copyMdBtn = backdrop.querySelector("#gh-copy-md");
    const closeBtn = backdrop.querySelector("#gh-close");
    const namedToggle = backdrop.querySelector("#gh-named-only");
    const rawToggle = backdrop.querySelector("#gh-raw-toggle");
    const incAnnToggle = backdrop.querySelector("#gh-include-ann");
    const saveForm = backdrop.querySelector("#gh-save-form");
    const labelInput = backdrop.querySelector("#gh-label-input");

    async function restore(id, files) {
      try {
        await window.galleyFlushReview?.();
        const { restoredFiles } = await apiJson(`/api/history/${encodeURIComponent(id)}/restore`, {
          method: "POST",
          body: JSON.stringify({ files, includeAnnotations: includeAnnotations || files?.includes(".galley/annotations.json") }),
        });
        window.dispatchEvent(new CustomEvent("galley-restore", { detail: restoredFiles }));
        window.location.reload();
      } catch (err) {
        metaEl.textContent = err.message;
      }
    }

    function setTriggersCount(count) {
      const text = `History (${count})`;
      document.querySelectorAll(".galley-hist-btn, .galley-hist-fab").forEach((el) => {
        el.textContent = text;
      });
    }

    async function refreshList(keepSelected) {
      const data = await apiJson(`/api/history${namedOnly ? "?named=1" : ""}`);
      if (!data.canRestore) {
        restoreBtn.remove();
        incAnnToggle.closest("label").remove();
      }
      revisions = data.revisions || [];
      headId = data.headId || null;
      setTriggersCount(data.totalCount ?? revisions.length);

      if (!keepSelected || !revisions.some((r) => r.id === selectedId)) {
        selectedId = revisions.length > 0 ? revisions[0].id : null;
      }
      renderList();
      if (selectedId) {
        await loadDiff(selectedId);
      } else {
        metaEl.textContent = "No revisions yet.";
        diffEl.innerHTML = `<div class="galley-hist-empty">Save a version or edit the document to start tracking history.</div>`;
      }
    }

    function renderList() {
      listEl.innerHTML = "";
      if (!revisions.length) {
        listEl.innerHTML = `<div class="galley-hist-empty">No matching revisions.</div>`;
        return;
      }
      revisions.forEach((rev) => {
        const item = document.createElement("div");
        item.className = `galley-hist-item${rev.id === selectedId ? " active" : ""}`;
        const pillCls =
          rev.trigger === "restore" ? "restore" : rev.author === "agent" ? "agent" : "human";
        const pillLabel =
          rev.trigger === "restore"
            ? "restore"
            : rev.author === "agent"
              ? "agent"
              : rev.trigger === "named"
                ? "named"
                : "human";
        const delta = `+${rev.summary.wordsAdded} / -${rev.summary.wordsRemoved}w`;
        const isHead = rev.id === headId;
        item.innerHTML = `
          <div class="galley-hist-item-top">
            <span class="galley-hist-id">${rev.id}${isHead ? " · current" : ""}</span>
            <span class="galley-hist-pill ${pillCls}">${pillLabel}</span>
          </div>
          ${rev.label ? `<div class="galley-hist-label"></div>` : ""}
          <div class="galley-hist-time">
            <span>${formatTime(rev.timestamp)}</span>
            <span>${delta}</span>
          </div>
        `;
        if (rev.label) {
          item.querySelector(".galley-hist-label").textContent = rev.label;
        }
        item.addEventListener("click", () => {
          selectedId = rev.id;
          renderList();
          loadDiff(rev.id);
        });
        item.addEventListener("dblclick", async (ev) => {
          ev.stopPropagation();
          const next = window.prompt("Name this version:", rev.label || "");
          if (next === null) return;
          await apiJson(`/api/history/${encodeURIComponent(rev.id)}/label`, {
            method: "POST",
            body: JSON.stringify({ label: next }),
          });
          await refreshList(true);
        });
        listEl.appendChild(item);
      });

      const idx = revisions.findIndex((r) => r.id === selectedId);
      prevBtn.disabled = idx < 0 || idx >= revisions.length - 1;
      nextBtn.disabled = idx <= 0;
      restoreBtn.disabled = !selectedId;
    }

    async function loadDiff(revId) {
      const rev = revisions.find((r) => r.id === revId);
      if (!rev) return;
      metaEl.textContent = `${rev.id} · ${formatTime(rev.timestamp)} · +${rev.summary.wordsAdded} / -${rev.summary.wordsRemoved} words`;
      lastDiff = null;
      diffEl.replaceChildren();
      try {
        const data = await apiJson(`/api/history/${encodeURIComponent(revId)}/diff`);
        if (revId !== selectedId) return;
        lastDiff = data;
        renderDiff(data);
      } catch (err) {
        if (revId === selectedId) metaEl.textContent = err.message;
      }
    }

    function renderOpsInto(el, ops) {
      el.innerHTML = "";
      ops.forEach((op) => {
        if (op.op === "equal") {
          el.appendChild(document.createTextNode(op.text));
        } else if (op.op === "insert") {
          const ins = document.createElement("ins");
          ins.textContent = op.text;
          el.appendChild(ins);
        } else {
          const del = document.createElement("del");
          del.textContent = op.text;
          el.appendChild(del);
        }
      });
    }

    function renderDiff(data) {
      diffEl.innerHTML = "";
      const changed = (data.files || []).filter((f) => f.status !== "unchanged");
      const toShow = changed.length > 0 ? changed : (data.files || []).slice(0, 3);
      if (!toShow.length) {
        diffEl.innerHTML = `<div class="galley-hist-empty">No tracked files in this revision.</div>`;
        return;
      }

      toShow.forEach((f) => {
        const card = document.createElement("div");
        card.className = "galley-hist-file-card";
        const isCode = /\.(html|htm|tex|bib|json|cls|sty)$/i.test(f.path);
        const head = document.createElement("div");
        head.className = "galley-hist-file-head";
        head.innerHTML = `
          <span class="galley-hist-file-path"></span>
          <span class="galley-hist-file-stats">
            <span class="galley-hist-add">+${f.wordsAdded}</span>
            <span class="galley-hist-del">-${f.wordsRemoved}</span>
            ${data.restoreFiles.includes(f.path) && f.status !== "removed"
              ? '<button type="button" class="galley-hist-action-btn gh-restore-file">Restore file</button>' : ""}
          </span>
        `;
        head.querySelector(".galley-hist-file-path").textContent = `${f.path} (${f.status})`;
        head.querySelector(".gh-restore-file")?.addEventListener("click", () => restore(data.toId, [f.path]));

        const body = document.createElement("div");
        body.className = `galley-hist-diff-body${showRawHtml || isCode ? " mono" : ""}`;
        if (!showRawHtml && /\.(html|htm)$/i.test(f.path)) {
          body.classList.remove("mono");
          const readableOps = f.ops.map((op) => ({
            op: op.op,
            text: op.text.includes("<") ? stripHtmlToReadable(op.text) || op.text : op.text,
          }));
          renderOpsInto(body, readableOps);
        } else {
          renderOpsInto(body, f.ops);
        }

        card.appendChild(head);
        card.appendChild(body);
        diffEl.appendChild(card);
      });
    }

    async function openModal() {
      backdrop.classList.add("open");
      await refreshList(false);
    }

    function closeModal() {
      backdrop.classList.remove("open");
    }

    window.__openGalleyHistory = openModal;

    closeBtn.addEventListener("click", closeModal);
    backdrop.addEventListener("click", (ev) => {
      if (ev.target === backdrop) closeModal();
    });
    document.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape" && backdrop.classList.contains("open")) closeModal();
    });

    prevBtn.addEventListener("click", () => {
      const idx = revisions.findIndex((r) => r.id === selectedId);
      if (idx >= 0 && idx < revisions.length - 1) {
        selectedId = revisions[idx + 1].id;
        renderList();
        loadDiff(selectedId);
      }
    });
    nextBtn.addEventListener("click", () => {
      const idx = revisions.findIndex((r) => r.id === selectedId);
      if (idx > 0) {
        selectedId = revisions[idx - 1].id;
        renderList();
        loadDiff(selectedId);
      }
    });

    namedToggle.addEventListener("change", () => {
      namedOnly = namedToggle.checked;
      refreshList(false);
    });
    rawToggle.addEventListener("change", () => {
      showRawHtml = rawToggle.checked;
      if (lastDiff) renderDiff(lastDiff);
    });
    incAnnToggle.addEventListener("change", () => {
      includeAnnotations = incAnnToggle.checked;
    });

    saveForm.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const label = labelInput.value.trim();
      try {
        await window.galleyFlushReview?.();
        await apiJson("/api/history/snapshot", {
          method: "POST",
          body: JSON.stringify({ label: label || undefined }),
        });
        labelInput.value = "";
        await refreshList(false);
      } catch (err) {
        metaEl.textContent = err.message;
      }
    });

    copyMdBtn.addEventListener("click", async () => {
      if (!selectedId) return;
      const res = await fetch(`/api/history/${encodeURIComponent(selectedId)}/diff?format=md`, { headers });
      if (!res.ok) {
        metaEl.textContent = await res.text();
        return;
      }
      const md = await res.text();
      if (navigator.clipboard) await navigator.clipboard.writeText(md);
      copyMdBtn.textContent = "Copied!";
      setTimeout(() => {
        copyMdBtn.textContent = "Copy Diff MD";
      }, 1400);
    });

    restoreBtn.addEventListener("click", () => selectedId && restore(selectedId));

    const headerMeta = document.querySelector(".header-meta");
    if (headerMeta) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "galley-hist-btn";
      btn.textContent = "History";
      btn.addEventListener("click", openModal);
      headerMeta.appendChild(btn);
    } else if (!document.querySelector("[data-galley-pdf-studio]")) {
      const fab = document.createElement("button");
      fab.type = "button";
      fab.className = "galley-hist-fab";
      fab.textContent = "History";
      fab.addEventListener("click", openModal);
      document.body.appendChild(fab);
    }

    apiJson("/api/history")
      .then((d) => setTriggersCount(d.totalCount ?? (d.revisions || []).length))
      .catch(() => {});
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mount);
  } else {
    mount();
  }
})();
