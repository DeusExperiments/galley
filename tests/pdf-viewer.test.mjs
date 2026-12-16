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
});
