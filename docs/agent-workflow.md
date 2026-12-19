# Agent Workflow Playbook

Drop this guide into your project's `AGENTS.md` / `CLAUDE.md` (or paste it into a coding-agent session) when authoring a technical post with **Galley**.

## Standard Editorial Loop

1. **Start local review:**
   ```bash
   galley serve ./article --port 8766
   ```
   The human author reads the rendered piece in the browser, marks highlights/comments/inline edits, or uses **Edit Page** for free-form rewrites.

2. **Read human feedback from disk:**
   - Margin highlights, comments, and inline replacements: `.galley/annotations.md` (structured JSON in `.galley/annotations.json`)
   - Free-form WYSIWYG edits, splits, merges, and added sections: `.galley/draft.md` (structured JSON in `.galley/draft.json`)
   - Or generate a single combined snapshot with:
     ```bash
     galley feedback ./article
     ```

3. **Apply changes cleanly:**
   - Address every open `¶N` note in `index.html` and keep `index.md` in sync (or bake `draft.json` directly with `galley bake`).
   - Preserve the author's voice on paragraphs they edited directly; do not overwrite intentional phrasing.
   - Pin every quantitative claim to a concrete receipt in `data/claim_ledger.json`.

4. **Bake and verify before publishing:**
   ```bash
   galley bake ./article --out ./article/dist
   galley verify ./article/dist --strict
   ```
   Do not publish until `galley verify` exits `0` with zero privacy leaks, zero missing assets, valid SVG `viewBox` bounds, zero duplicate sentences, and exact `index.md` ↔ `index.html` parity.

## Choose the review entry

For HTML, use the directory containing `index.html`. The editor and annotations
are active on that page only.

For a paper, use the same entry file for all review commands, especially
when several papers include a shared chapter. For example, to review
`supplement.tex`, use `galley feedback ./paper/supplement.tex`.
`supplement.pdf` in that directory shares the review with `supplement.tex`.

Galley associates a new review with its first document when you open the
studio. Other entries get separate directories
under `.documents/`. Keep passing the original `--state-dir` to all commands.

Older reviews stored externally or beside several possible entries may lack a recorded owner.
If Galley reports an unassigned review, check the saved notes and draft, then
confirm the original document once. For example, run
`galley serve ./paper/main.tex --state-dir "$HOME/reviews/paper" --adopt-review`.
The flag cannot reassign an existing association.

Before moving an older project with a local `.galley` directory, start the
updated studio once at the original location. Move the whole directory with
its review. Notes and drafts stay together. External review directories still
identify each project by its absolute location.
