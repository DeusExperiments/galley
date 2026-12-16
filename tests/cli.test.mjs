import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { resolveStatePaths, saveAnnotations } from "../dist/index.js";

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

  it("keeps simultaneous CLI resolutions in both review files", async t => {
    const dir = mkdtempSync(join(tmpdir(), "galley-parallel-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "index.html"), "<main><p>Alpha</p></main>");
    const paths = resolveStatePaths(dir);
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
    assert.match(run("feedback"), /ID: `a1` · Open/);
    writeFileSync(paths.draftJson, JSON.stringify({ meta: { title: "Draft title" } }));
    run("resolve", "a1");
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
});
