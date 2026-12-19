import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { latestRecording, localTexInputs } from "./latex/synctex.js";
import {
  atomicWrite,
  emptyDraft,
  isAnnotationList,
  isDraftInput,
  loadAnnotations,
  loadDraft,
  normalizeDraft,
  REVIEW_MARKER,
  resolveStatePaths,
  saveAnnotations,
  saveDraft,
  withRollback,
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
  entry?: string;
  texInputs?: string[];
  author: HistoryAuthor;
  trigger: HistoryTrigger;
  label?: string;
  restoredFrom?: string;
  restoredFiles?: string[];
  force?: boolean;
  pdfPath?: string;
  pdfLimit?: number;
}

export interface RestoreRevisionOptions {
  rootDir: string;
  stateDir: string;
  entry?: string;
  revId: string;
  includeAnnotations?: boolean;
  files?: string[];
  pdfPath?: string;
}

const TEX_EXTS = new Set([".tex", ".ltx", ".bib", ".bst", ".sty", ".cls", ".def", ".tikz", ".cfg", ".clo"]);
const TRACKED_TEXT_EXTS = new Set([".html", ".htm", ".md", ...TEX_EXTS]);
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

function readBlob(blobsDir: string, hash: string): Buffer {
  const clean = hash.replace(/^sha256:/, "");
  const blobPath = join(blobsDir, `${clean}.gz`);
  try {
    const buf = gunzipSync(readFileSync(blobPath));
    if (sha256Hex(buf) === clean) return buf;
  } catch (cause) {
    throw new Error(`Missing or damaged history blob: ${blobPath}`, { cause });
  }
  throw new Error(`History blob checksum mismatch: ${blobPath}`);
}

export function loadHistoryIndex(stateDir: string): HistoryIndex {
  const { indexPath, blobsDir } = resolveHistoryPaths(stateDir);
  if (!existsSync(indexPath)) {
    if (existsSync(blobsDir) && readdirSync(blobsDir).length) {
      throw new Error("Missing history index: " + indexPath + ". Repair it before saving or restoring.");
    }
    return { version: 1, headId: null, revisions: [] };
  }
  try {
    const index = JSON.parse(readFileSync(indexPath, "utf8")) as HistoryIndex;
    if (index.version !== 1 || !Array.isArray(index.revisions)) throw new Error("Unknown format");
    const ids = new Set<string>();
    const validHash = (h: unknown) => typeof h === "string" && /^(sha256:)?[a-f0-9]{64}$/.test(h);
    for (const rev of index.revisions) {
      if (!/^rev_\d+$/.test(rev.id) || ids.has(rev.id) || !rev.summary ||
          !rev.files || typeof rev.files !== "object" || Array.isArray(rev.files) ||
          !Object.values(rev.files).every(validHash) || (rev.pdfBlob !== undefined && !validHash(rev.pdfBlob)) ||
          (rev.texInputs !== undefined && (!Array.isArray(rev.texInputs) || !rev.texInputs.every(isTexSource)))) {
        throw new Error("Invalid revision");
      }
      ids.add(rev.id);
    }
    index.headId ??= index.revisions.at(-1)?.id ?? null;
    if (index.headId !== null && !ids.has(index.headId)) throw new Error("Invalid head");
    return index;
  } catch (cause) {
    throw new Error(`Invalid history index: ${indexPath}. Repair it before saving or restoring.`, { cause });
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
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (!existsSync(join(full, REVIEW_MARKER))) walk(full);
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

function prunePdfBlobs(index: HistoryIndex, pdfLimit: number): Set<string> {
  const keepHashes = new Set<string>();
  const unused = new Set<string>();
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

  const pruneCount = Math.max(0, nonNamedPdfRevs.length - pdfLimit);
  for (const rev of nonNamedPdfRevs.slice(pruneCount)) {
    if (rev.pdfBlob) keepHashes.add(rev.pdfBlob);
  }
  for (const rev of nonNamedPdfRevs.slice(0, pruneCount)) {
    const oldHash = rev.pdfBlob;
    delete rev.pdfBlob;
    if (oldHash && !keepHashes.has(oldHash)) unused.add(oldHash);
  }
  return unused;
}

const TEX_INPUT = /\\(?:input|include|subfile|import|subimport|includefrom|inputfrom)\b\s*\{[^}]*\}(?:\s*\{[^}]*\})?|\\input\s+\S+/g;

function snapshotTexInputs(opts: CaptureRevisionOptions, tracked: Map<string, Buffer>, head: HistoryRevision | null) {
  if (opts.texInputs) return opts.texInputs;
  const entry = opts.entry?.replace(/\.pdf$/i, ".tex");
  if (!entry || !/\.tex$/i.test(entry) || !tracked.has(entry)) return;
  try {
    const record = latestRecording(join(opts.rootDir, entry.slice(0, -4)), true);
    if (record) {
      const built = lstatSync(record).mtimeMs;
      const inputs = localTexInputs(opts.rootDir, entry);
      if (inputs.every(file => (lstatSync(join(opts.rootDir, file), { throwIfNoEntry: false })?.mtimeMs ?? 0) <= built)) return inputs;
    }
  } catch {
    // A missing or unreadable build record must not prevent a review from opening.
  }
  // A recent restore or unbuilt edit can leave the recorder pointing at another chapter.
  // Reuse the previous list only while the input declarations still match.
  if (!head?.texInputs?.includes(entry)) return;
  const { blobsDir } = resolveHistoryPaths(opts.stateDir);
  const declarations = (buf: Buffer) => buf.toString().match(TEX_INPUT)?.join("\n");
  for (const file of head.texInputs) {
    const buf = tracked.get(file);
    const hash = head.files[file];
    if (!buf || !hash || (sha256Hex(buf) !== hash && declarations(buf) !== declarations(readBlob(blobsDir, hash)))) return;
  }
  return head.texInputs;
}

export function captureRevision(opts: CaptureRevisionOptions): {
  revision: HistoryRevision;
  created: boolean;
} {
  const { blobsDir } = resolveHistoryPaths(opts.stateDir);
  const index = loadHistoryIndex(opts.stateDir);
  const paths = resolveStatePaths(opts.rootDir, opts.stateDir);
  const annotationsCount = loadAnnotations(paths).length;
  loadDraft(paths); // Refuse to back up a draft that cannot be restored.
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

  const texInputs = snapshotTexInputs(opts, tracked, head);
  const unchanged =
    head !== null &&
    filesEqual(head.files, files) &&
    (!texInputs || head.texInputs?.join("\n") === texInputs.join("\n")) &&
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
    const prevText = prevHash ? readBlob(blobsDir, prevHash).toString("utf8") : "";
    const nextText = nextHash ? readBlob(blobsDir, nextHash).toString("utf8") : "";
    const d = computeWordDiff(prevText, nextText);
    wordsAdded += d.wordsAdded;
    wordsRemoved += d.wordsRemoved;
  }

  const revision: HistoryRevision = {
    id: nextRevisionId(index.revisions),
    parentId: head?.id ?? null,
    timestamp: Date.now(),
    author: opts.author,
    trigger: opts.trigger,
    ...(opts.label ? { label: opts.label } : {}),
    ...(opts.restoredFrom ? { restoredFrom: opts.restoredFrom, restoredFiles: opts.restoredFiles } : {}),
    summary: {
      filesChanged,
      wordsAdded,
      wordsRemoved,
      annotationsCount,
    },
    files,
    ...(texInputs ? { texInputs } : {}),
    ...(pdfBlob ? { pdfBlob } : {}),
  };

  index.revisions.push(revision);
  index.headId = revision.id;
  const unused = prunePdfBlobs(index, opts.pdfLimit ?? DEFAULT_PDF_HISTORY_LIMIT);
  saveHistoryIndex(opts.stateDir, index);
  // The previous index still needs these PDFs until its replacement is on disk.
  for (const hash of unused) {
    try {
      rmSync(join(blobsDir, hash + ".gz"), { force: true });
    } catch (error) {
      console.warn("Could not remove unused history PDF:", error);
    }
  }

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
  return readBlob(blobsDir, hash).toString("utf8");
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
    const prevText = prevHash ? readBlob(blobsDir, prevHash).toString("utf8") : "";
    const nextText = nextHash ? readBlob(blobsDir, nextHash).toString("utf8") : "";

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

function isTexSource(file: string) {
  return typeof file === "string" && TEX_EXTS.has(extname(file).toLowerCase()) &&
    !file.split(/[/\\]/).some(part => !part || part.startsWith(".") || SKIP_DIRS.has(part));
}

// A snapshot may contain every document. Only the revision's own build knows its inputs.
export function restorableFiles(rootDir: string, entry = "index.html", revision?: HistoryRevision): string[] {
  const sources = entry === "index.html" ? [entry, "index.md"]
    : /\.tex$/i.test(entry) ? revision?.texInputs ?? [entry] : [];
  if (entry === "index.html" && !lstatSync(join(rootDir, "data"), { throwIfNoEntry: false })?.isSymbolicLink()) {
    sources.push("data/claim_ledger.json");
  }
  return sources.length ? [...sources, ".galley/draft.json", ".galley/annotations.json"] : [];
}

export function restoreRevision(opts: RestoreRevisionOptions): {
  restoredFiles: string[];
  revision: HistoryRevision;
} {
  const { rootDir, stateDir } = opts;
  const entry = opts.entry ?? opts.pdfPath ?? "index.html";
  if (/\.pdf$/i.test(entry)) throw new Error("PDF reviews are read-only. Open the source to restore a version.");
  const rev = getRevision(stateDir, opts.revId);
  if (!rev) throw new Error(`Revision not found: ${opts.revId}`);
  const allowed = new Set(restorableFiles(rootDir, entry, rev));
  if (!opts.includeAnnotations) allowed.delete(".galley/annotations.json");
  if (!allowed.has(entry) || (opts.files && (!opts.files.length ||
      opts.files.some(file => !allowed.has(file) || !Object.hasOwn(rev.files, file))))) {
    throw new RangeError("Select restorable files from this document and revision.");
  }

  const { blobsDir } = resolveHistoryPaths(stateDir);
  const paths = resolveStatePaths(rootDir, stateDir);
  const sources = new Map<string, Buffer>();
  let annotations: Annotation[] | undefined;
  let draft: DraftState | undefined;
  const restoredFiles: string[] = [];

  // Validate every selected file before overwriting any source or review data.
  for (const rel of opts.files ?? allowed) {
    const hash = rev.files[rel];
    if (!hash && (rel === entry || rev.texInputs?.includes(rel))) {
      throw new Error(`Missing ${rel} in ${rev.id}. Use --file to restore individual files.`);
    }
    const buf = hash && readBlob(blobsDir, hash);
    if (rel === ".galley/annotations.json") {
      if (!buf && !existsSync(paths.annotationsJson)) continue;
      const items = buf ? JSON.parse(buf.toString("utf8")) : [];
      if (!isAnnotationList(items)) throw new Error(`Invalid annotations in ${rev.id}`);
      annotations = items;
    } else if (rel === ".galley/draft.json") {
      if (!buf && !existsSync(paths.draftJson)) continue;
      const raw = buf ? JSON.parse(buf.toString("utf8")) : { ...emptyDraft(), updatedAt: Date.now() };
      if (!isDraftInput(raw)) throw new Error(`Invalid draft in ${rev.id}`);
      draft = normalizeDraft(raw);
    } else {
      if (!buf) continue;
      if (!opts.files && rel === entry && /\.tex$/i.test(entry) &&
          !rev.texInputs?.some(file => file !== entry && /\.(tex|ltx)$/i.test(file)) && buf.toString().match(TEX_INPUT)) {
        throw new Error("This revision lacks recorded LaTeX inputs. Use --file to restore individual files.");
      }
      let path = resolve(rootDir);
      for (const part of rel.split(/[/\\]/)) {
        path = join(path, part);
        if (!part || part.startsWith(".") || lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
          throw new Error(`Cannot restore linked or invalid path: ${rel}`);
        }
      }
      sources.set(path, buf);
    }
    restoredFiles.push(rel);
  }

  // The active PDF predates the restore. The studio recompiles only after this returns.
  const before = captureRevision({ rootDir, stateDir, entry, author: "human", trigger: "autosave", pdfPath: opts.pdfPath });
  for (const rel of restoredFiles) {
    const hash = before.revision.files[rel];
    if (hash) readBlob(blobsDir, hash);
    else if (!rel.startsWith(".galley/") && existsSync(join(rootDir, rel))) {
      throw new Error("Cannot back up " + rel + " before restoring.");
    }
  }
  return withRollback(write => {
    for (const [path, buf] of sources) write(path, buf);
    if (annotations) saveAnnotations(paths, annotations, write);
    if (draft) saveDraft(paths, draft, write);

    const label = rev.label ? `Restored "${rev.label}" (${rev.id})` : `Restored from ${rev.id}`;
    const { revision } = captureRevision({
      rootDir, stateDir, entry, texInputs: opts.files ? undefined : rev.texInputs,
      author: "human",
      trigger: "restore",
      label,
      restoredFrom: rev.id,
      restoredFiles,
      force: true,
    });
    return { restoredFiles, revision };
  });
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
