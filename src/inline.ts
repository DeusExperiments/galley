import { randomUUID } from "node:crypto";
import { mathMarkup } from "./math.js";
import { parse } from "parse5";
import { marked } from "marked";
import { parseHTML } from "linkedom";
import TurndownService from "turndown";
// @ts-expect-error The GFM plugin has no bundled type declarations.
import { gfm } from "turndown-plugin-gfm";

const turndown = new TurndownService({
  headingStyle: "atx",
  codeBlockStyle: "fenced",
  bulletListMarker: "-",
});
turndown.use(gfm);
turndown.keep(["u"]);
interface Block {
  id: string;
  start: number;
  end: number;
  html: string;
  markdown: boolean;
  outerStart?: number;
  outerEnd?: number;
}
export function inlineBlocks(source: string, format: string): Block[] {
  const blocks: Block[] = [];
  if (format === "markdown") {
    const front =
      /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(source)?.[0] || "";
    let offset = front.length;
    const tokens = marked.lexer(source.slice(offset));
    for (const token of tokens) {
      if (
        ["heading", "paragraph", "list", "blockquote", "table"].includes(
          token.type,
        )
      )
        blocks.push({
          id: `block-${blocks.length}`,
          start: offset,
          end: offset + token.raw.length,
          html: marked.parse(mathMarkup(token.raw), { async: false }),
          markdown: true,
        });
      offset += token.raw.length;
    }
  } else {
    const doc = parse(source, { sourceCodeLocationInfo: true });
    const walk = (node: any) => {
      const loc = node.sourceCodeLocation;
      const editable = [
        "h1",
        "h2",
        "h3",
        "h4",
        "h5",
        "h6",
        "p",
        "li",
        "figcaption",
        "td",
        "th",
      ].includes(node.tagName);
      if (
        editable &&
        loc?.startTag &&
        loc?.endTag &&
        !(node.childNodes || []).some((n: any) =>
          ["p", "ul", "ol"].includes(n.tagName),
        )
      ) {
        blocks.push({
          id: `block-${blocks.length}`,
          start: loc.startTag.endOffset,
          end: loc.endTag.startOffset,
          html: source.slice(loc.startTag.endOffset, loc.endTag.startOffset),
          markdown: false,
          outerStart: loc.startOffset,
          outerEnd: loc.endOffset,
        });
      } else for (const child of node.childNodes || []) walk(child);
    };
    walk(doc);
  }
  return blocks;
}
export function editableMarkup(source: string, format: string) {
  const blocks = inlineBlocks(source, format);
  let result = source;
  for (const b of [...blocks].reverse()) {
    const replacement =
      format === "markdown"
        ? `<section data-galley-block="${b.id}">${b.html}</section>\n\n`
        : b.html;
    if (format === "markdown")
      result = result.slice(0, b.start) + replacement + result.slice(b.end);
    else {
      // Put the marker on the original element without rewriting its attributes.
      const openEnd = b.start - 1;
      result =
        result.slice(0, openEnd) +
        ` data-galley-block="${b.id}"` +
        result.slice(openEnd);
    }
  }
  return result;
}
function cleanInline(html: string, math: Map<string, string>) {
  const { document } = parseHTML(`<html><body>${html}</body></html>`);
  for (const el of document.querySelectorAll("[data-galley-math]")) {
    const key = "GALLEY" + randomUUID().replaceAll("-", "") + "MATH";
    math.set(key, el.getAttribute("data-galley-math") || "");
    el.replaceWith(document.createTextNode(key));
  }
  for (const node of document.querySelectorAll(
    "script,style,iframe,object,embed,form,input,button,meta,link",
  ))
    node.remove();
  for (const el of document.querySelectorAll("*"))
    for (const attr of [...el.attributes]) {
      if (
        /^on|^data-galley|^contenteditable$/i.test(attr.name) ||
        /^(?:javascript|data:text\/html):/i.test(attr.value)
      )
        el.removeAttribute(attr.name);
    }
  return document.body.innerHTML;
}
export function applyInlineEdits(
  source: string,
  format: string,
  changes: Record<string, string>,
) {
  const blocks = inlineBlocks(source, format);
  if (
    !changes ||
    typeof changes !== "object" ||
    Object.keys(changes).some((id) => !blocks.some((b) => b.id === id))
  )
    throw new Error(
      "The edited block moved. Refresh the article before applying this edit.",
    );
  for (const b of [...blocks].reverse()) {
    if (!(b.id in changes)) continue;
    if (typeof changes[b.id] !== "string")
      throw new Error("Invalid block content");
    const math = new Map<string, string>();
    const cleaned = cleanInline(changes[b.id], math);
    let replacement = b.markdown
      ? turndown.turndown(cleaned) +
        (/(?:\r?\n)+$/.exec(source.slice(b.start, b.end))?.[0] || "")
      : cleaned;
    for (const [key, value] of math)
      replacement = replacement.replaceAll(
        key,
        b.markdown
          ? value
          : value.replaceAll("&", "&amp;").replaceAll("<", "&lt;"),
      );
    source = source.slice(0, b.start) + replacement + source.slice(b.end);
  }
  return source;
}
export function insertAfterBlock(
  source: string,
  format: string,
  blockId: string | undefined,
  markup: string,
) {
  const block = inlineBlocks(source, format).find((b) => b.id === blockId);
  let offset = source.length;
  if (block)
    offset = block.markdown ? block.end : source.indexOf(">", block.end) + 1;
  else if (format === "html") {
    const match = /<\/(?:main|article|body)>/i.exec(source);
    if (match) offset = match.index;
  }
  return (
    source.slice(0, offset) + "\n\n" + markup + "\n\n" + source.slice(offset)
  );
}

export function modifyBlock(
  source: string,
  format: string,
  id: string | string[],
  operation: string,
  text = "",
) {
  if (Array.isArray(id)) {
    if (
      !id.length ||
      id.length > 100 ||
      !["replace", "delete"].includes(operation)
    )
      throw new Error("Invalid paragraph selection");
    const blocks = inlineBlocks(source, format),
      selected = [...new Set(id)].map((key) =>
        blocks.find((b) => b.id === key),
      );
    if (selected.some((b) => !b))
      throw new Error("The selected paragraphs moved. Reload the preview.");
    selected.sort((a, b) => a!.start - b!.start);
    for (let i = selected.length - 1; i >= 0; i--)
      source = modifyBlock(
        source,
        format,
        selected[i]!.id,
        i === 0 ? operation : "delete",
        i === 0 ? text : "",
      );
    return source;
  }
  const blocks = inlineBlocks(source, format),
    block = blocks.find((b) => b.id === id);
  if (!block) throw new Error("The selected block moved. Reload the preview.");
  const start = block.outerStart ?? block.start,
    end = block.outerEnd ?? block.end;
  const escape = (s: string) =>
    s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const content =
    format === "markdown"
      ? text.trim() + "\n\n"
      : text
          .split(/\n\s*\n/)
          .map((p) => `<p>${escape(p)}</p>`)
          .join("\n");
  if (operation === "delete-section" && format === "markdown") {
    const level = Number(/^<h([1-6])/.exec(block.html)?.[1]);
    if (!level) throw new Error("Select the heading of the section to delete");
    const next = blocks.find(
      (b) => b.start > start && Number(/^<h([1-6])/.exec(b.html)?.[1]) <= level,
    );
    return source.slice(0, start) + source.slice(next?.start ?? source.length);
  }
  if (operation === "delete-section" && format === "html") {
    const doc = parse(source, { sourceCodeLocationInfo: true });
    let section: any;
    const walk = (node: any) => {
      const loc = node.sourceCodeLocation;
      if (
        node.tagName === "section" &&
        node.attrs?.some(
          (a: any) =>
            a.name === "class" && a.value.split(/\s+/).includes("user-section"),
        ) &&
        loc?.startOffset <= start &&
        loc?.endOffset >= end
      )
        section = node;
      for (const child of node.childNodes || []) walk(child);
    };
    walk(doc);
    if (!section) throw new Error("Select a paragraph inside an added section");
    return (
      source.slice(0, section.sourceCodeLocation.startOffset) +
      source.slice(section.sourceCodeLocation.endOffset)
    );
  }
  if (operation === "style") {
    if (!["p", "h1", "h2", "h3"].includes(text))
      throw new Error("Invalid paragraph style");
    const plain = block.html.replace(/<[^>]+>/g, "").trim();
    const replacement =
      format === "markdown"
        ? (text === "p" ? "" : "#".repeat(Number(text[1])) + " ") +
          plain +
          "\n\n"
        : `<${text}>${block.html}</${text}>`;
    return source.slice(0, start) + replacement + source.slice(end);
  }
  if (operation === "delete") return source.slice(0, start) + source.slice(end);
  if (operation === "replace")
    return source.slice(0, start) + content + source.slice(end);
  if (
    !["before", "after", "section-before", "section-after"].includes(operation)
  )
    throw new Error("Unknown block action");
  const markup = operation.startsWith("section")
    ? format === "markdown"
      ? `\n\n## ${text || "New section"}\n\nNew paragraph.\n\n`
      : `\n<section class="user-section"><h2>${escape(text || "New section")}</h2><p>New paragraph.</p></section>\n`
    : content;
  const offset = operation.endsWith("before") ? start : end;
  return source.slice(0, offset) + "\n" + markup + "\n" + source.slice(offset);
}

export function moveMedia(
  source: string,
  format: string,
  path: string,
  blockId: string,
  width?: number,
) {
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern =
    format === "markdown"
      ? new RegExp(
          `!\\[[^\\]]*\\]\\(${escaped}\\)|<img\\b[^>]*src=["']${escaped}["'][^>]*>`,
          "g",
        )
      : new RegExp(
          `<figure\\b[^>]*>(?:(?!<figure)[\\s\\S])*?<img\\b[^>]*src=["']${escaped}["'][^>]*>[\\s\\S]*?<\\/figure>|<img\\b[^>]*src=["']${escaped}["'][^>]*>`,
          "g",
        );
  const matches = [...source.matchAll(pattern)];
  if (matches.length !== 1)
    throw new Error(
      "This image is repeated or uses unsupported markup. Move it in Source view.",
    );
  const match = matches[0],
    start = match.index!,
    end = start + match[0].length;
  let markup = match[0];
  if (width !== undefined) {
    if (!Number.isFinite(width) || width < 10 || width > 100)
      throw new Error("Image width must be 10–100 percent");
    if (format === "markdown" && markup.startsWith("!")) {
      const alt = /!\[([^\]]*)\]/.exec(markup)?.[1] || "";
      markup = `<img src="${path}" alt="${alt.replaceAll('"', "&quot;")}" width="${Math.round(width)}%">`;
    } else
      markup = markup.replace(/<img\b[^>]*>/, (img) =>
        img
          .replace(/\swidth=["'][^"']*["']/g, "")
          .replace(/>$/, ` width="${Math.round(width)}%">`),
      );
  }
  if (!blockId) return source.slice(0, start) + markup + source.slice(end);
  const block = inlineBlocks(source, format).find((b) => b.id === blockId);
  if (!block) throw new Error("Drop the image on a paragraph.");
  const offset = block.outerEnd ?? block.end;
  if (offset >= start && offset <= end) return source;
  const removed = source.slice(0, start) + source.slice(end),
    at = offset > end ? offset - (end - start) : offset;
  return removed.slice(0, at) + "\n\n" + markup + "\n\n" + removed.slice(at);
}
