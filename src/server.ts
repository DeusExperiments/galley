import { existsSync, readdirSync, readFileSync, statSync, watch, type FSWatcher } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { basename, dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  captureRevision,
  computeWordDiff,
  diffRevisions,
  formatDiffMarkdown,
  getRevision,
  isTrackedTextRelPath,
  labelRevision,
  listRevisions,
  readRevisionFile,
  restorableFiles,
  restoreRevision,
} from "./history.js";
import { requestRevision } from "./agent.js";
import { checkProposal, decideProposal, matchesEntry, prepareProposal, submitProposal } from "./proposals.js";
import {
  applyTexWindowEdit,
  compileLatex,
  detectLatexEntry,
  detectTexEngine,
  readTexWindow,
} from "./latex/compiler.js";
import {
  findSyncTexForPdf,
  forwardSearch,
  inverseSearch,
  latestRecording,
  localTexInputs,
  parseSyncTexFile,
  type SyncTexDocument,
} from "./latex/synctex.js";
import {
  isAnnotationList,
  findProposal,
  hashJson,
  hashSource,
  isDraftInput,
  loadAnnotations,
  loadDraft,
  loadProposals,
  mergeAnnotations,
  mergeDraft,
  normalizeDraft,
  proposalReview,
  resolveStatePaths,
  saveAnnotations,
  saveDraft,
  setAnnotationResolved,
  sortAnnotations,
  withReviewWrite,
} from "./state.js";

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const ALLOWED_ORIGIN_RE = /^(?:null|https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?)$/;

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".pdf": "application/pdf",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

export interface ServeOptions {
  articleDir: string;
  agent?: string;
  host?: string;
  port?: number;
  stateDir?: string;
  adoptReview?: boolean;
  injectStudio?: boolean;
  enableHistory?: boolean;
  watchExternal?: boolean;
  pdfFile?: string;
  texFile?: string;
  texEngine?: string;
  mode?: "auto" | "html" | "pdf" | "latex";
  quiet?: boolean;
}

export interface RunningServer {
  server: Server;
  url: string;
  host: string;
  port: number;
  close: () => Promise<void>;
}

function getClientAssetDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, "client");
}

function getPdfJsRoot(): string | null {
  try {
    const req = createRequire(import.meta.url);
    return dirname(req.resolve("pdfjs-dist/package.json"));
  } catch {
    return null;
  }
}

export function resolveReviewProject(opts: ServeOptions, bind = false) {
  if (opts.pdfFile && opts.texFile) throw new Error("Choose one PDF or LaTeX entry.");
  const explicit = opts.texFile ?? opts.pdfFile;
  const local = explicit && resolve(opts.articleDir, explicit);
  const target = local && existsSync(local) ? local : resolve(explicit ?? opts.articleDir);
  const file = statSync(target).isFile();
  const rootDir = file ? dirname(target) : target;
  const mode = opts.mode ?? "auto";
  let entry = file ? basename(target) : "index.html";
  if (!file && mode !== "html") {
    const tex = mode !== "pdf" && detectLatexEntry(rootDir, mode === "latex");
    if (tex) entry = tex.texEntry;
    else if (mode === "latex") throw new Error("Choose a LaTeX entry file.");
    else if (mode === "pdf" || !existsSync(join(rootDir, entry))) {
      const pdfs = readdirSync(rootDir).filter(f => /\.pdf$/i.test(f));
      if (pdfs.length === 1) entry = pdfs[0];
      else if (mode === "pdf" || pdfs.length > 1) throw new Error("Choose a PDF file explicitly.");
    }
  }
  const kind: "latex" | "pdf" | "html" = /\.tex$/i.test(entry) ? "latex" : /\.pdf$/i.test(entry) ? "pdf" : "html";
  if ((explicit && !file) || (kind === "html" && entry !== "index.html") ||
      (opts.texFile && kind !== "latex") || (opts.pdfFile && kind !== "pdf") || (mode !== "auto" && mode !== kind)) {
    throw new Error("Choose an HTML article directory, a PDF or a LaTeX entry matching the requested mode.");
  }
  if (bind && opts.adoptReview && !existsSync(join(rootDir, entry))) throw new Error("Choose an existing document to adopt this review.");
  const paths = resolveStatePaths(rootDir, opts.stateDir, entry, bind && opts.adoptReview ? "adopt" : bind);
  const pdfPath = kind === "html" ? null : join(rootDir, entry.replace(/\.tex$/i, ".pdf"));
  const texEntry = kind === "html" ? null : entry.replace(/\.pdf$/i, ".tex");
  return { mode: kind, rootDir, entry, pdfPath, texEntry, paths, canApply: kind !== "pdf", engine: opts.texEngine };
}

function sendPdfWithRange(req: IncomingMessage, res: ServerResponse, pdfPath: string, headOnly: boolean): void {
  if (!existsSync(pdfPath)) {
    sendText(res, 404, "PDF file not found");
    return;
  }
  const buf = readFileSync(pdfPath);
  const total = buf.length;
  const range = req.headers.range;
  if (range && range.startsWith("bytes=")) {
    const [startStr, endStr] = range.slice(6).split("-");
    const start = startStr ? Number(startStr) : 0;
    const end = endStr ? Math.min(Number(endStr), total - 1) : total - 1;
    if (Number.isNaN(start) || Number.isNaN(end) || start > end || start < 0 || end >= total) {
      res.writeHead(416, { "Content-Range": `bytes */${total}` });
      res.end();
      return;
    }
    const chunk = buf.subarray(start, end + 1);
    res.writeHead(206, {
      "Content-Type": "application/pdf",
      "Accept-Ranges": "bytes",
      "Content-Range": `bytes ${start}-${end}/${total}`,
      "Content-Length": String(chunk.length),
      "Cache-Control": "no-cache, no-store, must-revalidate",
    });
    res.end(headOnly ? undefined : chunk);
    return;
  }
  res.writeHead(200, {
    "Content-Type": "application/pdf",
    "Accept-Ranges": "bytes",
    "Content-Length": String(total),
    "Cache-Control": "no-cache, no-store, must-revalidate",
  });
  res.end(headOnly ? undefined : buf);
}

function corsHeaders(req: IncomingMessage): Record<string, string> {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGIN_RE.test(origin)) {
    return {
      "Access-Control-Allow-Origin": origin,
      Vary: "Origin",
      "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    };
  }
  return {};
}

function sendJson(req: IncomingMessage, res: ServerResponse, code: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": String(body.length),
    ...corsHeaders(req),
  });
  res.end(body);
}

function sendText(res: ServerResponse, code: number, text: string): void {
  const body = Buffer.from(text, "utf8");
  res.writeHead(code, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": String(body.length),
  });
  res.end(body);
}

async function readJsonBody(req: IncomingMessage): Promise<{ ok: true; data: unknown } | { ok: false; code: number; error: string }> {
  const origin = req.headers.origin;
  if (origin && !ALLOWED_ORIGIN_RE.test(origin)) {
    return { ok: false, code: 403, error: "Disallowed origin" };
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      return { ok: false, code: 413, error: "Payload too large" };
    }
    chunks.push(buf);
  }
  try {
    return { ok: true, data: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
  } catch {
    return { ok: false, code: 400, error: "Invalid JSON" };
  }
}

export function injectStudioAssets(html: string, projectId = "", stateDir?: string): string {
  let out = html;
  const assets = ["studio", "history", "proposals"];
  if (!out.includes("/__galley/studio.css")) {
    const styles = assets.map(name => `<link rel="stylesheet" href="/__galley/${name}.css" data-galley-injected="1">`).join("\n  ");
    out = /<\/head>/i.test(out)
      ? out.replace(/<\/head>/i, `  ${styles}\n</head>`)
      : `${styles}\n${out}`;
  }
  if (!out.includes("/__galley/studio.js")) {
    let identity = /^[a-f0-9]{64}$/.test(projectId) ? ` data-galley-project="${projectId}"` : "";
    if (stateDir) {
      // CLI and API restores also invalidate the browser's cached copy on the next load.
      const { revisions } = listRevisions(stateDir);
      for (const field of ["annotations", "draft"]) {
        const restored = revisions.find(r => r.restoredFiles?.includes(`.galley/${field}.json`));
        if (restored) identity += ` data-${field}-restore="${Number(restored.timestamp)}"`;
      }
    }
    const scripts = assets.map(name => `<script src="/__galley/${name}.js" defer data-galley-injected="1"${name === "studio" ? identity : ""}></script>`).join("\n  ");
    out = /<\/body>/i.test(out)
      ? out.replace(/<\/body>/i, `  ${scripts}\n</body>`)
      : `${out}\n${scripts}`;
  }
  return out;
}

export async function startServer(opts: ServeOptions): Promise<RunningServer> {
  const review = resolveReviewProject(opts, true);
  if (review.texEntry && existsSync(join(review.rootDir, review.texEntry))) {
    review.engine = detectTexEngine(review.engine) ?? undefined;
  }
  const { rootDir, paths: statePaths, mode: serverMode } = review;
  const isPdfLike = serverMode === "pdf" || serverMode === "latex";
  const texEntry = serverMode === "latex" ? review.texEntry : null;
  let activePdfPath = review.pdfPath;
  const host = opts.host ?? "127.0.0.1";
  const command = opts.agent?.includes(sep) ? resolve(opts.agent) : opts.agent;
  const agent = host === "127.0.0.1" || host === "localhost" ? command : undefined;
  let revising = false;
  const port = opts.port ?? 8766;
  const injectStudio = opts.injectStudio ?? true;
  const enableHistory = opts.enableHistory ?? true;
  const watchExternal = opts.watchExternal ?? true;
  const projectId = hashJson([rootDir, resolve(statePaths.stateDir), ...(isPdfLike ? [serverMode, activePdfPath] : [])]);
  const clientDir = getClientAssetDir();
  const pdfJsRoot = getPdfJsRoot();
  const sseClients = new Set<ServerResponse>();
  let compileInFlight: Promise<Awaited<ReturnType<typeof compileLatex>>> | null = null;
  const fileVersion = (file: string | null) => file && statSync(file, { bigint: true, throwIfNoEntry: false })?.ctimeNs.toString();
  let failedBuild: { stamp: string | null | undefined; error: string } | undefined;
  let cachedPdf: { stamp: string; hash: string } | undefined;

  const broadcastLatexCompiled = (res: Awaited<ReturnType<typeof compileLatex>>) => {
    const payload = `event: compiled\ndata: ${JSON.stringify({
      ok: res.ok,
      engine: res.engine,
      durationMs: res.durationMs,
      hasSyncTex: Boolean(res.synctexPath),
      errorSummary: res.errorSummary,
      warningsCount: res.warnings.length,
    })}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(payload);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  const triggerLatexCompile = async (restoring = false) => {
    if (serverMode !== "latex" || !texEntry) {
      throw new Error("Not in LaTeX mode");
    }
    if (compileInFlight) return compileInFlight;
    compileInFlight = (async () => {
      suppressWatchUntil = Date.now() + 1800;
      const res = await compileLatex({ rootDir, texEntry, engine: opts.texEngine });
      if (res.pdfPath) activePdfPath = res.pdfPath;
      if (restoring && res.engine === "none") {
        res.ok = false;
        res.errorSummary = "No TeX engine installed.";
      }
      if (!res.ok && restoring) res.errorSummary = "Source restored. PDF rebuild failed. " + res.errorSummary;
      failedBuild = res.ok ? undefined : { stamp: fileVersion(activePdfPath), error: res.errorSummary || "LaTeX build failed" };
      broadcastLatexCompiled(res);
      return res;
    })();
    try {
      return await compileInFlight;
    } finally {
      compileInFlight = null;
    }
  };

  let cachedSyncTexPath: string | null = null;
  let cachedSyncTexMtime = -1;
  let cachedSyncTexDoc: SyncTexDocument | null = null;

  const getSyncTexDoc = (): SyncTexDocument | null => {
    if (!activePdfPath) return null;
    const stPath = findSyncTexForPdf(activePdfPath);
    if (!stPath || !existsSync(stPath)) {
      cachedSyncTexPath = null;
      cachedSyncTexMtime = -1;
      cachedSyncTexDoc = null;
      return null;
    }
    const mtime = statSync(stPath).mtimeMs;
    if (stPath !== cachedSyncTexPath || mtime !== cachedSyncTexMtime) {
      cachedSyncTexPath = stPath;
      cachedSyncTexMtime = mtime;
      cachedSyncTexDoc = parseSyncTexFile(stPath, rootDir);
    }
    return cachedSyncTexDoc;
  };

  let writeQueue: Promise<void> = Promise.resolve();
  const enqueue = <T>(fn: () => T | Promise<T>): Promise<T> => {
    const next = writeQueue.then(fn, fn);
    writeQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
  const enqueueWrite = <T>(fn: () => T | Promise<T>) => enqueue(() => withReviewWrite(statePaths, fn));

  let closed = false;
  let suppressWatchUntil = 0;
  let humanAutosaveTimer: ReturnType<typeof setTimeout> | null = null;
  let externalEditTimer: ReturnType<typeof setTimeout> | null = null;
  let fsWatcher: FSWatcher | null = null;

  const scheduleHumanAutosave = () => {
    if (!enableHistory || closed) return;
    if (humanAutosaveTimer) clearTimeout(humanAutosaveTimer);
    humanAutosaveTimer = setTimeout(() => {
      humanAutosaveTimer = null;
      if (closed) return;
      void enqueueWrite(() =>
        captureRevision({
          entry: review.entry, rootDir,
          stateDir: statePaths.stateDir,
          author: "human",
          trigger: "autosave",
        }),
      );
    }, 1200);
    humanAutosaveTimer.unref?.();
  };

  if (serverMode === "latex" && texEntry) {
    const built = activePdfPath && statSync(activePdfPath, { throwIfNoEntry: false })?.mtimeMs;
    let needsBuild = true;
    if (built && latestRecording(join(rootDir, texEntry.slice(0, -4)), true)) {
      try {
        needsBuild = localTexInputs(rootDir, texEntry).some(file => {
          const source = statSync(join(rootDir, file), { throwIfNoEntry: false });
          return !source || source.mtimeMs > built;
        });
      } catch {
        // A damaged recorder needs a fresh build.
      }
    }
    if (needsBuild) await enqueueWrite(() => triggerLatexCompile());
  }

  if (enableHistory) {
    await enqueueWrite(() => captureRevision({
      entry: review.entry, rootDir,
      stateDir: statePaths.stateDir,
      author: "system",
      trigger: "initial",
      pdfPath: activePdfPath ?? undefined,
    }));
  }

  if (enableHistory && watchExternal && existsSync(rootDir)) {
    try {
      fsWatcher = watch(rootDir, { recursive: true }, (_ev, filename) => {
        if (closed || !filename) return;
        if (Date.now() < suppressWatchUntil) return;
        const norm = String(filename).replaceAll("\\", "/");
        if (norm.startsWith(".") || norm.includes("/.") || norm.startsWith("dist/") || norm.startsWith("node_modules/")) {
          return;
        }
        if (!isTrackedTextRelPath(norm) || resolve(rootDir, norm).startsWith(statePaths.baseDir + sep)) return;
        if (externalEditTimer) clearTimeout(externalEditTimer);
        externalEditTimer = setTimeout(() => {
          externalEditTimer = null;
          if (closed || Date.now() < suppressWatchUntil) return;
          void enqueueWrite(async () => {
            if (serverMode === "latex" && texEntry) {
              await triggerLatexCompile();
            }
            captureRevision({
              entry: review.entry, rootDir,
              stateDir: statePaths.stateDir,
              author: "agent",
              trigger: "external-edit",
              pdfPath: activePdfPath ?? undefined,
            });
          });
        }, 450);
        externalEditTimer.unref?.();
      });
      fsWatcher.on("error", () => {});
    } catch {
      fsWatcher = null;
    }
  }

  const handleRequest = async (req: IncomingMessage, res: ServerResponse) => {
    const method = (req.method ?? "GET").toUpperCase();
    const rawUrl = req.url ?? "/";
    const cleanPath = decodeURIComponent(rawUrl.split("?", 1)[0] || "/");
    // EventSource cannot send custom headers.
    const project = req.headers["x-galley-project"] ??
      (cleanPath === "/api/latex/events" ? new URLSearchParams(rawUrl.split("?")[1]).get("project") : null);
    if (project != null && project !== projectId) {
      return sendText(res, 409, "The active Galley project changed. Reload before editing.");
    }

    if (method === "OPTIONS") {
      if (
        cleanPath === "/api/annotations" ||
        cleanPath === "/api/draft" ||
        cleanPath === "/api/health" ||
        cleanPath.startsWith("/api/history") ||
        cleanPath.startsWith("/api/latex") ||
        cleanPath.startsWith("/api/synctex")
      ) {
        res.writeHead(204, corsHeaders(req));
        res.end();
        return;
      }
      sendText(res, 404, "Not Found");
      return;
    }

    if (cleanPath === "/api/health" && method === "GET") {
      sendJson(req, res, 200, {
        ok: true,
        tool: "galley",
        mode: serverMode,
        articleDir: rootDir,
        entry: review.entry,
        stateDir: statePaths.baseDir,
      });
      return;
    }

    if (isPdfLike && cleanPath === "/api/pdf/info" && method === "GET") {
      const stamp = fileVersion(activePdfPath);
      const buildError = failedBuild && failedBuild.stamp === stamp ? failedBuild.error : undefined;
      // Rehash only after a file change. A touch or byte-identical copy keeps its highlights.
      if (activePdfPath && stamp && stamp !== cachedPdf?.stamp && !compileInFlight && !buildError) {
        cachedPdf = { stamp, hash: hashSource(readFileSync(activePdfPath)) };
      }
      sendJson(req, res, 200, {
        mode: serverMode,
        title: texEntry ?? (activePdfPath ? basename(activePdfPath) : "PDF Proof"),
        pdfName: activePdfPath ? basename(activePdfPath) : null,
        pdfVersion: !compileInFlight && !buildError && stamp ? cachedPdf?.hash : undefined,
        pdfTimestamp: stamp,
        buildError,
        notesVersion: fileVersion(statePaths.annotationsJson),
        hasSyncTex: !compileInFlight && !buildError && Boolean(getSyncTexDoc()),
        texEntry,
      });
      return;
    }

    if (isPdfLike && cleanPath === "/api/synctex/inverse" && method === "GET") {
      const stDoc = getSyncTexDoc();
      if (!stDoc) {
        sendJson(req, res, 200, { location: null });
        return;
      }
      const qs = new URLSearchParams(rawUrl.includes("?") ? rawUrl.split("?", 2)[1] : "");
      const page = Number(qs.get("page") ?? "0");
      const x = Number(qs.get("x") ?? "0");
      const y = Number(qs.get("y") ?? "0");
      if (!Number.isFinite(page) || page <= 0 || !Number.isFinite(x) || !Number.isFinite(y)) {
        sendText(res, 400, "Invalid synctex coordinates");
        return;
      }
      sendJson(req, res, 200, { location: inverseSearch(stDoc, page, x, y) });
      return;
    }

    if (isPdfLike && cleanPath === "/api/synctex/forward" && method === "GET") {
      const stDoc = getSyncTexDoc();
      if (!stDoc) {
        sendJson(req, res, 200, { box: null });
        return;
      }
      const qs = new URLSearchParams(rawUrl.includes("?") ? rawUrl.split("?", 2)[1] : "");
      const file = qs.get("file") ?? "";
      const line = Number(qs.get("line") ?? "0");
      if (!file || !Number.isFinite(line) || line <= 0) {
        sendText(res, 400, "Invalid synctex file/line");
        return;
      }
      sendJson(req, res, 200, { box: forwardSearch(stDoc, file, line) });
      return;
    }

    if (serverMode === "latex" && cleanPath === "/api/latex/events" && method === "GET") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      });
      res.write(": connected\n\n");
      sseClients.add(res);
      req.on("close", () => {
        sseClients.delete(res);
      });
      return;
    }

    if (serverMode === "latex" && cleanPath === "/api/latex/compile" && method === "POST") {
      const result = await enqueueWrite(() => triggerLatexCompile());
      sendJson(req, res, 200, result);
      return;
    }

    if (serverMode === "latex" && cleanPath === "/api/latex/source") {
      if (method === "GET") {
        const qs = new URLSearchParams(rawUrl.includes("?") ? rawUrl.split("?", 2)[1] : "");
        const file = qs.get("file") ?? "";
        const line = Number(qs.get("line") ?? "1");
        const radius = Number(qs.get("radius") ?? "5");
        if (!file || !Number.isFinite(line)) {
          sendText(res, 400, "Missing file or line");
          return;
        }
        try {
          sendJson(req, res, 200, readTexWindow(rootDir, file, line, radius));
        } catch (err) {
          sendText(res, 400, (err as Error).message);
        }
        return;
      }
      if (method === "POST") {
        const parsed = await readJsonBody(req);
        if (!parsed.ok) {
          sendText(res, parsed.code, parsed.error);
          return;
        }
        const b = (parsed.data && typeof parsed.data === "object" ? parsed.data : {}) as Record<string, unknown>;
        const file = typeof b.file === "string" ? b.file : "";
        const startLine = Number(b.startLine ?? 0);
        const endLine = Number(b.endLine ?? 0);
        const original = typeof b.original === "string" ? b.original : "";
        const replacement = typeof b.replacement === "string" ? b.replacement : "";
        if (!file || !Number.isInteger(startLine) || !Number.isInteger(endLine)) {
          sendText(res, 400, "Invalid LaTeX edit payload");
          return;
        }
        try {
          const editRes = await enqueueWrite(async () => {
            suppressWatchUntil = Date.now() + 2000;
            const applied = applyTexWindowEdit(rootDir, file, startLine, endLine, original, replacement);
            const compiled = await triggerLatexCompile();
            if (enableHistory) {
              captureRevision({
                entry: review.entry, rootDir,
                stateDir: statePaths.stateDir,
                author: "human",
                trigger: "autosave",
                pdfPath: activePdfPath ?? undefined,
              });
            }
            return { ok: true, applied, compiled };
          });
          sendJson(req, res, 200, editRes);
        } catch (err) {
          sendText(res, 409, (err as Error).message);
        }
        return;
      }
      sendText(res, 405, "Method Not Allowed");
      return;
    }

    if (cleanPath === "/api/proposals" || cleanPath.startsWith("/api/proposals/")) {
      const origin = req.headers.origin;
      if ((origin && origin !== `http://${req.headers.host}`) || req.headers["sec-fetch-site"] === "cross-site") {
        return sendText(res, 403, "Disallowed origin");
      }
      const find = (id: unknown, expected?: unknown) => {
        const p = findProposal(statePaths, id);
        if (!matchesEntry(p, review.entry, rootDir)) throw new Error("Open the matching document.");
        const current = expected === undefined ? undefined : proposalReview(p, loadAnnotations(statePaths), statePaths, undefined, review.engine);
        if (expected !== current?.reviewHash) {
          throw new Error("Review changed. Reopen Proposals and check the latest version.");
        }
        return { p, sourceHash: current?.sourceHash, revisionHash: current?.revisionHash };
      };
      try {
        if (method === "GET" && cleanPath === "/api/proposals") {
          const notes = loadAnnotations(statePaths);
          const hashes = new Map<string, string>();
          return sendJson(req, res, 200, {
            proposals: loadProposals(statePaths).filter(p => matchesEntry(p, review.entry, rootDir)).map(p => ({
              ...p, ...proposalReview(p, notes, statePaths, hashes, review.engine), canApply: review.canApply && !/\.pdf$/i.test(p.file),
            })),
            canApply: review.canApply, canRevise: Boolean(agent), agentName: agent && basename(agent),
          });
        }
        const match = cleanPath.match(/^\/api\/proposals\/([^/]+)\/(preview|diff)$/);
        if (method === "GET" && match) {
          const { p, sourceHash } = find(match[1], req.headers["x-galley-review"]);
          const params = new URL(rawUrl, "http://localhost").searchParams;
          if (match[2] === "diff") {
            const before = params.get("previous") === "1" ? find(p.previousId).p.replacement : p.original;
            return sendJson(req, res, 200, computeWordDiff(before, p.replacement));
          }
          const original = params.get("original") === "1";
          if (original && activePdfPath) return sendPdfWithRange(req, res, activePdfPath, false);
          const { preview } = await prepareProposal(review, p, original ? "original" : "preview", sourceHash);
          if (typeof preview === "string") return sendText(res, 200, preview);
          res.writeHead(200, { "Content-Type": "application/pdf", "Cache-Control": "no-store" });
          res.end(preview);
          return;
        }
        if (method !== "POST" || cleanPath !== "/api/proposals") return sendText(res, 405, "Method Not Allowed");
        if (req.headers["content-type"]?.split(";")[0] !== "application/json") return sendText(res, 415, "Expected JSON");
        const parsed = await readJsonBody(req);
        if (!parsed.ok) return sendText(res, parsed.code, parsed.error);
        const { id, action, comment, reviewHash } = (parsed.data ?? {}) as Record<string, unknown>;
        if (action === "revise") {
          if (!agent || !origin || !ALLOWED_ORIGIN_RE.test(origin)) return sendText(res, 403, "Local agent revisions are disabled for this request.");
          if (revising) return sendText(res, 409, "A revision is already in progress.");
          const { p, revisionHash } = find(id, reviewHash ?? null);
          if (p.status !== "pending" || !p.comments.length) throw new Error("Add a comment to a pending version first.");
          const notes = checkProposal(rootDir, statePaths, p);
          revising = true;
          try {
            // Keep the write queue free while the agent runs, then check for concurrent edits.
            const changes = await requestRevision(agent, p, notes);
            const next = await enqueueWrite(() =>
              submitProposal(rootDir, statePaths, { previousId: p.id, reviewHash: revisionHash, ...changes }));
            return sendJson(req, res, 200, { ok: true, id: next.id });
          } finally {
            revising = false;
          }
        }
        const updated = await enqueueWrite(async () => {
          const { p, sourceHash } = find(id, reviewHash ?? null);
          const capture = () => captureRevision({
            entry: review.entry, rootDir, stateDir: statePaths.stateDir, author: "human", trigger: "autosave",
            pdfPath: activePdfPath ?? undefined,
          });
          const applying = action === "apply" || action === "approve-and-apply";
          if ((applying || action === "approve" || action === "renew") && !sourceHash) throw new Error("Missing proposal source.");
          if (applying && enableHistory && review.canApply) capture();
          await decideProposal(review, p, action, comment, sourceHash);
          if (action === "comment") {
            const { reviewHash, revisionHash } = proposalReview(p, loadAnnotations(statePaths), statePaths, undefined, review.engine);
            return { reviewHash, revisionHash };
          }
          if (applying && enableHistory) {
            // This write already includes the typeset PDF and its history entry.
            suppressWatchUntil = Date.now() + 250;
            capture();
          }
        });
        return sendJson(req, res, 200, { ok: true, ...updated });
      } catch (err) {
        return sendText(res, 409, (err as Error).message);
      }
    }

    if (cleanPath === "/api/annotations") {
      if (method === "GET") {
        const items = await enqueue(() => loadAnnotations(statePaths));
        sendJson(req, res, 200, { annotations: items });
        return;
      }
      if (method === "POST" || method === "PUT" || method === "PATCH") {
        const parsed = await readJsonBody(req);
        if (!parsed.ok) {
          sendText(res, parsed.code, parsed.error);
          return;
        }
        const payload = parsed.data as Record<string, unknown> | null;
        if (method === "PATCH") {
          const { id, resolved } = payload ?? {};
          if (typeof id !== "string" || !id.trim() || typeof resolved !== "boolean") {
            sendText(res, 400, "Expected annotation ID and boolean resolved flag");
            return;
          }
          const annotations = await enqueueWrite(() => setAnnotationResolved(statePaths, id, resolved));
          if (!annotations) {
            sendText(res, 404, "Unknown annotation ID");
            return;
          }
          scheduleHumanAutosave();
          sendJson(req, res, 200, { ok: true, count: annotations.length, annotations });
          return;
        }
        // Older servers must reject a scoped write instead of treating it as a full replacement.
        const previous = method === "PUT" ? payload?.previous : undefined;
        const items = previous !== undefined ? payload?.changes : Array.isArray(payload) ? payload : payload?.annotations;
        if (!isAnnotationList(items) || (previous !== undefined && !isAnnotationList(previous))) {
          sendText(res, 400, "Expected annotations with unique IDs and optional boolean resolved flags");
          return;
        }
        const finalItems = await enqueueWrite(() => {
          const existing = loadAnnotations(statePaths);
          // The viewers replace only the notes they edited. Other tabs may have changed the rest.
          const before = new Map(previous?.map(a => [a.id, a]));
          const current = new Map(existing.map(a => [a.id, a]));
          if (previous) {
            const after = new Map(items.map(a => [a.id, a]));
            for (const { id } of [...previous, ...items]) {
              const saved = JSON.stringify(current.get(id));
              if (JSON.stringify(before.get(id)) !== saved && JSON.stringify(after.get(id)) !== saved) return null;
            }
          }
          // An older browser tab may predate a CLI resolve or reopen.
          for (const item of items) {
            if (current.has(item.id)) item.resolved = current.get(item.id)?.resolved;
          }
          const merged = method === "PUT" && !previous ? sortAnnotations(items) :
            mergeAnnotations(existing.filter(a => !before.has(a.id)), items);
          saveAnnotations(statePaths, merged);
          return merged;
        });
        if (!finalItems) return sendText(res, 409, "The annotation changed elsewhere. Reload and review your edits.");
        scheduleHumanAutosave();
        sendJson(req, res, 200, { ok: true, count: finalItems.length, annotations: finalItems });
        return;
      }
      sendText(res, 405, "Method Not Allowed");
      return;
    }

    if (cleanPath === "/api/draft") {
      if (method === "GET") {
        const draft = await enqueue(() => loadDraft(statePaths));
        sendJson(req, res, 200, { draft, draftHash: hashJson(draft) });
        return;
      }
      if (method === "POST" || method === "PUT") {
        const parsed = await readJsonBody(req);
        if (!parsed.ok) {
          sendText(res, parsed.code, parsed.error);
          return;
        }
        const raw = parsed.data as Record<string, unknown>;
        const incoming = raw && typeof raw === "object" && "draft" in raw ? raw.draft : raw;
        if (!isDraftInput(incoming)) {
          sendText(res, 400, "Expected draft object");
          return;
        }
        const finalDraft = await enqueueWrite(() => {
          const existing = loadDraft(statePaths);
          if (method === "POST" && raw.draftHash === undefined) {
            // The PDF editor appends new patches without sending a copy of the draft.
            if (!incoming.texPatches?.length || Object.keys(incoming).some(k => k !== "texPatches" && k !== "updatedAt")) return null;
            const ids = new Set(existing.texPatches?.map(p => p.id));
            if (incoming.texPatches.some(p => ids.has(p.id))) return null;
          } else if (raw.draftHash !== hashJson(existing)) return null;
          const merged = method === "PUT"
            ? normalizeDraft({ texPatches: existing.texPatches, ...incoming })
            : mergeDraft(existing, incoming);
          saveDraft(statePaths, merged);
          return merged;
        });
        if (!finalDraft) return sendText(res, 409, "The draft changed elsewhere. Reload and review your edits.");
        scheduleHumanAutosave();
        sendJson(req, res, 200, { ok: true, draft: finalDraft, draftHash: hashJson(finalDraft) });
        return;
      }
      sendText(res, 405, "Method Not Allowed");
      return;
    }

    if (cleanPath === "/api/history" && method === "GET") {
      const qs = new URLSearchParams(rawUrl.includes("?") ? rawUrl.split("?", 2)[1] : "");
      const namedOnly = qs.get("named") === "1" || qs.get("named") === "true";
      const all = await enqueue(() => listRevisions(statePaths.stateDir, { namedOnly: false }));
      const filtered = namedOnly
        ? { headId: all.headId, revisions: all.revisions.filter((r) => Boolean(r.label) || r.trigger === "named") }
        : all;
      sendJson(req, res, 200, { ...filtered, totalCount: all.revisions.length, canRestore: review.canApply });
      return;
    }

    if (cleanPath === "/api/history/snapshot" && method === "POST") {
      const parsed = await readJsonBody(req);
      if (!parsed.ok) {
        sendText(res, parsed.code, parsed.error);
        return;
      }
      const bodyObj = (parsed.data && typeof parsed.data === "object" ? parsed.data : {}) as Record<string, unknown>;
      const label = typeof bodyObj.label === "string" && bodyObj.label.trim() ? bodyObj.label.trim() : undefined;
      const author = bodyObj.author === "agent" || bodyObj.author === "system" ? bodyObj.author : "human";
      const result = await enqueueWrite(() =>
        captureRevision({
          entry: review.entry, rootDir,
          stateDir: statePaths.stateDir,
          author,
          trigger: label ? "named" : "autosave",
          label,
          force: Boolean(bodyObj.force),
        }),
      );
      sendJson(req, res, 200, { ok: true, ...result });
      return;
    }

    if (cleanPath.startsWith("/api/history/")) {
      const rest = cleanPath.slice("/api/history/".length).split("/").filter(Boolean);
      const revId = rest[0];
      const action = rest[1] ?? "";
      if (!revId) {
        sendText(res, 400, "Missing revision id");
        return;
      }

      if (!action && method === "GET") {
        const rev = await enqueue(() => getRevision(statePaths.stateDir, revId));
        if (!rev) {
          sendText(res, 404, "Revision not found");
          return;
        }
        sendJson(req, res, 200, { revision: rev });
        return;
      }

      if (action === "diff" && method === "GET") {
        const qs = new URLSearchParams(rawUrl.includes("?") ? rawUrl.split("?", 2)[1] : "");
        const against = qs.has("against") ? (qs.get("against") || null) : undefined;
        try {
          const diff = await enqueue(() => {
            const targetRev = getRevision(statePaths.stateDir, revId);
            if (!targetRev) throw new Error("Revision not found");
            const fromId = against === undefined ? targetRev.parentId : against;
            return {
              ...diffRevisions(statePaths.stateDir, fromId, revId),
              restoreFiles: restorableFiles(rootDir, review.entry, targetRev),
            };
          });
          if (qs.get("format") === "md") {
            sendText(res, 200, formatDiffMarkdown(diff));
            return;
          }
          sendJson(req, res, 200, diff);
        } catch (err) {
          sendText(res, 404, (err as Error).message);
        }
        return;
      }

      if (action === "file" && method === "GET") {
        const qs = new URLSearchParams(rawUrl.includes("?") ? rawUrl.split("?", 2)[1] : "");
        const relPath = qs.get("path") ?? "";
        if (!relPath) {
          sendText(res, 400, "Missing path query param");
          return;
        }
        const content = await enqueue(() => readRevisionFile(statePaths.stateDir, revId, relPath));
        if (content === null) {
          sendText(res, 404, "File not found in revision");
          return;
        }
        sendText(res, 200, content);
        return;
      }

      if (action === "label" && method === "POST") {
        const parsed = await readJsonBody(req);
        if (!parsed.ok) {
          sendText(res, parsed.code, parsed.error);
          return;
        }
        const bodyObj = (parsed.data && typeof parsed.data === "object" ? parsed.data : {}) as Record<string, unknown>;
        const label = typeof bodyObj.label === "string" ? bodyObj.label : "";
        const updated = await enqueueWrite(() => labelRevision(statePaths.stateDir, revId, label));
        if (!updated) {
          sendText(res, 404, "Revision not found");
          return;
        }
        sendJson(req, res, 200, { ok: true, revision: updated });
        return;
      }

      if (action === "restore" && method === "POST") {
        if (!review.canApply) {
          sendText(res, 403, "PDF reviews are read-only. Open the source to restore a version.");
          return;
        }
        const parsed = await readJsonBody(req);
        if (!parsed.ok) {
          sendText(res, parsed.code, parsed.error);
          return;
        }
        if (!parsed.data || typeof parsed.data !== "object" || Array.isArray(parsed.data)) {
          sendText(res, 400, "Expected restore options.");
          return;
        }
        const { files, includeAnnotations } = parsed.data as Record<string, unknown>;
        if (files !== undefined && (!Array.isArray(files) || !files.every(file => typeof file === "string"))) {
          sendText(res, 400, "Expected a list of files.");
          return;
        }
        try {
          const result = await enqueueWrite(async () => {
            const restored = restoreRevision({
              rootDir,
              stateDir: statePaths.stateDir,
              entry: review.entry,
              revId,
              includeAnnotations: includeAnnotations === true,
              files,
              pdfPath: activePdfPath ?? undefined,
            });
            suppressWatchUntil = Date.now() + 2000;
            const compiled = serverMode === "latex" && texEntry ? await triggerLatexCompile(true) : undefined;
            return { ...restored, compiled };
          });
          sendJson(req, res, 200, { ok: result.compiled?.ok ?? true, restored: true, ...result });
        } catch (err) {
          sendText(res, err instanceof RangeError ? 400 : 404, (err as Error).message);
        }
        return;
      }

      sendText(res, 404, "Not Found");
      return;
    }

    if (cleanPath === "/__galley/document.pdf" && (method === "GET" || method === "HEAD")) {
      if (!activePdfPath) {
        sendText(res, 404, "No PDF active");
        return;
      }
      sendPdfWithRange(req, res, activePdfPath, method === "HEAD");
      return;
    }

    if (cleanPath.startsWith("/__galley/pdfjs/") && method === "GET") {
      if (!pdfJsRoot) {
        sendText(res, 404, "pdfjs-dist not installed");
        return;
      }
      const name = cleanPath.slice("/__galley/pdfjs/".length);
      const map: Record<string, string> = {
        "pdf.min.mjs": join(pdfJsRoot, "build", "pdf.min.mjs"),
        "pdf.worker.min.mjs": join(pdfJsRoot, "build", "pdf.worker.min.mjs"),
        "pdf_viewer.css": join(pdfJsRoot, "web", "pdf_viewer.css"),
      };
      const filePath = map[name];
      if (!filePath || !existsSync(filePath)) {
        sendText(res, 404, "Not Found");
        return;
      }
      const buf = readFileSync(filePath);
      res.writeHead(200, {
        "Content-Type": MIME_TYPES[extname(name)] ?? "application/octet-stream",
        "Cache-Control": "public, max-age=3600",
        "Content-Length": String(buf.length),
      });
      res.end(buf);
      return;
    }

    // Serve injected Galley assets
    if (cleanPath.startsWith("/__galley/") && method === "GET") {
      const name = cleanPath.slice("/__galley/".length);
      if (
        ![
          "studio.js",
          "studio.css",
          "editorial.css",
          "reader.js",
          "history.js",
          "history.css",
          "proposals.js",
          "proposals.css",
          "pdf-studio.js",
          "pdf-studio.css",
        ].includes(name)
      ) {
        sendText(res, 404, "Not Found");
        return;
      }
      const assetPath = join(clientDir, name);
      if (!existsSync(assetPath)) {
        sendText(res, 404, "Missing Galley asset");
        return;
      }
      const buf = readFileSync(assetPath);
      res.writeHead(200, {
        "Content-Type": MIME_TYPES[extname(name)] ?? "application/octet-stream",
        "Cache-Control": "no-cache, no-store, must-revalidate",
        "Content-Length": String(buf.length),
      });
      res.end(buf);
      return;
    }

    if (method !== "GET" && method !== "HEAD") {
      sendText(res, 405, "Method Not Allowed");
      return;
    }

    if (isPdfLike && (cleanPath === "/" || cleanPath === "/index.html")) {
      const viewerPath = join(clientDir, "pdf-studio.html");
      if (!existsSync(viewerPath)) {
        sendText(res, 404, "Missing PDF studio viewer");
        return;
      }
      const body = Buffer.from(readFileSync(viewerPath, "utf8").replace("{{projectId}}", projectId));
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-cache, no-store, must-revalidate",
        "Content-Length": String(body.length),
      });
      res.end(method === "HEAD" ? undefined : body);
      return;
    }

    // Static file resolution with path traversal guard
    const rel = cleanPath === "/" ? "index.html" : cleanPath.replace(/^\/+/, "");
    const candidate = resolve(rootDir, normalize(rel));
    if ((candidate !== rootDir && !candidate.startsWith(rootDir + sep)) ||
        candidate.startsWith(statePaths.baseDir + sep)) {
      sendText(res, 403, "Forbidden");
      return;
    }

    let filePath = candidate;
    if (existsSync(filePath) && statSync(filePath).isDirectory()) {
      filePath = join(filePath, "index.html");
    }
    if (!existsSync(filePath) || !statSync(filePath).isFile()) {
      sendText(res, 404, "Not Found");
      return;
    }

    const ext = extname(filePath).toLowerCase();
    const mime = MIME_TYPES[ext] ?? "application/octet-stream";
    let body: Buffer = readFileSync(filePath);
    // The page editor and bake share one set of paragraph keys for index.html.
    if (injectStudio && !isPdfLike && filePath === join(rootDir, "index.html")) {
      body = Buffer.from(injectStudioAssets(body.toString("utf8"), projectId, statePaths.stateDir), "utf8");
    }

    res.writeHead(200, {
      "Content-Type": mime,
      "Cache-Control": "no-cache, no-store, must-revalidate",
      "Content-Length": String(body.length),
    });
    if (method === "HEAD") {
      res.end();
    } else {
      res.end(body);
    }
  };

  const server = createServer((req, res) => {
    handleRequest(req, res).catch((error) => {
      if (res.headersSent) res.destroy();
      else sendJson(req, res, 500, { error: error.message });
    });
  });

  await new Promise<void>((resolveReady, rejectReady) => {
    server.once("error", rejectReady);
    server.listen(port, host, () => resolveReady());
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  const url = `http://${host}:${actualPort}/`;

  if (!opts.quiet) {
    console.log(`Galley studio listening on ${url}`);
    console.log(`Article dir : ${rootDir}`);
    console.log(`Sync state  : ${statePaths.baseDir}`);
  }

  return {
    server,
    url,
    host,
    port: actualPort,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        closed = true;
        if (humanAutosaveTimer) {
          clearTimeout(humanAutosaveTimer);
          humanAutosaveTimer = null;
        }
        if (externalEditTimer) {
          clearTimeout(externalEditTimer);
          externalEditTimer = null;
        }
        if (fsWatcher) {
          fsWatcher.close();
          fsWatcher = null;
        }
        for (const client of sseClients) {
          try {
            client.end();
          } catch {}
        }
        sseClients.clear();
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      }),
  };
}
