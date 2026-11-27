import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { bakeArticle, initArticle, resolveStatePaths, saveDraft, verifyArticle } from "../dist/index.js";

describe("galley bake & verify", () => {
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
          "orig-3": { paraNum: 3, deleted: true, originalText: "Removed paragraph" },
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
