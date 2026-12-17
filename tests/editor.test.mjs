import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  readdirSync,
  chmodSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EditorSession,
  renderEditorPreview,
  runEditorAgent,
} from "../dist/editor.js";
import { startServer } from "../dist/server.js";
import { saveDraft, emptyDraft, resolveStatePaths } from "../dist/state.js";

const settle = () => new Promise((resolve) => setImmediate(resolve));
function fixture(name = "post.md") {
  const root = mkdtempSync(join(tmpdir(), "galley-editor-test-"));
  const file = join(root, name),
    state = join(root, ".galley");
  writeFileSync(file, "# A draft\n\nOriginal paragraph.\n");
  return {
    root,
    file,
    state,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

describe("single-document writing room", () => {
  it("stages and persists agent output, includes feedback, and only writes on acceptance", async () => {
    const f = fixture();
    try {
      let received;
      const editor = new EditorSession(
        f.file,
        f.root,
        f.state,
        async (input) => {
          received = input.prompt;
          return {
            content: "# A draft\n\nClearer paragraph.\n",
            summary: "Clarified the paragraph.",
          };
        },
      );
      const snapshot = editor.snapshot();
      editor.start(
        "codex",
        "Make it clearer",
        snapshot.revision,
        "Original paragraph.",
      );
      await settle();
      assert.match(received, /Make it clearer/);
      assert.match(received, /Selected passage/);
      assert.match(received, /Galley Feedback Bundle/);
      assert.equal(editor.getRun().status, "ready");
      assert.equal(readFileSync(f.file, "utf8"), snapshot.source);
      assert.ok(editor.getRun().diff.wordsAdded > 0);
      // A browser refresh or server restart does not lose a completed proposal.
      const resumed = new EditorSession(f.file, f.root, f.state);
      assert.equal(resumed.getRun().status, "ready");
      resumed.action(resumed.getRun().id, "accept");
      assert.match(readFileSync(f.file, "utf8"), /Clearer/);
      assert.equal(resumed.getRun().status, "accepted");
      const store = join(
        f.state,
        "editor",
        readdirSync(join(f.state, "editor"))[0],
        "backups",
      );
      assert.equal(
        readFileSync(join(store, readdirSync(store)[0]), "utf8"),
        snapshot.source,
      );
    } finally {
      f.cleanup();
    }
  });

  it("rejects stale saves and stale acceptance without overwriting external changes", async () => {
    const f = fixture();
    try {
      const editor = new EditorSession(f.file, f.root, f.state, async () => ({
        content: "Agent version",
        summary: "Edited",
      }));
      const old = editor.snapshot();
      editor.start("claude", "Edit", old.revision);
      await settle();
      writeFileSync(f.file, "New human version");
      assert.throws(() => editor.save("Old browser version", old.revision), {
        status: 409,
      });
      assert.throws(() => editor.action(editor.getRun().id, "accept"), {
        status: 409,
      });
      assert.equal(readFileSync(f.file, "utf8"), "New human version");
      assert.equal(editor.getRun().status, "ready");
      editor.action(editor.getRun().id, "reject");
      assert.equal(editor.getRun().status, "rejected");
    } finally {
      f.cleanup();
    }
  });

  it("cancels a running agent, ignores late results, and prevents overlapping proposals", async () => {
    const f = fixture();
    try {
      let finish, signal;
      const editor = new EditorSession(f.file, f.root, f.state, (input) => {
        signal = input.signal;
        return new Promise((resolve) => {
          finish = resolve;
        });
      });
      const revision = editor.snapshot().revision;
      editor.start("codex", "Edit", revision);
      assert.throws(() => editor.start("claude", "Edit again", revision), {
        status: 409,
      });
      editor.action(editor.getRun().id, "cancel");
      assert.equal(signal.aborted, true);
      finish({ content: "Too late", summary: "Done" });
      await settle();
      assert.equal(editor.getRun().status, "cancelled");
      assert.match(readFileSync(f.file, "utf8"), /Original/);
    } finally {
      f.cleanup();
    }
  });

  it("retains failure state and marks interrupted jobs on restart", async () => {
    const f = fixture();
    try {
      const broken = new EditorSession(f.file, f.root, f.state, async () => {
        throw new Error("Sign in first");
      });
      broken.start("codex", "Edit", broken.snapshot().revision);
      await settle();
      assert.equal(broken.getRun().status, "failed");
      assert.match(broken.getRun().error, /Sign in/);
      const active = new EditorSession(
        f.file,
        f.root,
        f.state,
        () => new Promise(() => {}),
      );
      active.start("codex", "Edit", active.snapshot().revision);
      const restarted = new EditorSession(f.file, f.root, f.state);
      assert.equal(restarted.getRun().status, "failed");
      assert.match(restarted.getRun().error, /Server stopped/);
      active.close();
    } finally {
      f.cleanup();
    }
  });

  it("protects existing HTML visual drafts", () => {
    const f = fixture("index.html");
    try {
      const draft = emptyDraft();
      draft.blocks["orig-1"] = { text: "My visual edit" };
      saveDraft(resolveStatePaths(f.root), draft);
      const editor = new EditorSession(f.file, f.root, f.state);
      assert.equal(editor.snapshot().pendingDraft, true);
      assert.throws(
        () => editor.save("New source", editor.snapshot().revision),
        { status: 409 },
      );
      assert.throws(
        () => editor.start("codex", "Rewrite", editor.snapshot().revision),
        { status: 409 },
      );
    } finally {
      f.cleanup();
    }
  });

  it("renders Markdown tables, preserves source frontmatter, and disables active preview content", () => {
    const source =
      '---\ntitle: My metadata\n---\n# Hello\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n<script>alert(1)</script><img src="pic.png" onerror="alert(1)">';
    const html = renderEditorPreview(source, "markdown");
    assert.match(html, /<h1>Hello<\/h1>/);
    assert.match(html, /<table>/);
    assert.doesNotMatch(html, /My metadata|<script|onerror/);
    assert.match(html, /Content-Security-Policy/);
    assert.match(source, /title: My metadata/);
    const fragment = renderEditorPreview(
      "<h1>Fragment</h1><p>Body</p>",
      "html",
    );
    assert.match(fragment, /<body><h1>Fragment<\/h1><p>Body<\/p><\/body>/);
  });

  it("serves direct Markdown files, authenticates mutation routes, and runs the HTTP proposal workflow", async () => {
    const f = fixture();
    let srv;
    try {
      srv = await startServer({
        articleDir: f.file,
        port: 0,
        quiet: true,
        watchExternal: false,
        editorRunner: async () => ({
          content: "# Revised\n\nBetter text.",
          summary: "Rewritten.",
        }),
      });
      const page = await (await fetch(srv.url)).text();
      assert.match(page, /Writing room/);
      const token = /name="galley-token" content="([^"]+)"/.exec(page)[1];
      const request = (path, data, extra = {}) =>
        fetch(`${srv.url}api/editor${path}`, {
          method: data === undefined ? "GET" : "POST",
          headers: {
            "X-Galley-Token": token,
            "Content-Type": "application/json",
            ...extra,
          },
          body: data === undefined ? undefined : JSON.stringify(data),
        });
      assert.equal((await fetch(`${srv.url}api/editor`)).status, 403);
      assert.equal(
        (await request("/save", {}, { Origin: "https://untrusted.example" }))
          .status,
        403,
      );
      assert.equal(
        (await request("/save", {}, { Origin: "http://localhost:1" })).status,
        403,
      );
      const initial = await (await request("")).json();
      assert.equal(initial.format, "markdown");
      assert.equal(
        (
          await request("/run", {
            provider: "shell",
            instruction: "x",
            revision: initial.revision,
          })
        ).status,
        400,
      );
      await request("/run", {
        provider: "codex",
        instruction: "Improve",
        revision: initial.revision,
      });
      await settle();
      const { run } = await (await request("/run")).json();
      assert.equal(run.status, "ready");
      assert.equal(
        (await request("/action", { id: run.id, action: "accept" })).status,
        200,
      );
      assert.match(readFileSync(f.file, "utf8"), /Revised/);
      const rendered = await (
        await request("/render", { source: "# Preview" })
      ).json();
      assert.match(rendered.html, /<h1>Preview/);
      assert.equal((await fetch(`${srv.url}__galley/editor.js`)).status, 200);
    } finally {
      await srv?.close();
      f.cleanup();
    }
  });
});
