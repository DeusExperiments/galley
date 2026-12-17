import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PDFDocument } from "pdf-lib";
import { PdfEdits } from "../dist/pdf-edit.js";
import { renderEditorPreview } from "../dist/editor.js";
import { applyInlineEdits, inlineBlocks, moveMedia } from "../dist/inline.js";
import { parseHTML } from "linkedom";
import { uploadMedia } from "../dist/media.js";
it("renders math without changing equation source during adjacent inline edits", () => {
  const source =
    "# Math\n\nEnergy $E = mc^2$ and $\\frac{a}{b}$ stays useful.\n\n$$\\frac{a}{b}$$\n";
  const html = renderEditorPreview(source, "markdown", true);
  assert.match(html, /class="katex"/);
  assert.match(html, /katex.min.css/);
  const { document } = parseHTML(html);
  const block = [...document.querySelectorAll("[data-galley-block]")].find(
    (b) => b.textContent.includes("stays useful"),
  );
  const changed = applyInlineEdits(source, "markdown", {
    [block.dataset.galleyBlock]: block.innerHTML.replace(
      "stays useful",
      "is clear",
    ),
  });
  assert.match(changed, /\$E = mc\^2\$/);
  assert.match(changed, /is clear/);
  assert.ok(changed.includes(String.raw`$\frac{a}{b}$`));
  assert.ok(!changed.includes(String.raw`$\\frac`));
  assert.doesNotMatch(changed, /katex|data-galley/);
  const code = renderEditorPreview(
    "`$x$`\n\nCost $20 and $30.",
    "markdown",
    true,
  );
  assert.doesNotMatch(code, /class="katex"/);
});
it("moves and resizes a managed image while preserving surrounding paragraphs", () => {
  const path = "assets/galley/a.png",
    source = "# Title\n\nFirst.\n\n![image](" + path + ")\n\nLast.\n";
  const last = inlineBlocks(source, "markdown").at(-1);
  const moved = moveMedia(source, "markdown", path, last.id);
  assert.ok(moved.indexOf("Last.") < moved.indexOf("![image]"));
  const resized = moveMedia(moved, "markdown", path, "", 40);
  assert.match(resized, /width="40%"/);
  assert.match(resized, /# Title/);
});
it("exports movable PDF text and images to a separate copy, checks revisions and keeps original bytes", async () => {
  const root = mkdtempSync(join(tmpdir(), "galley-pdf-edit-"));
  try {
    const original = await PDFDocument.create();
    original.addPage([600, 800]);
    const file = join(root, "original.pdf");
    writeFileSync(file, await original.save());
    const bytes = readFileSync(file);
    const edits = new PdfEdits(file, root, join(root, ".galley"));
    const png = uploadMedia(
      root,
      "image.png",
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lZkAAAAASUVORK5CYII=",
    );
    let state = await edits.update({
      revision: 0,
      object: {
        id: "image",
        kind: "image",
        page: 1,
        path: png.path,
        box: [0.1, 0.1, 0.2, 0.2],
      },
    });
    state = await edits.update({
      revision: state.revision,
      object: { ...state.objects[0], box: [0.4, 0.4, 0.3, 0.3] },
    });
    assert.equal(state.objects[0].box[0], 0.4);
    await assert.rejects(
      () => edits.update({ revision: 0, deleteId: "image" }),
      /layout changed/,
    );
    state = await edits.update({
      revision: state.revision,
      object: {
        id: "text",
        kind: "text",
        page: 1,
        box: [0.1, 0.1, 0.5, 0.2],
        size: 12,
        text: "Readable text",
        cover: true,
      },
    });
    assert.deepEqual(readFileSync(file), bytes);
    assert.equal(
      (await PDFDocument.load(readFileSync(edits.output))).getPageCount(),
      1,
    );
    await assert.rejects(
      () =>
        edits.update({
          revision: state.revision,
          object: {
            id: "overflow",
            kind: "text",
            page: 1,
            box: [0.1, 0.1, 0.01, 0.01],
            text: "Overflow",
            size: 72,
          },
        }),
      /fit/,
    );
    assert.equal(edits.get().revision, state.revision);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
