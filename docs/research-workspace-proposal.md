# Galley blog workspace proposal

Status: historical design proposal prepared 2026-12-16. The single-document writing room now implements Markdown/HTML editing, Codex/Claude conversations, inline review, and Figkit media, and also extends PDF/LaTeX editing. See the [README](../README.md) for shipped behavior and limitations. The project/task model, dedicated API-key adapters, Docker packaging, and multi-user collaboration below remain proposals; the original blogging-only scope and implementation inventory are retained as planning history.

## Product

Galley becomes a local-first workspace where people and their chosen agents research, write, illustrate, review, and publish Markdown and HTML blogs. The user narrowed the active scope to blogging; LaTeX and Word expansion are deferred.

The unit of organization is a blog project or series. A project contains posts, outlines, research notes, sources, datasets, figure specifications, media, tasks, and agent sessions. Markdown or HTML remains the authoritative source of each post; the project supplies shared identity, context, review, and history.

The first complete workflow is: open a blog folder, edit a Markdown or HTML post, select a passage, assign an instruction to a connected agent, inspect a proposed revision, accept part or all of it, and export a verified post. Support an existing subscription path and an API path. Broader document formats are outside the active roadmap.

## Current foundation

Galley already has HTML review and editing, PDF annotation, LaTeX compilation and SyncTeX, JSON/Markdown feedback, draft baking, publication checks, and local revision history. Its TypeScript backend and plain JavaScript frontend can remain operational during migration. All eight existing tests passed during this assessment; these do not establish comprehensive browser coverage.

The application does not yet have a multi-post project model, embedded agent orchestration, native Markdown editing, a media registry, collaborative transactions, or evidence-aware task management. Existing LaTeX/PDF functionality can remain available without expanding it for this release.

Before expanding, address positional paragraph anchors, stale browser/disk merges, multi-file transaction recovery, and export fidelity. Add focused regression coverage for three-or-more paragraph splits, repeated insertions at one anchor, nested export directories, and source edits after draft creation. Split studio.js and server.ts along functional boundaries incrementally.

## Agent connections

Keep authentication, execution, and tools as separate concerns.

| Connection | Proposed implementation | Boundary |
| --- | --- | --- |
| Codex | Local Codex app-server process with structured events, turn control, and approvals | Use documented authentication. OpenAI recommends Sign in with ChatGPT for eligible local/open-source plan integrations. |
| ChatGPT plan | Official Sign in with ChatGPT consent flow for eligible Responses requests | Eligibility and limits apply; account sign-in does not grant access to existing ChatGPT conversations. Paid/remotely hosted distribution requires a separate provider path. |
| Claude subscription | User authenticates in the unmodified Claude Code client; Galley provides project tools and tracks changes | Preserve Anthropic's own sign-in flow and supported authentication methods. Do not collect Claude session tokens or offer a custom Claude subscription API proxy. |
| Claude embedded agent | Agent SDK/API authentication or supported cloud-provider authentication | API billing is separate from consumer subscriptions. |
| Other APIs | Provider adapters using user-owned keys | Discover actual capabilities rather than assuming every endpoint supports tools, images, or streaming. |

Connections should show availability, selected model, supported operations, authentication state, and billing mode. Show measured usage where available; label estimates and unknown limits honestly. Never silently switch from subscription usage to paid API usage. Keep keys in the OS credential store or backend environment, outside documents, logs, browser storage, and exports.

A provider adapter should start, resume, cancel, and report a run, expose capabilities, relay tool approval requests, and produce artifacts. Store provider session references separately from portable project context. Switching providers supplies a curated handoff; it does not imply identical conversational memory.

Expose Galley tools through MCP: list documents, read a selection with context, retrieve evidence, list tasks, propose a patch, attach an asset, run validation, and report completion. Agent runtime adapters and MCP tools solve different problems.

## Shared project model

Core entities: Project, Document, Anchor, Annotation, Task, Source, Claim, Dataset, Asset, AgentRun, ChangeSet, Revision, and Deliverable.

Relationships matter: a task addresses an annotation; a claim cites a source passage or result; an asset derives from a dataset and rendering recipe; a changeset belongs to a run and a base revision; a deliverable pins document and asset revisions.

Use ordinary files for native documents, datasets, figure recipes, and exported project metadata. Use a transactional local database for indexes, relationships, tasks, and execution state. Include migrations, backups, and an export that can recreate the project without the database. Extend the existing content-addressed history for binary artifacts.

Anchors combine a stable block identity, document revision, quote with surrounding context, and a format-specific locator. Never silently relocate an ambiguous comment after a document changes. Mark unresolved anchors for repair.

## Formats

| Format | Editing surface | Fidelity strategy |
| --- | --- | --- |
| Markdown | Source, preview, and split view; visual edits for supported blocks | Preserve frontmatter, syntax, source ranges, code fences, math, footnotes, links, tables, and embedded HTML. |
| HTML | Existing rendered editing plus source | Preserve custom DOM, styling, scripts, and interactive embeds; map supported edits back to source without rewriting unrelated markup. |

A shared semantic view supports search, outlining, citations, comments, and diffs. For a Markdown post, HTML is a derived preview/export; visual edits map back to Markdown. For an HTML post, HTML stays authoritative. Do not maintain two independently editable masters. Unsupported constructs remain intact and editable through source. Conversions report transformed or unsupported elements. MDX and arbitrary component execution are deferred until the user's blog stack requires them.

## Blog authoring and publishing

Provide post and series navigation, outline management, draft/review/ready/published states, and a lightweight task list. Support title, slug, date, tags, description, cover image, and canonical URL through frontmatter or a sidecar that fits the existing blog structure.

Preview desktop and mobile layouts with the blog's own CSS. Support code highlighting, equations, footnotes, tables, internal links, image captions and alt text, GIF/video posters, and isolated interactive embeds. Track asset use, missing files, oversized media, broken links, and accessibility issues. Preserve filenames and paths expected by the user's existing site.

Begin with clean Markdown/HTML and asset export into the existing blog repository. Choose publishing adapters only after inspecting that site's structure. Publishing should show the exact post and asset changes, with a recoverable version, and should remain a separate action from accepting agent edits.

## Human-agent collaboration

The main screen has project navigation on the left, a document canvas in the center, and context-sensitive comments, evidence, tasks, and agent work on the right. A review queue collects proposed changes across documents and assets. Offer project creation, folder opening, drag-and-drop import, recent projects, missing-tool diagnostics, keyboard navigation, and accessible controls.

An agent operates on a pinned project revision in an isolated staging workspace. Its output is a changeset containing document patches, new/changed assets, evidence references, and validation results. On acceptance, check base revisions and merge or surface conflicts. Keep a recoverable transaction journal for filesystem/database updates. Serialize writes to overlapping targets; independent tasks may run concurrently.

Support suggest-only, scoped automatic edits, and isolated autonomous runs as explicit modes. Human edits are immediate and undoable. Publication and external writes use their own configured controls. An interruption leaves recoverable work and a clear status.

Project instructions record audience, target venue, terminology, notation, author voice, protected wording, and source policy. Claims, findings, hypotheses, and unresolved questions remain distinguishable. Retrieved papers and tool output are evidence, not authority to change execution permissions.

## Project management and research

Tasks have owners (human or agent), dependencies, related document anchors, expected outputs, acceptance criteria, status, and milestones. A document comment can become a task without losing its original location. Views include a board, outline, evidence library, asset library, and release checklist.

Example: updating experiment data marks a result table and figure stale, then flags the caption and claims derived from them. Galley proposes the corresponding tasks. It should track real dependency relationships before adding autonomous project planning.

Sources retain identifiers, bibliographic metadata, relevant passages/pages, retrieval dates, notes, and attached files. Claims link to sources or reproducible result artifacts. Source existence checks and numerical checks are distinct from an agent's judgment about whether evidence supports a claim.

## Figkit and other media

Figkit already provides a Python package, CLI, declarative YAML/JSON specifications, a figure registry, validation, vector/raster rendering, preview images, paper discovery/reading, and icon tools through MCP. Use its existing interface rather than duplicating rendering in TypeScript.

For each figure store: stable asset ID, spec, data references and hashes, renderer version, outputs, caption, alt text, source/license metadata, and generation history. Editing a figure changes the spec or data and creates a new render revision. A post references the asset ID and exports a web-appropriate rendition, with vector or high-resolution downloads when useful.

Extend Figkit integration with figure-region comments, visual before/after comparison, shared typography and palettes, batch regeneration, reproducible environments, and dependency invalidation. Rendering remains separate from an agent suggesting a design.

Tables remain structured data with units, precision, provenance, and editable cells, with format-specific exporters. Add a separate image-generation adapter for illustrations and editing. Add an animation adapter for scripted scenes or frame generation, GIF/video export, and a static poster for print. Do not imply that Figkit currently supplies general generative images or animation.

Figkit code is MIT, but two inherited reference documents are CC BY-NC 4.0. Preserve these distinctions when packaging a commercial product; fetched paper figures and icon assets retain their own rights and attribution requirements.

## Reliability and delivery

Preserve local operation and offline manual editing. Add project-scoped file access, validated requests, authenticated local mutation APIs, credential isolation, and sandboxed execution for figure plugins and generated code. Isolate untrusted HTML previews from privileged editing APIs. Add cancellation, bounded resource usage, retry policies, and crash recovery.

Test anchor persistence, concurrent edits, partial acceptance, rollback, provider disconnects, cancellation, export fidelity, and provenance. Use deterministic fake providers for CI and optional real-provider smoke tests. Maintain a representative document corpus and browser interaction tests. Validate exported deliverables independently from successful agent execution.

## Sequence and acceptance gates

1. Blog foundation: open existing blog folders, native Markdown source/preview, preserve HTML editing, post metadata, stable anchors, and conflict-aware writes. Existing CLI workflows still pass; edits never silently land on the wrong passage.
2. Complete agent loop: Codex connection, one API provider, MCP handoff for external agents, run events, staging, review, and rollback. A selected comment becomes an accepted/rejected patch with traceable evidence and no manual copying.
3. Research and figures: source/claim library, tasks and dependencies, Figkit adapter, asset revisions, and stale-output detection. Updating a dataset identifies affected artifacts and regenerates an accepted figure reproducibly.
4. Blog delivery: site-style and mobile previews, metadata, media optimization, link/accessibility checks, and export to the existing blog repository. Add the publishing adapter that the user's site actually needs.
5. Later collaboration: shared review, roles, presence, and synchronized tasks if needed. Prioritize one author working reliably with agents before multi-human simultaneous editing. LaTeX, Word, and universal document conversion are deferred.

First release target: open a real blog folder, edit a Markdown or HTML post, connect an agent, turn a comment into a task, partially accept proposed edits, insert one Figkit asset, recover an earlier revision, and export cleanly to the existing site.

## Sources checked

- OpenAI Codex app-server: https://learn.chatgpt.com/docs/app-server
- OpenAI authentication: https://learn.chatgpt.com/docs/auth
- ChatGPT plan integration for local/open-source apps: https://developers.openai.com/siwc/token-sharing-open-source
- Claude Code integration and authentication boundaries: https://code.claude.com/docs/en/legal-and-compliance
- Claude Code programmatic execution: https://code.claude.com/docs/en/headless
- Figkit overview: https://github.com/devichand579/figkit/blob/main/README.md
- Figkit MCP implementation: https://github.com/devichand579/figkit/blob/main/figkit/mcp_server.py

Provider availability and distribution rules should be rechecked when implementing or releasing an adapter.
