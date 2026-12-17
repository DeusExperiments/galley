(() => {
  "use strict";
  const $ = (id) => document.getElementById(id),
    source = $("source"),
    preview = $("preview"),
    dialog = $("review-dialog");
  const token = document.querySelector('meta[name="galley-token"]').content;
  let activeFile = new URL(location.href).searchParams.get("file") || "",
    streamEpoch = 0,
    selectionMeta = {};
  let snapshot,
    run,
    providers = [],
    conversation,
    selection = "",
    view = "article",
    actionBusy = false;
  let proofDirty = false;
  let renderedSource = "",
    inlineChanges = {},
    inlineTimer,
    inlineVersion = 0,
    renderVersion = 0,
    lastBlock;
  let scrollY = 0,
    anchorQuote = "",
    anchorOffset = 0,
    reviewMode = "agent",
    diskVersion;
  let media = [],
    framePaths = [],
    streamController,
    liveStatus = "",
    modelsSequence = 0,
    localVersion = 0,
    modelCatalog = [];
  let chatAtEnd = true;
  const chatScroll = $("chat-scroll");
  let reviewActive = false,
    dismissedReview,
    liveReviewVersion = 0;
  const dirty = () =>
    snapshot &&
    (proofDirty ||
      source.value !== snapshot.source ||
      Object.keys(inlineChanges).length > 0);
  const editorUrl = (path) =>
    "/api/editor" +
    path +
    (activeFile
      ? (path.includes("?") ? "&" : "?") +
        "file=" +
        encodeURIComponent(activeFile)
      : "");
  const isProof = () => ["pdf", "latex"].includes(snapshot?.format);
  async function api(path = "", data) {
    const r = await fetch(editorUrl(path), {
      method: data === undefined ? "GET" : "POST",
      headers: {
        "X-Galley-Token": token,
        ...(data === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: data === undefined ? undefined : JSON.stringify(data),
      cache: "no-store",
    });
    const value = await r.json();
    if (!r.ok) throw new Error(value.error || `Request failed (${r.status})`);
    return value;
  }
  function notice(text, success = false) {
    $("notice").textContent = text;
    $("notice").hidden = !text;
    $("notice").dataset.kind = success ? "success" : "error";
    $("clear-notice").hidden = !text;
  }
  $("clear-notice").onclick = () => notice("");
  function update() {
    $("legacy-tools").hidden = snapshot?.format !== "html";
    for (const id of [
      "upload",
      "assemble-gif",
      "add-paragraph",
      "accept",
      "review-disk",
      "provider",
      "accept-all",
      "reject-all",
    ])
      $(id).disabled = actionBusy;
    document
      .querySelectorAll(".media-item button, [data-view]")
      .forEach((button) => (button.disabled = actionBusy));
    $("provider").disabled = actionBusy || !conversation;
    source.readOnly = actionBusy || reviewActive || snapshot?.readOnly;
    source.hidden = view !== "source" || reviewActive;
    $("source-review").hidden = view !== "source" || !reviewActive;
    $("inline-review-bar").hidden = !reviewActive;
    $("format-bar").hidden = view === "source" || reviewActive;
    $("review-count").textContent =
      `${run?.changes?.filter((c) => c.status === "pending").length || 0} changes to review · ${snapshot?.format === "pdf" ? "accepted edits update the PDF working copy" : "accepted changes save immediately"}`;
    $("add-paragraph").disabled =
      actionBusy || reviewActive || snapshot?.format === "pdf";
    preview.contentDocument
      ?.querySelectorAll(
        ".galley-review button,.galley-review-paragraph button",
      )
      .forEach((b) => (b.disabled = actionBusy));
    $("source-review")
      .querySelectorAll("button")
      .forEach((b) => (b.disabled = actionBusy));
    preview.contentDocument
      ?.querySelectorAll("[data-galley-block]")
      .forEach(
        (el) => (el.contentEditable = String(!actionBusy && !reviewActive)),
      );
    $("save-state").textContent = dirty() ? "Unsaved changes" : "Saved locally";
    $("word-count").textContent =
      `${source.value.trim().split(/\s+/).filter(Boolean).length.toLocaleString()} words`;
    $("save").disabled =
      !snapshot || (snapshot.readOnly && !proofDirty) || !dirty() || actionBusy;
    $("source-file").disabled = actionBusy;
    $("rebuild").hidden = snapshot?.format !== "latex";
    $("rebuild").disabled = actionBusy;
    document.querySelector("[data-view=source]").textContent =
      snapshot?.format === "pdf" ? "Extracted text" : "Source";
    $("ask").dataset.stop = String(run?.status === "running");
    $("ask").textContent = run?.status === "running" ? "■" : "↑";
    $("ask").setAttribute(
      "aria-label",
      run?.status === "running" ? "Stop response" : "Send message",
    );
    $("ask").title =
      run?.status === "running" ? "Stop response" : "Send message (Enter)";
    $("composer-status").textContent =
      run?.status === "ready"
        ? "Review the pending edits to continue."
        : run?.status === "running"
          ? "Working in the background."
          : "Changes are yours to accept.";
    $("active-model").textContent = $("model").value || "Default model";
    $("retry").disabled =
      actionBusy || ["running", "ready"].includes(run?.status);
    $("ask").disabled =
      !snapshot ||
      actionBusy ||
      run?.status === "ready" ||
      (run?.status !== "running" &&
        (!$("instruction").value.trim() ||
          !providers.find((p) => p.id === $("provider").value)?.installed));
    $("new-thread").disabled =
      actionBusy || ["running", "ready"].includes(run?.status);
    updateSuggestions();
  }
  async function perform(fn) {
    if (actionBusy) return;
    actionBusy = true;
    update();
    try {
      await fn();
    } catch (e) {
      notice(e.message);
      if (dialog.open) $("review-help").textContent = e.message;
      if ($("media-dialog").open) $("media-status").textContent = e.message;
    } finally {
      actionBusy = false;
      update();
    }
  }
  async function flushInline() {
    if (isProof()) await preview.contentWindow?.GalleyProofInline?.flush();
    clearTimeout(inlineTimer);
    if (!Object.keys(inlineChanges).length) return;
    const seq = ++inlineVersion;
    const r = await api("/inline", {
      source: renderedSource,
      changes: { ...inlineChanges },
    });
    if (seq === inlineVersion) {
      source.value = r.source;
      localVersion++;
      update();
    }
  }
  function rememberPosition() {
    const doc = preview.contentDocument;
    if (!doc) return;
    scrollY = preview.contentWindow.scrollY;
    const el = [...doc.querySelectorAll("[data-galley-block]")].find(
      (e) => e.getBoundingClientRect().top >= 0,
    );
    anchorQuote = el?.textContent.slice(0, 160) || "";
    anchorOffset = el?.getBoundingClientRect().top || 0;
  }
  async function render() {
    if (isProof()) {
      renderedSource = source.value;
      inlineChanges = {};
      if (!preview.src.endsWith("/__galley/proof")) {
        preview.removeAttribute("srcdoc");
        preview.setAttribute("sandbox", "allow-same-origin allow-scripts");
        preview.src = "/__galley/proof";
      }
      mountReview();
      update();
      return;
    }
    preview.setAttribute("sandbox", "allow-same-origin");
    const seq = ++renderVersion,
      sent = source.value,
      version = localVersion;
    const r = await api("/render", { source: sent, editable: true });
    if (
      seq !== renderVersion ||
      source.value !== sent ||
      localVersion !== version
    )
      return;
    rememberPosition();
    renderedSource = sent;
    inlineChanges = {};
    lastBlock = undefined;
    preview.srcdoc = r.html;
    update();
  }
  preview.addEventListener("load", () => {
    const doc = preview.contentDocument;
    if (!doc) return;
    if (isProof()) {
      mountReview();
      return;
    }
    feedback.attach(doc);
    const style = doc.createElement("style");
    style.textContent =
      "[data-galley-block]{outline:1px solid transparent;outline-offset:5px;transition:outline-color .15s}[data-galley-block]:hover{outline-color:#dce7d5}[data-galley-block]:focus{outline-color:#9fb18f}[contenteditable]{caret-color:#315e47}body{padding-bottom:45px!important}";
    doc.head.append(style);
    preview.contentWindow.scrollTo(0, scrollY);
    if (anchorQuote) {
      const el = [...doc.querySelectorAll("[data-galley-block]")].find(
        (e) => e.textContent.slice(0, 160) === anchorQuote,
      );
      if (el)
        preview.contentWindow.scrollBy(
          0,
          el.getBoundingClientRect().top - anchorOffset,
        );
    }
    doc.querySelectorAll("[data-galley-block]").forEach((el) => {
      el.contentEditable = String(!actionBusy && !reviewActive);
      el.spellcheck = true;
    });
    mountReview();
    doc.addEventListener("focusin", (e) => {
      const block = e.target.closest?.("[data-galley-block]");
      if (block) lastBlock = block.dataset.galleyBlock;
    });
    doc.addEventListener("input", (e) => {
      const block = e.target.closest?.("[data-galley-block]");
      if (!block) return;
      inlineChanges[block.dataset.galleyBlock] = block.innerHTML;
      localVersion++;
      update();
      clearTimeout(inlineTimer);
      inlineTimer = setTimeout(
        () => flushInline().catch((e) => notice(e.message)),
        250,
      );
    });
    doc.addEventListener("paste", (e) => {
      if (!e.target.closest?.("[data-galley-block]")) return;
      e.preventDefault();
      doc.execCommand(
        "insertText",
        false,
        e.clipboardData.getData("text/plain"),
      );
    });
    doc.addEventListener("mouseup", () =>
      captureSelection(doc.getSelection()?.toString() || ""),
    );
    doc.addEventListener("keyup", () =>
      captureSelection(doc.getSelection()?.toString() || ""),
    );
    doc.addEventListener("keydown", (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void perform(save);
      }
      if (e.key === "Enter" && !e.shiftKey && snapshot?.format === "html") {
        e.preventDefault();
        doc.execCommand("insertLineBreak");
      }
    });
    doc.addEventListener("click", (e) => {
      if (e.target.closest?.("a")) e.preventDefault();
    });
  });
  function captureSelection(text) {
    if (!text.trim()) return;
    selection = text.slice(0, 32000);
    $("selection").textContent = selection;
    $("selection-card").hidden = false;
    updateSuggestions();
  }
  source.addEventListener("select", () =>
    captureSelection(
      source.value.slice(source.selectionStart, source.selectionEnd),
    ),
  );
  $("clear-selection").onclick = () => {
    selection = "";
    $("selection-card").hidden = true;
    updateSuggestions();
  };
  source.addEventListener("input", () => {
    localVersion++;
    update();
  });
  document.querySelectorAll("[data-command]").forEach((button) => {
    button.onmousedown = (e) => e.preventDefault();
    button.onclick = () => {
      preview.contentDocument?.execCommand(button.dataset.command);
    };
  });
  document.querySelectorAll("[data-view]").forEach(
    (button) =>
      (button.onclick = () =>
        perform(async () => {
          await flushInline();
          inlineChanges = {};
          renderedSource = source.value;
          view = button.dataset.view;
          source.hidden = view !== "source";
          preview.hidden = view === "source";
          $("format-bar").hidden = view === "source";
          document
            .querySelectorAll("[data-view]")
            .forEach((b) =>
              b.setAttribute("aria-pressed", String(b === button)),
            );
          if (view === "article") await render();
        })),
  );
  function loadSnapshot(next) {
    snapshot = next;
    if (
      run?.status === "ready" &&
      next.revision === run.reviewRevision &&
      dismissedReview !== run.id
    )
      reviewActive = true;
    source.value = next.source;
    inlineChanges = {};
    localVersion++;
    $("filename").textContent = next.file;
    $("context-file").textContent = "▤ " + next.file;
    $("format-label").textContent = next.format.toUpperCase();
    $("source-file").hidden = !next.files;
    if (next.files) {
      $("source-file").replaceChildren();
      for (const file of next.files) {
        const option = document.createElement("option");
        option.value = file;
        option.textContent = file;
        $("source-file").append(option);
      }
      $("source-file").value = next.path;
    }
    if (next.warning) notice(next.warning);
    void feedback.refresh().catch((e) => notice(e.message));
    document.title = next.file + " · Galley";
    $("external").hidden = true;
    update();
    return render();
  }
  async function save() {
    await flushInline();
    if (source.value === snapshot.source) {
      inlineChanges = {};
      update();
      return;
    }
    const sent = source.value;
    const version = localVersion;
    snapshot = await api("/save", {
      source: sent,
      revision: snapshot.revision,
    });
    if (snapshot.compiled && !snapshot.compiled.ok)
      notice(
        snapshot.compiled.errorSummary ||
          "Source saved; PDF compilation failed.",
      );
    if (version === localVersion) {
      inlineChanges = {};
      await render();
    }
    update();
    if (!snapshot.compiled || snapshot.compiled.ok)
      notice(
        snapshot.format === "latex"
          ? "Source saved and PDF rebuilt."
          : "Saved locally. Previous source kept in version backups.",
        true,
      );
  }
  $("save").onclick = () => perform(save);
  document.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      void perform(save);
    }
  });
  window.addEventListener("beforeunload", (e) => {
    if (dirty()) {
      e.preventDefault();
      e.returnValue = "";
    }
  });
  function scrollChat(force = false) {
    if (force || chatAtEnd)
      requestAnimationFrame(() => {
        chatScroll.scrollTop = chatScroll.scrollHeight;
        $("jump-latest").hidden = true;
      });
  }
  chatScroll.addEventListener("scroll", () => {
    chatAtEnd =
      chatScroll.scrollHeight - chatScroll.scrollTop - chatScroll.clientHeight <
      70;
    $("jump-latest").hidden = chatAtEnd;
  });
  new ResizeObserver((entries) => {
    document.documentElement.style.setProperty(
      "--composer-height",
      entries[0].contentRect.height + 22 + "px",
    );
  }).observe(document.querySelector(".composer-area"));
  const layoutObserver = new ResizeObserver(() => {
    const top = document
      .querySelector(".workspace")
      .getBoundingClientRect().top;
    document.documentElement.style.setProperty("--workspace-top", top + "px");
  });
  for (const el of [
    document.querySelector(".topbar"),
    $("notice"),
    $("external"),
  ])
    layoutObserver.observe(el);
  $("jump-latest").onclick = () => {
    chatAtEnd = true;
    scrollChat(true);
  };
  async function copyText(text, button) {
    try {
      await navigator.clipboard.writeText(text);
      const label = button.textContent;
      button.textContent = "Copied";
      setTimeout(() => (button.textContent = label), 1400);
    } catch {
      notice("Clipboard access is unavailable. Select the text to copy it.");
    }
  }
  function compose(text, mode) {
    setChatOpen(true);
    $("instruction").value = text;
    if (mode) $("mode").value = mode;
    resizeComposer();
    saveChatDraft();
    update();
    $("instruction").focus();
  }
  function enhanceCode(body) {
    body.querySelectorAll("pre").forEach((pre) => {
      const code = pre.querySelector("code");
      if (!code) return;
      const button = document.createElement("button");
      button.className = "code-copy";
      button.textContent = "Copy code";
      button.onclick = () => void copyText(code.textContent, button);
      pre.append(button);
    });
  }
  async function refreshConversation() {
    conversation = await api("/conversation");
    const list = $("messages");
    const ids = new Set(conversation.messages.map((m) => m.id));
    list.querySelectorAll("[data-message-id]").forEach((el) => {
      if (!ids.has(el.dataset.messageId)) el.remove();
    });
    const empty = list.querySelector(".empty-chat");
    if (empty) empty.hidden = conversation.messages.length > 0;
    for (const m of conversation.messages) {
      let card = [...list.children].find((el) => el.dataset.messageId === m.id);
      if (!card) {
        card = document.createElement("article");
        card.className = "message " + m.role;
        card.dataset.messageId = m.id;
        list.append(card);
      }
      const fingerprint = JSON.stringify([m.text, m.status, m.review]);
      if (card.dataset.render === fingerprint) continue;
      card.dataset.render = fingerprint;
      card.replaceChildren();
      const header = document.createElement("div");
      header.className = "message-header";
      if (m.role === "assistant") {
        const avatar = document.createElement("span");
        avatar.className = "message-avatar";
        avatar.textContent = m.provider === "claude" ? "✳" : "◈";
        header.append(avatar);
      }
      const role = document.createElement("span");
      role.className = "role";
      role.textContent =
        m.role === "user"
          ? "You"
          : m.role === "assistant"
            ? m.provider === "claude"
              ? "Claude"
              : "Codex"
            : "Galley";
      const time = document.createElement("time");
      time.className = "message-time";
      const date = new Date(m.createdAt);
      time.dateTime = date.toISOString();
      time.textContent = date.toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
      });
      time.title = date.toLocaleString();
      header.append(role, time);
      const body = document.createElement("div");
      body.className = "message-body";
      if (m.role === "assistant" && m.html) {
        body.innerHTML = m.html;
        enhanceCode(body);
      } else body.textContent = m.text;
      card.append(header, body);
      const actions = document.createElement("div");
      actions.className = "message-actions";
      const copy = document.createElement("button");
      copy.textContent = "Copy";
      copy.setAttribute("aria-label", `Copy ${role.textContent} message`);
      copy.onclick = () => void copyText(m.text, copy);
      actions.append(copy);
      if (m.role === "user") {
        const edit = document.createElement("button");
        edit.textContent = "Use prompt";
        edit.onclick = () => compose(m.text);
        actions.append(edit);
      }
      if ((m.status && !["done", "ready"].includes(m.status)) || m.review) {
        const outcome = document.createElement("span");
        outcome.className = "outcome";
        outcome.textContent = m.review
          ? `${m.review.accepted} accepted · ${m.review.rejected} rejected${m.review.pending ? ` · ${m.review.pending} pending` : ""}`
          : m.status;
        actions.append(outcome);
      }
      card.append(actions);
    }
    updateSuggestions();
    scrollChat();
  }
  function showRun(next) {
    run = next;
    liveStatus = next?.status || "";
    liveReviewVersion = next?.reviewVersion || 0;
    if (next?.status !== "ready") reviewActive = false;
    else if (
      !dirty() &&
      !preview.contentWindow?.GalleyProofInline?.isEditing() &&
      snapshot?.revision === next.reviewRevision &&
      dismissedReview !== next.id
    )
      reviewActive = true;
    mountReview();
    $("run-card").hidden =
      !next ||
      (["accepted", "rejected", "reviewed", "done"].includes(next.status) &&
        !next.assets?.length);
    if (!next) {
      update();
      return;
    }
    const labels = {
      running: "Working…",
      ready: "Edits ready for review",
      accepted: "Accepted",
      reviewed: "Review complete",
      rejected: "Discarded",
      cancelled: "Stopped",
      failed: "Could not complete",
      done: "Ready",
    };
    $("run-card").dataset.status = next.status;
    $("run-state").textContent =
      next.status === "running"
        ? next.activity ||
          `${next.provider === "claude" ? "Claude" : "Codex"} is connecting`
        : labels[next.status];
    $("run-summary").textContent =
      next.status === "ready" ? "" : next.error || next.progress || "";
    $("retry").hidden = !["failed", "cancelled"].includes(next.status);
    $("error-details").hidden = true;
    if (next.status === "failed" && /active writer/i.test(next.error || "")) {
      $("run-summary").textContent =
        "Codex could not reopen this session. Retry to recover the connection; your article and conversation are saved.";
      $("error-details").hidden = false;
      $("error-detail").textContent = next.error;
    }
    if (next.status === "cancelled")
      $("run-summary").textContent =
        "Response stopped. You can retry or send a new message.";
    updateElapsed();
    scrollChat();
    $("cancel").hidden = next.status !== "running";
    $("proposal-actions").hidden = next.status !== "ready";
    $("generated-media").replaceChildren();
    for (const a of next.assets || []) {
      const img = document.createElement("img");
      img.src = "/" + a.path;
      img.alt = a.name;
      const b = document.createElement("button");
      b.textContent = "Insert into article";
      b.onclick = () => perform(() => insertAsset(a));
      $("generated-media").append(img, b);
    }
    update();
  }
  function reviewCard(doc, change, index) {
    const card = doc.createElement("section");
    card.className = "galley-review";
    card.dataset.changeId = change.id;
    card.contentEditable = "false";
    const header = doc.createElement("div");
    header.className = "galley-review-heading";
    const label = doc.createElement("strong");
    label.textContent = `Change ${index + 1}${snapshot?.format === "latex" ? " · " + snapshot.path + ":" + change.line : snapshot?.format === "pdf" ? " · p." + change.page : ""}`;
    header.append(label);
    for (const [name, text] of [
      ["accept", "✓ Accept"],
      ["reject", "✕ Reject"],
    ]) {
      const button = doc.createElement("button");
      button.type = "button";
      window.GalleyReviewUI.icon(
        button,
        name,
        `${name === "accept" ? "Accept" : "Reject"} change ${index + 1}`,
      );
      button.className = name;
      button.disabled = actionBusy;
      button.onclick = () => perform(() => action(name, change.id));
      header.append(button);
    }
    const diff = doc.createElement("pre");
    diff.className = "galley-review-diff";
    for (const op of change.ops) {
      const span = doc.createElement(
        op.op === "insert" ? "ins" : op.op === "delete" ? "del" : "span",
      );
      span.textContent = op.text;
      diff.append(span);
    }
    card.append(header, diff);
    return card;
  }
  let mappingReview;
  async function locateProofChanges() {
    if (snapshot?.format !== "latex" || !run?.changes) return;
    const key = run.id + ":" + run.reviewVersion + ":" + snapshot.revision;
    if (mappingReview === key) return;
    mappingReview = key;
    const currentRun = run,
      currentPath = snapshot.path;
    await Promise.all(
      currentRun.changes
        .filter((c) => c.status === "pending")
        .map(async (change) => {
          try {
            const result = await fetch(
              "/api/synctex/forward?file=" +
                encodeURIComponent(currentPath) +
                "&line=" +
                change.line,
            ).then((r) => r.json());
            change.page = result.box?.page || 1;
            change.geometry = result.box;
          } catch {
            change.page = 1;
          }
        }),
    );
    if (run === currentRun) mountReview();
  }
  const reviewParagraphs = new Map();
  function mountReview() {
    void locateProofChanges();
    for (const [element, html] of reviewParagraphs) {
      if (element.isConnected) {
        element.innerHTML = html;
        element.classList.remove("galley-review-paragraph");
      }
    }
    reviewParagraphs.clear();
    const doc = preview.contentDocument;
    doc?.querySelectorAll(".galley-review").forEach((el) => el.remove());
    $("source-review").replaceChildren();
    if (isProof())
      proofMessage({
        type: "galley:proof-review",
        active: reviewActive && snapshot?.revision === run?.reviewRevision,
        changes: run?.changes || [],
      });
    if (
      !reviewActive ||
      !run?.changes ||
      snapshot?.revision !== run.reviewRevision
    ) {
      reviewActive = false;
      return;
    }
    if (doc && !doc.getElementById("galley-review-style")) {
      const style = doc.createElement("style");
      style.id = "galley-review-style";
      style.textContent = REVIEW_STYLE;
      doc.head.append(style);
    }
    const placedIds = new Set();
    if (doc && !isProof())
      for (const paragraph of run.paragraphs || []) {
        const anchor = doc.querySelector(
          `[data-galley-block="${paragraph.blockId}"]`,
        );
        if (!anchor) continue;
        reviewParagraphs.set(anchor, anchor.innerHTML);
        anchor.classList.add("galley-review-paragraph");
        const content = window.GalleyReviewUI.content(
          doc,
          paragraph.html,
          paragraph.ops,
        );
        content.className = "galley-review-prose";
        const controls = doc.createElement("span");
        controls.className = "galley-review-actions";
        controls.contentEditable = "false";
        for (const id of paragraph.changeIds) {
          const index = run.changes.findIndex((c) => c.id === id);
          const pair = doc.createElement("span");
          pair.className = "galley-review-pair";
          pair.dataset.changeId = id;
          for (const name of ["accept", "reject"]) {
            const button = doc.createElement("button");
            button.className = name;
            button.disabled = actionBusy;
            window.GalleyReviewUI.icon(
              button,
              name,
              `${name === "accept" ? "Accept" : "Reject"} change ${index + 1}`,
            );
            const change = run.changes[index];
            button.title = `${name === "accept" ? "Accept" : "Reject"}: ${change.oldText.slice(0, 70)} → ${change.newText.slice(0, 70)}`;
            button.onclick = () => perform(() => action(name, id));
            pair.append(button);
          }
          controls.append(pair);
          placedIds.add(id);
        }
        anchor.replaceChildren(content, controls);
      }
    let offset = 0;
    const placed = new Map();
    for (const [index, change] of run.changes.entries()) {
      if (change.status !== "pending") continue;
      if (doc && !isProof() && !placedIds.has(change.id)) {
        const card = reviewCard(doc, change, index);
        let anchor = isProof()
          ? doc.querySelector(`.pdf-page-wrap[data-page="${change.page || 1}"]`)
          : change.blockId
            ? doc.querySelector(`[data-galley-block="${change.blockId}"]`)
            : null;
        if (anchor) {
          anchor = anchor.closest("table,ul,ol,figure") || anchor;
          (placed.get(anchor) || anchor).after(card);
          placed.set(anchor, card);
        } else if (!isProof())
          (doc.querySelector("article,main") || doc.body).append(card);
      }
      const context = document.createElement("pre");
      context.className = "source-context";
      context.textContent = source.value.slice(offset, change.currentStart);
      $("source-review").append(context, reviewCard(document, change, index));
      offset = change.currentEnd;
    }
    const tail = document.createElement("pre");
    tail.className = "source-context";
    tail.textContent = source.value.slice(offset);
    $("source-review").append(tail);
  }
  const REVIEW_STYLE = `
.galley-review-paragraph{position:relative!important;outline:none!important}
.galley-review-prose{display:contents!important}
.galley-review-paragraph ins,.galley-review ins{background:transparent!important;color:inherit!important;text-decoration:underline!important;text-decoration-color:#319265!important;text-decoration-thickness:1.5px!important;text-underline-offset:3px!important}
.galley-review-paragraph del,.galley-review del{background:transparent!important;color:#a27870!important;margin-right:.16em!important;text-decoration:line-through!important;text-decoration-thickness:1px!important}
.galley-review-actions{position:absolute!important;right:0!important;top:-25px!important;display:flex!important;gap:5px!important;z-index:3!important}
.galley-review-pair{display:inline-flex!important;gap:2px!important}
.galley-review-paragraph button,.galley-review button{display:inline-flex!important;align-items:center!important;justify-content:center!important;width:23px!important;height:23px!important;padding:0!important;border:0!important;border-radius:50%!important;background:#f4f8f3!important;color:#2a7453!important;cursor:pointer!important;font:14px/1 system-ui!important;transition:background .15s,transform .15s!important}
.galley-review-paragraph button.reject,.galley-review button.reject{color:#a46e65!important;background:#faf5f3!important}
.galley-review-paragraph button:hover,.galley-review button:hover{transform:translateY(-1px)!important;background:#e3eee5!important}
.galley-review-paragraph button:focus-visible,.galley-review button:focus-visible{outline:2px solid #7cae91!important;outline-offset:2px!important}
.galley-review-paragraph button:disabled,.galley-review button:disabled{opacity:.4!important;cursor:wait!important}
.galley-review{position:relative!important;display:block!important;box-sizing:border-box!important;margin:16px 0!important;padding:0!important;border:0!important;background:transparent!important;color:inherit!important;box-shadow:none!important;font:inherit!important;text-align:left!important}
.galley-review-heading{display:flex!important;justify-content:flex-end!important;gap:3px!important}
.galley-review-heading strong{position:absolute!important;width:1px!important;height:1px!important;overflow:hidden!important;clip-path:inset(50%)!important}
.galley-review-diff{white-space:pre-wrap!important;overflow-wrap:anywhere!important;margin:0!important;padding:0!important;background:transparent!important;color:inherit!important;font:inherit!important}
`;
  const reviewStyle = document.createElement("style");
  reviewStyle.textContent = REVIEW_STYLE;
  document.head.append(reviewStyle);
  async function connectStream() {
    const epoch = ++streamEpoch;
    streamController?.abort();
    streamController = new AbortController();
    try {
      const response = await fetch(editorUrl("/events"), {
        headers: { "X-Galley-Token": token },
        signal: streamController.signal,
      });
      if (!response.ok) throw new Error("Connection interrupted");
      $("connection-dot").dataset.state = "connected";
      $("connection-dot").title = "Connected to your local Galley server";
      const reader = response.body.getReader(),
        decoder = new TextDecoder();
      let buffer = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done || epoch !== streamEpoch) break;
        buffer += decoder.decode(value, { stream: true });
        let end;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          const chunk = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          if (!chunk.startsWith("data: ")) continue;
          const state = JSON.parse(chunk.slice(6));
          if (state.status === "running") {
            if (!run || run.id !== state.id)
              run = {
                id: state.id,
                status: "running",
                provider: state.provider,
                createdAt: state.createdAt,
              };
            run.progress = state.progress;
            run.activity = state.activity;
            $("run-card").hidden = false;
            $("run-card").dataset.status = "running";
            $("run-state").textContent =
              state.activity || "Working on your request";
            $("run-summary").textContent = state.progress || "";
            $("cancel").hidden = false;
            $("proposal-actions").hidden = true;
            $("retry").hidden = true;
            updateElapsed();
            scrollChat();
            update();
          }
          if (
            state.status !== liveStatus ||
            state.id !== run?.id ||
            (state.reviewVersion || 0) !== liveReviewVersion
          ) {
            liveStatus = state.status;
            showRun((await api("/run")).run);
            await refreshConversation();
          }
        }
      }
    } catch (e) {
      if (e.name === "AbortError") return;
    }
    if (epoch !== streamEpoch) return;
    $("connection-dot").dataset.state = "reconnecting";
    $("connection-dot").title = "Reconnecting to the local server";
    setTimeout(connectStream, 2000);
  }
  function updateElapsed() {
    const seconds = run?.createdAt
      ? Math.max(0, Math.floor((Date.now() - run.createdAt) / 1000))
      : 0;
    $("run-elapsed").textContent =
      run?.status === "running"
        ? `${Math.floor(seconds / 60) ? Math.floor(seconds / 60) + "m " : ""}${seconds % 60}s`
        : "";
  }
  setInterval(updateElapsed, 1000);
  function resizeComposer() {
    $("instruction").style.height = "auto";
    $("instruction").style.height =
      Math.min(220, Math.max(70, $("instruction").scrollHeight)) + "px";
  }
  function saveChatDraft() {
    if (!snapshot?.documentId) return;
    try {
      const text = $("instruction").value;
      localStorage.setItem("galley.chat.draft." + snapshot.documentId, text);
      $("draft-state").textContent = text ? "Draft saved" : "";
    } catch {}
  }
  $("instruction").oninput = () => {
    resizeComposer();
    saveChatDraft();
    update();
  };
  $("instruction").onkeydown = (e) => {
    if (
      e.key === "Enter" &&
      !e.shiftKey &&
      !e.isComposing &&
      run?.status !== "running"
    ) {
      e.preventDefault();
      if (!$("ask").disabled) $("ask").click();
    }
  };
  $("ask").onclick = () =>
    perform(async () => {
      if (run?.status === "running") {
        await action("cancel");
        return;
      }
      await save();
      if (dirty()) throw new Error("Finish the current edit before sending.");
      const text = $("instruction").value;
      const result = await api("/run", {
        provider: $("provider").value,
        instruction: text,
        revision: snapshot.revision,
        selection,
        mode: $("mode").value,
        model: $("model").value.trim(),
        effort: $("effort").value,
      });
      chatAtEnd = true;
      showRun(result.run);
      $("instruction").value = "";
      resizeComposer();
      saveChatDraft();
      await refreshConversation();
      scrollChat(true);
      notice("");
    });
  $("retry").onclick = () => {
    const previous = [...(conversation?.messages || [])]
      .reverse()
      .find((m) => m.role === "user");
    if (!previous) return;
    compose(previous.text, run?.mode);
    $("ask").click();
  };
  $("settings-toggle").onclick = () => {
    const open = $("agent-settings").hidden;
    $("agent-settings").hidden = !open;
    $("settings-toggle").setAttribute("aria-expanded", String(open));
  };
  $("chat-media").onclick = openMedia;
  function setChatOpen(open, focus = false) {
    document.body.classList.toggle("chat-collapsed", !open);
    $("agent-pane").hidden = !open;
    $("open-chat").hidden = open;
    $("open-chat").setAttribute("aria-expanded", String(open));
    try {
      localStorage.setItem("galley.chat.collapsed", String(!open));
    } catch {}
    if (open) {
      resizeComposer();
      scrollChat();
      if (focus) $("instruction").focus();
    } else if (focus) $("open-chat").focus();
  }
  $("close-chat").onclick = () => setChatOpen(false, true);
  $("open-chat").onclick = () => setChatOpen(true, true);
  let chatClosed = false;
  try {
    chatClosed = localStorage.getItem("galley.chat.collapsed") === "true";
  } catch {}
  setChatOpen(!chatClosed);

  // Contextual prompts are computed locally; updating them never starts a run.
  function updateSuggestions() {
    const started = !!conversation?.messages?.length;
    const starter = $("starter-suggestions");
    const followup = $("followup-suggestions");
    const unavailable = !snapshot || run?.status === "running" || actionBusy;
    starter.hidden = started || unavailable;
    followup.hidden = !started || unavailable;
    if (unavailable) return;
    const target = started ? followup : starter;
    let choices;
    if (run?.status === "ready") {
      choices = [["Review suggested edits", "Accept or reject changes in the document.", "", "review"]];
    } else if (selection) {
      choices = [
        ["Tighten this passage", "Keep the meaning and your voice.", "Make the selected passage clearer and more concise. Preserve my voice and meaning.", "edit"],
        ["Explain this passage", "Unpack the idea together.", "Explain the selected passage and point out anything unclear.", "chat"],
        ["Illustrate this idea", "Turn the selection into a visual.", "Create a diagram explaining the selected passage.", "figure"],
      ];
    } else if (run?.assets?.length && run.status === "done") {
      choices = [
        ["Write a caption", "Connect the visual to your draft.", "Suggest a concise caption and accessible alt text for the visual we just created.", "chat"],
        ["Try an animation", "Show how the idea changes.", "Create a GIF explaining the same concept as the visual we just created.", "gif"],
        ["Check the flow", "Read the text around the visual.", "Review how this document introduces and explains its visuals. Suggest improvements.", "chat"],
      ];
    } else if (["accepted", "reviewed"].includes(run?.status)) {
      choices = [
        ["Check consistency", "Follow through on your latest edits.", "Check the document for consistency after our recent edits. Flag contradictions or repeated points.", "chat"],
        ["Polish the ending", "Bring the main idea home.", "Improve the conclusion to reflect the current document. Preserve my voice.", "edit"],
        ["Find missing support", "Spot claims that need evidence.", "Identify claims in this document that need evidence or citations. Do not invent sources.", "chat"],
      ];
    } else if (started) {
      const lastUser = [...conversation.messages].reverse().find((m) => m.role === "user");
      const discussing = run?.mode === "chat";
      choices = [
        discussing
          ? ["Apply the feedback", "Turn our discussion into edits.", "Apply the concrete writing improvements from our latest discussion. Preserve my voice and factual claims.", "edit"]
          : ["Explore the next step", "Build on this conversation.", "Based on our conversation and the current document, what should we improve next?", "chat"],
        ["Check the structure", "Make the argument easier to follow.", "Review the structure of this document and suggest a clearer order for its ideas.", "chat"],
        ["Make it visual", "Explain an idea with a diagram.", "Create a conceptual diagram explaining the main idea of this document.", "figure"],
      ].filter((choice) => choice[2] !== lastUser?.text);
    } else if (!source.value.trim()) {
      choices = [
        ["Plan the outline", "Start with your topic and audience.", "Help me plan this document. Ask me about the topic, audience, and goal first.", "chat"],
        ["Find an angle", "Explore a few directions.", "Help me find a compelling angle for this document. Ask what I want to write about first.", "chat"],
      ];
    } else {
      choices = [
        ["Polish the opening", "Keep your voice. Find the point.", "Make the introduction clearer. Preserve my voice.", "edit"],
        ["Think it through", "Explore an idea or get feedback.", "What could make this document more compelling?", "chat"],
        ["Make it visual", "A diagram, figure, or animation.", "Create a conceptual diagram explaining this document.", "figure"],
      ];
    }
    const fingerprint = JSON.stringify(choices);
    if (target.dataset.choices !== fingerprint) {
      target.dataset.choices = fingerprint;
      target.replaceChildren(...choices.map(([label, detail, prompt, mode]) => {
        const button = document.createElement("button");
        button.type = "button";
        button.title = detail;
        const title = document.createElement("strong");
        title.textContent = label;
        button.append(title);
        if (!started) {
          const subtitle = document.createElement("small");
          subtitle.textContent = detail;
          button.append(subtitle);
        }
        button.onclick = () => {
          if (mode === "review") $("review").click();
          else compose(prompt, mode);
        };
        return button;
      }));
    }
  }
  let savedChatWidth = 440;
  try {
    savedChatWidth = Number(localStorage.getItem("galley.chat.width")) || 440;
  } catch {}
  function setChatWidth(width) {
    const max = Math.min(800, Math.max(340, innerWidth - 360));
    const value = Math.max(340, Math.min(max, width));
    document.documentElement.style.setProperty("--chat-width", value + "px");
    $("chat-resize").setAttribute("aria-valuenow", String(value));
    $("chat-resize").setAttribute("aria-valuemax", String(max));
    try {
      localStorage.setItem("galley.chat.width", String(value));
    } catch {}
    return value;
  }
  setChatWidth(savedChatWidth);
  $("chat-resize").onpointerdown = (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    document.body.classList.add("resizing");
    const move = (ev) => setChatWidth(innerWidth - ev.clientX);
    const end = () => {
      document.body.classList.remove("resizing");
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", end);
      handle.removeEventListener("pointercancel", end);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
  };
  $("chat-resize").onkeydown = (e) => {
    if (["ArrowLeft", "ArrowRight", "Home"].includes(e.key)) {
      e.preventDefault();
      setChatWidth(
        e.key === "Home"
          ? 440
          : Number($("chat-resize").getAttribute("aria-valuenow")) +
              (e.key === "ArrowLeft" ? 20 : -20),
      );
    }
  };
  $("expand-chat").onclick = () => {
    const width = Number($("chat-resize").getAttribute("aria-valuenow"));
    setChatWidth(width > 500 ? 440 : Math.min(680, innerWidth * 0.55));
  };
  async function action(name, changeId) {
    if (name === "accept") {
      await flushInline();
      if (dirty())
        throw new Error(
          "Save or undo your local edits before accepting a change.",
        );
    }
    const result = await api("/action", { id: run.id, action: name, changeId });
    showRun(result.run);
    if (name === "accept") {
      await loadSnapshot(await api());
      if (isProof())
        preview.contentWindow.postMessage(
          { type: "galley:refresh-notes" },
          location.origin,
        );
      await feedback.refresh();
      if (isProof()) await documentTools.refresh();
    }
    if (result.compiled && !result.compiled.ok)
      notice(
        result.compiled.errorSummary || "Source saved; PDF compilation failed.",
      );
    else mountReview();
    await refreshConversation();
    if (["accepted", "rejected", "reviewed"].includes(run.status))
      if (!result.compiled || result.compiled.ok)
        notice(
          snapshot.format === "pdf"
            ? "Review complete. Accepted changes are saved in the PDF working copy."
            : "Review complete. Your accepted changes are saved.",
          true,
        );
  }
  $("cancel").onclick = () => perform(() => action("cancel"));
  $("reject").onclick = () => perform(() => action("reject"));
  $("new-thread").onclick = () =>
    perform(async () => {
      if (
        !confirm(
          "Start a new conversation for this file? The document and backups stay unchanged.",
        )
      )
        return;
      await api("/conversation/reset", {});
      location.reload();
    });
  function diff(ops) {
    $("diff").replaceChildren();
    for (const op of ops) {
      const el = document.createElement(
        op.op === "insert" ? "ins" : op.op === "delete" ? "del" : "span",
      );
      el.textContent = op.text;
      $("diff").append(el);
    }
  }
  $("review").onclick = () =>
    perform(async () => {
      await flushInline();
      if (dirty())
        throw new Error(
          "Save or undo your local edits before reviewing this proposal.",
        );
      if (snapshot.revision !== run.reviewRevision)
        throw new Error(
          "The article changed since this proposal. Reject the remaining changes and ask for an updated proposal.",
        );
      dismissedReview = undefined;
      reviewActive = true;
      mountReview();
      update();
      preview.contentDocument
        ?.querySelector(".galley-review,.galley-review-paragraph,.proof-review")
        ?.scrollIntoView({ block: "center", behavior: "smooth" });
    });
  $("leave-review").onclick = () => {
    dismissedReview = run?.id;
    reviewActive = false;
    mountReview();
    update();
  };
  $("accept-all").onclick = () => perform(() => action("accept"));
  $("reject-all").onclick = () => perform(() => action("reject"));
  $("close-review").onclick = () => dialog.close();
  $("review-disk").onclick = () =>
    perform(async () => {
      await flushInline();
      reviewMode = "disk";
      diskVersion = await api();
      $("review-title").textContent = "Compare the disk version";
      $("review-summary").textContent =
        "Loading replaces unsaved editor text. Copy any changes you want to keep.";
      diff([
        { op: "delete", text: source.value },
        { op: "insert", text: "\n\n" + diskVersion.source },
      ]);
      $("accept").textContent = "Load disk version";
      dialog.showModal();
    });
  $("accept").onclick = () =>
    perform(async () => {
      await flushInline();
      if (reviewMode === "agent") {
        if (dirty())
          throw new Error(
            "Save your inline edits first; the proposal is based on the earlier source.",
          );
        await action("accept");
      } else {
        const current = await api();
        if (current.revision !== diskVersion.revision)
          throw new Error(
            "The disk file changed again. Reopen the comparison.",
          );
      }
      await loadSnapshot(await api());
      dialog.close();
      notice("Document updated.", true);
    });
  async function models() {
    const seq = ++modelsSequence,
      provider = $("provider").value;
    $("connection").textContent = "Loading models…";
    try {
      const r = await api("/models?provider=" + provider);
      if (seq !== modelsSequence) return;
      modelCatalog = r.models;
      $("models").replaceChildren();
      for (const m of r.models) {
        const o = document.createElement("option");
        o.value = m.id;
        o.label = m.label;
        $("models").append(o);
      }
      updateEfforts();
      $("connection").textContent =
        provider === "codex"
          ? "Live Codex model catalog · account access checked on use"
          : "Claude model aliases · or enter a full model ID";
    } catch (e) {
      if (seq === modelsSequence)
        $("connection").textContent =
          "Model discovery unavailable. Use the default or enter a model ID.";
    }
    update();
  }
  function updateEfforts() {
    const selected = $("effort").value,
      m =
        modelCatalog.find((m) => m.id === $("model").value) ||
        (!$("model").value && modelCatalog.find((m) => m.default));
    const efforts = m?.efforts?.length ? m.efforts : ["low", "medium", "high"];
    $("effort").replaceChildren();
    for (const effort of efforts) {
      const o = document.createElement("option");
      o.value = effort;
      o.textContent =
        {
          none: "None",
          low: "Quick",
          medium: "Balanced",
          high: "Thorough",
          xhigh: "Extra high",
          max: "Maximum",
          ultra: "Ultra",
        }[effort] || effort;
      $("effort").append(o);
    }
    $("effort").value = efforts.includes(selected)
      ? selected
      : efforts.includes("low")
        ? "low"
        : efforts[0];
  }
  $("model").oninput = () => {
    updateEfforts();
    update();
  };
  $("provider").onchange = () =>
    perform(async () => {
      const previous = conversation.settings.provider;
      try {
        conversation = await api("/provider", {
          provider: $("provider").value,
        });
        $("model").value = conversation.settings.model;
        $("effort").value = conversation.settings.effort;
        const name = $("provider").value === "claude" ? "Claude" : "Codex";
        $("handoff").textContent =
          run?.status === "running"
            ? `The current response continues. Your next message goes to ${name}, with this conversation.`
            : `${name} will continue with this article and recent conversation. Nothing is reset.`;
        void models();
      } catch (e) {
        $("provider").value = previous;
        throw e;
      }
    });
  async function insert(markup) {
    if (reviewActive)
      throw new Error(
        "Finish reviewing or choose Back to editing before inserting content.",
      );
    if (snapshot.format === "latex") {
      const offset =
        view === "source"
          ? source.selectionStart
          : source.value.indexOf("\\end{document}") >= 0
            ? source.value.indexOf("\\end{document}")
            : source.value.length;
      source.value =
        source.value.slice(0, offset) +
        "\n" +
        markup +
        "\n" +
        source.value.slice(offset);
      localVersion++;
      update();
      return;
    }

    if (reviewActive)
      throw new Error(
        "Finish reviewing or choose Back to editing before inserting content.",
      );
    await flushInline();
    const r = await api("/insert", {
      source: source.value,
      blockId: lastBlock,
      markup,
    });
    source.value = r.source;
    localVersion++;
    await render();
    update();
  }
  const escape = (text) =>
    String(text)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll('"', "&quot;");
  async function insertAsset(a) {
    if (reviewActive)
      throw new Error(
        "Finish reviewing or choose Back to editing before inserting media.",
      );
    if (snapshot.format === "pdf") {
      await documentTools.put({
        id: crypto.randomUUID(),
        kind: "image",
        page: selectionMeta.page || 1,
        box: [0.15, 0.2, 0.35, 0.25],
        path: a.path,
      });
      $("media-dialog").close();
      notice(
        "Image inserted. Drag it or resize its corner; Export PDF saves the edited copy.",
        true,
      );
      return;
    }
    if (snapshot.format === "latex") {
      const original = a;
      a = (await api("/media/latex", { path: a.path })).asset;
      const latexEscape = (text) =>
        text.replace(
          /[\\{}%&#_$]/g,
          (c) =>
            ({
              "\\": "\\textbackslash{}",
              "{": "\\{",
              "}": "\\}",
              "%": "\\%",
              "&": "\\&",
              "#": "\\#",
              _: "\\_",
              $: "\\$",
            })[c],
        );
      const caption = latexEscape($("media-alt").value || a.name);
      if (
        source.value.includes("\\documentclass") &&
        !/\\usepackage(?:\[[^\]]*\])?\{[^}]*graphicx/.test(source.value)
      )
        source.value = source.value.replace(
          /(\\documentclass(?:\[[^\]]*\])?\{[^}]*\})/,
          "$1\n\\usepackage{graphicx}",
        );
      await insert(
        "% galley-figure:" +
          crypto.randomUUID() +
          "\n\\begin{figure}[ht]\n\\centering\n\\includegraphics[width=0.85\\linewidth]{" +
          a.path +
          "}\n\\caption{" +
          caption +
          "}\n\\end{figure}\n% /galley-figure",
      );
      $("media-dialog").close();
      notice(
        original.kind === "gif"
          ? "Inserted a static GIF frame for LaTeX. Save to rebuild."
          : "Figure inserted. Save to rebuild; included source files require graphicx in the preamble.",
        true,
      );
      return;
    }
    const alt = $("media-alt").value || a.name;
    const markup =
      snapshot.format === "markdown"
        ? `![${alt.replace(/[\[\]\\]/g, "")}](${a.path})`
        : `<figure><img src="${a.path}" alt="${escape(alt)}"><figcaption>${escape(alt)}</figcaption></figure>`;
    await insert(markup);
    $("media-dialog").close();
    notice("Image inserted. Save when you’re ready.", true);
  }
  $("add-paragraph").onclick = () =>
    perform(() =>
      insert(
        snapshot.format === "markdown"
          ? "New paragraph."
          : "<p>New paragraph.</p>",
      ),
    );
  async function refreshMedia() {
    const r = await api("/media");
    media = r.assets;
    $("media-status").textContent = r.ready
      ? "Figkit is ready · upload, generate, or animate"
      : "Figkit setup needed: run npm run setup:media";
    $("media-grid").replaceChildren();
    for (const a of media) {
      const card = document.createElement("div");
      card.className = "media-item";
      const img = document.createElement("img");
      img.src = "/" + a.path;
      img.alt = a.name;
      const label = document.createElement("label"),
        check = document.createElement("input");
      check.type = "checkbox";
      check.checked = framePaths.includes(a.path);
      check.onchange = () => {
        framePaths = check.checked
          ? [...framePaths, a.path]
          : framePaths.filter((p) => p !== a.path);
      };
      label.append(check, document.createTextNode(a.name));
      const button = document.createElement("button");
      button.textContent = "Insert";
      button.onclick = () => perform(() => insertAsset(a));
      card.append(img, label, button);
      $("media-grid").append(card);
    }
  }
  function openMedia() {
    if (actionBusy) return;
    return perform(async () => {
      $("media-dialog").showModal();
      await refreshMedia();
    });
  }
  $("media-close").onclick = () => $("media-dialog").close();
  $("upload").onchange = () =>
    perform(async () => {
      for (const file of $("upload").files) {
        if (file.size > 8 * 1024 * 1024)
          throw new Error("Images must be smaller than 8 MiB.");
        const data = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result).split(",")[1]);
          reader.onerror = reject;
          reader.readAsDataURL(file);
        });
        await api("/media/upload", { name: file.name, data });
      }
      await refreshMedia();
      $("upload").value = "";
    });
  function requestMedia(mode) {
    $("media-dialog").close();
    $("mode").value = mode;
    $("instruction").value =
      mode === "gif"
        ? "Create a short animated diagram explaining this article."
        : "Create a diagram explaining this article.";
    $("instruction").focus();
    update();
  }
  $("generate-figure").onclick = () => requestMedia("figure");
  $("generate-gif").onclick = () => requestMedia("gif");
  $("assemble-gif").onclick = () =>
    perform(async () => {
      $("media-status").textContent = "Assembling animation…";
      await api("/media/gif", {
        paths: framePaths,
        duration: Number($("frame-duration").value),
      });
      framePaths = [];
      await refreshMedia();
    });
  function proofMessage(message) {
    preview.contentWindow?.postMessage(message, location.origin);
  }
  async function switchDocument(file) {
    if (file === activeFile) return;
    await save();
    saveChatDraft();
    streamEpoch++;
    streamController?.abort();
    activeFile = file;
    run = null;
    conversation = null;
    reviewActive = false;
    dismissedReview = undefined;
    selection = "";
    selectionMeta = {};
    $("selection-card").hidden = true;
    const url = new URL(location.href);
    url.searchParams.set("file", file);
    history.replaceState(null, "", url);
    await loadSnapshot(await api());
    await refreshConversation();
    try {
      $("instruction").value =
        localStorage.getItem("galley.chat.draft." + snapshot.documentId) || "";
    } catch {}
    resizeComposer();
    const settings = conversation.settings || {};
    for (const key of ["provider", "model", "mode", "effort"])
      if (settings[key] !== undefined) $(key).value = settings[key];
    showRun((await api("/run")).run);
    void models();
    void connectStream();
  }
  async function replaceSelected(value, ann = selectionMeta) {
    if (reviewActive) throw new Error("Finish reviewing first.");
    const quote = ann.quote || selection;
    if (
      ann.texFile &&
      snapshot.format === "latex" &&
      ann.texFile !== snapshot.path
    )
      await switchDocument(ann.texFile);
    await flushInline();
    const at = source.value.indexOf(quote);
    if (!quote || at < 0 || source.value.indexOf(quote, at + 1) >= 0)
      throw new Error(
        "Select a unique passage that matches the source. For formatted LaTeX, select the source text.",
      );
    source.value =
      source.value.slice(0, at) + value + source.value.slice(at + quote.length);
    localVersion++;
    if (snapshot.format === "latex") await save();
    else await render();
  }
  const documentTools = window.GalleyDocumentTools.create({
    openMedia,
    reviewProof: mountReview,
    proofRequest: async (message) => {
      if (message.operation === "review") {
        if (!run || !reviewActive)
          throw new Error("This review is no longer active.");
        if (actionBusy)
          throw new Error("An edit is being saved. Try again in a moment.");
        actionBusy = true;
        update();
        try {
          await action(message.action, message.changeId);
          return {};
        } finally {
          actionBusy = false;
          update();
        }
      }
      if (!["prepare", "apply"].includes(message.operation))
        throw new Error("Unknown proof operation.");
      if (reviewActive)
        throw new Error("Finish reviewing or return to editing first.");
      // A Save action may already be waiting for this proof edit to flush.
      if (message.operation === "prepare" && actionBusy)
        throw new Error("An edit is being saved. Try again in a moment.");
      if (message.operation === "prepare" && source.value !== snapshot.source)
        throw new Error("Save your source changes before editing the proof.");
      const result = await api("/proof-text", message);
      if (message.operation === "apply") {
        proofDirty = false;
        if (result.snapshot?.path === snapshot.path)
          await loadSnapshot(result.snapshot);
        else await loadSnapshot(await api());
        await documentTools.refresh();
      }
      return result;
    },
    snapshot: () => snapshot,
    moveMedia: async (path, blockId, width) => {
      await flushInline();
      const result = await api("/move-media", {
        source: source.value,
        path,
        blockId,
        width,
      });
      source.value = result.source;
      localVersion++;
      await render();
    },
    moveLatex: async (id, position, width) => {
      await save();
      const re = new RegExp(
        "% galley-figure:" + id + "\\n[\\s\\S]*?% /galley-figure",
      );
      const match = re.exec(source.value);
      if (!match)
        throw new Error("Select the source file containing this figure.");
      let figure = match[0];
      if (width) {
        figure = figure.replace(
          /width=[\d.]+\\linewidth/,
          "width=" +
            Math.max(0.1, Math.min(1, width)).toFixed(2) +
            "\\linewidth",
        );
        source.value = source.value.replace(re, figure);
      } else {
        const response = await fetch(
          "/api/synctex/inverse?page=" +
            position.page +
            "&x=" +
            position.x +
            "&y=" +
            position.y,
        ).then((r) => r.json());
        const loc = response.location;
        if (!loc || loc.file !== snapshot.path)
          throw new Error(
            "Move figures within the current source file; use Source view to move between files.",
          );
        const offset = source.value
          .split("\n")
          .slice(0, loc.line)
          .join("\n").length;
        if (offset >= match.index && offset <= match.index + match[0].length)
          return;
        const begin = source.value.indexOf("\\begin{document}");
        if (begin >= 0 && offset < begin + "\\begin{document}".length)
          throw new Error(
            "Drop the figure inside the document body, below the title.",
          );
        const removed =
          source.value.slice(0, match.index) +
          source.value.slice(match.index + match[0].length);
        const at = offset > match.index ? offset - match[0].length : offset;
        source.value =
          removed.slice(0, at) + "\n" + figure + "\n" + removed.slice(at);
      }
      localVersion++;
      await save();
    },
    preview: () => preview,
    selection: () => ({
      ...selectionMeta,
      quote: selectionMeta.quote || selection,
    }),
    perform,
    api,
    insert: async (markup) => {
      if (snapshot.format === "pdf")
        throw new Error(
          "PDF tables and equations can be inserted as rendered images.",
        );
      await insert(markup);
    },
    replace: replaceSelected,
    replaceMath: (oldText, newText) =>
      replaceSelected(newText, { quote: oldText }),
    blockStyle: async (id, style) => {
      await flushInline();
      const result = await api("/block", {
        source: source.value,
        blockId: id,
        operation: "style",
        text: style,
      });
      source.value = result.source;
      localVersion++;
      await render();
    },
    download: () =>
      fetch(editorUrl("/pdf-export"), {
        headers: { "X-Galley-Token": token },
      }).then((r) => r.blob()),
    pdfText: async (text, ann = selectionMeta) => {
      const rects = ann.rects;
      if (!rects?.length) throw new Error("Select text on a PDF page first.");
      const x = Math.min(...rects.map((r) => r[0])),
        y = Math.min(...rects.map((r) => r[1])),
        right = Math.max(...rects.map((r) => r[0] + r[2])),
        bottom = Math.max(...rects.map((r) => r[1] + r[3]));
      await documentTools.put({
        id: crypto.randomUUID(),
        kind: "text",
        page: ann.page || 1,
        box: [x, y, right - x, Math.min(1 - y, Math.max(bottom - y, 0.06))],
        text,
        size: 10,
        cover: true,
      });
      notice(
        "PDF working copy updated. Use Export PDF to download. Original text remains underneath the replacement.",
        true,
      );
    },
  });
  window.addEventListener("message", (event) => {
    if (
      event.origin !== location.origin ||
      event.source !== preview.contentWindow
    )
      return;
    if (event.data?.type === "galley:proof-dirty") {
      proofDirty = event.data.dirty;
      update();
    }
  });
  const feedback = window.GalleyFeedback.create({
    api,
    perform,
    snapshot: () => snapshot,
    reviewing: () => reviewActive,
    count: (n) => ($("notes-count").textContent = n),
    changed: () => {
      void feedback.refresh();
      if (isProof()) proofMessage({ type: "galley:refresh-notes" });
    },
    ask: (quote, prompt, metadata = {}) => {
      selectionMeta = metadata;
      captureSelection(quote);
      compose(prompt || "Help me improve this passage.");
    },
    modify: (blockId, operation, text) =>
      perform(async () => {
        await flushInline();
        const result = await api("/block", {
          source: source.value,
          blockId,
          operation,
          text,
        });
        source.value = result.source;
        localVersion++;
        await render();
      }),
    reveal: (ann) => {
      if (isProof()) proofMessage({ type: "galley:jump", page: ann.page || 1 });
      else {
        view = "source";
        source.hidden = false;
        preview.hidden = true;
        const at = source.value.indexOf(ann.quote);
        source.focus();
        if (at >= 0) source.setSelectionRange(at, at + ann.quote.length);
        update();
      }
    },
  });
  source.addEventListener("contextmenu", (event) =>
    feedback.sourceMenu(event, source),
  );
  $("notes-open").onclick = () => perform(() => feedback.showNotes());
  $("history-open").onclick = () => window.__openGalleyHistory?.();
  $("source-file").onchange = () =>
    perform(() => switchDocument($("source-file").value));
  $("rebuild").onclick = () =>
    perform(async () => {
      const result = await fetch("/api/latex/compile", { method: "POST" }).then(
        (r) => r.json(),
      );
      notice(
        result.ok
          ? "PDF rebuilt."
          : result.errorSummary || "Compilation failed.",
        result.ok,
      );
    });
  window.addEventListener("message", (event) => {
    if (
      event.origin !== location.origin ||
      event.source !== preview.contentWindow
    )
      return;
    const message = event.data;
    if (message?.type === "galley:proof-ready") {
      mappingReview = undefined;
      mountReview();
      void feedback.refresh();
    }
    if (message?.type === "galley:notes-changed") void feedback.refresh();
    if (message?.type === "galley:selection") {
      selectionMeta = message.annotation || {};
      captureSelection(selectionMeta.quote || "");
    }
    if (message?.type === "galley:ask")
      void perform(async () => {
        const ann = message.annotation || {};
        if (
          ann.texFile &&
          snapshot.format === "latex" &&
          ann.texFile !== snapshot.path
        )
          await switchDocument(ann.texFile);
        selectionMeta = ann;
        captureSelection(ann.quote || "");
        compose("Help me improve this passage.");
      });
  });
  async function init() {
    try {
      await loadSnapshot(await api());
      await documentTools.refresh();
      try {
        $("instruction").value =
          localStorage.getItem("galley.chat.draft." + snapshot.documentId) ||
          "";
      } catch {}
      resizeComposer();
      await refreshConversation();
      const settings = conversation.settings || {};
      for (const key of ["provider", "model", "mode", "effort"])
        if (settings[key] !== undefined) $(key).value = settings[key];
      showRun((await api("/run")).run);
      providers = (await api("/providers")).providers;
      update();
      void models();
      void connectStream();
      setInterval(async () => {
        if (actionBusy || document.hidden) return;
        try {
          const current = await api();
          $("external").hidden = current.revision === snapshot.revision;
        } catch {}
      }, 4000);
    } catch (e) {
      notice(e.message);
    }
  }
  void init();
})();
