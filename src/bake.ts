import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { parseHTML } from "linkedom";
import { inlineHtmlToMd, loadDraft, projectFiles, resolveBakeState } from "./state.js";
import type { BakeResult, DraftState } from "./types.js";

export interface BakeOptions {
  articleDir: string;
  outDir: string;
  sourceHtml?: string;
  stateDir?: string;
  writeMarkdown?: boolean;
  onExcluded?: (path: string) => void;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function articleElements(document: Document) {
  const root = document.querySelector(".article-main") ?? document.querySelector("article") ??
    document.querySelector("main") ?? document.querySelector("body") ?? document;
  const hero = document.querySelector(".editorial-hero, .article-hero");
  return {
    root,
    h1: root.querySelector("h1") ?? hero?.querySelector("h1") ?? document.querySelector("body > h1, h1:root"),
    deck: root.querySelector(".article-deck") ?? hero?.querySelector(".article-deck"),
  };
}

function* articleBlocks(root: Element | Document): Generator<Element> {
  let paragraph: Element | undefined;
  for (const node of Array.from(root.childNodes)) {
    // Disclosures often contain inline text directly after the summary.
    if (root.nodeName === "DETAILS" && (node.nodeType === 3 || /^(A|B|CODE|EM|I|SPAN|STRONG|BR)$/.test(node.nodeName))) {
      paragraph ??= root.ownerDocument!.createElement("p");
      paragraph.appendChild(node.cloneNode(true));
      continue;
    }
    if (paragraph) yield paragraph;
    paragraph = undefined;
    if (node.nodeType !== 1) continue;
    const child = node as Element;
    if (child.matches("section:not(.scale-callout), div:not(.code-wrap), article, main, header, footer, details")) {
      yield* articleBlocks(child);
    } else {
      yield child;
    }
  }
  if (paragraph) yield paragraph;
}

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "section";
}

export function copyProjectFiles(srcDir: string, dstDir: string, files: ReturnType<typeof projectFiles>, outputFiles: Set<string>, copied?: Map<string, bigint>) {
  // A leftover asset may still be published or silently satisfy a missing TeX input.
  const plan = Array.from(files, file => ({ ...file, dest: join(dstDir, relative(srcDir, file.path)) }));
  for (const file of plan) outputFiles.delete(file.dest);
  if (outputFiles.size) {
    throw new Error(`Unexpected file in output: ${outputFiles.values().next().value}. Use a fresh --out directory.`);
  }
  mkdirSync(dstDir, { recursive: true });
  for (const { path, dest, ctimeNs } of plan) {
    mkdirSync(dirname(dest), { recursive: true });
    copied?.set(dest, ctimeNs);
    cpSync(path, dest);
  }
}

export function extractMarkdownFromDocument(document: Document): string {
  const lines: string[] = [];
  const { root, h1, deck } = articleElements(document);
  if (h1?.textContent?.trim()) {
    lines.push(`# ${h1.textContent.replace(/\s+/g, " ").trim()}`, "");
  }
  if (deck?.textContent?.trim()) {
    lines.push(`> ${inlineHtmlToMd(deck.innerHTML)}`, "");
  }

  for (const child of articleBlocks(root)) {
    if (child === deck) continue;
    const tag = child.tagName.toLowerCase();
    if (tag === "h2" || tag === "h3") {
      lines.push(`${tag === "h2" ? "##" : "###"} ${child.textContent?.replace(/\s+/g, " ").trim() ?? ""}`, "");
    } else if (tag === "p" || tag === "summary") {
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
  const { root, h1, deck } = articleElements(document);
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
  origParas.forEach((p, idx) => byKey.set(`orig-${idx + 1}`, p));
  const cleanText = (text?: string | null) => text?.replace(/\s+/g, " ").trim();
  const matchesSource = (el: Element | null | undefined, text?: string, html?: string) => {
    if (typeof html !== "string") return text === undefined || cleanText(el?.textContent) === cleanText(text);
    if (!el) return false;
    if (el.innerHTML === html) return true;
    // Browser serialization and linkedom use different spellings for some HTML entities.
    const saved = document.createElement("div");
    saved.innerHTML = html;
    return saved.innerHTML === el.innerHTML;
  };
  // Mirror the studio's temporary keys for headings with no author-provided ID.
  Array.from(root.querySelectorAll("h2")).forEach((h, i) => {
    const key = `galley-h2-${i + 1}`;
    if (!h.id && !document.getElementById(key)) byKey.set(key, h);
  });
  const refs = new Map(Object.entries(draft.blocks));
  let pending = [...draft.sections, ...draft.inserts];
  for (const item of pending) {
    if (item.anchorType === "heading" && item.anchorKey && item.anchorText !== undefined &&
        !matchesSource(byKey.get(item.anchorKey) ?? document.getElementById(item.anchorKey), item.anchorText)) {
      throw new Error(`Draft heading ${item.anchorKey} changed. Review the draft before exporting.`);
    }
    if (item.anchorType === "orig" && item.anchorKey && item.anchorText !== undefined && !refs.has(item.anchorKey)) {
      refs.set(item.anchorKey, { originalText: item.anchorText });
    }
  }
  const targeted = new Set<Element>();
  for (const [key, op] of refs) {
    let target = byKey.get(key);
    if (!matchesSource(target, op.originalText, op.originalHtml)) {
      const matches = origParas.filter(p => matchesSource(p, op.originalText, op.originalHtml));
      target = matches.length === 1 ? matches[0] : undefined;
    }
    if (!target || targeted.has(target)) throw new Error(`Draft paragraph ${key} changed or is ambiguous. Review the draft before exporting.`);
    targeted.add(target);
    byKey.set(key, target);
  }
  // 1. Meta edits (title & subtitle)
  if (draft.meta.titleHtml || draft.meta.title) {
    if (!matchesSource(h1, draft.meta.originalTitle, draft.meta.originalTitleHtml)) {
      throw new Error("Draft title changed. Review the draft before exporting.");
    }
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
    if (!matchesSource(deck, draft.meta.originalSubtitle, draft.meta.originalSubtitleHtml)) {
      throw new Error("Draft subtitle changed. Review the draft before exporting.");
    }
    if (deck) {
      if (draft.meta.subtitleHtml) deck.innerHTML = draft.meta.subtitleHtml;
      else deck.textContent = String(draft.meta.subtitle);
      applied.meta = true;
    }
  }

  // 2. Section heading edits
  for (const [hid, rec] of Object.entries(draft.headings)) {
    const el = document.getElementById(hid) ?? byKey.get(hid);
    if (!el || el.tagName !== "H2" || !root.contains(el) ||
        !matchesSource(el, rec.originalText, rec.originalHtml)) {
      throw new Error(`Draft heading ${hid} changed. Review the draft before exporting.`);
    }
    if (!rec.html && !rec.text) continue;
    if (rec.html) el.innerHTML = rec.html;
    else el.textContent = String(rec.text);
    applied.headings += 1;
  }

  // Keep deletion targets around until their dependent additions have been placed.
  const discard: Element[] = [];
  const splits = new Map<string, Element[]>();
  for (const [key, op] of Object.entries(draft.blocks)) {
    const target = byKey.get(key)!;
    if (op.deleted || op.mergedInto) {
      discard.push(target);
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
    const next = target.nextSibling;
    const extras: Element[] = [];
    splits.set(key, extras);
    for (let i = 0; i < count; i++) {
      const htmlContent = htmls && htmls[i] ? htmls[i] : escapeHtml(String(paras[i] ?? ""));
      if (i === 0) {
        target.innerHTML = htmlContent;
      } else {
        const extra = document.createElement("p");
        extra.innerHTML = htmlContent;
        parent.insertBefore(extra, next);
        extras.push(extra);
      }
    }
    applied.blocks += 1;
  }

  // Sections and inserts can anchor to one another, in either order.
  const sections = new Set(draft.sections);
  const tails = new Map<Element, Element>();
  while (pending.length) {
    const remaining = pending.filter(item => {
      const section = sections.has(item);
      const existing = section && document.getElementById(item.id);
      if (existing) return !root.contains(existing) || existing.tagName !== "H2" || cleanText(existing.textContent) !== cleanText(item.text);
      const key = item.anchorKey ?? "";
      const anchor = item.anchorType === "orig-split"
        ? splits.get(key)?.[Number(item.splitIndex ?? 0)]
        : byKey.get(key) ?? (item.anchorType === "insert" || item.anchorType === "orig" ? null : document.getElementById(key));
      if (!anchor || !root.contains(anchor) || !["H2", "P"].includes(anchor.tagName)) return true;

      const el = document.createElement(section ? "h2" : "p");
      if (section) el.id = item.id || slugify(item.text ?? "");
      if (item.html) el.innerHTML = item.html;
      else el.textContent = item.text ?? "";
      byKey.set(item.id, el);
      if (item.position === "before") {
        anchor.parentNode!.insertBefore(el, anchor);
      } else {
        let tail = tails.get(anchor) ?? anchor;
        if (item.anchorType === "heading") {
          while (tail.nextElementSibling?.tagName === "FIGURE") tail = tail.nextElementSibling;
        }
        tail.parentNode!.insertBefore(el, tail.nextSibling);
        tails.set(anchor, el);
      }
      if (item.text || item.html) applied[section ? "sections" : "inserts"]++;
      else discard.push(el);
      return false;
    });
    if (remaining.length === pending.length) {
      const missing = remaining.find(item => item.text || item.html);
      if (missing) throw new Error(`Missing or cyclic draft anchor for ${missing.id}. Review the draft before exporting.`);
      break;
    }
    pending = remaining;
  }
  for (const node of discard) node.remove();

  // Rebuild sticky TOC if present so edited/added h2s stay in sync
  const tocList = document.querySelector(".toc-list");
  if (tocList) {
    const h2s = Array.from(root.querySelectorAll("h2[id]"));
    if (h2s.length > 0) {
      tocList.innerHTML = h2s
        .map((h) => `<li><a href="#${h.id}">${escapeHtml(h.textContent?.trim() ?? "")}</a></li>`)
        .join("\n");
    }
  }

  // Strip all studio / review chrome for a zero-overhead static export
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

  const statePaths = resolveBakeState(sourceDir, outDir, opts.stateDir);
  const draft = loadDraft(statePaths);
  const rawHtml = opts.sourceHtml ?? readFileSync(indexHtmlPath, "utf8");
  const { html, markdown, applied } = bakeHtmlWithDraft(rawHtml, draft);

  if (opts.writeMarkdown === false && existsSync(join(outDir, "index.md"))) {
    throw new Error("Output already contains index.md. Use a fresh --out directory with --no-md.");
  }
  const skip = new Set([outDir, statePaths.baseDir, indexHtmlPath, join(sourceDir, "index.md")]);
  // A root dist/ can be a site's asset bundle as well as Galley's default output.
  if (existsSync(join(sourceDir, "dist", "index.html")) && !/["'](?:\.?\/)?dist\//.test(html)) {
    skip.add(join(sourceDir, "dist"));
  }
  const htmlPath = join(outDir, "index.html");
  const mdPath = opts.writeMarkdown === false ? null : join(outDir, "index.md");
  statePaths.outputFiles.delete(htmlPath);
  if (mdPath) statePaths.outputFiles.delete(mdPath);
  copyProjectFiles(sourceDir, outDir, projectFiles(sourceDir, skip, opts), statePaths.outputFiles);
  writeFileSync(htmlPath, html, "utf8");
  if (mdPath) writeFileSync(mdPath, markdown, "utf8");

  return { sourceDir, outDir, htmlPath, mdPath, applied };
}
