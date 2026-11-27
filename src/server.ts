import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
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
  const jsTag = '<script src="/__galley/studio.js" defer data-galley-injected="1"></script>';

  if (!out.includes("/__galley/studio.css")) {
    out = /<\/head>/i.test(out) ? out.replace(/<\/head>/i, `  ${cssTag}\n</head>`) : `${cssTag}\n${out}`;
  }
  if (!out.includes("/__galley/studio.js")) {
    out = /<\/body>/i.test(out) ? out.replace(/<\/body>/i, `  ${jsTag}\n</body>`) : `${out}\n${jsTag}`;
  }
  return out;
}

export async function startServer(opts: ServeOptions): Promise<RunningServer> {
  const rootDir = resolve(opts.articleDir);
  const host = opts.host ?? "127.0.0.1";
  const port = opts.port ?? 8766;
  const injectStudio = opts.injectStudio ?? true;
  const statePaths = resolveStatePaths(rootDir, opts.stateDir ?? ".galley");
  const clientDir = getClientAssetDir();

  // Simple serialized promise chain so concurrent POST/PUT writes stay lossless
  let writeQueue: Promise<void> = Promise.resolve();
  const enqueueWrite = <T>(fn: () => T): Promise<T> => {
    const next = writeQueue.then(fn, fn);
    writeQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const server = createServer(async (req, res) => {
    const method = (req.method ?? "GET").toUpperCase();
    const rawUrl = req.url ?? "/";
    const cleanPath = decodeURIComponent(rawUrl.split("?", 1)[0] || "/");

    if (method === "OPTIONS") {
      if (cleanPath === "/api/annotations" || cleanPath === "/api/draft" || cleanPath === "/api/health") {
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
        sendJson(req, res, 200, { ok: true, draft: finalDraft });
        return;
      }
      sendText(res, 405, "Method Not Allowed");
      return;
    }

    // Serve injected Galley assets
    if (cleanPath.startsWith("/__galley/") && method === "GET") {
      const name = cleanPath.slice("/__galley/".length);
      if (!["studio.js", "studio.css", "editorial.css", "reader.js"].includes(name)) {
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
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      }),
  };
}
