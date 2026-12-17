import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdirSync } from "node:fs";
import type { AgentInput, AgentOutput } from "./editor.js";

export const PATCH_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    summary: { type: "string" },
    edits: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          oldText: { type: "string" },
          newText: { type: "string" },
        },
        required: ["oldText", "newText"],
      },
    },
    figureSpec: {
      type: "string",
      description:
        "JSON Figkit spec, or empty string when no figure is requested.",
    },
  },
  required: ["summary", "edits", "figureSpec"],
};

/** One warm Codex process; persistent provider thread IDs are owned by EditorSession. */
export class AgentRuntime {
  private child?: ChildProcessWithoutNullStreams;
  private ready?: Promise<void>;
  private nextId = 1;
  private queue: Promise<void> = Promise.resolve();
  private closed = false;
  private pending = new Map<
    number,
    {
      resolve: (v: any) => void;
      reject: (e: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private listeners = new Set<(event: any) => void>();
  private loaded = new Set<string>();
  constructor(private cwd: string) {
    mkdirSync(cwd, { recursive: true });
  }
  private async boot() {
    if (this.closed) throw new Error("The agent connection is closed.");
    if (this.ready) return this.ready;
    this.ready = (async () => {
      this.child = spawn(
        "codex",
        [
          "app-server",
          "-c",
          'approval_policy="never"',
          "-c",
          'sandbox_mode="read-only"',
        ],
        { cwd: this.cwd, stdio: ["pipe", "pipe", "pipe"] },
      );
      const child = this.child;
      this.child.stdin.on("error", () => {});
      this.child.stderr.on("data", () => {}); // Never forward private reasoning or raw tool logs.
      const fail = (error: Error) => {
        if (this.child !== child) return;
        this.child = undefined;
        for (const p of this.pending.values()) {
          clearTimeout(p.timer);
          p.reject(error);
        }
        this.pending.clear();
        this.ready = undefined;
        this.loaded.clear();
        for (const fn of this.listeners)
          fn({ method: "runtime/error", params: { message: error.message } });
      };
      this.child.on("error", fail);
      this.child.on("exit", () =>
        fail(new Error("Codex connection closed. Retry to reconnect.")),
      );
      createInterface({ input: this.child.stdout }).on("line", (line) => {
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        if (msg.id !== undefined && !msg.method) {
          const p = this.pending.get(msg.id);
          if (p) {
            clearTimeout(p.timer);
            this.pending.delete(msg.id);
            msg.error
              ? p.reject(new Error(msg.error.message))
              : p.resolve(msg.result);
          }
        } else if (msg.id !== undefined) {
          // Editing mode has no interactive tools or approvals.
          this.child?.stdin.write(
            JSON.stringify({
              id: msg.id,
              error: {
                code: -32601,
                message: "Interactive tools are disabled in the writing room.",
              },
            }) + "\n",
          );
        } else {
          if (msg.method === "thread/closed")
            this.loaded.delete(msg.params?.threadId);
          for (const fn of this.listeners) fn(msg);
        }
      });
      await this.rpc("initialize", {
        clientInfo: { name: "galley", title: "Galley", version: "0.2.0" },
        capabilities: { experimentalApi: true },
      });
      this.child.stdin.write(
        JSON.stringify({ method: "initialized", params: {} }) + "\n",
      );
    })();
    try {
      await this.ready;
    } catch (e) {
      this.child?.kill();
      this.ready = undefined;
      throw e;
    }
  }
  private rpc(method: string, params: any): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex ${method} timed out`));
      }, 20000);
      this.pending.set(id, { resolve, reject, timer });
      this.child?.stdin.write(JSON.stringify({ id, method, params }) + "\n");
    });
  }
  async models() {
    await this.boot();
    const result = await this.rpc("model/list", {
      limit: 100,
      includeHidden: false,
    });
    return result.data.map((m: any) => ({
      id: m.model || m.id,
      label: m.displayName || m.model,
      efforts: (m.supportedReasoningEfforts || []).map(
        (e: any) => e.reasoningEffort,
      ),
      default: m.isDefault,
    }));
  }
  run(input: AgentInput): Promise<AgentOutput> {
    const task = this.queue.then(async () => {
      if (input.signal.aborted) throw new Error("Cancelled");
      if (this.closed) throw new Error("The agent connection is closed.");
      return input.provider === "claude"
        ? this.claude(input)
        : this.codex(input);
    });
    this.queue = task.then(
      () => {},
      () => {},
    );
    return task;
  }
  /** Establish a native session without submitting a model request. */
  async connectCodex(input: AgentInput, fork = false): Promise<string> {
    await this.boot();
    if (input.signal.aborted) throw new Error("Cancelled");
    const common = {
      cwd: this.cwd,
      sandbox: "read-only",
      approvalPolicy: "never",
      ...(input.model ? { model: input.model } : {}),
      developerInstructions:
        "You are a blog editor. Do not call tools. Return only the requested structured edits. Never edit files directly.",
    };
    let threadId = input.sessionId;
    const forkThread = async () => {
      input.onStatus?.(
        "Recovering the connection · preserving your conversation",
      );
      const result = await this.rpc("thread/fork", {
        ...common,
        threadId,
        excludeTurns: true,
        ephemeral: false,
      });
      return result.thread.id as string;
    };
    if (fork && threadId) threadId = await forkThread();
    else if (!threadId)
      threadId = (
        await this.rpc("thread/start", { ...common, ephemeral: false })
      ).thread.id;
    else if (!this.loaded.has(threadId)) {
      try {
        await this.rpc("thread/resume", {
          ...common,
          threadId,
          excludeTurns: true,
        });
      } catch (error) {
        if (!isWriterConflict(error)) throw error;
        threadId = await forkThread();
      }
    }
    this.loaded.add(threadId!);
    if (input.signal.aborted) throw new Error("Cancelled");
    input.onSession?.(threadId!);
    return threadId!;
  }
  private async codex(input: AgentInput): Promise<AgentOutput> {
    input.onStatus?.("Connecting to Codex");
    let threadId = await this.connectCodex(input);
    try {
      return await this.codexTurn(input, threadId);
    } catch (error) {
      // Only a rejected start is replayed. Never retry an accepted inference turn.
      if (!(error instanceof WriterConflict) || input.signal.aborted)
        throw error;
      this.loaded.delete(threadId);
      threadId = await this.connectCodex(
        { ...input, sessionId: threadId },
        true,
      );
      return this.codexTurn(input, threadId);
    }
  }
  private codexTurn(input: AgentInput, threadId: string): Promise<AgentOutput> {
    return new Promise((resolve, reject) => {
      let final = "",
        turnId = "",
        done = false,
        stopping = false,
        started = false;
      let stopTimer: ReturnType<typeof setTimeout> | undefined;
      let stopError = new Error("Cancelled");
      let interruptedTurn = "";
      const buffered: any[] = [];
      const finish = (error?: Error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (stopTimer) clearTimeout(stopTimer);
        this.listeners.delete(listener);
        input.signal.removeEventListener("abort", cancel);
        if (error) reject(error);
        else {
          try {
            resolve({ ...JSON.parse(final), sessionId: threadId });
          } catch {
            reject(
              new Error(
                "Agent returned invalid structured edits. Try again; your document is unchanged.",
              ),
            );
          }
        }
      };
      const interrupt = () => {
        if (turnId && interruptedTurn !== turnId) {
          interruptedTurn = turnId;
          void this.rpc("turn/interrupt", { threadId, turnId }).catch(() => {});
        }
      };
      const cancel = () => {
        if (stopping) return;
        stopping = true;
        input.onStatus?.("Stopping the response");
        interrupt();
        // A new turn cannot start until completion or our own process has exited.
        stopTimer = setTimeout(() => {
          const child = this.child;
          if (!child) return finish(stopError);
          child.once("exit", () => finish(stopError));
          child.kill("SIGKILL");
        }, 2000);
      };
      const timer = setTimeout(() => {
        stopError = new Error(
          "The response timed out. Try again or choose a faster model.",
        );
        cancel();
      }, 300000);
      const listener = (event: any) => {
        const p = event.params || {};
        if (event.method === "runtime/error")
          return finish(stopping ? stopError : new Error(p.message));
        if (p.threadId !== threadId) return;
        if (event.method === "turn/started") {
          if (turnId && p.turn.id !== turnId) return;
          started = true;
          turnId = p.turn.id;
          if (stopping) interrupt();
        }
        if (!turnId) {
          buffered.push(event);
          return;
        }
        if (turnId && p.turnId && p.turnId !== turnId) return;
        if (
          event.method === "turn/completed" &&
          turnId &&
          p.turn.id !== undefined &&
          p.turn.id !== turnId
        )
          return;
        if (stopping) {
          if (event.method === "turn/completed") finish(stopError);
          return;
        }
        if (event.method === "item/agentMessage/delta") {
          started = true;
          final += p.delta;
          input.onText?.(final);
        }
        if (
          event.method === "item/completed" &&
          p.item?.type === "agentMessage"
        ) {
          final = p.item.text;
          input.onText?.(final);
        }
        if (event.method === "turn/completed")
          finish(
            p.turn.status === "completed"
              ? undefined
              : new Error(
                  p.turn.error?.message || `Agent turn ${p.turn.status}`,
                ),
          );
      };
      this.listeners.add(listener);
      input.signal.addEventListener("abort", cancel, { once: true });
      if (input.signal.aborted) {
        finish(new Error("Cancelled"));
        return;
      }
      input.onStatus?.("Waiting for Codex");
      void this.rpc("turn/start", {
        threadId,
        input: [{ type: "text", text: input.prompt }],
        ...(input.model ? { model: input.model } : {}),
        effort: input.effort || "low",
        approvalPolicy: "never",
        outputSchema: PATCH_SCHEMA,
      })
        .then((r) => {
          started = true;
          turnId = r.turn.id;
          if (stopping) interrupt();
          for (const event of buffered.splice(0)) listener(event);
        })
        .catch((error) =>
          finish(
            stopping
              ? stopError
              : !started && isWriterConflict(error)
                ? new WriterConflict(error.message)
                : error,
          ),
        );
    });
  }
  private claude(input: AgentInput): Promise<AgentOutput> {
    input.onStatus?.("Connecting to Claude");
    const args = [
      "-p",
      "--safe-mode",
      "--tools",
      "",
      "--strict-mcp-config",
      "--mcp-config",
      '{"mcpServers":{}}',
      "--output-format",
      "stream-json",
      "--include-partial-messages",
      "--verbose",
      "--json-schema",
      JSON.stringify(PATCH_SCHEMA),
      "--effort",
      input.effort || "low",
    ];
    if (input.sessionId) args.push("--resume", input.sessionId);
    if (input.model) args.push("--model", input.model);
    return new Promise((resolve, reject) => {
      const child = spawn("claude", args, {
        cwd: this.cwd,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let result: any,
        text = "",
        error: Error | undefined,
        sessionId = input.sessionId;
      let force: ReturnType<typeof setTimeout> | undefined;
      const cancel = () => {
        child.kill("SIGTERM");
        force ??= setTimeout(() => child.kill("SIGKILL"), 2000);
      };
      const timer = setTimeout(() => {
        error = new Error("Claude timed out");
        cancel();
      }, 300000);
      input.signal.addEventListener("abort", cancel, { once: true });
      child.stdin.on("error", () => {});
      child.stderr.on("data", () => {});
      child.on("error", (e) => {
        error = e;
      });
      createInterface({ input: child.stdout }).on("line", (line) => {
        let e;
        try {
          e = JSON.parse(line);
        } catch {
          return;
        }
        if (e.type === "system" && e.session_id) {
          sessionId = e.session_id;
          input.onSession?.(sessionId!);
        }
        if (
          e.type === "stream_event" &&
          e.event?.delta?.type === "text_delta"
        ) {
          text += e.event.delta.text;
          input.onText?.(text);
        }
        if (e.type === "result") result = e;
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (force) clearTimeout(force);
        input.signal.removeEventListener("abort", cancel);
        if (input.signal.aborted) reject(new Error("Cancelled"));
        else if (error || code !== 0 || result?.is_error)
          reject(
            error ||
              new Error(
                result?.result ||
                  `Claude exited (${code}). Check your login or selected model.`,
              ),
          );
        else if (!result?.structured_output)
          reject(new Error("Claude did not return structured edits."));
        else resolve({ ...result.structured_output, sessionId });
      });
      child.stdin.end(input.prompt);
      if (input.signal.aborted) cancel();
    });
  }
  close() {
    this.closed = true;
    const child = this.child;
    child?.stdin.end();
    child?.kill();
    const force = setTimeout(() => child?.kill("SIGKILL"), 2000);
    force.unref();
    child?.once("exit", () => clearTimeout(force));
  }
}

class WriterConflict extends Error {}
function isWriterConflict(error: unknown) {
  return (
    error instanceof Error &&
    /already has an active writer|writer.*(?:locked|in use)/i.test(
      error.message,
    )
  );
}
