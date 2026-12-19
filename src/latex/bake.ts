import { lstatSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { copyProjectFiles } from "../bake.js";
import { latexFiles, loadDraft, resolveBakeState } from "../state.js";
import type { LatexBakeResult } from "../types.js";
import { applyTexWindowEdit, compileLatex, detectLatexEntry } from "./compiler.js";

export interface BakeLatexOptions {
  sourceDir: string;
  texEntry?: string;
  outDir: string;
  stateDir?: string;
  compilePdf?: boolean;
  engine?: string;
  onExcluded?: (path: string) => void;
}

export function copyCleanLatexTree(
  srcDir: string, dstDir: string, stateDir: string, copied?: Map<string, bigint>, skipPdf?: string,
  output?: { files: Set<string>; onExcluded?: (path: string) => void },
): void {
  const skip = skipPdf && resolve(srcDir, relative(dstDir, skipPdf));
  const files = latexFiles(resolve(srcDir), resolve(stateDir), skip, resolve(dstDir), output?.onExcluded);
  copyProjectFiles(srcDir, dstDir, files, output?.files ?? new Set(), copied);
}

export async function bakeLatex(opts: BakeLatexOptions): Promise<LatexBakeResult> {
  const detected = opts.texEntry
    ? { rootDir: resolve(opts.sourceDir), texEntry: opts.texEntry }
    : detectLatexEntry(opts.sourceDir);
  if (!detected) {
    throw new Error(`No LaTeX entry file found in ${opts.sourceDir}`);
  }

  const outDir = resolve(opts.outDir);
  const statePaths = resolveBakeState(detected.rootDir, outDir, opts.stateDir, detected.texEntry);
  const patches = loadDraft(statePaths).texPatches ?? [];
  const pdf = join(outDir, detected.texEntry.replace(/\.tex$/i, ".pdf"));
  const previous = lstatSync(pdf, { bigint: true, throwIfNoEntry: false });
  if (patches.length && !opts.compilePdf && previous) {
    throw new Error("Output contains a PDF from before these edits. Use --compile or a fresh --out directory.");
  }
  if (opts.compilePdf) {
    for (const ext of ["pdf", "aux", "log", "out", "toc", "lof", "lot", "fls", "fdb_latexmk", "synctex", "synctex.gz"]) {
      statePaths.outputFiles.delete(pdf.slice(0, -3) + ext);
    }
  }
  const skipPdf = patches.length || opts.compilePdf ? pdf : undefined;
  copyCleanLatexTree(detected.rootDir, outDir, statePaths.baseDir, undefined, skipPdf, {
    files: statePaths.outputFiles, onExcluded: opts.onExcluded,
  });
  // Apply from the bottom up so earlier lines keep their original positions.
  for (const p of patches.sort((a, b) => b.startLine - a.startLine)) {
    applyTexWindowEdit(outDir, p.file, p.startLine, p.endLine, p.original, p.replacement);
  }

  let compiledPdfPath: string | null = null;
  if (opts.compilePdf) {
    const res = await compileLatex({
      rootDir: outDir,
      texEntry: detected.texEntry,
      engine: opts.engine,
    });
    if (res.engine === "none") throw new Error("No TeX engine installed. Cannot bake with --compile.");
    if (!res.ok || !res.pdfPath) {
      throw new Error(`LaTeX compile failed during bake:\n${res.errorSummary}`);
    }
    if (previous && previous.ctimeNs === lstatSync(res.pdfPath, { bigint: true }).ctimeNs) {
      throw new Error("LaTeX did not produce a fresh PDF. Use a fresh --out directory.");
    }
    compiledPdfPath = res.pdfPath;
  }

  return {
    sourceDir: detected.rootDir,
    outDir,
    texEntry: detected.texEntry,
    appliedPatches: patches.length,
    compiledPdfPath,
  };
}
