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

1. **Zero-chrome source files:** Your `index.html` stays pure publication HTML. `galley serve` injects `/__galley/studio.css` and `/__galley/studio.js` on the fly only during local review.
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
| `galley bake [dir or file.tex]` | Exports HTML with synced Markdown or a LaTeX project with queued edits | `--out dist`, `--state-dir .galley`, `--no-md`, `--compile`, `--engine <cmd>` |
| `galley verify [dir]` | Runs privacy, asset, SVG geometry, duplicate-sentence, MD↔HTML parity, and claim-ledger checks | `--strict`, `--json`, `--forbid <marker>` |
| `galley feedback [dir]` | Prints open notes with IDs and direct draft edits. Add `--all` for resolved notes. | `--state-dir .galley`, `--out <file.md>`, `--all` |
| `galley resolve <dir> <id>` / `galley reopen <dir> <id>` | Mark a note resolved or reopen it. In either viewer, use the corresponding button in Notes. | `--state-dir .galley` |

---

## Clean exports

Use a fresh `--out` directory such as `./dist`. Galley refuses to overwrite the source directory, its parents or linked output files. If an older export contains a removed chapter or asset, choose a new output directory. Both `bake` and `verify` reject output containing private agent instructions, review directories or recognizable Galley feedback and history exports. Keep personal notes and other private files outside the article folder. Galley copies ordinary site assets into the export.

For LaTeX, `galley bake ./paper/main.tex --compile` requires a local TeX engine to produce a fresh PDF. When applying queued source edits without `--compile`, Galley omits the old entry PDF and keeps PDF figures. Use a fresh output directory if a previous export already contains the entry PDF.

Verify the exported entry explicitly with `galley verify ./paper/dist/main.tex --strict`. This checks the right paper when the directory also contains a blog or another manuscript, and keeps private review files outside the publication checks.

## Architecture & Security

- **Minimal dependency footprint:** Built in strict TypeScript on Node standard modules (`node:http`, `node:fs`, `node:test`) with a single runtime dependency (`linkedom`) for deterministic DOM baking and verification.
- **Loopback-only by default:** Binds to `127.0.0.1`, enforces strict localhost CORS (`Origin` check), caps request bodies at `4 MiB`, blocks path traversal outside the article root, and uses atomic file replacement so concurrent edits never corrupt state.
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
