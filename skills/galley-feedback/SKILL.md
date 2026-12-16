---
name: galley-feedback
description: Review or address Galley feedback on LaTeX manuscripts, PDFs and HTML articles. Use for Galley annotations, editorial proposals, draft edits and requests to resolve or reopen notes.
license: Apache-2.0
---

# Address Galley feedback

## Read the review

Find the article directory, entry file and studio's `--state-dir` in the
project instructions or the author's request. Run these commands from the
article directory, substituting the studio's state path for the default below.
For HTML, use the directory containing `index.html`. For PDF or LaTeX, replace
`.` in review commands with the studio's entry file, such as `supplement.tex`.
A shared chapter belongs to the review of the chosen entry.
Keep review files out of commits and exports.

```sh
state=.galley
galley feedback . --state-dir "$state"
```

This reads open notes, draft edits and proposal feedback from disk. Add `--all`
for resolved notes and past decisions. If the command fails, check the path and reported JSON file before
editing. Never reset the review to get past an error. If Galley reports an
unassigned review, have the author confirm the original entry before using
`galley serve <entry> --state-dir "$state" --adopt-review` once.

Read each open note and the surrounding source. Match by ID, quote and
context because SyncTeX line numbers can drift after edits. Check whether
the text already addresses the note. For a summary or a chat-only review,
report back without writing anything.

## Propose revisions for review

When asked to propose revisions, keep the source, drafts and note status
unchanged. Check pending proposals and comments first. Submit each independent
change once with `galley propose . - --state-dir "$state"`. Send a JSON object
on stdin, using a JSON encoder to preserve backslashes and line breaks.

```json
{"title":"Clarify the claim","file":"index.html","original":"may possibly vary","replacement":"may vary","annotationIds":["note-id"]}
```

Use a project-relative file and an exact, unique source passage. Link only
the open IDs the change addresses. Group overlapping edits into one proposal.
For LaTeX, target the actual `.tex` file and optionally set `page` to the
first affected page. For a standalone PDF, use the `.pdf` file, page and
quoted text for a text-only comparison. Tell the author where to look in
**Proposals**. Leave acceptance and rejection to the author.

## Iterate on a proposal

When asked to revise a proposal, read the pending version from
the review's `proposals/<id>.json`. Look under `$state` or the subdirectory
shown by feedback. Work against its `replacement` and comments.
Use the same `galley propose` command and submit the following JSON shape.
Each edit must match once in the unchanged proposed text. Avoid overlapping edits.
For a deletion, use one edit with an empty original. Keep the `reviewHash` from
the copied request or feedback. If it is stale, reread the review before
revising. Omit it only when feedback lists no hash for this version.

```json
{"previousId":"pending-id","reviewHash":"copied-hash","summary":"Use a more precise verb.","edits":[{"original":"may vary","replacement":"may fluctuate"}]}
```

The author can use **Copy revision request** with any agent or **Revise with
agent** when a local revision program is configured. If you lack project
access, return the requested JSON for the author to submit. **Since v1**
compares the second version with the first.

**Approve** records a decision only. In editable projects **Apply** writes
that version and **Approve & Apply** combines both steps. When the author asks
to apply it, confirm the version is approved in `galley feedback` and run
`galley apply main.tex <id> --state-dir "$state"` with the actual entry file
or HTML project directory. For LaTeX, use the studio's compiler for both
apply and bake, for example `--engine pdflatex`. Applying writes the approved
version and resolves the linked notes. Verify the result as below.
If the saved HTML draft or LaTeX project changed, the approval can become
stale. Report stale approvals or build failures and leave the decision to
the author. If an older approval needs renewal, ask the author to
review the passage and linked notes in Galley and choose **Renew approval**.
If linked feedback changed, have the author reject the old proposal before
submitting a new version based on the current notes.

## Revise and verify

Treat suggested replacements as editorial guidance unless the author requests
exact wording. Preserve direct draft edits. `galley bake` applies queued edits
to the output, so avoid applying them twice. Flag conflicts with newer text.
Run both commands below for the relevant format. Use a fresh output directory,
for example `out=$(mktemp -d)`, and keep the source and private review intact.
Stop on any build or verification error.

- **LaTeX** — Edit the relevant source files. Preserve hypotheses, notation,
  labels and citation keys. Check the argument in context and flag any gap.
  Use the project's build with SyncTeX enabled, for example
  `latexmk -pdf -synctex=1 -interaction=nonstopmode -halt-on-error main.tex`.
  Confirm the build produced a current PDF and SyncTeX file. Inspect the
  changed pages and the log for errors, broken cross-references and missing
  citations. Set `entry=main.tex` to the actual entry filename, including
  when the directory also contains a blog or another paper. Run
  `galley bake "$entry" --state-dir "$state" --out "$out" --compile`, check
  the applied patch count, then run `galley verify "$out/$entry" --strict`.
- **PDF without editable source** — Use the page and quote to propose changes.
  Report which source is needed to apply them. Leave the notes open.
- **HTML** — Match paragraph numbers to `index.html`, keep `index.md` in sync
  and support quantitative claims in `data/claim_ledger.json`. Run
  `galley bake . --state-dir "$state" --out "$out"` and `galley verify "$out" --strict`.
  Inspect the exported article for the intended changes and any private data.

## Close the loop

Keep notes open until the author approves the changes, unless the project or
author requests resolution after verification. Leave unanswered or unverified
notes open in either case.

Before resolving, recheck the current note and use its annotation ID with
`galley resolve . "$id" --state-dir "$state"`. To undo a resolution, use
`galley reopen . "$id" --state-dir "$state"`. Rerun feedback to confirm
the result. Draft edits have no resolution status and remain in the bundle.

Report the change and location for each ID, verification results, and what
remains open and why.
