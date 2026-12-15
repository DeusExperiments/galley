import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  applyTexWindowEdit,
  bakeLatex,
  detectLatexEntry,
  detectTexEngine,
  parseLatexLog,
  readTexWindow,
  resolveStatePaths,
  saveDraft,
  startServer,
  verifyLatex,
} from "../dist/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(HERE, "..", "dist", "cli.js");

describe("galley LaTeX workflow (bake, verify, scoped source edits, live compile)", () => {
  it("bakes queued texPatches cleanly, verifies privacy/assets/diagnostics, and guards path traversal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "galley-tex-"));
    const distDir = join(dir, "dist");
    try {
      mkdirSync(join(dir, "sections"), { recursive: true });
      mkdirSync(join(dir, "figs"), { recursive: true });
      writeFileSync(join(dir, "figs", "fig1.png"), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      writeFileSync(
        join(dir, "sections", "results.tex"),
        [
          "\\section{Results}",
          "Our sparse specialist preserves 98.7\\% recall.",
          "\\includegraphics{figs/fig1}",
        ].join("\n") + "\n",
      );
      writeFileSync(
        join(dir, "main.tex"),
        [
          "\\documentclass{article}",
          "\\usepackage{graphicx}",
          "\\begin{document}",
          "\\input{sections/results}",
          "\\end{document}",
        ].join("\n") + "\n",
      );
      writeFileSync(join(dir, "main.aux"), "junk aux\n");

      const detected = detectLatexEntry(dir);
      assert.deepEqual(detected, { rootDir: dir, texEntry: "main.tex" });

      const win = readTexWindow(dir, "sections/results.tex", 2, 1);
      assert.equal(win.startLine, 1);
      assert.equal(win.endLine, 3);
      assert.match(win.snippet, /98\.7/);

      assert.throws(() => readTexWindow(dir, "../etc/passwd", 1, 1), /Path traversal/);
      assert.throws(
        () => applyTexWindowEdit(dir, "sections/results.tex", 2, 2, "wrong original", "new"),
        /changed since editor opened/,
      );

      const paths = resolveStatePaths(dir);
      saveDraft(paths, {
        version: 1,
        updatedAt: 100,
        meta: {},
        headings: {},
        sections: [],
        blocks: {},
        inserts: [],
        snapshotParagraphs: [],
        texPatches: [
          {
            id: "tp-1",
            file: "sections/results.tex",
            startLine: 2,
            endLine: 2,
            original: "Our sparse specialist preserves 98.7\\% recall.",
            replacement: "Our sparse specialist achieves 98.67\\% recall at +0 B.",
          },
        ],
      });

      const draftMd = readFileSync(paths.draftMd, "utf8");
      assert.match(draftMd, /Queued LaTeX Source Patches/);
      assert.match(draftMd, /sections\/results\.tex:2-2/);

      const baked = await bakeLatex({ sourceDir: dir, outDir: distDir });
      assert.equal(baked.appliedPatches, 1);
      assert.equal(existsSync(join(distDir, ".galley")), false);
      assert.equal(existsSync(join(distDir, "main.aux")), false);

      const origSource = readFileSync(join(dir, "sections", "results.tex"), "utf8");
      assert.match(origSource, /98\.7/);
      const bakedSource = readFileSync(join(distDir, "sections", "results.tex"), "utf8");
      assert.match(bakedSource, /98\.67/);

      const cleanReport = verifyLatex({ projectDir: distDir });
      assert.equal(cleanReport.ok, true, JSON.stringify(cleanReport, null, 2));

      const cliVerify = execFileSync(process.execPath, [CLI, "verify", distDir, "--json"], {
        encoding: "utf8",
      });
      assert.equal(JSON.parse(cliVerify).ok, true);

      writeFileSync(
        join(distDir, "sections", "results.tex"),
        bakedSource +
          "\n% comment with \\includegraphics{figs/ignored}\n" +
          "Leaked /Users/alice/secret.txt\n" +
          "\\includegraphics{figs/missing_chart}\n",
      );
      writeFileSync(
        join(distDir, "main.log"),
        "LaTeX Warning: Citation `foo2026' on page 1 undefined on input line 9.\nOverfull \\hbox (14.2pt too wide) in paragraph at lines 10--12\n",
      );

      const logDiag = parseLatexLog(readFileSync(join(distDir, "main.log"), "utf8"));
      assert.equal(logDiag.missingCitations.length, 1);
      assert.equal(logDiag.overfullBoxes.length, 1);

      const badReport = verifyLatex({ projectDir: distDir, strict: true });
      assert.equal(badReport.ok, false);
      const byName = Object.fromEntries(badReport.checks.map((c) => [c.name, c]));
      assert.equal(byName["privacy-leaks"].ok, false);
      assert.equal(byName["latex-assets"].ok, false);
      assert.equal(byName["latex-diagnostics"].ok, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("compiles a real multi-file LaTeX paper live, edits via SyncTeX, and restores via Version History", async (t) => {
    if (!detectTexEngine("pdflatex")) {
      t.skip("pdflatex not installed in this environment");
      return;
    }

    const dir = mkdtempSync(join(tmpdir(), "galley-live-tex-"));
    const distDir = join(dir, "dist");
    try {
      mkdirSync(join(dir, "sections"), { recursive: true });
      const origRes = [
        "\\section{Empirical Results}",
        "Initial baseline recall is 95.0\\% on the validation split.",
      ].join("\n") + "\n";
      writeFileSync(join(dir, "sections", "results.tex"), origRes);
      writeFileSync(
        join(dir, "main.tex"),
        [
          "\\documentclass{article}",
          "\\begin{document}",
          "\\input{sections/results}",
          "\\end{document}",
        ].join("\n") + "\n",
      );

      const srv = await startServer({
        articleDir: join(dir, "main.tex"),
        texEngine: "pdflatex",
        host: "127.0.0.1",
        port: 0,
        quiet: true,
      });

      try {
        const info = await (await fetch(`${srv.url}api/pdf/info`)).json();
        assert.equal(info.mode, "latex");
        assert.equal(info.hasSyncTex, true);
        assert.equal(info.texEntry, "main.tex");

        const pdfResp = await fetch(`${srv.url}__galley/document.pdf`);
        assert.equal(pdfResp.status, 200);
        assert.ok((await pdfResp.arrayBuffer()).byteLength > 1000);

        const fwd = await (
          await fetch(`${srv.url}api/synctex/forward?file=sections/results.tex&line=2`)
        ).json();
        assert.equal(fwd.box.page, 1);

        const src = await (
          await fetch(`${srv.url}api/latex/source?file=sections/results.tex&line=2&radius=0`)
        ).json();
        assert.match(src.snippet, /95\.0/);

        const editResp = await (
          await fetch(`${srv.url}api/latex/source`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              file: src.file,
              startLine: src.startLine,
              endLine: src.endLine,
              original: src.snippet,
              replacement: "Updated recall reaches 98.67\\% at zero extra bytes.",
            }),
          })
        ).json();
        assert.equal(editResp.ok, true);
        assert.equal(editResp.compiled.ok, true);
        assert.match(readFileSync(join(dir, "sections", "results.tex"), "utf8"), /98\.67/);

        const hist = await (await fetch(`${srv.url}api/history`)).json();
        assert.ok(hist.revisions.length >= 2);

        const restoreRes = await (
          await fetch(`${srv.url}api/history/rev_0001/restore`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ includeAnnotations: false }),
          })
        ).json();
        assert.equal(restoreRes.ok, true);
        assert.equal(readFileSync(join(dir, "sections", "results.tex"), "utf8"), origRes);

        const baked = await bakeLatex({
          sourceDir: dir,
          outDir: distDir,
          compilePdf: true,
          engine: "pdflatex",
        });
        assert.ok(baked.compiledPdfPath && existsSync(baked.compiledPdfPath));
        const report = verifyLatex({ projectDir: distDir, strict: true });
        assert.equal(report.ok, true, JSON.stringify(report, null, 2));
      } finally {
        await srv.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
