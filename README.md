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
4. **Hand off open notes** with `galley feedback ./my-article`. After verifying a change, use **Resolve** in the Notes drawer or run `galley resolve ./my-article <id>` with the ID from the bundle. Use **Reopen** to put the note back on the list.
5. **Bake & verify before deploy:**
   - `galley bake` uses real DOM parsing (`linkedom`) to apply `.galley/draft.json` into `index.html`, refresh the sticky table of contents, regenerate synced `index.md`, copy static assets, and strip every trace of review UI.
   - `galley verify` checks for private paths, missing or empty assets, SVG bounds errors, duplicate sentences and malformed `claim_ledger.json` records. For HTML articles, it compares headings and external URLs and checks that `index.md` includes the paragraphs and disclosure summaries from `index.html`.

## Agent skill

[Set up the workflow](docs/agent-workflow.md) once per project, then ask your agent to **“Address Galley feedback.”** The [galley-feedback skill](skills/galley-feedback/SKILL.md) covers LaTeX manuscripts, PDF reviews and HTML articles. It leaves notes open for your approval unless you opt into resolution after verification.

To review first, ask **“Propose revisions in Galley.”** Open **Proposals** to compare versions and leave comments. **Copy revision request** works with any agent that can return JSON. To connect a local program directly, use `galley serve ./paper/main.tex --agent ./my-editor`. [See the revision protocol](docs/agent-workflow.md#connect-an-agent).

**Approve** saves your choice. **Apply** writes the approved version. **Approve & Apply** combines both steps in an editable project. Galley handles these actions locally without a model. [See the approval workflow](docs/agent-workflow.md#iterate-and-approve).

---

## CLI Reference

| Command | Description | Key Flags |
| :--- | :--- | :--- |
| `galley init <dir>` | Scaffolds a starter editorial article (`index.html`, `index.md`, `editorial.css`, `reader.js`, SVG figure, `claim_ledger.json`) | `--title "..."`, `--force` |
| `galley serve [dir or file]` | Starts local review. An agent is optional. | `--port 8766`, `--host 127.0.0.1`, `--state-dir .galley`, `--adopt-review`, `--no-inject`, `--agent <executable>` |
| `galley bake [dir or file.tex]` | Exports HTML with synced Markdown or a LaTeX project with queued edits | `--out dist`, `--state-dir .galley`, `--no-md`, `--compile`, `--engine <cmd>` |
| `galley verify [dir]` | Runs privacy, asset, SVG geometry, duplicate-sentence, MD↔HTML parity, and claim-ledger checks | `--strict`, `--json`, `--forbid <marker>` |
| `galley feedback [dir or file]` | Prints open annotations, draft edits and proposal feedback. Add `--all` for closed notes and proposals. | `--all`, `--state-dir .galley`, `--out <file.md>` |
| `galley propose <dir or file> <file.json or ->` | Submits a revision from a local JSON file or stdin for review in the studio | `--state-dir .galley` |
| `galley apply <dir or file.tex> <id>` | Applies one approved version and resolves its linked notes | `--state-dir .galley`, `--engine <cmd>` |
| `galley resolve <dir or file> <id>` | Marks one annotation resolved and keeps its text and location | `--state-dir .galley` |
| `galley reopen <dir or file> <id>` | Returns a resolved annotation to open feedback | `--state-dir .galley` |

Existing annotations start open. The Notes drawer and `.galley/annotations.md` keep both open and resolved notes. Resolving a note leaves the article and draft edits unchanged. PDF viewers hide resolved highlights and refresh CLI changes automatically. Reload HTML viewers after CLI changes.

The studio and CLI take turns writing each review, including when several commands run in parallel. If a long build keeps the review busy, retry the command after the build finishes.

Galley checks the PDF contents so that changing a file timestamp leaves figure boxes in place. When the PDF changes, Galley looks for each open quote across all pages. For repeated quotes, all saved surrounding text must match even if only one occurrence remains. Galley uses SyncTeX to locate the current source line when available. **Jump** and **Copy Markdown** use the current locations. The original saved anchors stay intact so viewing a rebuild leaves linked proposals unchanged.

If the text disappeared, a match is ambiguous, or a figure box needs repositioning, open **Notes** and choose **Reattach** on the note marked **Needs review**. Select the new text and right-click, or hold **Shift** and drag a new box. Check the note and choose **Save** to update its location. Press **Esc** to cancel.

If two tabs edit the same draft, Galley keeps the conflicting edits in the browser and blocks Apply. Open **Notes**, copy your edits, then choose **Discard local edits** to reload the saved draft and reconcile your changes.

For API clients, `GET /api/draft` returns `{ draft, draftHash }`. Include that `draftHash` alongside the edited `draft` in a `PUT` (replace) or `POST` (merge) and keep the new hash from each successful response. On HTTP 409, fetch the latest draft and reconcile edits before retrying. A `POST` that only appends new TeX patches can omit the hash.

For a blog, serve the directory containing the article’s `index.html`. Direct edits and annotations belong to this page. Other pages open without studio controls. To change another HTML file, submit a proposal with its relative path and review it from the main article.

For multiple documents in one directory, pass the same entry file to the studio and CLI, for example `galley feedback ./paper/supplement.tex`. A PDF and its adjacent same-name LaTeX source share a review. [See how Galley separates review files and checks approvals](docs/agent-workflow.md#choose-the-review-entry).

If Galley reports an unassigned review, confirm which document owns the saved notes before running `galley serve <original-entry> --state-dir <review-dir> --adopt-review` once. A local `.galley` directory can move with the project. Review approvals again after a move.

History remains available in PDF review mode. To restore source files, open the matching LaTeX entry or HTML article. Galley saves your current work first. A LaTeX restore follows the chapter list recorded for the selected version. If that list is unavailable, review the diff and restore specific files with `galley history restore main.tex <revision> --file main.tex`.

HTML reviews keep separate browser caches for each project and state directory. Older unscoped browser data stays in local storage. Galley loads the saved files for the current review and leaves disk writes disabled for any file it cannot read. HTML and LaTeX exports skip symbolic links and private `AGENTS.md` and `CLAUDE.md` files. Use regular files for assets you need to publish.

Use a fresh `--out` directory such as `./dist`. Galley refuses to overwrite the source directory, its parents or linked output files. If an older export contains a removed chapter or asset, choose a new output directory. Both `bake` and `verify` reject output containing private agent instructions, review directories or recognizable Galley feedback, proposals and history exports. Keep personal notes and other private files outside the article folder. Galley copies ordinary site assets into the export.

For LaTeX, `galley bake ./paper/main.tex --compile` requires a local TeX engine to produce a fresh PDF. When applying queued source edits without `--compile`, Galley omits the old entry PDF and keeps PDF figures. Use a fresh output directory if a previous export already contains the entry PDF.

Verify the exported entry explicitly with `galley verify ./paper/dist/main.tex --strict`. This checks the right paper when the directory also contains a blog or another manuscript, and keeps private review files outside the publication checks.

Use the same `--state-dir` as `galley serve`. A review can contain annotations, drafts or proposals. `feedback` exits with an error if there is no review data, a Markdown file has lost its JSON counterpart, or the saved data cannot be read. Check the path and repair any damaged file before retrying.

---

## Architecture & Security

- **Dependencies** — Galley uses Node standard modules, `linkedom` for HTML and `pdfjs-dist` for PDF viewing. Playwright Core is used only for browser tests.
- **Loopback-only by default:** Binds to `127.0.0.1`, enforces strict localhost CORS (`Origin` check), caps request bodies at `4 MiB`, blocks path traversal outside the article root, and uses atomic file replacement so concurrent edits never corrupt state.
- **Works on any semantic HTML essay:** Targets `.article-main`, falling back cleanly to `<article>`, `<main>`, or `<body>`.

---

## Development

```bash
npm install
npm run typecheck
npm test
```

Browser tests use an installed Chrome, Chromium or Brave. Set `CHROME_BIN` to the browser executable if it is outside the standard Linux paths. Without a browser, these tests are skipped. LaTeX integration tests require `pdflatex`.

## License

[Apache-2.0](LICENSE)
