import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { atomicWrite } from "../state.js";
import type { LatexCompileResult } from "../types.js";
import { findSyncTexForPdf } from "./synctex.js";

export interface DetectedLatexProject {
  rootDir: string;
  texEntry: string;
}

export interface LatexLogDiagnostics {
  errors: string[];
  warnings: string[];
  overfullBoxes: string[];
  missingCitations: string[];
}

export interface TexSourceWindow {
  file: string;
  line: number;
  startLine: number;
  endLine: number;
  totalLines: number;
  snippet: string;
}

const ENGINE_ORDER = ["latexmk", "pdflatex", "xelatex", "lualatex", "tectonic"];

export function detectLatexEntry(targetPath: string, explicit = false): DetectedLatexProject | null {
  const abs = resolve(targetPath);
  if (!existsSync(abs)) return null;
  const st = statSync(abs);
  if (st.isFile()) {
    if (extname(abs).toLowerCase() !== ".tex") return null;
    return { rootDir: dirname(abs), texEntry: basename(abs) };
  }
  if (!st.isDirectory()) return null;
  if (!explicit && existsSync(join(abs, "index.html"))) return null;

  const entries = readdirSync(abs)
    .filter((f) => extname(f).toLowerCase() === ".tex")
    .sort();
  if (entries.length === 0) return null;

  for (const preferred of ["main.tex", "paper.tex", "manuscript.tex"]) {
    if (entries.includes(preferred)) {
      return { rootDir: abs, texEntry: preferred };
    }
  }

  for (const f of entries) {
    try {
      const content = readFileSync(join(abs, f), "utf8");
      if (/\\documentclass(?:\[[^\]]*\])?\{/.test(content)) {
        return { rootDir: abs, texEntry: f };
      }
    } catch {
      continue;
    }
  }

  return entries.length === 1 ? { rootDir: abs, texEntry: entries[0] } : null;
}

export function detectTexEngine(preferred?: string): string | null {
  const candidates = preferred ? [preferred, ...ENGINE_ORDER.filter((e) => e !== preferred)] : ENGINE_ORDER;
  for (const cmd of candidates) {
    const res = spawnSync(cmd, ["--version"], { stdio: "ignore", timeout: 4000 });
    if (res.status === 0) return cmd;
  }
  return null;
}

export function parseLatexLog(logText: string): LatexLogDiagnostics {
  const errors: string[] = [];
  const warnings: string[] = [];
  const overfullBoxes: string[] = [];
  const missingCitations: string[] = [];

  const lines = logText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("! ") || /^(?:[A-Za-z]:)?[^:\r\n]+:\d+:\s+\S/.test(line)) {
      const next = lines[i + 1]?.trim();
      errors.push(next && next.startsWith("l.") ? `${line} (${next})` : line);
      continue;
    }
    if (/LaTeX Warning: Citation .* undefined|LaTeX Warning: Reference .* undefined|There were undefined references/i.test(line)) {
      missingCitations.push(line.trim());
      warnings.push(line.trim());
      continue;
    }
    if (/^Overfull \\hbox/i.test(line)) {
      overfullBoxes.push(line.trim());
      warnings.push(line.trim());
      continue;
    }
    if (/^(?:LaTeX|Package \S+) Warning:/i.test(line)) {
      warnings.push(line.trim());
    }
  }

  return { errors, warnings, overfullBoxes, missingCitations };
}

function buildEngineArgs(engine: string, texEntry: string): string[] {
  if (engine === "latexmk") {
    return ["-pdf", "-synctex=1", "-interaction=nonstopmode", "-file-line-error", texEntry];
  }
  if (engine === "tectonic") {
    return ["--synctex", "--keep-logs", texEntry];
  }
  return ["-synctex=1", "-interaction=nonstopmode", "-file-line-error", texEntry];
}

export async function compileLatex(opts: {
  rootDir: string;
  texEntry: string;
  engine?: string;
  preview?: boolean;
  timeoutMs?: number;
}): Promise<LatexCompileResult> {
  const rootDir = resolve(opts.rootDir);
  const engine = detectTexEngine(opts.engine);
  const stem = opts.texEntry.replace(/\.tex$/i, "");
  const expectedPdf = join(rootDir, `${stem}.pdf`);
  const expectedLog = join(rootDir, `${stem}.log`);

  if (!engine) {
    const hasPdf = existsSync(expectedPdf);
    return {
      ok: hasPdf,
      engine: "none",
      pdfPath: hasPdf ? expectedPdf : null,
      synctexPath: hasPdf ? findSyncTexForPdf(expectedPdf) : null,
      durationMs: 0,
      errors: hasPdf ? [] : ["No TeX engine found (install latexmk, pdflatex, xelatex, lualatex, or tectonic)."],
      warnings: hasPdf ? ["No TeX engine installed; serving existing pre-compiled PDF."] : [],
      errorSummary: hasPdf ? "" : "No TeX engine installed.",
      logPath: existsSync(expectedLog) ? expectedLog : null,
    };
  }

  const started = Date.now();
  const args = buildEngineArgs(engine, opts.texEntry);
  if (opts.preview) {
    if (engine === "latexmk") args.unshift("-norc", "-pdflatex=pdflatex -no-shell-escape %O %S");
    else if (engine === "tectonic") args.unshift("--untrusted");
    else args.unshift("-no-shell-escape", "-recorder");
  }

  const deadline = started + (opts.timeoutMs ?? 90_000);
  const runOnce = (): Promise<{ code: number; stdout: string; stderr: string }> =>
    new Promise((resolveRun) => {
      const proc = spawn(engine, args, { cwd: rootDir, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      proc.stdout.on("data", (d) => { stdout += String(d); });
      proc.stderr.on("data", (d) => { stderr += String(d); });

      const timer = setTimeout(() => {
        proc.kill("SIGKILL");
      }, Math.max(1, deadline - Date.now()));
      timer.unref?.();

      proc.on("close", (code) => {
        clearTimeout(timer);
        resolveRun({ code: code ?? 1, stdout, stderr });
      });
      proc.on("error", (err) => {
        clearTimeout(timer);
        resolveRun({ code: 1, stdout, stderr: err.message });
      });
    });

  let res = await runOnce();
  // Bare engines need a second pass for fresh labels and sometimes a third for pagination.
  if (engine !== "latexmk" && engine !== "tectonic") {
    for (let pass = 1; pass < 3 && res.code === 0 && Date.now() < deadline; pass++) {
      if (!/Rerun to get |There were undefined references/i.test(res.stdout)) break;
      res = await runOnce();
    }
  }
  const durationMs = Date.now() - started;
  const logText = existsSync(expectedLog) ? readFileSync(expectedLog, "utf8") : `${res.stdout}\n${res.stderr}`;
  const diag = parseLatexLog(logText);
  const pdfExists = existsSync(expectedPdf) && statSync(expectedPdf).size > 0;
  const ok = res.code === 0 && pdfExists;

  const errors = ok
    ? []
    : diag.errors.length > 0
      ? diag.errors
      : [res.stderr.trim() || res.stdout.split(/\r?\n/).slice(-8).join("\n") || `${engine} exited with code ${res.code}`];

  return {
    ok,
    engine,
    pdfPath: pdfExists ? expectedPdf : null,
    synctexPath: pdfExists ? findSyncTexForPdf(expectedPdf) : null,
    durationMs,
    errors,
    warnings: diag.warnings,
    errorSummary: errors.slice(0, 5).join("\n"),
    logPath: existsSync(expectedLog) ? expectedLog : null,
  };
}

function resolveSafeTexFile(rootDir: string, relFile: string): { absPath: string; relPosix: string } {
  const resolvedRoot = resolve(rootDir);
  const cleanRel = relFile.replaceAll("\\", "/").replace(/^\/+/, "");
  const absPath = resolve(resolvedRoot, cleanRel);
  if (absPath !== resolvedRoot && !absPath.startsWith(`${resolvedRoot}${sep}`)) {
    throw new Error("Path traversal blocked");
  }
  if (!existsSync(absPath) || !statSync(absPath).isFile()) {
    throw new Error(`Source file not found: ${relFile}`);
  }
  return {
    absPath,
    relPosix: relative(resolvedRoot, absPath).split(sep).join("/"),
  };
}

export function readTexWindow(
  rootDir: string,
  relFile: string,
  line: number,
  radius = 5,
): TexSourceWindow {
  const { absPath, relPosix } = resolveSafeTexFile(rootDir, relFile);
  const lines = readFileSync(absPath, "utf8").split(/\r?\n/);
  const totalLines = lines.length;
  const clampedLine = Math.max(1, Math.min(totalLines, Math.floor(line)));
  const startLine = Math.max(1, clampedLine - Math.max(0, radius));
  const endLine = Math.min(totalLines, clampedLine + Math.max(0, radius));
  const snippet = lines.slice(startLine - 1, endLine).join("\n");
  return {
    file: relPosix,
    line: clampedLine,
    startLine,
    endLine,
    totalLines,
    snippet,
  };
}

export function applyTexWindowEdit(
  rootDir: string,
  relFile: string,
  startLine: number,
  endLine: number,
  original: string,
  replacement: string,
): { file: string; linesBefore: number; linesAfter: number } {
  const { absPath, relPosix } = resolveSafeTexFile(rootDir, relFile);
  const raw = readFileSync(absPath, "utf8");
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.split(/\r?\n/);

  if (startLine < 1 || endLine < startLine || endLine > lines.length) {
    throw new Error(`Line range ${startLine}-${endLine} out of bounds (file has ${lines.length} lines)`);
  }
  const currentSlice = lines.slice(startLine - 1, endLine).join("\n");
  if (currentSlice !== original.replace(/\r\n/g, "\n")) {
    throw new Error(`Source lines changed since editor opened at ${relPosix}:${startLine}. Refresh and retry.`);
  }

  const replLines = replacement.replace(/\r\n/g, "\n").split("\n");
  const nextLines = [...lines.slice(0, startLine - 1), ...replLines, ...lines.slice(endLine)];
  atomicWrite(absPath, nextLines.join(eol));
  return { file: relPosix, linesBefore: lines.length, linesAfter: nextLines.length };
}
