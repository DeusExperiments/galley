import assert from "node:assert/strict";
import { it } from "node:test";
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  chmodSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntime } from "../dist/agent-runtime.js";
import { renderChatMarkdown } from "../dist/chat.js";
it("recovers writer conflicts, serializes cancellation, and never retries accepted inference failures", async () => {
  const root = mkdtempSync(join(tmpdir(), "galley-recovery-")),
    oldPath = process.env.PATH;
  let runtime;
  try {
    const script = `#!${process.execPath}
 const fs=require('node:fs'),rl=require('node:readline');let active=false,n=0;const send=o=>process.stdout.write(JSON.stringify(o)+'\\n');
 rl.createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);if(!m.id)return;fs.appendFileSync('calls.jsonl',JSON.stringify(m)+'\\n');const p=m.params||{};const reply=result=>send({id:m.id,result});const fail=message=>send({id:m.id,error:{message}});
 if(m.method==='initialize')reply({});
 else if(m.method==='thread/resume'){if(p.threadId==='locked')fail('thread locked already has an active writer');else reply({thread:{id:p.threadId}});}
 else if(m.method==='thread/fork')reply({thread:{id:'forked'}});
 else if(m.method==='thread/start')reply({thread:{id:'fresh'}});
 else if(m.method==='turn/start'){
  if(p.threadId==='locked-start')return fail('thread locked-start already has an active writer');
  if(active)return fail('unexpected overlapping turn');active=true;const turn='turn-'+(++n),threadId=p.threadId,prompt=p.input[0].text;
  reply({turn:{id:turn}});send({method:'turn/started',params:{threadId,turn:{id:turn}}});
  if(prompt==='hold'){global.current={threadId,turn};return;}
  setTimeout(()=>{active=false;if(prompt==='fail'){send({method:'turn/completed',params:{threadId,turn:{id:turn,status:'failed',error:{message:'Provider quota exhausted'}}}});return;}
  send({method:'item/agentMessage/delta',params:{threadId,turnId:turn,delta:JSON.stringify({summary:prompt,edits:[],figureSpec:''})}});send({method:'turn/completed',params:{threadId,turn:{id:turn,status:'completed'}}});},20);
 }
 else if(m.method==='turn/interrupt'){reply({});setTimeout(()=>{active=false;send({method:'turn/completed',params:{threadId:p.threadId,turn:{id:p.turnId,status:'interrupted'}}});},80);}
 });`;
    writeFileSync(join(root, "codex"), script);
    chmodSync(join(root, "codex"), 0o755);
    process.env.PATH = root + ":" + oldPath;
    runtime = new AgentRuntime(root);
    const base = {
      provider: "codex",
      prompt: "Recovered",
      signal: new AbortController().signal,
    };
    let session, status;
    const first = await runtime.run({
      ...base,
      sessionId: "locked",
      onSession: (id) => (session = id),
      onStatus: (text) => (status = text),
    });
    assert.equal(first.summary, "Recovered");
    assert.equal(session, "forked");
    const second = await runtime.run({ ...base, sessionId: "locked-start" });
    assert.equal(second.sessionId, "forked");
    const controller = new AbortController();
    let started;
    const ready = new Promise((r) => (started = r));
    const held = runtime.run({
      ...base,
      prompt: "hold",
      sessionId: "forked",
      signal: controller.signal,
      onStatus: (s) => {
        if (s === "Waiting for Codex") started();
      },
    });
    const stopped = assert.rejects(held, /Cancelled/);
    await ready;
    controller.abort();
    const next = runtime.run({
      ...base,
      prompt: "After stopping",
      sessionId: "forked",
    });
    await stopped;
    assert.equal((await next).summary, "After stopping");
    await assert.rejects(
      () => runtime.run({ ...base, prompt: "fail", sessionId: "forked" }),
      /quota/,
    );
    const calls = readFileSync(join(root, "calls.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map(JSON.parse);
    assert.equal(calls.filter((c) => c.method === "thread/fork").length, 2);
    assert.equal(
      calls.filter(
        (c) => c.method === "turn/start" && c.params.input[0].text === "fail",
      ).length,
      1,
    );
    assert.equal(
      calls.filter((c) => c.method === "turn/interrupt").length >= 1,
      true,
    );
  } finally {
    runtime?.close();
    process.env.PATH = oldPath;
    rmSync(root, { recursive: true, force: true });
  }
});
it("chat Markdown preserves formatting and removes active content and unsafe links", () => {
  const html = renderChatMarkdown(
    '## Result\n\n**Clearer** prose and [source](https://example.com).\n\n```js\nconst x = 1;\n```\n\n<script>alert(1)</script><img src="https://tracker.test" onerror="bad()"><a href="javascript:bad()" onclick="bad()">bad link</a><svg onload="bad()"></svg>',
  );
  assert.match(html, /<h2>Result/);
  assert.match(html, /<strong>Clearer/);
  assert.match(html, /<pre><code>/);
  assert.match(html, /rel="noopener noreferrer"/);
  assert.doesNotMatch(
    html,
    /<script|<img|<svg|onclick|javascript:|tracker.test/,
  );
});
