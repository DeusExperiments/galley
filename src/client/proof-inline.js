// On-page proof editing. The original PDF text layer stays selectable until a
// passage is opened; one editable surface owns the draft and save acknowledgement.
export function createProofInline(app) {
  let blocks = [],
    active,
    opening = false,
    review = { active: false, changes: [] },
    deferredRender = false;
  const requests = new Map();
  let sequence = 0;
  function request(operation, payload = {}) {
    const id = `proof-${++sequence}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        requests.delete(id);
        reject(
          new Error(
            "The editor did not respond. Your text is still here; try saving again.",
          ),
        );
      }, 120000);
      requests.set(id, { resolve, reject, timer });
      window.parent.postMessage(
        { type: "galley:proof-request", id, operation, ...payload },
        location.origin,
      );
    });
  }
  function fontFor(pv, box, block) {
    const page = pv.wrap.getBoundingClientRect();
    const span = [...pv.textLayer.querySelectorAll("span")].find((el) => {
      const r = el.getBoundingClientRect();
      return (
        r.width > 0 &&
        r.left < page.left + (box[0] + box[2]) * page.width &&
        r.right > page.left + box[0] * page.width &&
        r.top < page.top + (box[1] + box[3]) * page.height &&
        r.bottom > page.top + box[1] * page.height
      );
    });
    return span
      ? span.dataset.proofFont || getComputedStyle(span).fontFamily
      : block?.font === "serif"
        ? '"Times New Roman", serif'
        : "Helvetica, Arial, sans-serif";
  }
  function changed() {
    window.parent.postMessage(
      {
        type: "galley:proof-dirty",
        dirty: !!active && active.input.innerText !== active.before,
      },
      location.origin,
    );
  }
  function close() {
    if (!active) return;
    active.surface.remove();
    active = undefined;
    changed();
    if (deferredRender) {
      deferredRender = false;
      void app.render();
    }
  }
  async function flush() {
    if (!active) return;
    const edit = active;
    if (edit.saving) return edit.saving;
    const text = edit.input.innerText.replace(/\r/g, "");
    if (text === edit.before) {
      close();
      return;
    }
    edit.input.contentEditable = "false";
    edit.surface.querySelectorAll("button").forEach((b) => (b.disabled = true));
    edit.status.textContent =
      app.mode() === "latex" ? "Saving and rebuilding…" : "Saving…";
    edit.surface.classList.remove("has-error");
    edit.saving = (async () => {
      try {
        const result = await request("apply", { anchor: edit.anchor, text });
        if (result?.compiled && !result.compiled.ok) {
          edit.before = text;
          if (result.anchor) edit.anchor = result.anchor;
          changed();
          throw new Error(
            result.compiled.errorSummary ||
              "Source saved, but the PDF could not compile. Open Source to fix the error.",
          );
        }
        const rerender = deferredRender;
        close();
        app.toast(
          app.mode() === "latex"
            ? "Saved and rebuilt"
            : "Saved to PDF working copy",
        );
        if (app.mode() === "latex" && !rerender) void app.render();
      } catch (error) {
        if (active === edit) {
          edit.status.textContent = error.message;
          edit.surface.classList.add("has-error");
          edit.input.contentEditable = "true";
          edit.surface
            .querySelectorAll("button")
            .forEach((b) => (b.disabled = false));
          edit.input.focus();
        }
        throw error;
      } finally {
        edit.saving = undefined;
      }
    })();
    return edit.saving;
  }
  async function start(annotation, point) {
    if (!app.embedded || opening || review.active) return;
    opening = true;
    try {
      await flush();
      const block =
        blocks.find((b) => b.id === annotation.id) ||
        blocks.find(
          (b) =>
            b.page === annotation.page && b.text.includes(annotation.quote),
        );
      if (block && (annotation.id || app.mode() === "pdf"))
        annotation = {
          ...annotation,
          id: block.id,
          quote: block.text,
          rects: [block.box],
        };
      const pv = app.pages().get(annotation.page);
      if (!pv) return;
      const box = block?.box || annotation.rects?.[0];
      if (!box) return;
      if (app.mode() === "latex" && !annotation.texFile) {
        const loc = await app.inverse(
          annotation.page,
          box[0] + box[2] / 2,
          box[1] + box[3] / 2,
          annotation.quote,
        );
        if (loc)
          annotation = { ...annotation, texFile: loc.file, texLine: loc.line };
      }
      const prepared = await request("prepare", { annotation });
      const surface = document.createElement("section");
      surface.className = "proof-inline-surface";
      surface.setAttribute("aria-label", "Edit passage on page");
      surface.style.left = box[0] * 100 + "%";
      surface.style.top = box[1] * 100 + "%";
      surface.style.width = Math.max(box[2], 0.15) * 100 + "%";
      const input = document.createElement("div");
      input.className = "proof-inline-input";
      input.contentEditable = "true";
      input.setAttribute("role", "textbox");
      input.setAttribute("aria-label", "Edit passage");
      input.setAttribute("aria-multiline", "true");
      input.spellcheck = true;
      input.style.fontFamily =
        prepared.anchor.mode === "source"
          ? "ui-monospace, monospace"
          : fontFor(pv, box, block);
      input.style.fontSize = (block?.size || 12) * app.scale() + "px";
      input.style.minHeight = box[3] * pv.baseHeight * app.scale() + "px";
      input.textContent = prepared.text;
      const controls = document.createElement("div");
      controls.className = "proof-inline-controls";
      const status = document.createElement("span");
      status.setAttribute("role", "status");
      status.textContent = prepared.anchor.mode === "source" ? "LaTeX" : "";
      surface.title = "⌘/Ctrl+Enter to save · Esc to cancel";
      surface.classList.toggle(
        "dock-above",
        (1 - box[0] - Math.max(box[2], 0.15)) * pv.wrap.clientWidth < 62,
      );
      const save = document.createElement("button");
      window.GalleyReviewUI.icon(save, "save", "Save passage");
      save.onclick = () => void flush().catch(() => {});
      const cancel = document.createElement("button");
      window.GalleyReviewUI.icon(cancel, "reject", "Cancel editing");
      cancel.onclick = () => {
        if (!active?.saving) close();
      };
      controls.append(status, save, cancel);
      surface.append(input, controls);
      pv.wrap.append(surface);
      active = {
        surface,
        input,
        status,
        before: prepared.text,
        anchor: prepared.anchor,
      };
      input.addEventListener("input", changed);
      surface.addEventListener("focusout", (e) => {
        if (e.relatedTarget && surface.contains(e.relatedTarget)) return;
        setTimeout(() => {
          if (
            active?.surface === surface &&
            !surface.contains(document.activeElement)
          )
            void flush().catch(() => {});
        }, 0);
      });
      input.addEventListener("paste", (e) => {
        e.preventDefault();
        document.execCommand(
          "insertText",
          false,
          e.clipboardData.getData("text/plain"),
        );
      });
      input.addEventListener("keydown", (e) => {
        if (e.isComposing) return;
        if (e.key === "Escape" && !active?.saving) {
          e.preventDefault();
          e.stopPropagation();
          close();
        }
        if ((e.metaKey || e.ctrlKey) && ["Enter", "s"].includes(e.key)) {
          e.preventDefault();
          void flush().catch(() => {});
        }
      });
      surface.addEventListener("contextmenu", (e) => e.stopPropagation());
      input.focus();
      // Keep the caret near the clicked word when the browser supports point mapping.
      const caret = point && document.caretRangeFromPoint?.(point.x, point.y);
      if (caret && input.contains(caret.startContainer)) {
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(caret);
      }
    } catch (error) {
      app.toast(error.message);
    } finally {
      opening = false;
    }
  }
  function attach(page, pv) {
    pv.textLayer.addEventListener("click", (e) => {
      if (
        e.target.closest(".proof-inline-surface") ||
        e.shiftKey ||
        app.boxMode() ||
        !getSelection()?.isCollapsed
      )
        return;
      const r = pv.wrap.getBoundingClientRect(),
        x = (e.clientX - r.left) / r.width,
        y = (e.clientY - r.top) / r.height;
      const block = blocks.find(
        (b) =>
          b.page === page &&
          x >= b.box[0] &&
          x <= b.box[0] + b.box[2] &&
          y >= b.box[1] - 0.005 &&
          y <= b.box[1] + b.box[3] + 0.005,
      );
      if (block)
        void start(
          { id: block.id, page, quote: block.text, rects: [block.box] },
          { x: e.clientX, y: e.clientY },
        );
    });
  }
  function paintReview() {
    document
      .querySelectorAll(".proof-review,.proof-review-mark")
      .forEach((el) => el.remove());
    if (!review.active) return;
    const normalize = (text) =>
      text
        .normalize("NFKC")
        .replace(/[‘’]/g, "'")
        .replace(/[“”]/g, '"')
        .replace(/\s/g, " ");
    function locate(text, needle) {
      let folded = "";
      const starts = [],
        ends = [];
      for (let at = 0; at < text.length; ) {
        const char = String.fromCodePoint(text.codePointAt(at)),
          value = normalize(char);
        for (let j = 0; j < value.length; j++) {
          starts.push(at);
          ends.push(at + char.length);
        }
        folded += value;
        at += char.length;
      }
      const target = normalize(needle),
        at = folded.indexOf(target);
      return at < 0
        ? { at: -1, end: -1 }
        : { at: starts[at], end: ends[at + target.length - 1] };
    }
    const groups = new Map();
    for (const change of review.changes.filter((c) => c.status === "pending")) {
      const needle = change.displayOldText || change.oldText;
      const block =
        needle &&
        blocks.find(
          (b) =>
            b.page === (change.page || 1) &&
            normalize(b.text).includes(normalize(needle)),
        );
      const key = block?.id || change.id;
      if (!groups.has(key)) groups.set(key, { block, entries: [] });
      groups.get(key).entries.push(change);
    }
    for (const { block, entries } of groups.values()) {
      const first = entries[0],
        geometry = first.geometry;
      const pv = app
        .pages()
        .get(block?.page || geometry?.page || first.page || 1);
      if (!pv) continue;
      const box =
        block?.box ||
        (geometry
          ? [
              geometry.x / pv.baseWidth,
              geometry.y / pv.baseHeight,
              geometry.width / pv.baseWidth,
              geometry.height / pv.baseHeight,
            ]
          : [0.08, 0.08, 0.84, 0.04]);
      let ops = first.displayOps || first.ops || [];
      if (block) {
        let cursor = 0;
        ops = [];
        const positioned = entries
          .map((c) => ({
            c,
            ...locate(block.text, c.displayOldText || c.oldText),
          }))
          .sort((a, b) => a.at - b.at);
        for (const { c, at, end } of positioned) {
          if (at < cursor) continue;
          ops.push(
            { op: "equal", text: block.text.slice(cursor, at) },
            ...(c.displayOps || c.ops),
          );
          cursor = end;
        }
        ops.push({ op: "equal", text: block.text.slice(cursor) });
      }
      const card = document.createElement("section");
      card.className = "proof-review";
      card.dataset.changeId = first.id;
      card.setAttribute("aria-label", "Review revised paragraph");
      card.classList.toggle(
        "dock-above",
        (1 - box[0] - box[2]) * pv.wrap.clientWidth < entries.length * 52 + 10,
      );
      Object.assign(card.style, {
        left: box[0] * 100 + "%",
        top: box[1] * 100 + "%",
        width: box[2] * 100 + "%",
        minHeight: box[3] * pv.baseHeight * app.scale() + "px",
        fontSize: (block?.size || 12) * app.scale() + "px",
        fontFamily: fontFor(pv, box, block),
      });
      const proposed = document.createElement("div");
      proposed.textContent = ops
        .filter((op) => op.op !== "delete")
        .map((op) => op.text)
        .join("");
      const diff = window.GalleyReviewUI.content(
        document,
        proposed.innerHTML,
        ops,
      );
      diff.className = "proof-review-diff";
      const controls = document.createElement("div");
      controls.className = "proof-review-controls";
      const status = document.createElement("span");
      status.setAttribute("role", "status");
      for (const [index, change] of entries.entries()) {
        const pair = document.createElement("span");
        pair.className = "proof-review-pair";
        pair.dataset.changeId = change.id;
        for (const action of ["accept", "reject"]) {
          const button = document.createElement("button");
          button.className = action;
          window.GalleyReviewUI.icon(
            button,
            action,
            `${action === "accept" ? "Accept" : "Reject"} change ${index + 1}`,
          );
          button.onclick = async () => {
            controls
              .querySelectorAll("button")
              .forEach((b) => (b.disabled = true));
            try {
              await request("review", { action, changeId: change.id });
            } catch (error) {
              status.textContent = error.message;
              controls
                .querySelectorAll("button")
                .forEach((b) => (b.disabled = false));
            }
          };
          pair.append(button);
        }
        controls.append(pair);
      }
      controls.append(status);
      card.append(diff, controls);
      pv.wrap.append(card);
    }
  }
  document.addEventListener("mousedown", (e) => {
    if (active && !active.surface.contains(e.target) && !active.saving)
      void flush().catch(() => {});
  });
  window.addEventListener("beforeunload", (e) => {
    if (active && active.input.innerText !== active.before) {
      e.preventDefault();
      e.returnValue = "";
    }
  });
  window.addEventListener("message", (event) => {
    if (event.source !== window.parent || event.origin !== location.origin)
      return;
    const m = event.data;
    if (m?.type === "galley:proof-response") {
      const pending = requests.get(m.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      requests.delete(m.id);
      m.error ? pending.reject(new Error(m.error)) : pending.resolve(m.result);
    }
    if (m?.type === "galley:proof-blocks") {
      blocks = m.blocks;
      paintReview();
    }
    if (m?.type === "galley:proof-review") {
      review = m;
      paintReview();
    }
    if (m?.type === "galley:edit-on-page") void start(m.annotation);
  });
  return {
    start,
    attach,
    flush,
    paintReview,
    isEditing: () => !!active,
    deferRender: () => {
      deferredRender = true;
    },
    blocks: () => blocks,
  };
}
