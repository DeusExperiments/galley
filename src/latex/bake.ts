import { lstatSync } from "node:fs";
import { join, resolve } from "node:path";
import { copyProjectFiles } from "../bake.js";
import { projectFiles, resolveBakeState } from "../state.js";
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

export async function bakeLatex(opts: BakeLatexOptions): Promise<LatexBakeResult> {
  const detected = opts.texEntry
    ? { rootDir: resolve(opts.sourceDir), texEntry: opts.texEntry }
    : detectLatexEntry(opts.sourceDir);
  if (!detected) {
    throw new Error(`No LaTeX entry file found in ${opts.sourceDir}`);
  }

  const outDir = resolve(opts.outDir);
  const statePaths = resolveBakeState(detected.rootDir, outDir, opts.stateDir);
  const patches = statePaths.draft.texPatches ?? [];
  const pdfName = detected.texEntry.replace(/\.tex$/i, ".pdf");
  const pdf = join(outDir, pdfName);
  const previous = lstatSync(pdf, { bigint: true, throwIfNoEntry: false });
  if (patches.length && !opts.compilePdf && previous) {
    throw new Error("Output contains a PDF from before these edits. Use --compile or a fresh --out directory.");
  }
  if (opts.compilePdf) {
    for (const ext of ["pdf", "aux", "log", "out", "toc", "lof", "lot", "fls", "fdb_latexmk", "synctex", "synctex.gz"]) {
      statePaths.outputFiles.delete(pdf.slice(0, -3) + ext);
    }
  }
  const skip = new Set(["dist", statePaths.stateDir, outDir]);
  if (patches.length || opts.compilePdf) skip.add(join(detected.rootDir, pdfName));
  const files = projectFiles(detected.rootDir, skip, { latex: true, onExcluded: opts.onExcluded });
  copyProjectFiles(detected.rootDir, outDir, files, statePaths.outputFiles);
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
