import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import {
  readFileSync,
  existsSync,
  mkdirSync,
  writeFileSync,
  renameSync,
} from "node:fs";
import { join, dirname, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { atomicWrite } from "./state.js";
import { latexMedia } from "./media.js";
import { readProofBlocks, type ProofBlock } from "./proof-text.js";
import type { ReviewChange } from "./review.js";
export class PdfEdits {
  private blocks: ProofBlock[] = [];
  private blocksHash = "";
  private loading?: Promise<void>;
  readonly store: string;
  readonly output: string;
  constructor(
    readonly file: string,
    readonly root: string,
    state: string,
  ) {
    this.store = join(
      state,
      "pdf-edits",
      createHash("sha256").update(file).digest("hex").slice(0, 16),
    );
    this.output = join(this.store, "edited.pdf");
  }
  get() {
    return existsSync(join(this.store, "layout.json"))
      ? JSON.parse(readFileSync(join(this.store, "layout.json"), "utf8"))
      : { revision: 0, base: this.hash(), objects: [] };
  }
  hash() {
    return createHash("sha256").update(readFileSync(this.file)).digest("hex");
  }
  async prepare() {
    const hash = this.hash();
    if (hash === this.blocksHash) return;
    if (!this.loading)
      this.loading = readProofBlocks(this.file)
        .then((blocks) => {
          this.blocks = blocks;
          this.blocksHash = hash;
        })
        .finally(() => {
          this.loading = undefined;
        });
    await this.loading;
  }
  revision() {
    return this.hash() + ":" + this.get().revision;
  }
  context() {
    const state = this.get();
    let source = "";
    const pages: Array<{ page: number; start: number; end: number }> = [];
    const blocks = this.blocks.map((block) => {
      const object = state.objects.find((o: any) => o.anchorId === block.id);
      return {
        ...block,
        ...(object
          ? {
              text: object.text,
              box: object.box,
              size: object.size,
              font: object.font,
              objectId: object.id,
            }
          : {}),
      };
    });
    for (const object of state.objects.filter(
      (o: any) =>
        o.kind === "text" && !this.blocks.some((b) => b.id === o.anchorId),
    )) {
      const page = this.blocks.find((b) => b.page === object.page);
      blocks.push({
        id: object.anchorId || `object-${object.id}`,
        objectId: object.id,
        page: object.page,
        text: object.text,
        box: object.box,
        size: object.size || 12,
        font: object.font || "sans-serif",
        pageWidth: page?.pageWidth || 612,
        pageHeight: page?.pageHeight || 792,
        maxHeight: object.box[3],
      });
    }
    blocks.sort(
      (a, b) => a.page - b.page || a.box[1] - b.box[1] || a.box[0] - b.box[0],
    );
    for (const block of blocks) {
      if (pages.at(-1)?.page !== block.page) {
        if (pages.length) pages[pages.length - 1].end = source.length;
        pages.push({ page: block.page, start: source.length, end: 0 });
        source += `[Page ${block.page}]\n`;
      }
      block.start = source.length;
      source += block.text;
      block.end = source.length;
      source += "\n\n";
    }
    if (pages.length) pages[pages.length - 1].end = source.length;
    return { source, pages, blocks };
  }
  async editBlock(id: string, text: string, revision: string) {
    await this.prepare();
    if (revision !== this.revision())
      throw new Error(
        "The PDF changed while you were editing. Your text is kept here; reopen the passage before saving.",
      );
    const block = this.context().blocks.find((b) => b.id === id);
    if (!block) throw new Error("Text block not found.");
    return this.update({
      revision: this.get().revision,
      object: this.textObject(block, text),
    });
  }
  private textObject(block: ProofBlock, text: string) {
    const prior = this.get().objects.find(
      (o: any) => o.anchorId === block.id || `object-${o.id}` === block.id,
    );
    return {
      ...prior,
      id: prior?.id || `text-${block.id}`,
      anchorId: block.id,
      kind: "text",
      page: block.page,
      box: [...block.box],
      coverBox: prior?.coverBox || [...block.box],
      text,
      size: prior?.size || Math.max(6, Math.min(72, block.size)),
      font: block.font,
      cover: true,
      autoFit: true,
      maxHeight: block.maxHeight,
    };
  }
  async applyChanges(changes: ReviewChange[], before: string) {
    await this.prepare();
    const context = this.context();
    const grouped = new Map<
      string,
      {
        block: ProofBlock;
        changes: Array<{ at: number; oldText: string; newText: string }>;
      }
    >();
    for (const change of changes) {
      const at = context.source.indexOf(change.oldText);
      if (
        !change.oldText ||
        at < 0 ||
        context.source.indexOf(change.oldText, at + 1) >= 0
      )
        throw new Error(
          "This PDF proposal no longer matches a unique passage. Ask for an updated proposal.",
        );
      const block = context.blocks.find(
        (b) => at >= b.start! && at + change.oldText.length <= b.end!,
      );
      if (!block)
        throw new Error(
          "This proposal spans multiple text boxes. Ask the agent for one change per paragraph.",
        );
      const group = grouped.get(block.id) || {
        block,
        changes: [] as Array<{ at: number; oldText: string; newText: string }>,
      };
      group.changes.push({
        at: at - block.start!,
        oldText: change.oldText,
        newText: change.newText,
      });
      grouped.set(block.id, group);
    }
    const objects = [...grouped.values()].map(({ block, changes }) => {
      let text = block.text;
      for (const c of changes.sort((a, b) => b.at - a.at))
        text =
          text.slice(0, c.at) + c.newText + text.slice(c.at + c.oldText.length);
      return this.textObject(block, text);
    });
    return this.update({ revision: this.get().revision, objects });
  }
  async update(body: any) {
    const state = this.get();
    if (body.revision !== state.revision)
      throw new Error("The PDF layout changed. Reload before editing.");
    if (state.base !== this.hash())
      throw new Error(
        "The original PDF changed. Open a new copy before applying this layout.",
      );
    const objects = structuredClone(state.objects);
    if (body.deleteId) {
      const i = objects.findIndex((o: any) => o.id === body.deleteId);
      if (i < 0) throw new Error("Object not found");
      objects.splice(i, 1);
    } else {
      const incoming = body.objects || [body.object];
      if (!Array.isArray(incoming) || incoming.length > 300)
        throw new Error("Invalid page objects");
      for (const raw of incoming) {
        const o = structuredClone(raw);
        if (
          !o ||
          typeof o.id !== "string" ||
          o.id.length > 100 ||
          !["text", "image"].includes(o.kind) ||
          !Number.isInteger(o.page) ||
          !Array.isArray(o.box) ||
          o.box.length !== 4 ||
          o.box.some(
            (v: any) =>
              typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1,
          ) ||
          o.box[2] <= 0 ||
          o.box[3] <= 0 ||
          o.box[0] + o.box[2] > 1.001 ||
          o.box[1] + o.box[3] > 1.001
        )
          throw new Error("Invalid page object");
        if (
          o.kind === "text" &&
          (typeof o.text !== "string" || o.text.length > 10000)
        )
          throw new Error("Invalid text");
        if (
          o.size !== undefined &&
          (!Number.isFinite(o.size) || o.size < 6 || o.size > 72)
        )
          throw new Error("Font size must be 6–72 points");
        if (
          o.coverBox !== undefined &&
          (!Array.isArray(o.coverBox) ||
            o.coverBox.length !== 4 ||
            o.coverBox.some(
              (v: any) => !Number.isFinite(v) || v < 0 || v > 1,
            ) ||
            o.coverBox[0] + o.coverBox[2] > 1.001 ||
            o.coverBox[1] + o.coverBox[3] > 1.001)
        )
          throw new Error("Invalid original text bounds");
        const i = objects.findIndex((x: any) => x.id === o.id);
        if (i < 0) objects.push(o);
        else objects[i] = o;
      }
    }
    if (objects.length > 300)
      throw new Error("This PDF has too many editable objects");
    const pdf = await PDFDocument.load(readFileSync(this.file));
    const sans = await pdf.embedFont(StandardFonts.Helvetica);
    const serif = await pdf.embedFont(StandardFonts.TimesRoman);
    for (const o of objects) {
      const page = pdf.getPages()[o.page - 1];
      if (!page) throw new Error("Page not found");
      if (page.getRotation().angle !== 0)
        throw new Error("Rotate this page upright before editing it");
      const { width, height } = page.getSize();
      const [nx, ny, nw, nh] = o.box,
        x = nx * width,
        y = (1 - ny - nh) * height,
        w = nw * width,
        originalH = nh * height;
      let h = originalH;
      if (o.kind === "image") {
        const a = await latexMedia(this.root, o.path);
        const bytes = readFileSync(join(this.root, a.path));
        const image =
          a.kind === "jpg" || a.kind === "jpeg"
            ? await pdf.embedJpg(bytes)
            : await pdf.embedPng(bytes);
        page.drawImage(image, { x, y, width: w, height: h });
      } else {
        const font = o.font === "serif" ? serif : sans;
        const size = o.size || 12;
        const lines: string[] = [];
        for (const paragraph of o.text.split("\n")) {
          let line = "";
          for (const word of paragraph.split(/\s+/)) {
            if (font.widthOfTextAtSize(word, size) > w)
              throw new Error(
                "Text does not fit. Widen the box or use a smaller font.",
              );
            const candidate = line ? line + " " + word : word;
            if (font.widthOfTextAtSize(candidate, size) > w) {
              lines.push(line);
              line = word;
            } else line = candidate;
          }
          lines.push(line);
        }
        const needed = lines.length * size * 1.2;
        if (o.autoFit && needed > h && Number.isFinite(o.maxHeight)) {
          h = Math.min(
            Math.max(h, needed),
            Math.min(o.maxHeight, 1 - ny) * height,
          );
          o.box[3] = h / height;
        }
        if (needed > h + 0.01)
          throw new Error(
            "Text does not fit. Increase the box height or shorten it.",
          );
        o.lines = lines;
        if (o.cover) {
          if (o.coverBox) {
            const [cx, cy, cw, ch] = o.coverBox;
            page.drawRectangle({
              x: cx * width,
              y: (1 - cy - ch) * height,
              width: cw * width,
              height: ch * height,
              color: rgb(1, 1, 1),
            });
          }
          page.drawRectangle({
            x,
            y: y + originalH - h,
            width: w,
            height: h,
            color: rgb(1, 1, 1),
          });
        }
        page.drawText(lines.join("\n"), {
          x,
          y: y + originalH - size,
          font,
          size,
          lineHeight: size * 1.2,
        });
      }
    }
    const bytes = await pdf.save();
    mkdirSync(this.store, { recursive: true });
    writeFileSync(this.output + ".tmp", bytes);
    renameSync(this.output + ".tmp", this.output);
    const next = { ...state, revision: state.revision + 1, objects };
    atomicWrite(join(this.store, "layout.json"), JSON.stringify(next, null, 2));
    return next;
  }
}
