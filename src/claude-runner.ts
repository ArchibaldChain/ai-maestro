import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import readline from "node:readline";
import fs from "node:fs";
import type { WorkerRole } from "./db.ts";
import type { AgentImage } from "./attachments.ts";

/**
 * Built-in tool sets per permission profile (design §6, §6.1, §6.3).
 * chat: no built-in tools at all (M1 has no MCP server, so the session has zero tools).
 * dev / worker: Read/Edit/Write/Bash; anything not auto-allowed by the CLI goes through
 *       --permission-prompt-tool stdio and must be approved in the UI (M2: user approval only).
 */
/** Task list tools: only exist when listed (K.2/K.3). They never reach can_use_tool. */
const TASK_TOOLS = ["TaskCreate", "TaskUpdate", "TaskList", "TaskGet"];
/**
 * Claude tool set per worker_role (design §6.8). `Agent` (init lists it as `Task`) lets a worker use CLI subagents; those
 * get the intersection of this set. reviewer / tester have no Write/Edit/Agent; Bash exists but the daemon policy limits
 * it (reviewer: read-only allowlist only, anything else is denied; tester: normal Bash cards, no source-file tools).
 */
export const WORKER_ROLE_TOOLS: Record<WorkerRole, string[]> = {
  worker: ["Read", "Edit", "Write", "Bash", "Glob", "Grep", ...TASK_TOOLS, "Agent"],
  reviewer: ["Read", "Glob", "Grep", "Bash", ...TASK_TOOLS],
  tester: ["Read", "Glob", "Grep", "Bash", ...TASK_TOOLS],
};

export const PROFILE_TOOLS = {
  chat: [] as string[],
  dev: ["Read", "Edit", "Write", "Bash"],
  worker: WORKER_ROLE_TOOLS.worker,
} as const;

/** --tools value list for a profile (+ worker_role for worker profiles). */
export function claudeTools(profile: Profile, workerRole?: WorkerRole | null): string[] {
  return profile === "worker" ? WORKER_ROLE_TOOLS[workerRole ?? "worker"] : [...PROFILE_TOOLS[profile]];
}

export type Profile = keyof typeof PROFILE_TOOLS;

/** Flags that must never appear (design §1, G10). */
const FORBIDDEN_ARGS = [
  "--dangerously-skip-permissions",
  "--allow-dangerously-skip-permissions",
  "bypassPermissions",
  "--yolo",
  "danger-full-access",
];
const STRIPPED_ENV = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"];

/**
 * Child env whitelist (design §6.7, §8.4; m0-results J: ~36 inherited host CLAUDE_* / ANTHROPIC_* variables changed the
 * child CLI's behaviour). Only these host variables reach a CLI child, plus LC_* and the names listed in
 * MAESTRO_CHILD_ENV_PASSTHROUGH (src/config.ts). What a child needs beyond that is set explicitly by the daemon:
 * MAESTRO_MCP_TOKEN (Claude, via extraEnv) and CODEX_HOME (Codex app-servers).
 */
export const CHILD_ENV_ALLOW = [
  "HOME", "PATH", "USER", "LOGNAME", "LANG", "SHELL", "TERM", "TMPDIR", "TZ",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
] as const;
const CHILD_ENV_ALLOW_PREFIX = ["LC_"];
/** Host variables that never pass, not even via MAESTRO_CHILD_ENV_PASSTHROUGH (case-insensitive prefix). */
export const CHILD_ENV_NEVER = /^(CLAUDE|ANTHROPIC|OPENAI|CODEX)/i;
export const CHILD_ENV_PASSTHROUGH_VAR = "MAESTRO_CHILD_ENV_PASSTHROUGH";

/** Names from MAESTRO_CHILD_ENV_PASSTHROUGH (comma-separated; default empty). */
export function childEnvPassthrough(base: NodeJS.ProcessEnv = process.env): string[] {
  return [...new Set((base[CHILD_ENV_PASSTHROUGH_VAR] ?? "").split(",").map((x) => x.trim()).filter(Boolean))];
}

/** Which host variables a child gets (names only; never values). `refused` = passthrough names blocked by CHILD_ENV_NEVER. */
export function childEnvPlan(base: NodeJS.ProcessEnv = process.env) {
  const pass = childEnvPassthrough(base);
  const refused = pass.filter((k) => CHILD_ENV_NEVER.test(k) || STRIPPED_ENV.includes(k));
  const wanted = (k: string) => !CHILD_ENV_NEVER.test(k) && !STRIPPED_ENV.includes(k)
    && ((CHILD_ENV_ALLOW as readonly string[]).includes(k) || CHILD_ENV_ALLOW_PREFIX.some((p) => k.startsWith(p)) || pass.includes(k));
  const kept: string[] = [], dropped: string[] = [];
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    (wanted(k) ? kept : dropped).push(k);
  }
  return { kept: kept.sort(), dropped: dropped.sort(), passthrough: pass, refused };
}

export interface RunnerOptions {
  claudeBin: string;
  cwd: string;
  profile: Profile;
  /** Worker profiles only (default worker): selects the --tools set. */
  workerRole?: WorkerRole | null;
  model?: string | null;
  resumeId?: string | null;
  baseEnv?: NodeJS.ProcessEnv;
  /** --append-system-prompt text (role + memory pointer, design §7.2). Omitted when empty. */
  appendSystemPrompt?: string | null;
  /** --mcp-config file (always together with --strict-mcp-config). */
  mcpConfigPath?: string | null;
  /** --allowedTools: MCP tools that run without a permission prompt (mcp__maestro-ai__<tool>). */
  allowedTools?: string[];
  /** Extra env for the child only (e.g. the per-session MCP token referenced as ${MAESTRO_MCP_TOKEN} in the MCP config). */
  extraEnv?: Record<string, string>;
  /** Start in plan mode (--permission-mode plan; the only mode we ever pass: never bypass / acceptEdits / dontAsk). */
  planMode?: boolean;
  /** --effort level (low, medium, high, xhigh, max). */
  effort?: string | null;
  /**
   * Manual permission mode: --settings with `ask` rules so the CLI sends every Bash / file-tool use as a can_use_tool request
   * instead of approving read-only commands and in-cwd reads itself (OBSERVED, m0-results P). ask beats allow, never loosens.
   */
  manual?: boolean;
  /**
   * Claude Code's own Bash sandbox (bubblewrap) via --settings, opt-in (MAESTRO_CLAUDE_SANDBOX, m0-results Q). Always with
   * failIfUnavailable: without bwrap/socat the process refuses to start instead of silently running unsandboxed.
   */
  sandbox?: SandboxOptions | null;
}
export interface SandboxOptions {
  /** autoAllowBashIfSandboxed: sandboxed Bash runs without a can_use_tool request. Off for reviewer / tester / manual (their Bash must keep reaching the policy). */
  autoAllow: boolean;
  /** filesystem.denyRead: paths a sandboxed command cannot read (the sandbox reads the whole filesystem otherwise, Q.2). */
  denyRead: string[];
  /** filesystem.allowRead: re-allowed inside a denyRead region (e.g. toolchain dirs when denyRead has "~/"). */
  allowRead?: string[];
}
/** Credential-ish paths hidden from sandboxed commands (Q.2: without denyRead they are readable). `~/` is expanded by the CLI. */
export const SANDBOX_DENY_READ_DEFAULT = ["~/.ssh", "~/.claude", "~/.codex", "~/.maestro-ai", "~/.aws", "~/.gnupg", "~/.config/gh",
  "~/.config/gcloud", "~/.docker", "~/.kube", "~/.netrc", "~/.npmrc", "~/.pypirc"];
/** Default list + the daemon data dir + extras (MAESTRO_CLAUDE_SANDBOX_DENY_READ), without duplicates. */
export const sandboxDenyRead = (dataDir: string, extra: string[] = []) => [...new Set([...SANDBOX_DENY_READ_DEFAULT, dataDir, ...extra])];
/** The `sandbox` settings object. allowUnsandboxedCommands:false = `dangerouslyDisableSandbox` is ignored (Q.3); no excludedCommands. */
export function sandboxSettings(s: SandboxOptions) {
  return { enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: s.autoAllow, allowUnsandboxedCommands: false,
    filesystem: { denyRead: s.denyRead, ...(s.allowRead?.length ? { allowRead: s.allowRead } : {}) } };
}
/** Tools the manual mode forces to ask (the CLI's own read-only auto-approval would otherwise never reach the daemon policy). */
export const MANUAL_ASK_TOOLS = ["Bash", "Read", "Glob", "Grep", "Write", "Edit", "NotebookEdit"];
export const manualSettings = () => JSON.stringify({ permissions: { ask: MANUAL_ASK_TOOLS } });
/** One --settings value (a second --settings flag is not merged): manual ask rules and / or the sandbox. Null when neither. */
export function claudeSettings(o: Pick<RunnerOptions, "manual" | "sandbox">): string | null {
  if (!o.manual && !o.sandbox) return null;
  return JSON.stringify({ ...(o.manual ? { permissions: { ask: MANUAL_ASK_TOOLS } } : {}), ...(o.sandbox ? { sandbox: sandboxSettings(o.sandbox) } : {}) });
}
export const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

/** Env var the Claude MCP config references for the per-session bearer token (the file itself holds no secret). */
export const MCP_TOKEN_ENV = "MAESTRO_MCP_TOKEN";

export function buildClaudeArgs(o: Pick<RunnerOptions, "profile" | "workerRole" | "model" | "resumeId" | "appendSystemPrompt" | "mcpConfigPath" | "allowedTools" | "planMode" | "effort" | "manual" | "sandbox">): string[] {
  const args = [
    "-p",
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--permission-prompt-tool", "stdio",
    "--strict-mcp-config",
  ];
  if (o.model) args.push("--model", o.model);
  if (o.effort && CLAUDE_EFFORTS.includes(o.effort)) args.push("--effort", o.effort);
  if (o.planMode) args.push("--permission-mode", "plan");
  const settings = claudeSettings(o);
  if (settings) args.push("--settings", settings);
  if (o.resumeId) args.push("--resume", o.resumeId);
  if (o.mcpConfigPath) args.push("--mcp-config", o.mcpConfigPath);
  if (o.appendSystemPrompt) args.push("--append-system-prompt", o.appendSystemPrompt);
  // variadic too: one comma-joined value, never last-but-positional (the prompt goes over stdin)
  if (o.allowedTools?.length) args.push("--allowedTools", o.allowedTools.join(","));
  // --tools is variadic: keep it last and pass one comma-joined value. The prompt goes over
  // stdin (stream-json), so nothing positional follows that could be swallowed.
  args.push("--tools", claudeTools(o.profile, o.workerRole).join(","));
  assertSafeArgs(args);
  return args;
}

/** Whitelisted copy of `base` for a CLI child (see CHILD_ENV_ALLOW); the caller adds what the child needs explicitly. */
export function buildChildEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of childEnvPlan(base).kept) env[k] = base[k];
  assertSafeEnv(env);
  return env;
}

export function assertSafeArgs(args: string[]) {
  for (const a of args) {
    if (FORBIDDEN_ARGS.some((f) => a.includes(f))) throw new Error(`forbidden CLI argument: ${a}`);
  }
}

export function assertSafeEnv(env: NodeJS.ProcessEnv) {
  for (const k of STRIPPED_ENV) if (k in env) throw new Error(`child env must not contain ${k}`);
}

export type RunnerEvent =
  | { type: "init"; sessionId: string; tools: string[]; model?: string; raw: any }
  | { type: "text_delta"; text: string; parentToolUseId: string | null }
  | { type: "assistant"; raw: any }
  | { type: "user"; raw: any }
  | { type: "permission_request"; requestId: string; toolName: string; input: any; toolUseId?: string;
      agentId?: string; description?: string; raw: any }
  | { type: "rate_limit"; info: any; raw: any }
  | { type: "result"; raw: any }
  | { type: "system"; subtype: string; raw: any }
  | { type: "stderr"; text: string }
  | { type: "parse_error"; line: string }
  | { type: "exit"; code: number | null; signal: string | null; pendingRequestIds: string[] };

export interface PermissionDecision {
  allow: boolean;
  message?: string;
}

/**
 * One `claude -p` stream-json process. Multiple user turns go to the same process over stdin;
 * a new process (with --resume <native id>) is only needed after exit or a tool-set change.
 * Note: one process may emit several init/result pairs (background subagents) - a result is
 * never treated as process end.
 */
export class ClaudeRunner extends EventEmitter {
  readonly args: string[];
  private child: ChildProcess | null = null;
  private pending = new Map<string, any>(); // request_id -> original can_use_tool request
  private exited = false;
  private readonly opts: RunnerOptions;

  constructor(opts: RunnerOptions) {
    super();
    this.opts = opts;
    this.args = buildClaudeArgs(opts);
  }

  get alive() { return !!this.child && !this.exited; }
  get pid() { return this.child?.pid; }
  pendingRequestIds() { return [...this.pending.keys()]; }

  start() {
    if (this.child) throw new Error("runner already started");
    const env = { ...buildChildEnv(this.opts.baseEnv ?? process.env), ...(this.opts.extraEnv ?? {}) };
    assertSafeEnv(env);
    const child = spawn(this.opts.claudeBin, this.args, {
      cwd: this.opts.cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: true, // own process group
    });
    this.child = child;
    child.on("error", (err) => this.emitEvent({ type: "stderr", text: `spawn error: ${err.message}` }));
    child.stdin!.on("error", () => { /* EPIPE after exit is reported via exit */ });
    const rl = readline.createInterface({ input: child.stdout! });
    rl.on("line", (line) => this.handleLine(line));
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (d: string) => this.emitEvent({ type: "stderr", text: d }));
    child.on("close", (code, signal) => {
      this.exited = true;
      for (const w of this.ctlWait.values()) w(null);
      this.ctlWait.clear();
      const ids = [...this.pending.keys()];
      this.pending.clear();
      this.emitEvent({ type: "exit", code, signal, pendingRequestIds: ids });
    });
  }

  private emitEvent(e: RunnerEvent) { this.emit("event", e); }

  private write(obj: unknown) {
    if (!this.alive) throw new Error("claude process is not running");
    this.child!.stdin!.write(JSON.stringify(obj) + "\n");
  }

  /**
   * One user turn. With images the content becomes an array: image blocks (base64 read from the stored attachment files right
   * here, so nothing is kept in memory or in any log) first, then the text (OBSERVED, m0-results R.1). Throws before anything is written.
   */
  sendUserMessage(text: string, images?: AgentImage[]) {
    if (!images?.length) { this.write({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, session_id: "" }); return; }
    const content: unknown[] = images.map((i) => ({ type: "image", source: { type: "base64", media_type: i.mime, data: fs.readFileSync(i.path).toString("base64") } }));
    if (text) content.push({ type: "text", text });
    this.write({ type: "user", message: { role: "user", content }, parent_tool_use_id: null, session_id: "" });
  }

  private ctlSeq = 0;
  /** control_request set_permission_mode (OBSERVED to work mid-session, m0-results K.2). Only plan / default are ever sent. */
  setPermissionMode(mode: "plan" | "default") {
    this.write({ type: "control_request", request_id: `maestro-mode-${++this.ctlSeq}`, request: { subtype: "set_permission_mode", mode } });
  }

  private ctlWait = new Map<string, (r: any) => void>();
  /** Our own control_request (e.g. get_context_usage, m0-results U). Resolves with the CLI's response object, or null on timeout / error / exit. */
  controlRequest(subtype: string, timeoutMs = 8000): Promise<any | null> {
    if (!this.alive) return Promise.resolve(null);
    const rid = `maestro-ctl-${++this.ctlSeq}`;
    return new Promise((resolve) => {
      const t = setTimeout(() => { this.ctlWait.delete(rid); resolve(null); }, timeoutMs);
      t.unref();
      this.ctlWait.set(rid, (r) => { clearTimeout(t); resolve(r); });
      try { this.write({ type: "control_request", request_id: rid, request: { subtype } }); } catch { clearTimeout(t); this.ctlWait.delete(rid); resolve(null); }
    });
  }

  /** Answer a can_use_tool control_request (format verified in M0, docs/m0-results.md B.3). */
  respondPermission(requestId: string, d: PermissionDecision) {
    const req = this.pending.get(requestId);
    if (!req) throw new Error(`no pending permission request ${requestId}`);
    this.pending.delete(requestId);
    const response = d.allow
      // Unmodified input is echoed back as updatedInput (the CLI's control schema expects it on allow).
      ? { behavior: "allow", updatedInput: req.input ?? {} }
      : { behavior: "deny", message: d.message || "Denied by user" };
    this.write({ type: "control_response", response: { subtype: "success", request_id: requestId, response } });
  }

  handleLine(line: string) {
    if (!line.trim()) return;
    let m: any;
    try { m = JSON.parse(line); } catch { this.emitEvent({ type: "parse_error", line }); return; }
    if (m.type === "control_response" && typeof m.response?.request_id === "string" && this.ctlWait.has(m.response.request_id)) {
      const w = this.ctlWait.get(m.response.request_id)!; this.ctlWait.delete(m.response.request_id);
      w(m.response.subtype === "success" ? m.response.response ?? null : null);
      return; // answers to our own requests do not go to raw.jsonl
    }
    this.emit("raw", line);
    switch (m.type) {
      case "system":
        if (m.subtype === "init") {
          this.emitEvent({ type: "init", sessionId: m.session_id, tools: m.tools ?? [], model: m.model, raw: m });
        } else {
          this.emitEvent({ type: "system", subtype: m.subtype, raw: m });
        }
        return;
      case "stream_event": {
        const ev = m.event;
        if (ev?.type === "content_block_delta" && ev.delta?.type === "text_delta") {
          this.emitEvent({ type: "text_delta", text: ev.delta.text, parentToolUseId: m.parent_tool_use_id ?? null });
        }
        return;
      }
      case "assistant": this.emitEvent({ type: "assistant", raw: m }); return;
      case "user": this.emitEvent({ type: "user", raw: m }); return;
      case "rate_limit_event": this.emitEvent({ type: "rate_limit", info: m.rate_limit_info, raw: m }); return;
      case "result": this.emitEvent({ type: "result", raw: m }); return;
      case "control_request": {
        const r = m.request ?? {};
        if (r.subtype === "can_use_tool") {
          this.pending.set(m.request_id, r);
          this.emitEvent({ type: "permission_request", requestId: m.request_id, toolName: r.tool_name, input: r.input,
            toolUseId: r.tool_use_id, agentId: r.agent_id, description: r.description, raw: m });
        } else {
          // Unknown control requests: acknowledge so the CLI does not stall (same as M0 driver).
          this.write({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: {} } });
          this.emitEvent({ type: "system", subtype: `control_request:${r.subtype}`, raw: m });
        }
        return;
      }
      default:
        this.emitEvent({ type: "system", subtype: String(m.type), raw: m });
    }
  }

  /** Kill the whole process group (design §8.4). */
  stop(graceMs = 3000): Promise<void> {
    const child = this.child;
    if (!child || this.exited) return Promise.resolve();
    return new Promise((resolve) => {
      child.once("close", () => resolve());
      try { child.stdin!.end(); } catch {}
      const kill = (sig: NodeJS.Signals) => { try { process.kill(-child.pid!, sig); } catch {} };
      kill("SIGTERM");
      setTimeout(() => { if (!this.exited) kill("SIGKILL"); }, graceMs).unref();
    });
  }
}
