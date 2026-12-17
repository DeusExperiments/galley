window.GalleyDocumentTools = {
  create(app) {
    const bar = document.getElementById("format-bar"),
      paragraph = document.getElementById("add-paragraph");
    bar.innerHTML = "";
    const icons = {
      "Insert paragraph":
        '<path d="M13 20V4H9a4 4 0 0 0 0 8h4M17 4v16M8 4h11M3 17h6M6 14v6"/>',
      Bold: '<path d="M6 4h7a4 4 0 0 1 0 8H6zm0 8h8a4 4 0 0 1 0 8H6z"/>',
      Italic: '<path d="M10 4h10M4 20h10M15 4 9 20"/>',
      Underline: '<path d="M6 3v7a6 6 0 0 0 12 0V3M4 21h16"/>',
      Strikethrough:
        '<path d="M18 5c-2-3-12-3-12 2 0 3 4 4 6 5M6 19c3 3 12 2 12-2 0-2-2-3-4-4M3 12h18"/>',
      "Bulleted list":
        '<path d="M9 6h12M9 12h12M9 18h12"/><circle cx="4" cy="6" r="1"/><circle cx="4" cy="12" r="1"/><circle cx="4" cy="18" r="1"/>',
      "Numbered list":
        '<path d="M10 6h11M10 12h11M10 18h11M3 4h1v5M3 9h3M2 15c0-3 4-3 4-1 0 2-4 3-4 6h4"/>',
      "Align left": '<path d="M3 5h18M3 10h12M3 15h18M3 20h12"/>',
      "Align center": '<path d="M3 5h18M6 10h12M3 15h18M6 20h12"/>',
      "Align right": '<path d="M3 5h18M9 10h12M3 15h18M9 20h12"/>',
      Undo: '<path d="m9 4-5 5 5 5M4 9h10a6 6 0 0 1 0 12"/>',
      Redo: '<path d="m15 4 5 5-5 5M20 9H10a6 6 0 0 0 0 12"/>',
      Link: '<path d="m10 13 4-4M8 16l-1 1a4 4 0 0 1-6-6l5-5a4 4 0 0 1 6 0M16 8l1-1a4 4 0 0 1 6 6l-5 5a4 4 0 0 1-6 0" transform="translate(0 1) scale(.95)"/>',
      Equation: '<path d="M19 4H6l7 8-7 8h13M3 7h2M3 17h2"/>',
      Table:
        '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M3 15h18M9 4v16M15 4v16"/>',
      "Image / GIF":
        '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8" cy="8" r="1.5"/><path d="m21 16-6-6-12 11"/>',
      Comment:
        '<path d="M21 14a3 3 0 0 1-3 3H8l-5 4V6a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3zM7 8h10M7 12h7"/>',
      "Edit text": '<path d="M3 5h12M9 5v15M5 20h5M14 16l6-6 3 3-6 6-4 1z"/>',
      "Export PDF":
        '<path d="M14 3H5v18h14v-7M14 3v6h6M14 3l6 6M12 11v7m-3-3 3 3 3-3"/>',
    };
    function setIcon(button, label) {
      button.classList.add("document-tool");
      button.dataset.tool = label;
      button.setAttribute("aria-label", label);
      button.title = label;
      button.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">${icons[label]}</svg>`;
    }
    if (paragraph) setIcon(paragraph, "Insert paragraph");
    if (paragraph) bar.append(paragraph);
    let savedRange,
      layout = { revision: 0, objects: [] };
    const dialog = document.createElement("dialog");
    dialog.className = "feedback-dialog";
    dialog.innerHTML =
      '<header><h2>Edit content</h2><button aria-label="Close content editor">×</button></header><label>Content<textarea rows="7" id="universal-content"></textarea></label><p id="content-help"></p><footer><button class="primary">Apply</button></footer>';
    document.body.append(dialog);
    dialog.querySelector("header button").onclick = () => dialog.close();
    function edit(title, value, help, apply) {
      dialog.querySelector("h2").textContent = title;
      const input = dialog.querySelector("textarea");
      input.value = value;
      dialog.querySelector("p").textContent = help;
      dialog.querySelector("footer button").onclick = () =>
        app.perform(async () => {
          await apply(input.value);
          dialog.close();
        });
      dialog.showModal();
      input.focus();
    }
    function button(label, fn) {
      const b = document.createElement("button");
      setIcon(b, label);
      b.type = "button";
      b.onmousedown = (e) => e.preventDefault();
      b.onclick = fn;
      bar.append(b);
      return b;
    }
    const select = document.createElement("select");
    select.setAttribute("aria-label", "Paragraph style");
    select.innerHTML =
      '<option value="">Paragraph style</option><option value="p">Normal text</option><option value="h1">Heading 1</option><option value="h2">Heading 2</option><option value="h3">Heading 3</option>';
    bar.append(select);
    select.onchange = () => {
      format("formatBlock", select.value);
      select.value = "";
    };
    function format(command, value) {
      app.perform(async () => {
        const f = app.snapshot().format;
        if (f === "pdf") {
          edit(
            "Edit PDF text",
            app.selection().quote || "",
            "PDF text uses a new text layer. Original text remains underneath; this is not redaction.",
            (text) => app.pdfText(text),
          );
          return;
        }
        if (f === "latex") {
          const t = app.selection().quote || "";
          const wraps = {
            bold: ["\\textbf{", "}"],
            italic: ["\\emph{", "}"],
            underline: ["\\underline{", "}"],
            insertUnorderedList: [
              "\\begin{itemize}\n\\item ",
              "\n\\end{itemize}",
            ],
            insertOrderedList: [
              "\\begin{enumerate}\n\\item ",
              "\n\\end{enumerate}",
            ],
          };
          const pair =
            command === "formatBlock"
              ? [
                  value === "p"
                    ? ""
                    : value === "h1"
                      ? "\\section{"
                      : value === "h2"
                        ? "\\subsection{"
                        : "\\subsubsection{",
                  value === "p" ? "" : "}",
                ]
              : wraps[command];
          if (!pair)
            throw new Error("Use LaTeX source for this formatting command.");
          if (!t) throw new Error("Select text in the proof or source first.");
          await app.replace(pair[0] + t + pair[1]);
          return;
        }
        const doc = app.preview().contentDocument;
        if (savedRange) {
          doc.getSelection().removeAllRanges();
          doc.getSelection().addRange(savedRange);
        }
        if (command === "formatBlock" && f === "markdown" && savedRange) {
          const block = savedRange.startContainer.parentElement.closest(
            "[data-galley-block]",
          );
          if (block) {
            await app.blockStyle(block.dataset.galleyBlock, value);
            return;
          }
        }
        doc
          .querySelectorAll("[data-galley-block]")
          .forEach((el) => (el.contentEditable = "true"));
        doc.execCommand(command, false, value);
      });
    }
    for (const [label, command] of [
      ["Bold", "bold"],
      ["Italic", "italic"],
      ["Underline", "underline"],
      ["Strikethrough", "strikeThrough"],
      ["Bulleted list", "insertUnorderedList"],
      ["Numbered list", "insertOrderedList"],
      ["Align left", "justifyLeft"],
      ["Align center", "justifyCenter"],
      ["Align right", "justifyRight"],
      ["Undo", "undo"],
      ["Redo", "redo"],
    ])
      button(label, () => format(command));
    button("Link", () =>
      edit(
        "Insert link",
        "https://",
        "Select the label in the document first.",
        async (url) => {
          if (!/^https?:\/\//i.test(url))
            throw new Error("Use an http or https URL.");
          const doc = app.preview().contentDocument;
          if (savedRange) {
            doc.getSelection().removeAllRanges();
            doc.getSelection().addRange(savedRange);
          }
          doc
            .querySelectorAll("[data-galley-block]")
            .forEach((el) => (el.contentEditable = "true"));
          doc.execCommand("createLink", false, url);
        },
      ),
    );
    button("Equation", () =>
      edit(
        "Insert LaTeX equation",
        "E = mc^2",
        "Use LaTeX math syntax. Equations render in Markdown and HTML; LaTeX uses its native math engine.",
        async (value) => {
          if (app.snapshot().format === "pdf")
            throw new Error(
              "Use the LaTeX source or insert a rendered equation image for PDFs.",
            );
          await app.insert(
            app.snapshot().format === "latex"
              ? "\\[\n" + value + "\n\\]"
              : "\n$$\n" + value + "\n$$\n",
          );
        },
      ),
    );
    button("Table", () =>
      app.perform(() =>
        app.insert(
          app.snapshot().format === "latex"
            ? "\\begin{tabular}{ll}\nColumn A & Column B \\\\\nValue & Value \\\\\n\\end{tabular}"
            : app.snapshot().format === "markdown"
              ? "| Column A | Column B |\n| --- | --- |\n| Value | Value |"
              : "<table><tbody><tr><th>Column A</th><th>Column B</th></tr><tr><td>Value</td><td>Value</td></tr></tbody></table>",
        ),
      ),
    );
    button("Image / GIF", () => app.openMedia());
    button("Comment", () => document.getElementById("notes-open").click());
    button("Edit text", () => {
      if (["pdf", "latex"].includes(app.snapshot().format)) {
        app
          .preview()
          .contentWindow?.postMessage(
            { type: "galley:edit-on-page", annotation: app.selection() },
            location.origin,
          );
        return;
      }
      edit(
        "Edit selected text",
        app.selection().quote || "",
        "Select a passage first. LaTeX updates its source; PDF replacements cover the selected area in an exported copy.",
        (value) =>
          app.snapshot().format === "pdf"
            ? app.pdfText(value)
            : app.replace(value),
      );
    });
    const exportButton = button("Export PDF", () =>
      app.perform(async () => {
        const blob = await app.download();
        const link = document.createElement("a");
        link.href = URL.createObjectURL(blob);
        link.download = "edited.pdf";
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 5000);
      }),
    );
    async function refresh() {
      exportButton.hidden = app.snapshot().format !== "pdf";
      const pdf = app.snapshot().format === "pdf";
      select.disabled = pdf;
      for (const b of bar.querySelectorAll("button")) {
        const unsupported =
          pdf &&
          !["Image / GIF", "Comment", "Edit text", "Export PDF"].includes(
            b.dataset.tool,
          );
        b.disabled = unsupported;
        b.title = unsupported
          ? "This control needs an editable source document. PDF supports text layers and positioned images."
          : b.dataset.tool;
      }

      if (app.snapshot().format === "latex") {
        const data = await app.api("/latex-figures");
        app
          .preview()
          .contentWindow?.postMessage(
            { type: "galley:latex-figures", figures: data.figures },
            location.origin,
          );
      }
      if (app.snapshot().format === "pdf") {
        layout = await app.api("/pdf-layout");
        sendLayout();
      }
      if (["pdf", "latex"].includes(app.snapshot().format)) {
        const data = await app.api("/proof-blocks");
        app
          .preview()
          .contentWindow?.postMessage(
            { type: "galley:proof-blocks", ...data },
            location.origin,
          );
        app.reviewProof();
      }
    }
    function sendLayout() {
      app
        .preview()
        .contentWindow?.postMessage(
          { type: "galley:layout", layout },
          location.origin,
        );
    }
    async function put(object) {
      layout = await app.api("/pdf-layout", {
        revision: layout.revision,
        object,
      });
      sendLayout();
    }
    window.addEventListener("message", (e) => {
      if (
        e.origin !== location.origin ||
        e.source !== app.preview().contentWindow
      )
        return;
      const m = e.data;
      if (m?.type === "galley:proof-request") {
        void (async () => {
          try {
            const result = await app.proofRequest(m);
            e.source.postMessage(
              { type: "galley:proof-response", id: m.id, result },
              location.origin,
            );
          } catch (error) {
            e.source.postMessage(
              { type: "galley:proof-response", id: m.id, error: error.message },
              location.origin,
            );
          }
        })();
      }
      if (m?.type === "galley:proof-ready") void refresh();
      if (m?.type === "galley:apply-text")
        void app.perform(() =>
          app.snapshot().format === "pdf"
            ? app.pdfText(m.text, m.annotation)
            : app.replace(m.text, m.annotation),
        );
      if (m?.type === "galley:edit-text")
        edit(
          "Edit selected text",
          m.annotation.quote,
          "Apply this change to the LaTeX source or PDF working copy.",
          (v) =>
            app.snapshot().format === "pdf"
              ? app.pdfText(v, m.annotation)
              : app.replace(v, m.annotation),
        );
      if (m?.type === "galley:latex-move")
        void app.perform(() => app.moveLatex(m.id, m.position, m.width));
      if (m?.type === "galley:object-change")
        void app.perform(() => put(m.object));
      if (m?.type === "galley:object-delete")
        void app.perform(async () => {
          layout = await app.api("/pdf-layout", {
            revision: layout.revision,
            deleteId: m.id,
          });
          sendLayout();
        });
    });
    app.preview().addEventListener("load", () => {
      const doc = app.preview().contentDocument;
      if (["html", "markdown"].includes(app.snapshot()?.format)) {
        for (const img of doc.querySelectorAll("img")) {
          img.draggable = true;
          img.title = "Drag onto a paragraph to move. Double-click to resize.";
          img.addEventListener("dragstart", (e) => {
            e.dataTransfer.setData(
              "text/galley-image",
              img.getAttribute("src").replace(/^\//, ""),
            );
          });
          img.addEventListener("dblclick", (e) => {
            e.preventDefault();
            edit(
              "Resize image",
              "70",
              "Width as a percentage of the document (10–100).",
              (v) =>
                app.moveMedia(
                  img.getAttribute("src").replace(/^\//, ""),
                  "",
                  Number(v),
                ),
            );
          });
        }
        doc.addEventListener("dragover", (e) => {
          if (e.dataTransfer.types.includes("text/galley-image"))
            e.preventDefault();
        });
        doc.addEventListener("drop", (e) => {
          const path = e.dataTransfer.getData("text/galley-image"),
            block = e.target.closest("[data-galley-block]");
          if (path && block) {
            e.preventDefault();
            void app.perform(() =>
              app.moveMedia(path, block.dataset.galleyBlock),
            );
          }
        });
      }
      doc?.addEventListener("mouseup", () => {
        const s = doc.getSelection();
        if (s?.rangeCount) savedRange = s.getRangeAt(0).cloneRange();
      });
      doc?.addEventListener("dblclick", (e) => {
        const math = e.target.closest(".galley-math");
        if (math)
          edit(
            "Edit equation",
            math.dataset.galleyMath.replace(/^\$+|\$+$/g, "").trim(),
            "LaTeX equation source",
            (v) => app.replaceMath(math.dataset.galleyMath, "$$" + v + "$$"),
          );
      });
    });
    return { refresh, put, edit };
  },
};
