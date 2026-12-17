import katex from "katex";
const escape = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
export function mathMarkup(source: string) {
  return source.replace(
    /(```[\s\S]*?```|`[^`\n]*`)|(\$\$([\s\S]+?)\$\$|(?<![\\\w])\$([^$\n]+?)\$)/g,
    (all, code, math, display, inline) => {
      if (code) return code;
      const expr = display ?? inline;
      if (!display && (/^\s|\s$/.test(expr) || /^\d[\d., ]*$/.test(expr))) return all;
      return `<span class="galley-math" data-galley-math="${escape(all)}" contenteditable="false">${katex.renderToString(expr, { displayMode: !!display, throwOnError: false, trust: false, strict: "ignore", maxExpand: 1000 })}</span>`;
    },
  );
}
