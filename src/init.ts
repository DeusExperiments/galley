import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface InitOptions {
  targetDir: string;
  title?: string;
  force?: boolean;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

const SAMPLE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 820 210" role="img" aria-label="Galley human-and-agent editorial loop">
  <rect x="0" y="0" width="820" height="210" rx="10" fill="#fbf9f5" stroke="#e5dfd5"/>
  <rect x="30" y="54" width="165" height="96" rx="8" fill="#ffffff" stroke="#d6cec2" stroke-width="1.5"/>
  <text x="112" y="92" text-anchor="middle" font-family="system-ui, sans-serif" font-size="14" font-weight="700" fill="#18181b">1. Draft HTML</text>
  <text x="112" y="114" text-anchor="middle" font-family="system-ui, sans-serif" font-size="11.5" fill="#52525b">Clean semantic article</text>
  <text x="112" y="131" text-anchor="middle" font-family="system-ui, sans-serif" font-size="11.5" fill="#52525b">+ SVG figures</text>

  <line x1="195" y1="102" x2="225" y2="102" stroke="#9a3412" stroke-width="2"/>
  <polygon points="225,97 235,102 225,107" fill="#9a3412"/>

  <rect x="235" y="54" width="165" height="96" rx="8" fill="#fff7ed" stroke="#ea580c" stroke-width="1.5"/>
  <text x="317" y="92" text-anchor="middle" font-family="system-ui, sans-serif" font-size="14" font-weight="700" fill="#9a3412">2. Review &amp; Mark</text>
  <text x="317" y="114" text-anchor="middle" font-family="system-ui, sans-serif" font-size="11.5" fill="#52525b">Highlights, inline edits,</text>
  <text x="317" y="131" text-anchor="middle" font-family="system-ui, sans-serif" font-size="11.5" fill="#52525b">WYSIWYG on localhost</text>

  <line x1="400" y1="102" x2="430" y2="102" stroke="#9a3412" stroke-width="2"/>
  <polygon points="430,97 440,102 430,107" fill="#9a3412"/>

  <rect x="440" y="54" width="165" height="96" rx="8" fill="#ffffff" stroke="#d6cec2" stroke-width="1.5"/>
  <text x="522" y="92" text-anchor="middle" font-family="system-ui, sans-serif" font-size="14" font-weight="700" fill="#18181b">3. Agent Sync</text>
  <text x="522" y="114" text-anchor="middle" font-family="system-ui, sans-serif" font-size="11.5" fill="#52525b">annotations.md</text>
  <text x="522" y="131" text-anchor="middle" font-family="system-ui, sans-serif" font-size="11.5" fill="#52525b">+ draft.md</text>

  <line x1="605" y1="102" x2="635" y2="102" stroke="#0f766e" stroke-width="2"/>
  <polygon points="635,97 645,102 635,107" fill="#0f766e"/>

  <rect x="645" y="54" width="145" height="96" rx="8" fill="#f0fdfa" stroke="#0f766e" stroke-width="1.5"/>
  <text x="717" y="92" text-anchor="middle" font-family="system-ui, sans-serif" font-size="14" font-weight="700" fill="#0f766e">4. Bake &amp; Verify</text>
  <text x="717" y="114" text-anchor="middle" font-family="system-ui, sans-serif" font-size="11.5" fill="#52525b">Zero-chrome HTML</text>
  <text x="717" y="131" text-anchor="middle" font-family="system-ui, sans-serif" font-size="11.5" fill="#52525b">+ automated checks</text>
</svg>
`;

export function initArticle(opts: InitOptions): { dir: string; files: string[] } {
  const dir = resolve(opts.targetDir);
  const title = opts.title?.trim() || "Writing Technical Articles With Coding Agents";
  const indexHtml = join(dir, "index.html");
  if (existsSync(indexHtml) && !opts.force) {
    throw new Error(`Refusing to overwrite existing ${indexHtml} (pass --force to overwrite)`);
  }

  const assetsDir = join(dir, "assets");
  const dataDir = join(dir, "data");
  mkdirSync(assetsDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const here = dirname(fileURLToPath(import.meta.url));
  const clientDir = resolve(here, "client");
  copyFileSync(join(clientDir, "editorial.css"), join(assetsDir, "editorial.css"));
  copyFileSync(join(clientDir, "reader.js"), join(assetsDir, "reader.js"));

  const svgPath = join(assetsDir, "workflow.svg");
  writeFileSync(svgPath, SAMPLE_SVG, "utf8");

  const ledger = {
    schema: "galley.claim_ledger/v1",
    claims: [
      {
        id: "loop-steps",
        claim: "Galley editorial workflow runs in four stages from draft to verified static export",
        value: "4 stages (Draft HTML, Review & Mark, Agent Sync, Bake & Verify)",
        source: "assets/workflow.svg",
        status: "verified",
      },
    ],
  };
  const ledgerPath = join(dataDir, "claim_ledger.json");
  writeFileSync(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`, "utf8");

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <link rel="stylesheet" href="assets/editorial.css">
</head>
<body>
  <header class="article-hero">
    <div class="hero-inner">
      <div class="hero-kicker">Research Note</div>
      <h1>${escapeHtml(title)}</h1>
      <p class="article-deck">A local-first proof sheet where human taste and coding agents collaborate without mangling prose or leaking review chrome into production.</p>
    </div>
  </header>

  <div class="page-shell">
    <nav class="toc-rail" aria-label="Article sections">
      <div class="toc-title">Contents</div>
      <ul class="toc-list">
        <li><a href="#why-galley">Why a Local Proof Sheet</a></li>
        <li><a href="#workflow">The Four-Stage Loop</a></li>
        <li><a href="#publishing">Baking Zero-Chrome Output</a></li>
      </ul>
    </nav>

    <main class="article-main">
      <p>Writing a serious technical essay alongside a coding agent quickly hits a friction wall when every revision happens through raw diffs or pasted chat blocks. You want to read the piece at publication typography, point at an exact paragraph, mark what feels off, and keep every number tied to a receipt.</p>

      <h2 id="why-galley">Why a Local Proof Sheet</h2>
      <p>When you open this directory with <code>galley serve</code>, Galley injects a dev-only proof layer on the fly. Every paragraph receives a stable <code>¶N</code> anchor, text selections support color highlights, margin comments, and inline replacements, and clicking <strong>Edit Page</strong> unlocks full WYSIWYG editing for titles, headings, splits, merges, and new sections.</p>

      <h2 id="workflow">The Four-Stage Loop</h2>
      <figure class="stage-diagram" id="fig-1">
        <div class="stage-diagram-label"><a class="ref-tag" href="#fig-1">Figure 1</a> Editorial Proof Loop</div>
        <img src="assets/workflow.svg" alt="Four-stage Galley editorial workflow from Draft HTML through Review and Agent Sync to Bake and Verify">
        <figcaption><strong>Figure 1:</strong> Every margin comment and free-form edit syncs atomically to structured JSON and Markdown files so any coding agent can read your exact instructions.</figcaption>
      </figure>
      <p>Because Galley writes both structured JSON and plain Markdown on every edit, you never lose work on reload and your agent never has to guess which sentence you meant. Reference a paragraph by its <code>¶N</code> number or let the agent read the entire feedback bundle directly.</p>

      <h2 id="publishing">Baking Zero-Chrome Output</h2>
      <p>Before shipping to GitHub Pages or any static host, run <code>galley bake</code> to fold your free-form edits into clean HTML and Markdown, then run <code>galley verify</code> to catch private paths, missing assets, broken SVGs, duplicate sentences, or heading drift. Learn more at <a href="https://github.com/DeusExperiments/galley">DeusExperiments/galley</a>.</p>
    </main>
  </div>

  <script src="assets/reader.js" defer></script>
</body>
</html>
`;
  writeFileSync(indexHtml, html, "utf8");

  const md = `# ${title}

> A local-first proof sheet where human taste and coding agents collaborate without mangling prose or leaking review chrome into production.

Writing a serious technical essay alongside a coding agent quickly hits a friction wall when every revision happens through raw diffs or pasted chat blocks. You want to read the piece at publication typography, point at an exact paragraph, mark what feels off, and keep every number tied to a receipt.

## Why a Local Proof Sheet

When you open this directory with \`galley serve\`, Galley injects a dev-only proof layer on the fly. Every paragraph receives a stable \`¶N\` anchor, text selections support color highlights, margin comments, and inline replacements, and clicking **Edit Page** unlocks full WYSIWYG editing for titles, headings, splits, merges, and new sections.

## The Four-Stage Loop

![Four-stage Galley editorial workflow from Draft HTML through Review and Agent Sync to Bake and Verify](assets/workflow.svg)

*Figure 1: Every margin comment and free-form edit syncs atomically to structured JSON and Markdown files so any coding agent can read your exact instructions.*

Because Galley writes both structured JSON and plain Markdown on every edit, you never lose work on reload and your agent never has to guess which sentence you meant. Reference a paragraph by its \`¶N\` number or let the agent read the entire feedback bundle directly.

## Baking Zero-Chrome Output

Before shipping to GitHub Pages or any static host, run \`galley bake\` to fold your free-form edits into clean HTML and Markdown, then run \`galley verify\` to catch private paths, missing assets, broken SVGs, duplicate sentences, or heading drift. Learn more at [DeusExperiments/galley](https://github.com/DeusExperiments/galley).
`;
  const indexMd = join(dir, "index.md");
  writeFileSync(indexMd, md, "utf8");

  return {
    dir,
    files: [
      indexHtml,
      indexMd,
      join(assetsDir, "editorial.css"),
      join(assetsDir, "reader.js"),
      svgPath,
      ledgerPath,
    ],
  };
}
