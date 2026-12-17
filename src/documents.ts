import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { extname, join, relative, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
export type DocumentFormat = "html" | "markdown" | "latex" | "pdf";
export const documentFormat = (file: string): DocumentFormat =>
  /\.pdf$/i.test(file)
    ? "pdf"
    : /\.(tex|bib|sty|cls)$/i.test(file)
      ? "latex"
      : /\.md$/i.test(file)
        ? "markdown"
        : "html";
export function safeDocument(root: string, name: string) {
  const base = realpathSync(root),
    file = realpathSync(resolve(base, name));
  if (
    !file.startsWith(base + sep) ||
    !statSync(file).isFile() ||
    ![".tex", ".bib", ".sty", ".cls"].includes(extname(file).toLowerCase())
  )
    throw new Error("Choose a LaTeX source file inside this project.");
  return resolve(root, relative(base, file));
}
export function latexFiles(root: string) {
  const result: string[] = [];
  function walk(dir: string, depth: number) {
    if (depth > 10 || result.length > 300) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (
        e.isSymbolicLink() ||
        e.name.startsWith(".") ||
        ["node_modules", "dist", "assets"].includes(e.name)
      )
        continue;
      const file = join(dir, e.name);
      if (e.isDirectory()) walk(file, depth + 1);
      else if (/\.(tex|bib|sty|cls)$/i.test(e.name))
        result.push(relative(root, file).split(sep).join("/"));
    }
  }
  walk(root, 0);
  return result.sort();
}
// SyncTeX boxes can overlap at an \input boundary. An unambiguous source quote
// provides a more precise file/line; otherwise keep the geometric mapping.
export function locateSourceQuote(root: string, quote: string) {
  if (
    typeof quote !== "string" ||
    quote.trim().length < 8 ||
    quote.length > 32000
  )
    return null;
  let found: { file: string; absFile: string; line: number } | null = null;
  for (const file of latexFiles(root).filter((f) => f.endsWith(".tex"))) {
    const absFile = safeDocument(root, file);
    if (statSync(absFile).size > 1024 * 1024) continue;
    const source = readFileSync(absFile, "utf8"),
      at = source.indexOf(quote);
    if (at < 0) continue;
    if (found || source.indexOf(quote, at + 1) >= 0) return null;
    found = { file, absFile, line: source.slice(0, at).split("\n").length };
  }
  return found;
}
export interface PdfText {
  source: string;
  revision: string;
  pages: Array<{ page: number; start: number; end: number }>;
  warning?: string;
}
export async function readPdfText(file: string): Promise<PdfText> {
  const bytes = readFileSync(file),
    revision = createHash("sha256").update(bytes).digest("hex");
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({
    data: new Uint8Array(bytes),
    useSystemFonts: true,
    isEvalSupported: false,
    verbosity: 0,
  });
  const pdf = await task.promise;
  let source = "",
    warning: string | undefined;
  const pages: PdfText["pages"] = [];
  try {
    for (let page = 1; page <= pdf.numPages; page++) {
      const p = await pdf.getPage(page);
      const text = await p.getTextContent();
      const start = source.length;
      let chunk =
        `[Page ${page}]\n` +
        text.items
          .map((item) =>
            "str" in item ? item.str + (item.hasEOL ? "\n" : " ") : "",
          )
          .join("")
          .trim() +
        "\n\n";
      const remaining = 1024 * 1024 - 1024 - Buffer.byteLength(source);
      if (Buffer.byteLength(chunk) > remaining) {
        chunk = Buffer.from(chunk)
          .subarray(0, Math.max(0, remaining))
          .toString("utf8");
        warning =
          "Agent context includes only the beginning of this large PDF. The full PDF remains available for viewing and annotations.";
      }
      source += chunk;
      pages.push({ page, start, end: source.length });
      if (warning) break;
    }
  } finally {
    await task.destroy();
  }
  const hasText = source.replace(/\[Page \d+\]/g, "").trim().length > 0;
  return {
    source,
    revision,
    pages,
    warning,
    ...(!hasText
      ? {
          warning:
            "This PDF has no extractable text. Region annotations and media work; provide text in chat for text-based assistance.",
        }
      : {}),
  };
}
