import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  AddedSection,
  Annotation,
  BlockOp,
  DraftMeta,
  DraftState,
  HeadingEdit,
  InsertedParagraph,
  TexPatch,
} from "./types.js";

export interface StatePaths {
  stateDir: string;
  annotationsJson: string;
  annotationsMd: string;
  draftJson: string;
  draftMd: string;
}

export function resolveStatePaths(articleDir: string, stateDirName = ".galley"): StatePaths {
  const stateDir = stateDirName.startsWith("/") ? stateDirName : join(articleDir, stateDirName);
  return {
    stateDir,
    annotationsJson: join(stateDir, "annotations.json"),
    annotationsMd: join(stateDir, "annotations.md"),
    draftJson: join(stateDir, "draft.json"),
    draftMd: join(stateDir, "draft.md"),
  };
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
    throw new Error(`Invalid annotations in ${paths.annotationsJson}. Expected unique IDs.`);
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

export function atomicWrite(filePath: string, content: string | Buffer): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  // A CLI update can run with a less restrictive umask than the studio.
  const previous = statSync(filePath, { throwIfNoEntry: false });
  writeFileSync(tmp, content, { mode: previous && (previous.mode & 0o777) });
  renameSync(tmp, filePath);
}

// Restore the previous file contents if any write fails.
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
    lines.push("_No annotations yet._");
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

export function saveDraft(paths: StatePaths, draft: DraftState, write = atomicWrite): void {
  write(paths.draftJson, `${JSON.stringify(draft, null, 2)}\n`);
  write(paths.draftMd, formatDraftMarkdown(draft));
}

export function formatFeedbackBundle(paths: StatePaths): string {
  const anns = loadAnnotations(paths);
  const draft = loadDraft(paths);
  return [
    "# Galley Feedback Bundle",
    "",
    formatAnnotationsMarkdown(anns).trim(),
    "",
    "---",
    "",
    formatDraftMarkdown(draft).trim(),
    "",
  ].join("\n");
}
