import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { detectTexEngine, findProposal, loadAnnotations, parseSyncTexFile, resolveStatePaths, saveAnnotations, startServer } from "../dist/index.js";
import { decideProposal, submitProposal } from "../dist/proposals.js";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

async function review(t, file = "index.html", state = "../private review") {
  const base = mkdtempSync(join(tmpdir(), "galley-proposals-"));
  const dir = join(base, "article");
  const source = join(dir, file);
  mkdirSync(dir);
  writeFileSync(source, file.endsWith(".tex")
    ? "\\pdfcompresslevel=0\n\\documentclass{article}\n\\begin{document}\n\\ttfamily Alpha\n\\end{document}\n"
    : file.endsWith(".pdf") ? "%PDF-1.4\n%%EOF" : "<main><p>Alpha</p></main>");
  const paths = resolveStatePaths(dir, state, file, true);
  saveAnnotations(paths, [{ id: "one", note: "Replace Alpha" }, { id: "two", note: "Check later" }]);
  const run = (cmd, target, ...args) => execFileSync(process.execPath, [CLI, cmd, target, ...args, "--state-dir", paths.stateDir],
    { encoding: "utf8", stdio: "pipe" });
  const cli = (cmd, ...args) => run(cmd, dir, ...args);
  const propose = (overrides, target = dir) => {
    const input = join(base, "change.json");
    writeFileSync(input, JSON.stringify({
      title: "Change name", file, original: "Alpha", replacement: "Beta", annotationIds: ["one"], ...overrides,
    }));
    run("propose", target, input);
  };
  let server;
  async function restart(options) {
    await server?.close();
    server = await startServer({
      articleDir: dir, stateDir: paths.stateDir, port: 0, quiet: true, watchExternal: false, texEngine: "pdflatex",
      ...options,
    });
  }
  t.after(async () => {
    await server?.close();
    rmSync(base, { recursive: true, force: true });
  });
  await restart();
  const request = (path, options) => fetch(server.url + path, options);
  const get = (path = "", options) => request("api/proposals" + path, options);
  const list = async () => (await (await get()).json()).proposals;
  async function act(id, action, comment, reviewHash) {
    reviewHash ??= (await list()).find(p => p.id === id).reviewHash;
    return get("", {
      method: "POST", headers: { "Content-Type": "application/json", Origin: new URL(server.url).origin },
      body: JSON.stringify({ id, action, comment, reviewHash }),
    });
  }
  return { dir, paths, source, request, get, list, act, propose, cli, run, restart, notes: () => loadAnnotations(paths) };
}

describe("Galley proposals", () => {
  it("keeps HTML previews private and persists comments and decisions across restarts", async (t) => {
    const { dir, source, get, list, act, propose, cli, restart, notes } = await review(t);
    const markdown = join(dir, "index.md");
    writeFileSync(markdown, "Author heading\n\nAlpha\n");
    propose();
    const [{ id, status }] = await list();
    assert.equal(status, "pending");
    const blocked = await get("", {
      method: "POST", headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
      body: JSON.stringify({ id, action: "approve-and-apply" }),
    });
    assert.equal(blocked.status, 403);
    assert.match(await (await get(`/${id}/preview?original=1`)).text(), /<p>Alpha<\/p>/);
    assert.match(await (await get(`/${id}/preview`)).text(), /<p>Beta<\/p>/);
    const { ops } = await (await get(`/${id}/diff`)).json();
    assert.deepEqual(ops.filter(o => o.op !== "insert").map(o => o.text).join(""), "Alpha");
    assert.deepEqual(ops.filter(o => o.op !== "delete").map(o => o.text).join(""), "Beta");
    assert.ok((await act(id, "comment", "Keep the heading")).ok);
    assert.match(cli("feedback"), /Keep the heading/);
    await restart();
    assert.deepEqual((await list())[0].comments, ["Keep the heading"]);
    assert.equal(readFileSync(source, "utf8"), "<main><p>Alpha</p></main>");
    assert.ok(notes().every(note => !note.resolved));
    assert.ok((await act(id, "approve-and-apply")).ok);
    await restart();
    assert.equal((await list())[0].status, "accepted");
    assert.equal(readFileSync(source, "utf8"), "<main><p>Beta</p></main>");
    assert.equal(readFileSync(markdown, "utf8"), "Author heading\n\nBeta\n");
    assert.deepEqual(notes().filter(note => note.resolved).map(note => note.id), ["one"]);
    assert.doesNotMatch(cli("feedback"), /Keep the heading/);
    assert.match(cli("feedback", "--all"), /Keep the heading/);
  });

  it("uses only the configured revision executable and preserves the previous version", async (t) => {
    if (process.platform !== "linux") return t.skip("Requires the Linux stub executable");
    const { paths, source, get, list, act, propose, restart, notes } = await review(t);
    propose();
    const stub = join(paths.stateDir, "local-editor");
    writeFileSync(stub, `#!/bin/sh
set -e
IFS= read -r input
printf '%s' "$input" > "$0.request"
cat "$0.response"
`, { mode: 0o700 });
    const respond = original => writeFileSync(stub + ".response", JSON.stringify({
      file: "wrong.tex", previousId: "ignore", status: "approved",
      summary: "Rename", edits: [{ original, replacement: "Gamma" }],
    }));
    const { canRevise, proposals: [{ id }] } = await (await get()).json();
    assert.equal(canRevise, false);
    assert.ok((await act(id, "comment", "Use a different name")).ok);
    assert.equal((await act(id, "revise")).ok, false);
    assert.equal(existsSync(stub + ".request"), false);
    await restart({ agent: stub });
    const info = await (await get()).json();
    assert.equal(info.canRevise, true);
    assert.equal(info.agentName, "local-editor");
    const blocked = await get("", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, action: "revise" }),
    });
    assert.equal(blocked.status, 403);
    respond("No match");
    assert.equal((await act(id, "revise")).ok, false);
    assert.deepEqual((await list()).map(p => p.status), ["pending"]);
    const prompt = readFileSync(stub + ".request", "utf8");
    const input = JSON.parse(prompt);
    assert.equal(input.passage, "Beta");
    assert.deepEqual(input.comments, ["Use a different name"]);
    assert.deepEqual(input.notes, [{ note: "Replace Alpha" }]);
    assert.doesNotMatch(prompt, /Check later/);
    respond("Beta");
    const result = await (await act(id, "revise")).json();
    assert.equal(result.ok, true);
    const versions = await list();
    const previous = versions.find(p => p.id === id);
    const revision = versions.find(p => p.id === result.id);
    assert.equal(previous.status, "superseded");
    assert.deepEqual(previous.comments, ["Use a different name"]);
    assert.equal(revision.previousId, id);
    assert.equal(revision.file, "index.html");
    assert.equal(revision.status, "pending");
    assert.equal(revision.replacement, "Gamma");
    assert.deepEqual(revision.comments, []);
    assert.deepEqual(revision.annotationIds, ["one"]);
    assert.equal((await act(id, "approve-and-apply")).ok, false);
    writeFileSync(stub + ".request", "");
    assert.equal((await act(revision.id, "revise")).ok, false);
    assert.equal(readFileSync(stub + ".request", "utf8"), "");
    assert.ok((await act(revision.id, "approve")).ok);
    assert.ok((await act(revision.id, "apply")).ok);
    assert.equal(readFileSync(stub + ".request", "utf8"), "");
    assert.equal(readFileSync(source, "utf8"), "<main><p>Gamma</p></main>");
    assert.ok(notes().find(n => n.id === "one").resolved);
  });

  it("rejects a delayed revision after a new comment, including a reply missing its review hash", async t => {
    const { propose, list, act, cli } = await review(t);
    propose();
    const [{ id }] = await list();
    const { reviewHash } = await (await act(id, "comment", "Rename")).json();
    assert.ok(cli("feedback").includes(reviewHash));
    assert.ok((await act(id, "comment", "Keep the title")).ok);
    const reply = { previousId: id, summary: "Rename", edits: [{ original: "Beta", replacement: "Gamma" }] };
    assert.throws(() => propose({ ...reply, reviewHash }), /Review changed/);
    assert.throws(() => propose(reply), /reviewHash/);
    assert.equal((await act(id, "approve", undefined, reviewHash)).status, 409);
    const [current] = await list();
    assert.equal(current.comments.length, 2);
    propose({ ...reply, reviewHash: current.reviewHash });
    assert.equal((await list()).length, 2);
  });

  it("never claims another project's unassigned review when a proposal fails", async t => {
    const base = mkdtempSync(join(tmpdir(), "galley-unassigned-"));
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const [a, b, state] = ["first", "second", "reviews"].map(name => join(base, name));
    for (const dir of [a, b]) {
      mkdirSync(dir);
      writeFileSync(join(dir, "index.html"), "<main><p>Alpha</p></main>");
    }
    const marker = join(state, ".galley-document");
    const input = join(base, "change.json");
    writeFileSync(input, "{}");
    const cli = (...args) => execFileSync(process.execPath, [CLI, ...args, "--state-dir", state], { stdio: "pipe" });
    assert.throws(() => cli("propose", b, input), /Invalid proposal/);
    assert.ok(!existsSync(marker));
    const legacy = resolveStatePaths(a, state);
    saveAnnotations(legacy, [{ id: "private" }]);
    writeFileSync(legacy.draftJson, JSON.stringify({ blocks: { "orig-1": { paragraphs: ["Private draft"] } } }));
    assert.throws(() => cli("propose", b, input), /--adopt-review/);
    assert.throws(() => cli("bake", b), /--adopt-review/);
    await assert.rejects(startServer({ articleDir: b, stateDir: state, port: 0 }), /--adopt-review/);
    assert.ok(!existsSync(marker));
    const studio = await startServer({ articleDir: a, stateDir: state, port: 0, quiet: true, adoptReview: true });
    await studio.close();
    assert.match(cli("feedback", a).toString(), /private/);
    cli("bake", b);
    assert.equal(readFileSync(join(b, "dist/index.md"), "utf8"), "Alpha\n");
  });

  it("keeps local reviews after a directory move, but requires fresh approval", async t => {
    const { dir, paths, source, list, propose, act, restart } = await review(t, "index.html", ".galley");
    writeFileSync(source, "<main><p>Alpha</p><p>Second</p></main>");
    writeFileSync(paths.draftJson, JSON.stringify({ blocks: { "orig-2": { paragraphs: ["Author's edit"] } } }));
    const paper = resolveStatePaths(dir, ".galley", "paper.pdf", true);
    saveAnnotations(paper, [{ id: "separate" }]);
    propose();
    const [{ id }] = await list();
    assert.ok((await act(id, "approve")).ok);
    const moved = join(dir, "../renamed");
    fs.renameSync(dir, moved);
    const cli = (cmd, ...args) => execFileSync(process.execPath, [CLI, cmd, moved, ...args], { stdio: "pipe" });
    assert.match(cli("feedback").toString(), /Replace Alpha/);
    assert.deepEqual(loadAnnotations(resolveStatePaths(moved, ".galley", "paper.tex")), [{ id: "separate" }]);
    cli("bake");
    assert.match(readFileSync(join(moved, "dist/index.md"), "utf8"), /Author's edit/);
    assert.throws(() => cli("apply", id), /source changed/);
    await restart({ articleDir: moved, stateDir: ".galley" });
    assert.equal((await list())[0].stale, true);
    assert.ok((await act(id, "unapprove")).ok);
    assert.ok((await act(id, "approve")).ok);
    cli("apply", id);
    assert.match(readFileSync(join(moved, "index.html"), "utf8"), /Beta/);
  });

  it("checks the reviewed bytes again after taking the pre-Apply history snapshot", async t => {
    const { source, dir, list, act, propose, notes } = await review(t);
    const context = join(dir, "context.md");
    const moved = "<main><p>A Tuesday. B Friday.</p></main>";
    writeFileSync(context, "Another tracked file");
    writeFileSync(source, "<main><p>A Friday. B Tuesday.</p></main>");
    propose({ original: "Friday", replacement: "Monday" });
    const [{ id, reviewHash }] = await list();
    const read = fs.readFileSync;
    const mock = t.mock.method(fs, "readFileSync", (file, ...args) => {
      if (file === context) writeFileSync(source, moved);
      return read(file, ...args);
    });
    syncBuiltinESMExports();
    try {
      assert.equal((await act(id, "approve-and-apply", undefined, reviewHash)).status, 409);
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(readFileSync(source, "utf8"), moved);
    assert.equal((await list())[0].status, "pending");
    assert.ok(notes().every(n => !n.resolved));
  });

  it("invalidates approval when a saved HTML draft changes the preview context", async t => {
    const { source, paths, list, act, get, propose, notes, cli } = await review(t);
    const html = "<main><h1>Alice</h1><p>Friday</p></main>";
    writeFileSync(source, html);
    propose({ original: "Friday", replacement: "Monday" });
    const [{ id, reviewHash }] = await list();
    assert.match(await (await get(`/${id}/preview`)).text(), /Alice.*Monday/);
    const draft = title => writeFileSync(paths.draftJson, JSON.stringify({ meta: { title, originalTitle: "Alice" } }));
    draft("Bob");
    assert.equal((await act(id, "approve-and-apply", undefined, reviewHash)).status, 409);
    assert.match(await (await get(`/${id}/preview`)).text(), /Bob.*Monday/);
    assert.ok((await act(id, "approve")).ok);
    draft("Carol");
    assert.equal((await list())[0].stale, true);
    assert.throws(() => cli("apply", id), /source changed/);
    assert.equal(readFileSync(source, "utf8"), html);
    assert.ok(notes().every(a => !a.resolved));
    draft("Bob");
    assert.ok((await act(id, "apply")).ok);
  });

  it("rebuilds on reopen after an included chapter changed outside the studio", async t => {
    if (detectTexEngine("pdflatex") !== "pdflatex") return t.skip("Requires pdflatex");
    const { source, dir, restart, request } = await review(t, "main.tex");
    const chapter = join(dir, "chapter.tex");
    writeFileSync(source, readFileSync(source, "utf8").replace("Alpha", "\\input{chapter}"));
    writeFileSync(chapter, "Before");
    execFileSync("pdflatex", ["-recorder", "main.tex"], { cwd: dir, stdio: "pipe" });
    writeFileSync(chapter, "After");
    await restart();
    const pdf = await request("__galley/document.pdf");
    assert.ok(Buffer.from(await pdf.arrayBuffer()).includes("After"));
  });

  it("guards included sources without a current TeX recorder, including newly added inputs", async t => {
    if (detectTexEngine("pdflatex") !== "pdflatex") return t.skip("Requires pdflatex");
    const { source, dir, list, act, get, propose, notes, cli } = await review(t, "main.tex");
    const who = join(dir, "who.tex");
    const when = join(dir, "when.tex");
    writeFileSync(source, readFileSync(source, "utf8").replace("Alpha", "\\input{who} \\input{when}"));
    writeFileSync(who, "Alice");
    writeFileSync(when, "Friday");
    execFileSync("pdflatex", ["main.tex"], { cwd: dir, stdio: "pipe" });
    fs.rmSync(join(dir, "main.synctex.gz"), { force: true });
    assert.equal(existsSync(join(dir, "main.fls")), false);
    propose({ file: "when.tex", original: "Friday", replacement: "Monday" });
    const [{ id, reviewHash }] = await list();
    assert.ok((await get(`/${id}/preview`)).ok);
    writeFileSync(who, "Bob");
    assert.equal((await act(id, "approve", undefined, reviewHash)).status, 409);
    writeFileSync(who, "Alice");
    writeFileSync(join(dir, "main.fls"), "INPUT ./main.tex\nINPUT ./when.tex\n");
    assert.ok((await act(id, "approve")).ok);
    writeFileSync(who, "Bob");
    assert.equal((await list())[0].stale, true);
    assert.throws(() => cli("apply", id, "--engine", "pdflatex"), /source changed/);
    assert.equal(readFileSync(when, "utf8"), "Friday");
    assert.ok(notes().every(a => !a.resolved));
  });

  it("refuses a preview with a shared manuscript outside the reviewed directory", async t => {
    if (detectTexEngine("pdflatex") !== "pdflatex") return t.skip("Requires pdflatex");
    const { source, dir, list, act, get, propose, notes } = await review(t, "main.tex");
    const shared = join(dir, "../shared.tex");
    writeFileSync(shared, "Alice");
    const original = readFileSync(source, "utf8").replace("Alpha", "\\input{" + shared.replaceAll("\\", "/") + "} on Friday.");
    writeFileSync(source, original);
    propose({ original: "Friday", replacement: "Monday" });
    const [{ id }] = await list();
    assert.match(await (await get(`/${id}/preview`)).text(), /external input shared\.tex/);
    writeFileSync(shared, "Bob");
    assert.equal((await act(id, "approve")).status, 409);
    assert.equal((await act(id, "approve-and-apply")).status, 409);
    assert.equal((await list())[0].status, "pending");
    assert.equal(readFileSync(source, "utf8"), original);
    assert.ok(notes().every(a => !a.resolved));
  });

  it("binds TeX review and approval to the compiler, leaving copied revisions portable", async t => {
    if (detectTexEngine("pdflatex") !== "pdflatex" || detectTexEngine("lualatex") !== "lualatex") {
      return t.skip("Requires pdflatex and lualatex");
    }
    const { source, list, act, restart, propose, notes, cli } = await review(t, "main.tex");
    propose();
    const [{ id }] = await list();
    const { reviewHash, revisionHash } = await (await act(id, "comment", "Try Gamma")).json();
    assert.ok(cli("feedback").includes(revisionHash));
    await restart({ texEngine: "lualatex" });
    assert.equal((await act(id, "approve", undefined, reviewHash)).status, 409);
    propose({ previousId: id, reviewHash: revisionHash, summary: "Revised", edits: [{ original: "Beta", replacement: "Gamma" }] });
    await restart();
    const revised = (await list()).find(p => p.previousId === id);
    assert.ok((await act(revised.id, "approve")).ok);
    await restart({ texEngine: "lualatex" });
    assert.equal((await list()).find(p => p.id === revised.id).stale, true);
    assert.throws(() => cli("apply", revised.id, "--engine", "lualatex"), /compiler/);
    assert.match(readFileSync(source, "utf8"), /Alpha/);
    assert.ok(notes().every(a => !a.resolved));
    cli("apply", revised.id, "--engine", "pdflatex");
    assert.match(readFileSync(source, "utf8"), /Gamma/);
  });

  it("discloses queued edits in a different chapter and invalidates an earlier preview", async t => {
    if (detectTexEngine("pdflatex") !== "pdflatex") return t.skip("Requires pdflatex");
    const { source, paths, dir, list, act, get, propose } = await review(t, "main.tex");
    writeFileSync(source, readFileSync(source, "utf8").replace("Alpha", "\\input{chapter} on Friday."));
    writeFileSync(join(dir, "chapter.tex"), "Alice");
    propose({ original: "Friday", replacement: "Monday" });
    const [{ id, reviewHash }] = await list();
    const patch = { id: "edit", file: "chapter.tex", startLine: 1, endLine: 1, original: "Alice", replacement: "Bob" };
    writeFileSync(paths.draftJson, JSON.stringify({ texPatches: [patch] }));
    assert.deepEqual((await list())[0].queued, ["chapter.tex"]);
    assert.equal((await act(id, "approve", undefined, reviewHash)).status, 409);
    assert.ok((await get(`/${id}/preview`)).ok);
    assert.ok((await act(id, "approve")).ok);
    writeFileSync(paths.draftJson, "{}");
    assert.equal((await list())[0].stale, true);
  });

  it("invalidates a chapter approval when the parent or a recorded sibling changes", async t => {
    if (detectTexEngine("pdflatex") !== "pdflatex") return t.skip("Requires pdflatex");
    const { source, dir, list, act, propose, notes, cli } = await review(t, "main.tex");
    const entry = readFileSync(source, "utf8").replace("Alpha", "Alice \\input{verb} \\input{when}");
    const verb = join(dir, "verb.tex");
    const when = join(dir, "when.tex");
    writeFileSync(source, entry);
    writeFileSync(verb, "departs");
    writeFileSync(when, "Friday");
    execFileSync("pdflatex", ["-synctex=1", "main.tex"], { cwd: dir, stdio: "pipe" });
    propose({ file: "when.tex", original: "Friday", replacement: "Monday" });
    const [{ id, reviewHash }] = await list();
    assert.ok((await act(id, "approve")).ok);
    writeFileSync(source, entry.replace("Alice", "Bob"));
    assert.equal((await list())[0].stale, true);
    assert.throws(() => cli("apply", id), /source changed/);
    writeFileSync(source, entry);
    assert.equal((await list())[0].stale, false);
    writeFileSync(verb, "returns");
    assert.equal((await list())[0].stale, true);
    assert.equal((await act(id, "apply")).status, 409);
    assert.ok((await act(id, "unapprove")).ok);
    assert.equal((await act(id, "approve-and-apply", undefined, reviewHash)).status, 409);
    assert.equal(readFileSync(when, "utf8"), "Friday");
    assert.ok(notes().every(n => !n.resolved));
  });

  it("syncs disclosure text and refuses visible edits omitted from Markdown", async t => {
    const { source, dir, list, act, propose, notes } = await review(t);
    const md = join(dir, "index.md");
    const html = "<main><details><summary>Title</summary><p>Alpha</p></details></main>";
    writeFileSync(source, html);
    writeFileSync(md, "Title\n\nAlpha\n");
    propose();
    const [{ id }] = await list();
    writeFileSync(source, "<main><custom-box>Alpha</custom-box></main>");
    assert.match(await (await act(id, "approve-and-apply")).text(), /missing from the Markdown/);
    assert.equal(readFileSync(md, "utf8"), "Title\n\nAlpha\n");
    assert.ok(notes().every(n => !n.resolved));
    writeFileSync(source, html);
    assert.ok((await act(id, "approve-and-apply")).ok);
    assert.equal(readFileSync(md, "utf8"), "Title\n\nBeta\n");
  });

  it("binds an approval to its project even with identical files and a shared state directory", async t => {
    const { dir, paths, source, propose, list, act, run, notes } = await review(t);
    const other = join(dir, "../other");
    mkdirSync(other);
    const before = readFileSync(source);
    writeFileSync(join(other, "index.html"), before);
    propose();
    const [{ id }] = await list();
    assert.ok((await act(id, "approve")).ok);
    assert.throws(() => run("apply", other, id));
    const wrong = { rootDir: other, paths, texEntry: null, canApply: true };
    await assert.rejects(decideProposal(wrong, findProposal(paths, id), "apply"));
    assert.deepEqual(readFileSync(join(other, "index.html")), before);
    assert.equal((await list())[0].status, "approved");
    assert.ok(notes().every(note => !note.resolved));
  });

  for (const file of ["index.html", "main.tex"]) {
    it(`requires a fresh review when a unique phrase moves in ${file}`, async t => {
      if (file.endsWith(".tex") && detectTexEngine("pdflatex") !== "pdflatex") return t.skip("Requires pdflatex");
      const { source, propose, list, act, cli, notes } = await review(t, file);
      const before = readFileSync(source, "utf8").replace("Alpha", "A Friday. B Tuesday.");
      const moved = before.replace("A Friday. B Tuesday.", "A Tuesday. B Friday.");
      writeFileSync(source, before);
      propose({ original: "Friday", replacement: "Monday" });
      const [{ id, reviewHash }] = await list();
      writeFileSync(source, moved);
      assert.equal((await act(id, "approve-and-apply", undefined, reviewHash)).status, 409);
      writeFileSync(source, before);
      assert.ok((await act(id, "approve")).ok);
      writeFileSync(source, moved);
      assert.throws(() => cli("apply", id, "--engine", "pdflatex"));
      assert.equal((await act(id, "apply")).ok, false);
      assert.equal(readFileSync(source, "utf8"), moved);
      assert.ok(notes().every(note => !note.resolved));
    });
  }

  it("refuses an approved proposal whose saved replacement changed", async t => {
    const { paths, source, list, act, propose } = await review(t);
    propose();
    const [{ id }] = await list();
    assert.ok((await act(id, "approve")).ok);
    const path = join(paths.stateDir, "proposals", id + ".json");
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path)), replacement: "Other" }));
    assert.equal((await act(id, "apply")).ok, false);
    assert.equal((await act(id, "approve-and-apply")).ok, false);
    assert.equal((await act(id, "renew")).ok, false);
    assert.equal(readFileSync(source, "utf8"), "<main><p>Alpha</p></main>");
  });

  it("matches all edits against the unmodified proposal and rejects overlapping ranges", async t => {
    const { propose, list } = await review(t);
    propose({ replacement: "blue red" });
    const [{ id }] = await list();
    const revise = (...edits) => propose({ previousId: id, summary: "Recolour", edits });
    assert.throws(() => revise({ original: "blue", replacement: "violet" }, { original: "violet", replacement: "green" }));
    assert.throws(() => revise({ original: "blue", replacement: "red" }, { original: "ue red", replacement: "" }));
    revise({ original: "blue", replacement: "red" }, { original: "red", replacement: "green" });
    assert.equal((await list()).find(p => p.previousId === id).replacement, "red green");
  });

  it("allows one empty match only when revising a proposed deletion", t => {
    const dir = mkdtempSync(join(tmpdir(), "galley-deletion-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "index.html"), "<p>Alpha</p>");
    const propose = data => submitProposal(dir, resolveStatePaths(dir), data);
    const { id } = propose({ title: "Delete", file: "index.html", original: "Alpha", replacement: "" });
    const edit = { original: "", replacement: "Shorter version" };
    const revise = (previousId, edits) => propose({ previousId, summary: "Keep a sentence", edits });
    assert.throws(() => revise(id, [edit, edit]));
    const next = revise(id, [edit]);
    assert.equal(next.replacement, edit.replacement);
    assert.throws(() => revise(next.id, [edit]));
  });

  it("rechecks HTML, Markdown, drafts and notes after verification", async t => {
    const rootDir = mkdtempSync(join(tmpdir(), "galley-concurrent-"));
    t.after(() => rmSync(rootDir, { recursive: true, force: true }));
    const paths = resolveStatePaths(rootDir);
    const project = { rootDir, paths, canApply: true, texEntry: null };
    const source = join(rootDir, "index.html");
    const markdown = join(rootDir, "index.md");
    const original = "<main><p>Alpha</p></main>";
    writeFileSync(source, original);
    writeFileSync(markdown, "Alpha\n");
    saveAnnotations(paths, [{ id: "one", note: "Change name" }]);
    const p = submitProposal(rootDir, paths, {
      title: "Edit", file: "index.html", original: "Alpha", replacement: "Beta", annotationIds: ["one"],
    });
    const apply = () => decideProposal(project, p, "approve-and-apply");
    // Simulate an external save as the verified temporary copy is removed.
    let save = () => writeFileSync(source, original + "<p>New section</p>");
    const cleanup = fs.rmSync;
    const mock = t.mock.method(fs, "rmSync", (...args) => { cleanup(...args); save(); });
    syncBuiltinESMExports();
    try {
      await assert.rejects(apply(), /Source changed during build/);
      assert.match(readFileSync(source, "utf8"), /New section/);
      writeFileSync(source, original);
      save = () => writeFileSync(paths.draftJson, '{"updatedAt":2}');
      await assert.rejects(apply(), /Draft changed during build/);
      save = () => writeFileSync(markdown, "Author rewrite\n");
      await assert.rejects(apply(), /changed or ambiguous/);
      assert.equal(readFileSync(markdown, "utf8"), "Author rewrite\n");
      assert.ok(!loadAnnotations(paths)[0].resolved);
      save = () => {
        writeFileSync(markdown, "Author heading\n\nAlpha\n");
        saveAnnotations(paths, [...loadAnnotations(paths), { id: "two", note: "Keep heading" }]);
      };
      await apply();
      assert.equal(readFileSync(markdown, "utf8"), "Author heading\n\nBeta\n");
      assert.equal(loadAnnotations(paths).length, 2);
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
  });

  it("verifies the proposed HTML before changing the source or resolving notes", async t => {
    const { source, list, act, propose, notes } = await review(t);
    propose({ replacement: '<img src="missing.png">' });
    const [{ id }] = await list();
    assert.match(await (await act(id, "approve-and-apply")).text(), /Verification failed.*missing.png/);
    assert.equal(readFileSync(source, "utf8"), "<main><p>Alpha</p></main>");
    assert.equal((await list())[0].status, "pending");
    assert.ok(notes().every(n => !n.resolved));
  });

  it("only enables direct edits on the configured article and its index alias", async t => {
    const { dir, request } = await review(t);
    const second = "<main><p>Another post</p></main>";
    writeFileSync(join(dir, "second.html"), second);
    for (const path of ["", "index.html"]) assert.match(await (await request(path)).text(), /data-galley-project=/);
    assert.equal(await (await request("second.html")).text(), second);
  });

  it("verifies secondary HTML pages with relative and site-root assets", async t => {
    const { dir, list, act, propose, notes } = await review(t);
    const file = "posts/note.htm";
    mkdirSync(join(dir, "posts"));
    writeFileSync(join(dir, file), '<main><img src="/logo.png"><p>Alpha</p></main>');
    writeFileSync(join(dir, "logo.png"), "logo");
    propose({ file, replacement: '<img src="chart.png">' });
    const [{ id }] = await list();
    assert.match(await (await act(id, "approve-and-apply")).text(), /Verification failed.*chart.png/);
    assert.match(readFileSync(join(dir, file), "utf8"), /Alpha/);
    assert.ok(!notes()[0].resolved);
    writeFileSync(join(dir, "posts/chart.png"), "chart");
    assert.ok((await act(id, "approve-and-apply")).ok);
    assert.match(readFileSync(join(dir, file), "utf8"), /chart.png/);
    assert.ok(notes()[0].resolved);
  });

  it("approves a specific version and only applies it on an explicit request", async (t) => {
    const { source, get, act, list, propose, cli, restart, notes } = await review(t);
    propose();
    const [{ id }] = await list();
    propose({ previousId: id, edits: [{ original: "Beta", replacement: "Gamma" }], summary: "Shorter" });
    const revision = (await list()).find(p => p.previousId === id);
    assert.equal(revision.version, 2);
    const { ops } = await (await get(`/${revision.id}/diff?previous=1`)).json();
    assert.deepEqual(ops.map(o => o.text).sort(), ["Beta", "Gamma"]);
    assert.equal((await act(id, "approve")).ok, false);
    assert.throws(() => cli("apply", revision.id));
    assert.ok((await act(revision.id, "approve")).ok);
    await restart();
    assert.match(cli("feedback"), /approved.*v2/);
    assert.equal(readFileSync(source, "utf8"), "<main><p>Alpha</p></main>");
    assert.ok(notes().every(note => !note.resolved));
    assert.ok((await act(revision.id, "unapprove")).ok);
    assert.throws(() => cli("apply", revision.id));
    assert.equal((await act(revision.id, "apply")).status, 409);
    assert.equal((await act(revision.id, "accept")).status, 409);
    assert.match(readFileSync(source, "utf8"), /Alpha/);
    assert.ok((await act(revision.id, "approve")).ok);
    cli("apply", revision.id);
    assert.equal(readFileSync(source, "utf8"), "<main><p>Gamma</p></main>");
    assert.throws(() => cli("apply", revision.id));
    assert.deepEqual(notes().filter(a => a.resolved).map(a => a.id), ["one"]);
  });

  for (const reopen of [false, true]) {
    it(`requires fresh approval for mixed legacy notes after resolving${reopen ? " and reopening" : ""}`, async (t) => {
      const { paths, source, list, act, propose, cli, notes } = await review(t);
      const linked = notes();
      linked[1].resolved = false;
      propose({ annotationIds: ["one", "two"] });
      const [{ id }] = await list();
      assert.ok((await act(id, "approve")).ok);
      const path = join(paths.stateDir, "proposals", id + ".json");
      const legacy = JSON.parse(readFileSync(path, "utf8"));
      if (reopen) delete legacy.documentId;
      else delete legacy.approvalHash;
      legacy.noteHash = createHash("sha256").update(JSON.stringify(linked)).digest("hex");
      writeFileSync(path, JSON.stringify(legacy));
      cli("resolve", "one");
      cli("resolve", "two");
      if (reopen) cli("reopen", "one");
      assert.throws(() => cli("apply", id), /renew approval/);
      assert.equal((await act(id, "apply")).status, 409);
      assert.equal((await act(id, "approve-and-apply")).status, 409);
      assert.ok((await act(id, "renew")).ok);
      assert.match((await list())[0].approvalHash, /^[a-f0-9]{64}$/);
      assert.match(readFileSync(source, "utf8"), /Alpha/);
      assert.equal(notes()[0].resolved, !reopen);
      cli("apply", id);
      assert.match(readFileSync(source, "utf8"), /Beta/);
      assert.ok(notes().every(n => n.resolved));
    });
  }

  it("requires open notes for approval and unchanged note content for application", async (t) => {
    const { paths, source, list, act, propose, cli } = await review(t);
    propose();
    const [{ id }] = await list();
    cli("resolve", "one");
    assert.equal((await act(id, "approve")).ok, false);
    cli("reopen", "one");
    assert.ok((await act(id, "approve")).ok);
    for (const items of [[{ id: "one", note: "Different request", resolved: true }], []]) {
      saveAnnotations(paths, items);
      assert.throws(() => cli("apply", id));
      const [item] = await list();
      assert.equal(item.status, "approved");
      assert.equal(item.stale, true);
      assert.equal(item.changedNotes, true);
      assert.match(cli("feedback"), /Linked notes changed or were removed/);
      assert.match(readFileSync(source, "utf8"), /Alpha/);
    }
    assert.ok((await act(id, "unapprove")).ok);
    assert.equal((await list())[0].stale, true);
    assert.ok((await act(id, "reject")).ok);
  });

  it("rejects unsafe targets and stale edits without clobbering external changes or notes", async (t) => {
    const { dir, paths, source, list, act, propose, notes } = await review(t);
    const outside = join(dir, "../outside.html");
    writeFileSync(outside, "Alpha");
    assert.throws(() => propose({ file: "../outside.html" }));
    if (process.platform !== "win32") {
      symlinkSync(outside, join(dir, "link.html"));
      assert.throws(() => propose({ file: "link.html" }));
    }
    writeFileSync(source, "Alpha Alpha");
    assert.throws(() => propose());
    writeFileSync(source, "Alpha");
    propose();
    const [{ id }] = await list();
    writeFileSync(source, "Author revision");
    assert.equal((await act(id, "approve-and-apply")).ok, false);
    assert.equal((await list())[0].status, "pending");
    assert.ok((await act(id, "reject")).ok);
    assert.equal((await list())[0].status, "rejected");
    assert.equal(readFileSync(source, "utf8"), "Author revision");
    propose({ original: "Author revision" });
    const pending = (await list()).find(item => item.status === "pending");
    saveAnnotations(paths, [{ id: "one", note: "New request" }]);
    assert.equal((await act(pending.id, "approve-and-apply")).ok, false);
    assert.equal(readFileSync(source, "utf8"), "Author revision");
    assert.ok(notes().every(note => !note.resolved));
  });

  it("excludes a nonhidden custom review directory from HTML exports", async (t) => {
    const { dir, propose, cli } = await review(t, "index.html", "reviews");
    propose();
    const out = join(dir, "dist");
    if (process.platform !== "win32") {
      symlinkSync("reviews", join(dir, "alias"), "dir");
      symlinkSync("reviews/annotations.json", join(dir, "alias.json"));
    }
    cli("bake", "--out", out);
    assert.match(readFileSync(join(out, "index.html"), "utf8"), /<p>Alpha<\/p>/);
    assert.equal(existsSync(join(out, "reviews")), false);
    assert.equal(existsSync(join(out, "alias")), false);
    assert.equal(existsSync(join(out, "alias.json")), false);
  });

  it("checks the merged Markdown before applying a nested HTML paragraph", async t => {
    const { dir, source, propose, list, act, notes } = await review(t);
    const markdown = join(dir, "index.md");
    const html = "<main><section><p>Alpha</p></section></main>";
    const replacement = "This article is now ready to publish.";
    writeFileSync(source, html);
    writeFileSync(markdown, replacement + "\n\nAlpha\n");
    propose({ replacement });
    const [{ id }] = await list();
    assert.match(await (await act(id, "approve-and-apply")).text(), /Duplicate sentence in index\.md/);
    assert.equal(readFileSync(source, "utf8"), html);
    assert.equal(readFileSync(markdown, "utf8"), replacement + "\n\nAlpha\n");
    assert.ok(notes().every(note => !note.resolved));
    writeFileSync(markdown, "Preface\n\nAlpha\n");
    assert.ok((await act(id, "approve-and-apply")).ok);
    assert.equal(readFileSync(markdown, "utf8"), "Preface\n\n" + replacement + "\n");
  });

  it("applies single-quoted HTML alongside an unrelated direct edit", async t => {
    const { source, paths, propose, list, act, get } = await review(t);
    const original = "<p class='lead'>Alpha</p>";
    writeFileSync(source, `<main>${original}<p>Second</p></main>`);
    const draft = JSON.stringify({ blocks: { "orig-2": { paragraphs: ["Direct edit"] } } });
    writeFileSync(paths.draftJson, draft);
    propose({ original, replacement: original.replace("Alpha", "Beta") });
    const [{ id }] = await list();
    assert.match(await (await get(`/${id}/preview`)).text(), /Beta.*Direct edit/);
    assert.ok((await act(id, "approve-and-apply")).ok);
    assert.match(readFileSync(source, "utf8"), /Beta.*Second/);
    assert.equal(readFileSync(paths.draftJson, "utf8"), draft);
  });

  it("keeps conflicting direct edits and hand-written Markdown intact", async (t) => {
    const { dir, paths, source, propose, list, act, notes } = await review(t);
    const markdown = join(dir, "index.md");
    writeFileSync(markdown, "Alpha and more\n");
    propose();
    const [{ id }] = await list();
    assert.equal((await act(id, "approve-and-apply")).ok, false);
    assert.equal(readFileSync(markdown, "utf8"), "Alpha and more\n");
    writeFileSync(markdown, "Alpha\n");
    const draft = JSON.stringify({ blocks: { "orig-1": { paragraphs: ["Direct edit"] } } });
    writeFileSync(paths.draftJson, draft);
    assert.match(await (await act(id, "approve-and-apply")).text(), /conflicts with direct draft edits/);
    assert.equal(readFileSync(paths.draftJson, "utf8"), draft);
    assert.equal(readFileSync(source, "utf8"), "<main><p>Alpha</p></main>");
    assert.ok(notes().every(note => !note.resolved));
  });

  it("shows standalone PDF text changes without writing the PDF or resolving the note", async (t) => {
    const { source, get, act, propose, notes } = await review(t, "proof.pdf");
    const before = readFileSync(source);
    propose({ page: 1 });
    const { canApply, proposals: [{ id }] } = await (await get()).json();
    assert.equal(canApply, false);
    const { ops } = await (await get(`/${id}/diff`)).json();
    assert.ok(ops.some(o => o.op === "insert" && o.text === "Beta"));
    assert.ok((await act(id, "approve")).ok);
    assert.equal((await act(id, "apply")).ok, false);
    assert.deepEqual(readFileSync(source), before);
    assert.ok(notes().every(note => !note.resolved));
  });

  it("hides other documents' proposals and rejects stale requests across modes", async t => {
    const { dir, source, propose, list, act, restart, request } = await review(t, "proof.pdf");
    const annotations = async () => (await (await request("api/annotations")).json()).annotations;
    propose({ page: 1 });
    const [{ id, reviewHash }] = await list();
    writeFileSync(join(dir, "index.html"), "<main><p>Alpha</p></main>");
    await restart({ mode: "html" });
    assert.deepEqual(await annotations(), []);
    propose({ file: "index.html", annotationIds: [] });
    assert.deepEqual((await list()).map(p => p.file), ["index.html"]);
    const other = join(dir, "other.pdf");
    writeFileSync(other, readFileSync(source));
    writeFileSync(join(dir, "main.tex"), "Alpha");
    await restart({ pdfFile: other });
    assert.throws(() => propose({ file: "main.tex", annotationIds: [] }, other));
    assert.throws(() => propose({ file: "proof.pdf", annotationIds: [] }, other));
    assert.deepEqual(await list(), []);
    assert.deepEqual(await annotations(), []);
    assert.equal((await act(id, "approve", undefined, reviewHash)).ok, false);
    await restart({ pdfFile: source });
    assert.deepEqual((await list()).map(p => p.id), [id]);
    assert.equal((await annotations()).length, 2);
  });

  it("keeps a shared chapter approval bound to the reviewed LaTeX entry", async t => {
    if (detectTexEngine("pdflatex") !== "pdflatex") return t.skip("Requires pdflatex");
    const { dir, source, propose, restart, list, act, cli, notes } = await review(t, "main.tex");
    const supplement = join(dir, "supplement.tex");
    const chapter = join(dir, "chapter.tex");
    const input = readFileSync(source, "utf8").replace("Alpha", "\\input{chapter}");
    writeFileSync(source, input);
    writeFileSync(supplement, input);
    writeFileSync(chapter, "Alpha");
    await restart({ texFile: supplement });
    propose({ file: "chapter.tex", annotationIds: [] }, supplement);
    const [{ id }] = await list();
    assert.ok((await act(id, "approve")).ok);
    assert.throws(() => cli("apply", id, "--engine", "pdflatex"));
    assert.equal(readFileSync(chapter, "utf8"), "Alpha");
    assert.ok(notes().every(note => !note.resolved));
    assert.ok((await act(id, "apply")).ok);
    assert.ok(readFileSync(join(dir, "supplement.pdf")).includes("Beta"));
  });

  it("shares review between the explicit nested PDF and its LaTeX source, excluding the parent's main.tex", async t => {
    if (detectTexEngine("pdflatex") !== "pdflatex") return t.skip("Requires pdflatex");
    const { dir, source, propose, restart, get, list, act } = await review(t, "main.tex");
    const sub = join(dir, "sub");
    mkdirSync(sub);
    const texFile = join(sub, "main.tex");
    writeFileSync(texFile, readFileSync(source, "utf8").replace("Alpha", "Nested Alpha"));
    await restart({ texFile });
    propose({ annotationIds: [] }, sub);
    const [{ id }] = await list();
    const preview = async () => Buffer.from(await (await get(`/${id}/preview`)).arrayBuffer());
    assert.ok((await preview()).includes("Nested"));
    const pdfFile = join(sub, "main.pdf");
    assert.ok(readFileSync(pdfFile).includes("Nested"));
    await restart({ pdfFile });
    const pdf = await preview();
    assert.ok(pdf.includes("Nested") && pdf.includes("Beta"));
    assert.ok((await act(id, "approve")).ok);
    assert.equal((await act(id, "apply")).ok, false);
    await restart({ texFile });
    assert.ok((await act(id, "apply")).ok);
    assert.match(readFileSync(texFile, "utf8"), /Nested Beta/);
    assert.match(readFileSync(source, "utf8"), /Alpha/);
  });

  it("typesets changes in isolation and only applies a successful build", async (t) => {
    if (detectTexEngine("pdflatex") !== "pdflatex") return t.skip("Requires pdflatex");
    const { dir, source, get, list, act, propose, notes } = await review(t, "main.tex");
    const pdf = () => readFileSync(join(dir, "main.pdf"));
    const before = pdf();
    assert.ok(before.includes("Alpha"));
    propose({ replacement: "\\UndefinedControlSequence" });
    const [{ id: broken }] = await list();
    assert.equal((await get(`/${broken}/preview`)).ok, false);
    assert.equal((await act(broken, "approve-and-apply")).ok, false);
    assert.ok((await act(broken, "reject")).ok);
    propose({ page: 1 });
    const { id } = (await list()).find(item => item.id !== broken);
    assert.deepEqual(Buffer.from(await (await get(`/${id}/preview?original=1`)).arrayBuffer()), before);
    const preview = await get(`/${id}/preview`);
    assert.equal(preview.headers.get("content-type"), "application/pdf");
    assert.ok(Buffer.from(await preview.arrayBuffer()).includes("Beta"));
    assert.deepEqual(pdf(), before);
    assert.match(readFileSync(source, "utf8"), /Alpha/);
    assert.ok(notes().every(note => !note.resolved));
    assert.ok((await act(id, "approve-and-apply")).ok);
    assert.match(readFileSync(source, "utf8"), /Beta/);
    assert.ok(pdf().includes("Beta"));
    const sync = parseSyncTexFile(join(dir, "main.synctex.gz"), dir);
    assert.ok([...sync.inputs.values()].some(input => input.inRoot && input.rel === "main.tex"));
    assert.ok(notes().find(note => note.id === "one").resolved);
  });
});
