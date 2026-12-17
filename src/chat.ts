import { marked } from "marked";
import { parseHTML } from "linkedom";

/** Chat prose is untrusted. Keep formatting, never scripts, embeds, or remote images. */
export function renderChatMarkdown(text: string): string {
  const { document } = parseHTML(
    `<html><body>${marked.parse(text, { async: false })}</body></html>`,
  );
  const allowed = new Set([
    "P",
    "BR",
    "STRONG",
    "EM",
    "DEL",
    "BLOCKQUOTE",
    "CODE",
    "PRE",
    "UL",
    "OL",
    "LI",
    "H1",
    "H2",
    "H3",
    "H4",
    "A",
    "HR",
    "TABLE",
    "THEAD",
    "TBODY",
    "TR",
    "TH",
    "TD",
  ]);
  for (const el of [...document.body.querySelectorAll("*")]) {
    if (
      [
        "SCRIPT",
        "STYLE",
        "IFRAME",
        "OBJECT",
        "EMBED",
        "SVG",
        "MATH",
        "FORM",
        "INPUT",
        "BUTTON",
        "TEXTAREA",
        "SELECT",
        "TEMPLATE",
      ].includes(el.tagName)
    ) {
      el.remove();
      continue;
    }
    if (!allowed.has(el.tagName)) {
      el.replaceWith(...el.childNodes);
      continue;
    }
    const href = el.getAttribute("href");
    for (const attr of [...el.attributes]) el.removeAttribute(attr.name);
    if (el.tagName === "A" && href) {
      try {
        const url = new URL(href);
        if (["http:", "https:", "mailto:"].includes(url.protocol)) {
          el.setAttribute("href", url.href);
          el.setAttribute("target", "_blank");
          el.setAttribute("rel", "noopener noreferrer");
        }
      } catch {}
    }
  }
  return document.body.innerHTML;
}
