import { createHash } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type {
  AddedSection,
  Annotation,
  BlockOp,
  DraftMeta,
  DraftState,
  HeadingEdit,
  InsertedParagraph,
  Proposal,
  TexPatch,
} from "./types.js";

export interface StatePaths {
  rootDir: string;
  baseDir: string;
  entry?: string;
  documentId?: string;
  stateDir: string;
  annotationsJson: string;
  annotationsMd: string;
  draftJson: string;
  draftMd: string;
}

export const REVIEW_MARKER = ".galley-document";
export const PRIVATE_INSTRUCTIONS = ["AGENTS.md", "CLAUDE.md"];

function entryId(root: string, entry: string) {
  return hashJson([root, entry.replace(/\.pdf$/i, ".tex")]);
}

export function documentId(root: string, entry: string, paths?: StatePaths) {
  const live = entryId(realpathSync(root), entry);
  if (!paths?.entry) return live;
  if (live !== entryId(realpathSync(paths.rootDir), paths.entry)) throw new Error("Open the matching project and entry.");
  return paths.documentId ?? live;
}

export function resolveStatePaths(articleDir: string, stateDirName = ".galley", entry?: string, bind: boolean | "adopt" = false): StatePaths {
  const rootDir = resolve(articleDir);
  const baseDir = resolve(rootDir, stateDirName);
  let stateDir = baseDir;
  let id: string | undefined;
  if (entry) {
    const root = realpathSync(rootDir);
    id = entryId(root, entry);
    const owner = join(baseDir, REVIEW_MARKER);
    if (bind) mkdirSync(baseDir, { recursive: true, mode: 0o700 });
    const base = existsSync(baseDir) ? realpathSync(baseDir) : baseDir;
    const local = base === root || base.startsWith(root + sep);
    if (!existsSync(owner)) {
      const legacy = ["annotations.json", "annotations.md", "draft.json", "draft.md", "proposals", "history", ".documents"];
      if (bind !== "adopt" && legacy.some(name => existsSync(join(baseDir, name)))) {
        const ambiguous = !local || readdirSync(root).some(name =>
          (name === "index.html" || /\.(tex|pdf)$/i.test(name)) && entryId(root, name) !== id);
        if (ambiguous) throw new Error("Unassigned review. Confirm the original document with galley serve <entry> --state-dir <dir> --adopt-review.");
      }
      if (bind) {
        try {
          writeFileSync(owner, local ? JSON.stringify({ id, root }) : id, { flag: "wx", mode: 0o600 });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        }
      }
    }
    if (existsSync(owner)) {
      const raw = readFileSync(owner, "utf8");
      const marker = raw.startsWith("{") ? JSON.parse(raw) : { id: raw };
      if (typeof marker.id !== "string" || !/^[a-f0-9]{64}$/.test(marker.id) ||
          (marker.root !== undefined && typeof marker.root !== "string")) throw new Error(`Invalid review identity in ${owner}`);
      // A local review moves with its project. Use the original path only as a hash input.
      if (local && marker.root) id = entryId(marker.root, entry);
      else if (local) {
        if (marker.id !== id && !readdirSync(root).some(name => entryId(root, name) === marker.id)) {
          throw new Error("Unrecognized local review. Start Galley once at its original location before moving this project.");
        }
        if (bind) atomicWrite(owner, JSON.stringify({ id: marker.id, root }));
      }
      if (marker.id !== id) stateDir = join(baseDir, ".documents", id);
    }
  }
  return {
    rootDir, baseDir, entry, documentId: id,
    stateDir,
    annotationsJson: join(stateDir, "annotations.json"),
    annotationsMd: join(stateDir, "annotations.md"),
    draftJson: join(stateDir, "draft.json"),
    draftMd: join(stateDir, "draft.md"),
  };
}

// Feedback and proposal files can have arbitrary names outside the state directory.
export function isReviewArtifact(path: string): boolean {
  const fd = openSync(path, "r");
  try {
    const prefix = Buffer.alloc(128);
    const size = readSync(fd, prefix, 0, prefix.length, 0);
    const start = prefix.toString("utf8", 0, size).trimStart();
    if (/^# Galley (?:Feedback Bundle|Review Annotations|Free-Form Draft Edits)(?:\r?\n|$)/.test(start) ||
        start.startsWith("# Galley Version Diff (") ||
        start.startsWith("Revise this proposed passage using the saved comments.")) return true;
    if (start.startsWith("### Annotations on ")) return /^- \*\*(?:¶\d+|Note)\*\* /m.test(readFileSync(fd, "utf8"));
    if (!start.startsWith("{") && !start.startsWith("[")) return false;
    const data: unknown = JSON.parse(readFileSync(fd, "utf8"));
    // Public quote collections can also contain id, quote and note.
    if (isAnnotationList(data)) return /(?:^|[/\\])(?:galley-)?annotations(?: \(\d+\))?\.json$/i.test(path) ||
      data.some(a => ("note" in a || "replacement" in a) &&
        (a.id.startsWith("ann-") || "targetKind" in a || "paraNum" in a || Array.isArray(a.region) || Array.isArray(a.rects)));
    if (!isRecord(data)) return false;
    const edit = (e: unknown) => isRecord(e) && typeof e.original === "string" && typeof e.replacement === "string";
    return (typeof data.title === "string" && typeof data.file === "string" && /\.(?:html?|tex|pdf)$/i.test(data.file) && edit(data)) ||
      (typeof data.summary === "string" && Array.isArray(data.edits) && data.edits.some(edit)) ||
      (typeof data.passage === "string" && Array.isArray(data.comments) && Array.isArray(data.notes)) ||
      (typeof data.toId === "string" && /^rev_\d+$/.test(data.toId) && "fromId" in data && Array.isArray(data.files)) ||
      (typeof data.headId === "string" && /^rev_\d+$/.test(data.headId) && Array.isArray(data.revisions)) ||
      (("snapshotParagraphs" in data || "texPatches" in data) && isDraftInput(data));
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  } finally {
    closeSync(fd);
  }
}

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

// A proposal can introduce new inputs that the last build never recorded.
export function latexFiles(dir: string, stateDir: string, skipPdf?: string, outDir?: string, onExcluded?: (path: string) => void) {
  return projectFiles(dir, new Set(["dist", stateDir, skipPdf ?? "", outDir ?? ""]), { latex: true, onExcluded });
}

export function* projectFiles(dir: string, skip: Set<string>, opts: { latex?: boolean; onExcluded?: (path: string) => void }): Generator<{ path: string; ctimeNs: bigint; size: bigint }> {
  for (const name of readdirSync(dir).sort()) {
    if (name.startsWith(".") || name === "node_modules" || PRIVATE_INSTRUCTIONS.includes(name) || skip.has(name)) continue;
    const path = join(dir, name);
    if (skip.has(path)) continue;
    const st = lstatSync(path, { bigint: true });
    if (st.isDirectory()) {
      if (!existsSync(join(path, REVIEW_MARKER))) yield* projectFiles(path, skip, opts);
    } else if (st.isFile() && !(opts.latex && SKIP_BUILD_EXTS.has(extname(name).toLowerCase()))) {
      if (isReviewArtifact(path)) opts.onExcluded?.(path);
      else yield { path, ctimeNs: st.ctimeNs, size: st.size };
    }
  }
}

export function findPrivateReview(dir: string, outputFiles?: Set<string>): string | undefined {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.name === ".galley" || entry.name === REVIEW_MARKER || PRIVATE_INSTRUCTIONS.includes(entry.name)) return path;
    if (entry.isDirectory()) {
      const found = findPrivateReview(path, outputFiles);
      if (found) return found;
    } else if (outputFiles && (!entry.isFile() || lstatSync(path).nlink > 1)) {
      throw new Error(`Output contains a linked or special file at ${path}. Use a fresh --out directory.`);
    } else if (entry.isFile() && isReviewArtifact(path)) return path;
    else outputFiles?.add(path);
  }
}

// Resolve existing parents even when the new export directory does not exist yet.
function physicalPath(path: string) {
  let parent = path;
  while (parent !== dirname(parent) && !existsSync(parent)) parent = dirname(parent);
  return join(realpathSync(parent), relative(parent, path));
}

export function resolveBakeState(sourceDir: string, outDir: string, stateDirName?: string, entry = "index.html") {
  const paths = resolveStatePaths(sourceDir, stateDirName, entry);
  const root = realpathSync(sourceDir);
  const output = physicalPath(outDir);
  const state = physicalPath(paths.baseDir);
  const nested = output.startsWith(join(root, sep)) || outDir.startsWith(join(sourceDir, sep));
  if (output === root || root.startsWith(join(output, sep)) || lstatSync(outDir, { throwIfNoEntry: false })?.isSymbolicLink() ||
      (nested && relative(root, output) !== relative(sourceDir, outDir))) {
    throw new Error("Output overlaps the source or uses a linked directory. Use a fresh --out directory.");
  }
  // Skipping the review directory on copy cannot remove a private copy from an older export.
  const outputFiles = new Set<string>();
  if (state === root || state === output || output.startsWith(join(state, sep)) || (state.startsWith(join(output, sep)) && existsSync(state)) ||
      findPrivateReview(outDir, outputFiles) ||
      (state.startsWith(join(root, sep)) && existsSync(join(outDir, relative(root, state))))) {
    throw new Error("Output overlaps or contains Galley review data. Use a separate --state-dir and a fresh --out directory.");
  }
  return { ...paths, outputFiles };
}

export function emptyDraft(): DraftState {
  return {
    version: 1,
    updatedAt: 0,
    meta: {},
    headings: {},
    sections: [],
    blocks: {},
    inserts: [],
    snapshotParagraphs: [],
  };
}

function readStateJson(filePath: string, markdownPath: string, fallback: unknown): unknown {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && !existsSync(markdownPath)) return fallback;
    if (error instanceof SyntaxError) throw new Error(`Invalid JSON in ${filePath}`);
    throw error;
  }
}

export function isAnnotationList(data: unknown): data is Annotation[] {
  if (!Array.isArray(data)) return false;
  const ids = new Set<string>();
  for (const item of data) {
    if (typeof item?.id !== "string" || !item.id.trim() || ids.has(item.id)) return false;
    if (item.resolved !== undefined && typeof item.resolved !== "boolean") return false;
    ids.add(item.id);
  }
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function isDraftInput(data: unknown): data is Partial<DraftState> {
  if (!isRecord(data)) return false;
  const keys = Object.keys(data);
  const fields = emptyDraft();
  if (keys.length && !keys.some((key) => Object.hasOwn(fields, key) || key === "texPatches")) return false;
  if (data.version !== undefined && typeof data.version !== "number") return false;
  if (data.updatedAt !== undefined && typeof data.updatedAt !== "number") return false;
  if (data.meta !== undefined && !isRecord(data.meta)) return false;
  if (data.snapshotParagraphs !== undefined && !Array.isArray(data.snapshotParagraphs)) return false;
  for (const key of ["headings", "blocks"]) {
    const value = data[key];
    if (value !== undefined && (!isRecord(value) || !Object.values(value).every(isRecord))) return false;
  }
  for (const key of ["sections", "inserts"]) {
    const value = data[key];
    if (value !== undefined && (!Array.isArray(value) || !value.every((item) => typeof item?.id === "string"))) return false;
  }
  const patches = data.texPatches;
  return patches === undefined || (Array.isArray(patches) && patches.every((p) =>
    typeof p?.id === "string" && typeof p.file === "string" &&
    Number.isInteger(p.startLine) && Number.isInteger(p.endLine) &&
    typeof p.original === "string" && typeof p.replacement === "string"
  ));
}

export function loadAnnotations(paths: StatePaths): Annotation[] {
  const data = readStateJson(paths.annotationsJson, paths.annotationsMd, []);
  if (!isAnnotationList(data)) {
    throw new Error(`Invalid annotations in ${paths.annotationsJson}. Expected unique IDs and optional boolean resolved flags.`);
  }
  return data;
}

export function loadDraft(paths: StatePaths): DraftState {
  const raw = readStateJson(paths.draftJson, paths.draftMd, {});
  if (!isDraftInput(raw)) throw new Error(`Invalid draft in ${paths.draftJson}`);
  return normalizeDraft(raw);
}

export function normalizeDraft(raw: Partial<DraftState> | null | undefined): DraftState {
  const src = raw && typeof raw === "object" ? raw : {};
  return {
    version: typeof src.version === "number" ? src.version : 1,
    updatedAt: Number(src.updatedAt ?? 0) || 0,
    meta: src.meta && typeof src.meta === "object" ? (src.meta as DraftMeta) : {},
    headings:
      src.headings && typeof src.headings === "object"
        ? (src.headings as Record<string, HeadingEdit>)
        : {},
    sections: Array.isArray(src.sections) ? (src.sections as AddedSection[]) : [],
    blocks:
      src.blocks && typeof src.blocks === "object"
        ? (src.blocks as Record<string, BlockOp>)
        : {},
    inserts: Array.isArray(src.inserts) ? (src.inserts as InsertedParagraph[]) : [],
    snapshotParagraphs: Array.isArray(src.snapshotParagraphs)
      ? src.snapshotParagraphs.map(String)
      : [],
    ...(Array.isArray(src.texPatches) ? { texPatches: src.texPatches as TexPatch[] } : {}),
  };
}

// Serialize the entire read-modify-write operation across CLI and studio processes.
export async function withReviewWrite<T>(paths: StatePaths, action: () => T | Promise<T>): Promise<T> {
  const lock = join(paths.stateDir, ".write-lock");
  const owner = join(lock, String(process.pid));
  const deadline = Date.now() + 10000;
  mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  for (;;) {
    try {
      mkdirSync(lock, { mode: 0o700 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (Date.now() >= deadline) throw new Error(`Review busy. Retry after the other writer finishes (${lock}).`);
    try {
      if (!lstatSync(lock).isDirectory()) throw new Error(`Invalid review lock at ${lock}`);
      const [pid] = readdirSync(lock);
      if (pid && /^[1-9]\d*$/.test(pid)) {
        try {
          process.kill(Number(pid), 0);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") {
            // The PID-specific name prevents a second waiter from unlocking a new owner.
            unlinkSync(join(lock, pid));
            rmdirSync(lock);
          }
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await delay(20);
  }
  try {
    writeFileSync(owner, "");
    return await action();
  } finally {
    if (existsSync(owner)) unlinkSync(owner);
    rmdirSync(lock);
  }
}

export function atomicWrite(filePath: string, content: string | Buffer): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  // A CLI update can run with a less restrictive umask than the studio.
  const previous = statSync(filePath, { throwIfNoEntry: false });
  writeFileSync(tmp, content, { mode: previous && (previous.mode & 0o777) });
  renameSync(tmp, filePath);
}

// Keep source files, review data and the final decision together on a failed write.
export function withRollback<T>(commit: (write: typeof atomicWrite) => T): T {
  const previous = new Map<string, Buffer | null>();
  try {
    return commit((file, data) => {
      const old = existsSync(file) ? readFileSync(file) : null;
      atomicWrite(file, data);
      if (!previous.has(file)) previous.set(file, old);
    });
  } catch (err) {
    const failures = [];
    for (const [file, old] of previous) {
      try {
        if (old) atomicWrite(file, old);
        else unlinkSync(file);
      } catch (cause) {
        failures.push(cause);
      }
    }
    if (failures.length) throw new AggregateError([err, ...failures], "Rollback incomplete. Check files before continuing.");
    throw err;
  }
}

export function sortAnnotations(items: Annotation[]): Annotation[] {
  return [...items].sort((a, b) => {
    const pa = Number(a.paraNum ?? 0) || 0;
    const pb = Number(b.paraNum ?? 0) || 0;
    if (pa !== pb) return pa - pb;
    const pga = Number(a.page ?? 0) || 0;
    const pgb = Number(b.page ?? 0) || 0;
    if (pga !== pgb) return pga - pgb;
    const ca = Number(a.createdAt ?? 0) || 0;
    const cb = Number(b.createdAt ?? 0) || 0;
    return ca - cb;
  });
}

export function mergeAnnotations(existing: Annotation[], incoming: Annotation[]): Annotation[] {
  const byId = new Map<string, Annotation>();
  for (const item of existing) {
    if (item && typeof item === "object" && item.id) {
      byId.set(String(item.id), item);
    }
  }
  for (const item of incoming) {
    if (item && typeof item === "object" && item.id) {
      byId.set(String(item.id), item);
    }
  }
  return sortAnnotations([...byId.values()]);
}

export function mergeDraft(existing: DraftState, incoming: Partial<DraftState>): DraftState {
  const inc = normalizeDraft(incoming);
  const secById = new Map<string, AddedSection>();
  for (const s of existing.sections) {
    if (s?.id) secById.set(String(s.id), s);
  }
  for (const s of inc.sections) {
    if (s?.id) secById.set(String(s.id), s);
  }

  const insById = new Map<string, InsertedParagraph>();
  for (const ins of existing.inserts) {
    if (ins?.id) insById.set(String(ins.id), ins);
  }
  for (const ins of inc.inserts) {
    if (ins?.id) insById.set(String(ins.id), ins);
  }

  const patchById = new Map<string, TexPatch>();
  for (const p of existing.texPatches ?? []) {
    if (p?.id) patchById.set(String(p.id), p);
  }
  for (const p of inc.texPatches ?? []) {
    if (p?.id) patchById.set(String(p.id), p);
  }

  return {
    version: 1,
    updatedAt: Math.max(existing.updatedAt, inc.updatedAt),
    meta: { ...existing.meta, ...inc.meta },
    headings: { ...existing.headings, ...inc.headings },
    sections: [...secById.values()],
    blocks: { ...existing.blocks, ...inc.blocks },
    inserts: [...insById.values()],
    snapshotParagraphs:
      inc.snapshotParagraphs.length > 0 ? inc.snapshotParagraphs : existing.snapshotParagraphs,
    ...(patchById.size > 0 ? { texPatches: [...patchById.values()] } : {}),
  };
}

export function inlineHtmlToMd(htmlStr: string | undefined): string {
  let s = String(htmlStr ?? "");
  if (!s) return "";
  s = s.replace(/<br\s*\/?>/gi, "\n");
  s = s.replace(/<a\s+[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, "[$2]($1)");
  s = s.replace(/<(?:strong|b)>([\s\S]*?)<\/(?:strong|b)>/gi, "**$1**");
  s = s.replace(/<(?:em|i)>([\s\S]*?)<\/(?:em|i)>/gi, "*$1*");
  s = s.replace(/<code>([\s\S]*?)<\/code>/gi, "`$1`");
  s = s.replace(/<(?:s|del|strike)>([\s\S]*?)<\/(?:s|del|strike)>/gi, "~~$1~~");
  s = s.replace(/<mark[^>]*>([\s\S]*?)<\/mark>/gi, "==$1==");
  s = s.replace(/<\/?(?:span|div|p)[^>]*>/gi, "");
  s = s
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&nbsp;", " ");
  return s.trim();
}

export function formatAnnotationsMarkdown(items: Annotation[]): string {
  const ordered = sortAnnotations(items);
  const lines: string[] = ["# Galley Review Annotations", ""];
  if (ordered.length === 0) {
    lines.push("_No open annotations._");
    return `${lines.join("\n")}\n`;
  }
  for (const item of ordered) {
    const pnum = item.paraNum ? Number(item.paraNum) : 0;
    const paraEnd = item.paraEnd ? Number(item.paraEnd) : 0;
    const pageNum = item.page ? Number(item.page) : 0;
    const pageEnd = item.pageEnd ? Number(item.pageEnd) : 0;
    const texRef =
      item.texFile && item.texLine
        ? ` · \`${String(item.texFile)}:${Number(item.texLine)}${item.texEndLine && Number(item.texEndLine) > Number(item.texLine) ? `-${Number(item.texEndLine)}` : ""}\``
        : "";
    const tag =
      pnum && paraEnd > pnum
        ? `**¶${pnum}–¶${paraEnd}**`
        : pnum
          ? `**¶${pnum}**`
          : pageNum && pageEnd > pageNum
            ? `**p.${pageNum}–p.${pageEnd}${texRef}**`
            : pageNum
              ? `**p.${pageNum}${texRef}**`
              : "**Selection**";
    const quote = String(item.quote ?? "").replace(/\s+/g, " ").trim();
    const note = String(item.note ?? "").trim();
    if (item.kind === "edit") {
      const repl = String(item.replacement ?? "").trim();
      lines.push(`- ${tag} (inline edit)`);
      lines.push(`  - Original: "${quote}"`);
      lines.push(`  - Replacement: "${repl}"`);
      if (note) lines.push(`  - Comment: ${note}`);
    } else if (item.kind === "region" && !quote) {
      const color = String(item.color ?? "teal");
      lines.push(`- ${tag} (${color}, region)`);
      if (note) lines.push(`  - Comment: ${note}`);
    } else {
      const color = String(item.color ?? "yellow");
      lines.push(`- ${tag} (${color}) > "${quote}"`);
      if (note) lines.push(`  - Comment: ${note}`);
    }
    lines.push(`  - ID: \`${item.id}\` · ${item.resolved ? "Resolved" : "Open"}`);
  }
  return `${lines.join("\n")}\n`;
}

export function formatDraftMarkdown(draft: DraftState): string {
  const lines: string[] = ["# Galley Free-Form Draft Edits", ""];
  const hasMeta = Object.keys(draft.meta).length > 0;
  const hasHeadings = Object.keys(draft.headings).length > 0;
  const hasSections = draft.sections.length > 0;
  const hasBlocks = Object.keys(draft.blocks).length > 0;
  const hasInserts = draft.inserts.length > 0;
  const hasTexPatches = Array.isArray(draft.texPatches) && draft.texPatches.length > 0;

  if (!hasMeta && !hasHeadings && !hasSections && !hasBlocks && !hasInserts && !hasTexPatches) {
    lines.push("_No free-form paragraph edits yet._");
    return `${lines.join("\n")}\n`;
  }

  if (hasMeta) {
    lines.push("## Edited Title & Subtitle", "");
    if (draft.meta.title || draft.meta.titleHtml) {
      const tMd = draft.meta.titleHtml
        ? inlineHtmlToMd(draft.meta.titleHtml)
        : String(draft.meta.title ?? "").trim();
      lines.push(`- **Title**: "${tMd}"`);
      if (draft.meta.originalTitle) {
        lines.push(`  - Original: "${String(draft.meta.originalTitle).trim()}"`);
      }
    }
    if (draft.meta.subtitle || draft.meta.subtitleHtml) {
      const sMd = draft.meta.subtitleHtml
        ? inlineHtmlToMd(draft.meta.subtitleHtml)
        : String(draft.meta.subtitle ?? "").trim();
      lines.push(`- **Subtitle**: "${sMd}"`);
      if (draft.meta.originalSubtitle) {
        lines.push(`  - Original: "${String(draft.meta.originalSubtitle).trim()}"`);
      }
    }
    lines.push("");
  }

  if (hasHeadings) {
    lines.push("## Edited Section Headings", "");
    for (const [hid, rec] of Object.entries(draft.headings)) {
      if (!rec || (!rec.text && !rec.html)) continue;
      const hMd = rec.html ? inlineHtmlToMd(rec.html) : String(rec.text ?? "").trim();
      lines.push(`- **#${hid}**: "${hMd}"`);
      if (rec.originalText) {
        lines.push(`  - Original: "${String(rec.originalText).trim()}"`);
      }
    }
    lines.push("");
  }

  if (hasSections) {
    lines.push("## Added Sections", "");
    for (const sec of draft.sections) {
      const stxt = sec.html ? inlineHtmlToMd(sec.html) : String(sec.text ?? "").trim();
      if (!stxt) continue;
      lines.push(`- **#${sec.id}** (\`${sec.position ?? "after"}\` \`${sec.anchorKey ?? ""}\`): "## ${stxt}"`);
    }
    lines.push("");
  }

  if (hasBlocks) {
    lines.push("## Changed & Merged Blocks", "");
    const sorted = Object.entries(draft.blocks).sort(([a], [b]) => {
      const na = Number(a.replace(/\D+/g, "")) || 0;
      const nb = Number(b.replace(/\D+/g, "")) || 0;
      return na - nb;
    });
    for (const [key, rec] of sorted) {
      if (!rec) continue;
      const tag = rec.paraNum ? `**¶${rec.paraNum}** (\`${key}\`)` : `\`${key}\``;
      const orig = String(rec.originalText ?? "").trim();
      if (rec.deleted) {
        lines.push(`- ${tag} **(deleted)**: "${orig}"`);
      } else if (rec.mergedInto) {
        lines.push(`- ${tag} **(merged into \`${rec.mergedInto}\`)**: "${orig}"`);
      } else {
        const paras = Array.isArray(rec.paragraphs)
          ? rec.paragraphs
          : [String(rec.text ?? "")];
        const htmlList = Array.isArray(rec.paragraphsHtml) ? rec.paragraphsHtml : null;
        lines.push(`- ${tag} **(edited -> ${paras.length} paragraph(s))**`);
        if (orig) lines.push(`  - Original: "${orig}"`);
        paras.forEach((ptxt, i) => {
          const rendered =
            htmlList && htmlList[i] ? inlineHtmlToMd(htmlList[i]) : String(ptxt).trim();
          lines.push(`  - New [${i + 1}]: "${rendered}"`);
        });
      }
    }
  }

  if (hasInserts) {
    lines.push("", "## Added Standalone Paragraphs", "");
    for (const ins of draft.inserts) {
      const ptxt = ins.html ? inlineHtmlToMd(ins.html) : String(ins.text ?? "").trim();
      if (!ptxt) continue;
      lines.push(`- Inserted \`${ins.position ?? "after"}\` \`${ins.anchorKey ?? ""}\`: "${ptxt}"`);
    }
  }

  if (hasTexPatches) {
    lines.push("", "## Queued LaTeX Source Patches", "");
    for (const patch of draft.texPatches ?? []) {
      lines.push(`- \`${patch.file}:${patch.startLine}-${patch.endLine}\` (\`${patch.id}\`)`);
      lines.push("  - Original:");
      lines.push("    ```tex", ...patch.original.split(/\r?\n/).map((l) => `    ${l}`), "    ```");
      lines.push("  - Replacement:");
      lines.push("    ```tex", ...patch.replacement.split(/\r?\n/).map((l) => `    ${l}`), "    ```");
    }
  }

  if (draft.snapshotParagraphs.length > 0) {
    lines.push("", "## Full Live Paragraph Stream", "");
    draft.snapshotParagraphs.forEach((ptxt, i) => {
      lines.push(`**¶${i + 1}** ${String(ptxt).trim()}`, "");
    });
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export function saveAnnotations(paths: StatePaths, items: Annotation[], write = atomicWrite): void {
  const ordered = sortAnnotations(items);
  write(paths.annotationsJson, `${JSON.stringify(ordered, null, 2)}\n`);
  write(paths.annotationsMd, formatAnnotationsMarkdown(ordered));
}

export function setAnnotationResolved(paths: StatePaths, id: string, resolved: boolean): Annotation[] | null {
  const items = loadAnnotations(paths);
  const item = items.find((a) => a.id === id);
  if (!item) return null;
  if (item.resolved !== resolved) {
    item.resolved = resolved;
    saveAnnotations(paths, items);
  } else {
    // A previous save may have committed JSON before the Markdown write failed.
    atomicWrite(paths.annotationsMd, formatAnnotationsMarkdown(items));
  }
  return items;
}

export function saveDraft(paths: StatePaths, draft: DraftState, write = atomicWrite): void {
  write(paths.draftJson, `${JSON.stringify(draft, null, 2)}\n`);
  write(paths.draftMd, formatDraftMarkdown(draft));
}

export function proposalPath(paths: StatePaths, id: string): string {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid proposal ID");
  return join(paths.stateDir, "proposals", id + ".json");
}

export function validateProposal(p: Partial<Proposal>): asserts p is Proposal {
  const strings = (xs: unknown) => Array.isArray(xs) && xs.every(x => typeof x === "string" && x.trim());
  if (!p || typeof p.id !== "string" || typeof p.file !== "string" || !/\.(?:tex|html?|pdf)$/i.test(p.file) ||
      typeof p.title !== "string" || !p.title.trim() || typeof p.original !== "string" || !p.original.trim() ||
      typeof p.replacement !== "string" || p.original === p.replacement ||
      !strings(p.annotationIds) || !strings(p.comments) || typeof p.noteHash !== "string" ||
      [p.documentId, p.approvalHash].some(value => value !== undefined && (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value))) ||
      !p.status || !["pending", "approved", "accepted", "rejected", "superseded"].includes(p.status) || !Number.isFinite(p.createdAt) ||
      (p.previousId !== undefined && (typeof p.previousId !== "string" || p.previousId === p.id)) ||
      (p.summary !== undefined && typeof p.summary !== "string") ||
      (p.version !== undefined && (!Number.isSafeInteger(p.version) || p.version < 1)) ||
      (p.page !== undefined && (!Number.isSafeInteger(p.page) || p.page < 1))) {
    throw new Error("Invalid proposal. Provide a title, file, exact original and distinct replacement.");
  }
}

export function loadProposals(paths: StatePaths): Proposal[] {
  const dir = join(paths.stateDir, "proposals");
  if (!existsSync(dir)) return [];
  const items = readdirSync(dir).filter(f => f.endsWith(".json")).map(file => {
    const p: Partial<Proposal> = JSON.parse(readFileSync(join(dir, file), "utf8"));
    validateProposal(p);
    if (proposalPath(paths, p.id) !== join(dir, file)) throw new Error("Proposal ID mismatch");
    return p;
  }).sort((a, b) => b.createdAt - a.createdAt);
  // One atomic write adds a version, leaving the old draft and its comments intact.
  const previous = new Set(items.map(p => p.previousId));
  for (const item of items) if (previous.has(item.id)) item.status = "superseded";
  return items.filter(p => !paths.documentId || !p.documentId || p.documentId === paths.documentId);
}

export function findProposal(paths: StatePaths, id: unknown): Proposal {
  const p = loadProposals(paths).find(item => item.id === id);
  if (!p) throw new Error("Unknown proposal");
  return p;
}

export function hashJson(value: unknown) {
  return hashSource(JSON.stringify(value));
}

export function sourcePath(root: string, file: string, paths: StatePaths) {
  if (file.split(/[/\\]/).some(part => !part || part.startsWith(".") || part === "node_modules" || part === "dist")) {
    throw new Error("Expected a project-relative source file");
  }
  const base = realpathSync(root);
  const path = resolve(base, file);
  if (!path.startsWith(base + sep) || path.startsWith(paths.baseDir + sep) ||
      realpathSync(path) !== path || !statSync(path).isFile()) {
    throw new Error("Invalid or linked proposal source");
  }
  return path;
}

export function hashSource(source: string | Buffer) {
  return createHash("sha256").update(source).digest("hex");
}

export function noteHash(notes: Annotation[]) {
  return hashJson(notes.map(({ resolved, ...content }) => content));
}

export function notesChanged(p: Proposal, linked: Annotation[]) {
  return linked.length !== p.annotationIds.length || (noteHash(linked) !== p.noteHash && hashJson(linked) !== p.noteHash);
}

export function approvalHash(p: Proposal, sourceHash: string, engine?: string) {
  const context = /\.tex$/i.test(p.file) ? hashJson([sourceHash, engine]) : sourceHash;
  return hashJson([p.documentId, context, p.id, p.file, p.original, p.replacement, p.annotationIds, p.noteHash]);
}

export function htmlEdits({ meta, headings, blocks, inserts, sections }: DraftState) {
  if (Object.keys(meta).length || Object.keys(headings).length || Object.keys(blocks).length || inserts.length || sections.length) {
    return { meta, headings, blocks, inserts, sections };
  }
}

export function reviewSourceHash(file: string, paths: StatePaths, hashes = new Map<string, string>(), draft?: DraftState) {
  const digest = (name: string) => {
    if (!hashes.has(name)) {
      const path = sourcePath(paths.rootDir, name, paths);
      hashes.set(name, /\.pdf$/i.test(path) ? String(statSync(path, { bigint: true }).ctimeNs) : hashSource(readFileSync(path)));
    }
    return hashes.get(name)!;
  };
  let target = digest(file);
  if (/\.tex$/i.test(file)) {
    const entry = (paths.entry ?? file).replace(/\.pdf$/i, ".tex");
    const context = "\0" + entry;
    if (!hashes.has(context)) {
      const pdf = join(paths.rootDir, entry.replace(/\.tex$/i, ".pdf"));
      const inputs = Array.from(latexFiles(paths.rootDir, paths.baseDir, pdf), ({ path, size, ctimeNs }) => {
        const name = relative(paths.rootDir, path);
        return [name, size > 1024n * 1024n ? String(ctimeNs) : digest(name)];
      });
      hashes.set(context, hashJson([realpathSync(paths.rootDir), entry, inputs, (draft ?? loadDraft(paths)).texPatches ?? []]));
    }
    return hashJson([target, hashes.get(context)]);
  }
  if (file === "index.html") {
    const edits = htmlEdits(draft ?? loadDraft(paths));
    if (edits) target = hashJson([target, edits]);
  }
  // Preserve existing approvals at their original location, never in a moved copy.
  const live = paths.entry && documentId(paths.rootDir, paths.entry);
  return live && live !== paths.documentId ? hashJson([live, target]) : target;
}

function proposalNotes(p: Proposal, notes: Annotation[]) {
  return p.annotationIds.flatMap(id => notes.find(a => a.id === id) ?? []);
}

export function proposalReview(p: Proposal, notes: Annotation[], paths: StatePaths, hashes = new Map<string, string>(), engine?: string) {
  const linked = proposalNotes(p, notes);
  const tex = /\.tex$/i.test(p.file);
  const draft = tex && (p.status === "pending" || p.status === "approved") ? loadDraft(paths) : undefined;
  let sourceHash;
  if (p.status !== "accepted" && p.status !== "rejected") {
    try {
      sourceHash = reviewSourceHash(p.file, paths, hashes, draft);
    } catch (err) {
      // A removed file must not prevent the author rejecting its stale proposal.
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  const changedNotes = (p.status === "pending" || p.status === "approved") && notesChanged(p, linked);
  const stale = changedNotes || Boolean(p.status === "approved" && p.documentId && p.approvalHash &&
    (!sourceHash || p.approvalHash !== approvalHash(p, sourceHash, engine)));
  const queued = [...new Set(draft?.texPatches?.map(patch => patch.file))];
  // Revision requests edit text and can be handed to an agent with no TeX installation.
  const revisionHash = hashJson([p, linked, sourceHash]);
  const reviewHash = tex && engine ? hashJson([revisionHash, engine]) : revisionHash;
  return { linked, sourceHash, stale, changedNotes, queued, reviewHash, revisionHash, engine: tex ? engine : undefined };
}

export function formatFeedbackBundle(paths: StatePaths, includeResolved = false): string {
  const anns = loadAnnotations(paths);
  const draft = loadDraft(paths);
  const hasAnnotations = existsSync(paths.annotationsJson);
  const hasDraft = existsSync(paths.draftJson);
  const proposals = loadProposals(paths);
  if (!hasAnnotations && !hasDraft && !proposals.length) {
    throw new Error(`No annotations.json or draft.json in ${paths.stateDir}. Check --state-dir or save feedback in the studio first.`);
  }
  const hashes = new Map<string, string>();
  const visible = proposals.filter(p => includeResolved || p.status === "pending" || p.status === "approved" ||
    (p.status === "rejected" && p.comments.length && anns.some(a => !a.resolved && p.annotationIds.includes(a.id))));
  return [
    "# Galley Feedback Bundle",
    ...(paths.stateDir !== paths.baseDir ? [`Review files under --state-dir: \`${relative(paths.baseDir, paths.stateDir)}\``] : []),
    "",
    hasAnnotations
      ? formatAnnotationsMarkdown(includeResolved ? anns : anns.filter((a) => !a.resolved)).trim()
      : "_No annotations.json file._",
    "",
    "---",
    "",
    hasDraft ? formatDraftMarkdown(draft).trim() : "_No draft.json file._",
    ...(visible.length ? ["", "# Editorial proposals", ...visible.flatMap(p => [
        `- ${p.title} (${p.status}) · v${p.version ?? 1} · ${p.file} · ID: \`${p.id}\` · Notes: ${p.annotationIds.join(", ") || "none"}`,
        ...((p.status === "pending" || p.status === "approved") && notesChanged(p, proposalNotes(p, anns))
          ? ["  - Linked notes changed or were removed. Submit a new proposal using the current notes."]
          : p.status === "pending" && p.comments.length ? [`  - reviewHash: \`${proposalReview(p, anns, paths, hashes).revisionHash}\``] : []),
        ...(p.summary ? ["  - " + p.summary] : []),
        ...p.comments.map(c => "  - Comment: " + c),
      ])] : []),
    "",
  ].join("\n");
}
