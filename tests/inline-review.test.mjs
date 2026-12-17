import assert from "node:assert/strict";
import { it } from "node:test";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EditorSession } from "../dist/editor.js";
import {
  proposalChanges,
  reviewedSource,
  reviewLocations,
} from "../dist/review.js";
const settle = () => new Promise((r) => setImmediate(r));
const before = "# Draft\n\nFirst paragraph.\n\nSecond paragraph.\n";
function fixture(runner) {
  const root = mkdtempSync(join(tmpdir(), "galley-review-")),
    file = join(root, "post.md"),
    state = join(root, ".galley");
  writeFileSync(file, before);
  return {
    root,
    file,
    state,
    editor: new EditorSession(file, root, state, runner),
    cleanup() {
      this.editor.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
const response = {
  summary: "Two improvements",
  edits: [
    { oldText: "First paragraph.", newText: "A clearer first paragraph." },
    { oldText: "Second paragraph.", newText: "A clearer second paragraph." },
  ],
};
it("reviews individual changes, preserves mixed outcomes on restart, and leaves rejected text intact", async () => {
  const f = fixture(async () => response);
  try {
    const e = f.editor;
    e.start("codex", "Improve both", e.snapshot().revision);
    await settle();
    let run = e.getRun();
    assert.equal(run.changes.length, 2);
    assert.equal(run.changes[0].blockId, "block-1");
    e.action(run.id, "accept", run.changes[0].id);
    assert.equal(e.getRun().status, "ready");
    assert.match(readFileSync(f.file, "utf8"), /A clearer first/);
    assert.doesNotMatch(readFileSync(f.file, "utf8"), /A clearer second/);
    const resumed = new EditorSession(f.file, f.root, f.state);
    run = resumed.getRun();
    assert.equal(run.changes[0].status, "accepted");
    assert.equal(run.changes[1].blockId, "block-2");
    resumed.action(run.id, "reject", run.changes[1].id);
    assert.equal(resumed.getRun().status, "reviewed");
    assert.equal(
      readFileSync(f.file, "utf8"),
      before.replace("First paragraph.", "A clearer first paragraph."),
    );
    assert.deepEqual(resumed.getConversation().messages.at(-1).review, {
      accepted: 1,
      rejected: 1,
      pending: 0,
    });
    assert.throws(() => resumed.action(run.id, "accept", run.changes[1].id), {
      status: 409,
    });
    let handoff;
    const next = new EditorSession(f.file, f.root, f.state, async (input) => {
      handoff = input.prompt;
      return { summary: "Continued", edits: [] };
    });
    next.start("claude", "Continue", next.snapshot().revision, "", {
      mode: "chat",
    });
    await settle();
    assert.match(
      handoff,
      /rejected: "Second paragraph\." → "A clearer second paragraph\."/,
    );
    next.close();
    resumed.close();
  } finally {
    f.cleanup();
  }
});
it("accept remaining excludes rejected changes and stale acceptance never overwrites newer text", async () => {
  const f = fixture(async () => response);
  try {
    const e = f.editor;
    e.start("codex", "Improve", e.snapshot().revision);
    await settle();
    const run = e.getRun();
    e.action(run.id, "reject", run.changes[0].id);
    writeFileSync(f.file, "New human text");
    assert.throws(() => e.action(run.id, "accept", run.changes[1].id), {
      status: 409,
    });
    assert.equal(e.getRun().changes[1].status, "pending");
    assert.equal(readFileSync(f.file, "utf8"), "New human text");
    writeFileSync(f.file, before);
    e.action(run.id, "accept");
    assert.equal(
      readFileSync(f.file, "utf8"),
      before.replace("Second paragraph.", "A clearer second paragraph."),
    );
  } finally {
    f.cleanup();
  }
});
it("source diff fallback handles insertions and repeated text by offsets", () => {
  const original = "one same\ntwo same\n",
    after = "one same\nnew line\ntwo changed\n";
  const changes = proposalChanges(original, after);
  assert.ok(changes.length);
  assert.equal(
    reviewedSource(
      original,
      changes.map((c) => ({ ...c, status: "accepted" })),
    ),
    after,
  );
  const markdown = "# Heading\n\nFirst text.\n\nSecond text.";
  const entries = proposalChanges(
    markdown,
    markdown.replace("First", "Better").replace("Second", "Last"),
  );
  assert.equal(
    reviewLocations(markdown, entries, "markdown").filter((c) => c.blockId)
      .length,
    entries.length,
  );
});
it("provider switches preserve conversation, resume each native session, and do not interrupt active turns", async () => {
  const inputs = [];
  let release;
  const f = fixture(async (input) => {
    inputs.push(input);
    input.onSession(input.provider + "-session");
    if (inputs.length === 1) await new Promise((r) => (release = r));
    return { summary: input.provider + " reply", edits: [] };
  });
  try {
    const e = f.editor;
    e.start("codex", "First question", e.snapshot().revision, "", {
      mode: "chat",
    });
    e.selectProvider("claude");
    assert.equal(e.getRun().status, "running");
    assert.equal(inputs[0].signal.aborted, false);
    release();
    await settle();
    assert.equal(e.getConversation().settings.provider, "claude");
    e.start("claude", "Continue this", e.snapshot().revision, "", {
      mode: "chat",
    });
    await settle();
    assert.equal(inputs[1].sessionId, undefined);
    assert.match(inputs[1].prompt, /codex reply/);
    e.selectProvider("codex");
    e.start("codex", "Continue again", e.snapshot().revision, "", {
      mode: "chat",
    });
    await settle();
    assert.equal(inputs[2].sessionId, "codex-session");
    assert.match(inputs[2].prompt, /claude reply/);
    assert.equal(e.getConversation().messages.length, 6);
    assert.equal(e.getConversation().messages[3].provider, "claude");
    e.close();
    const resumed = new EditorSession(f.file, f.root, f.state);
    assert.equal(resumed.getConversation().settings.provider, "codex");
    assert.equal(resumed.getConversation().messages.length, 6);
    resumed.close();
  } finally {
    f.cleanup();
  }
});

it("paragraph previews retain surrounding text and formatting while grouping independent suggestions", async () => {
  const f = fixture(async () => ({
    summary: "Two word edits",
    edits: [
      { oldText: "useful", newText: "helpful" },
      { oldText: "wordy", newText: "concise" },
    ],
  }));
  try {
    writeFileSync(
      f.file,
      "# Draft\n\nA **useful** editor keeps [links](https://example.com) and makes wordy prose clear.\n",
    );
    f.editor.start("codex", "Improve", f.editor.snapshot().revision);
    await settle();
    const run = f.editor.getRun();
    assert.equal(run.paragraphs.length, 1);
    assert.equal(run.paragraphs[0].changeIds.length, 2);
    assert.match(run.paragraphs[0].html, /<strong>helpful<\/strong>/);
    assert.match(
      run.paragraphs[0].html,
      /<a href="https:\/\/example.com">links<\/a>/,
    );
    assert.match(
      run.paragraphs[0].ops
        .filter((o) => o.op !== "delete")
        .map((o) => o.text)
        .join(""),
      /A helpful editor keeps links and makes concise prose clear/,
    );
    f.editor.action(run.id, "accept", run.changes[0].id);
    assert.equal(f.editor.getRun().paragraphs[0].changeIds.length, 1);
    f.editor.action(run.id, "reject", run.changes[1].id);
    assert.equal(f.editor.getRun().paragraphs.length, 0);
    assert.match(readFileSync(f.file, "utf8"), /\*\*helpful\*\*/);
    assert.match(readFileSync(f.file, "utf8"), /wordy prose/);
  } finally {
    f.cleanup();
  }
});
