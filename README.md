# GALLEY

**Local-first editorial proof studio for writing technical articles with coding agents.**

In publishing, a *galley proof* is the pre-press proof sheet where authors mark up margin notes, inline edits, and figure fixes before going to print. **Galley** brings that workflow to technical essays and research posts written alongside coding agents.

Read your draft rendered at publication typography with stable **`¶1, ¶2, …`** paragraph anchors, highlight passages, drop margin comments, propose inline replacements, or toggle live **WYSIWYG Edit Page** mode. Every keystroke syncs atomically to both structured JSON and agent-readable Markdown (`.galley/annotations.md` and `.galley/draft.md`). When you are ready to ship, `galley bake` folds edits into clean static HTML/Markdown with **zero studio chrome**, and `galley verify` runs automated pre-publish checks.

---

## Quickstart

Requires **Node.js `>=20`** (works with `npm`, `npx`, and `bunx`).

```bash
# Install locally from source (or run via npx once published)
git clone https://github.com/DeusExperiments/galley.git && cd galley
npm install && npm run build

# 1. Scaffold a sample research article (clean HTML + MD + SVG + claim ledger)
node dist/cli.js init ./my-article --title "My Research Note"

# 2. Open the local editorial proof studio (auto-injects dev-only review layer)
node dist/cli.js serve ./my-article --port 8766

# 3. Export clean zero-chrome static output and run pre-publish verification
node dist/cli.js bake ./my-article --out ./my-article/dist
node dist/cli.js verify ./my-article/dist
```

---

## How the Human + Agent Loop Works

### Writing room: HTML, Markdown, PDF, and LaTeX

Open a document or LaTeX project:

```bash
node dist/cli.js serve ./post.md
node dist/cli.js serve ./article/index.html
node dist/cli.js serve ./paper.pdf
node dist/cli.js serve ./paper/main.tex
```

All four formats open the two-panel **Writing room** at the server URL. `/__galley/editor` remains an alias. The original HTML studio is available through **Original tools** (`/__galley/legacy`); the original PDF/LaTeX proof viewer is embedded directly and also available at `/__galley/proof`.

- **Two panels:** an article you can edit in place, and its agent conversation. Switch the article panel to Source when you need raw Markdown or HTML. Headings, paragraphs, lists, and tables support inline editing; unsupported Markdown constructs remain editable in Source.
- **Annotations and right-click tools:** select text to annotate, highlight, propose a replacement, copy a referenced quote, or send the passage to your agent. HTML/Markdown also support paragraph splitting/merging, multi-paragraph editing/deletion, paragraph insertion, and adding/removing sections. These controls are injected into the preview; highlights and notes stay in `.galley/annotations.json` and `.md`, without adding review markup to your source. Notes can be edited, deleted, copied, exported, and revisited. History is available from the toolbar.
- **LaTeX:** the original PDF viewer keeps text highlights, region boxes, zoom, navigation, outline, source windows, and SyncTeX. Choose a `.tex`, `.bib`, `.sty`, or `.cls` file from the project selector for its own conversation and source editor. Accepting changes or saving source rebuilds the PDF and reports compilation errors. Review shows the revised paragraph in place, with underlined additions, muted struck-through deletions, and compact ✓/✕ controls; Source view also shows individual changes. A working LaTeX engine is still required.
- **Standalone PDF:** click a text passage to type directly on the page. Agents receive the current editable text; accepted suggestions update those same text boxes in the exported working copy. The original PDF stays unchanged; the extracted-source view remains read-only. Scanned PDFs have no OCR; region annotations and media attachments remain available.
- **One conversation per file:** messages, outcomes, model settings, and provider session IDs persist under `.galley/editor/`. Switching providers keeps the visible conversation, with a separate native session for each provider. Switching Codex ↔ Claude never resets the conversation. The next turn receives the current article, the last 12 conversation messages, and review outcomes; each provider resumes its own native session. Switching during an active response selects the provider for the next message and does not interrupt the current response. Resolve pending changes before sending another request. Only the reset button starts a fresh conversation.
- **Local agents:** choose Codex or Claude Code, a model, effort level, and Edit / Discuss / Figure / GIF mode. Sign in using your CLI first. Galley uses that CLI's current authentication and provider configuration; it does not collect subscription credentials or override billing settings. Codex models are discovered live; Claude supports aliases or a full model ID.
- **Chat workspace:** compact provider/model controls, formatted Markdown replies, code/message copying, prompt reuse, response activity and elapsed time, retry and stop controls, and a resizable, closable chat panel. Close chat to expand the document; the toolbar chat icon reopens it without resetting the conversation or draft. The browser remembers the panel state. Suggested prompts update locally based on selected text, conversation and review status, and generated visuals. Enter sends; Shift+Enter adds a line. Unsent prompts are saved per file in this browser. Scrolling up keeps your place; Latest response brings you back. Word count lives in the document footer.
- **Session recovery:** if Codex reports an active writer on a saved thread, Galley forks its native history and continues the same visible file conversation. It does not delete locks or interrupt another app. Cancelled turns finish or the owned subprocess exits before the next turn starts; unrelated inference failures are not automatically retried.
- **Responsive editing:** Codex uses a warm `app-server` connection; Claude resumes its saved session on each turn. Agents return focused patches, and public response summaries stream into the panel. Agent work stays in the background without reloading the article. Provider latency still varies.
- **Inline review:** the revised paragraph appears in place with green underlined additions, muted struck-through deletions, and compact ✓/✕ controls for each change. Surrounding text, links, and emphasis remain visible. Source view shows the same changes in context. Accepting a change saves it immediately; rejecting it keeps the original. Decisions survive reloads, and Accept/Reject remaining handles the rest. Newer browser/disk edits are protected by revision checks, and previous sources are backed up. Choose Back to editing to leave review; saving new edits can make the pending proposal stale.
- **Images and GIFs:** use Media to upload PNG, JPEG, WebP, or GIF files, add alt text, and insert them at the last focused paragraph. Generate figures and animated GIFs with Figkit, or combine uploaded images with its GIF encoder. In GIF mode, describe timing, looping, or transparency in your request; the agent supplies a native `animation.frames` specification. Assets and figure specifications live in `assets/galley/`. Inserted media is saved with the next article save. LaTeX inserts `\includegraphics` figures and converts GIF/WebP to a static PNG; the main document adds `graphicx` when needed (included subfiles require it in the preamble). PDFs insert media into a separate working copy with drag/resize controls; Export PDF downloads the result.
- HTML previews disable scripts and navigation. Original source scripts remain intact; use Original tools to check interactive content. Pending visual drafts in the original studio must be baked before source saves.

### Document toolbar, equations, and positioned media

The shared toolbar provides paragraph styles, formatting, lists, links, tables, equations, media, comments, and text editing. Controls depend on the format: PDF has fixed pages, while Markdown, HTML, and LaTeX have editable source. This is not full Google Docs feature parity.

- **Math in Markdown and HTML:** `$E = mc^2$` and `$$...$$` render locally with KaTeX. Use Equation to insert display math, or double-click a rendered equation to edit its source. Code blocks are left alone; math source survives adjacent inline edits. KaTeX supports a subset of LaTeX, not arbitrary TeX packages.
- **HTML/Markdown images:** drag a managed image onto a paragraph to move it after that paragraph; double-click to set its width. Save commits the source change. Markdown may use an HTML image tag to preserve width.
- **LaTeX:** click rendered prose to edit it on the page. Save, Cmd/Ctrl+Enter, or leaving the field applies the change and recompiles while keeping your scroll position; Escape cancels. Source mapping handles whitespace, common typographic characters, and text-formatting commands such as `\emph{}` without stripping them. Equations and unrecognised macros open their LaTeX code at the same page position, using SyncTeX. Ambiguous mappings and externally changed source are rejected without discarding the typed draft. Newly inserted figures have a Move figure handle and width slider after saving/rebuilding. Dragging changes the source position within the current file; TeX float rules still decide its final page position. Existing unmarked figures remain editable in Source.
- **PDF:** Media now inserts real images into a working copy. Drag the object or its corner to move/resize it; × removes it. Click text to edit an existing passage directly. Text wraps within its box and can grow into available vertical whitespace; overflow keeps the draft open with an error. Reopening the passage edits the same saved object. Export PDF downloads the edited copy; the original PDF is untouched. The layout persists in `.galley/pdf-edits/`. Agent proposals show an on-page diff with accept/reject controls. Accept updates the working copy and the text supplied to the next agent turn; reject leaves the document unchanged. Changes to the working copy invalidate stale proposals.

PDF text replacement paints over the selected area; **it does not erase or redact underlying text**. This version supports upright pages and standard Helvetica/Times-compatible text. It wraps edited text within a page box, but does not repaginate the entire PDF, retain arbitrary original fonts, or edit pre-existing image objects. Native PDF tables/equations are not yet supported: insert them as rendered images. GIFs become static images in exported PDFs and LaTeX. These limits are distinct from the fully animated GIFs in HTML/Markdown.

### Figkit dependency

[Figkit](https://github.com/devichand579/figkit) is a pinned Python dependency, recorded in `requirements-figkit.txt`. `npm install` creates an isolated `.galley-tools/figkit` environment and installs it automatically. **Python 3.10+ and Git are required** in addition to Node.js. Galley uses Figkit directly for static figures, native `animation.frames` rendering, and `save_gif()` assembly of uploaded images. GIFs support frame timing, looping, sizing, and transparency; Galley limits generated animations to 16 frames and 1920 pixels per dimension. Older Galley `{frames: [...]}` specifications are converted to the native format. Figkit renders the frames described by the agent; it does not generate video or interpolate motion. No arbitrary generated Python or Figkit plugins are executed.

If installation scripts were disabled or media setup failed, run:

```bash
npm run setup:media
```

`GALLEY_SYSTEM_PYTHON` selects the Python used to create the environment. `GALLEY_FIGKIT_PYTHON` can point the running server at another prepared environment with Figkit and Pillow installed.

Agent execution uses the [Codex app-server interface](https://learn.chatgpt.com/docs/app-server) and [Claude Code programmatic interface](https://code.claude.com/docs/en/headless). Use recent CLI versions supporting these interfaces and Claude's `--safe-mode`. Claude's focused editing mode disables custom tools, hooks, and MCP servers; Codex is instructed to return structured edits in a read-only sandbox. Authentication and model access remain governed by your configured provider account. Keep the server bound to `127.0.0.1`.

### Existing visual review workflow

1. **Zero-chrome source files:** Your `index.html` stays pure publication HTML. `galley serve` provides its editor and injected controls only during local review. The original studio assets remain available through Original tools.
2. **Exact `¶N` addressing:** Click any `¶N` badge to copy its reference, select text and right-click to highlight, comment, or suggest an inline replacement, or click **Edit Page** to rewrite headings, split/merge/delete paragraphs, and add new sections freely.
3. **Lossless dual persistence:** Every change writes atomically (`tmp` + `rename`) into:
   - `.galley/annotations.json` + `.galley/annotations.md`
   - `.galley/draft.json` + `.galley/draft.md`
4. **Agent handoff:** Point Claude Code, Codex, Antigravity, or Cursor at `.galley/annotations.md` and `.galley/draft.md` (or run `galley feedback ./my-article`). See [`docs/agent-workflow.md`](docs/agent-workflow.md) for a ready-to-paste agent playbook.
5. **Bake & verify before deploy:**
   - `galley bake` uses real DOM parsing (`linkedom`) to apply `.galley/draft.json` into `index.html`, refresh the sticky table of contents, regenerate synced `index.md`, copy static assets, and strip every trace of review UI.
   - `galley verify` blocks publish on private local-path leaks (`.galley/`, `.local/`, `/Users/`, `/home/`, or custom `--forbid` markers), missing/empty local assets, malformed or out-of-bounds SVG `<text>`, duplicate sentences, `index.md` ↔ `index.html` heading or external-URL drift, and malformed `claim_ledger.json` receipts.

---

## CLI Reference

| Command | Description | Key Flags |
| :--- | :--- | :--- |
| `galley init <dir>` | Scaffolds a starter editorial article (`index.html`, `index.md`, `editorial.css`, `reader.js`, SVG figure, `claim_ledger.json`) | `--title "..."`, `--force` |
| `galley serve [dir]` | Starts the loopback-only (`127.0.0.1`) review server with live auto-injection and `/api/annotations` + `/api/draft` sync | `--port 8766`, `--host 127.0.0.1`, `--state-dir .galley`, `--no-inject` |
| `galley bake [dir]` | Applies `.galley/draft.json` into clean, zero-chrome static HTML + synced `index.md` | `--out dist`, `--state-dir .galley`, `--no-md` |
| `galley verify [dir]` | Runs privacy, asset, SVG geometry, duplicate-sentence, MD↔HTML parity, and claim-ledger checks | `--strict`, `--json`, `--forbid <marker>` |
| `galley feedback [dir]` | Prints or exports a combined agent-ready Markdown feedback bundle | `--state-dir .galley`, `--out <file.md>` |

---

## Architecture & Security

- **Local runtime:** TypeScript on Node standard modules, with HTML/Markdown parsing and conversion libraries, PDF tooling, and an isolated Python environment for Figkit media rendering.
- **Loopback-only by default:** Binds to `127.0.0.1`, enforces strict localhost CORS (`Origin` check), caps standard request bodies at `4 MiB` (media uploads allow a base64 envelope up to `12 MiB` for an `8 MiB` image), blocks path traversal outside the article root, and uses atomic file replacement so concurrent edits never corrupt state.
- **Works on any semantic HTML essay:** Targets `.article-main`, falling back cleanly to `<article>`, `<main>`, or `<body>`.

---

## Development

```bash
npm install
npm run typecheck
npm test
```

## License

[Apache-2.0](LICENSE)
