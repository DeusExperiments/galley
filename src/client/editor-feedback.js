/* Feedback controls shared by the inline HTML/Markdown and source views. */
window.GalleyFeedback = {
  create(app) {
    let annotations = [],
      menu,
      current,
      doc;
    const dialog = document.createElement("dialog");
    dialog.className = "feedback-dialog";
    dialog.innerHTML =
      '<header><h2 id="feedback-title">Add annotation</h2><button type="button" aria-label="Close annotation">×</button></header><blockquote id="feedback-quote"></blockquote><label id="feedback-replacement-label">Replacement<textarea id="feedback-replacement" rows="3"></textarea></label><label>Comment<textarea id="feedback-note" rows="3" placeholder="What should change, or what is worth remembering?"></textarea></label><label>Color<select id="feedback-color"><option>yellow</option><option>teal</option><option>pink</option><option>purple</option></select></label><footer><button id="feedback-save" class="primary">Save annotation</button></footer>';
    document.body.append(dialog);
    const notes = document.createElement("dialog");
    notes.className = "feedback-dialog notes-dialog";
    notes.innerHTML =
      '<header><h2>Notes & highlights</h2><button aria-label="Close notes">×</button></header><div class="notes-tools"><button id="notes-copy">Copy notes</button><button id="notes-export">Export JSON</button></div><div id="notes-list"></div>';
    document.body.append(notes);
    const $ = (id) => document.getElementById(id);
    dialog.querySelector("header button").onclick = () => dialog.close();
    notes.querySelector("header button").onclick = () => notes.close();
    const blockDialog = document.createElement("dialog");
    blockDialog.className = "feedback-dialog";
    blockDialog.innerHTML =
      '<header><h2>Edit paragraphs</h2><button aria-label="Close paragraph editor">×</button></header><label>Paragraph text<textarea rows="10" aria-label="Paragraph text"></textarea></label><p>Separate paragraphs with a blank line. Remove a blank line to merge them.</p><footer><button class="primary">Apply to document</button></footer>';
    document.body.append(blockDialog);
    blockDialog.querySelector("header button").onclick = () =>
      blockDialog.close();
    function editParagraphs(blocks) {
      const input = blockDialog.querySelector("textarea");
      input.value = blocks.map((b) => b.textContent).join("\n\n");
      blockDialog.querySelector("footer button").onclick = () => {
        app.modify(
          blocks.map((b) => b.dataset.galleyBlock),
          "replace",
          input.value,
        );
        blockDialog.close();
      };
      blockDialog.showModal();
      input.focus();
    }
    function closeMenu() {
      menu?.remove();
      menu = undefined;
    }
    function makeAnnotation(quote, kind, metadata = {}) {
      return {
        id: crypto.randomUUID(),
        kind,
        targetKind: ["latex", "pdf"].includes(app.snapshot().format)
          ? app.snapshot().format
          : "html",
        quote,
        note: "",
        color: "yellow",
        createdAt: Date.now(),
        ...metadata,
      };
    }
    function open(ann) {
      current = { ...ann };
      $("feedback-title").textContent =
        ann.kind === "edit" ? "Propose replacement" : "Annotation";
      $("feedback-quote").textContent = ann.quote || "Media / region";
      $("feedback-note").value = ann.note || "";
      $("feedback-replacement").value = ann.replacement || "";
      $("feedback-replacement-label").hidden = ann.kind !== "edit";
      $("feedback-color").value = ann.color || "yellow";
      closeMenu();
      dialog.showModal();
      $("feedback-note").focus();
    }
    $("feedback-save").onclick = () =>
      app.perform(async () => {
        const ann = {
          ...current,
          note: $("feedback-note").value,
          color: $("feedback-color").value,
          ...(current.kind === "edit"
            ? { replacement: $("feedback-replacement").value }
            : {}),
        };
        annotations = (await app.api("/annotations", { annotation: ann }))
          .annotations;
        dialog.close();
        paint();
        renderNotes();
        app.changed();
      });
    function textRange(quote, scope = doc?.body) {
      if (!scope || !quote) return null;
      const walker = scope.ownerDocument.createTreeWalker(
        scope,
        NodeFilter.SHOW_TEXT,
        {
          acceptNode(node) {
            return node.parentElement?.closest(
              "script,style,.galley-review,[data-galley-ui]",
            )
              ? NodeFilter.FILTER_REJECT
              : NodeFilter.FILTER_ACCEPT;
          },
        },
      );
      let text = "",
        nodes = [],
        node,
        previousBlock;
      while ((node = walker.nextNode())) {
        const block = node.parentElement.closest(
          "p,h1,h2,h3,h4,h5,h6,li,td,th,blockquote",
        );
        if (previousBlock && block && previousBlock !== block) text += "\n";
        nodes.push({ node, start: text.length });
        text += node.nodeValue;
        if (block) previousBlock = block;
      }
      // Selection text inserts visual paragraph breaks, while the HTML may not.
      // Normalize whitespace for matching and retain offsets for a real DOM Range.
      let normalized = "",
        offsets = [];
      for (let i = 0; i < text.length; i++) {
        if (/\s/.test(text[i])) {
          if (normalized.endsWith(" ")) continue;
          normalized += " ";
        } else normalized += text[i];
        offsets.push(i);
      }
      const needle = quote.replace(/\s+/g, " ").trim(),
        index = normalized.indexOf(needle);
      if (!needle || index < 0 || normalized.indexOf(needle, index + 1) >= 0)
        return null;
      const at = offsets[index],
        end = offsets[index + needle.length - 1] + 1;
      const first = nodes.find((n) => n.start + n.node.length > at),
        last = [...nodes].reverse().find((n) => n.start < end);
      if (!first || !last) return null;
      const range = scope.ownerDocument.createRange();
      range.setStart(first.node, at - first.start);
      range.setEnd(last.node, end - last.start);
      return range;
    }
    function rangeFor(ann) {
      let scope = ann.blockId
        ? doc?.querySelector(`[data-galley-block="${CSS.escape(ann.blockId)}"]`)
        : null;
      if (!scope && ann.paraNum)
        scope = doc?.querySelectorAll("p")[ann.paraNum - 1];
      return textRange(ann.quote, scope) || textRange(ann.quote);
    }
    function paint() {
      if (!doc?.defaultView.CSS?.highlights) return;
      for (const color of ["yellow", "teal", "pink", "purple"]) {
        const ranges = annotations
          .filter((a) => (a.color || "yellow") === color)
          .map(rangeFor)
          .filter(Boolean);
        doc.defaultView.CSS.highlights.set(
          "galley-" + color,
          new Highlight(...ranges),
        );
      }
      if (!doc.getElementById("feedback-highlight-style")) {
        const style = doc.createElement("style");
        style.id = "feedback-highlight-style";
        style.textContent =
          "::highlight(galley-yellow){background:#fff0a8;color:inherit}::highlight(galley-teal){background:#bdece0;color:inherit}::highlight(galley-pink){background:#ffd3e2;color:inherit}::highlight(galley-purple){background:#e5d6ff;color:inherit}";
        doc.head.append(style);
      }
    }
    async function refresh() {
      annotations = (await app.api("/annotations")).annotations;
      paint();
      app.count(annotations.length);
      return annotations;
    }
    function renderNotes() {
      const list = $("notes-list");
      list.replaceChildren();
      if (!annotations.length)
        list.textContent =
          "Select text and right-click to add a note or highlight.";
      for (const ann of annotations) {
        const card = document.createElement("article");
        card.className = "note-card";
        const quote = document.createElement("blockquote");
        quote.textContent = ann.quote || "Region / image";
        const note = document.createElement("p");
        note.textContent = ann.note || "";
        card.append(quote);
        if (ann.replacement) {
          const replacement = document.createElement("ins");
          replacement.textContent = ann.replacement;
          card.append(replacement);
        }
        card.append(note);
        if (ann.mediaPath && /^assets\/galley\/[\w.-]+$/.test(ann.mediaPath)) {
          const img = document.createElement("img");
          img.src = "/" + ann.mediaPath;
          img.alt = ann.note;
          card.append(img);
        }
        const actions = document.createElement("div");
        for (const [label, fn] of [
          [
            "Jump",
            () => {
              notes.close();
              const range = rangeFor(ann);
              if (range) {
                range.startContainer.parentElement.scrollIntoView({
                  block: "center",
                });
                doc.getSelection().removeAllRanges();
                doc.getSelection().addRange(range);
              } else app.reveal(ann);
            },
          ],
          [
            "Edit",
            () => {
              notes.close();
              open(ann);
            },
          ],
          [
            "Ask agent",
            () => {
              notes.close();
              app.ask(ann.quote, ann.note || "Help with this passage.", ann);
            },
          ],
          [
            "Delete",
            () =>
              app.perform(async () => {
                annotations = (
                  await app.api("/annotations", { deleteId: ann.id })
                ).annotations;
                paint();
                renderNotes();
                app.changed();
              }),
          ],
        ]) {
          const b = document.createElement("button");
          b.textContent = label;
          b.onclick = fn;
          actions.append(b);
        }
        card.append(actions);
        list.append(card);
      }
    }
    $("notes-copy").onclick = () =>
      void navigator.clipboard.writeText(
        annotations
          .map(
            (a) =>
              `> ${a.quote || ""}\n${a.replacement ? "Proposed: " + a.replacement + "\n" : ""}${a.note || ""}`,
          )
          .join("\n\n"),
      );
    $("notes-export").onclick = () => {
      const link = document.createElement("a");
      link.href = URL.createObjectURL(
        new Blob([JSON.stringify(annotations, null, 2)], {
          type: "application/json",
        }),
      );
      link.download = "galley-annotations.json";
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    };
    function showContext(event, quote, block, metadata = {}, range) {
      closeMenu();
      if (!quote && !block) return;
      event.preventDefault();
      const frame = doc?.defaultView.frameElement?.getBoundingClientRect();
      const x =
          event.clientX +
          (event.view === doc?.defaultView ? frame?.left || 0 : 0),
        y =
          event.clientY +
          (event.view === doc?.defaultView ? frame?.top || 0 : 0);
      menu = document.createElement("div");
      menu.className = "editor-context-menu";
      menu.setAttribute("role", "menu");
      const title = document.createElement("div");
      title.className = "context-title";
      title.textContent = quote ? quote.slice(0, 70) : "Paragraph";
      menu.append(title);
      function button(label, fn) {
        const b = document.createElement("button");
        b.setAttribute("role", "menuitem");
        b.textContent = label;
        b.onclick = () => {
          closeMenu();
          fn();
        };
        menu.append(b);
      }
      if (quote) {
        button("Ask agent", () => app.ask(quote, undefined, metadata));
        button("Add annotation", () =>
          open(makeAnnotation(quote, "highlight", metadata)),
        );
        button("Highlight only", () =>
          app.perform(async () => {
            annotations = (
              await app.api("/annotations", {
                annotation: makeAnnotation(quote, "highlight", metadata),
              })
            ).annotations;
            paint();
            app.changed();
          }),
        );
        button("Propose replacement", () =>
          open(makeAnnotation(quote, "edit", metadata)),
        );
        button(
          "Copy quote with reference",
          () =>
            void navigator.clipboard.writeText(
              `[${app.snapshot().file}${metadata.texLine ? ":" + metadata.texLine : metadata.paraNum ? " · ¶" + metadata.paraNum : ""}] “${quote}”`,
            ),
        );
        button("Copy text", () => void navigator.clipboard.writeText(quote));
        const existing = annotations.find((a) => a.quote === quote);
        if (existing) button("Edit annotation", () => open(existing));
      }
      if (block && !app.reviewing()) {
        const heading =
          /^H[1-6]$/.test(block.tagName) ||
          Boolean(
            block.querySelector(
              ":scope > h1,:scope > h2,:scope > h3,:scope > h4,:scope > h5,:scope > h6",
            ),
          );
        if (heading && app.snapshot().format === "markdown")
          button("Delete section", () =>
            app.modify(block.dataset.galleyBlock, "delete-section", ""),
          );
        button(heading ? "Edit heading" : "Edit text inline", () => {
          block.focus();
          if (range) {
            doc.getSelection().removeAllRanges();
            doc.getSelection().addRange(range);
          }
        });
        const paragraphBlocks = [
          ...doc.querySelectorAll("[data-galley-block]"),
        ].filter(
          (b) =>
            b.tagName === "P" ||
            (b.tagName === "SECTION" && b.querySelector(":scope > p")),
        );
        const selected =
          range && !range.collapsed
            ? paragraphBlocks.filter((b) => range.intersectsNode(b))
            : [];
        if (selected.length > 1) {
          button("Edit / merge selected paragraphs", () =>
            editParagraphs(selected),
          );
          button("Delete selected paragraphs", () =>
            app.modify(
              selected.map((b) => b.dataset.galleyBlock),
              "delete",
              "",
            ),
          );
        }
        if (block.closest("section.user-section"))
          button("Delete added section", () =>
            app.modify(block.dataset.galleyBlock, "delete-section", ""),
          );
        const structural = /^(P|H[1-6]|SECTION)$/.test(block.tagName);
        if (structural)
          for (const [label, operation, text] of [
            ["Edit / split paragraph", "replace", block.textContent],
            ["Insert paragraph above", "before", "New paragraph."],
            ["Insert paragraph below", "after", "New paragraph."],
            ["Insert section above", "section-before", "New section"],
            ["Insert section below", "section-after", "New section"],
            ["Delete paragraph", "delete", ""],
          ].filter(
            ([, operation]) =>
              operation !== "replace" ||
              block.tagName === "P" ||
              block.querySelector(":scope > p"),
          ))
            button(label, () => {
              let value = text;
              if (operation === "replace") {
                editParagraphs([block]);
                return;
              }
              app.modify(block.dataset.galleyBlock, operation, value);
            });
      }
      document.body.append(menu);
      menu.style.left =
        Math.max(8, Math.min(x, innerWidth - menu.offsetWidth - 8)) + "px";
      menu.style.top =
        Math.max(8, Math.min(y, innerHeight - menu.offsetHeight - 8)) + "px";
    }
    function attach(document) {
      doc = document;
      paint();
      doc.addEventListener("contextmenu", (event) => {
        const selected = doc.getSelection();
        const block = event.target.closest("[data-galley-block]");
        const quote = selected?.toString().trim() || "";
        const range = selected?.rangeCount
          ? selected.getRangeAt(0).cloneRange()
          : null;
        const paragraphs = [...doc.querySelectorAll("p")];
        const p = event.target.closest("p");
        showContext(
          event,
          quote,
          block,
          {
            blockId: block?.dataset.galleyBlock,
            paraNum: p ? paragraphs.indexOf(p) + 1 : null,
          },
          range,
        );
      });
      doc.addEventListener("pointerdown", closeMenu);
    }
    document.addEventListener("pointerdown", (event) => {
      if (menu && !menu.contains(event.target)) closeMenu();
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") closeMenu();
    });
    return {
      attach,
      refresh,
      showNotes: async () => {
        await refresh();
        renderNotes();
        notes.showModal();
      },
      sourceMenu(event, textarea) {
        const quote = textarea.value.slice(
          textarea.selectionStart,
          textarea.selectionEnd,
        );
        showContext(event, quote, null, {
          texFile:
            app.snapshot().format === "latex" ? app.snapshot().path : undefined,
          texLine: textarea.value.slice(0, textarea.selectionStart).split("\n")
            .length,
        });
      },
      async addMedia(asset, metadata = {}) {
        const ann = makeAnnotation("", "region", {
          targetKind: "pdf",
          ...metadata,
          mediaPath: asset.path,
          note: asset.name,
        });
        annotations = (await app.api("/annotations", { annotation: ann }))
          .annotations;
        app.changed();
      },
      get annotations() {
        return annotations;
      },
    };
  },
};
