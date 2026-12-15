#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { bakeArticle } from "./bake.js";
import {
  captureRevision,
  diffRevisions,
  formatDiffMarkdown,
  listRevisions,
  restoreRevision,
} from "./history.js";
import { initArticle } from "./init.js";
import { startServer } from "./server.js";
import { formatFeedbackBundle, resolveStatePaths } from "./state.js";
import { verifyArticle } from "./verify.js";

const HELP = `galley — Local-first editorial proof studio for writing technical articles with coding agents

Usage:
  galley init <dir> [--title "..."] [--force]
      Scaffold a starter article with editorial theme, SVG figure, and claim ledger.

  galley serve [dir|file.pdf] [--port 8766] [--host 127.0.0.1] [--state-dir .galley] [--pdf <file.pdf>] [--no-inject]
      Start the loopback review & WYSIWYG studio server (HTML or PDF + SyncTeX) with live JSON + Markdown sync.

  galley bake [dir] [--out dist] [--state-dir .galley] [--no-md]
      Apply .galley/draft.json edits into clean zero-chrome static HTML (+ synced index.md).

  galley verify [dir] [--strict] [--json] [--forbid <marker>]
      Run pre-publish checks: privacy leaks, assets, SVG bounds, duplicate sentences, MD↔HTML parity, claim ledger.

  galley feedback [dir] [--state-dir .galley] [--out <file.md>]
      Print or export an agent-ready Markdown bundle of annotations and draft edits.

  galley history <list|save|diff|restore> [dir] [args...]
      Inspect, save named milestones, diff, or non-destructively restore document versions.
`;

interface ParsedArgs {
  cmd: string;
  positionals: string[];
  flags: Map<string, string[]>;
  booleans: Set<string>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string[]>();
  const booleans = new Set<string>();
  const valueFlags = new Set(["--title", "--port", "--host", "--state-dir", "--out", "--forbid", "--label", "--file", "--pdf"]);

  let i = 0;
  while (i < argv.length) {
    const tok = argv[i];
    if (tok === "-h" || tok === "--help") {
      booleans.add("--help");
      i += 1;
    } else if (valueFlags.has(tok)) {
      const val = argv[i + 1];
      if (val === undefined) throw new Error(`Missing value for ${tok}`);
      const list = flags.get(tok) ?? [];
      list.push(val);
      flags.set(tok, list);
      i += 2;
    } else if (tok.startsWith("--") && tok.includes("=")) {
      const eq = tok.indexOf("=");
      const k = tok.slice(0, eq);
      const v = tok.slice(eq + 1);
      const list = flags.get(k) ?? [];
      list.push(v);
      flags.set(k, list);
      i += 1;
    } else if (tok.startsWith("--")) {
      booleans.add(tok);
      i += 1;
    } else {
      positionals.push(tok);
      i += 1;
    }
  }

  const cmd = positionals.shift() ?? "";
  return { cmd, positionals, flags, booleans };
}

function getFlag(parsed: ParsedArgs, name: string): string | undefined {
  const vals = parsed.flags.get(name);
  return vals && vals.length > 0 ? vals[vals.length - 1] : undefined;
}

export async function runCli(argv: string[]): Promise<number> {
  const parsed = parseArgs(argv);
  if (!parsed.cmd || parsed.booleans.has("--help") || parsed.cmd === "help") {
    console.log(HELP.trimEnd());
    return 0;
  }

  if (parsed.cmd === "init") {
    const target = parsed.positionals[0];
    if (!target) {
      console.error("Usage: galley init <dir> [--title \"...\"] [--force]");
      return 2;
    }
    const res = initArticle({
      targetDir: target,
      title: getFlag(parsed, "--title"),
      force: parsed.booleans.has("--force"),
    });
    console.log(`Initialized Galley article in ${res.dir} (${res.files.length} files).`);
    console.log(`Next: galley serve ${target}`);
    return 0;
  }

  if (parsed.cmd === "serve") {
    const dir = parsed.positionals[0] ?? ".";
    const port = Number(getFlag(parsed, "--port") ?? "8766");
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      console.error(`Invalid port: ${port}`);
      return 2;
    }
    const host = getFlag(parsed, "--host") ?? "127.0.0.1";
    const running = await startServer({
      articleDir: dir,
      host,
      port,
      stateDir: getFlag(parsed, "--state-dir") ?? ".galley",
      injectStudio: !parsed.booleans.has("--no-inject"),
      pdfFile: getFlag(parsed, "--pdf"),
    });

    const shutdown = async () => {
      await running.close();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    await new Promise(() => {});
    return 0;
  }

  if (parsed.cmd === "bake") {
    const dir = parsed.positionals[0] ?? ".";
    const out = getFlag(parsed, "--out") ?? resolve(dir, "dist");
    const res = bakeArticle({
      articleDir: dir,
      outDir: out,
      stateDir: getFlag(parsed, "--state-dir") ?? ".galley",
      writeMarkdown: !parsed.booleans.has("--no-md"),
    });
    console.log(`Baked clean static article -> ${res.outDir}`);
    console.log(
      `Applied: meta=${res.applied.meta}, headings=${res.applied.headings}, sections=${res.applied.sections}, blocks=${res.applied.blocks}, inserts=${res.applied.inserts}, stripped=${res.applied.strippedStudioNodes}`,
    );
    return 0;
  }

  if (parsed.cmd === "verify") {
    const dir = parsed.positionals[0] ?? ".";
    const report = verifyArticle({
      articleDir: dir,
      forbidMarkers: parsed.flags.get("--forbid") ?? [],
      strict: parsed.booleans.has("--strict"),
    });
    if (parsed.booleans.has("--json")) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      for (const chk of report.checks) {
        const tag = chk.ok ? "PASS" : "FAIL";
        console.log(`[${tag}] ${chk.name}: ${chk.details}`);
        for (const w of chk.warnings) console.log(`  WARN: ${w}`);
        for (const e of chk.errors) console.error(`  ERR : ${e}`);
      }
      console.log(report.ok ? "galley verify: PASS" : "galley verify: FAIL");
    }
    return report.ok ? 0 : 1;
  }

  if (parsed.cmd === "feedback") {
    const dir = resolve(parsed.positionals[0] ?? ".");
    const paths = resolveStatePaths(dir, getFlag(parsed, "--state-dir") ?? ".galley");
    const bundle = formatFeedbackBundle(paths);
    const outPath = getFlag(parsed, "--out");
    if (outPath) {
      writeFileSync(resolve(outPath), bundle, "utf8");
      console.log(`Wrote feedback bundle -> ${resolve(outPath)}`);
    } else {
      process.stdout.write(bundle);
    }
    return 0;
  }

  if (parsed.cmd === "history") {
    const sub = parsed.positionals[0] ?? "list";
    const dir = resolve(parsed.positionals[1] ?? ".");
    const paths = resolveStatePaths(dir, getFlag(parsed, "--state-dir") ?? ".galley");

    if (sub === "list") {
      const res = listRevisions(paths.stateDir, { namedOnly: parsed.booleans.has("--named") });
      if (parsed.booleans.has("--json")) {
        console.log(JSON.stringify(res, null, 2));
      } else if (res.revisions.length === 0) {
        console.log("No revisions recorded yet.");
      } else {
        for (const rev of res.revisions) {
          const head = rev.id === res.headId ? " *" : "";
          const label = rev.label ? ` "${rev.label}"` : "";
          console.log(
            `${rev.id}${head} [${rev.author}/${rev.trigger}] +${rev.summary.wordsAdded}/-${rev.summary.wordsRemoved}w${label}`,
          );
        }
      }
      return 0;
    }

    if (sub === "save") {
      const label = getFlag(parsed, "--label");
      const res = captureRevision({
        rootDir: dir,
        stateDir: paths.stateDir,
        author: "human",
        trigger: label ? "named" : "autosave",
        label,
        force: parsed.booleans.has("--force"),
      });
      console.log(`${res.created ? "Saved" : "Updated"} ${res.revision.id}${res.revision.label ? ` ("${res.revision.label}")` : ""}`);
      return 0;
    }

    if (sub === "diff") {
      const a = parsed.positionals[2];
      const b = parsed.positionals[3];
      if (!a) {
        console.error("Usage: galley history diff <dir> <revId> [otherRevId]");
        return 2;
      }
      const diff = b ? diffRevisions(paths.stateDir, a, b) : diffRevisions(paths.stateDir, undefined as unknown as null, a);
      if (parsed.booleans.has("--json")) {
        console.log(JSON.stringify(diff, null, 2));
      } else {
        process.stdout.write(formatDiffMarkdown(diff));
      }
      return 0;
    }

    if (sub === "restore") {
      const revId = parsed.positionals[2];
      if (!revId) {
        console.error("Usage: galley history restore <dir> <revId> [--with-annotations] [--file <path>]");
        return 2;
      }
      const res = restoreRevision({
        rootDir: dir,
        stateDir: paths.stateDir,
        revId,
        includeAnnotations: parsed.booleans.has("--with-annotations"),
        files: parsed.flags.get("--file"),
      });
      console.log(`Restored ${revId} -> new revision ${res.revision.id} (${res.restoredFiles.length} file(s))`);
      return 0;
    }

    console.error(`Unknown history subcommand: ${sub}`);
    return 2;
  }

  console.error(`Unknown command: ${parsed.cmd}\nRun 'galley --help' for usage.`);
  return 2;
}

const isMain =
  process.argv[1] &&
  (process.argv[1].endsWith("/cli.js") ||
    process.argv[1].endsWith("\\cli.js") ||
    process.argv[1].endsWith("/galley") ||
    process.argv[1].endsWith("\\galley"));

if (isMain) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exit(code);
    })
    .catch((err) => {
      console.error(`galley error: ${(err as Error).message}`);
      process.exit(1);
    });
}
