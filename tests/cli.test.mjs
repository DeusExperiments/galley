import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { resolveStatePaths, saveAnnotations } from "../dist/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(HERE, "..", "dist", "cli.js");

function runCli(args) {
  return execFileSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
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
});
