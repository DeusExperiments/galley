import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseHTML } from "linkedom";
import { inlineHtmlToMd, loadDraft, resolveStatePaths } from "./state.js";
import type { BakeResult, DraftState } from "./types.js";

export interface BakeOptions {
  articleDir: string;
  outDir: string;
  stateDir?: string;
  writeMarkdown?: boolean;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function findArticleRoot(document: Document): Element {
  return (
    document.querySelector(".article-main") ??
    document.querySelector("article") ??
    document.querySelector("main") ??
    document.body
  );
}

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "section";
}

function copyStaticDirectory(srcDir: string, dstDir: string, skipNames: Set<string>): void {
  mkdirSync(dstDir, { recursive: true });
  for (const entry of readdirSync(srcDir)) {
    if (skipNames.has(entry) || entry.startsWith(".")) continue;
    const srcPath = join(srcDir, entry);
    const dstPath = join(dstDir, entry);
    if (resolve(srcPath) === resolve(dstDir)) continue;
    const st = statSync(srcPath);
    if (st.isDirectory()) {
      copyStaticDirectory(srcPath, dstPath, skipNames);
    } else {
      cpSync(srcPath, dstPath);
    }
  }
}

export function extractMarkdownFromDocument(document: Document): string {
  const lines: string[] = [];
  const h1 = document.querySelector("h1");
  if (h1?.textContent?.trim()) {
    lines.push(`# ${h1.textContent.trim()}`, "");
  }
  const deck = document.querySelector(".article-deck");
  if (deck?.textContent?.trim()) {
    lines.push(`> ${inlineHtmlToMd(deck.innerHTML)}`, "");
  }

  const root = findArticleRoot(document);
  for (const child of Array.from(root.children)) {
    const tag = child.tagName.toLowerCase();
    if (tag === "h2") {
      lines.push(`## ${child.textContent?.trim() ?? ""}`, "");
    } else if (tag === "h3") {
      lines.push(`### ${child.textContent?.trim() ?? ""}`, "");
    } else if (tag === "p") {
      const md = inlineHtmlToMd(child.innerHTML);
      if (md) lines.push(md, "");
    } else if (tag === "blockquote" || tag === "aside") {
      const md = inlineHtmlToMd(child.innerHTML);
      if (md) lines.push(`> ${md}`, "");
    } else if (tag === "ul" || tag === "ol") {
      Array.from(child.querySelectorAll(":scope > li")).forEach((li, idx) => {
        const prefix = tag === "ol" ? `${idx + 1}. ` : "- ";
        lines.push(`${prefix}${inlineHtmlToMd(li.innerHTML)}`);
      });
      lines.push("");
    } else if (tag === "figure") {
      const img = child.querySelector("img");
      const cap = child.querySelector("figcaption");
      if (img) {
        const alt = img.getAttribute("alt") ?? "";
        const src = img.getAttribute("src") ?? "";
        lines.push(`![${alt}](${src})`, "");
      }
      if (cap) {
        lines.push(`*${inlineHtmlToMd(cap.innerHTML)}*`, "");
      }
    } else if (tag === "pre") {
      const code = child.querySelector("code") ?? child;
      lines.push("```", (code.textContent ?? "").trimEnd(), "```", "");
    } else if (tag === "section" && child.classList.contains("scale-callout")) {
      const p = child.querySelector("p");
      if (p) lines.push(`> ${inlineHtmlToMd(p.innerHTML)}`, "");
    } else if (tag === "div" && child.classList.contains("code-wrap")) {
      const code = child.querySelector("code");
      if (code) lines.push("```", (code.textContent ?? "").trimEnd(), "```", "");
    }
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export function bakeHtmlWithDraft(rawHtml: string, draft: DraftState): {
  html: string;
  markdown: string;
  applied: BakeResult["applied"];
} {
  const { document } = parseHTML(rawHtml);
  const root = findArticleRoot(document);
  const applied: BakeResult["applied"] = {
    meta: false,
    headings: 0,
    sections: 0,
    blocks: 0,
    inserts: 0,
    strippedStudioNodes: 0,
  };

  // Index original paragraphs (matching studio.js numbering rules)
  const origParas = Array.from(root.querySelectorAll("p:not(.article-deck)")).filter(
    (p) => !p.closest(".widget-box") && !p.closest(".table-footnotes"),
  );
  const byKey = new Map<string, Element>();
  origParas.forEach((p, idx) => {
    byKey.set(`orig-${idx + 1}`, p);
  });

  // 1. Meta edits (title & subtitle)
  if (draft.meta.titleHtml || draft.meta.title) {
    const h1 = document.querySelector("h1");
    if (h1) {
      if (draft.meta.titleHtml) h1.innerHTML = draft.meta.titleHtml;
      else h1.textContent = String(draft.meta.title);
      const titleTag = document.querySelector("title");
      if (titleTag && h1.textContent?.trim()) {
        titleTag.textContent = h1.textContent.trim();
      }
      applied.meta = true;
    }
  }
  if (draft.meta.subtitleHtml || draft.meta.subtitle) {
    const deck = document.querySelector(".article-deck");
    if (deck) {
      if (draft.meta.subtitleHtml) deck.innerHTML = draft.meta.subtitleHtml;
      else deck.textContent = String(draft.meta.subtitle);
      applied.meta = true;
    }
  }

  // 2. Section heading edits
  for (const [hid, rec] of Object.entries(draft.headings)) {
    const el = document.getElementById(hid);
    if (!el || (!rec.html && !rec.text)) continue;
    if (rec.html) el.innerHTML = rec.html;
    else el.textContent = String(rec.text);
    applied.headings += 1;
  }

  // 3. Added sections
  for (const sec of draft.sections) {
    const anchor = sec.anchorKey ? byKey.get(sec.anchorKey) ?? document.getElementById(sec.anchorKey) : null;
    if (!anchor || (!sec.html && !sec.text)) continue;
    const h2 = document.createElement("h2");
    h2.id = sec.id || slugify(sec.text ?? "");
    if (sec.html) h2.innerHTML = sec.html;
    else h2.textContent = String(sec.text);
    if (sec.position === "before") {
      anchor.parentNode?.insertBefore(h2, anchor);
    } else {
      anchor.parentNode?.insertBefore(h2, anchor.nextSibling);
    }
    applied.sections += 1;
  }

  // 4. Standalone inserted paragraphs
  for (const ins of draft.inserts) {
    const anchor = ins.anchorKey ? byKey.get(ins.anchorKey) ?? document.getElementById(ins.anchorKey) : null;
    if (!anchor || (!ins.html && !ins.text)) continue;
    const p = document.createElement("p");
    if (ins.html) p.innerHTML = ins.html;
    else p.textContent = String(ins.text);
    if (ins.position === "before") {
      anchor.parentNode?.insertBefore(p, anchor);
    } else {
      anchor.parentNode?.insertBefore(p, anchor.nextSibling);
    }
    applied.inserts += 1;
  }

  // 5. Block edits / splits / merges / deletes
  for (const [key, op] of Object.entries(draft.blocks)) {
    const target = byKey.get(key);
    if (!target) continue;
    if (op.deleted || op.mergedInto) {
      target.remove();
      applied.blocks += 1;
      continue;
    }
    const paras = Array.isArray(op.paragraphs)
      ? op.paragraphs
      : op.text !== undefined
        ? [String(op.text)]
        : [];
    const htmls = Array.isArray(op.paragraphsHtml) ? op.paragraphsHtml : null;
    if (paras.length === 0 && (!htmls || htmls.length === 0)) continue;

    const count = Math.max(paras.length, htmls?.length ?? 0);
    const parent = target.parentNode;
    if (!parent) continue;
    for (let i = 0; i < count; i++) {
      const htmlContent = htmls && htmls[i] ? htmls[i] : escapeHtml(String(paras[i] ?? ""));
      if (i === 0) {
        target.innerHTML = htmlContent;
      } else {
        const extra = document.createElement("p");
        extra.innerHTML = htmlContent;
        parent.insertBefore(extra, target.nextSibling);
      }
    }
    applied.blocks += 1;
  }

  // 6. Rebuild sticky TOC if present so edited/added h2s stay in sync
  const tocList = document.querySelector(".toc-list");
  if (tocList) {
    const h2s = Array.from(root.querySelectorAll("h2[id]"));
    if (h2s.length > 0) {
      tocList.innerHTML = h2s
        .map((h) => `<li><a href="#${h.id}">${escapeHtml(h.textContent?.trim() ?? "")}</a></li>`)
        .join("\n");
    }
  }

  // 7. Strip all studio / review chrome for a zero-overhead static export
  const studioSelectors = [
    "[data-galley-injected]",
    'script[src*="/__galley/"]',
    'link[href*="/__galley/"]',
    'link[href*="studio.css"]',
    'script[src*="studio.js"]',
    ".para-num",
    ".toc-tip",
    ".ann-drawer",
    ".ann-fab",
    ".ann-toast",
    ".ann-context-menu",
    ".galley-toolbar",
    ".insert-slot",
    ".multi-edit-card",
  ];
  for (const sel of studioSelectors) {
    for (const node of Array.from(document.querySelectorAll(sel))) {
      node.remove();
      applied.strippedStudioNodes += 1;
    }
  }

  for (const el of Array.from(document.querySelectorAll("[contenteditable], [data-orig-key], [data-para], .numbered-para"))) {
    el.removeAttribute("contenteditable");
    el.removeAttribute("data-orig-key");
    el.removeAttribute("data-para");
    el.classList.remove("numbered-para", "para-flash", "user-draft-hidden");
    if (el.getAttribute("class") === "") el.removeAttribute("class");
    if (el.id && /^p-\d+$/.test(el.id)) el.removeAttribute("id");
  }

  const serialized = document.toString();
  const html = serialized.startsWith("<!DOCTYPE") ? serialized : `<!DOCTYPE html>\n${serialized}`;
  const markdown = extractMarkdownFromDocument(document);
  return { html, markdown, applied };
}

export function bakeArticle(opts: BakeOptions): BakeResult {
  const sourceDir = resolve(opts.articleDir);
  const outDir = resolve(opts.outDir);
  const indexHtmlPath = join(sourceDir, "index.html");
  if (!existsSync(indexHtmlPath)) {
    throw new Error(`Missing index.html in ${sourceDir}`);
  }

  const statePaths = resolveStatePaths(sourceDir, opts.stateDir ?? ".galley");
  const draft = loadDraft(statePaths);
  const rawHtml = readFileSync(indexHtmlPath, "utf8");
  const { html, markdown, applied } = bakeHtmlWithDraft(rawHtml, draft);

  const skip = new Set([".galley", ".local", "node_modules", ".git"]);
  if (outDir !== sourceDir) {
    copyStaticDirectory(sourceDir, outDir, skip);
  } else {
    mkdirSync(outDir, { recursive: true });
  }

  const htmlPath = join(outDir, "index.html");
  writeFileSync(htmlPath, html, "utf8");

  let mdPath: string | null = null;
  if (opts.writeMarkdown !== false) {
    mdPath = join(outDir, "index.md");
    writeFileSync(mdPath, markdown, "utf8");
  }

  return { sourceDir, outDir, htmlPath, mdPath, applied };
}
