import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import {
  findSyncTexForPdf,
  forwardSearch,
  inverseSearch,
  parseSyncTexFile,
  startServer,
} from "../dist/index.js";

function buildMinimalPdf(text) {
  const safe = text.replace(/[()\\]/g, "");
  const stream = `BT /F1 14 Tf 72 720 Td (${safe}) Tj ET`;
  const objs = [
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
    "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj",
    `4 0 obj << /Length ${stream.length} >> stream\n${stream}\nendstream endobj`,
    "5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj",
  ];
  let out = "%PDF-1.4\n";
  const offsets = [0];
  for (const obj of objs) {
    offsets.push(out.length);
    out += `${obj}\n`;
  }
  const xrefOffset = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    out += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  out += `trailer << /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(out, "ascii");
}

function buildSyncTexFixture(rootDir) {
  const sp = (bp) => Math.round(bp * 65536 * (72.27 / 72));
  const content = [
    "SyncTeX Version:1",
    `Input:1:${join(rootDir, "./main.tex")}`,
    `Input:2:${join(rootDir, "sections/results.tex")}`,
    "Output:pdf",
    "Magnification:1000",
    "Unit:1",
    "X Offset:0",
    "Y Offset:0",
    "Content:",
    "{1",
    `(1,4:${sp(72)},${sp(120)}:${sp(340)},${sp(10)},${sp(2)}`,
    `x1,4:${sp(110)},${sp(120)}`,
    `x1,4:${sp(240)},${sp(120)}`,
    ")",
    `(2,42:${sp(72)},${sp(260)}:${sp(320)},${sp(10)},${sp(2)}`,
    `x2,42:${sp(180)},${sp(260)}`,
    ")",
    "}1",
    "Postamble:",
    "Count:4",
    "Post scriptum:",
  ].join("\n");
  return gzipSync(Buffer.from(content, "utf8"));
}

describe("galley PDF studio & pure-TS SyncTeX", () => {
  it("honors explicit PDF mode in a directory with an HTML article", async t => {
    const articleDir = mkdtempSync(join(tmpdir(), "galley-mixed-"));
    t.after(() => rmSync(articleDir, { recursive: true, force: true }));
    writeFileSync(join(articleDir, "index.html"), "<main>Blog</main>");
    const pdf = buildMinimalPdf("Paper");
    writeFileSync(join(articleDir, "paper.pdf"), pdf);
    const server = await startServer({ articleDir, mode: "pdf", port: 0, quiet: true });
    try {
      const response = await fetch(server.url + "__galley/document.pdf");
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), pdf);
    } finally {
      await server.close();
    }
  });

  it("serves standalone PDF with Range support, SyncTeX inverse/forward, and p.N + texFile:line Markdown sync", async () => {
    const dir = mkdtempSync(join(tmpdir(), "galley-pdf-"));
    try {
      const pdfPath = join(dir, "paper.pdf");
      const stPath = join(dir, "paper.synctex.gz");
      writeFileSync(pdfPath, buildMinimalPdf("Galley PDF proof studio sample line"));
      writeFileSync(stPath, buildSyncTexFixture(dir));

      assert.equal(findSyncTexForPdf(pdfPath), stPath);
      const parsed = parseSyncTexFile(stPath, dir);
      assert.ok(parsed);

      const inv = inverseSearch(parsed, 1, 180, 256);
      assert.ok(inv);
      assert.equal(inv.file, "sections/results.tex");
      assert.equal(inv.line, 42);

      const fwd = forwardSearch(parsed, "sections/results.tex", 42);
      assert.ok(fwd);
      assert.equal(fwd.page, 1);
      assert.ok(Math.abs(fwd.x - 72) < 1.5);
      assert.ok(Math.abs(fwd.y - 250) < 2.0);

      const srv = await startServer({ articleDir: pdfPath, host: "127.0.0.1", port: 0, quiet: true });
      try {
        const html = await (await fetch(srv.url)).text();
        assert.match(html, /data-galley-pdf-studio="1"/);
        assert.match(html, /\/__galley\/pdf-studio\.js/);

        const info = await (await fetch(`${srv.url}api/pdf/info`)).json();
        assert.equal(info.mode, "pdf");
        assert.equal(info.hasSyncTex, true);
        const version = async () => (await (await fetch(srv.url + "api/pdf/info")).json()).pdfVersion;
        utimesSync(pdfPath, 1, 1);
        assert.equal(await version(), info.pdfVersion);
        writeFileSync(pdfPath, buildMinimalPdf("Updated proof"));
        assert.notEqual(await version(), info.pdfVersion);

        const pdfjs = await fetch(`${srv.url}__galley/pdfjs/pdf.min.mjs`);
        assert.equal(pdfjs.status, 200);
        const worker = await fetch(`${srv.url}__galley/pdfjs/pdf.worker.min.mjs`);
        assert.equal(worker.status, 200);

        const partial = await fetch(`${srv.url}__galley/document.pdf`, {
          headers: { Range: "bytes=0-31" },
        });
        assert.equal(partial.status, 206);
        assert.equal((await partial.arrayBuffer()).byteLength, 32);

        const invApi = await (
          await fetch(`${srv.url}api/synctex/inverse?page=1&x=180&y=256`)
        ).json();
        assert.equal(invApi.location.file, "sections/results.tex");
        assert.equal(invApi.location.line, 42);

        const fwdApi = await (
          await fetch(`${srv.url}api/synctex/forward?file=sections/results.tex&line=42`)
        ).json();
        assert.equal(fwdApi.box.page, 1);

        const postRes = await fetch(`${srv.url}api/annotations`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            annotations: [
              {
                id: "pdf-1",
                targetKind: "pdf",
                kind: "highlight",
                page: 1,
                texFile: "sections/results.tex",
                texLine: 42,
                quote: "Galley PDF proof studio",
                note: "Verify claim against Table 2",
                color: "teal",
                rects: [[0.1, 0.2, 0.4, 0.03]],
                createdAt: 100,
              },
              {
                id: "pdf-2",
                targetKind: "pdf",
                kind: "region",
                page: 2,
                region: [0.15, 0.3, 0.7, 0.25],
                note: "Increase axis font size in Figure 1",
                color: "blue",
                createdAt: 200,
              },
            ],
          }),
        });
        assert.equal(postRes.status, 200);

        const md = readFileSync(join(dir, ".galley", "annotations.md"), "utf8");
        assert.match(md, /\*\*p\.1 · `sections\/results\.tex:42`\*\* \(teal\) > "Galley PDF proof studio"/);
        assert.match(md, /\*\*p\.2\*\* \(blue, region\)/);
      } finally {
        await srv.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
