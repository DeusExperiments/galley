import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { atomicWrite, loadDraft, resolveStatePaths } from "../state.js";
import type { LatexBakeResult, TexPatch } from "../types.js";
import { applyTexWindowEdit, compileLatex, detectLatexEntry } from "./compiler.js";

export interface BakeLatexOptions {
  sourceDir: string;
  texEntry?: string;
  outDir: string;
  stateDir?: string;
  compilePdf?: boolean;
  engine?: string;
}

const SKIP_DIRS = new Set(["node_modules", "dist", ".git", ".galley"]);
const SKIP_BUILD_EXTS = new Set([
  ".aux",
  ".log",
  ".out",
  ".toc",
  ".lof",
  ".lot",
  ".fls",
  ".fdb_latexmk",
  ".synctex",
  ".gz",
  ".nav",
  ".snm",
  ".vrb",
]);

function copyCleanLatexTree(srcDir: string, dstDir: string): void {
  mkdirSync(dstDir, { recursive: true });
  for (const entry of readdirSync(srcDir)) {
    if (entry.startsWith(".") || SKIP_DIRS.has(entry)) continue;
    const srcPath = join(srcDir, entry);
    const dstPath = join(dstDir, entry);
    if (resolve(srcPath) === resolve(dstDir)) continue;
    const st = statSync(srcPath);
    if (st.isDirectory()) {
      copyCleanLatexTree(srcPath, dstPath);
    } else if (st.isFile()) {
      const ext = extname(entry).toLowerCase();
      if (entry.endsWith(".synctex.gz") || SKIP_BUILD_EXTS.has(ext)) continue;
      cpSync(srcPath, dstPath);
    }
  }
}

export async function bakeLatex(opts: BakeLatexOptions): Promise<LatexBakeResult> {
  const detected = opts.texEntry
    ? { rootDir: resolve(opts.sourceDir), texEntry: opts.texEntry }
    : detectLatexEntry(opts.sourceDir);
  if (!detected) {
    throw new Error(`No LaTeX entry file found in ${opts.sourceDir}`);
  }

  const outDir = resolve(opts.outDir);
  copyCleanLatexTree(detected.rootDir, outDir);

  const statePaths = resolveStatePaths(detected.rootDir, opts.stateDir ?? ".galley");
  const draft = loadDraft(statePaths);
  const patches = Array.isArray(draft.texPatches) ? [...draft.texPatches] : [];

  const byFile = new Map<string, TexPatch[]>();
  for (const p of patches) {
    const list = byFile.get(p.file) ?? [];
    list.push(p);
    byFile.set(p.file, list);
  }

  let appliedPatches = 0;
  for (const [relFile, list] of byFile.entries()) {
    const ordered = [...list].sort((a, b) => b.startLine - a.startLine);
    for (const patch of ordered) {
      try {
        applyTexWindowEdit(
          outDir,
          relFile,
          patch.startLine,
          patch.endLine,
          patch.original,
          patch.replacement,
        );
        appliedPatches += 1;
      } catch {
        const abs = resolve(outDir, relFile);
        if (existsSync(abs) && patch.original) {
          const cur = readFileSync(abs, "utf8");
          if (cur.includes(patch.original)) {
            atomicWrite(abs, cur.replace(patch.original, patch.replacement));
            appliedPatches += 1;
          }
        }
      }
    }
  }

  let compiledPdfPath: string | null = null;
  if (opts.compilePdf) {
    const res = await compileLatex({
      rootDir: outDir,
      texEntry: detected.texEntry,
      engine: opts.engine,
    });
    if (!res.ok) {
      throw new Error(`LaTeX compile failed during bake:\n${res.errorSummary}`);
    }
    compiledPdfPath = res.pdfPath;
  }

  return {
    sourceDir: detected.rootDir,
    outDir,
    texEntry: detected.texEntry,
    appliedPatches,
    compiledPdfPath,
  };
}
