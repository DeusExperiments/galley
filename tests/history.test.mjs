import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  bakeArticle,
  captureRevision,
  diffRevisions,
  initArticle,
  listRevisions,
  resolveHistoryPaths,
  resolveStatePaths,
  restoreRevision,
  startServer,
  verifyArticle,
} from "../dist/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(HERE, "..", "dist", "cli.js");

describe("galley version history", () => {
  it("tracks deduplicated revisions, external agent edits, word diffs, non-destructive restore, and stays invisible to bake/verify", async () => {
    const dir = mkdtempSync(join(tmpdir(), "galley-hist-"));
    const distDir = join(dir, "dist");
    try {
      initArticle({ targetDir: dir, title: "Versioned Paper" });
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

        const restoreRes = await (
          await fetch(`${srv.url}api/history/rev_0001/restore`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ includeAnnotations: false }),
          })
        ).json();
        assert.equal(restoreRes.ok, true);
        assert.equal(restoreRes.revision.trigger, "restore");
        assert.equal(restoreRes.revision.restoredFrom, "rev_0001");
        assert.equal(readFileSync(htmlPath, "utf8"), origHtml);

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
