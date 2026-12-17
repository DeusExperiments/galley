import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  realpathSync,
  writeFileSync,
  readdirSync,
} from "node:fs";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

export interface MediaAsset {
  path: string;
  name: string;
  kind: string;
}
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const python =
  process.env.GALLEY_FIGKIT_PYTHON ||
  join(
    packageRoot,
    ".galley-tools",
    "figkit",
    process.platform === "win32" ? "Scripts/python.exe" : "bin/python",
  );
const worker = join(packageRoot, "scripts", "media-worker.py");
export function mediaReady() {
  return existsSync(python);
}
function directory(root: string) {
  const actual = realpathSync(root);
  for (const p of [join(root, "assets"), join(root, "assets", "galley")]) {
    if (existsSync(p) && !realpathSync(p).startsWith(actual + sep))
      throw new Error("Media folders must stay inside the article directory.");
    mkdirSync(p, { recursive: true });
  }
  return join(root, "assets", "galley");
}
function asset(path: string): MediaAsset {
  return {
    path: `assets/galley/${basename(path)}`,
    name: basename(path),
    kind: extname(path).slice(1),
  };
}
export function listMedia(root: string) {
  return readdirSync(directory(root))
    .filter((n) => /\.(png|jpe?g|gif|webp)$/i.test(n))
    .map((n) => asset(n));
}
export function uploadMedia(root: string, name: string, encoded: string) {
  if (
    typeof name !== "string" ||
    typeof encoded !== "string" ||
    encoded.length > 12_000_000
  )
    throw new Error("Choose an image smaller than 8 MiB.");
  const data = Buffer.from(encoded, "base64");
  let extension = "";
  if (
    data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  )
    extension = ".png";
  else if (data.subarray(0, 3).equals(Buffer.from([255, 216, 255])))
    extension = ".jpg";
  else if (/^GIF8[79]a/.test(data.subarray(0, 6).toString()))
    extension = ".gif";
  else if (
    data.subarray(0, 4).toString() === "RIFF" &&
    data.subarray(8, 12).toString() === "WEBP"
  )
    extension = ".webp";
  if (!extension || data.length > 8 * 1024 * 1024)
    throw new Error(
      "Supported uploads: PNG, JPEG, WebP, and GIF, up to 8 MiB.",
    );
  const stem =
    basename(name, extname(name))
      .replace(/[^a-zA-Z0-9_-]/g, "-")
      .slice(0, 60) || "image";
  const path = join(
    directory(root),
    `${stem}-${randomUUID().slice(0, 8)}${extension}`,
  );
  writeFileSync(path, data, { flag: "wx" });
  return asset(path);
}
export function validateFigureSpec(spec: any) {
  const mapping = (value: any) =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  if (!mapping(spec) || JSON.stringify(spec).length > 100000)
    throw new Error("Figure specification is missing or too large.");
  const visit = (obj: any) => {
    if (!obj || typeof obj !== "object") return;
    for (const [key, value] of Object.entries(obj)) {
      if (
        ["plugins", "$file", "image", "path", "font_path", "font", "__proto__", "constructor", "prototype"].includes(key)
      )
        throw new Error(
          `Figure specs cannot load external files or plugins (${key}). Use inline data.`,
        );
      visit(value);
    }
  };
  // Output paths/formats are chosen by Galley, never by a model.
  const clean = JSON.parse(JSON.stringify(spec));
  delete clean.output;
  // Keep earlier saved Galley specifications usable through Figkit's native API.
  if (Object.hasOwn(clean, "frames")) {
    if (Object.hasOwn(clean, "animation"))
      throw new Error("Use animation.frames, not both animation and frames.");
    if (!Array.isArray(clean.frames)) throw new Error("Use 1–16 frames.");
    for (const frame of clean.frames) {
      if (!mapping(frame)) throw new Error("Each frame must be a figure specification.");
      delete frame.output;
    }
    clean.animation = { frames: clean.frames, duration: 500, loop: 0 };
    delete clean.frames;
  }
  visit(clean);
  const animated = Object.hasOwn(clean, "animation");
  if (animated && !mapping(clean.animation))
    throw new Error("Animation must be an object with frames.");
  const frames = animated ? clean.animation.frames : [clean];
  if (!Array.isArray(frames) || frames.length < 1 || frames.length > 16)
    throw new Error("Use 1–16 frames.");
  if (animated && clean.animation.size !== undefined &&
      (!Array.isArray(clean.animation.size) || clean.animation.size.length !== 2 ||
       clean.animation.size.some((n: any) => !Number.isInteger(n) || n < 1 || n > 1920)))
    throw new Error("Animation size must be two pixel dimensions from 1–1920.");
  // Match Figkit's independent deep-merge semantics before checking each frame's limits.
  const merge = (base: any, override: any): any => {
    if (!mapping(base) || !mapping(override)) return structuredClone(override);
    const result = structuredClone(base);
    for (const [key, value] of Object.entries(override))
      result[key] = merge(result[key], value);
    return result;
  };
  const { animation: _animation, ...base } = clean;
  const validated = frames.map((override: any) => {
    if (!mapping(override)) throw new Error("Each frame must be a figure specification.");
    if (animated && (Object.hasOwn(override, "animation") || Object.hasOwn(override, "output")))
      throw new Error("Animation and output settings belong at the top level.");
    const frame = animated ? merge(base, override) : override;
    if (
      !Array.isArray(frame.panels) ||
      frame.panels.length < 1 ||
      frame.panels.length > 6
    )
      throw new Error("Use 1–6 panels per figure.");
    const size = frame.figure?.size || [8, 5],
      grid = frame.figure?.grid || [1, frame.panels.length];
    if (
      !Array.isArray(size) || size.length !== 2 ||
      size.some((n: any) => typeof n !== "number" || n < 1 || n > 16) ||
      !Array.isArray(grid) || grid.length !== 2 ||
      grid.some((n: any) => !Number.isInteger(n) || n < 1 || n > 6)
    )
      throw new Error("Figure dimensions exceed the supported range.");
    frame.figure = { ...frame.figure, size };
    return frame;
  });
  // Full frames avoid applying base defaults differently in the renderer.
  return animated
    ? { animation: { ...clean.animation, frames: validated } }
    : validated[0];
}
async function execute(job: any, signal?: AbortSignal): Promise<any> {
  if (!mediaReady())
    throw new Error(
      "Figkit is not ready. Run npm run setup:media, then restart Galley.",
    );
  return new Promise((resolvePromise, reject) => {
    const child = spawn(python, [worker], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, FIGKIT_PLUGINS: "", MPLBACKEND: "Agg" },
      signal,
    });
    let out = "",
      err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 90000);
    child.stdout.on("data", (b) => {
      out += b;
      if (out.length > 2_000_000) child.kill("SIGKILL");
    });
    child.stderr.on("data", (b) => {
      err = (err + b).slice(-3000);
    });
    child.stdin.on("error", () => {});
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(err || "Media rendering stopped."));
      else {
        try {
          resolvePromise(JSON.parse(out));
        } catch {
          reject(new Error("Invalid Figkit response"));
        }
      }
    });
    child.stdin.end(JSON.stringify(job));
  });
}
let guide: Promise<string> | undefined;
export function figureGuide() {
  return (guide ??= execute({ kind: "guide", output: "" })
    .then((r) => JSON.stringify(r))
    .catch((e) => {
      guide = undefined;
      throw e;
    }));
}
export async function renderFigure(
  root: string,
  spec: any,
  signal?: AbortSignal,
) {
  const clean = validateFigureSpec(spec),
    output = join(directory(root), `figure-${randomUUID().slice(0, 8)}`);
  writeFileSync(output + ".json", JSON.stringify(clean, null, 2));
  const result = await execute({ kind: "figure", output, spec: clean }, signal);
  return result.files.map((p: string) => asset(p)) as MediaAsset[];
}
export async function assembleGif(
  root: string,
  paths: string[],
  duration: number,
) {
  if (
    !Array.isArray(paths) ||
    paths.length < 2 ||
    paths.length > 16 ||
    !Number.isInteger(duration) ||
    duration < 50 ||
    duration > 5000
  )
    throw new Error("Choose 2–16 images and a frame duration of 50–5000 ms.");
  const dir = realpathSync(directory(root));
  const frames = paths.map((p) => {
    if (typeof p !== "string") throw new Error("Invalid frame");
    const abs = realpathSync(resolve(root, p));
    if (!abs.startsWith(dir + sep) || !/[.](png|jpe?g|webp)$/i.test(abs))
      throw new Error("Choose uploaded images from this article.");
    return abs;
  });
  const result = await execute({
    kind: "gif",
    output: join(dir, `animation-${randomUUID().slice(0, 8)}`),
    frames,
    duration,
  });
  return result.files.map((p: string) => asset(p)) as MediaAsset[];
}

export async function latexMedia(root: string, path: string) {
  const dir = realpathSync(directory(root)),
    file = realpathSync(resolve(root, path));
  if (!file.startsWith(dir + sep) || !/[.](png|jpe?g|webp|gif)$/i.test(file))
    throw new Error("Choose an image from this article.");
  if (/\.(png|jpe?g)$/i.test(file)) return asset(file);
  const result = await execute({
    kind: "poster",
    output: join(dir, `poster-${randomUUID().slice(0, 8)}.png`),
    frames: [file],
  });
  return asset(result.files[0]);
}
