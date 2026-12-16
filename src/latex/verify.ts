import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import type { VerifyCheckResult, VerifyReport } from "../types.js";
import { checkClaimLedger, checkNoPrivateLeaks } from "../verify.js";
import { detectLatexEntry, parseLatexLog } from "./compiler.js";

export interface VerifyLatexOptions {
  projectDir: string;
  texEntry?: string;
  forbidMarkers?: string[];
  strict?: boolean;
}

const TEXT_EXTS = new Set([".tex", ".bib", ".cls", ".sty", ".md", ".json", ".txt", ".cfg"]);
const GRAPHICS_EXTS = ["", ".pdf", ".png", ".jpg", ".jpeg", ".eps", ".svg"];

function walkProject(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry.startsWith(".") || entry === "node_modules" || entry === "dist") continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walkProject(full, acc);
    else acc.push(full);
  }
  return acc;
}

function stripTexComments(tex: string): string {
  return tex
    .split(/\r?\n/)
    .map((line) => line.replace(/(^|[^\\])%.*/, "$1"))
    .join("\n");
}

function resolveGraphicsCandidate(rootDir: string, texFileDir: string, ref: string): string | null {
  for (const base of [rootDir, texFileDir]) {
    for (const ext of GRAPHICS_EXTS) {
      const p = resolve(base, `${ref}${ext}`);
      if (existsSync(p) && statSync(p).isFile() && statSync(p).size > 0) return p;
    }
  }
  return null;
}

function checkLatexAssets(rootDir: string): VerifyCheckResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  let checked = 0;

  const texFiles = walkProject(rootDir).filter((f) => extname(f).toLowerCase() === ".tex");
  for (const texPath of texFiles) {
    const clean = stripTexComments(readFileSync(texPath, "utf8"));
    const relTex = relative(rootDir, texPath).split(sep).join("/");
    const texDir = dirname(texPath);

    const imgRe = /\\includegraphics(?:\[[^\]]*\])?\{([^}]+)\}/g;
    let m: RegExpExecArray | null;
    while ((m = imgRe.exec(clean)) !== null) {
      const target = m[1].trim();
      if (!target || target.includes("\\")) continue;
      checked += 1;
      if (!resolveGraphicsCandidate(rootDir, texDir, target)) {
        errors.push(`Missing or empty \\includegraphics asset ${JSON.stringify(target)} in ${relTex}`);
      }
    }

    const incRe = /\\(?:input|include)\{([^}]+)\}/g;
    while ((m = incRe.exec(clean)) !== null) {
      const target = m[1].trim();
      if (!target || target.includes("\\")) continue;
      checked += 1;
      const cand1 = resolve(rootDir, target);
      const cand2 = resolve(rootDir, `${target}.tex`);
      const cand3 = resolve(texDir, target);
      const cand4 = resolve(texDir, `${target}.tex`);
      if (![cand1, cand2, cand3, cand4].some((c) => existsSync(c) && statSync(c).isFile())) {
        errors.push(`Missing included TeX file ${JSON.stringify(target)} in ${relTex}`);
      }
    }
  }

  return {
    name: "latex-assets",
    ok: errors.length === 0,
    details: `Checked ${checked} \\includegraphics and \\input/\\include references across ${texFiles.length} .tex file(s).`,
    errors,
    warnings,
  };
}

function checkLatexDiagnostics(rootDir: string, texEntry: string | null, strict: boolean): VerifyCheckResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  const texFiles = walkProject(rootDir).filter((f) => extname(f).toLowerCase() === ".tex");
  for (const texPath of texFiles) {
    const clean = stripTexComments(readFileSync(texPath, "utf8"));
    const relTex = relative(rootDir, texPath).split(sep).join("/");
    if (/\[\?\?\]|\(\?\?\)/.test(clean)) {
      errors.push(`Unresolved placeholder "??" found in ${relTex}`);
    }
  }

  const logPath = texEntry ? join(rootDir, `${texEntry.replace(/\.tex$/i, "")}.log`) : null;
  if (logPath && existsSync(logPath)) {
    const diag = parseLatexLog(readFileSync(logPath, "utf8"));
    errors.push(...diag.errors);
    errors.push(...diag.missingCitations);
    if (strict) {
      errors.push(...diag.overfullBoxes);
    } else {
      warnings.push(...diag.overfullBoxes);
    }
  } else {
    warnings.push("No .log file present; skipped compiler log diagnostics.");
  }

  return {
    name: "latex-diagnostics",
    ok: errors.length === 0,
    details: logPath && existsSync(logPath)
      ? `Parsed ${relative(rootDir, logPath)} and scanned ${texFiles.length} .tex file(s).`
      : `Scanned ${texFiles.length} .tex file(s) (no compiler .log found).`,
    errors,
    warnings,
  };
}

export function verifyLatex(opts: VerifyLatexOptions): VerifyReport {
  const detected = opts.texEntry
    ? { rootDir: resolve(opts.projectDir), texEntry: opts.texEntry }
    : detectLatexEntry(opts.projectDir);
  const rootDir = detected ? detected.rootDir : resolve(opts.projectDir);
  const texEntry = detected ? detected.texEntry : null;
  const strict = Boolean(opts.strict);

  const checks: VerifyCheckResult[] = [
    checkNoPrivateLeaks(rootDir, walkProject(rootDir), opts.forbidMarkers ?? [], TEXT_EXTS),
    checkLatexAssets(rootDir),
    checkLatexDiagnostics(rootDir, texEntry, strict),
    checkClaimLedger(rootDir),
  ];

  const ok = checks.every((c) => c.ok);
  return { ok, dir: rootDir, checks };
}
