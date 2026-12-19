import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import {
  bakeArticle,
  captureRevision,
  detectTexEngine,
  diffRevisions,
  findSyncTexForPdf,
  localTexInputs,
  emptyDraft,
  initArticle,
  listRevisions,
  loadDraft,
  readRevisionFile,
  readRevisionPdf,
  resolveHistoryPaths,
  resolveStatePaths,
  restoreRevision,
  saveAnnotations,
  saveDraft,
  startServer,
  verifyArticle,
} from "../dist/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(HERE, "..", "dist", "cli.js");

describe("galley version history", () => {
  it("restores the saved chapter list and preserves edits made just before restore", t => {
    const dir = mkdtempSync(join(tmpdir(), "galley-history-tex-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const main = join(dir, "main.tex");
    const history = (action, ...args) => execFileSync(process.execPath,
      [CLI, "history", action, main, ...args], { stdio: "pipe" });
    const switchTo = name => {
      writeFileSync(main, "\\input{" + name + "}");
      writeFileSync(join(dir, "main.fls"), "INPUT main.tex\nINPUT " + name + ".tex\n");
    };
    const one = join(dir, "one.tex");
    const two = join(dir, "two.tex");
    writeFileSync(one, "Original");
    writeFileSync(two, "Unrelated");
    switchTo("one");
    history("save");
    const paths = resolveStatePaths(dir, ".galley", "main.tex");
    writeFileSync(one, "Edited");
    writeFileSync(two, "New chapter");
    switchTo("two");
    saveDraft(paths, { ...emptyDraft(), meta: { title: "Unsaved" } });
    history("restore", "rev_0001");
    assert.equal(readFileSync(main, "utf8"), "\\input{one}");
    assert.equal(readFileSync(one, "utf8"), "Original");
    assert.equal(readFileSync(two, "utf8"), "New chapter");
    const [restored, backup, original] = listRevisions(paths.stateDir).revisions;
    assert.deepEqual(restored.texInputs, original.texInputs);
    assert.deepEqual(backup.texInputs, ["main.tex", "two.tex"]);
    assert.equal(readRevisionFile(paths.stateDir, backup.id, "one.tex"), "Edited");
    assert.equal(JSON.parse(readRevisionFile(paths.stateDir, backup.id, ".galley/draft.json")).meta.title, "Unsaved");

    utimesSync(join(dir, "main.fls"), 1, 1);
    writeFileSync(main, "\\input{one} with edits");
    history("restore", backup.id);
    assert.equal(readFileSync(main, "utf8"), "\\input{two}");
    assert.equal(loadDraft(paths).meta.title, "Unsaved");
    const previous = listRevisions(paths.stateDir).revisions[1];
    assert.deepEqual(previous.texInputs, original.texInputs);
    history("restore", previous.id);
    assert.equal(readFileSync(main, "utf8"), "\\input{one} with edits");

    for (const name of ["two", "one"]) {
      if (name === "one") rmSync(join(dir, "main.fls"));
      writeFileSync(main, "\\input{" + name + "}");
      history("save");
      const id = listRevisions(paths.stateDir).headId;
      writeFileSync(main, "Later");
      assert.throws(() => history("restore", id), /recorded LaTeX inputs/);
      assert.equal(readFileSync(main, "utf8"), "Later");
      history("restore", id, "--file", "main.tex");
      assert.equal(readFileSync(main, "utf8"), "\\input{" + name + "}");
    }
    switchTo("missing");
    history("save");
    const incomplete = listRevisions(paths.stateDir).headId;
    writeFileSync(main, "Later");
    assert.throws(() => history("restore", incomplete), /Missing missing.tex/);
    assert.equal(readFileSync(main, "utf8"), "Later");
  });

  it("refuses damaged history before replacing files or resetting the index", t => {
    const dir = mkdtempSync(join(tmpdir(), "galley-history-damage-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const paths = resolveStatePaths(dir);
    const opts = { rootDir: dir, stateDir: paths.stateDir, author: "human", trigger: "autosave" };
    const { blobsDir, indexPath } = resolveHistoryPaths(paths.stateDir);
    for (const file of ["index.html", "index.md"]) writeFileSync(join(dir, file), "Old " + file);
    const rev = captureRevision(opts).revision;
    for (const file of ["index.html", "index.md"]) writeFileSync(join(dir, file), "New " + file);
    writeFileSync(paths.draftJson, "{");
    assert.throws(() => restoreRevision({ ...opts, revId: rev.id }), /Invalid JSON/);
    assert.equal(readFileSync(join(dir, "index.html"), "utf8"), "New index.html");
    assert.equal(readFileSync(paths.draftJson, "utf8"), "{");
    rmSync(paths.draftJson);
    const blob = join(blobsDir, rev.files["index.md"] + ".gz");
    rmSync(blob);
    for (const data of [null, "broken", gzipSync("wrong content")]) {
      if (data) writeFileSync(blob, data);
      assert.throws(() => restoreRevision({ ...opts, revId: rev.id }), /history blob/i);
      assert.equal(readFileSync(join(dir, "index.html"), "utf8"), "New index.html");
      assert.equal(listRevisions(paths.stateDir).headId, rev.id);
    }
    for (const data of ["{", "{}", '{"version":1,"revisions":[{}]}']) {
      writeFileSync(indexPath, data);
      assert.throws(() => captureRevision(opts), /Invalid history index/);
      assert.equal(readFileSync(indexPath, "utf8"), data);
    }
    rmSync(indexPath);
    assert.throws(() => captureRevision(opts), /Missing history index/);
    assert.equal(existsSync(indexPath), false);
  });

  it("rolls back sources, notes and drafts if the last restored file cannot be written", t => {
    const dir = mkdtempSync(join(tmpdir(), "galley-history-rollback-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const paths = resolveStatePaths(dir);
    const html = join(dir, "index.html");
    const opts = { rootDir: dir, stateDir: paths.stateDir, author: "human", trigger: "autosave" };
    writeFileSync(html, "Original");
    saveDraft(paths, { ...emptyDraft(), meta: { title: "Original" } });
    saveAnnotations(paths, [{ id: "original" }]);
    const rev = captureRevision(opts).revision;
    writeFileSync(html, "Edited");
    saveDraft(paths, { ...emptyDraft(), meta: { title: "Edited" } });
    saveAnnotations(paths, [{ id: "edited" }]);
    rmSync(paths.draftMd);
    mkdirSync(paths.draftMd);
    const files = ["index.html", ".galley/annotations.json", ".galley/draft.json"];
    assert.throws(() => restoreRevision({ ...opts, files, revId: rev.id, includeAnnotations: true }), /EISDIR|EPERM/);
    assert.equal(readFileSync(html, "utf8"), "Edited");
    assert.equal(loadDraft(paths).meta.title, "Edited");
    assert.equal(JSON.parse(readFileSync(paths.annotationsJson))[0].id, "edited");
    const last = listRevisions(paths.stateDir).revisions[0];
    assert.equal(last.trigger, "autosave");
    assert.equal(readRevisionFile(paths.stateDir, last.id, "index.html"), "Edited");
  });

  it("retains shared PDF bytes only on the matching versions across pruning and restore", t => {
    const dir = mkdtempSync(join(tmpdir(), "galley-history-prune-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const { stateDir } = resolveStatePaths(dir);
    const opts = { rootDir: dir, entry: "main.tex", stateDir, author: "human", trigger: "autosave",
      pdfPath: join(dir, "main.pdf"), pdfLimit: 1 };
    writeFileSync(opts.pdfPath, "Same PDF");
    writeFileSync(join(dir, opts.entry), "Original");
    const first = captureRevision(opts).revision;
    writeFileSync(join(dir, opts.entry), "Edited");
    const second = captureRevision(opts).revision;
    assert.equal(readRevisionPdf(stateDir, first.id), null);
    assert.equal(readRevisionPdf(stateDir, second.id).toString(), "Same PDF");
    const restored = restoreRevision({ ...opts, revId: first.id }).revision;
    assert.equal(restored.parentId, second.id);
    assert.equal(readRevisionPdf(stateDir, restored.id), null);

    // A failed index write must leave the previous revision's last PDF readable.
    writeFileSync(opts.pdfPath, "New PDF");
    t.mock.method(Date, "now", () => 1234);
    mkdirSync(`${resolveHistoryPaths(stateDir).indexPath}.${process.pid}.1234.tmp`);
    assert.throws(() => captureRevision(opts), /EISDIR|EPERM/);
    assert.equal(readRevisionPdf(stateDir, second.id).toString(), "Same PDF");
  });

  it("keeps PDF history read-only and scopes a LaTeX restore to the paper and its draft", async t => {
    const dir = mkdtempSync(join(tmpdir(), "galley-history-pdf-"));
    const pdf = join(dir, "paper.pdf");
    const tex = join(dir, "paper.tex");
    const html = join(dir, "index.html");
    const other = join(dir, "other.tex");
    writeFileSync(pdf, "%PDF-1.4\n");
    writeFileSync(join(dir, "paper.synctex.gz"), "truncated");
    for (const path of [tex, html, other]) writeFileSync(path, "Before");
    const srv = await startServer({ articleDir: pdf, port: 0, quiet: true, watchExternal: false });
    t.after(async () => {
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    });
    for (const path of [tex, html, other]) writeFileSync(path, "After");
    const history = `${srv.url}api/history`;
    assert.equal((await (await fetch(history)).json()).canRestore, false);
    assert.deepEqual((await (await fetch(`${history}/rev_0001/diff`)).json()).restoreFiles, []);
    for (const body of [{}, { files: ["paper.tex"] }]) {
      const res = await fetch(`${history}/rev_0001/restore`, { method: "POST", body: JSON.stringify(body) });
      assert.equal(res.status, 403);
    }
    const restore = (target, ...args) => execFileSync(process.execPath,
      [CLI, "history", "restore", target, "rev_0001", ...args], { stdio: "pipe" });
    assert.throws(() => restore(pdf), /PDF reviews are read-only/);
    assert.throws(() => restore(dir, "--pdf", "paper.pdf"), /PDF reviews are read-only/);
    assert.throws(() => restore(tex, "--file", "paper.tex", "--file", "other.tex"), /this document/);
    assert.equal(readFileSync(tex, "utf8"), "After");

    const paths = resolveStatePaths(dir, ".galley", "paper.tex");
    saveDraft(paths, { ...emptyDraft(), texPatches: [
      { id: "p", file: "paper.tex", startLine: 1, endLine: 1, original: "Before", replacement: "Later" },
    ] });
    restore(tex);
    assert.equal(readFileSync(tex, "utf8"), "Before");
    assert.equal(readFileSync(html, "utf8"), "After");
    assert.equal(readFileSync(other, "utf8"), "After");
    assert.deepEqual(loadDraft(paths).texPatches ?? [], []);
  });

  it("uses the latest build's project inputs after switching TeX engines", t => {
    const dir = mkdtempSync(join(tmpdir(), "galley-inputs-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const stem = join(dir, "paper");
    writeFileSync(stem + ".fls", "INPUT ./old.tex\nINPUT ../neighbor.tex\nINPUT dist/draft.tex\n");
    assert.deepEqual(localTexInputs(dir, "paper.tex"), ["old.tex", "paper.tex"]);
    utimesSync(stem + ".fls", 1, 1);
    writeFileSync(stem + ".synctex.gz", gzipSync("Input:1:older.tex\n"));
    utimesSync(stem + ".synctex.gz", 2, 2);
    writeFileSync(stem + ".synctex", "Input:1:chapter.tex\n");
    assert.equal(findSyncTexForPdf(stem + ".pdf"), stem + ".synctex");
    assert.deepEqual(localTexInputs(dir, "paper.tex"), ["chapter.tex", "paper.tex"]);
  });

  it("rebuilds unrecorded chapters and keeps restore failures visible until a successful build", async t => {
    if (detectTexEngine("pdflatex") !== "pdflatex") return t.skip("Requires pdflatex");
    const dir = mkdtempSync(join(tmpdir(), "galley-restore-build-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const source = join(dir, "main.tex");
    const write = body => writeFileSync(source, "\\documentclass{article}\n\\begin{document}\n" + body + "\n\\end{document}");
    write("\\InvalidGalleyCommand");
    const paths = resolveStatePaths(dir, ".galley", "main.tex", true);
    captureRevision({ rootDir: dir, stateDir: paths.stateDir, entry: "main.tex", author: "system", trigger: "initial" });
    write("\\input{chapter}");
    writeFileSync(join(dir, "chapter.tex"), "Before");
    execFileSync("pdflatex", ["-interaction=batchmode", "main.tex"], { cwd: dir });
    writeFileSync(join(dir, "chapter.tex"), "After");
    const srv = await startServer({ articleDir: source, texEngine: "pdflatex", port: 0, quiet: true, watchExternal: false });
    try {
      const info = async () => (await fetch(srv.url + "api/pdf/info")).json();
      assert.equal((await info()).hasSyncTex, true);
      const result = await (await fetch(srv.url + "api/history/rev_0001/restore", {
        method: "POST", body: "{}",
      })).json();
      assert.equal(result.restored, true);
      assert.equal(result.compiled.ok, false);
      assert.equal(result.ok, false);
      assert.match(readFileSync(source, "utf8"), /InvalidGalleyCommand/);
      assert.match((await info()).buildError, /restored.*failed/i);
      write("Corrected");
      await fetch(srv.url + "api/latex/compile", { method: "POST" });
      assert.equal((await info()).buildError, undefined);
    } finally {
      await srv.close();
    }
  });

  it("tracks deduplicated revisions, external agent edits, word diffs, non-destructive restore, and stays invisible to bake/verify", async () => {
    const dir = mkdtempSync(join(tmpdir(), "galley-hist-"));
    const distDir = join(dir, "dist");
    try {
      initArticle({ targetDir: dir, title: "Versioned Paper" });
      const neighbor = join(dir, "other.html");
      writeFileSync(neighbor, "Before");
      const paths = resolveStatePaths(dir);
      const srv = await startServer({ articleDir: dir, host: "127.0.0.1", port: 0, quiet: true });

      try {
        const html = await (await fetch(srv.url)).text();
        assert.match(html, /\/__galley\/history\.css/);
        assert.match(html, /\/__galley\/history\.js/);

        const initList = await (await fetch(`${srv.url}api/history`)).json();
        assert.equal(initList.revisions.length, 1);
        assert.equal(initList.revisions[0].id, "rev_0001");
        assert.equal(initList.revisions[0].trigger, "initial");

        const blobsBefore = readdirSync(resolveHistoryPaths(paths.stateDir).blobsDir).length;
        const dup = captureRevision({
          rootDir: dir,
          stateDir: paths.stateDir,
          author: "human",
          trigger: "autosave",
        });
        assert.equal(dup.created, false);
        assert.equal(readdirSync(resolveHistoryPaths(paths.stateDir).blobsDir).length, blobsBefore);

        const htmlPath = join(dir, "index.html");
        const origHtml = readFileSync(htmlPath, "utf8");
        const editedHtml = origHtml.replace(
          "Writing a serious technical essay",
          "Writing a verifiable technical research paper",
        );
        writeFileSync(htmlPath, editedHtml, "utf8");
        writeFileSync(neighbor, "After");

        let foundAgent = false;
        for (let i = 0; i < 30; i++) {
          const cur = await (await fetch(`${srv.url}api/history`)).json();
          if (cur.revisions.some((r) => r.author === "agent" && r.trigger === "external-edit")) {
            foundAgent = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 100));
        }
        assert.equal(foundAgent, true);

        const snapRes = await (
          await fetch(`${srv.url}api/history/snapshot`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ label: "After agent tighten" }),
          })
        ).json();
        assert.equal(snapRes.ok, true);
        assert.equal(snapRes.revision.label, "After agent tighten");

        const listAfter = listRevisions(paths.stateDir);
        const latestId = listAfter.headId;
        assert.ok(latestId);

        const diff = diffRevisions(paths.stateDir, "rev_0001", latestId);
        const htmlDiff = diff.files.find((f) => f.path === "index.html");
        assert.ok(htmlDiff);
        assert.equal(htmlDiff.status, "modified");
        assert.ok(htmlDiff.ops.some((o) => o.op === "delete" && o.text.includes("serious")));
        assert.ok(htmlDiff.ops.some((o) => o.op === "insert" && o.text.includes("verifiable")));

        const restore = body => fetch(`${srv.url}api/history/rev_0001/restore`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        for (const body of [null, { files: null }, { files: [] }, { files: ["index.html", "other.html"] }]) {
          assert.equal((await restore(body)).status, 400);
          assert.equal(readFileSync(htmlPath, "utf8"), editedHtml);
        }
        const restoreRes = await (await restore({ includeAnnotations: false })).json();
        assert.equal(restoreRes.ok, true);
        assert.equal(restoreRes.revision.trigger, "restore");
        assert.equal(restoreRes.revision.restoredFrom, "rev_0001");
        assert.equal(readFileSync(htmlPath, "utf8"), origHtml);
        assert.equal(readFileSync(neighbor, "utf8"), "After");

        const afterRestore = listRevisions(paths.stateDir);
        assert.ok(afterRestore.revisions.length >= 3);
        assert.ok(afterRestore.revisions.some((r) => r.label === "After agent tighten"));

        restoreRevision({ rootDir: dir, stateDir: paths.stateDir, revId: latestId });
        assert.equal(readFileSync(htmlPath, "utf8"), editedHtml);

        const cliList = execFileSync(process.execPath, [CLI, "history", "list", dir, "--named"], {
          encoding: "utf8",
        });
        assert.match(cliList, /After agent tighten/);

        bakeArticle({ articleDir: dir, outDir: distDir });
        assert.equal(existsSync(join(distDir, ".galley")), false);
        const report = verifyArticle({ articleDir: distDir, strict: true });
        assert.equal(report.ok, true, JSON.stringify(report, null, 2));
      } finally {
        await srv.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
