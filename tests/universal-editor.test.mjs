import assert from "node:assert/strict";
import { it } from "node:test";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { startServer } from "../dist/server.js";
import { readPdfText, locateSourceQuote } from "../dist/documents.js";
import { modifyBlock, inlineBlocks } from "../dist/inline.js";

async function client(server) {
  const shell = await (await fetch(server.url)).text();
  assert.match(shell, /editor-feedback.js/);
  const token = /name="galley-token" content="([^"]+)"/.exec(shell)[1];
  return async (path = "", data, file = "") => {
    const res = await fetch(
      server.url +
        "api/editor" +
        path +
        (file ? "?file=" + encodeURIComponent(file) : ""),
      {
        method: data === undefined ? "GET" : "POST",
        headers: {
          "X-Galley-Token": token,
          "Content-Type": "application/json",
        },
        body: data === undefined ? undefined : JSON.stringify(data),
      },
    );
    return { status: res.status, ...(await res.json()) };
  };
}
async function ready(api, file = "") {
  for (let i = 0; i < 100; i++) {
    const result = await api("/run", undefined, file);
    if (result.run?.status !== "running") return result.run;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("Proposal did not finish");
}

it("HTML and Markdown annotations remain separate from source, and structural edits preserve surrounding content", async () => {
  for (const [name, source] of [
    [
      "index.html",
      "<!doctype html><title>Test</title><h1>Heading</h1><p>Original passage.</p><script>window.original=true</script>",
    ],
    ["post.md", "---\ntitle: Test\n---\n# Heading\n\nOriginal passage.\n"],
  ]) {
    const root = mkdtempSync(join(tmpdir(), "galley-universal-"));
    let server;
    try {
      writeFileSync(join(root, name), source);
      server = await startServer({
        articleDir: join(root, name),
        port: 0,
        quiet: true,
        watchExternal: false,
      });
      const api = await client(server),
        snap = await api();
      const note = {
        id: "human-note",
        kind: "highlight",
        quote: "Original passage.",
        note: "Keep this idea",
        color: "yellow",
      };
      assert.equal(
        (await api("/annotations", { annotation: note })).annotations.length,
        1,
      );
      assert.equal((await api("/annotations")).annotations[0].document, name);
      assert.equal(readFileSync(join(root, name), "utf8"), source);
      const merged = await (
        await fetch(server.url + "api/annotations", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            changes: { upsert: [{ ...note, id: "proof-note" }], deleteIds: [] },
          }),
        })
      ).json();
      assert.equal(merged.annotations.length, 2);
      await fetch(server.url + "api/annotations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          changes: { upsert: [], deleteIds: ["proof-note"] },
        }),
      });
      assert.equal((await api("/annotations")).annotations[0].id, "human-note");
      assert.match(
        readFileSync(join(root, ".galley/annotations.md"), "utf8"),
        /Keep this idea/,
      );
      const blocks = inlineBlocks(source, snap.format);
      const split = modifyBlock(
        source,
        snap.format,
        blocks[1].id,
        "replace",
        "First paragraph.\n\nSecond paragraph.",
      );
      assert.match(split, /First paragraph/);
      assert.match(split, /Second paragraph/);
      const splitBlocks = inlineBlocks(split, snap.format);
      const combined = modifyBlock(
        split,
        snap.format,
        splitBlocks.slice(1).map((b) => b.id),
        "replace",
        "Merged paragraph.",
      );
      assert.match(combined, /Merged paragraph/);
      assert.doesNotMatch(combined, /Second paragraph/);
      if (snap.format === "html") {
        assert.match(split, /<script>window.original=true<\/script>/);
        const section = modifyBlock(
          source,
          "html",
          blocks[1].id,
          "section-after",
          "Added section",
        );
        const added = inlineBlocks(section, "html").find(
          (b) => b.html === "New paragraph.",
        );
        assert.doesNotMatch(
          modifyBlock(section, "html", added.id, "delete-section"),
          /Added section/,
        );
      } else {
        assert.ok(split.startsWith("---\ntitle: Test\n---"));
        const section = modifyBlock(
          source,
          "markdown",
          blocks[1].id,
          "section-after",
          "Added section",
        );
        const heading = inlineBlocks(section, "markdown").find((b) =>
          b.html.includes("Added section"),
        );
        assert.doesNotMatch(
          modifyBlock(section, "markdown", heading.id, "delete-section"),
          /Added section/,
        );
      }
      assert.equal(
        (await api("/annotations", { deleteId: note.id })).annotations.length,
        0,
      );
    } finally {
      await server?.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
});

it("LaTeX source sessions compile accepted edits; PDF review updates the working copy without altering the original", async (t) => {
  try {
    execFileSync("pdflatex", ["--version"], { stdio: "ignore" });
  } catch {
    t.skip("pdflatex is not installed");
    return;
  }
  const root = mkdtempSync(join(tmpdir(), "galley-universal-tex-"));
  let server, pdfServer;
  try {
    mkdirSync(join(root, "sections"));
    const main =
      "\\documentclass{article}\n\\begin{document}\n\\input{sections/body}\n\\end{document}\n";
    writeFileSync(join(root, "main.tex"), main);
    writeFileSync(
      join(root, "sections/body.tex"),
      "\\section{Results}\nOriginal passage.\n",
    );
    symlinkSync("/etc/passwd", join(root, "outside.tex"));
    server = await startServer({
      articleDir: join(root, "main.tex"),
      port: 0,
      quiet: true,
      watchExternal: false,
      texEngine: "pdflatex",
      editorRunner: async () => ({
        summary: "Clarified.",
        edits: [{ oldText: "Original passage.", newText: "Clearer passage." }],
      }),
    });
    assert.equal(
      locateSourceQuote(root, "Original passage.").file,
      "sections/body.tex",
    );
    const sourceMatch = await (
      await fetch(
        server.url +
          "api/synctex/inverse?page=1&x=170&y=208&quote=Original%20passage.",
      )
    ).json();
    assert.equal(sourceMatch.location.file, "sections/body.tex");
    assert.equal(sourceMatch.location.line, 2);
    const api = await client(server),
      first = await api(),
      sub = await api("", undefined, "sections/body.tex");
    assert.equal(sub.format, "latex");
    assert.equal(sub.path, "sections/body.tex");
    assert.equal(
      (await api("", undefined, "main.tex")).documentId,
      first.documentId,
    );
    assert.notEqual(first.documentId, sub.documentId);
    assert.ok(first.files.includes("sections/body.tex"));
    assert.equal((await api("", undefined, "outside.tex")).status, 400);
    assert.equal((await api("", undefined, "../escape.tex")).status, 400);
    const note = {
      id: "scoped",
      kind: "highlight",
      quote: "Original passage.",
      note: "Subfile note",
    };
    await api("/annotations", { annotation: note }, "sections/body.tex");
    assert.equal((await api("/annotations")).annotations.length, 0);
    assert.equal((await api("/annotations", { annotation: note })).status, 409);
    await api(
      "/run",
      { provider: "codex", instruction: "Clarify", revision: sub.revision },
      "sections/body.tex",
    );
    const run = await ready(api, "sections/body.tex");
    assert.equal(run.status, "ready");
    assert.equal(run.changes[0].line, 2);
    const accepted = await api(
      "/action",
      { id: run.id, action: "accept" },
      "sections/body.tex",
    );
    assert.equal(accepted.compiled.ok, true);
    assert.equal(readFileSync(join(root, "main.tex"), "utf8"), main);
    assert.match(
      readFileSync(join(root, "sections/body.tex"), "utf8"),
      /Clearer passage/,
    );
    assert.equal((await api("/conversation")).messages.length, 0);
    assert.ok(
      (await api("/conversation", undefined, "sections/body.tex")).messages
        .length >= 2,
    );
    const bytes = Buffer.from(
      await (await fetch(server.url + "__galley/document.pdf")).arrayBuffer(),
    );
    const standalone = join(root, "proof.pdf");
    writeFileSync(standalone, bytes);
    const extracted = await readPdfText(standalone);
    assert.match(extracted.source, /Clearer passage/);
    pdfServer = await startServer({
      articleDir: standalone,
      stateDir: ".proof-state",
      port: 0,
      quiet: true,
      watchExternal: false,
      editorRunner: async () => ({
        summary: "PDF suggestion.",
        edits: [{ oldText: "Clearer passage.", newText: "Final passage." }],
      }),
    });
    const pdfApi = await client(pdfServer),
      pdfSnap = await pdfApi();
    assert.equal(pdfSnap.format, "pdf");
    assert.equal(pdfSnap.readOnly, true);
    assert.equal(
      (await pdfApi("/save", { source: "corrupt", revision: pdfSnap.revision }))
        .status,
      400,
    );
    await pdfApi("/run", {
      provider: "codex",
      instruction: "Review",
      revision: pdfSnap.revision,
    });
    const pdfRun = await ready(pdfApi);
    assert.equal(pdfRun.status, "ready");
    assert.equal(pdfRun.changes[0].page, 1);
    const outcome = await pdfApi("/action", {
      id: pdfRun.id,
      action: "accept",
    });
    assert.equal(outcome.run.status, "accepted");
    assert.deepEqual(readFileSync(standalone), bytes);
    const annotations = (await pdfApi("/annotations")).annotations;
    assert.equal(annotations.length, 0);
    const layout = await pdfApi("/pdf-layout");
    assert.equal(layout.objects[0].page, 1);
    assert.equal(layout.objects[0].text, "Final passage.");
    assert.match((await pdfApi()).source, /Final passage/);
  } finally {
    await pdfServer?.close();
    await server?.close();
    rmSync(root, { recursive: true, force: true });
  }
});
