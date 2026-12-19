import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { parseHTML } from "linkedom";
import { articleElements } from "./bake.js";
import { findPrivateReview, inlineHtmlToMd } from "./state.js";
import type { ClaimLedger, VerifyCheckResult, VerifyReport } from "./types.js";

export interface VerifyOptions {
  articleDir: string;
  forbidMarkers?: string[];
  strict?: boolean;
}

const DEFAULT_PRIVATE_MARKERS = [
  ".galley/",
  ".local/",
  "/Users/",
  "/home/",
  "C:\\Users\\",
];

const TEXT_EXTENSIONS = new Set([
  ".html",
  ".htm",
  ".md",
  ".css",
  ".js",
  ".mjs",
  ".json",
  ".svg",
  ".txt",
  ".xml",
]);

function walkFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry.startsWith(".") || entry === "node_modules") continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walkFiles(full, acc);
    else acc.push(full);
  }
  return acc;
}

export function checkNoPrivateLeaks(dir: string, files: string[], extraMarkers: string[], extensions = TEXT_EXTENSIONS): VerifyCheckResult {
  const markers = [...DEFAULT_PRIVATE_MARKERS, ...extraMarkers];
  const errors: string[] = [];
  const review = findPrivateReview(dir);
  if (review) errors.push(`Private review data found in ${review}`);
  let checked = 0;
  for (const file of files) {
    if (!extensions.has(extname(file).toLowerCase())) continue;
    checked += 1;
    const text = readFileSync(file, "utf8");
    const lower = text.toLowerCase();
    for (const m of markers) {
      if (lower.includes(m.toLowerCase())) {
        errors.push(`Forbidden marker ${JSON.stringify(m)} found in ${file}`);
      }
    }
  }
  return {
    name: "privacy-leaks",
    ok: errors.length === 0,
    details: `Scanned ${checked} text files against ${markers.length} forbidden markers.`,
    errors,
    warnings: [],
  };
}

function checkHtmlAssetsAndStudioClean(articleDir: string, html: string, page = "index.html"): VerifyCheckResult {
  const { document } = parseHTML(html);
  const errors: string[] = [];
  const warnings: string[] = [];
  let checkedRefs = 0;

  const checkRef = (attrVal: string | null, context: string) => {
    if (!attrVal) return;
    const trimmed = attrVal.trim();
    if (
      !trimmed ||
      trimmed.startsWith("#") ||
      trimmed.startsWith("http://") ||
      trimmed.startsWith("https://") ||
      trimmed.startsWith("//") ||
      trimmed.startsWith("mailto:") ||
      trimmed.startsWith("data:")
    ) {
      return;
    }
    if (trimmed.startsWith("/__galley/")) {
      errors.push(`Dev-only studio asset ${trimmed} leaked into ${context}`);
      return;
    }
    const clean = trimmed.split("?", 1)[0].split("#", 1)[0];
    const resolved = resolve(articleDir, clean.startsWith("/") ? "." : dirname(page), clean.replace(/^\/+/, ""));
    checkedRefs += 1;
    if (!existsSync(resolved) || statSync(resolved).size === 0) {
      errors.push(`Missing or empty local asset ${JSON.stringify(trimmed)} referenced by ${context} in ${page}`);
    }
  };

  for (const img of Array.from(document.querySelectorAll("img"))) {
    checkRef(img.getAttribute("src"), "<img>");
  }
  for (const image of Array.from(document.querySelectorAll("img[srcset], picture source[srcset]"))) {
    // Commas inside URLs (including data: URLs) are part of the candidate.
    const srcset = image.getAttribute("srcset") ?? "";
    for (const match of srcset.matchAll(/(?:^|,)\s*(\S+?)(?:\s+[^,]*|(?=,(?:\s|$)|$))/g)) {
      checkRef(match[1], "srcset");
    }
  }
  for (const link of Array.from(document.querySelectorAll('link[rel="stylesheet"], link[rel="icon"]'))) {
    checkRef(link.getAttribute("href"), "<link>");
  }
  for (const script of Array.from(document.querySelectorAll("script[src]"))) {
    checkRef(script.getAttribute("src"), "<script>");
  }

  if (document.querySelector(".ann-drawer, .para-num, [data-galley-injected]")) {
    errors.push(`Leftover Galley studio DOM elements found in ${page}`);
  }

  return {
    name: "assets-and-chrome",
    ok: errors.length === 0,
    details: `Verified ${checkedRefs} local asset references and zero studio chrome.`,
    errors,
    warnings,
  };
}

function checkSvgs(files: string[]): VerifyCheckResult {
  const svgs = files.filter((f) => extname(f).toLowerCase() === ".svg");
  const errors: string[] = [];
  const warnings: string[] = [];

  for (const svgPath of svgs) {
    const raw = readFileSync(svgPath, "utf8");
    const openMatch = raw.match(/<svg\b[^>]*>/i);
    if (!openMatch || !raw.includes("</svg>")) {
      errors.push(`${svgPath}: malformed SVG root tags`);
      continue;
    }
    const vbMatch = openMatch[0].match(/viewBox=["']\s*([-\d.]+)\s+([-\d.]+)\s+([\d.]+)\s+([\d.]+)\s*["']/i);
    if (!vbMatch) {
      warnings.push(`${svgPath}: missing viewBox attribute`);
      continue;
    }
    const vx = Number(vbMatch[1]);
    const vy = Number(vbMatch[2]);
    const vw = Number(vbMatch[3]);
    const vh = Number(vbMatch[4]);

    // Check top-level <text x="..." y="..."> coordinates stay inside viewBox (skipping transformed groups)
    const strippedGroups = raw.replace(/<g\b[^>]*transform=[^>]*>[\s\S]*?<\/g>/gi, "");
    const textRe = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
    let m: RegExpExecArray | null;
    while ((m = textRe.exec(strippedGroups)) !== null) {
      const attrs = m[1];
      if (/\btransform=/i.test(attrs)) continue;
      const xm = attrs.match(/\bx=["']([-\d.]+)["']/i);
      const ym = attrs.match(/\by=["']([-\d.]+)["']/i);
      if (xm) {
        const x = Number(xm[1]);
        if (x < vx - 2 || x > vx + vw + 2) {
          errors.push(`${svgPath}: <text> x=${x} outside viewBox [${vx}, ${vx + vw}]`);
        }
      }
      if (ym) {
        const y = Number(ym[1]);
        if (y < vy - 2 || y > vy + vh + 2) {
          errors.push(`${svgPath}: <text> y=${y} outside viewBox [${vy}, ${vy + vh}]`);
        }
      }
    }
  }

  return {
    name: "svg-geometry",
    ok: errors.length === 0,
    details: `Checked ${svgs.length} SVG file(s) for valid markup and viewBox bounds.`,
    errors,
    warnings,
  };
}

function findDuplicateSentences(blocks: string[]): string[] {
  const seen = new Set<string>();
  const dups: string[] = [];
  for (const blk of blocks) {
    for (const sent of blk.split(/(?<=[.!?])\s+/)) {
      const norm = sent.replace(/\s+/g, " ").trim().toLowerCase();
      const words = norm.match(/[a-z0-9]+/g) ?? [];
      if (words.length >= 6) {
        if (seen.has(norm)) dups.push(sent.trim());
        seen.add(norm);
      }
    }
  }
  return dups;
}

function extractHtmlStructure(html: string): {
  headings: string[];
  prose: string[];
  paragraphs: string[];
  extUrls: Set<string>;
} {
  const { document } = parseHTML(html);
  const { root, h1, deck } = articleElements(document);
  const headings: string[] = [];
  const prose: string[] = [];
  const paragraphs: string[] = [];
  const extUrls = new Set<string>();

  for (const a of Array.from(document.querySelectorAll("a[href]"))) {
    if (!root.contains(a) && !deck?.contains(a)) continue;
    const href = a.getAttribute("href") ?? "";
    if (/^https?:\/\//i.test(href)) extUrls.add(href);
  }
  if (h1?.textContent?.trim()) headings.push(h1.textContent.replace(/\s+/g, " ").trim());
  for (const h of Array.from(root.querySelectorAll("h2, h3"))) {
    const t = h.textContent?.replace(/\s+/g, " ").trim();
    if (t) headings.push(t);
  }
  for (const el of Array.from(root.querySelectorAll("p, summary, li, figcaption, aside"))) {
    if (el.closest("pre, table, nav, .widget-box, .table-footnotes")) continue;
    const t = el.textContent?.replace(/\s+/g, " ").trim();
    if (t) prose.push(t);
    if (t && el.matches("p, summary")) paragraphs.push(inlineHtmlToMd(el.innerHTML));
  }
  return { headings, prose, paragraphs, extUrls };
}

function extractMarkdownStructure(md: string): {
  headings: string[];
  prose: string[];
  extUrls: Set<string>;
} {
  const headings: string[] = [];
  const prose: string[] = [];
  const extUrls = new Set<string>();
  let inFence = false;

  for (const rawLine of md.split(/\r?\n/)) {
    const s = rawLine.trim();
    if (s.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    for (const um of s.matchAll(/https?:\/\/[^\s)\]>]+/g)) {
      extUrls.add(um[0]);
    }
    const hm = s.match(/^#{1,3}\s+(.+?)\s*$/);
    if (hm) {
      headings.push(hm[1].trim());
      continue;
    }
    if (!s || s.startsWith("|") || s.startsWith("![") || s.startsWith("<")) continue;
    const clean = s
      .replace(/^>\s*/, "")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
    prose.push(clean);
  }
  return { headings, prose, extUrls };
}

export function checkDuplicatesAndParity(html: string, markdown?: string): VerifyCheckResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  const htmlStruct = extractHtmlStructure(html);
  for (const dup of findDuplicateSentences(htmlStruct.prose)) {
    errors.push(`Duplicate sentence in index.html: ${JSON.stringify(dup)}`);
  }

  if (markdown === undefined) {
    warnings.push("No index.md present; skipped Markdown↔HTML parity check.");
    return {
      name: "duplication-and-parity",
      ok: errors.length === 0,
      details: `Checked ${htmlStruct.prose.length} HTML prose blocks (no index.md).`,
      errors,
      warnings,
    };
  }

  if (htmlStruct.prose.length && !markdown.trim()) errors.push("index.md is empty but index.html contains prose.");
  const normalized = ` ${markdown.replace(/\s+/g, " ")} `;
  for (const paragraph of htmlStruct.paragraphs) {
    if (paragraph && !normalized.includes(` ${paragraph.replace(/\s+/g, " ")} `)) {
      errors.push(`Missing or changed paragraph in index.md: ${JSON.stringify(paragraph.slice(0, 100))}`);
    }
  }
  const mdStruct = extractMarkdownStructure(markdown);
  for (const dup of findDuplicateSentences(mdStruct.prose)) {
    errors.push(`Duplicate sentence in index.md: ${JSON.stringify(dup)}`);
  }

  if (JSON.stringify(mdStruct.headings) !== JSON.stringify(htmlStruct.headings)) {
    errors.push(
      `Heading mismatch between index.md (${mdStruct.headings.length}) and index.html (${htmlStruct.headings.length})`,
    );
  }

  const onlyMd = [...mdStruct.extUrls].filter((u) => !htmlStruct.extUrls.has(u));
  const onlyHtml = [...htmlStruct.extUrls].filter((u) => !mdStruct.extUrls.has(u));
  if (onlyMd.length > 0 || onlyHtml.length > 0) {
    errors.push(
      `External URL mismatch (md-only: ${onlyMd.join(", ") || "none"}; html-only: ${onlyHtml.join(", ") || "none"})`,
    );
  }

  return {
    name: "duplication-and-parity",
    ok: errors.length === 0,
    details: `Verified zero duplicate sentences and exact heading/URL parity across ${htmlStruct.headings.length} headings.`,
    errors,
    warnings,
  };
}

export function checkClaimLedger(articleDir: string): VerifyCheckResult {
  const candidates = [
    join(articleDir, "data", "claim_ledger.json"),
    join(articleDir, "claim_ledger.json"),
  ];
  const ledgerPath = candidates.find((p) => existsSync(p));
  if (!ledgerPath) {
    return {
      name: "claim-ledger",
      ok: true,
      details: "No claim_ledger.json present (optional).",
      errors: [],
      warnings: [],
    };
  }

  const errors: string[] = [];
  try {
    const ledger = JSON.parse(readFileSync(ledgerPath, "utf8")) as ClaimLedger;
    if (!ledger.schema || !Array.isArray(ledger.claims)) {
      errors.push(`${ledgerPath}: missing required top-level 'schema' or 'claims' array`);
    } else {
      const seenIds = new Set<string>();
      for (const c of ledger.claims) {
        if (!c.id || !c.claim || !c.value || !c.source || !c.status) {
          errors.push(`${ledgerPath}: claim ${JSON.stringify(c.id ?? "<missing>")} missing required fields (id, claim, value, source, status)`);
        }
        if (c.id) {
          if (seenIds.has(c.id)) errors.push(`${ledgerPath}: duplicate claim id ${JSON.stringify(c.id)}`);
          seenIds.add(c.id);
        }
      }
    }
    return {
      name: "claim-ledger",
      ok: errors.length === 0,
      details: `Validated ${Array.isArray(ledger.claims) ? ledger.claims.length : 0} claims in ${ledgerPath}.`,
      errors,
      warnings: [],
    };
  } catch (err) {
    return {
      name: "claim-ledger",
      ok: false,
      details: `Failed to parse ${ledgerPath}`,
      errors: [`Invalid JSON in ${ledgerPath}: ${(err as Error).message}`],
      warnings: [],
    };
  }
}

export function verifyArticle(opts: VerifyOptions): VerifyReport {
  const dir = resolve(opts.articleDir);
  const indexHtmlPath = join(dir, "index.html");
  if (!existsSync(indexHtmlPath)) {
    return {
      ok: false,
      dir,
      checks: [
        {
          name: "entrypoint",
          ok: false,
          details: `Missing index.html in ${dir}`,
          errors: [`Missing index.html in ${dir}`],
          warnings: [],
        },
      ],
    };
  }

  const html = readFileSync(indexHtmlPath, "utf8");
  const mdPath = join(dir, "index.md");
  const files = walkFiles(dir);
  const checks: VerifyCheckResult[] = [
    checkNoPrivateLeaks(dir, files, opts.forbidMarkers ?? []),
    checkHtmlAssetsAndStudioClean(dir, html),
    checkSvgs(files),
    checkDuplicatesAndParity(html, existsSync(mdPath) ? readFileSync(mdPath, "utf8") : undefined),
    checkClaimLedger(dir),
  ];
  for (const file of files) {
    if (file === indexHtmlPath || !/\.html?$/i.test(file)) continue;
    const page = relative(dir, file);
    const content = readFileSync(file, "utf8");
    const check = checkHtmlAssetsAndStudioClean(dir, content, page);
    for (const dup of findDuplicateSentences(extractHtmlStructure(content).prose)) {
      check.errors.push(`Duplicate sentence in ${page}: ${JSON.stringify(dup)}`);
      check.ok = false;
    }
    checks.push(check);
  }

  const ok = checks.every((c) => c.ok && (!opts.strict || c.warnings.length === 0));
  return { ok, dir, checks };
}
