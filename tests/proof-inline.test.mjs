import assert from "node:assert/strict";
import { it } from "node:test";
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  rmSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PDFDocument, StandardFonts } from "pdf-lib";
import {
  prepareLatexPassage,
  applyLatexPassage,
  readProofBlocks,
} from "../dist/proof-text.js";
import { PdfEdits } from "../dist/pdf-edit.js";
import { startServer } from "../dist/server.js";
import { readPdfText } from "../dist/documents.js";

it("on-page LaTeX prose preserves commands, escapes inserted text, resolves subfiles and detects conflicts", () => {
  const root = mkdtempSync(join(tmpdir(), "galley-prose-"));
  try {
    mkdirSync(join(root, "sections"));
    const file = join(root, "sections/body.tex");
    const source =
      "\\section{A heading}\nA useful \\emph{writing assistant} keeps\\n".replace(
        "\\n",
        "\n",
      ) + "our intent and \\textbf{clear words}.\nMath $x+y$ stays intact.\n";
    writeFileSync(file, source);
    const prepared = prepareLatexPassage(
      root,
      "A useful writing assistant keeps our intent and clear words.",
    );
    assert.equal(prepared.anchor.file, "sections/body.tex");
    const edited = applyLatexPassage(
      source,
      prepared.anchor,
      "A useful writing partner keeps our intent and clear words.",
    );
    assert.match(edited, /\\emph\{writing partner\}/);
    assert.match(edited, /\\textbf\{clear words\}/);
    assert.match(edited, /\$x\+y\$/);
    const escaped = applyLatexPassage(
      source,
      prepared.anchor,
      "A useful writing assistant keeps 50% & $5 and clear words.",
    );
    assert.ok(escaped.includes("50\\% \\& \\$5"));
    assert.throws(
      () => applyLatexPassage(source + "changed", prepared.anchor, "Replace"),
      /source changed/,
    );
    assert.throws(
      () => prepareLatexPassage(root, "Math x+y stays intact."),
      /cannot be mapped/,
    );
    writeFileSync(join(root, "duplicate.tex"), source);
    assert.throws(
      () => prepareLatexPassage(root, "A heading"),
      /more than once/,
    );
    assert.equal(
      prepareLatexPassage(root, "A heading", {
        file: "sections/body.tex",
        line: 1,
      }).anchor.file,
      "sections/body.tex",
    );
    const equationSource =
      "Before.\n\\begin{equation}\nx + y = z\n\\end{equation}\nAfter.\n";
    writeFileSync(join(root, "math.tex"), equationSource);
    const math = prepareLatexPassage(root, "x+y=z (1)", {
      file: "math.tex",
      line: 3,
    });
    assert.equal(math.anchor.mode, "source");
    assert.equal(math.text, "x + y = z");
    const mathEdit = applyLatexPassage(
      equationSource,
      math.anchor,
      "x + 2y = z",
    );
    assert.equal(mathEdit, equationSource.replace("x + y", "x + 2y"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

async function fixturePdf(root) {
  const pdf = await PDFDocument.create(),
    page = pdf.addPage([600, 800]),
    font = await pdf.embedFont(StandardFonts.Helvetica);
  page.drawText(
    "A useful writing assistant makes clear edits.\nIt keeps the original idea intact.",
    { x: 60, y: 700, font, size: 12, lineHeight: 15 },
  );
  page.drawText("Another paragraph stays unchanged.", {
    x: 60,
    y: 600,
    font,
    size: 12,
  });
  const file = join(root, "proof.pdf");
  writeFileSync(file, await pdf.save());
  return file;
}
it("PDF passage editing reuses its text object, wraps lines, persists across reopen and rejects stale or overflowing saves atomically", async () => {
  const root = mkdtempSync(join(tmpdir(), "galley-page-"));
  try {
    const file = await fixturePdf(root),
      original = readFileSync(file);
    const blocks = await readProofBlocks(file);
    assert.equal(blocks.length, 2);
    assert.match(blocks[0].text, /intact/);
    const edits = new PdfEdits(file, root, join(root, ".galley"));
    await edits.prepare();
    const revision = edits.revision();
    let layout = await edits.editBlock(
      blocks[0].id,
      "A clearer writing assistant keeps the idea intact.",
      revision,
    );
    assert.equal(layout.objects.length, 1);
    assert.ok(layout.objects[0].lines.length >= 1);
    await assert.rejects(
      () => edits.editBlock(blocks[0].id, "Stale", revision),
      /changed/,
    );
    const revision2 = edits.revision();
    layout = await edits.editBlock(
      blocks[0].id,
      "A clear writing assistant.",
      revision2,
    );
    assert.equal(layout.objects.length, 1);
    const reopened = new PdfEdits(file, root, join(root, ".galley"));
    await reopened.prepare();
    assert.match(reopened.context().source, /A clear writing assistant/);
    assert.match(
      (await readPdfText(edits.output)).source,
      /A clear writing assistant/,
    );
    const before = readFileSync(edits.output),
      state = edits.get();
    await assert.rejects(
      () =>
        edits.editBlock(
          blocks[0].id,
          "Long content ".repeat(200),
          edits.revision(),
        ),
      /fit/,
    );
    assert.deepEqual(readFileSync(edits.output), before);
    assert.deepEqual(edits.get(), state);
    assert.deepEqual(readFileSync(file), original);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("PDF API supports on-page saves, inline accept/reject, subsequent proposals and working-copy conflict detection", async () => {
  const root = mkdtempSync(join(tmpdir(), "galley-page-api-"));
  let server;
  try {
    const file = await fixturePdf(root);
    server = await startServer({
      articleDir: file,
      port: 0,
      quiet: true,
      watchExternal: false,
      editorRunner: async () => ({
        summary: "Clearer.",
        edits: [
          { oldText: "useful", newText: "helpful" },
          { oldText: "unchanged", newText: "untouched" },
        ],
      }),
    });
    const shell = await (await fetch(server.url)).text(),
      token = /name="galley-token" content="([^"]+)"/.exec(shell)[1];
    const api = async (path = "", data) => {
      const response = await fetch(server.url + "api/editor" + path, {
        method: data === undefined ? "GET" : "POST",
        headers: {
          "X-Galley-Token": token,
          "Content-Type": "application/json",
        },
        body: data === undefined ? undefined : JSON.stringify(data),
      });
      return { status: response.status, ...(await response.json()) };
    };
    const blocks = (await api("/proof-blocks")).blocks;
    const prepared = await api("/proof-text", {
      operation: "prepare",
      annotation: { id: blocks[0].id },
    });
    const saved = await api("/proof-text", {
      operation: "apply",
      anchor: prepared.anchor,
      text: prepared.text.replace("makes clear edits", "offers clear edits"),
    });
    assert.equal(saved.status, 200);
    assert.match(saved.snapshot.source, /offers clear edits/);
    assert.notEqual(
      (
        await api("/proof-text", {
          operation: "apply",
          anchor: prepared.anchor,
          text: "stale",
        })
      ).status,
      200,
    );
    const start = async () => {
      await api("/run", {
        provider: "codex",
        instruction: "Improve",
        revision: (await api()).revision,
      });
      for (let i = 0; i < 100; i++) {
        const { run } = await api("/run");
        if (run.status !== "running") return run;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw Error("timeout");
    };
    let run = await start();
    assert.equal(run.status, "ready");
    let result = await api("/action", {
      id: run.id,
      action: "accept",
      changeId: run.changes[0].id,
    });
    assert.equal(result.status, 200);
    assert.match((await api()).source, /helpful/);
    result = await api("/action", {
      id: run.id,
      action: "reject",
      changeId: run.changes[1].id,
    });
    assert.equal(result.run.status, "reviewed");
    assert.match((await api()).source, /unchanged/);
    // Make a fresh valid proposal, then a manual edit before accepting it.
    const anchor = await api("/proof-text", {
      operation: "prepare",
      annotation: { id: blocks[0].id },
    });
    await api("/proof-text", {
      operation: "apply",
      anchor: anchor.anchor,
      text: anchor.text.replace("helpful", "useful"),
    });
    run = await start();
    assert.equal(run.status, "ready");
    const second = await api("/proof-text", {
      operation: "prepare",
      annotation: { id: blocks[1].id },
    });
    await api("/proof-text", {
      operation: "apply",
      anchor: second.anchor,
      text: "Another paragraph changed manually.",
    });
    result = await api("/action", { id: run.id, action: "accept" });
    assert.equal(result.status, 409);
    assert.match(result.error, /working copy changed/);
  } finally {
    await server?.close();
    rmSync(root, { recursive: true, force: true });
  }
});
