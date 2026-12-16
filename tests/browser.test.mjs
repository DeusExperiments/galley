import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { chromium } from "playwright-core";
import {
  bakeArticle, captureRevision, emptyDraft, loadAnnotations, loadDraft, resolveStatePaths,
  restoreRevision, saveAnnotations, saveDraft, startServer, verifyArticle,
} from "../dist/index.js";

const executablePath = process.env.CHROME_BIN ||
  ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/brave"].find(existsSync);

describe("Galley browser review", { skip: !executablePath && "Set CHROME_BIN to a Chromium browser" }, () => {
  let browser;
  before(async () => { browser = await chromium.launch({ executablePath, chromiumSandbox: true }); });
  after(async () => { await browser?.close(); });

  async function review(t) {
    const dir = mkdtempSync(join(tmpdir(), "galley-browser-"));
    const source = join(dir, "index.html");
    writeFileSync(source, '<html><body><div class="header-meta"></div><main><p>Alpha</p><p>Second</p></main></body></html>');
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
      server = await startServer({ articleDir: dir, stateDir, port: server?.port ?? 0, quiet: true, enableHistory });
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

  it("keeps independent note deletions from two HTML tabs after reload", async t => {
    const { paths, start, context } = await review(t);
    saveAnnotations(paths, [{ id: "a", quote: "Alpha", page: 1 }, { id: "b", quote: "Second", page: 1 }]);
    const first = await start();
    const other = await context.newPage();
    await other.goto(first.url() + "index.html");
    const ready = page => page.locator(".notes-trigger-btn").filter({ hasText: "Synced" });
    for (const page of [first, other]) await ready(page).click();
    assert.equal(await first.evaluate(() =>
      Object.keys(localStorage).filter(key => key.startsWith("galley_annotations_v1:")).length), 1);
    for (const [i, page] of [first, other].entries()) {
      const response = page.waitForResponse(r => r.request().method() === "PUT" && r.url().endsWith("/api/annotations"));
      await page.locator(".ann-card .del-card-btn").nth(i).click();
      assert.equal((await response).status(), 200);
    }
    assert.deepEqual(loadAnnotations(paths), []);
    await first.reload();
    await ready(first).waitFor();
    assert.deepEqual(loadAnnotations(paths), []);
  });
});
