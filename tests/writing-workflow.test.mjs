import assert from "node:assert/strict";
import { it } from "node:test";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  rmSync,
  chmodSync,
  symlinkSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  inlineBlocks,
  applyInlineEdits,
  insertAfterBlock,
} from "../dist/inline.js";
import {
  EditorSession,
  applyAgentEdits,
  renderEditorPreview,
} from "../dist/editor.js";
import { AgentRuntime } from "../dist/agent-runtime.js";
import {
  figureGuide,
  renderFigure,
  assembleGif,
  uploadMedia,
  validateFigureSpec,
  mediaReady,
  latexMedia,
} from "../dist/media.js";
const fixture = () => mkdtempSync(join(tmpdir(), "galley-workflow-"));
const settle = () => new Promise((r) => setImmediate(r));
it("inline edits preserve surrounding Markdown and HTML source", () => {
  const md =
    "---\ntitle: Kept\n---\n# Title\n\nParagraph with **bold**.\n\n```js\nconst a=1;\n```\n";
  const blocks = inlineBlocks(md, "markdown");
  assert.equal(blocks.length, 2);
  const edited = applyInlineEdits(md, "markdown", {
    [blocks[1].id]: "<p>Better <strong>words</strong>.</p>",
  });
  assert.equal(
    edited,
    md.replace("Paragraph with **bold**.", "Better **words**."),
  );
  assert.match(
    renderEditorPreview(md, "markdown", true),
    /data-galley-block="block-1"/,
  );
  const html =
    '<html><head><script>keep()</script></head><body><p class="custom">Old <em>text</em></p></body></html>';
  assert.equal(
    applyInlineEdits(html, "html", {
      "block-0": "New <b>text</b><script>bad()</script>",
    }),
    html.replace("Old <em>text</em>", "New <b>text</b>"),
  );
  assert.match(
    insertAfterBlock(html, "html", "block-0", "<figure>image</figure>"),
    /<\/p>\s*<figure>image<\/figure>\s*<\/body>/,
  );
  assert.throws(() => applyInlineEdits(md, "markdown", { missing: "oops" }));
});
it("exact patches reject ambiguity and overlaps", () => {
  assert.equal(
    applyAgentEdits("First. Second.", [
      { oldText: "Second.", newText: "Last." },
    ]),
    "First. Last.",
  );
  assert.throws(() =>
    applyAgentEdits("same same", [{ oldText: "same", newText: "x" }]),
  );
  assert.throws(() =>
    applyAgentEdits("abcdef", [
      { oldText: "abc", newText: "x" },
      { oldText: "bcd", newText: "y" },
    ]),
  );
});
it("one file conversation survives restart with provider session and preferences", async () => {
  const root = fixture(),
    file = join(root, "post.md");
  writeFileSync(file, "# Draft\n");
  try {
    const a = new EditorSession(
      file,
      root,
      join(root, ".galley"),
      async (input) => {
        input.onSession("session-123");
        input.onText('{"summary":"Streaming');
        return { summary: "First answer", edits: [], figureSpec: "" };
      },
    );
    let streamed = false;
    a.subscribe(() => {
      if (a.getRun()?.progress === "Streaming") streamed = true;
    });
    a.start("codex", "Explain", a.snapshot().revision, "", {
      mode: "chat",
      model: "chosen",
      effort: "high",
    });
    await settle();
    assert.equal(a.getRun().status, "done");
    assert.ok(streamed);
    a.close();
    const b = new EditorSession(
      file,
      root,
      join(root, ".galley"),
      async (input) => {
        assert.equal(input.sessionId, "session-123");
        assert.match(input.prompt, /First answer/);
        return { summary: "Second answer", edits: [] };
      },
    );
    assert.equal(b.getConversation().messages.length, 2);
    assert.equal(b.getConversation().settings.model, "chosen");
    b.start("codex", "Follow up", b.snapshot().revision, "", { mode: "chat" });
    await settle();
    assert.equal(b.getConversation().messages.length, 4);
    b.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
it("warm Codex RPC and resumed Claude CLI use structured responses", async () => {
  const root = fixture(),
    oldPath = process.env.PATH;
  let runtime;
  try {
    const script = `#!${process.execPath}
 const fs=require('node:fs'),rl=require('node:readline');const args=process.argv.slice(2);
 const output={summary:'Public answer',edits:[],figureSpec:''};const send=o=>process.stdout.write(JSON.stringify(o)+'\\n');
 if(args[0]==='app-server'){
  rl.createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);if(!m.id)return;
   if(m.method==='initialize')send({id:m.id,result:{}});
   else if(m.method==='model/list')send({id:m.id,result:{data:[{model:'test-model',displayName:'Test',supportedReasoningEfforts:[{reasoningEffort:'low'}]}]}});
   else if(m.method==='thread/start'||m.method==='thread/resume')send({id:m.id,result:{thread:{id:'thread-1'}}});
   else if(m.method==='turn/start'){if(m.params.outputSchema.required[0]!=='summary')process.exit(3);send({id:m.id,result:{turn:{id:'turn-1'}}});send({method:'item/agentMessage/delta',params:{threadId:'thread-1',delta:JSON.stringify(output)}});send({method:'turn/completed',params:{threadId:'thread-1',turn:{status:'completed'}}});}
  });
 }else{
  if(!args.includes('--safe-mode')||args[args.indexOf('--tools')+1]!==''||args[args.indexOf('--resume')+1]!=='claude-session')process.exit(4);
  process.stdin.resume();process.stdin.on('end',()=>{send({type:'system',session_id:'claude-session'});send({type:'result',structured_output:output,is_error:false});});
 }`;
    for (const name of ["codex", "claude"]) {
      writeFileSync(join(root, name), script);
      chmodSync(join(root, name), 0o755);
    }
    process.env.PATH = root + ":" + oldPath;
    runtime = new AgentRuntime(root);
    assert.equal((await runtime.models())[0].id, "test-model");
    let session, progress;
    const input = {
      provider: "codex",
      prompt: "Test",
      signal: new AbortController().signal,
      onSession: (id) => (session = id),
      onText: (text) => (progress = text),
    };
    assert.equal((await runtime.run(input)).summary, "Public answer");
    assert.equal(session, "thread-1");
    assert.match(progress, /Public answer/);
    assert.equal(
      (await runtime.run({ ...input, sessionId: session })).summary,
      "Public answer",
    );
    assert.equal(
      (
        await runtime.run({
          ...input,
          provider: "claude",
          sessionId: "claude-session",
        })
      ).summary,
      "Public answer",
    );
  } finally {
    runtime?.close();
    process.env.PATH = oldPath;
    rmSync(root, { recursive: true, force: true });
  }
});
it(
  "Figkit renders PNGs and native animations and assembles GIFs; media stays inside the article",
  { skip: !mediaReady() },
  async () => {
    const root = fixture();
    try {
      const guide = JSON.parse(await figureGuide()),
        spec = guide.bar.example;
      const assets = await renderFigure(root, spec);
      assert.equal(assets.length, 1);
      assert.equal(
        readFileSync(join(root, assets[0].path)).subarray(1, 4).toString(),
        "PNG",
      );
      const copied = uploadMedia(
        root,
        "../../copy.png",
        readFileSync(join(root, assets[0].path)).toString("base64"),
      );
      assert.match(copied.path, /^assets\/galley\/copy-/);
      const gif = await assembleGif(root, [assets[0].path, copied.path], 200);
      assert.match(
        readFileSync(join(root, gif[0].path)).subarray(0, 6).toString(),
        /^GIF8/,
      );
      const poster = await latexMedia(root, gif[0].path);
      assert.equal(poster.kind, "png");
      assert.equal(
        readFileSync(join(root, poster.path)).subarray(1, 4).toString(),
        "PNG",
      );
      await assert.rejects(() => latexMedia(root, "../../outside.gif"));
      const animated = await renderFigure(root, { frames: [spec, spec] });
      assert.equal(animated[0].kind, "gif");
      const native = structuredClone(guide.animation.example);
      native.animation.duration = [100, 200, 700];
      native.animation.loop = null;
      native.animation.background = null;
      native.animation.size = [480, 320];
      const rendered = await renderFigure(root, native);
      assert.equal(rendered.length, 1);
      assert.equal(rendered[0].kind, "gif");
      const metadata = JSON.parse(execFileSync(
        process.env.GALLEY_FIGKIT_PYTHON || join(process.cwd(), ".galley-tools", "figkit", process.platform === "win32" ? "Scripts/python.exe" : "bin/python"),
        ["-c", "import json,sys; from PIL import Image,ImageSequence; im=Image.open(sys.argv[1]); print(json.dumps({'size': im.size, 'frames': im.n_frames, 'loop': im.info.get('loop'), 'transparent': 'transparency' in im.info, 'durations': [f.info['duration'] for f in ImageSequence.Iterator(im)]}))", join(root, rendered[0].path)],
        { encoding: "utf8" },
      ));
      assert.deepEqual(metadata, { size: [480, 320], frames: 3, loop: null, transparent: true, durations: [100, 200, 700] });
      await assert.rejects(() => renderFigure(root, {
        ...native, animation: { ...native.animation, fps: 5 },
      }), /either fps or duration/);
      assert.throws(() =>
        validateFigureSpec({ ...spec, plugins: ["untrusted.py"] }),
      );
      assert.throws(() =>
        uploadMedia(
          root,
          "bad.png",
          Buffer.from("<script>").toString("base64"),
        ),
      );
      await assert.rejects(() =>
        assembleGif(root, ["../../outside.png", copied.path], 200),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it("native animation overrides retain data while enforcing media limits", () => {
  const base = {
    data: { scores: [1, 2], labels: ["A", "B"] },
    panels: [{ type: "bar", params: { values: { $ref: "scores" } } }],
    animation: { fps: 5, frames: [{}, { data: { scores: [3, 5] } }, {}] },
  };
  const normalized = validateFigureSpec(base);
  assert.deepEqual(normalized.animation.frames.map(f => f.data.scores), [[1, 2], [3, 5], [1, 2]]);
  assert.deepEqual(normalized.animation.frames[1].data.labels, ["A", "B"]);
  assert.equal(normalized.animation.fps, 5);
  assert.deepEqual(base.animation.frames[0], {});
  for (const override of [
    { plugins: ["unsafe.py"] },
    { data: { scores: { $file: "outside.json" } } },
    { figure: { size: [100, 100] } },
    { animation: { frames: [{}] } },
    { output: { formats: ["pdf"] } },
    JSON.parse('{"__proto__":{"polluted":true}}'),
  ]) assert.throws(() => validateFigureSpec({ ...base, animation: { frames: [override] } }));
  for (const animation of [null, { frames: [] }, { frames: Array(17).fill({}) }, { frames: [{}], size: [100000, 100000] }])
    assert.throws(() => validateFigureSpec({ ...base, animation }));
});
