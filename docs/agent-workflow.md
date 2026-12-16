# Review an article with an agent

The [galley-feedback skill](../skills/galley-feedback/SKILL.md) describes how to
read annotations, edit the source, check the result and handle note IDs.
Keep the project paths and approval policy in your manuscript repository.

## Set up the skill

Start with a built copy of Galley. The examples use `galley` on your PATH.
For a source checkout you can use `node /path/to/galley/dist/cli.js` instead.

From the manuscript repository, copy the skill from the Galley checkout
or the installed package. Choose the destination for your agent.

```sh
skills=.agents/skills  # For Claude Code use .claude/skills
mkdir -p "$skills"
cp -R /path/to/galley/skills/galley-feedback "$skills/"
```

You can invoke the skill explicitly with `$galley-feedback` in
[Codex](https://developers.openai.com/codex/skills/) or `/galley-feedback` in
[Claude Code](https://code.claude.com/docs/en/skills). For an agent without
skill discovery, point its instructions directly at the local `SKILL.md`.

## Configure the manuscript

Add a short section to `AGENTS.md` or `CLAUDE.md`. Adapt the paths to your
project. This example uses a LaTeX paper in `paper/` and private review data
outside that directory.

```markdown
## Galley review

When asked to review or address Galley feedback, follow the galley-feedback skill.
Work in paper/ with main.tex as the entry file. Use
--state-dir "$HOME/reviews/paper" for every command that reads or writes review data.
Leave notes open until I approve the revisions.
```

For an HTML article, specify its directory and `index.html` instead. To
delegate resolution, replace the last line with “Resolve addressed notes
after successful verification. Leave unanswered notes open.”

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
3. Open **Proposals** and switch between **Original**, **Proposed** and the
   highlighted source **Diff**. **Comment** saves feedback for an agent to
   read with `galley feedback`. **Reject** leaves the source and notes unchanged.

## Iterate and approve

1. Add a comment to the pending version. Choose **Copy revision request**
   and paste it into a trusted agent. This copies the proposed passage,
   linked notes, comments and the expected response format. You control
   where the text goes. If the agent has no project access, save its JSON
   reply privately and submit it with `galley propose ./paper reply.json
   --state-dir "$HOME/reviews/paper"`. Keep the copied `reviewHash` in the
   reply. If the review changed, copy a fresh request and revise it again.
2. Read the summary and select **Since v1** to compare successive versions.
   Earlier versions retain their comments. Repeat on the latest draft as needed.
3. **Approve** records your choice. **Undo approval** returns it to review.
   Both pending and approved versions count toward the Proposals button.
   If Galley shows **Renew approval**, the older record lacks a fingerprint.
   Recheck the passage and linked notes, then renew approval before applying.
   This preserves the notes and their resolution status. Approval covers the
   entire target file and any saved direct edits used in the HTML preview.
   For LaTeX it covers the compiler, queued edits and project files available
   to the preview build. Keep manuscript inputs inside the project. Galley
   rejects external manuscript files that it cannot verify. Changes to another
   project file or a switch of compiler can require fresh approval.
   If an approval becomes stale, choose **Undo approval**,
   check the updated preview and approve again. If linked notes changed or
   the passage no longer matches, reject the old version and submit a fresh proposal.
4. Open the HTML directory or LaTeX entry file and click **Apply** to write
   an approved version. **Approve & Apply** does both in one confirmation.
   Alternatively run `galley apply ./paper/main.tex <id> --state-dir "$HOME/reviews/paper"`.
   Use the same TeX compiler as the studio, for example `--engine pdflatex`.
   Reconcile queued edits in the proposal's target file first. The studio
   lists queued edits in other files separately. Only `galley bake` includes
   those edits in the output.
   Galley checks the saved passage and linked feedback, verifies the LaTeX
   build or baked `index.html` in a temporary directory, and resolves any
   remaining open linked notes on success. Resolving or reopening a note
   after approval preserves the approval. Changes to its text still block application.
   Apply waits for local edits to sync. If a save fails, keep that tab open
   and check your edits before reloading.
5. An existing PDF opens for review only. Use the same state directory
   when opening its LaTeX source. A PDF-only text suggestion needs manual
   editing in the original authoring tool. PDF history allows comparison only.
   Restore from the LaTeX entry or HTML studio to limit changes to that
   document and its draft. Galley saves the current version first and checks
   the selected files before replacing them. Include annotations only if
   you want them restored. Compile multi-file papers before saving a version
   so that history can record which chapters belong to it. Opening a LaTeX
   entry without a build record triggers a rebuild. If a restored version
   fails to build, the source stays restored. Fix the error shown in the
   viewer, then choose **Rebuild**.

## Connect an agent

The default workflow uses files and the CLI. No model runs when you save
feedback, approve or apply a proposal. For one-click revisions on a trusted
project, choose a local executable when starting Galley.

```sh
galley serve ./paper/main.tex --state-dir "$HOME/reviews/paper" --agent ./my-editor
```

**Revise with agent** asks for confirmation before sending the current
passage and feedback. The server runs the configured program directly
in a temporary directory on a loopback server. It reads one newline-terminated JSON object
from standard input and writes one JSON object to standard output.

Example input

```json
{"instructions":"Revise the passage…","format":".tex","passage":"We may possibly vary x.","comments":["Shorten this."],"notes":[{"quote":"possibly","note":"Redundant"}]}
```

Example output

```json
{"summary":"Removed redundancy.","edits":[{"original":"may possibly","replacement":"may"}]}
```

Each edit must match the unchanged proposal exactly once. Edits cannot overlap.
To revise a deletion, send one edit with `"original":""`. Galley supplies the
version ID and file and creates a pending draft. Use a wrapper if your tool
needs arguments or uses a different format. Custom executables run with
your permissions and may send review text to a provider. Use only programs
you trust.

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
| HTML article directory | Local HTML and CSS with scripts disabled | Checks the edited page and its assets. Changes to `index.html` also update matching text in `index.md`. |
| LaTeX entry file | PDF built in a temporary copy | Updates the source, PDF, log and SyncTeX after a successful build |
| Existing PDF | Typeset preview for proposals targeting an adjacent matching LaTeX project, or text comparison for PDF-only proposals | Review only |

Use trusted projects and proposals. Typesetting runs the local TeX toolchain.
Proposals, comments and decisions persist in `proposals/` inside the private
review directory across reloads and restarts. Keep the same `--state-dir`
when switching from PDF to LaTeX. Use `galley feedback . --all` with that
state path for prior decisions. Only accepted changes enter the source.
