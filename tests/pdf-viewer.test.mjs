import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { setImmediate as schedule, clearImmediate } from "node:timers";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { parseHTML } from "linkedom";

function openViewer(render = () => ({ cancel() {} }), renderText = async () => {}) {
  const client = new URL("../dist/client/", import.meta.url);
  const { document, window } = parseHTML(readFileSync(new URL("pdf-studio.html", client), "utf8"));
  const script = readFileSync(new URL("pdf-studio.js", client), "utf8");
  const pdf = {
    numPages: 3,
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
    TextLayer: class { render = renderText; },
  };
  let notify;
  class IntersectionObserver {
    constructor(callback) { notify = callback; }
    observe() {}
    disconnect() {}
  }
  const initialRender = runInNewContext(script.replace(/^import \* as pdfjsLib .*;/, ""), {
    document, window, pdfjsLib, IntersectionObserver, fetch: async () => ({ ok: false }),
    requestAnimationFrame: schedule, cancelAnimationFrame: clearImmediate,
    setTimeout: schedule, clearTimeout: clearImmediate,
  });
  return { document, window, initialRender, notify };
}

describe("PDF viewer", () => {
  it("continues loading after a page's text layer fails", async () => {
    let attempts = 0;
    const { document, initialRender } = openViewer(undefined, async () => {
      if (++attempts === 2) throw new Error("Bad text stream");
    });
    await initialRender;
    assert.equal(attempts, 3);
    assert.match(document.getElementById("pdf-toast").textContent, /page 2.*Bad text stream/);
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
