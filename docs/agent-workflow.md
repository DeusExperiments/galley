# Review an article with an agent

## Choose the review entry

For HTML, use the directory containing `index.html`. The editor and annotations
are active on that page only. Proposals can target another HTML file by its
path relative to the article directory.

For a paper, use the same entry file for all review commands, especially
when several papers include a shared chapter. For example, to review
`supplement.tex`, use `galley feedback ./paper/supplement.tex` and
`galley propose ./paper/supplement.tex change.json`. Set the proposal's
`file` to the chapter path relative to the entry's directory.
`supplement.pdf` in that directory shares the review with `supplement.tex`.

Galley associates a new review with its first document when you open the
studio or submit a valid proposal. Other entries get separate directories
under `.documents/`. Keep passing the original `--state-dir` to all commands.

Older reviews stored externally or beside several possible entries may lack a recorded owner.
If Galley reports an unassigned review, check the saved notes and draft, then
confirm the original document once. For example, run
`galley serve ./paper/main.tex --state-dir "$HOME/reviews/paper" --adopt-review`.
The flag cannot reassign an existing association.

Before moving an older project with a local `.galley` directory, start the
updated studio once at the original location. Move the whole directory with
its review. Notes, drafts and proposals stay together. Review and approve
pending changes again at the new location. External review directories still
identify each project by its absolute location.

## Run a review

1. Start the studio from the repository root or reuse it if already running.
   ```sh
   galley serve ./paper/main.tex --state-dir "$HOME/reviews/paper" --port 8766
   ```
   Use `./paper/main.pdf` to review an existing PDF or an article directory for HTML.
   Omit `--state-dir` everywhere to use the default `.galley` inside the article.
   Keep review data private and out of exports.
2. Save notes in the browser. Ask your agent to **“Propose revisions in Galley
   without modifying the manuscript.”** To request direct edits instead,
   ask it to **“Address Galley feedback.”**
3. Read the proposed revisions with
   `galley feedback ./paper/main.tex --state-dir "$HOME/reviews/paper"`.

## Iterate and approve

1. On the running studio, `GET /api/proposals` lists the current document's
   proposals. Keep the `id` and `reviewHash` of the version you inspect.
2. Request `GET /api/proposals/<id>/diff` or `GET /api/proposals/<id>/preview`
   with the hash in the `X-Galley-Review` header. Use `?previous=1` on the diff
   to compare successive revisions or `?original=1` on the preview for the original.
3. Send JSON to `POST /api/proposals` with `Content-Type: application/json`.
   Include `id`, `reviewHash` and an `action` such as `comment`, `reject`,
   `approve` or `unapprove`. For a comment, include the text in `comment`.
   If the review has changed, read it again before deciding.
4. To revise a pending proposal, submit JSON through `galley propose` with
   `previousId`, the latest `reviewHash`, a `summary` and an array of `edits`.
   Each edit replaces an exact `original` passage in the proposed text with
   its `replacement`. The edits must be unique and cannot overlap.
5. After approval, run
   `galley apply ./paper/main.tex <id> --state-dir "$HOME/reviews/paper"`.
   Use the same TeX compiler as the studio, for example `--engine pdflatex`.
   Reconcile queued edits in the target file first. Galley verifies the
   approved source and linked feedback and resolves linked notes on success.
   Existing PDFs are read-only. Open the matching LaTeX entry to apply changes.

## Submit a proposal

From the article directory, use the same state path as the studio.

```sh
galley propose main.tex - --state-dir "$HOME/reviews/paper" <<'JSON'
{"title":"Shorten the introduction","file":"main.tex","original":"In this paper we prove","replacement":"We prove","page":1}
JSON
```

Use a trusted local JSON file in place of `-` or pipe JSON to stdin. The
original passage must occur exactly once in the source. Include
`"annotationIds":["id-from-feedback"]` to link open notes. If a linked note's
content changes or the passage stops matching, submit a fresh proposal.

| Open in Galley | Preview | Apply |
| --- | --- | --- |
| HTML article directory | HTML source returned as text | Checks the edited page and its assets. Changes to `index.html` also update matching text in `index.md`. |
| LaTeX entry file | PDF built in a temporary copy | Updates the source, PDF, log and SyncTeX after a successful build |
| Existing PDF | Typeset preview for proposals targeting an adjacent matching LaTeX project, or text comparison for PDF-only proposals | Review only |

Use trusted projects and proposals. Typesetting runs the local TeX toolchain.
Proposals, comments and decisions persist in `proposals/` inside the private
review directory across reloads and restarts. Keep the same `--state-dir`
when switching from PDF to LaTeX. Use `galley feedback . --all` with that
state path for prior decisions. Only accepted changes enter the source.
