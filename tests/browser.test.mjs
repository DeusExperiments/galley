import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import {
  bakeArticle, captureRevision, detectTexEngine, emptyDraft, loadAnnotations, loadDraft, resolveStatePaths,
  restoreRevision, saveAnnotations, saveDraft, startServer, verifyArticle,
} from "../dist/index.js";

const executablePath = process.env.CHROME_BIN ||
  ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/brave"].find(existsSync);

describe("Galley browser review", { skip: !executablePath && "Set CHROME_BIN to a Chromium browser" }, () => {
  let browser;
  before(async () => { browser = await chromium.launch({ executablePath, chromiumSandbox: true }); });
  after(async () => { await browser?.close(); });

  async function review(t, file = "index.html") {
    const dir = mkdtempSync(join(tmpdir(), "galley-browser-"));
    const source = join(dir, file);
    if (file === "index.html") {
      writeFileSync(source, '<html><body><div class="header-meta"></div><main><p>Alpha</p><p>Second</p></main></body></html>');
    }
    const context = await browser.newContext({ viewport: { width: 1300, height: 1080 } });
    context.setDefaultTimeout(8000);
    context.on("dialog", dialog => dialog.accept());
    let server;
    t.after(async () => {
      await context.close();
      await server?.close();
      rmSync(dir, { recursive: true, force: true });
    });
    async function start(stateDir, enableHistory = false) {
      if (server) {
        // The old tab stays open for this test, including Chromium's speculative sockets.
        const closed = server.close();
        server.server.closeAllConnections();
        await closed;
      }
      server = await startServer({ articleDir: dir, stateDir, port: server?.port ?? 0, quiet: true,
        enableHistory, texEngine: "pdflatex" });
      const page = await context.newPage();
      await page.goto(server.url);
      return page;
    }
    return { dir, source, paths: resolveStatePaths(dir), start, context };
  }

  it("hides a resolved HTML highlight until the note reopens, including after reload", async t => {
    const { paths, start } = await review(t);
    saveAnnotations(paths, [{ id: "a", quote: "Alpha", note: "Revise" }]);
    const page = await start();
    const mark = page.locator('main mark[data-ann-id="a"]');
    const notes = page.locator(".notes-trigger-btn").filter({ hasText: "Synced" });
    await mark.waitFor();
    await notes.click();
    await page.locator(".resolve-card-btn").click();
    await mark.waitFor({ state: "detached" });
    await page.reload();
    await notes.click();
    assert.equal(await mark.count(), 0);
    await page.locator(".resolve-card-btn").click();
    await mark.waitFor();
  });

  it("restores a revision without re-uploading newer cached notes and drafts", async t => {
    const { dir, paths, start } = await review(t);
    captureRevision({ rootDir: dir, stateDir: paths.stateDir, author: "system", trigger: "initial" });
    saveAnnotations(paths, [{ id: "later", quote: "Alpha", note: "Later" }]);
    writeFileSync(paths.draftJson, JSON.stringify({ meta: { title: "Later" } }));
    const page = await start(undefined, true);
    const synced = page.locator(".notes-trigger-btn").filter({ hasText: "Synced" });
    await synced.waitFor();
    restoreRevision({ rootDir: dir, stateDir: paths.stateDir, revId: "rev_0001" });
    await page.reload();
    await synced.waitFor();
    assert.deepEqual(loadDraft(paths).meta, {});
    assert.equal(loadAnnotations(paths).length, 1);
    await page.locator(".galley-hist-btn").click();
    await page.locator("#gh-list .galley-hist-id").filter({ hasText: "rev_0001" }).click();
    await page.locator("#gh-include-ann").check();
    await Promise.all([page.waitForEvent("load"), page.locator("#gh-restore").click()]);
    await synced.waitFor();
    assert.equal(loadAnnotations(paths).length, 0);
  });

  it("keeps cached reviews separate when a port is reused and rejects writes from old tabs", async t => {
    const { paths, dir, start } = await review(t);
    saveAnnotations(paths, [{ id: "a", quote: "Alpha", note: "Private" }]);
    const first = await start();
    await first.locator(".notes-trigger-btn").filter({ hasText: "Synced" }).waitFor();
    const second = await start(".other");
    await second.locator(".notes-trigger-btn").filter({ hasText: "Synced" }).waitFor();
    assert.equal(await second.locator(".notes-trigger-btn").textContent(), "Notes · Synced");
    await first.locator(".notes-trigger-btn").click();
    const response = first.waitForResponse(r => r.request().method() === "PATCH");
    await first.locator(".resolve-card-btn").click();
    assert.equal((await response).status(), 409);
    assert.deepEqual(loadAnnotations(resolveStatePaths(dir, ".other")), []);
  });

  it("keeps edits to blog headings without IDs across reloads", async t => {
    const { source, start } = await review(t);
    writeFileSync(source, '<header><h1>Site</h1><div class="header-meta"></div></header>' +
      '<article><h1>Post</h1><section><h2>Intro</h2><p>Alpha</p></section></article>');
    const page = await start();
    const synced = page.locator(".notes-trigger-btn").filter({ hasText: "Synced" });
    await synced.waitFor();
    await page.getByRole("button", { name: "Edit Page", exact: true }).first().click();
    await page.locator("article h1").fill("New post");
    await page.locator("article h2").fill("Opening");
    await page.evaluate(() => window.galleyFlushReview());
    await page.reload();
    await synced.waitFor();
    assert.equal(await page.locator("header h1").textContent(), "Site");
    assert.equal(await page.locator("article h1").textContent(), "New post");
    assert.match(await page.locator("article h2").textContent(), /^Opening/);
  });

  it("keeps a section anchored to an inserted paragraph across reload and export", async t => {
    const { dir, source, start } = await review(t);
    writeFileSync(source, '<html><body><div class="header-meta"></div><main><h2>Start</h2><figure></figure><p>Tail</p></main></body></html>');
    const page = await start();
    const synced = page.locator(".notes-trigger-btn").filter({ hasText: "Synced" });
    await synced.waitFor();
    await page.getByRole("button", { name: "Edit Page", exact: true }).first().click();
    await page.locator("main h2").click();
    await page.locator(".dock-add-para").click();
    await page.locator("p.user-inserted-para").fill("Intro");
    assert.equal(await page.locator("main figure ~ p.user-inserted-para").count(), 1);
    await page.locator(".dock-add-section").click();
    await page.locator("h2.user-added-section").fill("Disclosure");
    await page.locator("p.user-inserted-para").last().fill("Important body.");
    await page.evaluate(() => window.galleyFlushReview());
    await page.reload();
    await synced.waitFor();
    const texts = await page.locator("main > h2, main > p").evaluateAll(nodes => nodes.map(node => {
      const clone = node.cloneNode(true);
      clone.querySelectorAll(".para-num, .para-hover-tools, .section-hover-tools").forEach(el => el.remove());
      return clone.textContent.trim();
    }));
    assert.deepEqual(texts, ["Start", "Intro", "Disclosure", "Important body.", "Tail"]);
    const outDir = join(dir, "dist");
    const baked = bakeArticle({ articleDir: dir, outDir });
    assert.equal(readFileSync(baked.mdPath, "utf8"), "## Start\n\nIntro\n\n## Disclosure\n\nImportant body.\n\nTail\n");
    const report = verifyArticle({ articleDir: outDir, strict: true });
    assert.ok(report.ok, JSON.stringify(report));

    await page.locator("p.user-inserted-para").first().press("Control+Shift+Backspace");
    await page.evaluate(() => window.galleyFlushReview());
    await page.reload();
    await synced.waitFor();
    assert.equal(await page.locator("p.user-inserted-para").count(), 1);
    assert.match(await page.locator("h2.user-added-section + p").textContent(), /Important body\./);
    writeFileSync(source, readFileSync(source, "utf8").replace("<main>", "<main><h2>Another</h2>"));
    await page.reload();
    await page.locator(".notes-trigger-btn").filter({ hasText: "Draft conflict" }).waitFor();
    assert.throws(() => bakeArticle({ articleDir: dir, outDir: join(dir, "again") }), /Draft heading/);
  });

  it("keeps a new section with its paragraph when a source paragraph is prepended", async t => {
    const { dir, source, start } = await review(t);
    const page = await start();
    const synced = page.locator(".notes-trigger-btn").filter({ hasText: "Synced" });
    await synced.waitFor();
    await page.getByRole("button", { name: "Edit Page", exact: true }).first().click();
    await page.locator("main p").first().click();
    await page.locator(".dock-add-section").click();
    await page.locator("h2.user-added-section").fill("Disclosure");
    await page.locator("p.user-inserted-para").fill("Important body.");
    await page.evaluate(() => window.galleyFlushReview());
    writeFileSync(source, readFileSync(source, "utf8").replace("<main>", "<main><p>New intro</p>"));
    await page.reload();
    await synced.waitFor();
    assert.match(await page.locator("main p:has(~ h2.user-added-section)").last().textContent(), /Alpha/);
    const { mdPath } = bakeArticle({ articleDir: dir, outDir: join(dir, "dist") });
    assert.equal(readFileSync(mdPath, "utf8"), "New intro\n\nAlpha\n\n## Disclosure\n\nImportant body.\n\nSecond\n");
    writeFileSync(source, readFileSync(source, "utf8").replace("Alpha", "Gone"));
    await page.reload();
    await page.locator(".notes-trigger-btn").filter({ hasText: "Draft conflict" }).waitFor();
  });

  it("preserves scientific markup and detects changed source links even if the label matches", async t => {
    const { dir, source, start } = await review(t);
    const html = '<div class="header-meta"></div><main><p>See <a href="/v1">our data</a>, <img src="plot.png" alt="Plot"> x<sup>2</sup> and H<sub>2</sub>O.</p><p>Formula <math><mi>x</mi></math></p></main>';
    writeFileSync(source, html);
    writeFileSync(join(dir, "plot.png"), "plot");
    const page = await start();
    const synced = page.locator(".notes-trigger-btn").filter({ hasText: "Synced" });
    await synced.waitFor();
    await page.getByRole("button", { name: "Edit Page", exact: true }).first().click();
    const para = page.locator("main p").first();
    await para.press("End");
    await page.keyboard.type(" Please.");
    await page.evaluate(() => window.galleyFlushReview());
    await page.reload();
    await synced.waitFor();
    assert.equal(await para.locator("img").count(), 1);
    assert.equal(await para.locator("sup,sub").count(), 2);
    assert.match(await para.textContent(), /Please\./);
    assert.equal(await page.locator("main p:has(math)").evaluate(el => el.isContentEditable), false);
    const outDir = join(dir, "dist");
    const { htmlPath, mdPath } = bakeArticle({ articleDir: dir, outDir });
    for (const file of [htmlPath, mdPath]) {
      assert.match(readFileSync(file, "utf8"), /<img [^>]*plot\.png[^>]*> x<sup>2<\/sup> and H<sub>2<\/sub>O\. Please\./);
    }
    const report = verifyArticle({ articleDir: outDir, strict: true });
    assert.ok(report.ok, JSON.stringify(report));
    writeFileSync(source, html.replace("/v1", "/v2"));
    await page.reload();
    await page.locator(".notes-trigger-btn").filter({ hasText: "Draft conflict" }).waitFor();
    assert.equal(await para.locator("a:not(.para-num)").getAttribute("href"), "/v2");
    assert.throws(() => bakeArticle({ articleDir: dir, outDir: join(dir, "again") }), /Draft paragraph/);
  });

  it("keeps a draft with a missing paragraph anchor intact for recovery", async t => {
    const { paths, start } = await review(t);
    const inserts = [{ id: "body", anchorType: "insert", anchorKey: "gone", text: "Keep me" }];
    saveDraft(paths, { ...emptyDraft(), inserts });
    const page = await start();
    await page.locator(".notes-trigger-btn").filter({ hasText: "Draft conflict" }).waitFor();
    await page.getByRole("button", { name: "Edit Page", exact: true }).first().click();
    assert.equal(await page.locator("main p[contenteditable=true]").count(), 0);
    assert.deepEqual(loadDraft(paths).inserts, inserts);
  });

  for (const file of ["index.html", "main.tex"]) {
    it(`keeps independent note deletions from two ${file} tabs after reload`, async t => {
      const tex = file.endsWith(".tex");
      if (tex && detectTexEngine("pdflatex") !== "pdflatex") return t.skip("Requires pdflatex");
      const { source, paths, start, context } = await review(t, file);
      if (tex) writeFileSync(source, String.raw`\documentclass{article}\begin{document}Alpha Second\end{document}`);
      saveAnnotations(paths, [{ id: "a", quote: "Alpha", page: 1 }, { id: "b", quote: "Second", page: 1 }]);
      const first = await start();
      const other = await context.newPage();
      await other.goto(tex ? first.url() : first.url() + "index.html");
      const ready = page => tex ? page.locator("#pdf-notes-btn:enabled") :
        page.locator(".notes-trigger-btn").filter({ hasText: "Synced" });
      for (const page of [first, other]) await ready(page).click();
      if (!tex) assert.equal(await first.evaluate(() =>
        Object.keys(localStorage).filter(key => key.startsWith("galley_annotations_v1:")).length), 1);
      for (const [i, page] of [first, other].entries()) {
        const response = page.waitForResponse(r => r.request().method() === "PUT" && r.url().endsWith("/api/annotations"));
        await page.locator(tex ? ".pdf-card .del-btn" : ".ann-card .del-card-btn").nth(i).click();
        assert.equal((await response).status(), 200);
      }
      assert.deepEqual(loadAnnotations(paths), []);
      await first.reload();
      await ready(first).waitFor();
      assert.deepEqual(loadAnnotations(paths), []);
    });
  }

  it("rejects deletion from a PDF tab after the port switches reviews", async t => {
    if (detectTexEngine("pdflatex") !== "pdflatex") return t.skip("Requires pdflatex");
    const { dir, source, paths, start } = await review(t, "main.tex");
    writeFileSync(source, String.raw`\documentclass{article}\begin{document}Alpha\end{document}`);
    saveAnnotations(paths, [{ id: "a", page: 1 }, { id: "b", page: 1 }]);
    const first = await start();
    await first.locator("#pdf-notes-btn").click();
    const other = resolveStatePaths(dir, ".other");
    saveAnnotations(other, [{ id: "private" }]);
    await start(".other");
    const response = first.waitForResponse(r => r.request().method() === "PUT");
    await first.locator(".pdf-card .del-btn").first().click();
    assert.equal((await response).status(), 409);
    assert.deepEqual(loadAnnotations(other), [{ id: "private" }]);
  });

  it("rebuilds unrecorded chapters and keeps restore failures visible until a successful build", async t => {
    if (detectTexEngine("pdflatex") !== "pdflatex") return t.skip("Requires pdflatex");
    const { dir, source, start } = await review(t, "main.tex");
    const write = body => writeFileSync(source, "\\documentclass{article}\n\\begin{document}\n" + body + "\n\\end{document}");
    write("\\InvalidGalleyCommand");
    const paths = resolveStatePaths(dir, ".galley", "main.tex", true);
    captureRevision({ rootDir: dir, stateDir: paths.stateDir, entry: "main.tex", author: "system", trigger: "initial" });
    write("\\input{chapter}");
    writeFileSync(join(dir, "chapter.tex"), "Before");
    execFileSync("pdflatex", ["-interaction=batchmode", "main.tex"], { cwd: dir });
    writeFileSync(join(dir, "chapter.tex"), "After");
    const page = await start(undefined, true);
    await page.locator(".textLayer span").filter({ hasText: "After" }).waitFor();
    await page.locator("#pdf-history-btn").click();
    await page.locator("#gh-list .galley-hist-id").filter({ hasText: "rev_0001" }).click();
    let result;
    await page.route("**/rev_0001/restore", async route => {
      const response = await route.fetch();
      result = await response.json();
      await route.fulfill({ response });
    });
    await Promise.all([page.waitForEvent("load"), page.locator("#gh-restore").click()]);
    assert.equal(result.restored, true);
    assert.equal(result.compiled.ok, false);
    assert.equal(result.ok, false);
    assert.match(readFileSync(source, "utf8"), /InvalidGalleyCommand/);
    const banner = page.locator("#pdf-build-banner");
    await banner.filter({ hasText: /restored.*failed/i }).waitFor();
    await page.reload();
    await banner.waitFor();
    write("Corrected");
    await page.locator("#pdf-rebuild-btn").click();
    await page.locator(".textLayer span").filter({ hasText: "Corrected" }).waitFor();
    assert.ok(await banner.isHidden());
  });

  it("hides resolved highlights and follows open quotes across a LaTeX rebuild", async t => {
    if (detectTexEngine("pdflatex") !== "pdflatex") return t.skip("Requires pdflatex");
    const { source, paths, start } = await review(t, "main.tex");
    const write = body => writeFileSync(source, String.raw`\documentclass{article}
\begin{document}
${body}
\end{document}`);
    write("Mercury and Neptune.");
    saveAnnotations(paths, ["Mercury", "Neptune"].map(quote => ({
      id: quote, quote, page: 1, texFile: "main.tex", texLine: 3, rects: [[0.2, 0.2, 0.05, 0.02]],
    })));
    const page = await start();
    const mercury = page.locator('.pdf-hl-rect[data-ann-id="Mercury"]');
    const neptune = page.locator('.pdf-hl-rect[data-ann-id="Neptune"]');
    const card = page.locator(".pdf-card").filter({ hasText: "Mercury" });
    await mercury.waitFor();
    await neptune.waitFor();
    await page.locator("#pdf-notes-btn").click();
    await card.getByRole("button", { name: "Resolve" }).click();
    await card.getByRole("button", { name: "Reopen" }).waitFor();
    await neptune.waitFor();
    assert.equal(await mercury.count(), 0);
    await card.getByRole("button", { name: "Reopen" }).click();
    await mercury.waitFor();

    write(String.raw`First. \newpage Second. \newpage Third. \newpage
\vspace*{3cm}Mercury.`);
    await page.locator("#pdf-rebuild-btn").click();
    await page.locator('.pdf-page-wrap[data-page="4"] .pdf-hl-rect[data-ann-id="Mercury"]').waitFor();
    await card.locator(".pdf-tag-pill").filter({ hasText: /p\.\s*4/ }).waitFor();
    await page.locator(".pdf-card").filter({ hasText: "Neptune" }).filter({ hasText: /needs review/i }).waitFor();
    assert.equal(await neptune.count(), 0);
    assert.equal(await mercury.count(), 1);
    await card.locator(".jump-btn").click();
    await page.locator("#pdf-cur-page").filter({ hasText: "4" }).waitFor();
    assert.equal(loadAnnotations(paths).filter(a => !a.resolved).length, 2);
  });

  it("tracks CLI decisions and follows a replaced standalone PDF in the open tab", async t => {
    if (detectTexEngine("pdflatex") !== "pdflatex") return t.skip("Requires pdflatex");
    const { dir, paths, start } = await review(t, "paper.pdf");
    const build = body => execFileSync("pdflatex", ["-jobname=paper", "-halt-on-error", "-interaction=batchmode",
      String.raw`\documentclass{article}\begin{document}${body}\end{document}`], { cwd: dir });
    build("Mercury.");
    const page = await start();
    const text = page.locator(".textLayer span").filter({ hasText: "Mercury" }).first();
    await text.dblclick();
    await text.click({ button: "right" });
    await page.locator(".act-hl").click();
    const original = page.locator('.pdf-page-wrap[data-page="1"] .pdf-hl-rect');
    await original.waitFor();
    const [{ id }] = loadAnnotations(paths);
    const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
    for (const command of ["resolve", "reopen"]) {
      execFileSync(process.execPath, [cli, command, "paper.pdf", id], { cwd: dir });
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await original.waitFor({ state: command === "resolve" ? "detached" : "visible" });
    }
    build(String.raw`First. \newpage Second. \newpage Mercury.`);
    const moved = page.locator('.pdf-page-wrap[data-page="3"] .pdf-hl-rect');
    await moved.waitFor();
    assert.equal(await original.count(), 0);
    await page.reload();
    await moved.waitFor();
    assert.equal(await page.locator(".pdf-hl-rect").count(), 1);

    // Even the surrounding words match. Only the page number differs.
    build(String.raw`Moon Mercury. \newpage Moon Mercury.`);
    await page.locator("#pdf-notes-btn").click();
    const card = page.locator(".pdf-card").filter({ hasText: /needs review/i });
    await card.waitFor();
    assert.equal(await page.locator(".pdf-hl-rect").count(), 0);
    await card.getByRole("button", { name: "Reattach" }).click();
    await text.dblclick();
    await text.click({ button: "right" });
    await page.locator(".pdf-popover .save-btn").click();
    await original.waitFor();
    assert.deepEqual(loadAnnotations(paths).map(a => [a.id, a.quote]), [[id, "Mercury"]]);
    await page.reload();
    await original.waitFor();

    // Removing the chosen occurrence must not redirect the note to the surviving one.
    build(String.raw`Mars. \newpage Moon Mercury.`);
    await page.reload();
    await page.locator("#pdf-notes-btn").click();
    await card.waitFor({ timeout: 3000 });
    assert.equal(await page.locator(".pdf-hl-rect").count(), 0);
  });

  it("keeps LaTeX highlights precise, navigates tall windows and respects narrow preview zoom", { timeout: 30000 }, async t => {
    if (detectTexEngine("pdflatex") !== "pdflatex") return t.skip("Requires pdflatex");
    const { source, paths, start } = await review(t, "main.tex");
    writeFileSync(source, String.raw`\documentclass{article}
\begin{document}
Alpha appears at the beginning of a long line.
\newpage Second page. \newpage Third page.
\end{document}`);
    saveAnnotations(paths, [{ id: "a", page: 1, quote: "Alpha", rects: [[0.2, 0.2, 0.04, 0.02]] }]);
    const page = await start();
    const width = await page.locator(".pdf-hl-rect").first().evaluate(el => parseFloat(el.style.width));
    assert.ok(width > 0 && width < 10, "Only Alpha should be highlighted");
    for (let i = 0; i < 4; i++) await page.locator("#pdf-zoom-out").click();
    await page.setViewportSize({ width: 1300, height: 1440 });
    for (const [selector, expected] of [
      ["#pdf-next-page", "2"], ["#pdf-next-page", "3"], ["#pdf-prev-page", "2"],
      ['.pdf-page-chip[data-page="1"]', "1"], ['.pdf-page-chip[data-page="2"]', "2"],
    ]) {
      // A smooth jump to page 3 briefly passes page 2. Check the final position.
      await page.evaluate(selector => new Promise(resolve => {
        document.querySelector("#pdf-viewer-scroll").addEventListener("scrollend", () => resolve(), { once: true });
        document.querySelector(selector).click();
      }), selector);
      assert.equal(await page.locator("#pdf-cur-page").textContent(), expected);
      assert.equal(await page.locator(".pdf-page-chip.active").getAttribute("data-page"), expected);
    }
    await page.locator("#pdf-viewer-scroll").evaluate(el => el.scrollTop = el.scrollHeight);
    await page.locator("#pdf-cur-page").filter({ hasText: "3" }).waitFor();
    await page.setViewportSize({ width: 1300, height: 2050 });
    await page.locator('.pdf-page-chip[data-page="1"]').click();
    await page.locator("#pdf-next-page").click();
    assert.equal(await page.locator("#pdf-cur-page").textContent(), "2");
    await page.locator("#pdf-next-page").click();
    assert.equal(await page.locator("#pdf-cur-page").textContent(), "3");
    await page.setViewportSize({ width: 360, height: 700 });
    await page.goto(page.url() + "?galley-preview=1");
    await page.locator(".pdf-page-wrap").first().waitFor();
    const zoom = page.locator("#pdf-zoom-val");
    const before = parseInt(await zoom.textContent());
    await page.locator("#pdf-zoom-out").click();
    assert.ok(parseInt(await zoom.textContent()) <= before);
  });
});
