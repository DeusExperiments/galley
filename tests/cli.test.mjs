import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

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
});
