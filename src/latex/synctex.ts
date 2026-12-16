import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, join, normalize, relative, resolve, sep } from "node:path";
import { gunzipSync } from "node:zlib";
import type { SyncTexBox, SyncTexLocation } from "../types.js";

const SP_PER_BP = 65536 * (72.27 / 72);

interface SyncRecord {
  kind: "hbox" | "leaf";
  tag: number;
  line: number;
  column: number;
  page: number;
  x: number;
  yTop: number;
  yBase: number;
  width: number;
  height: number;
}

export interface SyncTexDocument {
  inputs: Map<number, { abs: string; rel: string; inRoot: boolean }>;
  pages: Map<number, SyncRecord[]>;
  byFileLine: Map<string, SyncRecord[]>;
  rootDir: string | null;
}

function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    const parent = dirname(p);
    if (parent && parent !== p) {
      return join(safeRealpath(parent), basename(p));
    }
    return resolve(p);
  }
}

function normalizeTexPath(rawPath: string, baseDir: string, rootDir: string | null): {
  abs: string;
  rel: string;
  inRoot: boolean;
} {
  const cleaned = normalize(rawPath.replace(/\/\.\//g, "/"));
  const abs = cleaned.startsWith("/") || /^[A-Za-z]:[\\/]/.test(cleaned)
    ? safeRealpath(cleaned)
    : safeRealpath(resolve(baseDir, cleaned));
  if (rootDir) {
    const rRoot = safeRealpath(rootDir);
    if (abs === rRoot || abs.startsWith(`${rRoot}${sep}`)) {
      return {
        abs,
        rel: relative(rRoot, abs).split(sep).join("/"),
        inRoot: true,
      };
    }
  }
  return { abs, rel: basename(abs), inRoot: false };
}

// Switching engines can leave an older recorder or compressed SyncTeX file behind.
export function latestRecording(stem: string, includeRecorder = false): string | null {
  const extensions = [".synctex.gz", ".synctex"];
  if (includeRecorder) extensions.unshift(".fls");
  let latest = null;
  let modified = -Infinity;
  for (const ext of extensions) {
    const file = stem + ext;
    const stat = statSync(file, { throwIfNoEntry: false });
    if (stat?.isFile() && stat.mtimeMs > modified) {
      latest = file;
      modified = stat.mtimeMs;
    }
  }
  return latest;
}

export function findSyncTexForPdf(pdfPath: string): string | null {
  return latestRecording(pdfPath.replace(/\.pdf$/i, ""));
}

function readRecording(path: string) {
  const raw = readFileSync(path);
  const isGz = extname(path).toLowerCase() === ".gz" || (raw[0] === 0x1f && raw[1] === 0x8b);
  return (isGz ? gunzipSync(raw) : raw).toString("utf8");
}

// Use the compiler's input list so separate papers in one folder stay independent.
export function localTexInputs(rootDir: string, texEntry: string): string[] {
  const root = realpathSync(rootDir);
  const stem = join(root, texEntry.replace(/\.tex$/i, ""));
  const inputs = new Set([texEntry]);
  const add = (name: string) => {
    const path = resolve(root, name);
    const rel = relative(root, path).split(sep).join("/");
    if (!/\.(tex|ltx|bib|bst|sty|cls|def|tikz|cfg|clo)$/i.test(rel) ||
        rel.split("/").some(part => part.startsWith(".") || part === "dist" || part === "node_modules")) return;
    if (path.startsWith(root + sep) && safeRealpath(path) === path) inputs.add(rel);
  };
  const recording = latestRecording(stem, true);
  const log = recording ? readRecording(recording) : "";
  for (const m of log.matchAll(/^(?:INPUT |Input:\d+:)(.+)$/gm)) add(m[1]);
  const db = stem + ".fdb_latexmk";
  if (existsSync(db)) {
    for (const m of readFileSync(db, "utf8").matchAll(/^  "(.+\.(?:bib|bst))" /gmi)) add(m[1]);
  }
  return [...inputs].sort();
}

export function parseSyncTexFile(synctexPath: string, rootDir?: string): SyncTexDocument | null {
  let text: string;
  try {
    text = readRecording(synctexPath);
  } catch {
    return null;
  }

  const baseDir = dirname(resolve(synctexPath));
  const resolvedRoot = rootDir ? resolve(rootDir) : baseDir;
  const inputs = new Map<number, { abs: string; rel: string; inRoot: boolean }>();
  const pages = new Map<number, SyncRecord[]>();
  const byFileLine = new Map<string, SyncRecord[]>();

  let unit = 1;
  let magnification = 1000;
  let xOffset = 0;
  let yOffset = 0;
  let currentPage = 0;
  const hboxStack: SyncRecord[] = [];

  const scaleFactor = () => (unit * (magnification / 1000)) / SP_PER_BP;

  const addRecord = (rec: SyncRecord) => {
    let pageList = pages.get(rec.page);
    if (!pageList) {
      pageList = [];
      pages.set(rec.page, pageList);
    }
    pageList.push(rec);

    const inp = inputs.get(rec.tag);
    if (inp) {
      const key = `${inp.rel}:${rec.line}`;
      let list = byFileLine.get(key);
      if (!list) {
        list = [];
        byFileLine.set(key, list);
      }
      list.push(rec);
    }
  };

  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith("Input:")) {
      const firstColon = line.indexOf(":");
      const secondColon = line.indexOf(":", firstColon + 1);
      if (secondColon > firstColon) {
        const id = Number(line.slice(firstColon + 1, secondColon));
        const rawPath = line.slice(secondColon + 1);
        if (Number.isInteger(id) && rawPath) {
          inputs.set(id, normalizeTexPath(rawPath, baseDir, resolvedRoot));
        }
      }
      continue;
    }
    if (line.startsWith("Unit:")) {
      unit = Number(line.slice(5).trim()) || 1;
      continue;
    }
    if (line.startsWith("Magnification:")) {
      magnification = Number(line.slice(14).trim()) || 1000;
      continue;
    }
    if (line.startsWith("X Offset:")) {
      xOffset = Number(line.slice(9).trim()) || 0;
      continue;
    }
    if (line.startsWith("Y Offset:")) {
      yOffset = Number(line.slice(9).trim()) || 0;
      continue;
    }

    const ch = line[0];
    if (ch === "{") {
      currentPage = Number(line.slice(1).trim()) || 0;
      hboxStack.length = 0;
      continue;
    }
    if (ch === "}") {
      currentPage = 0;
      hboxStack.length = 0;
      continue;
    }
    if (ch === ")") {
      if (hboxStack.length > 0) hboxStack.pop();
      continue;
    }
    if (currentPage <= 0) continue;

    const sf = scaleFactor();
    if (ch === "(" || ch === "h") {
      const m = /^[(h](\d+),(\d+)(?:,(\d+))?:(-?\d+),(-?\d+):(-?\d+),(-?\d+),(-?\d+)/.exec(line);
      if (!m) continue;
      const tag = Number(m[1]);
      const ln = Number(m[2]);
      const col = m[3] ? Number(m[3]) : -1;
      const x = (Number(m[4]) + xOffset) * sf;
      const v = (Number(m[5]) + yOffset) * sf;
      const w = Math.max(0, Number(m[6]) * sf);
      const h = Math.max(0, Number(m[7]) * sf);
      const d = Math.max(0, Number(m[8]) * sf);
      const rec: SyncRecord = {
        kind: "hbox",
        tag,
        line: ln,
        column: col,
        page: currentPage,
        x,
        yTop: v - h,
        yBase: v,
        width: w,
        height: Math.max(h + d, 8),
      };
      if (ch === "(") hboxStack.push(rec);
      if (w > 0 && ln > 0) addRecord(rec);
      continue;
    }

    if (ch === "x" || ch === "g" || ch === "$" || ch === "k") {
      const m = /^[xg$k](\d+),(\d+)(?:,(\d+))?:(-?\d+),(-?\d+)(?::(-?\d+))?/.exec(line);
      if (!m) continue;
      const tag = Number(m[1]);
      const ln = Number(m[2]);
      if (ln <= 0) continue;
      const col = m[3] ? Number(m[3]) : -1;
      const x = (Number(m[4]) + xOffset) * sf;
      const v = (Number(m[5]) + yOffset) * sf;
      const w = m[6] ? Math.max(4, Math.abs(Number(m[6]) * sf)) : 12;
      const parentBox = hboxStack[hboxStack.length - 1];
      const height = parentBox ? parentBox.height : 11;
      const yTop = parentBox ? parentBox.yTop : v - 9;
      addRecord({
        kind: "leaf",
        tag,
        line: ln,
        column: col,
        page: currentPage,
        x,
        yTop,
        yBase: v,
        width: w,
        height,
      });
    }
  }

  return { inputs, pages, byFileLine, rootDir: resolvedRoot };
}

export function inverseSearch(
  doc: SyncTexDocument,
  page: number,
  xPt: number,
  yPt: number,
): SyncTexLocation | null {
  const recs = doc.pages.get(page);
  if (!recs || recs.length === 0) return null;

  let best: SyncRecord | null = null;
  let bestScore = Number.POSITIVE_INFINITY;

  for (const r of recs) {
    const inp = doc.inputs.get(r.tag);
    if (!inp) continue;
    const dx = xPt < r.x ? r.x - xPt : xPt > r.x + r.width ? xPt - (r.x + r.width) : 0;
    const yBottom = r.yTop + r.height;
    const dy = yPt < r.yTop ? r.yTop - yPt : yPt > yBottom ? yPt - yBottom : 0;
    const dist = Math.hypot(dx, dy * 2.2);
    const externalPenalty = inp.inRoot ? 0 : 10_000;
    const kindBias = r.kind === "leaf" ? 0 : 0.6;
    const sizeBias = Math.min(r.width * 0.0005, 0.4);
    const score = dist + externalPenalty + kindBias + sizeBias;
    if (score < bestScore) {
      bestScore = score;
      best = r;
    }
  }

  if (!best) return null;
  const inp = doc.inputs.get(best.tag);
  if (!inp) return null;
  return {
    file: inp.rel,
    absFile: inp.abs,
    line: best.line,
    column: best.column,
    page: best.page,
    x: best.x,
    y: best.yTop,
    width: best.width,
    height: best.height,
  };
}

export function forwardSearch(
  doc: SyncTexDocument,
  fileQuery: string,
  line: number,
): SyncTexBox | null {
  const normQuery = fileQuery.replaceAll("\\", "/").replace(/^\.\//, "");
  let targetRel: string | null = null;

  for (const inp of doc.inputs.values()) {
    if (inp.rel === normQuery || inp.abs === fileQuery || inp.rel.endsWith(`/${normQuery}`)) {
      targetRel = inp.rel;
      break;
    }
  }
  if (!targetRel) {
    const base = basename(normQuery);
    for (const inp of doc.inputs.values()) {
      if (basename(inp.rel) === base) {
        targetRel = inp.rel;
        break;
      }
    }
  }
  if (!targetRel) return null;

  const findAtLine = (ln: number): SyncRecord[] | undefined => doc.byFileLine.get(`${targetRel}:${ln}`);

  let matches = findAtLine(line);
  let matchedLine = line;
  if (!matches || matches.length === 0) {
    for (let delta = 1; delta <= 6; delta++) {
      const up = findAtLine(line - delta);
      if (up && up.length > 0) {
        matches = up;
        matchedLine = line - delta;
        break;
      }
      const down = findAtLine(line + delta);
      if (down && down.length > 0) {
        matches = down;
        matchedLine = line + delta;
        break;
      }
    }
  }
  if (!matches || matches.length === 0) return null;

  const hboxes = matches.filter((m) => m.kind === "hbox");
  const pool = hboxes.length > 0 ? hboxes : matches;
  const page = pool[0].page;
  const onPage = pool.filter((m) => m.page === page);

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const r of onPage) {
    minX = Math.min(minX, r.x);
    minY = Math.min(minY, r.yTop);
    maxX = Math.max(maxX, r.x + r.width);
    maxY = Math.max(maxY, r.yTop + r.height);
  }

  return {
    page,
    x: minX,
    y: minY,
    width: Math.max(12, maxX - minX),
    height: Math.max(10, maxY - minY),
    file: targetRel,
    line: matchedLine,
  };
}
