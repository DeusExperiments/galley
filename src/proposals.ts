import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, join, resolve, sep } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { parseHTML } from "linkedom";
import { articleElements, bakeArticle, bakeHtmlWithDraft } from "./bake.js";
import { copyCleanLatexTree } from "./latex/bake.js";
import { compileLatex, detectLatexEntry, detectTexEngine, parseLatexLog } from "./latex/compiler.js";
import { verifyLatex } from "./latex/verify.js";
import {
  approvalHash, atomicWrite, emptyDraft, findProposal, noteHash, notesChanged, loadAnnotations, loadDraft, proposalPath, proposalReview, saveAnnotations,
  documentId, hashSource, htmlEdits, resolveStatePaths, reviewSourceHash, sourcePath, validateProposal, withRollback, type StatePaths,
} from "./state.js";
import type { Annotation, Proposal, VerifyReport } from "./types.js";
import { checkDuplicatesAndParity, verifyArticle } from "./verify.js";

function uniqueIndex(source: string, original: string) {
  const i = source.indexOf(original);
  if (i < 0 || source.lastIndexOf(original) !== i) {
    throw new Error("Source changed or ambiguous. Submit a new proposal with a unique original passage.");
  }
  return i;
}

function replaceOnce(source: string, original: string, replacement: string) {
  const i = uniqueIndex(source, original);
  return source.slice(0, i) + replacement + source.slice(i + original.length);
}

function linkedNotes(notes: Annotation[], ids: string[], approved = false) {
  return ids.map(id => {
    const note = notes.find(a => a.id === id);
    if (!note) throw new Error(`Missing linked note: ${id}`);
    if (note.resolved && !approved) throw new Error(`Reopen the linked note first: ${id}`);
    return note;
  });
}

function checkNotes(notes: Annotation[], p: Proposal) {
  const linked = linkedNotes(notes, p.annotationIds, p.status === "approved");
  if (notesChanged(p, linked)) throw new Error("Linked feedback changed. Submit a new proposal using the current notes.");
  return linked;
}

function checkSource(root: string, paths: StatePaths, p: Proposal) {
  const path = sourcePath(root, p.file, paths);
  if (!/\.pdf$/i.test(p.file)) uniqueIndex(readFileSync(path, "utf8"), p.original);
}

export function checkProposal(root: string, paths: StatePaths, p: Proposal) {
  checkSource(root, paths, p);
  return checkNotes(loadAnnotations(paths), p);
}

export function submitProposal(root: string, paths: StatePaths, data: Partial<Proposal> & { edits?: unknown; reviewHash?: unknown }, entry?: string) {
  const save = (p: Proposal) => {
    if (paths.entry && resolveStatePaths(root, paths.baseDir, paths.entry, true).stateDir !== paths.stateDir) {
      throw new Error("Review directory changed. Retry with the matching entry.");
    }
    mkdirSync(join(paths.stateDir, "proposals"), { recursive: true, mode: 0o700 });
    atomicWrite(proposalPath(paths, p.id), JSON.stringify(p, null, 2));
    return p;
  };
  if (data.previousId !== undefined) {
    const previous = findProposal(paths, data.previousId);
    if (previous.status !== "pending") throw new Error("Only a pending proposal can be revised.");
    const notes = loadAnnotations(paths);
    if ((previous.comments.length || data.reviewHash !== undefined) && data.reviewHash !== proposalReview(previous, notes, paths).reviewHash) {
      throw new Error("Review changed or missing reviewHash. Read the latest feedback before revising.");
    }
    checkSource(root, paths, previous);
    checkNotes(notes, previous);
    if (typeof data.summary !== "string" || !data.summary.trim() || !Array.isArray(data.edits) || !data.edits.length) {
      throw new Error("A revision needs a summary and edits to the proposed text.");
    }
    if (!previous.replacement && data.edits.length !== 1) throw new Error("A deletion needs exactly one replacement.");
    const edits = data.edits.map(edit => {
      if (typeof edit?.original !== "string" || typeof edit.replacement !== "string") {
        throw new Error("Each edit needs an exact passage and replacement.");
      }
      const start = uniqueIndex(previous.replacement, edit.original);
      return { start, end: start + edit.original.length, text: edit.replacement };
    }).sort((a, b) => b.start - a.start);
    let replacement = previous.replacement;
    let boundary = replacement.length;
    for (const { start, end, text } of edits) {
      if (end > boundary) throw new Error("Revision edits overlap.");
      replacement = replacement.slice(0, start) + text + replacement.slice(end);
      boundary = start;
    }
    if (replacement === previous.replacement) throw new Error("The revision did not change the proposal.");
    const revision: Proposal = {
      ...previous, id: randomUUID(), createdAt: Date.now(), previousId: previous.id,
      version: (previous.version ?? 1) + 1, summary: data.summary, replacement, comments: [],
    };
    validateProposal(revision);
    return save(revision);
  }
  const { title, file, original, replacement, page, annotationIds = [] } = data;
  const p: Partial<Proposal> = {
    id: randomUUID(), title, file, original, replacement, page, annotationIds,
    noteHash: "", status: "pending", comments: [], createdAt: Date.now(),
  };
  validateProposal(p);
  checkSource(root, paths, p);
  entry ??= /\.tex$/i.test(p.file) ? detectLatexEntry(root, true)?.texEntry : /\.pdf$/i.test(p.file) ? p.file : "index.html";
  if (!entry || !matchesEntry(p, entry, root)) throw new Error("Specify the matching document entry when proposing a change.");
  p.documentId = documentId(root, entry, paths);
  const notes = loadAnnotations(paths);
  p.noteHash = noteHash(linkedNotes(notes, p.annotationIds));
  p.page ??= notes.find(a => p.annotationIds.includes(a.id))?.page ?? undefined;
  validateProposal(p);
  return save(p);
}

export interface ReviewProject {
  rootDir: string;
  paths: StatePaths;
  entry: string;
  texEntry: string | null;
  engine?: string;
  canApply: boolean;
}

export function matchesEntry(p: Proposal, entry: string, root: string) {
  if (/\.html?$/i.test(p.file)) return entry === "index.html";
  if (entry === "index.html") return false;
  if (/\.pdf$/i.test(p.file)) return p.file === entry.replace(/\.tex$/i, ".pdf");
  return /\.tex$/i.test(entry) || existsSync(join(root, entry.replace(/\.pdf$/i, ".tex")));
}

function requireVerified(report: VerifyReport) {
  if (!report.ok) {
    const issues = report.checks.flatMap(c => [...c.errors, ...c.warnings]);
    throw new Error("Verification failed. " + issues.slice(0, 5).join("\n"));
  }
}

async function typeset(project: ReviewProject, file: string, edited: string, applying: boolean) {
  const { rootDir, texEntry, paths, engine } = project;
  if (!texEntry || texEntry.startsWith("-")) throw new Error("Open the LaTeX project to preview this proposal.");
  sourcePath(rootDir, texEntry, paths);
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "galley-proposal-")));
  try {
    const copied = new Map<string, bigint>();
    const stem = texEntry.replace(/\.tex$/i, "");
    copyCleanLatexTree(rootDir, dir, paths.baseDir, copied, join(dir, stem + ".pdf"));
    writeFileSync(join(dir, file), edited);
    const result = await compileLatex({ rootDir: dir, texEntry, engine, preview: true });
    if (!result.ok || !result.pdfPath) throw new Error(result.errorSummary || "LaTeX build failed");
    if (engine && result.engine !== engine) throw new Error("The reviewed TeX engine is unavailable. Reopen the review.");
    const log = result.logPath ? readFileSync(result.logPath, "utf8") : "";
    const diagnostics = parseLatexLog(log);
    const errors = [...diagnostics.errors, ...diagnostics.missingCitations];
    if (errors.length) throw new Error(errors.slice(0, 5).join("\n"));
    const pdf = readFileSync(result.pdfPath);
    const files = new Map<string, Buffer | string>();
    const recorder = join(dir, stem + ".fls");
    const fls = existsSync(recorder) ? readFileSync(recorder, "utf8") : "";
    const compressed = result.synctexPath?.endsWith(".gz");
    let sync = "";
    if (result.synctexPath && (applying || !fls)) {
      const bytes = readFileSync(result.synctexPath);
      sync = (compressed ? gunzipSync(bytes) : bytes).toString("utf8");
    }
    // Tectonic records inputs in SyncTeX instead of a .fls file.
    const inputs = new Set(Array.from((fls || sync).matchAll(/^(?:INPUT |Input:\d+:)(.+)$/gm), m => resolve(dir, m[1])));
    if (!inputs.has(join(dir, file))) throw new Error(`${file} was not used to build ${texEntry}.`);
    if (applying) {
      if (!result.synctexPath || !sync) throw new Error("The preview build did not produce SyncTeX data.");
      requireVerified(verifyLatex({ projectDir: dir, texEntry, strict: true }));
      // TeX records absolute input paths, including the temporary build directory.
      const rebase = (text: string) => text.replaceAll(dir + sep, () => rootDir + sep);
      const mapped = rebase(sync);
      files.set(join(rootDir, basename(result.synctexPath)), compressed ? gzipSync(mapped) : mapped);
      files.set(join(rootDir, stem + ".pdf"), pdf);
      if (log) files.set(join(rootDir, stem + ".log"), rebase(log));
    }
    // TeX reads the generated .bbl. Only latexmk records the bibliography sources.
    const db = join(dir, stem + ".fdb_latexmk");
    if (existsSync(db)) {
      for (const m of readFileSync(db, "utf8").matchAll(/^  "(.+\.(?:bib|bst))" /gmi)) inputs.add(resolve(dir, m[1]));
    }
    // Only files in the preview tree are covered by the source fingerprint.
    const external = [...inputs].filter(input => !input.startsWith(dir + sep));
    if (external.length) {
      const roots = ["$TEXMFDIST", "$TEXMFSYSVAR", "$TEXMFSYSCONFIG"].join(delimiter);
      const system = spawnSync("kpsewhich", ["-expand-path=" + roots], { encoding: "utf8", timeout: 4000 })
        .stdout?.trim().split(delimiter).filter(Boolean).map(path => resolve(path) + sep) ?? [];
      const outside = external.find(input => !system.some(root => input.startsWith(root)));
      if (outside) throw new Error("Move external input " + basename(outside) + " into the project before reviewing this proposal.");
    }
    for (const input of inputs) {
      if (!copied.has(input)) continue;
      const name = input.slice(dir.length + 1);
      if (statSync(join(rootDir, name), { bigint: true, throwIfNoEntry: false })?.ctimeNs !== copied.get(input)) {
        throw new Error(`Source changed during build: ${name}. Refresh and try again.`);
      }
    }
    return { preview: pdf, files };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function prepareProposal(project: ReviewProject, p: Proposal, mode: "original" | "preview" | "accept", reviewedHash?: string) {
  const { rootDir, paths, texEntry } = project;
  if (p.status === "accepted" || p.status === "rejected" || (p.status === "superseded" && mode === "accept")) {
    throw new Error("This proposal is already closed.");
  }
  const tex = /\.tex$/i.test(p.file);
  if (tex !== Boolean(texEntry) || /\.pdf$/i.test(p.file)) throw new Error("Open the matching source project.");
  const path = sourcePath(rootDir, p.file, paths);
  const source = readFileSync(path, "utf8");
  const draft = loadDraft(paths);
  const sourceHash = reviewSourceHash(p.file, paths, new Map([[p.file, hashSource(source)]]), draft);
  if (reviewedHash !== undefined && sourceHash !== reviewedHash) throw new Error("Source changed. Review the latest version.");
  if (mode === "accept" && p.status === "approved" && p.approvalHash !== approvalHash(p, sourceHash, project.engine)) {
    throw new Error("The approved proposal or source changed, or a different compiler is selected. Review again with the same engine.");
  }
  const edited = replaceOnce(source, p.original, p.replacement);
  if (tex) {
    if (draft.texPatches?.some(patch => patch.file === p.file)) {
      throw new Error("Reconcile queued LaTeX edits in this file first.");
    }
    return { path, source, sourceHash, edited, draft, ...await typeset(project, p.file, edited, mode === "accept") };
  }
  const original = mode === "original";
  let preview = original ? source : edited;
  if (p.file === "index.html" && htmlEdits(draft)) {
    const before = bakeHtmlWithDraft(source, draft).html;
    const after = bakeHtmlWithDraft(edited, draft).html;
    const matches = (from: string, to: string) => before.includes(from) &&
      before.indexOf(from) === before.lastIndexOf(from) && before.replace(from, () => to) === after;
    if (!matches(p.original, p.replacement) &&
        !matches(parseHTML(p.original).document.toString(), parseHTML(p.replacement).document.toString())) {
      throw new Error("The proposal conflicts with direct draft edits. Reconcile the draft first.");
    }
    preview = original ? before : after;
  }
  return { path, source, sourceHash, edited, draft, preview, files: new Map<string, Buffer | string>() };
}

// Update only the changed lines in a companion Markdown file, preserving hand edits elsewhere.
function syncMarkdown(root: string, source: string, edited: string, files: Map<string, Buffer | string>) {
  const path = join(root, "index.md");
  const original = bakeHtmlWithDraft(source, emptyDraft()).markdown;
  const proposed = bakeHtmlWithDraft(edited, emptyDraft()).markdown;
  if (original === proposed) {
    const text = (html: string) => articleElements(parseHTML(html).document).root.textContent?.replace(/\s+/g, " ").trim();
    if (text(source) !== text(edited)) throw new Error("Changed article text is missing from the Markdown export.");
    return;
  }
  if (!existsSync(path)) return;
  const raw = readFileSync(path, "utf8");
  if (raw === original) {
    files.set(path, proposed);
    return;
  }
  const before = original.split("\n");
  const after = proposed.split("\n");
  while (before.length > 1 && after.length > 1 && before[0] === after[0]) {
    before.shift();
    after.shift();
  }
  while (before.length > 1 && after.length > 1 && before.at(-1) === after.at(-1)) {
    before.pop();
    after.pop();
  }
  if (!before.join("\n").trim()) throw new Error("Cannot match this insertion in index.md. Sync it first.");
  const matched = replaceOnce("\n" + raw + "\n", "\n" + before.join("\n") + "\n", "\n" + after.join("\n") + "\n");
  files.set(path, matched.slice(1, -1));
}

export async function decideProposal(project: ReviewProject, p: Proposal, action: unknown, comment: unknown, reviewedHash?: string) {
  const { paths, rootDir } = project;
  const entry = project.entry ?? project.texEntry ?? "index.html";
  const identity = documentId(rootDir, entry, paths);
  if (!matchesEntry(p, entry, rootDir) || (p.documentId && p.documentId !== identity)) {
    throw new Error("Open the project and entry used to review this proposal.");
  }
  const record = proposalPath(paths, p.id);
  if (/\.tex$/i.test(p.file) && !project.engine) project = { ...project, engine: detectTexEngine() ?? undefined };
  if (action === "unapprove" && p.status === "approved") {
    p.status = "pending";
    delete p.approvalHash;
    atomicWrite(record, JSON.stringify(p, null, 2));
    return;
  }
  if (action === "apply" || action === "renew") {
    if (p.status !== "approved") throw new Error("Approval required. Refresh and review this version again.");
  } else if (p.status !== "pending") {
    throw new Error("This proposal is no longer pending. Refresh and try again.");
  }
  if (action === "approve" || action === "renew") {
    if (action === "renew" && p.approvalHash && p.documentId) throw new Error("This version already has a recorded approval.");
    if (/\.tex$/i.test(p.file)) reviewedHash = (await prepareProposal(project, p, "preview", reviewedHash)).sourceHash;
    const sourceHash = reviewSourceHash(p.file, paths);
    if (reviewedHash !== undefined && sourceHash !== reviewedHash) throw new Error("Source changed. Review the latest version.");
    if (action === "renew") {
      checkSource(rootDir, paths, p);
      // Renew only after the author reviews the current passage and linked notes.
      p.noteHash = noteHash(linkedNotes(loadAnnotations(paths), p.annotationIds, true));
    } else {
      p.noteHash = noteHash(checkProposal(rootDir, paths, p));
    }
    p.documentId = identity;
    p.approvalHash = approvalHash(p, sourceHash, project.engine);
    p.status = "approved";
    atomicWrite(record, JSON.stringify(p, null, 2));
    return;
  }
  if (action === "comment" || action === "reject") {
    if (action === "comment" || comment) {
      if (typeof comment !== "string" || !comment.trim()) throw new Error("Provide a comment.");
      p.comments.push(comment.trim());
    }
    if (action === "reject") p.status = "rejected";
    atomicWrite(record, JSON.stringify(p, null, 2));
    return;
  }
  if ((action !== "apply" && action !== "approve-and-apply") || !project.canApply || /\.pdf$/i.test(p.file)) {
    throw new Error("Apply requires an explicit action in an editable source project.");
  }
  if (action === "apply" && (!p.approvalHash || !p.documentId)) throw new Error("Review this version and renew approval in Galley.");
  checkNotes(loadAnnotations(paths), p);
  const { path, source, sourceHash, edited, files, draft } = await prepareProposal(project, p, "accept", reviewedHash);
  if (/\.html?$/i.test(p.file)) {
    const index = p.file === "index.html";
    const outDir = mkdtempSync(join(tmpdir(), "galley-proposal-"));
    try {
      bakeArticle({ articleDir: rootDir, stateDir: paths.baseDir, outDir, sourceHtml: index ? edited : undefined });
      if (!index) writeFileSync(join(outDir, p.file), edited);
      requireVerified(verifyArticle({ articleDir: outDir, strict: true }));
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
    if (index) {
      syncMarkdown(rootDir, source, edited, files);
      const markdown = files.get(join(rootDir, "index.md"));
      if (typeof markdown === "string") {
        const check = checkDuplicatesAndParity(edited, markdown);
        if (!check.ok) throw new Error("Verification failed. " + check.errors.join("\n"));
      }
    }
  }
  if (JSON.stringify(findProposal(paths, p.id)) !== JSON.stringify(p)) throw new Error("Proposal changed during build.");
  if (JSON.stringify(loadDraft(paths)) !== JSON.stringify(draft)) throw new Error("Draft changed during build.");
  if (reviewSourceHash(p.file, paths) !== sourceHash) throw new Error("Source changed during build. Refresh and try again.");
  const notes = loadAnnotations(paths);
  const linked = checkNotes(notes, p);
  files.set(path, edited);
  p.status = "accepted";
  withRollback(write => {
    for (const [file, data] of files) {
      if (existsSync(file) && realpathSync(file) !== resolve(file)) throw new Error("Cannot replace linked files.");
      write(file, data);
    }
    if (linked.some(note => !note.resolved)) {
      for (const note of linked) note.resolved = true;
      saveAnnotations(paths, notes, write);
    }
    write(record, JSON.stringify(p, null, 2));
  });
}
