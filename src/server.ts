import { existsSync, readFileSync, statSync, watch, type FSWatcher } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, extname, join, normalize, resolve } from "node:path";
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
import type { Annotation, DraftState } from "./types.js";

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

export function injectStudioAssets(html: string): string {
  let out = html;
  const cssTag = '<link rel="stylesheet" href="/__galley/studio.css" data-galley-injected="1">';
  const histCssTag = '<link rel="stylesheet" href="/__galley/history.css" data-galley-injected="1">';
  const jsTag = '<script src="/__galley/studio.js" defer data-galley-injected="1"></script>';
  const histJsTag = '<script src="/__galley/history.js" defer data-galley-injected="1"></script>';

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
  return out;
}

export async function startServer(opts: ServeOptions): Promise<RunningServer> {
  const rootDir = resolve(opts.articleDir);
  const host = opts.host ?? "127.0.0.1";
  const port = opts.port ?? 8766;
  const injectStudio = opts.injectStudio ?? true;
  const enableHistory = opts.enableHistory ?? true;
  const watchExternal = opts.watchExternal ?? true;
  const statePaths = resolveStatePaths(rootDir, opts.stateDir ?? ".galley");
  const clientDir = getClientAssetDir();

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

  if (enableHistory) {
    captureRevision({
      rootDir,
      stateDir: statePaths.stateDir,
      author: "system",
      trigger: "initial",
    });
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
        if (!isTrackedTextRelPath(norm)) return;
        if (externalEditTimer) clearTimeout(externalEditTimer);
        externalEditTimer = setTimeout(() => {
          externalEditTimer = null;
          if (closed || Date.now() < suppressWatchUntil) return;
          void enqueueWrite(() =>
            captureRevision({
              rootDir,
              stateDir: statePaths.stateDir,
              author: "agent",
              trigger: "external-edit",
            }),
          );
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

    if (method === "OPTIONS") {
      if (
        cleanPath === "/api/annotations" ||
        cleanPath === "/api/draft" ||
        cleanPath === "/api/health" ||
        cleanPath.startsWith("/api/history")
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
        articleDir: rootDir,
        stateDir: statePaths.stateDir,
      });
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
        const payload = parsed.data as Record<string, unknown> | Annotation[];
        const items = Array.isArray(payload)
          ? payload
          : payload && typeof payload === "object" && Array.isArray(payload.annotations)
            ? (payload.annotations as Annotation[])
            : null;
        if (!items || !items.every((x) => x && typeof x === "object")) {
          sendText(res, 400, "Expected list of annotation objects");
          return;
        }
        const finalItems = await enqueueWrite(() => {
          const merged =
            method === "PUT" ? sortAnnotations(items) : mergeAnnotations(loadAnnotations(statePaths), items);
          saveAnnotations(statePaths, merged);
          return merged;
        });
        scheduleHumanAutosave();
        sendJson(req, res, 200, { ok: true, count: finalItems.length, annotations: finalItems });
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
          raw && typeof raw === "object" && "draft" in raw && raw.draft && typeof raw.draft === "object"
            ? (raw.draft as Partial<DraftState>)
            : (raw as Partial<DraftState>);
        if (!incoming || typeof incoming !== "object") {
          sendText(res, 400, "Expected draft object");
          return;
        }
        const finalDraft = await enqueueWrite(() => {
          const merged =
            method === "PUT" ? normalizeDraft(incoming) : mergeDraft(loadDraft(statePaths), incoming);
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
      const qs = new URLSearchParams(rawUrl.includes("?") ? rawUrl.split("?", 2)[1] : "");
      const namedOnly = qs.get("named") === "1" || qs.get("named") === "true";
      const all = await enqueueWrite(() => listRevisions(statePaths.stateDir, { namedOnly: false }));
      const filtered = namedOnly
        ? { headId: all.headId, revisions: all.revisions.filter((r) => Boolean(r.label) || r.trigger === "named") }
        : all;
      sendJson(req, res, 200, { ...filtered, totalCount: all.revisions.length });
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
      const rest = cleanPath.slice("/api/history/".length).split("/").filter(Boolean);
      const revId = rest[0];
      const action = rest[1] ?? "";
      if (!revId) {
        sendText(res, 400, "Missing revision id");
        return;
      }

      if (!action && method === "GET") {
        const rev = await enqueueWrite(() => getRevision(statePaths.stateDir, revId));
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
        const qs = new URLSearchParams(rawUrl.includes("?") ? rawUrl.split("?", 2)[1] : "");
        const relPath = qs.get("path") ?? "";
        if (!relPath) {
          sendText(res, 400, "Missing path query param");
          return;
        }
        const content = await enqueueWrite(() => readRevisionFile(statePaths.stateDir, revId, relPath));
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
        const parsed = await readJsonBody(req);
        if (!parsed.ok) {
          sendText(res, parsed.code, parsed.error);
          return;
        }
        const bodyObj = (parsed.data && typeof parsed.data === "object" ? parsed.data : {}) as Record<string, unknown>;
        const includeAnnotations = Boolean(bodyObj.includeAnnotations);
        const files = Array.isArray(bodyObj.files) ? bodyObj.files.map(String) : undefined;
        try {
          const result = await enqueueWrite(() => {
            suppressWatchUntil = Date.now() + 1500;
            return restoreRevision({
              rootDir,
              stateDir: statePaths.stateDir,
              revId,
              includeAnnotations,
              files,
            });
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

    // Serve injected Galley assets
    if (cleanPath.startsWith("/__galley/") && method === "GET") {
      const name = cleanPath.slice("/__galley/".length);
      if (!["studio.js", "studio.css", "editorial.css", "reader.js", "history.js", "history.css"].includes(name)) {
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
    const rel = cleanPath === "/" ? "index.html" : cleanPath.replace(/^\/+/, "");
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
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      }),
  };
}
