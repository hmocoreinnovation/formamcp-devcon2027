/**
 * Runs the user's OWN Claude Code (their subscription, spec C10) headless for the window app.
 * The child sees none of the user's setup — no settings, hooks, plugins, skills, CLAUDE.md or
 * other MCP servers — no built-in tools, and only this server's ACC tools. It can propose
 * changes; it has no way to approve them.
 */
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";

export interface ClaudeOptions {
  /** Full path of the claude executable. */
  bin: string;
  /** Working directory outside the repo, so no project CLAUDE.md is discovered. */
  cwd: string;
  /** JSON file declaring the in-process ACC MCP server (http + bearer). */
  mcpConfigPath: string;
  systemPrompt: string;
  /** "sonnet", "opus", "haiku" or a full model id. */
  model: string;
  /** Continue this conversation (session id from a previous init). */
  resume?: string;
}

export type ChatEvent =
  | { kind: "init"; sessionId: string; model: string; mcp: { name: string; status: string }[]; apiKeySource: string | null }
  | { kind: "thinking" }
  | { kind: "text"; delta: string }
  | { kind: "text_block"; text: string }
  | { kind: "tool_start"; id: string; name: string; input: unknown }
  | { kind: "tool_result"; id: string; text: string; isError: boolean }
  | { kind: "rate_limit"; status: string; resetsAt: number | null; window: string | null }
  | { kind: "result"; ok: boolean; sessionId: string | null; durationMs: number | null; error: string | null; stopped?: true };

export function claudeArgs(o: ClaudeOptions): string[] {
  return [
    "-p",
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--setting-sources", "",
    "--strict-mcp-config",
    "--mcp-config", o.mcpConfigPath,
    "--tools", "",
    "--allowedTools", "mcp__acc",
    "--disable-slash-commands",
    "--system-prompt", o.systemPrompt,
    "--model", o.model,
    ...(o.resume ? ["--resume", o.resume] : []),
  ];
}

/** Keys that would move the child off the user's subscription, or that belong to this server only. */
const DROP = /^(ANTHROPIC_|CLAUDE_CODE_USE_|ACC_MCP_)/i; // Windows names are case-insensitive

/**
 * Per tool call. Measured 2026-12-01: in the window, a close_request_report on a large folder was cut after
 * ~60 s (twice) and Claude fell back to a shallower check; subfolder checks run ~6 a second, so the largest
 * allowed (10,000) take ~28 min. The walks send progress, which keeps the 5-minute idle limit at bay.
 */
const TOOL_TIMEOUT_MS = 2_700_000;

/** The child's environment: the launching shell's, minus API billing keys and our safety flags. */
export function childEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && !DROP.test(k)) out[k] = v;
  const has = (name: string) => Object.keys(out).some((k) => k.toUpperCase() === name);
  if (!has("MCP_TOOL_TIMEOUT")) out.MCP_TOOL_TIMEOUT = String(TOOL_TIMEOUT_MS);
  // A call still running after 2 minutes moves to a background task and its result is lost to this window
  // (measured; Claude Code docs: CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS, 0 disables). Keep it in the foreground.
  if (!has("CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS")) out.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS = "0";
  return out;
}

/** The child's MCP config: this server only, with its bearer and a tool-call timeout long enough for a walk. */
/** One config per port: two servers on one PC (the real window and a test one) must not share where Claude calls. */
export const mcpConfigFile = (dir: string, port: number): string => `${dir.replace(/[\\/]+$/, "")}/mcp-${port}.json`;

export function mcpConfig(port: number, token: string) {
  return { mcpServers: { acc: { type: "http", url: `http://127.0.0.1:${port}/mcp`, headers: { Authorization: `Bearer ${token}` }, timeout: TOOL_TIMEOUT_MS } } };
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" ? (v as Json) : {});
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const toolName = (name: string) => name.replace(/^mcp__.+?__/, "");
const contentText = (c: unknown): string =>
  typeof c === "string" ? c : Array.isArray(c) ? c.map((b) => (obj(b).type === "text" ? String(obj(b).text ?? "") : "")).filter(Boolean).join("\n") : "";

/** One stdout line of `claude -p --output-format stream-json` → the events the window cares about. */
export function parseStreamLine(line: string): ChatEvent[] {
  if (!line.trim().startsWith("{")) return [];
  let e: Json;
  try {
    e = JSON.parse(line) as Json;
  } catch {
    return [];
  }
  switch (e.type) {
    case "system":
      if (e.subtype !== "init") return [];
      return [{
        kind: "init",
        sessionId: str(e.session_id) ?? "",
        model: str(e.model) ?? "",
        mcp: (Array.isArray(e.mcp_servers) ? e.mcp_servers : []).map((s) => ({ name: String(obj(s).name ?? ""), status: String(obj(s).status ?? "") })),
        apiKeySource: str(e.apiKeySource),
      }];
    case "stream_event": {
      const ev = obj(e.event);
      if (ev.type === "content_block_start" && obj(ev.content_block).type === "thinking") return [{ kind: "thinking" }];
      const delta = obj(ev.delta);
      if (ev.type === "content_block_delta" && delta.type === "text_delta" && typeof delta.text === "string") return [{ kind: "text", delta: delta.text }];
      return [];
    }
    case "assistant": {
      const out: ChatEvent[] = [];
      for (const b of Array.isArray(obj(e.message).content) ? (obj(e.message).content as unknown[]) : []) {
        const block = obj(b);
        if (block.type === "text" && typeof block.text === "string") out.push({ kind: "text_block", text: block.text });
        else if (block.type === "tool_use") out.push({ kind: "tool_start", id: String(block.id ?? ""), name: toolName(String(block.name ?? "")), input: block.input ?? {} });
      }
      return out;
    }
    case "user": {
      const out: ChatEvent[] = [];
      for (const b of Array.isArray(obj(e.message).content) ? (obj(e.message).content as unknown[]) : []) {
        const block = obj(b);
        if (block.type === "tool_result") out.push({ kind: "tool_result", id: String(block.tool_use_id ?? ""), text: contentText(block.content), isError: block.is_error === true });
      }
      return out;
    }
    case "rate_limit_event": {
      const info = obj(e.rate_limit_info);
      return [{ kind: "rate_limit", status: String(info.status ?? ""), resetsAt: num(info.resetsAt), window: str(info.rateLimitType) }];
    }
    case "result": {
      const failed = e.is_error === true;
      const errors = Array.isArray(e.errors) ? e.errors.map(String).join("; ") : "";
      return [{
        kind: "result",
        ok: !failed,
        sessionId: str(e.session_id),
        durationMs: num(e.duration_ms),
        error: failed ? str(e.result) || errors || String(e.subtype ?? "failed") : null,
      }];
    }
    default:
      return [];
  }
}

interface ChildLike extends EventEmitter {
  stdout: Readable;
  stderr: Readable;
  stdin: Writable;
  kill(signal?: NodeJS.Signals): boolean;
}
type SpawnLike = (bin: string, args: string[], o: { cwd: string; env: Record<string, string>; stdio: ["pipe", "pipe", "pipe"]; windowsHide: boolean }) => ChildLike;

export interface SessionOptions extends Omit<ClaudeOptions, "resume"> {
  /** Environment for the child (pass the launching shell's; childEnv() filters it). */
  env: Record<string, string | undefined>;
  spawnImpl?: SpawnLike;
}

/**
 * One conversation with a long-lived `claude` child (stream-json in and out). A turn ends on
 * `result`; if the child dies or cannot start, the turn still ends — with the reason — so the
 * window never stays stuck. The next message after an exit resumes the same conversation.
 */
export class ClaudeSession extends EventEmitter {
  busy = false;
  sessionId: string | null = null;
  private child: ChildLike | null = null;
  private stderrTail = "";
  private interruptTimer: NodeJS.Timeout | null = null;
  private stopping = false;

  constructor(private readonly o: SessionOptions) {
    super();
  }

  send(text: string): void {
    if (!this.child) this.start();
    if (this.interruptTimer) clearTimeout(this.interruptTimer);
    this.interruptTimer = null;
    this.busy = true;
    this.stopping = false;
    this.write({ type: "user", message: { role: "user", content: [{ type: "text", text }] }, parent_tool_use_id: null, session_id: "" });
  }

  /** Ask the child to stop the current turn; if it does not end within 4 s, end the process. */
  interrupt(): void {
    if (!this.child || !this.busy || this.stopping) return;
    this.stopping = true;
    this.write({ type: "control_request", request_id: `int-${Date.now()}`, request: { subtype: "interrupt" } });
    const child = this.child;
    this.interruptTimer = setTimeout(() => {
      if (this.busy && this.child === child) child.kill();
    }, 4000);
  }

  close(): void {
    const child = this.child;
    this.child = null;
    this.busy = false;
    child?.kill();
  }

  private write(msg: unknown): void {
    const stdin = this.child?.stdin;
    if (stdin && stdin.writable) stdin.write(`${JSON.stringify(msg)}\n`);
  }

  private start(): void {
    const spawnImpl = this.o.spawnImpl ?? (spawn as unknown as SpawnLike);
    const child = spawnImpl(this.o.bin, claudeArgs({ ...this.o, resume: this.sessionId ?? undefined }), {
      cwd: this.o.cwd,
      env: childEnv(this.o.env),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    this.stderrTail = "";
    let buf = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buf += chunk;
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        this.handle(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-800);
    });
    child.stdin.on("error", () => {}); // a dead child is reported by "exit"
    child.on("error", (err: NodeJS.ErrnoException) => {
      if (this.child === child) this.child = null;
      this.fail(err.code === "ENOENT" ? "The claude CLI was not found. Install Claude Code and sign in with: claude auth login" : `Could not start claude: ${err.message}`);
    });
    child.on("exit", (code: number | null, signal: string | null) => {
      if (this.child === child) this.child = null;
      if (buf.trim()) this.handle(buf);
      buf = "";
      const tail = this.stderrTail.trim().split("\n").filter(Boolean).at(-1) ?? "";
      if (this.busy) this.fail(`Claude stopped unexpectedly (exit code ${code ?? signal ?? "?"}).${tail ? ` ${tail}` : ""}`);
    });
  }

  private handle(line: string): void {
    for (let e of parseStreamLine(line)) {
      if (e.kind === "init") {
        // The flags ask for isolation; the start-up line proves it. Anything else ends the turn.
        const extra = e.mcp.filter((s) => s.name !== "acc").map((s) => s.name);
        const acc = e.mcp.find((s) => s.name === "acc");
        const problem = extra.length
          ? `other MCP servers loaded: ${extra.join(", ")}`
          : e.apiKeySource && e.apiKeySource !== "none"
            ? `it would bill ${e.apiKeySource} instead of your subscription`
            : acc && acc.status !== "connected"
              ? `the ACC tools did not connect (${acc.status})`
              : null;
        if (problem) {
          this.fail(`Claude started with an unexpected setup (${problem}) — stopped for safety.`);
          this.close();
          return;
        }
      }
      // A turn the user stopped ends as "stopped", not with the CLI's internal diagnostic.
      if (e.kind === "result" && this.stopping && !e.ok) e = { kind: "result", ok: false, sessionId: e.sessionId, durationMs: e.durationMs, error: null, stopped: true };
      if (e.kind === "init" && e.sessionId) this.sessionId = e.sessionId;
      if (e.kind === "result") {
        this.busy = false;
        this.stopping = false;
        if (e.sessionId) this.sessionId = e.sessionId;
        if (this.interruptTimer) clearTimeout(this.interruptTimer);
      }
      this.emit("event", e);
    }
  }

  private fail(error: string): void {
    if (this.interruptTimer) clearTimeout(this.interruptTimer);
    if (!this.busy) return;
    this.busy = false;
    const e: ChatEvent = this.stopping
      ? { kind: "result", ok: false, sessionId: this.sessionId, durationMs: null, error: null, stopped: true }
      : { kind: "result", ok: false, sessionId: this.sessionId, durationMs: null, error };
    this.stopping = false;
    this.emit("event", e);
  }
}
