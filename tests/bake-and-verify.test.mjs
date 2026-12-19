import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { bakeArticle, bakeHtmlWithDraft, emptyDraft, initArticle, resolveStatePaths, saveDraft, verifyArticle } from "../dist/index.js";

describe("galley bake & verify", () => {
  it("places dependent draft sections and paragraphs at the saved split and rejects missing or cyclic anchors", () => {
    const source = "<html><body><main><p>Original</p></main></body></html>";
    const draft = {
      ...emptyDraft(),
      blocks: { "orig-1": { paragraphs: ["First", "Second", "Third"] } },
      sections: [{ id: "extra", anchorType: "insert", anchorKey: "intro", text: "Extra" }],
      inserts: [
        { id: "body", anchorType: "section", anchorKey: "extra", text: "Body" },
        { id: "intro", anchorType: "orig-split", anchorKey: "orig-1", splitIndex: 0, text: "Intro" },
      ],
    };
    assert.equal(bakeHtmlWithDraft(source, draft).markdown, "First\n\nSecond\n\nIntro\n\n## Extra\n\nBody\n\nThird\n");
    draft.inserts[1].splitIndex = 2;
    assert.throws(() => bakeHtmlWithDraft(source, draft), /draft anchor/);
    draft.sections[0].anchorKey = "body";
    draft.inserts.pop();
    assert.throws(() => bakeHtmlWithDraft(source, draft), /draft anchor/);
    const promoted = source.replace("</main>", '<h2 id="extra">Extra</h2></main>');
    assert.equal(bakeHtmlWithDraft(promoted, draft).markdown, "First\n\nSecond\n\nThird\n\n## Extra\n\nBody\n");
  });

  it("bakes draft edits into zero-chrome HTML + synced Markdown that passes verify --strict", () => {
    const dir = mkdtempSync(join(tmpdir(), "galley-bake-"));
    const outDir = join(dir, "dist");
    try {
      initArticle({ targetDir: dir, title: "Original Proof" });

      // Verify clean starter passes out of the box
      const initReport = verifyArticle({ articleDir: dir, strict: true });
      assert.equal(initReport.ok, true, JSON.stringify(initReport, null, 2));

      // Save rich draft edits (title, heading, added section, split paragraph, deleted paragraph, insert)
      const paths = resolveStatePaths(dir);
      saveDraft(paths, {
        version: 1,
        updatedAt: 500,
        meta: { title: "Baked Production Essay" },
        headings: { "why-galley": { text: "Why Proofs Beat Chat Diffs" } },
        sections: [{ id: "new-sec", text: "Extra Section", position: "after", anchorKey: "orig-2" }],
        blocks: {
          "orig-1": {
            paraNum: 1,
            paragraphs: [
              "First split paragraph with clean prose.",
              "Second split paragraph generated cleanly during bake.",
            ],
          },
          "orig-3": { paraNum: 3, deleted: true },
        },
        inserts: [
          { id: "ins-1", position: "after", anchorKey: "orig-2", text: "Inserted standalone observation." },
        ],
        snapshotParagraphs: [],
      });

      const baked = bakeArticle({ articleDir: dir, outDir });
      assert.equal(baked.applied.meta, true);
      assert.equal(baked.applied.headings, 1);
      assert.equal(baked.applied.sections, 1);
      assert.equal(baked.applied.blocks, 2);
      assert.equal(baked.applied.inserts, 1);

      const bakedHtml = readFileSync(baked.htmlPath, "utf8");
      assert.match(bakedHtml, /<h1>Baked Production Essay<\/h1>/);
      assert.match(bakedHtml, /Why Proofs Beat Chat Diffs/);
      assert.match(bakedHtml, /id="new-sec">Extra Section<\/h2>/);
      assert.match(bakedHtml, /First split paragraph with clean prose\./);
      assert.match(bakedHtml, /Second split paragraph generated cleanly during bake\./);
      assert.match(bakedHtml, /Inserted standalone observation\./);
      assert.doesNotMatch(bakedHtml, /Because Galley writes/);
      assert.doesNotMatch(bakedHtml, /\/__galley\//);
      assert.doesNotMatch(bakedHtml, /data-orig-key/);
      // TOC refreshed with new heading
      assert.match(bakedHtml, /href="#new-sec">Extra Section<\/a>/);

      // Baked output must pass strict verify (privacy, assets, SVG, dup sentences, MD↔HTML parity, claim ledger)
      const bakedReport = verifyArticle({ articleDir: outDir, strict: true });
      assert.equal(bakedReport.ok, true, JSON.stringify(bakedReport, null, 2));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves a blog's article title, unkeyed headings and moved, split paragraphs in both formats", t => {
    const dir = mkdtempSync(join(tmpdir(), "galley-blog-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const outDir = join(dir, "public");
    writeFileSync(join(dir, "index.html"), '<html><body><header><h1>Site</h1><a href="https://example.org">Home</a></header><article><h1>Post</h1>' +
      '<section><h2>Intro</h2><div><p>New lead</p><p>Before edit</p></div></section></article></body></html>');
    saveDraft(resolveStatePaths(dir), {
      ...emptyDraft(), meta: { title: "Article" },
      headings: { "galley-h2-1": { originalText: "Intro", text: "Opening" } },
      blocks: { "orig-1": { originalText: "Before edit", paragraphs: ["A", "B", "C", "D"] } },
    });
    const { htmlPath, mdPath } = bakeArticle({ articleDir: dir, outDir });
    assert.match(readFileSync(htmlPath, "utf8"), /<h1>Site<\/h1>.*<h1>Article<\/h1>/);
    assert.equal(readFileSync(mdPath, "utf8"), "# Article\n\n## Opening\n\nNew lead\n\nA\n\nB\n\nC\n\nD\n");
    assert.ok(verifyArticle({ articleDir: outDir, strict: true }).ok);
  });

  it("stops when a saved paragraph is gone or its new position is ambiguous", () => {
    const draft = { ...emptyDraft(), blocks: { "orig-1": { originalText: "Before", deleted: true } } };
    for (const next of ["", "<p>Before</p><p>Before</p>"]) {
      assert.throws(() => bakeHtmlWithDraft(`<main><p>Lead</p>${next}</main>`, draft), /orig-1.*ambiguous/);
    }
  });

  it("relocates paragraph additions only to an unchanged, unique anchor", () => {
    const draft = { ...emptyDraft(), inserts: [{ id: "ins", anchorType: "orig", anchorKey: "orig-1", anchorText: "Anchor", text: "New" }] };
    const bake = next => bakeHtmlWithDraft(`<main><p>Lead</p>${next}</main>`, draft);
    assert.equal(bake("<p>Anchor</p>").markdown, "Lead\n\nAnchor\n\nNew\n");
    for (const next of ["", "<p>Anchor</p><p>Anchor</p>"]) assert.throws(() => bake(next), /ambiguous|anchor/);
  });

  it("keeps insert order and refuses stale title or subtitle edits", () => {
    const html = '<main><h1>Title</h1><p class="article-deck">Deck</p><h2 id="section">More</h2><figure><figcaption>Plot</figcaption></figure></main>';
    const meta = { title: "Edited", originalTitle: "Title", subtitle: "Lead", originalSubtitle: "Deck" };
    const inserts = ["First", "Second"].map(text => ({ id: text, text, anchorType: "heading", anchorKey: "section" }));
    const draft = { ...emptyDraft(), meta, inserts };
    assert.equal(bakeHtmlWithDraft(html, draft).markdown, "# Edited\n\n> Lead\n\n## More\n\n*Plot*\n\nFirst\n\nSecond\n");
    assert.throws(() => bakeHtmlWithDraft(html.replace("Title", "Changed"), draft), /Draft title changed/);
    assert.throws(() => bakeHtmlWithDraft(html.replace("Deck", "Changed"), draft), /Draft subtitle changed/);
  });

  it("exports details and rejects stale or missing prose even when other paragraphs match", t => {
    const articleDir = mkdtempSync(join(tmpdir(), "galley-details-"));
    t.after(() => rmSync(articleDir, { recursive: true, force: true }));
    const outDir = join(articleDir, "dist");
    writeFileSync(join(articleDir, "index.html"), "<main><p>Lead.</p><details><summary>Cost</summary><p>Price: $200.</p></details></main>");
    const { mdPath } = bakeArticle({ articleDir, outDir });
    assert.equal(readFileSync(mdPath, "utf8"), "Lead.\n\nCost\n\nPrice: $200.\n");
    const inline = "<main><details><summary>Cost</summary>Price: <b>$200.</b></details></main>";
    assert.equal(bakeHtmlWithDraft(inline, emptyDraft()).markdown, "Cost\n\nPrice: **$200.**\n");
    const verify = () => verifyArticle({ articleDir: outDir, strict: true });
    assert.ok(verify().ok);
    for (const stale of ["Lead.\n", "Lead.\n\nCost\n\nPrice: $100.\n", "Lead.\n\nCosts\n\nPrice: $200.\n"]) {
      writeFileSync(mdPath, stale);
      assert.ok(!verify().ok);
    }
  });

  it("retains a referenced dist bundle and keeps agent instructions out of exports", t => {
    const articleDir = mkdtempSync(join(tmpdir(), "galley-assets-"));
    t.after(() => rmSync(articleDir, { recursive: true, force: true }));
    const outDir = join(articleDir, "public");
    mkdirSync(join(articleDir, "dist"));
    writeFileSync(join(articleDir, "dist/site.css"), "main{}");
    writeFileSync(join(articleDir, "index.html"), '<html><head><link rel="stylesheet" href="/dist/site.css"></head><body><main><p>Hi</p></main></body></html>');
    for (const name of ["AGENTS.md", "CLAUDE.md"]) writeFileSync(join(articleDir, name), "Keep private");
    bakeArticle({ articleDir, outDir });
    for (const name of ["AGENTS.md", "CLAUDE.md"]) assert.ok(!existsSync(join(outDir, name)));
    assert.ok(verifyArticle({ articleDir: outDir, strict: true }).ok);
    writeFileSync(join(outDir, "index.md"), "\n");
    assert.ok(!verifyArticle({ articleDir: outDir, strict: true }).ok);
    bakeArticle({ articleDir, outDir });
    writeFileSync(join(outDir, "CLAUDE.md"), "Older copy");
    assert.ok(!verifyArticle({ articleDir: outDir, strict: true }).ok);
    assert.throws(() => bakeArticle({ articleDir, outDir }), /fresh --out/);
  });

  it("catches private path leaks, missing assets, SVG text overflow, and duplicate sentences", () => {
    const dir = mkdtempSync(join(tmpdir(), "galley-fail-"));
    try {
      initArticle({ targetDir: dir });

      // Inject 4 distinct regressions
      const htmlPath = join(dir, "index.html");
      let html = readFileSync(htmlPath, "utf8");
      html = html.replace(
        "</main>",
        `<p>Secret path /Users/alice/private/file.txt leaked here.</p>
         <p>This exact long sentence appears twice inside the rendered HTML output.</p>
         <p>This exact long sentence appears twice inside the rendered HTML output.</p>
         <img src="assets/does-not-exist.png" alt="broken">
         </main>`,
      );
      writeFileSync(htmlPath, html, "utf8");

      const svgPath = join(dir, "assets", "workflow.svg");
      const badSvg = readFileSync(svgPath, "utf8").replace(
        "</svg>",
        '<text x="9999" y="50">Overflow</text></svg>',
      );
      writeFileSync(svgPath, badSvg, "utf8");

      const report = verifyArticle({ articleDir: dir });
      assert.equal(report.ok, false);
      const byName = Object.fromEntries(report.checks.map((c) => [c.name, c]));
      assert.equal(byName["privacy-leaks"].ok, false);
      assert.equal(byName["assets-and-chrome"].ok, false);
      assert.equal(byName["svg-geometry"].ok, false);
      assert.equal(byName["duplication-and-parity"].ok, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
