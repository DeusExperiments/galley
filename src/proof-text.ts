import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { computeWordDiff } from "./history.js";
import { latexFiles, safeDocument } from "./documents.js";

export interface ProofBlock {
  id: string;
  page: number;
  text: string;
  box: number[];
  size: number;
  font: "serif" | "sans-serif";
  pageWidth: number;
  pageHeight: number;
  maxHeight: number;
  start?: number;
  end?: number;
}
export const sourceHash = (text: string) =>
  createHash("sha256").update(text).digest("hex");
export async function readProofBlocks(file: string): Promise<ProofBlock[]> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({
    data: new Uint8Array(readFileSync(file)),
    useSystemFonts: true,
    isEvalSupported: false,
    verbosity: 0,
  });
  const pdf = await task.promise;
  const blocks: ProofBlock[] = [];
  try {
    for (let p = 1; p <= pdf.numPages; p++) {
      const page = await pdf.getPage(p),
        vp = page.getViewport({ scale: 1 });
      if (vp.rotation) continue;
      const content = await page.getTextContent();
      const lines: Array<{
        text: string;
        x: number;
        y: number;
        w: number;
        h: number;
        font: "serif" | "sans-serif";
      }> = [];
      for (const item of content.items) {
        if (!("str" in item) || !item.str.trim()) continue;
        const t = pdfjs.Util.transform(vp.transform, item.transform);
        if (Math.abs(t[1]) > 0.1 || Math.abs(t[2]) > 0.1) continue;
        const h = Math.max(6, Math.hypot(t[2], t[3])),
          x = t[4],
          y = t[5] - h;
        const last = lines.at(-1);
        if (
          last &&
          Math.abs(last.y - y) < h * 0.35 &&
          x >= last.x &&
          x - (last.x + last.w) < h * 1.5
        ) {
          last.text += (x - (last.x + last.w) > h * 0.15 ? " " : "") + item.str;
          last.w = Math.max(last.w, x + item.width - last.x);
          last.h = Math.max(last.h, h);
        } else
          lines.push({
            text: item.str,
            x,
            y,
            w: item.width,
            h,
            font: /sans|helvetica|arial/i.test(
              content.styles[item.fontName]?.fontFamily || "",
            )
              ? "sans-serif"
              : "serif",
          });
      }
      const groups: typeof lines = [];
      for (const line of lines) {
        const last = groups.at(-1);
        const lastLine = (last && (last as any).lastLine) || last;
        const gap = lastLine ? line.y - lastLine.y : Infinity;
        const newParagraph =
          last &&
          lastLine &&
          line.x > last.x + line.h * 0.7 &&
          lastLine.w < last.w * 0.94;
        if (
          last &&
          lastLine &&
          !newParagraph &&
          gap > line.h * 0.6 &&
          gap < line.h * 1.7 &&
          Math.abs(lastLine.h - line.h) < 1 &&
          Math.abs(line.x - last.x) < line.h * 2 &&
          line.x < last.x + last.w &&
          !/^([•\d]+[.)]?\s)/.test(line.text)
        ) {
          last.text = last.text.endsWith("-")
            ? last.text.slice(0, -1) + line.text
            : last.text + " " + line.text;
          last.w =
            Math.max(last.x + last.w, line.x + line.w) -
            Math.min(last.x, line.x);
          last.x = Math.min(last.x, line.x);
          (last as any).lastLine = line;
        } else groups.push({ ...line, lastLine: line } as any);
      }
      for (const [index, g] of groups.entries()) {
        const bottom = (g as any).lastLine.y + (g as any).lastLine.h;
        const next = groups
          .filter((n) => n.y > bottom && n.x < g.x + g.w && n.x + n.w > g.x)
          .sort((a, b) => a.y - b.y)[0];
        const x = Math.max(0, g.x - 1),
          y = Math.max(0, g.y - 1),
          right = Math.min(vp.width, g.x + g.w + 3);
        const maxBottom = Math.min(
          vp.height - 8,
          next ? next.y - 2 : bottom + Math.max(g.h * 3, 36),
        );
        blocks.push({
          id: `p${p}-b${index}`,
          page: p,
          text: g.text,
          box: [
            x / vp.width,
            y / vp.height,
            (right - x) / vp.width,
            (bottom - y + 2) / vp.height,
          ],
          size: g.h,
          font: g.font,
          pageWidth: vp.width,
          pageHeight: vp.height,
          maxHeight: Math.max(bottom - y + 2, maxBottom - y) / vp.height,
        });
      }
    }
    return blocks;
  } finally {
    await task.destroy();
  }
}

type Glyph = { char: string; start: number; end: number };
const fold = (text: string) =>
  text
    .normalize("NFKC")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, "-");
// Map displayed prose back to individual source characters. Commands and math remain
// in the source; unknown constructs are barriers rather than guessed replacements.
export function latexProjection(source: string) {
  const glyphs: Glyph[] = [];
  const add = (value: string, start: number, end: number) => {
    for (const char of fold(value).split("")) {
      if (/\s/.test(char)) {
        if (glyphs.at(-1)?.char === " ") {
          if (glyphs[glyphs.length - 1].end === start)
            glyphs[glyphs.length - 1].end = end;
          continue;
        }
        glyphs.push({ char: " ", start, end });
      } else glyphs.push({ char, start, end });
    }
  };
  const transparent = new Set([
    "textbf",
    "textit",
    "emph",
    "textrm",
    "textsf",
    "texttt",
    "underline",
    "textnormal",
    "section",
    "subsection",
    "subsubsection",
    "paragraph",
    "title",
    "author",
    "caption",
    "footnote",
    "mbox",
  ]);
  for (let i = 0; i < source.length; ) {
    const start = i,
      c = source[i];
    if (c === "%") {
      i = source.indexOf("\n", i);
      if (i < 0) break;
      continue;
    }
    if (
      c === "$" ||
      source.startsWith("\\(", i) ||
      source.startsWith("\\[", i)
    ) {
      const open =
        c === "$"
          ? source[i + 1] === "$"
            ? "$$"
            : "$"
          : source.slice(i, i + 2);
      const close = open === "\\(" ? "\\)" : open === "\\[" ? "\\]" : open;
      const end = source.indexOf(close, i + open.length);
      i = end < 0 ? source.length : end + close.length;
      add("\uFFFC", start, i);
      continue;
    }
    if (c === "\\") {
      const escaped = source[i + 1];
      if (escaped && /[%&#_${}]/.test(escaped)) {
        add(escaped, i, i + 2);
        i += 2;
        continue;
      }
      const m = /^\\([a-zA-Z]+)\*?/.exec(source.slice(i));
      if (!m) {
        if (escaped === "\\") add(" ", i, i + 2);
        else add("\uFFFC", i, i + 2);
        i += 2;
        continue;
      }
      i += m[0].length;
      if (transparent.has(m[1])) {
        if (source[i] === "[") {
          const end = source.indexOf("]", i);
          i = end < 0 ? i : end + 1;
        }
        continue;
      }
      if (
        [
          "small",
          "large",
          "Large",
          "LARGE",
          "huge",
          "Huge",
          "normalsize",
          "noindent",
          "centering",
          "bfseries",
          "itshape",
        ].includes(m[1])
      )
        continue;
      if (m[1] === "item") {
        add(" ", start, i);
        continue;
      }
      // Skip unknown command arguments, including labels, citations and environments.
      while (source[i] === "{" || source[i] === "[") {
        const open = source[i],
          close = open === "{" ? "}" : "]";
        let depth = 1;
        i++;
        while (i < source.length && depth) {
          if (source[i] === open) depth++;
          if (source[i] === close) depth--;
          i++;
        }
      }
      add("\uFFFC", start, i);
      continue;
    }
    if (c === "{" || c === "}") {
      i++;
      continue;
    }
    if (source.startsWith("---", i)) {
      add("-", i, i + 3);
      i += 3;
      continue;
    }
    if (source.startsWith("--", i)) {
      add("-", i, i + 2);
      i += 2;
      continue;
    }
    if (source.startsWith("``", i) || source.startsWith("''", i)) {
      add('"', i, i + 2);
      i += 2;
      continue;
    }
    add(c, i, ++i);
  }
  return { text: glyphs.map((g) => g.char).join(""), glyphs };
}
export interface LatexAnchor {
  file: string;
  revision: string;
  start: number;
  end: number;
  quote: string;
  mode?: "source";
}
export function prepareLatexPassage(
  root: string,
  quote: string,
  hint?: { file?: string; line?: number },
) {
  const needle = fold(quote).replace(/\s+/g, " ").trim();
  if (!needle || needle.length > 16000)
    throw new Error("Choose a text passage on the page.");
  const matches: Array<{
    text: string;
    anchor: LatexAnchor;
    distance: number;
  }> = [];
  for (const file of latexFiles(root).filter((f) => f.endsWith(".tex"))) {
    const source = readFileSync(safeDocument(root, file), "utf8");
    if (source.length > 1024 * 1024) continue;
    const projection = latexProjection(source);
    for (
      let at = projection.text.indexOf(needle);
      at >= 0;
      at = projection.text.indexOf(needle, at + 1)
    ) {
      const start = projection.glyphs[at].start,
        end = projection.glyphs[at + needle.length - 1].end;
      const line = source.slice(0, start).split("\n").length;
      matches.push({
        text: needle,
        anchor: {
          file,
          revision: sourceHash(source),
          start,
          end,
          quote: needle,
        },
        distance:
          hint?.file === file ? Math.abs(line - (hint.line || line)) : 1e9,
      });
    }
  }
  matches.sort((a, b) => a.distance - b.distance);
  if (!matches.length && /^(?:\d[\d.]*|•)\s+/.test(needle))
    return prepareLatexPassage(
      root,
      needle.replace(/^(?:\d[\d.]*|•)\s+/, ""),
      hint,
    );
  if (
    !matches.length &&
    hint?.file &&
    Number.isInteger(hint.line) &&
    hint.line! > 0
  ) {
    const source = readFileSync(safeDocument(root, hint.file), "utf8");
    const lines = source.split("\n"),
      index = hint.line! - 1;
    if (index >= lines.length)
      throw new Error("The source location is no longer available.");
    const at = lines.slice(0, index).join("\n").length + (index ? 1 : 0);
    // Equations open their code exactly where they are rendered, without leaving the proof.
    for (const match of source.matchAll(
      /\\begin\{(equation\*?|align\*?|gather\*?|displaymath)\}([\s\S]*?)\\end\{\1\}/g,
    )) {
      if (at >= match.index! && at <= match.index! + match[0].length) {
        const bodyStart = match.index! + match[0].indexOf("}") + 1;
        const start = bodyStart + match[2].length - match[2].trimStart().length,
          end = bodyStart + match[2].trimEnd().length;
        return {
          text: source.slice(start, end),
          anchor: {
            file: hint.file,
            revision: sourceHash(source),
            start,
            end,
            quote: source.slice(start, end),
            mode: "source" as const,
          },
        };
      }
    }
    const boundary = (line: string) =>
      !line.trim() ||
      /^\s*\\(?:begin|end|section|subsection|subsubsection|item|input|include)\b/.test(
        line,
      );
    let first = index,
      last = index;
    if (!boundary(lines[index])) {
      while (first > 0 && !boundary(lines[first - 1])) first--;
      while (last + 1 < lines.length && !boundary(lines[last + 1])) last++;
    }
    const start = lines.slice(0, first).join("\n").length + (first ? 1 : 0),
      text = lines.slice(first, last + 1).join("\n");
    if (text.length > 16000)
      throw new Error("Choose a smaller source passage.");
    return {
      text,
      anchor: {
        file: hint.file,
        revision: sourceHash(source),
        start,
        end: start + text.length,
        quote: text,
        mode: "source" as const,
      },
    };
  }
  if (!matches.length)
    throw new Error(
      "This passage cannot be mapped to source. Select a smaller passage or rebuild with SyncTeX first.",
    );
  if (
    matches.length > 1 &&
    (matches[0].distance === matches[1].distance || matches[0].distance > 5)
  )
    throw new Error(
      "This text occurs more than once. Select a longer passage to identify it.",
    );
  return { text: matches[0].text, anchor: matches[0].anchor };
}
function escapeTex(text: string) {
  return text.replace(
    /[\\{}$&#%_^~]/g,
    (c) =>
      ({
        "\\": "\\textbackslash{}",
        "^": "\\textasciicircum{}",
        "~": "\\textasciitilde{}",
      })[c] || "\\" + c,
  );
}
export function applyLatexPassage(
  source: string,
  anchor: LatexAnchor,
  text: string,
) {
  if (sourceHash(source) !== anchor.revision)
    throw new Error(
      "The source changed while you were editing. Your text is kept here; reopen the passage before applying it.",
    );
  if (typeof text !== "string" || text.length > 16000)
    throw new Error("The passage is too long.");
  if (anchor.mode === "source") {
    if (
      !Number.isInteger(anchor.start) ||
      !Number.isInteger(anchor.end) ||
      anchor.start < 0 ||
      anchor.end > source.length ||
      source.slice(anchor.start, anchor.end) !== anchor.quote
    )
      throw new Error("The source passage no longer matches.");
    return source.slice(0, anchor.start) + text + source.slice(anchor.end);
  }
  const projection = latexProjection(source),
    glyphs = projection.glyphs.filter(
      (g) => g.start >= anchor.start && g.end <= anchor.end,
    );
  if (glyphs.map((g) => g.char).join("") !== anchor.quote)
    throw new Error("The source passage no longer matches.");
  const edits: Array<{ start: number; end: number; text: string }> = [];
  let cursor = 0,
    pending: { start: number; count: number; text: string } | undefined;
  const flush = () => {
    if (!pending) return;
    const removed = glyphs.slice(pending.start, pending.start + pending.count),
      ranges: Array<{ start: number; end: number; text: string }> = [];
    for (const g of removed) {
      const last = ranges.at(-1);
      if (last && g.start <= last.end) last.end = Math.max(last.end, g.end);
      else ranges.push({ start: g.start, end: g.end, text: "" });
    }
    if (!ranges.length) {
      const at =
        glyphs[pending.start]?.start ?? glyphs.at(-1)?.end ?? anchor.start;
      ranges.push({ start: at, end: at, text: "" });
    }
    ranges[0].text = escapeTex(pending.text);
    edits.push(...ranges);
    pending = undefined;
  };
  for (const op of computeWordDiff(anchor.quote, text).ops) {
    if (op.op === "equal") {
      flush();
      cursor += op.text.length;
      continue;
    }
    pending ??= { start: cursor, count: 0, text: "" };
    if (op.op === "delete") {
      pending.count += op.text.length;
      cursor += op.text.length;
    } else pending.text += op.text;
  }
  flush();
  let result = source;
  for (const edit of edits.sort((a, b) => b.start - a.start))
    result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
  return result;
}
