import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { initArticle, startServer } from "../dist/index.js";

describe("galley loopback server & lossless sync", () => {
  it("rejects an old tab after the same port switches reviews", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "galley-port-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    initArticle({ targetDir: dir, title: "First article" });
    const options = { articleDir: dir, port: 0, quiet: true, enableHistory: false };
    const first = await startServer(options);
    const project = async server => {
      const html = await (await fetch(server.url)).text();
      const id = html.match(/data-galley-project="([a-f0-9]{64})"/)?.[1];
      assert.ok(id);
      return id;
    };
    const old = await project(first).finally(() => first.close());
    const second = await startServer({ ...options, port: first.port, stateDir: ".other" });
    try {
      const current = await project(second);
      assert.notEqual(current, old);
      const headers = { "X-Galley-Project": old, "Content-Type": "application/json" };
      for (const [path, body] of [["annotations", { annotations: [] }], ["draft", { draft: {} }]]) {
        const url = second.url + "api/" + path;
        assert.equal((await fetch(url, { headers })).status, 409);
        assert.equal((await fetch(url, { method: "PUT", headers, body: JSON.stringify(body) })).status, 409);
        assert.equal(existsSync(join(dir, ".other", path + ".json")), false);
      }
      assert.equal((await fetch(second.url + "api/history", { headers })).status, 409);
      assert.equal((await fetch(second.url + "api/annotations", { headers: { "X-Galley-Project": current } })).status, 200);
    } finally {
      await second.close();
    }

    const ids = new Set([old]);
    for (const name of ["proof.pdf", "supplement.pdf"]) {
      const pdfFile = join(dir, name);
      writeFileSync(pdfFile, "%PDF-1.4");
      const pdf = await startServer({ ...options, pdfFile });
      ids.add(await project(pdf).finally(() => pdf.close()));
    }
    assert.equal(ids.size, 3, "each PDF and the article get distinct identities");
  });

  it("injects studio assets on HTML, serves /__galley/*, enforces CORS, and syncs JSON+MD atomically", async () => {
    const dir = mkdtempSync(join(tmpdir(), "galley-srv-"));
    try {
      initArticle({ targetDir: dir, title: "Server Test Post" });
      const srv = await startServer({ articleDir: dir, host: "127.0.0.1", port: 0, quiet: true });

      try {
        // 1. HTML auto-injection leaves disk clean while injecting dev studio over HTTP
        const htmlResp = await fetch(srv.url);
        assert.equal(htmlResp.status, 200);
        const servedHtml = await htmlResp.text();
        assert.match(servedHtml, /\/__galley\/studio\.css/);
        assert.match(servedHtml, /\/__galley\/studio\.js/);

        const diskHtml = readFileSync(join(dir, "index.html"), "utf8");
        assert.doesNotMatch(diskHtml, /\/__galley\/studio\.js/);

        // 2. Studio assets load cleanly
        const jsResp = await fetch(`${srv.url}__galley/studio.js`);
        assert.equal(jsResp.status, 200);
        const cssResp = await fetch(`${srv.url}__galley/studio.css`);
        assert.equal(cssResp.status, 200);

        // 3. Health endpoint
        const health = await (await fetch(`${srv.url}api/health`)).json();
        assert.equal(health.ok, true);
        assert.equal(health.tool, "galley");

        // 4. Reject non-loopback Origin
        const badOrigin = await fetch(`${srv.url}api/annotations`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://evil.example",
          },
          body: JSON.stringify({ annotations: [] }),
        });
        assert.equal(badOrigin.status, 403);

        // 5. Lossless POST merge for annotations + dual JSON/MD write
        const p1 = await fetch(`${srv.url}api/annotations`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: `http://127.0.0.1:${srv.port}` },
          body: JSON.stringify({
            annotations: [
              { id: "a1", kind: "highlight", paraNum: 2, quote: "stable ¶N anchor", note: "Keep crisp", color: "yellow", createdAt: 10 },
            ],
          }),
        });
        assert.equal(p1.status, 200);

        const p2 = await fetch(`${srv.url}api/annotations`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            annotations: [
              { id: "a2", kind: "edit", paraNum: 1, quote: "raw diffs", replacement: "patch diffs", note: "Clearer", createdAt: 20 },
            ],
          }),
        });
        const merged = await p2.json();
        assert.equal(merged.count, 2);
        assert.equal(merged.annotations[0].id, "a2"); // sorted by paraNum

        assert.equal(existsSync(join(dir, ".galley", "annotations.json")), true);
        const annMd = readFileSync(join(dir, ".galley", "annotations.md"), "utf8");
        assert.match(annMd, /\*\*¶1\*\* \(inline edit\)/);
        assert.match(annMd, /Replacement: "patch diffs"/);
        assert.match(annMd, /\*\*¶2\*\* \(yellow\)/);

        // 6. PUT replaces annotations completely
        const putRes = await (
          await fetch(`${srv.url}api/annotations`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ annotations: [{ id: "only", paraNum: 3, quote: "hello", createdAt: 30 }] }),
          })
        ).json();
        assert.equal(putRes.count, 1);

        // 7. Draft sync writes both draft.json and draft.md
        const dRes = await (
          await fetch(`${srv.url}api/draft`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              draft: {
                updatedAt: 100,
                meta: { title: "Revised Title", originalTitle: "Server Test Post" },
                blocks: { "orig-1": { paraNum: 1, paragraphs: ["Updated opening paragraph."] } },
              },
            }),
          })
        ).json();
        assert.equal(dRes.ok, true);
        const draftMd = readFileSync(join(dir, ".galley", "draft.md"), "utf8");
        assert.match(draftMd, /\*\*Title\*\*: "Revised Title"/);
        assert.match(draftMd, /Updated opening paragraph\./);
      } finally {
        await srv.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves status across stale saves and refuses to overwrite damaged files", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "galley-sync-"));
    initArticle({ targetDir: dir });
    const srv = await startServer({ articleDir: dir, port: 0, enableHistory: false, quiet: true });
    t.after(async () => {
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const request = (file, method, data) => fetch(`${srv.url}api/${file}`, {
      method, headers: { "Content-Type": "application/json", Origin: new URL(srv.url).origin },
      body: JSON.stringify(data),
    });
    const patch = (id, resolved) => request("annotations", "PATCH", { id, resolved });
    const note = { id: "first", note: "Check this" };
    const preflight = await request("annotations", "OPTIONS");
    assert.match(preflight.headers.get("Access-Control-Allow-Methods"), /PATCH/);
    assert.equal((await patch(note.id, "yes")).status, 400);
    assert.equal((await patch(note.id, true)).status, 404);
    assert.equal((await request("annotations", "PUT", [note])).status, 200);
    assert.equal((await patch(note.id, true)).status, 200);
    const saved = await (await request("annotations", "PUT", [note])).json();
    assert.deepEqual(saved.annotations, [{ ...note, resolved: true }]);
    assert.equal((await patch(note.id, false)).status, 200);
    const merged = await (await request("annotations", "POST", saved)).json();
    assert.deepEqual(merged.annotations, [{ ...note, resolved: false }]);
    assert.equal((await request("annotations", "PUT", [{}])).status, 400);

    const json = join(dir, ".galley", "annotations.json");
    writeFileSync(json, "broken");
    assert.equal((await patch(note.id, true)).status, 500);
    assert.equal((await request("annotations", "PUT", [note])).status, 500);
    assert.equal(readFileSync(json, "utf8"), "broken");
  });
});
