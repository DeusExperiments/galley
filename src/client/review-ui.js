// Decorate the proposed document fragment, keeping its original formatting and links.
window.GalleyReviewUI = {
  content(doc, html, ops) {
    const host = doc.createElement("div");
    host.innerHTML = html;
    const edits = [];
    let offset = 0;
    for (const op of ops) {
      if (op.op === "delete")
        edits.push({ start: offset, end: offset, text: op.text, tag: "del" });
      else {
        if (op.op === "insert")
          edits.push({
            start: offset,
            end: offset + op.text.length,
            tag: "ins",
          });
        offset += op.text.length;
      }
    }
    function point(at) {
      const walker = doc.createTreeWalker(host, 4);
      let node, last;
      while ((node = walker.nextNode())) {
        last = node;
        if (at <= node.length) return [node, at];
        at -= node.length;
      }
      return last ? [last, last.length] : [host, 0];
    }
    for (const edit of edits.reverse()) {
      const range = doc.createRange(),
        from = point(edit.start),
        to = point(edit.end);
      range.setStart(...from);
      range.setEnd(...to);
      const mark = doc.createElement(edit.tag);
      mark.setAttribute(
        "aria-label",
        edit.tag === "ins" ? "Added text" : "Deleted text",
      );
      if (edit.tag === "ins") mark.append(range.extractContents());
      else mark.textContent = edit.text;
      range.insertNode(mark);
    }
    return host;
  },
  icon(button, action, label) {
    button.textContent = action === "accept" || action === "save" ? "✓" : "✕";
    button.type = "button";
    button.title = label;
    button.setAttribute("aria-label", label);
  },
};
