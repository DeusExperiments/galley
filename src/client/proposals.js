(() => {
  if (new URLSearchParams(location.search).has("galley-preview") || document.getElementById("galley-proposals-btn")) return;
  const pdfNotes = document.getElementById("pdf-notes-btn");
  const header = document.querySelector(".header-meta");
  const trigger = document.createElement("button");
  trigger.id = "galley-proposals-btn";
  trigger.type = "button";
  trigger.textContent = "Proposals";
  trigger.className = pdfNotes ? "pdf-btn" : header ? "edit-mode-btn" : "galley-hist-action-btn gp-floating";
  trigger.setAttribute("aria-haspopup", "dialog");
  if (pdfNotes) pdfNotes.before(trigger);
  else (header || document.body).append(trigger);

  const dialog = document.createElement("dialog");
  dialog.id = "galley-proposals";
  dialog.setAttribute("aria-label", "Review proposals");
  dialog.innerHTML = `
    <div class="galley-hist-main">
      <div class="galley-hist-topbar">
        <div>
          <div class="galley-hist-heading">Proposals</div>
          <div class="galley-hist-meta"></div>
        </div>
        <div class="gp-modes" role="group" aria-label="Preview version" hidden>
          <button data-view="original">Original</button>
          <button data-view="proposed">Proposed</button>
          <button data-view="diff">Diff</button>
          <button data-view="previous"></button>
        </div>
        <button class="galley-hist-action-btn gp-close" autofocus>Close</button>
      </div>
      <div class="gp-summary"></div>
      <div class="gp-preview"></div>
    </div>
    <div class="galley-hist-rail">
      <div class="gp-section">Proposals</div>
      <div class="galley-hist-list"></div>
      <div class="gp-linked"></div>
      <div class="gp-error" role="alert"></div>
      <div class="gp-review" hidden>
        <div class="gp-comments" aria-live="polite"></div>
        <form>
          <textarea class="galley-hist-input" rows="2" aria-label="Comment on proposal" placeholder="Add a comment…" required></textarea>
          <button class="galley-hist-action-btn">Comment</button>
        </form>
        <div class="gp-request">
          <button class="galley-hist-action-btn gp-handoff" title="Copy the passage, linked notes and comments for another agent">Copy revision request</button>
          <button class="galley-hist-action-btn gp-revise">Revise with agent</button>
        </div>
        <div class="gp-copy" role="status"></div>
        <div class="gp-readonly"></div>
        <div class="gp-actions">
          <button class="galley-hist-action-btn gp-reject">Reject</button>
          <button class="galley-hist-action-btn gp-unapprove">Undo approval</button>
          <button class="galley-hist-action-btn primary gp-approve">Approve</button>
          <button class="galley-hist-action-btn primary gp-accept"></button>
        </div>
      </div>
    </div>`;
  document.body.append(dialog);
  const find = selector => dialog.querySelector(selector);
  const list = find(".galley-hist-list");
  const modes = find(".gp-modes");
  const preview = find(".gp-preview");
  const error = find(".gp-error");
  const input = find("textarea");
  const drafts = new Map();
  const statusLabel = p => p.status === "accepted" ? "applied" : p.stale ? p.status + " · stale" : p.status;
  const priority = p => p.status === "pending" ? 2 : p.status === "approved" ? 1 : 0;
  let selected;
  let refreshId = 0;
  let agentName;
  let busy = false;

  const project = document.querySelector("script[data-galley-project]")?.dataset.galleyProject;
  async function request(url, init) {
    const headers = { "X-Galley-Project": project, ...init?.headers };
    if (url.startsWith("/api/proposals/")) headers["X-Galley-Review"] = selected.reviewHash;
    const res = await fetch(url, { ...init, headers });
    if (!res.ok) throw new Error(await res.text());
    return res;
  }

  async function show(view) {
    for (const button of modes.children) button.setAttribute("aria-pressed", button.dataset.view === view);
    // Keep the typeset pages and scroll positions while comparing versions.
    for (const el of preview.children) el.hidden = el.dataset.view !== view;
    if (preview.querySelector('[data-view="' + view + '"]')) return;
    const pane = document.createElement("div");
    pane.dataset.view = view;
    pane.className = "galley-hist-diff-body mono";
    pane.textContent = "Loading…";
    preview.append(pane);
    const { id, page, file, original, replacement, version, linked, reviewHash } = selected;
    const url = "/api/proposals/" + encodeURIComponent(id);
    try {
      if (view === "diff" || view === "previous") {
        const previous = view === "previous";
        const { ops } = await (await request(url + "/diff" + (previous ? "?previous=1" : ""))).json();
        pane.classList.add("gp-diff");
        pane.replaceChildren();
        const labels = previous ? ["v" + (version - 1), "v" + version] : ["Original", "Proposed"];
        for (const [index, side] of labels.entries()) {
          const column = document.createElement("div");
          const heading = document.createElement("strong");
          heading.textContent = side;
          column.append(heading);
          for (const { op, text } of ops) {
            if (op === (index === 0 ? "insert" : "delete")) continue;
            if (op === "equal") column.append(text);
            else {
              const el = document.createElement(op === "delete" ? "del" : "ins");
              el.textContent = text;
              column.append(el);
            }
          }
          pane.append(column);
        }
        if (previous) pane.scrollTop = Math.max(0, (pane.querySelector("del, ins")?.offsetTop || 0) - 100);
      } else if (/\.pdf$/i.test(file)) {
        pane.classList.remove("mono");
        pane.textContent = view === "original" ? original : replacement;
      } else {
        const frame = document.createElement("iframe");
        frame.title = view === "original" ? "Original document" : "Proposed document";
        if (/\.tex$/i.test(file)) {
          const params = new URLSearchParams({ "galley-preview": "1", page: page || 1 });
          const note = linked.find(a => a.page === page);
          const y = note?.rects?.[0]?.[1] ?? note?.region?.[1];
          if (y) params.set("y", y);
          if (view === "proposed") {
            params.set("proposal", id);
            params.set("review", reviewHash);
          }
          frame.src = "/?" + params;
        } else {
          // An opaque origin blocks even local stylesheets on loopback.
          frame.setAttribute("sandbox", "allow-same-origin");
          const base = document.createElement("base");
          base.href = "/" + file;
          const html = await (await request(url + "/preview" + (view === "original" ? "?original=1" : ""))).text();
          const para = linked[0]?.paraNum;
          if (para) frame.onload = () => {
            const main = frame.contentDocument?.querySelector(".article-main,article,main");
            main?.querySelectorAll("p:not(.article-deck)")[para - 1]?.scrollIntoView({ block: "center" });
          };
          frame.srcdoc = `<!doctype html><meta http-equiv="Content-Security-Policy"
            content="default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:">` +
            base.outerHTML + html;
        }
        pane.className = "";
        pane.replaceChildren(frame);
      }
    } catch (err) {
      pane.textContent = err.message;
    }
  }

  function select(item) {
    const pending = item.status === "pending";
    const approved = item.status === "approved";
    const needsReview = approved && (!item.approvalHash || !item.documentId);
    const closedNote = pending && item.linked.some(a => a.resolved);
    const conflict = (item.changedNotes && !needsReview) || closedNote;
    const queuedHere = item.queued.includes(item.file);
    const previewable = pending || approved || item.status === "superseded";
    const changed = selected?.id !== item.id || selected.original !== item.original ||
      selected.replacement !== item.replacement || selected.file !== item.file || selected.sourceHash !== item.sourceHash ||
      selected.engine !== item.engine || !previewable;
    selected = item;
    find(".gp-linked").replaceChildren(...item.linked.map(a => {
      const row = document.createElement("div");
      const label = document.createElement("small");
      label.textContent = [a.page && "Page " + a.page, a.paraNum && "¶" + a.paraNum,
        a.texFile && a.texFile + ":" + a.texLine, a.resolved && "Resolved"].filter(Boolean).join(" · ");
      row.append(label, a.note || a.replacement || a.quote || "Region");
      return row;
    }));
    for (const card of list.children) card.setAttribute("aria-pressed", card.dataset.id === item.id);
    find(".galley-hist-heading").textContent = item.title;
    const count = item.annotationIds.length;
    find(".gp-summary").textContent = item.summary || "";
    find(".galley-hist-meta").textContent = ["Version " + (item.version || 1), item.file, item.page && "p. " + item.page,
      statusLabel(item), count && count + (count === 1 ? " linked note" : " linked notes")].filter(Boolean).join(" · ");
    const textOnly = /\.pdf$/i.test(item.file);
    const editable = item.canApply;
    modes.hidden = !previewable;
    const since = find('button[data-view="previous"]');
    since.hidden = !item.previousId;
    since.textContent = item.previousId ? "Since v" + (item.version - 1) : "";
    find(".gp-accept").hidden = !editable || needsReview || item.stale || closedNote || queuedHere;
    find(".gp-accept").textContent = approved ? "Apply" : "Approve & Apply";
    find(".gp-request").hidden = !pending || conflict;
    find(".gp-revise").hidden = !agentName;
    find(".gp-copy").textContent = "";
    find(".gp-approve").hidden = (!pending && !needsReview) || conflict || queuedHere;
    find(".gp-approve").textContent = needsReview ? "Renew approval" : "Approve";
    find(".gp-approve").classList.toggle("primary", !editable || needsReview);
    find(".gp-unapprove").hidden = !approved;
    let guidance = pending ? "Approve saves your choice. Your source and notes stay unchanged." : "";
    if (conflict) {
      guidance = item.changedNotes ? "Linked notes changed or were removed. " +
        (approved ? "Undo approval, then reject" : "Reject") + " this version and submit a new proposal using the current notes."
        : "Reopen the resolved linked notes before approving or revising.";
    } else if (needsReview) {
      guidance = "This older approval cannot be verified. Review the passage and linked notes before renewing.";
    } else if (approved && item.stale) {
      guidance = "The source, compiler or proposal changed. Undo approval and review the updated preview.";
    } else if (approved) {
      guidance = textOnly ? "Approved. Update the original source manually for this PDF." :
        editable ? "Approved. Apply writes this version to the source." :
        "Approved. Ask your agent to apply this version.";
    }
    if (item.queued.length) {
      guidance += queuedHere ? " Reconcile the queued edits in this file first." :
        " Preview and Apply exclude queued edits in " + item.queued.join(", ") + ". Bake includes those edits.";
    }
    find(".gp-readonly").textContent = guidance;
    find(".gp-review").hidden = false;
    find("form").hidden = find(".gp-reject").hidden = !pending;
    find(".gp-actions").hidden = !pending && !approved;
    const comments = find(".gp-comments");
    comments.textContent = item.comments.join("\n\n");
    if (!pending && drafts.has(item.id)) comments.textContent += "\n\nUnsent comment\n" + drafts.get(item.id);
    comments.scrollTop = comments.scrollHeight;
    input.value = pending ? drafts.get(item.id) || "" : "";
    if (changed) {
      error.textContent = "";
      preview.replaceChildren();
      show(previewable ? "proposed" : "diff");
    }
  }

  async function refresh(selectedId = selected?.id) {
    const current = ++refreshId;
    const draw = dialog.open;
    const data = await (await request("/api/proposals")).json();
    if (current !== refreshId) return;
    const items = data.proposals;
    const pending = items.filter(p => p.status === "pending").length;
    const approved = items.filter(p => p.status === "approved").length;
    const count = approved ? [pending && pending + " pending", approved + " approved"].filter(Boolean).join(", ") : pending;
    trigger.textContent = "Proposals (" + count + ")";
    trigger.title = approved ? approved + " approved · awaiting application" : "Review proposals";
    if (!draw || !dialog.open) return;
    agentName = data.canRevise && (data.agentName || "the configured agent");
    items.sort((a, b) => priority(b) - priority(a) || b.createdAt - a.createdAt);
    list.replaceChildren();
    for (const p of items) {
      const card = document.createElement("button");
      card.className = "galley-hist-item";
      card.dataset.id = p.id;
      const meta = document.createElement("small");
      meta.textContent = ["v" + (p.version || 1), statusLabel(p), p.file, p.page && "p. " + p.page].filter(Boolean).join(" · ");
      card.append(meta, p.title);
      card.onclick = () => { refreshId++; select(p); };
      list.append(card);
    }
    if (items.length) {
      let item = items.find(p => p.id === selectedId) || items[0];
      while (item.status === "superseded") {
        const next = items.find(p => p.previousId === item.id);
        if (!next || (next.version || 1) <= (item.version || 1)) break;
        item = next;
      }
      select(item);
      list.querySelector('[aria-pressed="true"]').scrollIntoView({ block: "nearest", inline: "nearest" });
    } else preview.textContent = "No proposals yet. Ask your agent to submit a revision in Galley.";
  }

  async function act(action) {
    if (busy) return;
    const { id, file, annotationIds, linked } = selected;
    const comment = selected.status === "pending" ? input.value.trim() : "";
    if (action === "comment" && !comment) return;
    const revising = action === "revise" || action === "copy";
    if (revising) {
      if (!comment && !selected.comments.length) {
        error.textContent = "Add a comment describing what to change first.";
        input.focus();
        return;
      }
      if (action === "revise" && !confirm((comment ? "Save this comment and send" : "Send") +
          " the proposed passage, linked notes and saved comments to " + agentName +
          " for a new version? This may use your agent allowance.")) return;
    }
    const applying = action === "apply" || action === "approve-and-apply";
    if ((applying || action === "approve") && comment) {
      error.textContent = "Save or clear your comment first.";
      return;
    }
    if (action === "renew" && !confirm("Approve the current passage and linked notes again? The source stays unchanged.")) return;
    if (applying && !confirm("Apply version " + (selected.version || 1) + " to " + file + " and reload?" +
        (annotationIds.length ? " This will resolve the linked notes." : "") +
        (drafts.size ? "\n\nReloading will discard unsent comments." : ""))) return;
    if (action === "reject" && !confirm((comment ? "Send your comment and reject" : "Reject") +
        " this proposal? The source and linked notes will stay unchanged.")) return;
    busy = true;
    refreshId++;
    error.textContent = applying ? "Applying changes…" :
      action === "revise" ? "Your agent is preparing a new version…" : "";
    dialog.setAttribute("aria-busy", "true");
    const controls = dialog.querySelectorAll(".galley-hist-rail button, textarea, .gp-close");
    controls.forEach(el => el.disabled = true);
    const post = (action, comment) => request("/api/proposals", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, action, reviewHash: selected.reviewHash, comment: comment || undefined }),
    });
    try {
      if (revising && comment) {
        const saved = await (await post("comment", comment)).json();
        selected.reviewHash = saved.reviewHash;
        selected.revisionHash = saved.revisionHash;
        selected.comments.push(comment);
        input.value = "";
        drafts.delete(id);
        select(selected);
      }
      if (action === "copy") {
        const handoff = `Revise this proposed passage using the saved comments. Preserve unrelated content and markup.
Use this JSON format. Each original must match the unchanged passage exactly once. Edits must not overlap.
For an empty passage, send one edit with an empty original. Keep previousId and reviewHash unchanged.
{"previousId":"${id}","reviewHash":"${selected.revisionHash}","summary":"...","edits":[{"original":"...","replacement":"..."}]}
If you have project access, submit via galley propose using the studio's state directory.
Otherwise return only the JSON. Leave the source, drafts and notes unchanged.
` + JSON.stringify({ file, passage: selected.replacement, comments: selected.comments,
          notes: linked.map(({ quote, note, replacement }) => ({ quote, note, replacement })) });
        try {
          await navigator.clipboard.writeText(handoff);
          find(".gp-copy").textContent = "Copied. Paste the request into your agent.";
        } catch {
          find(".gp-copy").textContent = "";
          error.textContent = "Clipboard unavailable. Copy this request manually.\n\n" + handoff;
        }
        return;
      }
      if (applying) {
        if (!window.galleyFlushReview) throw new Error("Review sync is unavailable. Reload before applying.");
        await window.galleyFlushReview();
      }
      const result = await post(action, action === "revise" ? undefined : comment);
      if (applying) return location.reload();
      if (comment) drafts.delete(id);
      input.value = "";
      error.textContent = "";
      await refresh(action === "revise" ? (await result.json()).id : id);
    } catch (err) {
      error.textContent = err.message;
    } finally {
      busy = false;
      dialog.removeAttribute("aria-busy");
      controls.forEach(el => el.disabled = false);
    }
  }

  modes.onclick = event => { if (event.target.dataset.view) show(event.target.dataset.view); };
  input.oninput = () => {
    if (input.value.trim()) drafts.set(selected.id, input.value);
    else drafts.delete(selected.id);
    find(".gp-copy").textContent = "";
  };
  find("form").onsubmit = event => { event.preventDefault(); act("comment"); };
  find(".gp-accept").onclick = () => act(selected.status === "approved" ? "apply" : "approve-and-apply");
  find(".gp-reject").onclick = () => act("reject");
  find(".gp-approve").onclick = () => act(selected.status === "approved" ? "renew" : "approve");
  find(".gp-unapprove").onclick = () => act("unapprove");
  find(".gp-revise").onclick = () => act("revise");
  find(".gp-handoff").onclick = () => act("copy");
  find(".gp-close").onclick = () => dialog.close();
  dialog.oncancel = event => { if (busy) event.preventDefault(); };
  dialog.onclose = () => {
    selected = null;
    list.replaceChildren();
    find(".gp-linked").replaceChildren();
    preview.replaceChildren();
    find(".galley-hist-heading").textContent = "Proposals";
    find(".galley-hist-meta").textContent = "";
    find(".gp-summary").textContent = "";
    modes.hidden = find(".gp-review").hidden = true;
  };
  trigger.onclick = () => {
    dialog.showModal();
    error.textContent = "";
    refresh().catch(err => { error.textContent = err.message; });
  };
  function update() {
    if (!busy) refresh().catch(err => {
      trigger.textContent = "Proposals (!)";
      error.textContent = err.message;
    });
  }
  window.addEventListener("focus", update);
  update();
})();
