import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { decideProposal, prepareProposal, submitProposal } from "../dist/proposals.js";
import {
  applyTexWindowEdit,
  bakeArticle,
  bakeLatex,
  detectLatexEntry,
  detectTexEngine,
  emptyDraft,
  loadAnnotations,
  parseLatexLog,
  readTexWindow,
  resolveStatePaths,
  saveAnnotations,
  saveDraft,
  startServer,
  verifyArticle,
  verifyLatex,
} from "../dist/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(HERE, "..", "dist", "cli.js");

describe("galley LaTeX workflow (bake, verify, scoped source edits, live compile)", () => {
  it("refuses to overwrite a LaTeX export containing an old review", async (t) => {
    const sourceDir = mkdtempSync(join(tmpdir(), "galley-tex-export-"));
    t.after(() => rmSync(sourceDir, { recursive: true, force: true }));
    const outDir = join(sourceDir, "dist");
    const stateDir = "private/review";
    writeFileSync(join(sourceDir, "main.tex"), "Original");
    writeFileSync(join(sourceDir, "AGENTS.md"), "Keep private");
    writeFileSync(join(sourceDir, "CLAUDE.md"), "Keep private");
    saveAnnotations(resolveStatePaths(sourceDir, stateDir), [{ id: "one" }]);
    const bake = () => bakeLatex({ sourceDir, outDir, stateDir });
    await bake();
    assert.equal(existsSync(join(outDir, stateDir)), false);
    for (const name of ["AGENTS.md", "CLAUDE.md"]) assert.ok(!existsSync(join(outDir, name)));
    saveAnnotations(resolveStatePaths(outDir, stateDir), [{ id: "old" }]);
    writeFileSync(join(sourceDir, "main.tex"), "Updated");
    await assert.rejects(bake, /fresh --out/);
    assert.equal(readFileSync(join(outDir, "main.tex"), "utf8"), "Original");
  });

  it("stops both exports if a draft is missing or corrupt", async t => {
    const dir = mkdtempSync(join(tmpdir(), "galley-invalid-draft-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const outDir = join(dir, "dist");
    writeFileSync(join(dir, "index.html"), "<main>Article</main>");
    writeFileSync(join(dir, "main.tex"), "Article");
    const paths = resolveStatePaths(dir, ".galley", "index.html", true);
    const tex = resolveStatePaths(dir, ".galley", "main.tex", true);
    mkdirSync(tex.stateDir, { recursive: true });
    for (const p of [paths, tex]) writeFileSync(p.draftMd, "Pending edits");
    for (const raw of [null, "{", '{"texPatches":[{}]}']) {
      if (raw) for (const p of [paths, tex]) writeFileSync(p.draftJson, raw);
      assert.throws(() => bakeArticle({ articleDir: dir, outDir }), /draft\.json/);
      await assert.rejects(bakeLatex({ sourceDir: dir, texEntry: "main.tex", outDir }), /draft\.json/);
      assert.ok(!existsSync(outDir));
    }
  });

  it("rejects stale TeX patches even when the old text still occurs elsewhere", async t => {
    const sourceDir = mkdtempSync(join(tmpdir(), "galley-tex-patch-"));
    t.after(() => rmSync(sourceDir, { recursive: true, force: true }));
    const outDir = join(sourceDir, "dist");
    writeFileSync(join(sourceDir, "main.tex"), "Original\nModified");
    for (const original of ["Original", "Missing", ""]) {
      const patch = { id: "one", file: "main.tex", startLine: 2, endLine: 2, original, replacement: "Edited" };
      saveDraft(resolveStatePaths(sourceDir), { ...emptyDraft(), texPatches: [patch] });
      await assert.rejects(bakeLatex({ sourceDir, outDir }), /changed.*main\.tex:2/);
      assert.equal(readFileSync(join(outDir, "main.tex"), "utf8"), "Original\nModified");
    }
  });

  it("refuses nested and custom reviews in both export formats before overwriting anything", async t => {
    const dir = mkdtempSync(join(tmpdir(), "galley-private-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "index.html"), "<main><p>Article</p></main>");
    writeFileSync(join(dir, "main.tex"), "Article");
    for (const [i, review] of ["reviews", "post/.galley"].entries()) {
      const outDir = join(dir, "dist", String(i));
      mkdirSync(outDir, { recursive: true });
      for (const entry of ["index.html", "main.tex"]) writeFileSync(join(outDir, entry), "Old");
      const paths = resolveStatePaths(outDir, review, i === 0 ? "index.html" : undefined, true);
      saveAnnotations(paths, [{ id: "private" }]);
      const html = verifyArticle({ articleDir: outDir, strict: true });
      const latex = verifyLatex({ projectDir: outDir, texEntry: "main.tex", strict: true });
      for (const report of [html, latex]) assert.ok(!report.checks.find(c => c.name === "privacy-leaks").ok);
      assert.throws(() => bakeArticle({ articleDir: dir, outDir }), /fresh --out/);
      await assert.rejects(bakeLatex({ sourceDir: dir, texEntry: "main.tex", outDir }), /fresh --out/);
      for (const entry of ["index.html", "main.tex"]) assert.equal(readFileSync(join(outDir, entry), "utf8"), "Old");
      assert.equal(loadAnnotations(paths)[0].id, "private");
    }
  });

  it("refuses to overwrite the source, its parent or linked output files in either format", async t => {
    const dir = mkdtempSync(join(tmpdir(), "galley-output-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const src = join(dir, "article");
    const out = join(src, "dist");
    mkdirSync(out, { recursive: true });
    writeFileSync(join(src, "index.html"), "<main><p>Article</p></main>");
    writeFileSync(join(src, "index.md"), "Author notes");
    writeFileSync(join(src, "main.tex"), "Article");
    const reject = async outDir => {
      const stateDir = join(dir, "external");
      assert.throws(() => bakeArticle({ articleDir: src, outDir, stateDir }), /fresh --out/);
      await assert.rejects(bakeLatex({ sourceDir: src, texEntry: "main.tex", outDir, stateDir }), /fresh --out/);
    };
    await reject(src);
    await reject(dir);
    const alias = join(dir, "alias");
    symlinkSync(src, alias, "dir");
    await reject(alias);
    await reject(join(alias, "new"));
    for (const link of [symlinkSync, linkSync]) {
      link(join(src, "index.md"), join(out, "index.md"));
      await reject(out);
      rmSync(join(out, "index.md"));
    }
    assert.equal(readFileSync(join(src, "index.md"), "utf8"), "Author notes");
    assert.ok(!existsSync(join(out, "index.html")));
    assert.ok(!existsSync(join(out, "main.tex")));
  });

  it("keeps standalone feedback and proposals out of fresh and reused HTML and TeX exports", async t => {
    for (const file of ["index.html", "main.tex"]) {
      const dir = mkdtempSync(join(tmpdir(), "galley-bundle-"));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const html = file === "index.html";
      const outDir = join(dir, "public", "export");
      const bake = async () => html ? bakeArticle({ articleDir: dir, outDir }) : bakeLatex({ sourceDir: dir, outDir });
      const verify = () => html ? verifyArticle({ articleDir: outDir, strict: true }) : verifyLatex({ projectDir: outDir, strict: true });
      writeFileSync(join(dir, file), html ? "<main><p>Article</p></main>" : "Article");
      const run = (...args) => execFileSync(process.execPath, [CLI, ...args], { cwd: dir });
      const change = { file, title: "Draft", original: "Article", replacement: "Private" };
      writeFileSync(join(dir, "change.json"), JSON.stringify(change));
      run("propose", ".", "change.json");
      run("feedback", ".", "--out", "feedback.md");
      run("history", "save", ".");
      writeFileSync(join(dir, "history.json"), run("history", "list", ".", "--json"));
      writeFileSync(join(dir, "changes.md"), run("history", "diff", ".", "rev_0001"));
      writeFileSync(join(dir, "changes.json"), run("history", "diff", ".", "rev_0001", "--json"));
      writeFileSync(join(dir, "copied.md"), "### Annotations on My article\n\n- **¶1** > \"Text\"\n  - Comment: Private");
      writeFileSync(join(dir, "handoff.txt"), "Revise this proposed passage using the saved comments. Preserve unrelated content and markup.\nPrivate");
      writeFileSync(join(dir, "revision"), JSON.stringify({ summary: "Reword", edits: [{ original: "Private", replacement: "Secret" }] }));
      writeFileSync(join(dir, "galley-annotations.json"), '[{"id":"one","quote":"Article","note":"Secret"}]');
      writeFileSync(join(dir, "renamed.json"), '[{"id":"one","quote":"Article","note":"Secret","paraNum":2}]');
      writeFileSync(join(dir, "quotes.json"), '[{"id":"weekly","quote":"Public","note":"Public attribution","page":3}]');
      writeFileSync(join(dir, "feedback.json"), '[{"id":"1","region":"North","note":"Public"}]');
      await bake();
      assert.ok(verify().ok);
      assert.equal(readFileSync(join(outDir, "quotes.json"), "utf8"), readFileSync(join(dir, "quotes.json"), "utf8"));
      const cli = spawnSync(process.execPath, [CLI, "bake", ".", "--out", outDir], { cwd: dir, encoding: "utf8" });
      assert.equal(cli.status, 0, cli.stderr);
      assert.match(cli.stderr, /Skipped possible Galley review file "renamed.json"/);
      assert.doesNotMatch(cli.stderr, /Secret|quotes\.json/);
      assert.ok(!cli.stderr.includes(dir));
      assert.ok(existsSync(join(outDir, "feedback.json")));
      for (const name of ["change.json", "feedback.md", "revision", "galley-annotations.json", "renamed.json",
        "history.json", "changes.md", "changes.json", "copied.md", "handoff.txt"]) {
        const target = join(outDir, name);
        assert.ok(!existsSync(target), name);
        writeFileSync(target, readFileSync(join(dir, name)));
        assert.equal(verify().checks.find(c => c.name === "privacy-leaks").ok, false);
        await assert.rejects(bake, /fresh --out/);
        rmSync(target);
      }
    }
  });

  it("refuses obsolete files before updating an existing site or paper export", async t => {
    for (const html of [true, false]) {
      const dir = mkdtempSync(join(tmpdir(), "galley-obsolete-"));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const outDir = join(dir, "dist");
      const file = html ? "index.html" : "main.tex";
      const asset = html ? "chart.svg" : "chapter.tex";
      const bake = () => html ? bakeArticle({ articleDir: dir, outDir }) : bakeLatex({ sourceDir: dir, outDir });
      writeFileSync(join(dir, file), html ? "<main>First</main>" : "\\input{chapter}");
      writeFileSync(join(dir, asset), "Old content");
      await bake();
      await bake();
      const before = readFileSync(join(outDir, file), "utf8");
      writeFileSync(join(dir, file), html ? "<main>Second</main>" : "New \\input{chapter}");
      rmSync(join(dir, asset));
      await assert.rejects(async () => bake(), /fresh --out/);
      if (!html) await assert.rejects(bakeLatex({ sourceDir: dir, outDir, compilePdf: true }), /fresh --out/);
      assert.equal(readFileSync(join(outDir, file), "utf8"), before);
      assert.equal(readFileSync(join(outDir, asset), "utf8"), "Old content");
    }
  });

  it("checks every local responsive image candidate, including picture sources", t => {
    const dir = mkdtempSync(join(tmpdir(), "galley-responsive-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "index.html"), '<main><picture><source srcset="large.webp 2x,//cdn.example/pic.webp 3x"><img srcset="data:image/png;base64,AAA 1x, small.png 2x"></picture></main>');
    const errors = () => verifyArticle({ articleDir: dir }).checks.find(c => c.name === "assets-and-chrome").errors;
    assert.match(errors().join(" "), /small\.png/);
    assert.match(errors().join(" "), /large\.webp/);
    for (const name of ["large.webp", "small.png"]) writeFileSync(join(dir, name), "image");
    assert.deepEqual(errors(), []);
  });

  it("checks the explicit LaTeX entry and catches compiler file and line errors in a mixed export", t => {
    const dir = mkdtempSync(join(tmpdir(), "galley-mixed-verify-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const cli = (...args) => execFileSync(process.execPath, [CLI, ...args], { cwd: dir, stdio: "pipe" });
    writeFileSync(join(dir, "index.html"), "<main>Blog</main>");
    writeFileSync(join(dir, "supplement.tex"), "Some text");
    cli("history", "save", "supplement.tex");
    cli("bake", "supplement.tex", "--state-dir", ".galley", "--out", "dist");
    cli("verify", "dist/supplement.tex", "--strict");
    const error = "./my chapters/appendix.tex:3: Undefined control sequence.";
    writeFileSync(join(dir, "dist/supplement.log"), error);
    assert.throws(() => cli("verify", "dist/supplement.tex", "--strict"), /Undefined control sequence/);
  });

  it("does not ship source or stale index.md with --no-md", t => {
    const articleDir = mkdtempSync(join(tmpdir(), "galley-no-md-"));
    t.after(() => rmSync(articleDir, { recursive: true, force: true }));
    const outDir = join(articleDir, "dist");
    writeFileSync(join(articleDir, "index.html"), "<main><p>Article</p></main>");
    writeFileSync(join(articleDir, "index.md"), "Private notes");
    const bake = () => bakeArticle({ articleDir, outDir, writeMarkdown: false });
    bake();
    assert.ok(!existsSync(join(outDir, "index.md")));
    writeFileSync(join(outDir, "index.md"), "Old export");
    assert.throws(bake, /fresh --out/);
    assert.equal(readFileSync(join(outDir, "index.md"), "utf8"), "Old export");
  });

  it("never ships an unpatched entry PDF or counts it as a successful compile", async t => {
    const sourceDir = mkdtempSync(join(tmpdir(), "galley-tex-stale-pdf-"));
    t.after(() => rmSync(sourceDir, { recursive: true, force: true }));
    const outDir = join(sourceDir, "dist");
    const pdf = join(outDir, "main.pdf");
    writeFileSync(join(sourceDir, "main.tex"), "Draft");
    writeFileSync(join(sourceDir, "main.pdf"), "Private draft");
    writeFileSync(join(sourceDir, "figure.pdf"), "Figure");
    const patch = { id: "edit", file: "main.tex", startLine: 1, endLine: 1, original: "Draft", replacement: "Public" };
    saveDraft(resolveStatePaths(sourceDir, ".galley", "main.tex", true), { ...emptyDraft(), texPatches: [patch] });
    const bake = () => bakeLatex({ sourceDir, outDir });
    await bake();
    assert.equal(readFileSync(join(outDir, "main.tex"), "utf8"), "Public");
    assert.equal(readFileSync(join(outDir, "figure.pdf"), "utf8"), "Figure");
    assert.ok(!existsSync(pdf));
    const compile = () => execFileSync(process.execPath, [CLI, "bake", sourceDir, "--compile"], {
      env: { ...process.env, PATH: "" }, stdio: "pipe",
    });
    assert.throws(compile, /No TeX engine/);
    assert.ok(!existsSync(pdf));
    writeFileSync(pdf, "Old export");
    await assert.rejects(bake, /fresh --out/);
    assert.throws(compile, /No TeX engine/);
    const engine = join(sourceDir, ".noop");
    writeFileSync(engine, "#!/usr/bin/env node\n", { mode: 0o700 });
    await assert.rejects(bakeLatex({ sourceDir, outDir, compilePdf: true, engine }), /fresh PDF/);
    assert.equal(readFileSync(pdf, "utf8"), "Old export");
    assert.equal(readFileSync(join(sourceDir, "main.pdf"), "utf8"), "Private draft");
  });

  it("uses the same claim and privacy checks for both export formats", t => {
    const dir = mkdtempSync(join(tmpdir(), "galley-ledger-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "index.html"), "<main><p>Article</p></main>");
    writeFileSync(join(dir, "main.tex"), "Article");
    writeFileSync(join(dir, "AGENTS.md"), "Private");
    const claim = { id: "id", claim: "Example", source: "data" };
    writeFileSync(join(dir, "claim_ledger.json"), JSON.stringify({ schema: "v1", claims: [claim, claim] }));
    const html = verifyArticle({ articleDir: dir, strict: true });
    const latex = verifyLatex({ projectDir: dir, texEntry: "main.tex", strict: true });
    const errors = report => report.checks.filter(c => ["privacy-leaks", "claim-ledger"].includes(c.name)).flatMap(c => c.errors);
    assert.deepEqual(errors(latex), errors(html));
    assert.match(errors(latex).join(" "), /AGENTS.md.*missing required fields.*duplicate claim id/);
  });

  it("requires a compiled proposal target and settles fresh cross-references before applying", async (t) => {
    if (detectTexEngine("pdflatex") !== "pdflatex") return t.skip("Requires pdflatex");
    const rootDir = mkdtempSync(join(tmpdir(), "galley-tex-target-"));
    t.after(() => rmSync(rootDir, { recursive: true, force: true }));
    const paths = resolveStatePaths(rootDir);
    const project = { rootDir, paths, texEntry: "main.tex", engine: "pdflatex", canApply: true };
    writeFileSync(join(rootDir, "main.tex"), [
      "\\documentclass{article}", "\\begin{document}", "\\input{sections/chapter}",
      "See Section~\\ref{sec:one}.", "\\end{document}",
    ].join("\n"));
    mkdirSync(join(rootDir, "sections"));
    const file = "sections/chapter.tex";
    const section = "\\section{Alpha}\\label{sec:one}";
    for (const name of [file, "chapter.tex"]) writeFileSync(join(rootDir, name), section);
    const propose = (file, replacement) => submitProposal(rootDir, paths, { title: "Edit", file, original: "Alpha", replacement });
    const unused = propose("chapter.tex", "\\UndefinedControlSequence");
    await assert.rejects(prepareProposal(project, unused, "preview"), /not used to build/);
    await assert.rejects(decideProposal(project, unused, "approve-and-apply"), /not used to build/);
    assert.equal(readFileSync(join(rootDir, "chapter.tex"), "utf8"), section);
    await assert.rejects(prepareProposal(project, propose(file, "\\ref{missing}"), "preview"), /undefined/);
    await decideProposal(project, propose(file, "Beta"), "approve-and-apply");
    assert.match(readFileSync(join(rootDir, file), "utf8"), /Beta/);
    assert.doesNotMatch(readFileSync(join(rootDir, "main.log"), "utf8"), /undefined references/);
  });

  it("rejects a stale proposal build when another included source changes", async (t) => {
    if (detectTexEngine("pdflatex") !== "pdflatex") return t.skip("Requires pdflatex");
    const rootDir = mkdtempSync(join(tmpdir(), "galley-tex-stale-"));
    t.after(() => rmSync(rootDir, { recursive: true, force: true }));
    const paths = resolveStatePaths(rootDir);
    const project = { rootDir, paths, texEntry: "main.tex", engine: "pdflatex", canApply: true };
    const source = "\\documentclass{article}\\begin{document}Alpha. \\input{chapter}\\end{document}";
    writeFileSync(join(rootDir, "main.tex"), source);
    writeFileSync(join(rootDir, "chapter.tex"), "Old chapter.");
    saveAnnotations(paths, [{ id: "one", note: "Change Alpha" }]);
    const p = submitProposal(rootDir, paths, {
      title: "Edit", file: "main.tex", original: "Alpha", replacement: "Beta", annotationIds: ["one"],
    });
    const applying = decideProposal(project, p, "approve-and-apply");
    writeFileSync(join(rootDir, "chapter.tex"), "New chapter.");
    await assert.rejects(applying, /changed during build.*chapter\.tex/);
    assert.equal(readFileSync(join(rootDir, "main.tex"), "utf8"), source);
    assert.equal(existsSync(join(rootDir, "main.pdf")), false);
    assert.ok(!loadAnnotations(paths)[0].resolved);
    const retry = decideProposal(project, p, "approve-and-apply");
    writeFileSync(join(rootDir, "main.aux"), "An unrelated build");
    await retry;
    assert.ok(loadAnnotations(paths)[0].resolved);
  });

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
