# Galley Sample Research Note

> A local-first proof sheet where human taste and coding agents collaborate without mangling prose or leaking review chrome into production.

Writing a serious technical essay alongside a coding agent quickly hits a friction wall when every revision happens through raw diffs or pasted chat blocks. You want to read the piece at publication typography, point at an exact paragraph, mark what feels off, and keep every number tied to a receipt.

## Why a Local Proof Sheet

When you open this directory with `galley serve`, Galley injects a dev-only proof layer on the fly. Every paragraph receives a stable `¶N` anchor, text selections support color highlights, margin comments, and inline replacements, and clicking **Edit Page** unlocks full WYSIWYG editing for titles, headings, splits, merges, and new sections.

## The Four-Stage Loop

![Four-stage Galley editorial workflow from Draft HTML through Review and Agent Sync to Bake and Verify](assets/workflow.svg)

*Figure 1: Every margin comment and free-form edit syncs atomically to structured JSON and Markdown files so any coding agent can read your exact instructions.*

Because Galley writes both structured JSON and plain Markdown on every edit, you never lose work on reload and your agent never has to guess which sentence you meant. Reference a paragraph by its `¶N` number or let the agent read the entire feedback bundle directly.

## Baking Zero-Chrome Output

Before shipping to GitHub Pages or any static host, run `galley bake` to fold your free-form edits into clean HTML and Markdown, then run `galley verify` to catch private paths, missing assets, broken SVGs, duplicate sentences, or heading drift. Learn more at [DeusExperiments/galley](https://github.com/DeusExperiments/galley).
