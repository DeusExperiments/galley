import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { promisify } from "node:util";
import type { Annotation, Proposal } from "./types.js";

export async function requestRevision(agent: string, p: Proposal, notes: Annotation[]) {
  const input = JSON.stringify({
    instructions: `Revise the proposed passage using the author's comments and linked notes.
Preserve unrelated content, references and markup. Do not use tools or access files.
Return JSON with a short summary and an edits array. Each edit must have an original matching one
exact substring of the unchanged passage (including whitespace) and a replacement string. Edits must not overlap.
For an empty passage, return one edit with an empty original.`,
    format: extname(p.file), passage: p.replacement, comments: p.comments,
    notes: notes.map(({ quote, note, replacement }) => ({ quote, note, replacement })),
  });
  const cwd = mkdtempSync(join(tmpdir(), "galley-agent-"));
  try {
    const run = promisify(execFile)(agent, {
      cwd, timeout: 180_000, maxBuffer: 4 * 1024 * 1024,
    });
    // A process can exit before reading stdin. Its error is handled below.
    run.child.stdin?.on("error", () => {}).end(input + "\n");
    const { stdout } = await run;
    // Only the server chooses the proposal, file and linked notes.
    const { summary, edits } = JSON.parse(stdout);
    return { summary, edits };
  } catch (error) {
    // Agent diagnostics can contain the entire private prompt.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("Galley cannot find the configured agent.");
    if (error instanceof SyntaxError) throw new Error("The agent did not return valid JSON.");
    throw new Error("The revision failed. Check your agent configuration and retry. Your comment is saved.");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
