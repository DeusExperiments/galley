import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { emptyDraft, resolveStatePaths, saveAnnotations, saveDraft } from "../dist/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(HERE, "..", "dist", "cli.js");

function runCli(args) {
  return execFileSync(process.execPath, [CLI, ...args], { encoding: "utf8", stdio: "pipe" });
}

describe("galley CLI end-to-end", () => {
  it("runs init -> verify -> bake -> verify -> feedback cleanly", () => {
    const work = mkdtempSync(join(tmpdir(), "galley-cli-"));
    const articleDir = join(work, "post");
    const distDir = join(work, "dist");
    const fbOut = join(work, "feedback.md");
    try {
      const help = runCli(["--help"]);
      assert.match(help, /galley init/);
      assert.match(help, /galley serve/);

      const initOut = runCli(["init", articleDir, "--title", "CLI Smoke Essay"]);
      assert.match(initOut, /Initialized Galley article/);
      assert.equal(existsSync(join(articleDir, "index.html")), true);

      const v1 = runCli(["verify", articleDir, "--strict"]);
      assert.match(v1, /galley verify: PASS/);

      const bakeOut = runCli(["bake", articleDir, "--out", distDir]);
      assert.match(bakeOut, /Baked clean static article/);

      const v2 = runCli(["verify", distDir, "--strict", "--json"]);
      const parsed = JSON.parse(v2);
      assert.equal(parsed.ok, true);

      saveAnnotations(resolveStatePaths(articleDir), []);
      runCli(["feedback", articleDir, "--out", fbOut]);
      assert.match(readFileSync(fbOut, "utf8"), /# Galley Feedback Bundle/);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("skips old HTML builds and refuses to reuse an output containing review files", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "galley-export-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "index.html"), "<main><p>New article</p></main>");
    mkdirSync(join(dir, "dist"));
    writeFileSync(join(dir, "dist/index.html"), '<img src="obsolete.png">');
    mkdirSync(join(dir, "assets/dist"), { recursive: true });
    writeFileSync(join(dir, "assets/dist/theme.css"), "main{}");
    const out = join(dir, "public");
    const bake = () => runCli(["bake", dir, "--out", out, "--state-dir", "reviews"]);
    bake();
    assert.equal(existsSync(join(out, "dist")), false);
    assert.ok(existsSync(join(out, "assets/dist/theme.css")));
    runCli(["verify", out, "--strict"]);
    const stale = resolveStatePaths(out, "reviews");
    saveAnnotations(stale, [{ id: "one", note: "Private" }]);
    assert.throws(bake, /fresh --out/);
    assert.match(readFileSync(stale.annotationsJson, "utf8"), /Private/);
  });

  it("uses the selected review for feedback and export when a blog and paper share a directory", t => {
    const dir = mkdtempSync(join(tmpdir(), "galley-mixed-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const tex = join(dir, "paper.tex");
    writeFileSync(tex, "Paper");
    writeFileSync(join(dir, "index.html"), "<main><p>Blog</p></main>");
    const paper = resolveStatePaths(dir, "reviews", "paper.tex", true);
    const blog = resolveStatePaths(dir, "reviews", "index.html", true);
    saveAnnotations(paper, [{ id: "paper-only" }]);
    saveDraft(blog, { ...emptyDraft(), blocks: { "orig-1": { paragraphs: ["New blog"] } } });
    const run = (...args) => runCli([...args, "--state-dir", "reviews"]);
    assert.match(run("feedback", tex), /paper-only/);
    assert.doesNotMatch(run("feedback", dir), /paper-only/);
    run("bake", dir);
    assert.equal(readFileSync(join(dir, "dist/index.md"), "utf8"), "New blog\n");
    assert.ok(!existsSync(join(dir, "dist/reviews")));
  });

  it("keeps ambiguous local reviews unassigned and upgrades old identity files before a move", t => {
    const base = mkdtempSync(join(tmpdir(), "galley-move-"));
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const original = join(base, "post");
    const moved = join(base, "renamed");
    mkdirSync(original);
    writeFileSync(join(original, "index.html"), "<p>Post</p>");
    writeFileSync(join(original, "paper.pdf"), "%PDF");
    const legacy = resolveStatePaths(original);
    saveAnnotations(legacy, [{ id: "post" }]);
    assert.throws(() => runCli(["bake", original]), /--adopt-review/);
    const marker = join(legacy.baseDir, ".galley-document");
    assert.ok(!existsSync(marker));
    const paths = resolveStatePaths(original, ".galley", "index.html", "adopt");
    writeFileSync(marker, paths.documentId);
    renameSync(original, moved);
    assert.throws(() => runCli(["bake", moved]), /original location/);
    renameSync(moved, original);
    resolveStatePaths(original, ".galley", "index.html", true);
    renameSync(original, moved);
    assert.match(runCli(["feedback", moved]), /ID: `post`/);
  });

  it("keeps simultaneous CLI resolutions in both review files", async t => {
    const dir = mkdtempSync(join(tmpdir(), "galley-parallel-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "index.html"), "<main><p>Alpha</p></main>");
    const paths = resolveStatePaths(dir, ".galley", "index.html", true);
    const notes = Array.from({ length: 400 }, (_, i) => ({ id: "n" + i, quote: "Alpha", note: "Edit this text." }));
    saveAnnotations(paths, notes);
    // A terminated writer can leave its lock behind.
    const api = new URL("../dist/index.js", import.meta.url);
    execFileSync(process.execPath, ["--input-type=module", "-e",
      `import { resolveStatePaths, withReviewWrite } from "${api}";
       await withReviewWrite(resolveStatePaths("."), () => process.exit(0));`], { cwd: dir });
    const selected = notes.slice(0, 6);
    await Promise.all(selected.map(n => promisify(execFile)(process.execPath, [CLI, "resolve", dir, n.id])));
    const saved = JSON.parse(readFileSync(paths.annotationsJson, "utf8"));
    assert.deepEqual(saved.filter(n => n.resolved).map(n => n.id), selected.map(n => n.id));
    assert.equal(readFileSync(paths.annotationsMd, "utf8").match(/· Resolved/g).length, selected.length);
  });

  it("resolves and reopens by ID without losing earlier annotations or draft edits", (t) => {
    const work = mkdtempSync(join(tmpdir(), "galley-review-"));
    t.after(() => rmSync(work, { recursive: true, force: true }));
    const paths = resolveStatePaths(work, "private");
    const run = (cmd, ...args) => runCli([cmd, work, ...args, "--state-dir", paths.stateDir]);
    const note = { id: "a1", page: 2, quote: "Original", note: "Check this", rects: [[0, 0, 1, 1]] };
    saveAnnotations(paths, [note, { id: "a2", page: 2, note: "Keep me open" }]);
    chmodSync(paths.annotationsJson, 0o600);
    assert.match(run("feedback"), /ID: `a1` · Open/);
    writeFileSync(paths.draftJson, JSON.stringify({ meta: { title: "Draft title" } }));
    rmSync(paths.annotationsMd);
    mkdirSync(paths.annotationsMd);
    assert.throws(() => run("resolve", "a1"), /annotations\.md/);
    assert.equal(JSON.parse(readFileSync(paths.annotationsJson))[0].resolved, true);
    rmSync(paths.annotationsMd, { recursive: true });
    run("resolve", "a1");
    if (process.platform !== "win32") assert.equal(statSync(paths.annotationsJson).mode & 0o777, 0o600);
    const open = run("feedback");
    assert.doesNotMatch(open, /Check this/);
    assert.match(open, /Keep me open/);
    assert.match(open, /Draft title/);
    assert.match(run("feedback", "--all"), /ID: `a1` · Resolved/);
    assert.match(readFileSync(paths.annotationsMd, "utf8"), /ID: `a1` · Resolved/);
    run("resolve", "a2");
    assert.match(run("feedback"), /No open annotations/);
    assert.throws(() => run("resolve", "unknown"), /Unknown annotation ID/);
    run("reopen", "a1");
    assert.deepEqual(JSON.parse(readFileSync(paths.annotationsJson))[0], { ...note, resolved: false });
    assert.match(run("feedback"), /Check this/);
  });

  it("reports missing or damaged state without overwriting a previous export", (t) => {
    const work = mkdtempSync(join(tmpdir(), "galley-feedback-"));
    t.after(() => rmSync(work, { recursive: true, force: true }));
    const out = join(work, "feedback.md");
    const feedback = () => runCli(["feedback", work, "--state-dir", work, "--out", out]);
    writeFileSync(out, "keep");
    assert.throws(feedback, /No annotations.json or draft.json.*--state-dir/);
    const paths = resolveStatePaths(work, work);
    for (const bad of ["{", "{}", "[null]", '[{"id":"a","resolved":"yes"}]', '[{"id":"a"},{"id":"a"}]']) {
      writeFileSync(paths.annotationsJson, bad);
      assert.throws(feedback, /Invalid .*annotations\.json/);
    }
    writeFileSync(paths.annotationsJson, "[]");
    for (const bad of ["{", "[]", '{"blocks":true}', '{"texPatches":[null]}']) {
      writeFileSync(paths.draftJson, bad);
      assert.throws(feedback, /Invalid .*draft\.json/);
    }
    assert.equal(readFileSync(out, "utf8"), "keep");
    writeFileSync(paths.draftJson, '{"meta":{"title":"Only a draft"}}');
    rmSync(paths.annotationsJson);
    feedback();
    assert.match(readFileSync(out, "utf8"), /Only a draft/);
    writeFileSync(paths.annotationsMd, "A note survived");
    assert.throws(feedback, /ENOENT.*annotations\.json/);
  });
});
