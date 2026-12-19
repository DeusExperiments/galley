import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { setImmediate as schedule, clearImmediate } from "node:timers";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { NodeFilter, parseHTML } from "linkedom";

function openViewer(render = () => ({ cancel() {} }), fetch = async () => ({ ok: false }), search = "", pages = [], renderText = async () => {}) {
  const client = new URL("../dist/client/", import.meta.url);
  const { document, window } = parseHTML(readFileSync(new URL("pdf-studio.html", client), "utf8"));
  window.location = { search };
  const script = readFileSync(new URL("pdf-studio.js", client), "utf8");
  const pdf = {
    numPages: 3,
    fingerprints: ["current"],
    getOutline: () => [],
    getPage: () => ({
      getViewport: ({ scale }) => ({ width: 600 * scale, height: 800 * scale }),
      streamTextContent: () => [],
      render,
    }),
  };
  const pdfjsLib = {
    GlobalWorkerOptions: {},
    getDocument: () => ({ promise: Promise.resolve(pdf) }),
    TextLayer: class {
      constructor({ container }) { this.container = container; }
      async render() {
        await renderText();
        const page = this.container.parentNode;
        page.getBoundingClientRect = () => ({ left: 0, top: 0, width: 600, height: 800 });
        this.container.innerHTML = pages[Number(page.dataset.page) - 1] || "";
      }
    },
  };
  let notify;
  class IntersectionObserver {
    constructor(callback) { notify = callback; }
    observe(target) { target.scrollIntoView = () => {}; }
    disconnect() {}
  }
  const initialRender = runInNewContext(script.replace(/^import \* as pdfjsLib .*;/, ""), {
    document, window, URLSearchParams, pdfjsLib, IntersectionObserver, fetch, NodeFilter,
    EventSource: class { addEventListener() {} },
    requestAnimationFrame: schedule, cancelAnimationFrame: clearImmediate,
    setTimeout: schedule, clearTimeout: clearImmediate, setInterval() {},
  });
  return { document, window, initialRender, notify };
}

describe("PDF viewer", () => {
  it("continues loading after a page's text layer fails", async () => {
    let attempts = 0;
    const { document, initialRender } = openViewer(undefined, undefined, "", [], async () => {
      if (++attempts === 2) throw new Error("Bad text stream");
    });
    await initialRender;
    assert.equal(attempts, 3);
    assert.match(document.getElementById("pdf-toast").textContent, /page 2.*Bad text stream/);
  });

  it("counts only open PDF notes and keeps resolved notes accessible", async () => {
    const annotations = [
      { id: "a", kind: "edit", rects: [[0, 0, 0.2, 0.1]] },
      { id: "b", resolved: true, rects: [[0, 0, 0.2, 0.1]] },
      { id: "c", resolved: false, kind: "region", region: [0, 0, 0.2, 0.1] },
    ].map(a => ({ ...a, page: 1, pdfVersion: "current" }));
    const { document, initialRender } = openViewer(undefined, async (url, options) => {
      if (options?.method === "PATCH") {
        const { id, resolved } = JSON.parse(options.body);
        annotations.find(a => a.id === id).resolved = resolved;
      }
      return Response.json({ annotations, draft: {} });
    });
    await initialRender;
    const notes = document.getElementById("pdf-notes-btn");
    assert.equal(notes.textContent, "Notes (2)");
    const ids = () => Array.from(document.querySelectorAll(".pdf-hl-rect"), el => el.dataset.annId);
    assert.deepEqual(ids(), ["a", "c"]);
    notes.click();
    for (const index of [0, 2]) {
      document.querySelectorAll(".resolve-btn")[index].click();
      await setImmediate();
    }
    assert.deepEqual(ids(), []);
    assert.equal(notes.textContent, "Notes");
    assert.equal(document.getElementById("pdf-drawer-title").textContent, "Annotations (0 open)");
    assert.deepEqual(Array.from(document.querySelectorAll(".resolve-btn"), b => b.textContent), ["Reopen", "Reopen", "Reopen"]);
  });

  it("keeps a newer note editor open when a previous save finishes", async () => {
    let finish;
    const pending = new Promise(resolve => { finish = resolve; });
    const annotations = ["first", "second"].map(id => ({ id, quote: id, page: 1, pdfVersion: "current", rects: [[0, 0, 0.2, 0.1]] }));
    const { document, initialRender } = openViewer(undefined, async (url, options) => {
      if (options?.method === "PUT") {
        await pending;
        return Response.json({ annotations: JSON.parse(options.body).changes });
      }
      return Response.json({ mode: "pdf", annotations, draft: {} });
    });
    await initialRender;
    for (const { id } of annotations) {
      document.querySelector(`[data-ann-id="${id}"]`).click();
      document.querySelector(".edit-btn").click();
      document.querySelector(".note-ta").value = id;
      if (id === "first") document.querySelector(".save-btn").click();
    }
    finish();
    await setImmediate();
    assert.equal(document.querySelector(".note-ta")?.value, "second");
  });

  it("does not redraw an overlay when a lookup finishes after resolution", async () => {
    const annotations = [{ id: "a", page: 1, quote: "Pending", texFile: "main.tex", texLine: 1 }];
    let finish;
    const { document, initialRender } = openViewer(undefined, async (url, options) => {
      if (url.startsWith("/api/synctex/inverse")) {
        await new Promise(resolve => { finish = resolve; });
        return Response.json({ location: null });
      }
      if (options?.method === "PATCH") annotations[0].resolved = true;
      return Response.json({ mode: "latex", hasSyncTex: true, annotations, draft: {} });
    }, "", ["Pending"]);
    document.createRange = () => ({
      setStart() {}, setEnd() {}, toString: () => "Pending",
      getClientRects: () => [{ left: 120, top: 40, width: 40, height: 10 }],
    });
    await setImmediate();
    document.querySelector(".resolve-btn").click();
    await setImmediate();
    finish();
    await initialRender;
    assert.equal(document.querySelector(".pdf-hl-rect"), null);
  });

  it("prefers the actual word boundaries over a closer match without spaces", async () => {
    const annotations = [{ id: "a", quote: "not able", page: 1, texFile: "main.tex", texLine: 1, rects: [[0, 0, 0.2, 0.1]] }];
    const { document, initialRender } = openViewer(undefined, async () =>
      Response.json({ mode: "latex", annotations, draft: {} }), "", ["notable event, not   able to finish"]);
    document.createRange = () => ({
      setStart(node, start) { this.start = start; },
      setEnd(node, end) { this.text = node.data.slice(this.start, end); },
      toString() { return this.text; },
      getClientRects() { return [{ left: this.start * 10, top: 20, width: 60, height: 12 }]; },
    });
    await initialRender;
    assert.equal(document.querySelector(".pdf-hl-rect").style.left, "25.000%");
  });

  it("matches partial PDF spans near the saved LaTeX quote and looks up each source position once", async () => {
    const annotations = [
      { id: "repeat", quote: "Alpha + İ", rects: [[0.6, 0.4, 0.1, 0.1]] },
      { id: "missing", quote: "Removed" },
    ].map(a => ({ ...a, page: 1, texFile: "main.tex", texLine: 1 }));
    let lookups = 0;
    const { document, initialRender } = openViewer(undefined, async url => {
      if (!url.startsWith("/api/synctex/inverse")) {
        return Response.json({ mode: "latex", hasSyncTex: true, annotations, draft: {} });
      }
      lookups++;
      return Response.json({ location: { file: "main.tex", line: 42 } });
    }, "", ["<span>first Alpha   + İ.</span><span>again Al</span><span>pha + İ!</span>"]);
    const ranges = [];
    document.createRange = () => ({
      setStart(node, offset) { this.first = node.data.slice(offset); },
      setEnd(node, offset) { this.last = node.data.slice(0, offset); },
      toString: () => "Alpha + İ",
      getClientRects() {
        ranges.push([this.first, this.last]);
        return [{ left: this.first === "Al" ? 360 : 60, top: 320, width: 60, height: 12 }];
      },
    });
    await initialRender;
    assert.deepEqual(ranges, [["Alpha   + İ.", "first Alpha   + İ"], ["Al", "pha + İ"]]);
    assert.equal(document.querySelector('[data-ann-id="repeat"]').style.left, "60.000%");
    assert.equal(document.querySelector('[data-ann-id="repeat"]').style.width, "10.000%");
    assert.equal(document.querySelector('[data-ann-id="missing"]'), null);
    assert.match(document.querySelector(".pdf-tag-pill").textContent, /main.tex:42/);
    assert.match(document.querySelectorAll(".pdf-tag-pill")[1].textContent, /Needs review/);
    assert.equal(lookups, 1);
  });

  it("uses surrounding text for duplicates and short quotes, never a stale box or a substring", async () => {
    const annotations = [
      { id: "chapter", quote: "Mercury", prefix: "Planet", repeated: true },
      { id: "deleted", quote: "Mercury", prefix: "Planet", suffix: "islarge", repeated: true },
      { id: "short", quote: "k", suffix: "cycles" },
      { id: "partial", quote: "gain" },
      { id: "box", kind: "region", region: [0.1, 0.1, 0.3, 0.2] },
    ].map(a => ({ ...a, page: 1, pdfVersion: "previous" }));
    const { document, initialRender } = openViewer(undefined, async () =>
      Response.json({ mode: "pdf", annotations, draft: {} }), "", ["Mercury again", "k cycles", "Planet Mercury"]);
    document.createRange = () => ({
      setStart(node, start) { this.start = start; },
      setEnd(node, end) { this.text = node.data.slice(this.start, end); },
      toString() { return this.text; },
      getClientRects: () => [{ left: 120, top: 40, width: 40, height: 10 }],
    });
    await initialRender;
    const onPage = id => document.querySelector(`[data-ann-id="${id}"]`)?.closest(".pdf-page-wrap").dataset.page;
    assert.equal(onPage("chapter"), "3");
    assert.equal(onPage("deleted"), undefined);
    assert.equal(onPage("short"), "2");
    assert.equal(onPage("partial"), undefined);
    assert.equal(onPage("box"), undefined);
    assert.equal(Array.from(document.querySelectorAll(".jump-btn")).filter(b => b.textContent === "Reattach").length, 3);
  });

  it("keeps pages in order when zoom changes during rendering", async () => {
    let finishFirstPage;
    const pending = new Promise((resolve) => { finishFirstPage = resolve; });
    let renders = 0;
    const { document, initialRender, notify } = openViewer(() => ({
      promise: renders++ === 0 ? pending : Promise.resolve(), cancel() {},
    }));
    await initialRender;
    const first = document.querySelector(".pdf-page-wrap");
    const zoomIn = document.getElementById("pdf-zoom-in");
    notify([{ target: first, isIntersecting: true }]);
    zoomIn.click();
    zoomIn.click();
    await setImmediate();
    finishFirstPage();
    await setImmediate();
    assert.equal(renders, 2, "one initial paint and one sharp repaint of the nearby page");
    assert.equal(first.querySelector("canvas").width, 930, "an old paint cannot replace the latest zoom");
    assert.equal(document.getElementById("pdf-zoom-val").textContent, "155%");
    const pages = Array.from(document.querySelectorAll(".pdf-page-wrap"), (el) => el.dataset.page);
    assert.deepEqual(pages, ["1", "2", "3"]);
    for (let i = 0; i < 7; i++) zoomIn.click();
    await setImmediate();
    zoomIn.click();
    await setImmediate();
    assert.equal(renders, 3, "clicking again at maximum zoom does no work");
    notify([{ target: first, isIntersecting: false }]);
    assert.equal(first.querySelector("canvas"), null);
    assert.ok(first.querySelector(".textLayer"));
  });

  it("only checks the current page while scrolling within it", async () => {
    const { document, window, initialRender } = openViewer();
    await initialRender;
    const viewer = document.getElementById("pdf-viewer-scroll");
    viewer.getBoundingClientRect = () => ({ top: 0, height: 500 });
    let reads = 0;
    for (const [i, page] of document.querySelectorAll(".pdf-page-wrap").entries()) {
      page.getBoundingClientRect = () => {
        reads++;
        return { top: (i - 2) * 800, bottom: (i - 1) * 800 };
      };
    }
    viewer.dispatchEvent(new window.Event("scroll"));
    assert.equal(document.querySelector(".pdf-page-chip.active").dataset.page, "3");
    reads = 0;
    viewer.dispatchEvent(new window.Event("scroll"));
    assert.equal(reads, 1);
  });

  it("selects the final page at the bottom even when two pages fit in view", async () => {
    const { document, window, initialRender } = openViewer();
    await initialRender;
    const viewer = document.getElementById("pdf-viewer-scroll");
    viewer.getBoundingClientRect = () => ({ top: 0, height: 1026 });
    Object.assign(viewer, { clientHeight: 1026, scrollHeight: 1684, scrollTop: 658 });
    for (const [i, page] of document.querySelectorAll(".pdf-page-wrap").entries()) {
      const top = 446 + (i - 2) * 540;
      page.getBoundingClientRect = () => ({ top, bottom: top + 520 });
    }
    viewer.dispatchEvent(new window.Event("scroll"));
    assert.equal(document.getElementById("pdf-cur-page").textContent, "3");
    assert.equal(document.querySelector(".pdf-page-chip.active").dataset.page, "3");
  });

  it("never increases the zoom when pressing minus in a narrow preview", async () => {
    const { document, initialRender } = openViewer(undefined, undefined, "?galley-preview=1");
    document.getElementById("pdf-viewer-scroll").clientWidth = 360;
    await initialRender;
    document.getElementById("pdf-zoom-out").click();
    assert.equal(document.getElementById("pdf-zoom-val").textContent, "50%");
  });

  it("keeps a margin drag on the selected line even when the next line is wider", async () => {
    const { document, window, initialRender } = openViewer();
    await initialRender;
    const layer = document.querySelector(".textLayer");
    layer.innerHTML = "<span>first</span><span>second line</span>";
    const [first, second] = layer.children;
    let top = 0;
    let reads = 0;
    layer.getBoundingClientRect = () => ({ left: 0, top });
    first.getBoundingClientRect = () => ({ left: 20, right: 60, top, bottom: top + 10, width: 40, height: 10 });
    second.getBoundingClientRect = () => {
      reads++;
      return { left: 0, right: 100, top: top + 12, bottom: top + 22, width: 100, height: 10 };
    };
    let endpoint;
    window.getSelection = () => ({ anchorNode: first.firstChild, extend: (node, offset) => { endpoint = offset; } });
    document.caretPositionFromPoint = (x, y) => {
      assert.ok(x > 20 && x < 60 && y > top && y < top + 10);
      return { offsetNode: first.firstChild, offset: x < 40 ? 0 : 5 };
    };
    function move(clientX, target = layer) {
      target.dispatchEvent(Object.assign(new window.Event("mousemove", { bubbles: true }), {
        buttons: 1, clientX, clientY: top + 5,
      }));
    }
    move(90);
    move(30, first);
    await setImmediate();
    assert.equal(endpoint, undefined, "the previous margin correction must not override native selection");
    move(90);
    await setImmediate();
    assert.equal(endpoint, 5);
    top = -15;
    move(5);
    await setImmediate();
    assert.equal(endpoint, 0);
    assert.equal(reads, 1, "scrolling reuses measured spans");
    document.dispatchEvent(new window.Event("mouseup"));
    move(90);
    await setImmediate();
    assert.equal(reads, 2, "a new drag measures the text again");
  });

  it("anchors a drag from the left margin at the first character of the line", async () => {
    const { document, window, initialRender } = openViewer();
    await initialRender;
    const layer = document.querySelector(".textLayer");
    layer.innerHTML = "<span>Gradient descent</span><span>Another paragraph</span>";
    const [first, last] = layer.children;
    first.getBoundingClientRect = () => ({ left: 20, right: 100, top: 0, bottom: 10, width: 80, height: 10 });
    last.getBoundingClientRect = () => ({ left: 10, right: 110, top: 20, bottom: 30, width: 100, height: 10 });
    const selection = {
      anchorNode: last.firstChild, anchorOffset: 17, focusNode: first.firstChild, focusOffset: 8,
      setBaseAndExtent(node, offset, end, endOffset) {
        Object.assign(this, { anchorNode: node, anchorOffset: offset, focusNode: end, focusOffset: endOffset });
      },
    };
    window.getSelection = () => selection;
    document.caretPositionFromPoint = (x) => ({ offsetNode: first.firstChild, offset: x < 22 ? 0 : 8 });
    layer.dispatchEvent(Object.assign(new window.Event("mousedown", { bubbles: true }), {
      button: 0, clientX: 18, clientY: 5,
    }));
    first.dispatchEvent(Object.assign(new window.Event("mousemove", { bubbles: true }), {
      buttons: 1, clientX: 60, clientY: 5,
    }));
    document.dispatchEvent(new window.Event("mouseup"));
    await setImmediate();
    assert.ok(selection.anchorNode === first.firstChild);
    assert.equal(selection.anchorOffset, 0);
    assert.equal(selection.focusOffset, 8);
  });
});
