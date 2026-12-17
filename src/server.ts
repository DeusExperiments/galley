import { PdfEdits } from "./pdf-edit.js";
import {
  readProofBlocks,
  prepareLatexPassage,
  applyLatexPassage,
  type ProofBlock,
} from "./proof-text.js";
import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  watch,
  type FSWatcher,
} from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { createRequire } from "node:module";
import {
  basename,
  dirname,
  extname,
  join,
  normalize,
  resolve,
} from "node:path";
import { fileURLToPath } from "node:url";
import {
  captureRevision,
  diffRevisions,
  formatDiffMarkdown,
  getRevision,
  isTrackedTextRelPath,
  labelRevision,
  listRevisions,
  readRevisionFile,
  restoreRevision,
} from "./history.js";
import {
  applyTexWindowEdit,
  compileLatex,
  detectLatexEntry,
  readTexWindow,
} from "./latex/compiler.js";
import {
  findSyncTexForPdf,
  forwardSearch,
  inverseSearch,
  parseSyncTexFile,
  type SyncTexDocument,
} from "./latex/synctex.js";
import {
  loadAnnotations,
  loadDraft,
  mergeAnnotations,
  mergeDraft,
  normalizeDraft,
  resolveStatePaths,
  saveAnnotations,
  saveDraft,
  sortAnnotations,
} from "./state.js";
import { latexFiles, safeDocument, locateSourceQuote } from "./documents.js";
import type { Annotation, DraftState } from "./types.js";
import {
  applyInlineEdits,
  insertAfterBlock,
  modifyBlock,
  moveMedia,
} from "./inline.js";
import {
  listMedia,
  mediaReady,
  uploadMedia,
  renderFigure,
  assembleGif,
  latexMedia,
} from "./media.js";
import {
  EditorError,
  EditorSession,
  renderEditorPreview,
  type EditorRunner,
} from "./editor.js";

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const ALLOWED_ORIGIN_RE =
  /^(?:null|https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?)$/;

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
  host?: string;
  port?: number;
  stateDir?: string;
  injectStudio?: boolean;
  enableHistory?: boolean;
  watchExternal?: boolean;
  pdfFile?: string;
  texFile?: string;
  texEngine?: string;
  mode?: "auto" | "html" | "pdf" | "latex";
  quiet?: boolean;
  /** Optional runner for embedders/tests. HTTP clients cannot supply executables. */
  editorRunner?: EditorRunner;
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

function resolveServeTarget(opts: ServeOptions): {
  mode: "html" | "pdf" | "latex";
  rootDir: string;
  pdfPath: string | null;
  texEntry: string | null;
  documentEntry?: string;
} {
  const target = resolve(opts.articleDir);
  if (
    existsSync(target) &&
    statSync(target).isFile() &&
    /\.(?:md|html?)$/i.test(target)
  ) {
    return {
      mode: "html",
      rootDir: dirname(target),
      documentEntry: basename(target),
      pdfPath: null,
      texEntry: null,
    };
  }
  if (opts.texFile) {
    const texAbs = resolve(opts.texFile);
    const rootDir =
      existsSync(target) && statSync(target).isDirectory()
        ? target
        : dirname(texAbs);
    const texEntry = basename(texAbs);
    const pdfPath = join(rootDir, `${texEntry.replace(/\.tex$/i, "")}.pdf`);
    return { mode: "latex", rootDir, pdfPath, texEntry };
  }
  if (opts.pdfFile) {
    const pdfPath = resolve(opts.pdfFile);
    const rootDir =
      existsSync(target) && statSync(target).isDirectory()
        ? target
        : dirname(pdfPath);
    return { mode: "pdf", rootDir, pdfPath, texEntry: null };
  }
  if (existsSync(target) && statSync(target).isFile()) {
    const ext = extname(target).toLowerCase();
    if (ext === ".tex") {
      const rootDir = dirname(target);
      const texEntry = basename(target);
      return {
        mode: "latex",
        rootDir,
        pdfPath: join(rootDir, `${texEntry.replace(/\.tex$/i, "")}.pdf`),
        texEntry,
      };
    }
    if (ext === ".pdf") {
      return {
        mode: "pdf",
        rootDir: dirname(target),
        pdfPath: target,
        texEntry: null,
      };
    }
  }
  if (opts.mode === "html") {
    return { mode: "html", rootDir: target, pdfPath: null, texEntry: null };
  }
  if (opts.mode !== "pdf") {
    const detectedTex = detectLatexEntry(target);
    if (detectedTex) {
      return {
        mode: "latex",
        rootDir: detectedTex.rootDir,
        pdfPath: join(
          detectedTex.rootDir,
          `${detectedTex.texEntry.replace(/\.tex$/i, "")}.pdf`,
        ),
        texEntry: detectedTex.texEntry,
      };
    }
  }
  if (
    existsSync(target) &&
    statSync(target).isDirectory() &&
    !existsSync(join(target, "index.html"))
  ) {
    const pdfs = readdirSync(target)
      .filter((f) => extname(f).toLowerCase() === ".pdf")
      .sort();
    if (pdfs.length === 1 || opts.mode === "pdf") {
      if (pdfs.length > 0) {
        return {
          mode: "pdf",
          rootDir: target,
          pdfPath: join(target, pdfs[0]),
          texEntry: null,
        };
      }
    }
  }
  return { mode: "html", rootDir: target, pdfPath: null, texEntry: null };
}

function sendPdfWithRange(
  req: IncomingMessage,
  res: ServerResponse,
  pdfPath: string,
  headOnly: boolean,
): void {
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
    if (
      Number.isNaN(start) ||
      Number.isNaN(end) ||
      start > end ||
      start < 0 ||
      end >= total
    ) {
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
      "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    };
  }
  return {};
}

function sendJson(
  req: IncomingMessage,
  res: ServerResponse,
  code: number,
  payload: unknown,
): void {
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

async function readJsonBody(
  req: IncomingMessage,
  maxBodyBytes = MAX_BODY_BYTES,
): Promise<
  { ok: true; data: unknown } | { ok: false; code: number; error: string }
> {
  const origin = req.headers.origin;
  if (origin && !ALLOWED_ORIGIN_RE.test(origin)) {
    return { ok: false, code: 403, error: "Disallowed origin" };
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBodyBytes) {
      return { ok: false, code: 413, error: "Payload too large" };
    }
    chunks.push(buf);
  }
  try {
    return {
      ok: true,
      data: JSON.parse(Buffer.concat(chunks).toString("utf8")),
    };
  } catch {
    return { ok: false, code: 400, error: "Invalid JSON" };
  }
}

export function injectStudioAssets(html: string): string {
  let out = html;
  const cssTag =
    '<link rel="stylesheet" href="/__galley/studio.css" data-galley-injected="1">';
  const histCssTag =
    '<link rel="stylesheet" href="/__galley/history.css" data-galley-injected="1">';
  const jsTag =
    '<script src="/__galley/studio.js" defer data-galley-injected="1"></script>';
  const histJsTag =
    '<script src="/__galley/history.js" defer data-galley-injected="1"></script>';
  const editorLink =
    '<a href="/__galley/editor" data-galley-injected style="position:fixed;top:12px;right:16px;z-index:9999;background:#234a37;color:white;padding:9px 14px;border-radius:8px;font:13px system-ui;text-decoration:none">Write with agent ↗</a>';

  if (!out.includes("/__galley/studio.css")) {
    out = /<\/head>/i.test(out)
      ? out.replace(/<\/head>/i, `  ${cssTag}\n  ${histCssTag}\n</head>`)
      : `${cssTag}\n${histCssTag}\n${out}`;
  }
  if (!out.includes("/__galley/studio.js")) {
    out = /<\/body>/i.test(out)
      ? out.replace(/<\/body>/i, `  ${jsTag}\n  ${histJsTag}\n</body>`)
      : `${out}\n${jsTag}\n${histJsTag}`;
  }
  return out.includes('href="/__galley/editor"')
    ? out
    : out.replace(/<\/body>/i, `${editorLink}</body>`);
}

export async function startServer(opts: ServeOptions): Promise<RunningServer> {
  const resolvedTarget = resolveServeTarget(opts);
  const rootDir = resolvedTarget.rootDir;
  const serverMode = resolvedTarget.mode;
  const isPdfLike = serverMode === "pdf" || serverMode === "latex";
  const texEntry = resolvedTarget.texEntry;
  let activePdfPath = resolvedTarget.pdfPath;
  const host = opts.host ?? "127.0.0.1";
  const port = opts.port ?? 8766;
  const injectStudio = opts.injectStudio ?? true;
  const enableHistory = opts.enableHistory ?? true;
  const watchExternal = opts.watchExternal ?? true;
  const statePaths = resolveStatePaths(rootDir, opts.stateDir ?? ".galley");
  const clientDir = getClientAssetDir();
  const pdfJsRoot = getPdfJsRoot();
  const documentEntry =
    (serverMode === "latex"
      ? texEntry
      : serverMode === "pdf"
        ? basename(activePdfPath || "")
        : resolvedTarget.documentEntry) ??
    (existsSync(join(rootDir, "index.html")) ? "index.html" : "index.md");
  const editor = existsSync(join(rootDir, documentEntry))
    ? new EditorSession(
        join(rootDir, documentEntry),
        rootDir,
        statePaths.stateDir,
        opts.editorRunner,
      )
    : null;
  const editors = new Map<string, EditorSession>();
  if (editor) editors.set(editor.file, editor);
  const pdfEdits =
    serverMode === "pdf" && activePdfPath
      ? new PdfEdits(activePdfPath, rootDir, statePaths.stateDir)
      : null;
  if (editor && pdfEdits) {
    editor.pdfContext = () => pdfEdits.context();
    editor.documentRevision = () => pdfEdits.revision();
    editor.additionalContext = () =>
      "The source above reflects the current editable text boxes. Other objects in the working copy (text replacements are overlays, not redactions):\n" +
      JSON.stringify(pdfEdits.get().objects);
  }
  let proofCache: { stamp: string; blocks: ProofBlock[] } | undefined;
  const proofBlocks = async () => {
    if (pdfEdits) {
      await pdfEdits.prepare();
      return pdfEdits.context().blocks;
    }
    if (!activePdfPath || !existsSync(activePdfPath)) return [];
    const info = statSync(activePdfPath),
      stamp = `${activePdfPath}:${info.mtimeMs}:${info.size}`;
    if (proofCache?.stamp !== stamp)
      proofCache = { stamp, blocks: await readProofBlocks(activePdfPath) };
    return proofCache.blocks;
  };
  const sessionToken = editor?.token;
  const primaryEditor = editor;
  const snapshotFor = (session: EditorSession) => ({
    ...session.snapshot(),
    ...(serverMode === "latex" ? { files: latexFiles(rootDir) } : {}),
    mode: serverMode,
  });
  const sseClients = new Set<ServerResponse>();
  let compileInFlight: Promise<
    Awaited<ReturnType<typeof compileLatex>>
  > | null = null;

  const broadcastLatexCompiled = (
    res: Awaited<ReturnType<typeof compileLatex>>,
  ) => {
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

  const triggerLatexCompile = async () => {
    if (serverMode !== "latex" || !texEntry) {
      throw new Error("Not in LaTeX mode");
    }
    if (compileInFlight) return compileInFlight;
    compileInFlight = (async () => {
      suppressWatchUntil = Date.now() + 1800;
      const res = await compileLatex({
        rootDir,
        texEntry,
        engine: opts.texEngine,
      });
      if (res.pdfPath) activePdfPath = res.pdfPath;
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
  const enqueueWrite = <T>(fn: () => T): Promise<T> => {
    const next = writeQueue.then(fn, fn);
    writeQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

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
          rootDir,
          stateDir: statePaths.stateDir,
          author: "human",
          trigger: "autosave",
        }),
      );
    }, 1200);
    humanAutosaveTimer.unref?.();
  };

  if (serverMode === "latex" && texEntry) {
    const texPath = join(rootDir, texEntry);
    const needsBuild =
      !activePdfPath ||
      !existsSync(activePdfPath) ||
      (existsSync(texPath) &&
        statSync(texPath).mtimeMs > statSync(activePdfPath).mtimeMs);
    if (needsBuild) {
      await triggerLatexCompile();
    }
  }

  if (enableHistory) {
    captureRevision({
      rootDir,
      stateDir: statePaths.stateDir,
      author: "system",
      trigger: "initial",
      pdfPath: activePdfPath ?? undefined,
    });
  }

  if (enableHistory && watchExternal && existsSync(rootDir)) {
    try {
      fsWatcher = watch(rootDir, { recursive: true }, (_ev, filename) => {
        if (closed || !filename) return;
        if (Date.now() < suppressWatchUntil) return;
        const norm = String(filename).replaceAll("\\", "/");
        if (
          norm.startsWith(".") ||
          norm.includes("/.") ||
          norm.startsWith("dist/") ||
          norm.startsWith("node_modules/")
        ) {
          return;
        }
        if (!isTrackedTextRelPath(norm)) return;
        if (externalEditTimer) clearTimeout(externalEditTimer);
        externalEditTimer = setTimeout(() => {
          externalEditTimer = null;
          if (closed || Date.now() < suppressWatchUntil) return;
          void enqueueWrite(async () => {
            if (serverMode === "latex" && texEntry) {
              await triggerLatexCompile();
            }
            captureRevision({
              rootDir,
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

  const server = createServer(async (req, res) => {
    const method = (req.method ?? "GET").toUpperCase();
    const rawUrl = req.url ?? "/";
    const cleanPath = decodeURIComponent(rawUrl.split("?", 1)[0] || "/");
    let editor = primaryEditor;

    if (
      editor &&
      method === "GET" &&
      (cleanPath === "/__galley/editor" || (cleanPath === "/" && injectStudio))
    ) {
      const html = readFileSync(join(clientDir, "editor.html"), "utf8").replace(
        "__GALLEY_TOKEN__",
        sessionToken!,
      );
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy":
          "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https:; img-src 'self' data: https:; font-src 'self' data: https:; media-src 'self' https:; frame-src 'self' about:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
      });
      res.end(html);
      return;
    }
    if (
      method === "GET" &&
      /^\/__galley\/katex\/(katex\.min\.css|fonts\/[\w.-]+\.(woff2?|ttf))$/.test(
        cleanPath,
      )
    ) {
      const file = join(clientDir, cleanPath.slice("/__galley/".length));
      if (existsSync(file)) {
        res.writeHead(200, {
          "Content-Type": file.endsWith(".css")
            ? "text/css"
            : file.endsWith(".woff2")
              ? "font/woff2"
              : "font/woff",
        });
        res.end(readFileSync(file));
        return;
      }
    }
    if (cleanPath === "/api/editor" || cleanPath.startsWith("/api/editor/")) {
      if (!editor) {
        sendJson(req, res, 404, {
          error:
            "Open an HTML, Markdown, PDF, or LaTeX document to use the writing view.",
        });
        return;
      }
      // A per-session token and exact origin check protect execution and file writes.
      const origin = req.headers.origin;
      if (
        req.headers["x-galley-token"] !== sessionToken ||
        (origin && origin !== `http://${req.headers.host}`)
      ) {
        sendJson(req, res, 403, {
          error: "Editor session expired. Reload the writing view.",
        });
        return;
      }
      try {
        if (cleanPath.startsWith("/api/editor") && serverMode === "latex") {
          const name = new URL(rawUrl, "http://localhost").searchParams.get(
            "file",
          );
          if (name) {
            try {
              const file = safeDocument(rootDir, name);
              editor =
                editors.get(file) ||
                new EditorSession(
                  file,
                  rootDir,
                  statePaths.stateDir,
                  opts.editorRunner,
                );
              editors.set(file, editor);
            } catch (err) {
              sendJson(req, res, 400, { error: (err as Error).message });
              return;
            }
          }
        }
        await editor!.refreshDocument();
        if (pdfEdits) await pdfEdits.prepare();
        if (cleanPath === "/api/editor/pdf-layout" && pdfEdits) {
          sendJson(
            req,
            res,
            200,
            method === "GET"
              ? pdfEdits.get()
              : await enqueueWrite(async () => {
                  const body = await readJsonBody(req);
                  if (!body.ok) throw new Error(body.error);
                  return pdfEdits.update(body.data);
                }),
          );
          return;
        }
        if (
          cleanPath === "/api/editor/pdf-export" &&
          method === "GET" &&
          pdfEdits
        ) {
          res.writeHead(200, {
            "Content-Type": "application/pdf",
            "Content-Disposition": 'attachment; filename="edited.pdf"',
          });
          res.end(
            readFileSync(
              existsSync(pdfEdits.output) ? pdfEdits.output : pdfEdits.file,
            ),
          );
          return;
        }
        if (method === "GET" && cleanPath === "/api/editor/events") {
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          });
          const push = () => {
            const r = editor!.getRun();
            res.write(
              `data: ${JSON.stringify({ id: r?.id, status: r?.status, reviewVersion: r?.reviewVersion, progress: r?.progress, activity: r?.activity, provider: r?.provider, createdAt: r?.createdAt, summary: r?.summary, error: r?.error })}\n\n`,
            );
          };
          const unsubscribe = editor.subscribe(push);
          const ping = setInterval(() => res.write(": keepalive\n\n"), 15000);
          sseClients.add(res);
          push();
          req.on("close", () => {
            clearInterval(ping);
            unsubscribe();
            sseClients.delete(res);
          });
          return;
        }
        if (method === "GET") {
          if (cleanPath === "/api/editor")
            sendJson(req, res, 200, snapshotFor(editor));
          else if (cleanPath === "/api/editor/proof-blocks")
            sendJson(req, res, 200, {
              blocks: await proofBlocks(),
              revision: editor.snapshot().revision,
            });
          else if (cleanPath === "/api/editor/annotations")
            sendJson(req, res, 200, {
              annotations: loadAnnotations(statePaths).filter(
                (a) => !a.document || a.document === editor!.snapshot().path,
              ),
            });
          else if (cleanPath === "/api/editor/latex-figures") {
            const snap = editor.snapshot(),
              st = getSyncTexDoc();
            const figures = [
              ...snap.source.matchAll(
                /% galley-figure:([\w-]+)\n([\s\S]*?)% \/galley-figure/g,
              ),
            ].map((m) => {
              const line =
                snap.source.slice(0, m.index).split("\n").length +
                (
                  m[0]
                    .slice(0, m[0].indexOf("\\includegraphics"))
                    .match(/\n/g) || []
                ).length;
              return {
                id: m[1],
                file: snap.path,
                geometry: st ? forwardSearch(st, snap.path, line) : null,
              };
            });
            sendJson(req, res, 200, { figures });
          } else if (cleanPath === "/api/editor/conversation")
            sendJson(req, res, 200, editor.getConversation());
          else if (cleanPath === "/api/editor/models")
            sendJson(req, res, 200, {
              models: await editor.models(
                new URL(rawUrl, "http://localhost").searchParams.get(
                  "provider",
                ) || "codex",
              ),
            });
          else if (cleanPath === "/api/editor/media")
            sendJson(req, res, 200, {
              assets: listMedia(rootDir),
              ready: mediaReady(),
            });
          else if (cleanPath === "/api/editor/providers")
            sendJson(req, res, 200, { providers: editor.connections() });
          else if (cleanPath === "/api/editor/run")
            sendJson(req, res, 200, { run: editor.getRun() });
          else throw new EditorError("Not found", 404);
          return;
        }
        if (method !== "POST") throw new EditorError("Method not allowed", 405);
        const parsed = await readJsonBody(
          req,
          cleanPath === "/api/editor/media/upload"
            ? 12 * 1024 * 1024
            : MAX_BODY_BYTES,
        );
        if (!parsed.ok) throw new EditorError(parsed.error, parsed.code);
        const body = parsed.data as Record<string, any>;
        if (!body || typeof body !== "object" || Array.isArray(body))
          throw new EditorError("Expected a JSON object");
        if (cleanPath === "/api/editor/proof-text") {
          const result = await enqueueWrite(async () => {
            if (body.operation === "prepare") {
              const ann = body.annotation || {};
              if (pdfEdits) {
                const blocks = await proofBlocks();
                const candidates = blocks.filter((b) =>
                  ann.id
                    ? b.id === ann.id
                    : b.page === ann.page && b.text.includes(ann.quote),
                );
                if (candidates.length !== 1)
                  throw new Error("Select a unique text box on this page.");
                return {
                  text: candidates[0].text,
                  anchor: {
                    id: candidates[0].id,
                    revision: pdfEdits.revision(),
                  },
                };
              }
              if (serverMode !== "latex")
                throw new Error("This document has no editable proof.");
              return prepareLatexPassage(rootDir, ann.quote, {
                file: ann.texFile,
                line: ann.texLine,
              });
            }
            if (body.operation !== "apply" || !body.anchor)
              throw new Error("Invalid proof edit.");
            if (pdfEdits)
              return {
                layout: await pdfEdits.editBlock(
                  body.anchor.id,
                  body.text,
                  body.anchor.revision,
                ),
                snapshot: snapshotFor(editor!),
              };
            if (serverMode !== "latex")
              throw new Error("This document has no editable proof.");
            const file = safeDocument(rootDir, body.anchor.file);
            const target =
              editors.get(file) ||
              new EditorSession(
                file,
                rootDir,
                statePaths.stateDir,
                opts.editorRunner,
              );
            editors.set(file, target);
            const snap = target.snapshot();
            const updated = applyLatexPassage(
              snap.source,
              body.anchor,
              body.text,
            );
            target.save(updated, body.anchor.revision);
            const compiled = await triggerLatexCompile();
            scheduleHumanAutosave();
            let anchor;
            try {
              anchor =
                body.anchor.mode === "source"
                  ? {
                      ...body.anchor,
                      revision: target.snapshot().revision,
                      end: body.anchor.start + body.text.length,
                      quote: body.text,
                    }
                  : prepareLatexPassage(rootDir, body.text, {
                      file: body.anchor.file,
                      line: updated.slice(0, body.anchor.start).split("\n")
                        .length,
                    }).anchor;
            } catch {
              /* The saved source remains authoritative if a passage becomes ambiguous. */
            }
            return { snapshot: snapshotFor(target), compiled, anchor };
          });
          sendJson(req, res, 200, result);
        } else if (cleanPath === "/api/editor/annotations") {
          const result = await enqueueWrite(() => {
            let annotations = loadAnnotations(statePaths);
            if (typeof body.deleteId === "string")
              annotations = annotations.filter(
                (a) =>
                  a.id !== body.deleteId ||
                  (a.document && a.document !== editor!.snapshot().path),
              );
            else {
              const a = body.annotation;
              if (
                !a ||
                typeof a.id !== "string" ||
                a.id.length > 200 ||
                !["highlight", "edit", "region"].includes(a.kind) ||
                typeof a.quote !== "string" ||
                a.quote.length > 32000 ||
                typeof a.note !== "string" ||
                a.note.length > 32000
              )
                throw new EditorError("Invalid annotation");
              const ann = {
                ...a,
                document: editor!.snapshot().path,
                createdAt: a.createdAt || Date.now(),
              };
              const index = annotations.findIndex(
                (existing) => existing.id === a.id,
              );
              if (
                index >= 0 &&
                annotations[index].document &&
                annotations[index].document !== ann.document
              )
                throw new EditorError(
                  "Annotation belongs to a different document",
                  409,
                );
              if (index < 0) annotations.push(ann);
              else annotations[index] = ann;
            }
            saveAnnotations(statePaths, annotations);
            return {
              annotations: annotations.filter(
                (a) => !a.document || a.document === editor!.snapshot().path,
              ),
            };
          });
          scheduleHumanAutosave();
          sendJson(req, res, 200, result);
        } else if (cleanPath === "/api/editor/move-media") {
          if (
            !["html", "markdown"].includes(editor.format) ||
            typeof body.source !== "string" ||
            body.source.length > 1024 * 1024 ||
            typeof body.path !== "string" ||
            !/^assets\/galley\/[\w.-]+$/.test(body.path)
          )
            throw new EditorError("Invalid media move");
          sendJson(req, res, 200, {
            source: moveMedia(
              body.source,
              editor.format,
              body.path,
              body.blockId,
              body.width,
            ),
          });
        } else if (cleanPath === "/api/editor/block") {
          if (
            typeof body.source !== "string" ||
            typeof body.text !== "string" ||
            body.source.length + body.text.length > 1024 * 1024 ||
            !["html", "markdown"].includes(editor.format)
          )
            throw new EditorError("Invalid block edit");
          sendJson(req, res, 200, {
            source: modifyBlock(
              body.source,
              editor.format,
              body.blockId,
              body.operation,
              body.text,
            ),
          });
        } else if (cleanPath === "/api/editor/inline") {
          if (!["html", "markdown"].includes(editor.format))
            throw new EditorError("Use source editing for this format");
          if (
            typeof body.source !== "string" ||
            body.source.length > 1024 * 1024
          )
            throw new EditorError("Invalid source");
          sendJson(req, res, 200, {
            source: applyInlineEdits(
              body.source,
              editor.snapshot().format,
              body.changes,
            ),
          });
        } else if (cleanPath === "/api/editor/insert") {
          if (!["html", "markdown"].includes(editor.format))
            throw new EditorError("Use source editing for this format");
          if (
            typeof body.source !== "string" ||
            typeof body.markup !== "string" ||
            body.source.length + body.markup.length > 1024 * 1024
          )
            throw new EditorError("Invalid insertion");
          sendJson(req, res, 200, {
            source: insertAfterBlock(
              body.source,
              editor.snapshot().format,
              body.blockId,
              body.markup,
            ),
          });
        } else if (cleanPath === "/api/editor/provider") {
          sendJson(req, res, 200, editor.selectProvider(body.provider));
        } else if (cleanPath === "/api/editor/conversation/reset")
          sendJson(req, res, 200, editor.resetConversation());
        else if (cleanPath === "/api/editor/media/upload")
          sendJson(req, res, 200, {
            asset: uploadMedia(rootDir, body.name, body.data),
          });
        else if (cleanPath === "/api/editor/media/latex")
          sendJson(req, res, 200, {
            asset: await latexMedia(rootDir, body.path),
          });
        else if (cleanPath === "/api/editor/media/render")
          sendJson(req, res, 200, {
            assets: await renderFigure(rootDir, body.spec),
          });
        else if (cleanPath === "/api/editor/media/gif")
          sendJson(req, res, 200, {
            assets: await assembleGif(rootDir, body.paths, body.duration),
          });
        else if (cleanPath === "/api/editor/save") {
          const result = await enqueueWrite(async () => {
            editor!.save(body.source, body.revision);
            const compiled =
              serverMode === "latex" ? await triggerLatexCompile() : undefined;
            scheduleHumanAutosave();
            return { ...snapshotFor(editor!), compiled };
          });
          sendJson(req, res, 200, result);
        } else if (cleanPath === "/api/editor/render") {
          if (!["html", "markdown"].includes(editor.format))
            throw new EditorError("Use the PDF proof viewer for this format");
          if (
            typeof body.source !== "string" ||
            body.source.length > 1024 * 1024
          )
            throw new EditorError("Invalid preview source");
          sendJson(req, res, 200, {
            html: renderEditorPreview(
              body.source,
              editor.snapshot().format as "html" | "markdown",
              Boolean(body.editable),
            ),
          });
        } else if (cleanPath === "/api/editor/run") {
          sendJson(req, res, 200, {
            run: editor.start(
              body.provider,
              body.instruction,
              body.revision,
              body.selection,
              { model: body.model, mode: body.mode, effort: body.effort },
            ),
          });
        } else if (cleanPath === "/api/editor/action") {
          sendJson(req, res, 200, {
            ...(await enqueueWrite(async () => {
              const run =
                pdfEdits && body.action === "accept"
                  ? await editor!.acceptPdf(
                      body.id,
                      body.changeId,
                      (changes, before) =>
                        pdfEdits.applyChanges(changes, before),
                    )
                  : editor!.action(body.id, body.action, body.changeId);
              const compiled =
                body.action === "accept" && serverMode === "latex"
                  ? await triggerLatexCompile()
                  : undefined;
              scheduleHumanAutosave();
              return { run, compiled };
            })),
          });
        } else throw new EditorError("Not found", 404);
      } catch (err) {
        sendJson(req, res, err instanceof EditorError ? err.status : 500, {
          error: (err as Error).message,
        });
      }
      return;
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
        stateDir: statePaths.stateDir,
      });
      return;
    }

    if (isPdfLike && cleanPath === "/api/pdf/info" && method === "GET") {
      const stDoc = getSyncTexDoc();
      sendJson(req, res, 200, {
        mode: serverMode,
        title:
          texEntry ?? (activePdfPath ? basename(activePdfPath) : "PDF Proof"),
        pdfName: activePdfPath ? basename(activePdfPath) : null,
        hasSyncTex: Boolean(stDoc),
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
      const qs = new URLSearchParams(
        rawUrl.includes("?") ? rawUrl.split("?", 2)[1] : "",
      );
      const page = Number(qs.get("page") ?? "0");
      const x = Number(qs.get("x") ?? "0");
      const y = Number(qs.get("y") ?? "0");
      if (
        !Number.isFinite(page) ||
        page <= 0 ||
        !Number.isFinite(x) ||
        !Number.isFinite(y)
      ) {
        sendText(res, 400, "Invalid synctex coordinates");
        return;
      }
      const location = inverseSearch(stDoc, page, x, y);
      const sourceLocation =
        serverMode === "latex"
          ? locateSourceQuote(rootDir, qs.get("quote") || "")
          : null;
      sendJson(req, res, 200, {
        location: sourceLocation
          ? { ...location, ...sourceLocation, page }
          : location,
      });
      return;
    }

    if (isPdfLike && cleanPath === "/api/synctex/forward" && method === "GET") {
      const stDoc = getSyncTexDoc();
      if (!stDoc) {
        sendJson(req, res, 200, { box: null });
        return;
      }
      const qs = new URLSearchParams(
        rawUrl.includes("?") ? rawUrl.split("?", 2)[1] : "",
      );
      const file = qs.get("file") ?? "";
      const line = Number(qs.get("line") ?? "0");
      if (!file || !Number.isFinite(line) || line <= 0) {
        sendText(res, 400, "Invalid synctex file/line");
        return;
      }
      sendJson(req, res, 200, { box: forwardSearch(stDoc, file, line) });
      return;
    }

    if (
      serverMode === "latex" &&
      cleanPath === "/api/latex/events" &&
      method === "GET"
    ) {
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

    if (
      serverMode === "latex" &&
      cleanPath === "/api/latex/compile" &&
      method === "POST"
    ) {
      const result = await triggerLatexCompile();
      sendJson(req, res, 200, result);
      return;
    }

    if (serverMode === "latex" && cleanPath === "/api/latex/source") {
      if (method === "GET") {
        const qs = new URLSearchParams(
          rawUrl.includes("?") ? rawUrl.split("?", 2)[1] : "",
        );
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
        const b = (
          parsed.data && typeof parsed.data === "object" ? parsed.data : {}
        ) as Record<string, unknown>;
        const file = typeof b.file === "string" ? b.file : "";
        const startLine = Number(b.startLine ?? 0);
        const endLine = Number(b.endLine ?? 0);
        const original = typeof b.original === "string" ? b.original : "";
        const replacement =
          typeof b.replacement === "string" ? b.replacement : "";
        if (
          !file ||
          !Number.isInteger(startLine) ||
          !Number.isInteger(endLine)
        ) {
          sendText(res, 400, "Invalid LaTeX edit payload");
          return;
        }
        try {
          const editRes = await enqueueWrite(async () => {
            suppressWatchUntil = Date.now() + 2000;
            const applied = applyTexWindowEdit(
              rootDir,
              file,
              startLine,
              endLine,
              original,
              replacement,
            );
            const compiled = await triggerLatexCompile();
            if (enableHistory) {
              captureRevision({
                rootDir,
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

    if (cleanPath === "/api/annotations") {
      if (method === "GET") {
        const items = await enqueueWrite(() => loadAnnotations(statePaths));
        sendJson(req, res, 200, { annotations: items });
        return;
      }
      if (method === "POST" || method === "PUT") {
        const parsed = await readJsonBody(req);
        if (!parsed.ok) {
          sendText(res, parsed.code, parsed.error);
          return;
        }
        const delta = (parsed.data as any)?.changes;
        if (method === "POST" && delta) {
          if (
            !Array.isArray(delta.upsert) ||
            !Array.isArray(delta.deleteIds) ||
            !delta.upsert.every((a: any) => a && typeof a.id === "string") ||
            !delta.deleteIds.every((id: any) => typeof id === "string")
          ) {
            sendText(res, 400, "Invalid annotation changes");
            return;
          }
          const annotations = await enqueueWrite(() => {
            const current = loadAnnotations(statePaths).filter(
              (a) => !delta.deleteIds.includes(a.id),
            );
            for (const a of delta.upsert) {
              const index = current.findIndex(
                (existing) => existing.id === a.id,
              );
              if (index < 0) current.push(a);
              else current[index] = a;
            }
            saveAnnotations(statePaths, current);
            return current;
          });
          scheduleHumanAutosave();
          sendJson(req, res, 200, { ok: true, annotations });
          return;
        }
        const payload = parsed.data as Record<string, unknown> | Annotation[];
        const items = Array.isArray(payload)
          ? payload
          : payload &&
              typeof payload === "object" &&
              Array.isArray(payload.annotations)
            ? (payload.annotations as Annotation[])
            : null;
        if (!items || !items.every((x) => x && typeof x === "object")) {
          sendText(res, 400, "Expected list of annotation objects");
          return;
        }
        const finalItems = await enqueueWrite(() => {
          const merged =
            method === "PUT"
              ? sortAnnotations(items)
              : mergeAnnotations(loadAnnotations(statePaths), items);
          saveAnnotations(statePaths, merged);
          return merged;
        });
        scheduleHumanAutosave();
        sendJson(req, res, 200, {
          ok: true,
          count: finalItems.length,
          annotations: finalItems,
        });
        return;
      }
      sendText(res, 405, "Method Not Allowed");
      return;
    }

    if (cleanPath === "/api/draft") {
      if (method === "GET") {
        const draft = await enqueueWrite(() => loadDraft(statePaths));
        sendJson(req, res, 200, { draft });
        return;
      }
      if (method === "POST" || method === "PUT") {
        const parsed = await readJsonBody(req);
        if (!parsed.ok) {
          sendText(res, parsed.code, parsed.error);
          return;
        }
        const raw = parsed.data as Record<string, unknown>;
        const incoming =
          raw &&
          typeof raw === "object" &&
          "draft" in raw &&
          raw.draft &&
          typeof raw.draft === "object"
            ? (raw.draft as Partial<DraftState>)
            : (raw as Partial<DraftState>);
        if (!incoming || typeof incoming !== "object") {
          sendText(res, 400, "Expected draft object");
          return;
        }
        const finalDraft = await enqueueWrite(() => {
          const merged =
            method === "PUT"
              ? normalizeDraft(incoming)
              : mergeDraft(loadDraft(statePaths), incoming);
          saveDraft(statePaths, merged);
          return merged;
        });
        scheduleHumanAutosave();
        sendJson(req, res, 200, { ok: true, draft: finalDraft });
        return;
      }
      sendText(res, 405, "Method Not Allowed");
      return;
    }

    if (cleanPath === "/api/history" && method === "GET") {
      const qs = new URLSearchParams(
        rawUrl.includes("?") ? rawUrl.split("?", 2)[1] : "",
      );
      const namedOnly = qs.get("named") === "1" || qs.get("named") === "true";
      const all = await enqueueWrite(() =>
        listRevisions(statePaths.stateDir, { namedOnly: false }),
      );
      const filtered = namedOnly
        ? {
            headId: all.headId,
            revisions: all.revisions.filter(
              (r) => Boolean(r.label) || r.trigger === "named",
            ),
          }
        : all;
      sendJson(req, res, 200, {
        ...filtered,
        totalCount: all.revisions.length,
      });
      return;
    }

    if (cleanPath === "/api/history/snapshot" && method === "POST") {
      const parsed = await readJsonBody(req);
      if (!parsed.ok) {
        sendText(res, parsed.code, parsed.error);
        return;
      }
      const bodyObj = (
        parsed.data && typeof parsed.data === "object" ? parsed.data : {}
      ) as Record<string, unknown>;
      const label =
        typeof bodyObj.label === "string" && bodyObj.label.trim()
          ? bodyObj.label.trim()
          : undefined;
      const author =
        bodyObj.author === "agent" || bodyObj.author === "system"
          ? bodyObj.author
          : "human";
      const result = await enqueueWrite(() =>
        captureRevision({
          rootDir,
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
      const rest = cleanPath
        .slice("/api/history/".length)
        .split("/")
        .filter(Boolean);
      const revId = rest[0];
      const action = rest[1] ?? "";
      if (!revId) {
        sendText(res, 400, "Missing revision id");
        return;
      }

      if (!action && method === "GET") {
        const rev = await enqueueWrite(() =>
          getRevision(statePaths.stateDir, revId),
        );
        if (!rev) {
          sendText(res, 404, "Revision not found");
          return;
        }
        sendJson(req, res, 200, { revision: rev });
        return;
      }

      if (action === "diff" && method === "GET") {
        const qs = new URLSearchParams(
          rawUrl.includes("?") ? rawUrl.split("?", 2)[1] : "",
        );
        const against = qs.has("against")
          ? qs.get("against") || null
          : undefined;
        try {
          const diff = await enqueueWrite(() => {
            const targetRev = getRevision(statePaths.stateDir, revId);
            if (!targetRev) throw new Error("Revision not found");
            const fromId = against === undefined ? targetRev.parentId : against;
            return diffRevisions(statePaths.stateDir, fromId, revId);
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
        const qs = new URLSearchParams(
          rawUrl.includes("?") ? rawUrl.split("?", 2)[1] : "",
        );
        const relPath = qs.get("path") ?? "";
        if (!relPath) {
          sendText(res, 400, "Missing path query param");
          return;
        }
        const content = await enqueueWrite(() =>
          readRevisionFile(statePaths.stateDir, revId, relPath),
        );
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
        const bodyObj = (
          parsed.data && typeof parsed.data === "object" ? parsed.data : {}
        ) as Record<string, unknown>;
        const label = typeof bodyObj.label === "string" ? bodyObj.label : "";
        const updated = await enqueueWrite(() =>
          labelRevision(statePaths.stateDir, revId, label),
        );
        if (!updated) {
          sendText(res, 404, "Revision not found");
          return;
        }
        sendJson(req, res, 200, { ok: true, revision: updated });
        return;
      }

      if (action === "restore" && method === "POST") {
        const parsed = await readJsonBody(req);
        if (!parsed.ok) {
          sendText(res, parsed.code, parsed.error);
          return;
        }
        const bodyObj = (
          parsed.data && typeof parsed.data === "object" ? parsed.data : {}
        ) as Record<string, unknown>;
        const includeAnnotations = Boolean(bodyObj.includeAnnotations);
        const files = Array.isArray(bodyObj.files)
          ? bodyObj.files.map(String)
          : undefined;
        try {
          const result = await enqueueWrite(async () => {
            suppressWatchUntil = Date.now() + 2000;
            const restored = restoreRevision({
              rootDir,
              stateDir: statePaths.stateDir,
              revId,
              includeAnnotations,
              files,
              pdfPath: activePdfPath ?? undefined,
            });
            if (serverMode === "latex" && texEntry) {
              await triggerLatexCompile();
            }
            return restored;
          });
          sendJson(req, res, 200, { ok: true, ...result });
        } catch (err) {
          sendText(res, 404, (err as Error).message);
        }
        return;
      }

      sendText(res, 404, "Not Found");
      return;
    }

    if (
      cleanPath === "/__galley/document.pdf" &&
      (method === "GET" || method === "HEAD")
    ) {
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

    if (
      isPdfLike &&
      (cleanPath === "/__galley/proof" ||
        cleanPath === "/" ||
        cleanPath === "/index.html")
    ) {
      const viewerPath = join(clientDir, "pdf-studio.html");
      if (!existsSync(viewerPath)) {
        sendText(res, 404, "Missing PDF studio viewer");
        return;
      }
      const body = readFileSync(viewerPath);
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-cache, no-store, must-revalidate",
        "Content-Length": String(body.length),
      });
      res.end(method === "HEAD" ? undefined : body);
      return;
    }

    if (cleanPath === "/__galley/legacy" && method === "GET" && !isPdfLike) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        injectStudioAssets(readFileSync(join(rootDir, documentEntry), "utf8")),
      );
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
          "pdf-studio.js",
          "pdf-studio.css",
          "editor.js",
          "editor.css",
          "editor-feedback.js",
          "document-tools.js",
          "review-ui.js",
          "proof-inline.js",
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

    // Static file resolution with path traversal guard
    const rel =
      cleanPath === "/" ? documentEntry : cleanPath.replace(/^\/+/, "");
    const candidate = resolve(rootDir, normalize(rel));
    if (candidate !== rootDir && !candidate.startsWith(`${rootDir}/`)) {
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
    if (injectStudio && (ext === ".html" || ext === ".htm")) {
      body = Buffer.from(injectStudioAssets(body.toString("utf8")), "utf8");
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
    console.log(`Sync state  : ${statePaths.stateDir}`);
  }

  return {
    server,
    url,
    host,
    port: actualPort,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        closed = true;
        for (const session of editors.values()) session.close();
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
