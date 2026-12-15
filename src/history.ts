import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  atomicWrite,
  loadAnnotations,
  loadDraft,
  resolveStatePaths,
  saveAnnotations,
  saveDraft,
} from "./state.js";
import type {
  Annotation,
  DiffOp,
  DraftState,
  FileDiff,
  HistoryAuthor,
  HistoryIndex,
  HistoryRevision,
  HistoryTrigger,
  RevisionDiff,
} from "./types.js";

export interface HistoryPaths {
  historyDir: string;
  indexPath: string;
  blobsDir: string;
}

export interface CaptureRevisionOptions {
  rootDir: string;
  stateDir: string;
  author: HistoryAuthor;
  trigger: HistoryTrigger;
  label?: string;
  restoredFrom?: string;
  force?: boolean;
  pdfPath?: string;
  pdfLimit?: number;
}

export interface RestoreRevisionOptions {
  rootDir: string;
  stateDir: string;
  revId: string;
  includeAnnotations?: boolean;
  files?: string[];
  pdfPath?: string;
}

const TRACKED_TEXT_EXTS = new Set([".html", ".htm", ".md", ".tex", ".bib", ".cls", ".sty"]);
const TRACKED_SPECIAL_FILES = new Set(["claim_ledger.json"]);
const SKIP_DIRS = new Set(["node_modules", "dist", ".git"]);
const MAX_TRACKED_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_PDF_HISTORY_LIMIT = 5;

export function resolveHistoryPaths(stateDir: string): HistoryPaths {
  const historyDir = join(stateDir, "history");
  return {
    historyDir,
    indexPath: join(historyDir, "index.json"),
    blobsDir: join(historyDir, "blobs"),
  };
}

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function writeBlob(blobsDir: string, buf: Buffer): string {
  const hash = sha256Hex(buf);
  const blobPath = join(blobsDir, `${hash}.gz`);
  if (!existsSync(blobPath)) {
    mkdirSync(blobsDir, { recursive: true });
    const tmp = `${blobPath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, gzipSync(buf));
    renameSync(tmp, blobPath);
  }
  return hash;
}

function readBlob(blobsDir: string, hash: string): Buffer | null {
  const clean = hash.replace(/^sha256:/, "");
  const blobPath = join(blobsDir, `${clean}.gz`);
  if (!existsSync(blobPath)) return null;
  try {
    return gunzipSync(readFileSync(blobPath));
  } catch {
    return null;
  }
}

export function loadHistoryIndex(stateDir: string): HistoryIndex {
  const { indexPath } = resolveHistoryPaths(stateDir);
  if (!existsSync(indexPath)) {
    return { version: 1, headId: null, revisions: [] };
  }
  try {
    const parsed = JSON.parse(readFileSync(indexPath, "utf8")) as Partial<HistoryIndex>;
    const revisions = Array.isArray(parsed.revisions) ? parsed.revisions : [];
    const headId =
      typeof parsed.headId === "string"
        ? parsed.headId
        : revisions.length > 0
          ? revisions[revisions.length - 1].id
          : null;
    return { version: 1, headId, revisions };
  } catch {
    return { version: 1, headId: null, revisions: [] };
  }
}

function saveHistoryIndex(stateDir: string, index: HistoryIndex): void {
  const { indexPath } = resolveHistoryPaths(stateDir);
  atomicWrite(indexPath, `${JSON.stringify(index, null, 2)}\n`);
}

function toPosixRel(rootDir: string, fullPath: string): string {
  return relative(rootDir, fullPath).split(sep).join("/");
}

export function isTrackedTextRelPath(relPath: string): boolean {
  const norm = relPath.split(sep).join("/");
  const base = norm.split("/").pop() ?? "";
  if (TRACKED_SPECIAL_FILES.has(base)) return true;
  return TRACKED_TEXT_EXTS.has(extname(base).toLowerCase());
}

export function collectTrackedFiles(rootDir: string, stateDir: string): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const resolvedRoot = resolve(rootDir);
  const resolvedState = resolve(stateDir);

  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir)) {
      if (entry.startsWith(".") || SKIP_DIRS.has(entry)) continue;
      const full = join(dir, entry);
      if (resolve(full) === resolvedState) continue;
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile() && st.size <= MAX_TRACKED_FILE_BYTES) {
        const rel = toPosixRel(resolvedRoot, full);
        if (isTrackedTextRelPath(rel)) {
          out.set(rel, readFileSync(full));
        }
      }
    }
  };

  walk(resolvedRoot);

  const statePaths = resolveStatePaths(resolvedRoot, stateDir);
  if (existsSync(statePaths.annotationsJson)) {
    out.set(".galley/annotations.json", readFileSync(statePaths.annotationsJson));
  }
  if (existsSync(statePaths.draftJson)) {
    out.set(".galley/draft.json", readFileSync(statePaths.draftJson));
  }

  return out;
}

function tokenizeWords(text: string): string[] {
  return text.match(/\S+|\s+/g) ?? [];
}

function countWords(text: string): number {
  const m = text.match(/\S+/g);
  return m ? m.length : 0;
}

function lcsDiffTokens(a: string[], b: string[]): DiffOp[] {
  const n = a.length;
  const m = b.length;
  const dp = new Int32Array((n + 1) * (m + 1));
  const stride = m + 1;

  for (let i = n - 1; i >= 0; i--) {
    const rowOff = i * stride;
    const nextRowOff = (i + 1) * stride;
    for (let j = m - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[rowOff + j] = dp[nextRowOff + j + 1] + 1;
      } else {
        const down = dp[nextRowOff + j];
        const right = dp[rowOff + j + 1];
        dp[rowOff + j] = down >= right ? down : right;
      }
    }
  }

  const raw: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      raw.push({ op: "equal", text: a[i] });
      i++;
      j++;
    } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
      raw.push({ op: "delete", text: a[i] });
      i++;
    } else {
      raw.push({ op: "insert", text: b[j] });
      j++;
    }
  }
  while (i < n) raw.push({ op: "delete", text: a[i++] });
  while (j < m) raw.push({ op: "insert", text: b[j++] });
  return coalesceOps(raw);
}

function coalesceOps(ops: DiffOp[]): DiffOp[] {
  const merged: DiffOp[] = [];
  for (const item of ops) {
    if (!item.text) continue;
    const prev = merged[merged.length - 1];
    if (prev && prev.op === item.op) {
      prev.text += item.text;
    } else {
      merged.push({ op: item.op, text: item.text });
    }
  }
  return merged;
}

export function computeWordDiff(
  beforeText: string,
  afterText: string,
): { ops: DiffOp[]; wordsAdded: number; wordsRemoved: number } {
  if (beforeText === afterText) {
    return {
      ops: beforeText ? [{ op: "equal", text: beforeText }] : [],
      wordsAdded: 0,
      wordsRemoved: 0,
    };
  }

  const beforeLines = beforeText.split(/(\r?\n)/);
  const afterLines = afterText.split(/(\r?\n)/);
  let ops: DiffOp[];

  const aTok = tokenizeWords(beforeText);
  const bTok = tokenizeWords(afterText);
  if (aTok.length * bTok.length <= 2_500_000) {
    ops = lcsDiffTokens(aTok, bTok);
  } else if (beforeLines.length * afterLines.length <= 2_500_000) {
    ops = lcsDiffTokens(beforeLines, afterLines);
  } else {
    ops = coalesceOps([
      { op: "delete", text: beforeText },
      { op: "insert", text: afterText },
    ]);
  }

  let wordsAdded = 0;
  let wordsRemoved = 0;
  for (const op of ops) {
    if (op.op === "insert") wordsAdded += countWords(op.text);
    else if (op.op === "delete") wordsRemoved += countWords(op.text);
  }
  return { ops, wordsAdded, wordsRemoved };
}

function filesEqual(a: Record<string, string>, b: Record<string, string>): boolean {
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (a[k] !== b[k]) return false;
  }
  return true;
}

function nextRevisionId(revisions: HistoryRevision[]): string {
  let maxNum = 0;
  for (const r of revisions) {
    const m = /^rev_(\d+)$/.exec(r.id);
    if (m) maxNum = Math.max(maxNum, Number(m[1]));
  }
  return `rev_${String(maxNum + 1).padStart(4, "0")}`;
}

function prunePdfBlobs(index: HistoryIndex, blobsDir: string, pdfLimit: number): void {
  const keepHashes = new Set<string>();
  const nonNamedPdfRevs: HistoryRevision[] = [];

  for (const rev of index.revisions) {
    for (const h of Object.values(rev.files)) keepHashes.add(h);
    if (!rev.pdfBlob) continue;
    if (rev.trigger === "named" || Boolean(rev.label)) {
      keepHashes.add(rev.pdfBlob);
    } else {
      nonNamedPdfRevs.push(rev);
    }
  }

  const keptNonNamed = new Set(nonNamedPdfRevs.slice(-pdfLimit));
  for (const rev of nonNamedPdfRevs) {
    if (keptNonNamed.has(rev)) {
      if (rev.pdfBlob) keepHashes.add(rev.pdfBlob);
    } else {
      const oldHash = rev.pdfBlob;
      delete rev.pdfBlob;
      if (oldHash && !keepHashes.has(oldHash)) {
        const p = join(blobsDir, `${oldHash}.gz`);
        if (existsSync(p)) rmSync(p, { force: true });
      }
    }
  }
}

export function captureRevision(opts: CaptureRevisionOptions): {
  revision: HistoryRevision;
  created: boolean;
} {
  const { blobsDir } = resolveHistoryPaths(opts.stateDir);
  const index = loadHistoryIndex(opts.stateDir);
  const tracked = collectTrackedFiles(opts.rootDir, opts.stateDir);
  const files: Record<string, string> = {};

  const sortedPaths = [...tracked.keys()].sort();
  for (const rel of sortedPaths) {
    const buf = tracked.get(rel);
    if (buf) files[rel] = writeBlob(blobsDir, buf);
  }

  let pdfBlob: string | undefined;
  if (opts.pdfPath && existsSync(opts.pdfPath)) {
    try {
      const pdfBuf = readFileSync(opts.pdfPath);
      if (pdfBuf.length > 0 && pdfBuf.length <= 50 * 1024 * 1024) {
        pdfBlob = writeBlob(blobsDir, pdfBuf);
      }
    } catch {
      pdfBlob = undefined;
    }
  }

  const head = index.revisions.find((r) => r.id === index.headId) ?? index.revisions[index.revisions.length - 1] ?? null;

  const unchanged =
    head !== null &&
    filesEqual(head.files, files) &&
    (pdfBlob === undefined || head.pdfBlob === pdfBlob);

  if (unchanged && !opts.force) {
    if (opts.trigger === "named" && opts.label && !head.label) {
      head.label = opts.label;
      head.trigger = "named";
      if (pdfBlob) head.pdfBlob = pdfBlob;
      saveHistoryIndex(opts.stateDir, index);
      return { revision: head, created: false };
    }
    if (opts.trigger !== "named") {
      return { revision: head, created: false };
    }
  }

  let filesChanged = 0;
  let wordsAdded = 0;
  let wordsRemoved = 0;
  const allPaths = new Set([...Object.keys(head?.files ?? {}), ...Object.keys(files)]);
  for (const rel of allPaths) {
    const prevHash = head?.files[rel];
    const nextHash = files[rel];
    if (prevHash === nextHash) continue;
    filesChanged += 1;
    if (rel.startsWith(".galley/")) continue;
    const prevText = prevHash ? (readBlob(blobsDir, prevHash)?.toString("utf8") ?? "") : "";
    const nextText = nextHash ? (readBlob(blobsDir, nextHash)?.toString("utf8") ?? "") : "";
    const d = computeWordDiff(prevText, nextText);
    wordsAdded += d.wordsAdded;
    wordsRemoved += d.wordsRemoved;
  }

  const statePaths = resolveStatePaths(opts.rootDir, opts.stateDir);
  const annotationsCount = loadAnnotations(statePaths).length;

  const revision: HistoryRevision = {
    id: nextRevisionId(index.revisions),
    parentId: head?.id ?? null,
    timestamp: Date.now(),
    author: opts.author,
    trigger: opts.trigger,
    ...(opts.label ? { label: opts.label } : {}),
    ...(opts.restoredFrom ? { restoredFrom: opts.restoredFrom } : {}),
    summary: {
      filesChanged,
      wordsAdded,
      wordsRemoved,
      annotationsCount,
    },
    files,
    ...(pdfBlob ? { pdfBlob } : {}),
  };

  index.revisions.push(revision);
  index.headId = revision.id;
  prunePdfBlobs(index, blobsDir, opts.pdfLimit ?? DEFAULT_PDF_HISTORY_LIMIT);
  saveHistoryIndex(opts.stateDir, index);

  return { revision, created: true };
}

export function listRevisions(
  stateDir: string,
  opts?: { namedOnly?: boolean },
): { headId: string | null; revisions: HistoryRevision[] } {
  const index = loadHistoryIndex(stateDir);
  const list = opts?.namedOnly
    ? index.revisions.filter((r) => Boolean(r.label) || r.trigger === "named")
    : index.revisions;
  return { headId: index.headId, revisions: [...list].reverse() };
}

export function getRevision(stateDir: string, id: string): HistoryRevision | null {
  const index = loadHistoryIndex(stateDir);
  return index.revisions.find((r) => r.id === id) ?? null;
}

export function readRevisionFile(stateDir: string, id: string, relPath: string): string | null {
  const rev = getRevision(stateDir, id);
  if (!rev) return null;
  const hash = rev.files[relPath];
  if (!hash) return null;
  const { blobsDir } = resolveHistoryPaths(stateDir);
  const buf = readBlob(blobsDir, hash);
  return buf ? buf.toString("utf8") : null;
}

export function readRevisionPdf(stateDir: string, id: string): Buffer | null {
  const rev = getRevision(stateDir, id);
  if (!rev?.pdfBlob) return null;
  const { blobsDir } = resolveHistoryPaths(stateDir);
  return readBlob(blobsDir, rev.pdfBlob);
}

export function labelRevision(stateDir: string, id: string, label: string): HistoryRevision | null {
  const index = loadHistoryIndex(stateDir);
  const rev = index.revisions.find((r) => r.id === id);
  if (!rev) return null;
  const trimmed = label.trim();
  if (trimmed) {
    rev.label = trimmed;
  } else {
    delete rev.label;
  }
  saveHistoryIndex(stateDir, index);
  return rev;
}

export function diffRevisions(stateDir: string, fromId: string | null, toId: string): RevisionDiff {
  const index = loadHistoryIndex(stateDir);
  const toRev = index.revisions.find((r) => r.id === toId);
  if (!toRev) {
    throw new Error(`Revision not found: ${toId}`);
  }
  const resolvedFromId = fromId === undefined ? toRev.parentId : fromId;
  const fromRev = resolvedFromId
    ? index.revisions.find((r) => r.id === resolvedFromId) ?? null
    : null;

  const { blobsDir } = resolveHistoryPaths(stateDir);
  const allPaths = [...new Set([...Object.keys(fromRev?.files ?? {}), ...Object.keys(toRev.files)])].sort();
  const files: FileDiff[] = [];
  let filesChanged = 0;
  let wordsAdded = 0;
  let wordsRemoved = 0;

  for (const rel of allPaths) {
    const prevHash = fromRev?.files[rel];
    const nextHash = toRev.files[rel];
    const prevText = prevHash ? (readBlob(blobsDir, prevHash)?.toString("utf8") ?? "") : "";
    const nextText = nextHash ? (readBlob(blobsDir, nextHash)?.toString("utf8") ?? "") : "";

    if (prevHash === nextHash) {
      files.push({
        path: rel,
        status: "unchanged",
        wordsAdded: 0,
        wordsRemoved: 0,
        ops: nextText ? [{ op: "equal", text: nextText }] : [],
      });
      continue;
    }

    const status = !prevHash ? "added" : !nextHash ? "removed" : "modified";
    const d = computeWordDiff(prevText, nextText);
    filesChanged += 1;
    if (!rel.startsWith(".galley/")) {
      wordsAdded += d.wordsAdded;
      wordsRemoved += d.wordsRemoved;
    }
    files.push({
      path: rel,
      status,
      wordsAdded: d.wordsAdded,
      wordsRemoved: d.wordsRemoved,
      ops: d.ops,
    });
  }

  return {
    fromId: fromRev?.id ?? null,
    toId: toRev.id,
    files,
    summary: { filesChanged, wordsAdded, wordsRemoved },
  };
}

export function restoreRevision(opts: RestoreRevisionOptions): {
  restoredFiles: string[];
  revision: HistoryRevision;
} {
  const rev = getRevision(opts.stateDir, opts.revId);
  if (!rev) {
    throw new Error(`Revision not found: ${opts.revId}`);
  }

  const { blobsDir } = resolveHistoryPaths(opts.stateDir);
  const resolvedRoot = resolve(opts.rootDir);
  const statePaths = resolveStatePaths(resolvedRoot, opts.stateDir);
  const filterSet = opts.files && opts.files.length > 0 ? new Set(opts.files) : null;
  const restoredFiles: string[] = [];

  for (const [rel, hash] of Object.entries(rev.files)) {
    if (filterSet && !filterSet.has(rel)) continue;
    if (rel === ".galley/annotations.json" && !opts.includeAnnotations) continue;

    const buf = readBlob(blobsDir, hash);
    if (!buf) continue;

    if (rel === ".galley/annotations.json") {
      try {
        const items = JSON.parse(buf.toString("utf8")) as Annotation[];
        if (Array.isArray(items)) {
          saveAnnotations(statePaths, items);
          restoredFiles.push(rel);
        }
      } catch {
        continue;
      }
      continue;
    }

    if (rel === ".galley/draft.json") {
      try {
        const draft = JSON.parse(buf.toString("utf8")) as DraftState;
        if (draft && typeof draft === "object") {
          saveDraft(statePaths, draft);
          restoredFiles.push(rel);
        }
      } catch {
        continue;
      }
      continue;
    }

    const targetPath = resolve(resolvedRoot, rel);
    if (targetPath !== resolvedRoot && !targetPath.startsWith(`${resolvedRoot}${sep}`)) {
      continue;
    }
    mkdirSync(dirname(targetPath), { recursive: true });
    atomicWrite(targetPath, buf.toString("utf8"));
    restoredFiles.push(rel);
  }

  if (
    !filterSet &&
    opts.includeAnnotations &&
    !(".galley/annotations.json" in rev.files) &&
    existsSync(statePaths.annotationsJson)
  ) {
    saveAnnotations(statePaths, []);
  }
  if (!filterSet && !(".galley/draft.json" in rev.files) && existsSync(statePaths.draftJson)) {
    const empty = loadDraft(statePaths);
    saveDraft(statePaths, {
      ...empty,
      updatedAt: Date.now(),
      meta: {},
      headings: {},
      sections: [],
      blocks: {},
      inserts: [],
      snapshotParagraphs: [],
    });
  }

  const label = rev.label
    ? `Restored "${rev.label}" (${rev.id})`
    : `Restored from ${rev.id}`;

  const { revision } = captureRevision({
    rootDir: opts.rootDir,
    stateDir: opts.stateDir,
    author: "human",
    trigger: "restore",
    label,
    restoredFrom: rev.id,
    force: true,
    pdfPath: opts.pdfPath,
  });

  return { restoredFiles, revision };
}

export function formatDiffMarkdown(diff: RevisionDiff): string {
  const lines: string[] = [
    `# Galley Version Diff (${diff.fromId ?? "empty"} -> ${diff.toId})`,
    "",
    `Summary: ${diff.summary.filesChanged} file(s) changed, +${diff.summary.wordsAdded} / -${diff.summary.wordsRemoved} words.`,
    "",
  ];

  const changed = diff.files.filter((f) => f.status !== "unchanged");
  if (changed.length === 0) {
    lines.push("_No textual differences._");
    return `${lines.join("\n")}\n`;
  }

  for (const f of changed) {
    lines.push(`## \`${f.path}\` (${f.status}, +${f.wordsAdded} / -${f.wordsRemoved})`, "");
    const rendered = f.ops
      .map((op) => {
        if (op.op === "insert") return `**{+${op.text}+}**`;
        if (op.op === "delete") return `~~${op.text}~~`;
        return op.text;
      })
      .join("");
    lines.push(rendered.trim(), "");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}
