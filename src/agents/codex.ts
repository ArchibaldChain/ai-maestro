import fs from "node:fs";
import path from "node:path";
import { MCP_SERVER_NAME } from "../config.ts";
import type { AgentImage } from "../attachments.ts";
import { CodexAppServer, type ThreadHandler } from "./codex-appserver.ts";
import { chatHomeDir, cleanupStaleCodexHomes, realCodexHome, resolveCodexPackageDir } from "./codex-home.ts";
import type {
  AdapterEvent, AgentAdapter, AgentSession, ApprovalDecision, Capabilities, Quota, SessionSpec, Sink, ToolsetInfo,
} from "./types.ts";

/**
 * S5/S5b/S5c + K.1/L: the chat allow-list profile `chat_min` hard-blocks every built-in read path outside Codex's
 * minimal system set; MCP servers Codex loads run outside the sandbox, so chat/maestro-role threads run on a separate
 * app-server with an isolated CODEX_HOME (auth.json copy + apps/plugins off, nothing else) and only our own MCP server
 * may start. The hard tool block holds only in that isolated mode; workers stay on the shared normal-home server.
 */
export const CODEX_HARD_TOOL_BLOCK_VERIFIED = true;

/** Chat/maestro roles (and the chat permission profile) run isolated. */
export const isIsolatedSpec = (spec: Pick<SessionSpec, "role" | "profile">) =>
  spec.role === "chat" || spec.role === "maestro" || spec.profile === "chat";

const WORKER_SANDBOX = "workspace-write";
/** worker_role reviewer (design §6.8): the thread sandbox is read-only (accepted by Codex 0.154.0, m0-results O.2); escalations are denied by the daemon policy. */
const REVIEWER_SANDBOX = "read-only";
/** With `untrusted` even `git status` / `ls` asked (and the reviewer policy denies every escalation), so the reviewer could run nothing (m0-results O.2); in a read-only sandbox `on-request` lets read-only commands run and writes fail inside the sandbox. */
const REVIEWER_APPROVAL = "on-request";
/** "untrusted": everything except known-safe reads asks; each ask becomes a UI approval card. */
const WORKER_APPROVAL = "untrusted";

/** Never pass bypass settings (design §1, G10). */
export function assertSafeCodexParams(params: unknown) {
  const s = JSON.stringify(params ?? null);
  if (/danger-full-access|dangerously|bypass/i.test(s)) throw new Error("forbidden Codex setting (bypass/danger-full-access)");
  const p = params as any;
  if (p?.approvalPolicy === "never") throw new Error("approvalPolicy 'never' is not allowed for Maestro sessions");
}

/** Name of the chat permission profile (design §6.2, change log 十九/二十). */
export const CHAT_PERMISSION_PROFILE = "chat_min";
/** MCP tool call timeout for our own server: ask_user blocks until the user answers. */
export const MCP_TOOL_TIMEOUT_SEC = 24 * 3600;

/** Chat threads: commands that stay inside the profile run without asking; every escalation request is auto-declined. */
const CHAT_APPROVAL = "on-request";

/**
 * Filesystem rules of the chat profile: an allow list, NOT `:root` read + deny (that left the whole filesystem incl.
 * ~/.codex/auth.json readable, m0-results K.1(a)). Only Codex's minimal system set plus its own npm package dir (the
 * sandbox helper is exec'd from there, K.1(b)); no project path, no home, no data dir. The thread cwd (an empty
 * per-session dir) is deliberately not listed either: m0-results L.
 */
export function chatFilesystemRules(codexPackageDir: string): Record<string, string> {
  return { ":minimal": "read", [codexPackageDir]: "read" };
}

/**
 * Thread settings for a profile. `chat` = named permission profile `chat_min` + S5c feature flags; it must only run on
 * the isolated-home app-server. Its thread cwd is the empty per-session dir (`runCwd`), never the project.
 */
export function codexThreadSettings(spec: Pick<SessionSpec, "profile" | "cwd" | "model" | "instructions" | "mcpServers" | "workerRole"> & { runCwd?: string; codexPackageDir?: string }) {
  const config: Record<string, unknown> = {};
  if (spec.mcpServers?.length) {
    // OBSERVED (0.154.0): per-thread streamable-HTTP server with static http_headers; sent over the app-server's stdin only.
    // tool_timeout_sec: ask_user waits for a person (Codex's default tool timeout is 60 s); UNVERIFIED against a real codex (unit test only).
    config.mcp_servers = Object.fromEntries(spec.mcpServers.map((m) => [m.name, { url: m.url, http_headers: { Authorization: `Bearer ${m.token}` }, tool_timeout_sec: MCP_TOOL_TIMEOUT_SEC }]));
  }
  const base: Record<string, unknown> = { cwd: spec.cwd, model: spec.model || null, developerInstructions: spec.instructions || null };
  if (spec.profile === "chat") {
    if (!spec.codexPackageDir) throw new Error("codex chat profile needs the @openai/codex package dir");
    // named permission profile; do NOT also pass sandbox (conflicts)
    config.default_permissions = CHAT_PERMISSION_PROFILE;
    config.permissions = { [CHAT_PERMISSION_PROFILE]: { filesystem: chatFilesystemRules(spec.codexPackageDir) } };
    base.cwd = spec.runCwd ?? spec.cwd;
    config.features = { apps: false, plugins: false }; // S5c; mcp_servers holds only our own server (startup assertion)
    return { ...base, approvalPolicy: CHAT_APPROVAL, config };
  }
  return { ...base, approvalPolicy: spec.workerRole === "reviewer" ? REVIEWER_APPROVAL : WORKER_APPROVAL, sandbox: spec.workerRole === "reviewer" ? REVIEWER_SANDBOX : WORKER_SANDBOX, ...(Object.keys(config).length ? { config } : {}) };
}

export function normalizeCodexQuota(raw: any): Quota | null {
  const rl = raw?.rateLimits ?? raw;
  if (!rl || typeof rl !== "object") return null;
  const windows = [] as Quota["windows"];
  for (const name of ["primary", "secondary"]) {
    const w = rl[name];
    if (w && typeof w.usedPercent === "number") {
      const mins = w.windowDurationMins ?? null;
      windows.push({ name: mins === 10080 ? "weekly" : mins === 300 ? "five_hour" : mins ? `${mins}min` : name,
        used: w.usedPercent / 100, resetsAt: w.resetsAt ?? null, windowMins: mins });
    }
  }
  return { agent: "codex", windows, status: rl.rateLimitReachedType ? "rejected" : "allowed", reached: rl.rateLimitReachedType ?? null };
}

/**
 * turn/start input items. Images go first as `localImage{path}` (the app-server reads the file itself, outside the thread sandbox, so it
 * works for the chat profile too, and no base64 passes through the JSON-RPC stream or raw.jsonl; m0-results R.2); text follows when present.
 */
export function codexInput(text: string, images?: AgentImage[]) {
  const input: unknown[] = (images ?? []).map((i) => ({ type: "localImage", path: i.path }));
  if (text || !input.length) input.push({ type: "text", text, text_elements: [] });
  return input;
}

interface PendingReq { rpcId: number | string; method: string; params: any; generation: number }

const trunc = (s: unknown, n: number) => { const t = typeof s === "string" ? s : JSON.stringify(s ?? ""); return t.length > n ? t.slice(0, n) + "..." : t; };

class CodexSession implements AgentSession, ThreadHandler {
  threadId = "";
  private loaded = false;
  private down = false;
  private turnId: string | null = null;
  private turnActive = false;
  private pending = new Map<string, PendingReq>();
  private items = new Map<string, any>(); // itemId -> item from item/started (fileChange approvals carry no diff)
  private totalAtTurnStart: any = null;
  private lastTokenUsage: any = null;
  private readonly server: CodexAppServer;
  private readonly sink: Sink;
  private readonly adapter: CodexAdapter;
  private readonly settings: Record<string, unknown>;
  private readonly isolated: boolean;
  private terminated = false;
  /** Permission mode plan = the experimental plan collaboration mode (per turn); effort = turn/start effort (this and later turns). */
  private planMode: boolean;
  private planSent = false;
  private effort: string | null;
  private model: string | null;

  constructor(adapter: CodexAdapter, server: CodexAppServer, settings: Record<string, unknown>, sink: Sink, isolated = false, init: { mode?: string; effort?: string | null } = {}) {
    this.adapter = adapter; this.server = server; this.settings = settings; this.sink = sink; this.isolated = isolated;
    this.planMode = init.mode === "plan"; this.effort = init.effort ?? null; this.model = (settings.model as string | null) ?? null;
  }

  configure(c: { mode?: string; effort?: string | null }) {
    if (c.mode !== undefined) this.planMode = c.mode === "plan";
    if (c.effort !== undefined) this.effort = c.effort;
    return { applied: true, note: "takes effect from the next turn" };
  }

  get alive() { return this.loaded && !this.down; }
  get isTurnActive() { return this.turnActive; }
  describe() { return { thread: "loaded", thread_id: this.threadId, appserver_pid: this.server.pid, generation: this.server.generation,
    isolated: this.isolated, codex_home: this.isolated ? this.server.homeDir : null,
    sandbox: this.settings.sandbox ?? null, approvalPolicy: this.settings.approvalPolicy, model: this.settings.model ?? null }; }

  private ev(kind: Extract<AdapterEvent, { type: "event" }>["kind"], payload: unknown, text?: string | null, agentId?: string | null) {
    this.sink({ type: "event", kind, payload, text: text ?? null, agentId: agentId ?? null });
  }

  async open(resumeId: string | null) {
    await this.server.ensure();
    const params = resumeId ? { ...this.settings, threadId: resumeId } : { ...this.settings };
    assertSafeCodexParams(params);
    const method = resumeId ? "thread/resume" : "thread/start";
    let r: any;
    try { r = await this.server.request(method, params); }
    catch (e: any) {
      if (resumeId && /no rollout found/i.test(String(e?.message))) throw new Error(rolloutGoneMessage(resumeId, this.isolated));
      throw e;
    }
    this.model = r?.model ?? this.model;
    this.threadId = r?.thread?.id ?? resumeId;
    if (!this.threadId) throw new Error(`${method}: no thread id in response`);
    this.server.register(this.threadId, this);
    const bad = this.server.violationFor(this.threadId); // reported before we could route it
    if (bad) { await this.terminate(bad); throw new Error(violationMessage(bad)); }
    this.loaded = true; this.down = false;
    this.sink({ type: "raw", line: JSON.stringify({ maestro: method, response: { ...r, thread: { id: r?.thread?.id, status: r?.thread?.status } } }) });
    this.sink({ type: "native_id", nativeId: this.threadId, tools: null,
      info: { model: r?.model, modelProvider: r?.modelProvider, sandbox: r?.sandbox, approvalPolicy: r?.approvalPolicy,
        cwd: r?.cwd, reasoningEffort: r?.reasoningEffort, resumed: !!resumeId } });
  }

  onViolation(name: string) {
    if (!this.loaded) return; // open() checks violationFor() itself
    void this.terminate(name).then(() => {
      this.sink({ type: "exit", crashed: true, payload: { thread: "terminated", error: violationMessage(name), mcp_server: name } });
    });
  }

  /** Isolation assertion failed: kill the thread so nothing runs with an unexpected MCP server loaded. */
  private async terminate(name: string) {
    if (this.terminated) return;
    this.terminated = true;
    this.ev("error", { isolation_violation: name, thread_id: this.threadId, allowed: [MCP_SERVER_NAME] }, violationMessage(name));
    const dropped = [...this.pending.keys()];
    this.pending.clear();
    if (dropped.length) this.sink({ type: "approvals_dropped", requestIds: dropped });
    if (this.server.alive) {
      if (this.turnActive && this.turnId) await this.server.request("turn/interrupt", { threadId: this.threadId, turnId: this.turnId }, 10_000).catch(() => {});
      await this.server.request("thread/unsubscribe", { threadId: this.threadId }, 10_000).catch(() => {});
    }
    this.server.unregister(this.threadId);
    this.loaded = false; this.turnActive = false;
    this.adapter.forget(this);
  }

  send(text: string, images?: AgentImage[]) {
    if (!this.alive) throw new Error("codex thread is not loaded");
    this.turnActive = true;
    this.totalAtTurnStart = this.lastTokenUsage?.total ?? null;
    this.adapter.noteActive(this);
    const turn: Record<string, unknown> = { threadId: this.threadId, input: codexInput(text, images) };
    if (this.effort) turn.effort = this.effort;
    // plan collaboration mode (K.4): settings.model is required; switching back needs an explicit default turn
    if ((this.planMode || this.planSent) && this.model) {
      turn.collaborationMode = { mode: this.planMode ? "plan" : "default", settings: { model: this.model, developer_instructions: null } };
      this.planSent = this.planMode;
    }
    assertSafeCodexParams(turn);
    this.server.request("turn/start", turn)
      .then((r) => { if (r?.turn?.id) this.turnId = r.turn.id; })
      .catch((e) => {
        if (!this.turnActive) return;
        this.finishTurn(true, { status: "failed", error: `turn/start: ${e.message}` });
      });
  }

  respondQuestion(requestId: string, answers: string[]) {
    const p = this.pending.get(requestId);
    if (!p || p.method !== "item/tool/requestUserInput") throw new Error(`no pending question ${requestId}`);
    if (p.generation !== this.server.generation) { this.pending.delete(requestId); throw new Error("codex app-server restarted; request expired"); }
    this.pending.delete(requestId);
    const qs: any[] = Array.isArray(p.params?.questions) ? p.params.questions : [];
    const out: Record<string, { answers: string[] }> = {};
    qs.forEach((q, n) => { out[String(q?.id ?? n)] = { answers: answers[n] ? [answers[n]] : [] }; });
    this.server.respond(p.rpcId, { answers: out });
  }

  respondApproval(requestId: string, d: ApprovalDecision) {
    const p = this.pending.get(requestId);
    if (!p) throw new Error(`no pending approval ${requestId}`);
    if (p.generation !== this.server.generation) { this.pending.delete(requestId); throw new Error("codex app-server restarted; request expired"); }
    this.pending.delete(requestId);
    this.server.respond(p.rpcId, approvalResponse(p, d.allow));
  }

  private finishTurn(isError: boolean, turn: any) {
    this.turnActive = false;
    this.turnId = null;
    const total = this.lastTokenUsage?.total, before = this.totalAtTurnStart;
    const d = (k: string) => Math.max(0, (total?.[k] ?? 0) - (before?.[k] ?? 0));
    const cached = d("cachedInputTokens");
    const usage = { input_tokens: Math.max(0, d("inputTokens") - cached), output_tokens: d("outputTokens"),
      cache_read_input_tokens: cached, cache_creation_input_tokens: d("cacheWriteInputTokens") };
    const last = this.lastTokenUsage?.last;
    this.sink({ type: "turn_done", usage, costDeltaUsd: 0, isError, contextTokens: last?.totalTokens ?? null,
      contextWindow: typeof this.lastTokenUsage?.modelContextWindow === "number" ? this.lastTokenUsage.modelContextWindow : null,
      payload: { subtype: turn?.status ?? (isError ? "failed" : "completed"), is_error: isError, usage,
        codex_token_usage: this.lastTokenUsage, duration_ms: turn?.durationMs, turn_id: turn?.id },
      error: isError ? { turn_status: turn?.status, error: turn?.error ?? null } : undefined });
  }

  onNotification(method: string, p: any, raw: string) {
    this.sink({ type: "raw", line: raw });
    switch (method) {
      case "item/agentMessage/delta":
        if (p.delta) this.sink({ type: "delta", text: p.delta, parentToolUseId: null });
        return;
      case "item/plan/delta":
        if (p.delta) this.sink({ type: "delta", text: p.delta, parentToolUseId: null });
        return;
      case "item/started": return this.itemStarted(p.item ?? {});
      case "item/completed": return this.itemCompleted(p.item ?? {});
      case "thread/tokenUsage/updated": this.lastTokenUsage = p.tokenUsage; return;
      case "turn/started": if (p.turn?.id) this.turnId = p.turn.id; return;
      case "turn/completed": {
        const t = p.turn ?? {};
        this.finishTurn(t.status === "failed", t);
        return;
      }
      case "error":
        // keep the full raw error (quota exhaustion shapes are unverified, design §7.4)
        this.ev("error", { codex_error: p.error, willRetry: p.willRetry, turnId: p.turnId }, trunc(p.error?.message ?? p.error, 500));
        return;
      case "serverRequest/resolved": {
        // resolved elsewhere (e.g. turn interrupted): drop the card
        for (const [rid, q] of this.pending) if (q.rpcId === p.requestId && q.generation === this.server.generation) {
          this.pending.delete(rid);
          this.sink({ type: "approvals_dropped", requestIds: [rid] });
        }
        return;
      }
      default: return; // thread/status/changed, reasoning deltas, etc.: raw only
    }
  }

  private itemStarted(it: any) {
    if (it.id) this.items.set(it.id, it);
    switch (it.type) {
      case "commandExecution":
        this.sink({ type: "event", kind: "tool_use", payload: { id: it.id, name: "command", input: { command: it.command, cwd: it.cwd } },
          text: `command ${trunc(it.command, 1900)}` });
        return;
      case "fileChange": {
        const input = { changes: (it.changes ?? []).map((c: any) => ({ path: c.path, kind: c.kind?.type ?? c.kind, diff: trunc(c.diff, 1500) })) };
        this.sink({ type: "event", kind: "tool_use", payload: { id: it.id, name: "file_change", input },
          text: `file_change ${input.changes.map((c: any) => c.path).join(" ")}`.slice(0, 2000) });
        return;
      }
      case "mcpToolCall":
        this.sink({ type: "event", kind: "tool_use", payload: { id: it.id, name: `mcp__${it.server}__${it.tool}`, input: it.arguments },
          text: `mcp__${it.server}__${it.tool} ${trunc(it.arguments, 1800)}` });
        return;
      case "dynamicToolCall": case "webSearch": case "imageView":
        this.sink({ type: "event", kind: "tool_use", payload: { id: it.id, name: it.tool ?? it.type, input: it.arguments ?? it.query ?? it.path ?? null },
          text: `${it.tool ?? it.type} ${trunc(it.arguments ?? it.query ?? it.path, 1800)}` });
        return;
      case "collabAgentToolCall":
        this.ev("subagent", { subtype: "collab_started", tool: it.tool, description: trunc(it.prompt, 400), receiverThreadIds: it.receiverThreadIds }, null, it.id);
        return;
    }
  }

  private itemCompleted(it: any) {
    switch (it.type) {
      case "plan": // plan collaboration mode: the full markdown plan (no approval step; the user switches the mode back to execute)
        if (it.text) this.sink({ type: "event", kind: "assistant_msg", payload: { text: it.text, id: it.id, plan: true }, text: it.text });
        return;
      case "agentMessage":
        if (it.text) this.sink({ type: "event", kind: "assistant_msg", payload: { text: it.text, id: it.id, phase: it.phase ?? null }, text: it.text });
        return;
      case "commandExecution": {
        const out = String(it.aggregatedOutput ?? "");
        this.sink({ type: "event", kind: "tool_result", payload: { tool_use_id: it.id, is_error: it.status !== "completed" || (it.exitCode ?? 0) !== 0,
          status: it.status, exit_code: it.exitCode ?? null, content: out.slice(0, 4000) }, text: out.slice(0, 2000) || null });
        return;
      }
      case "fileChange": {
        const paths = (it.changes ?? []).map((c: any) => `${c.kind?.type ?? c.kind ?? "?"} ${c.path}`).join("\n");
        this.sink({ type: "event", kind: "tool_result", payload: { tool_use_id: it.id, is_error: it.status !== "completed", status: it.status,
          content: `${it.status}: ${paths}` }, text: paths.slice(0, 2000) || null });
        this.items.delete(it.id);
        return;
      }
      case "mcpToolCall": case "dynamicToolCall": case "webSearch": case "imageView": {
        const content = trunc(it.error ?? it.result ?? it.contentItems ?? it.results ?? "", 4000);
        this.sink({ type: "event", kind: "tool_result", payload: { tool_use_id: it.id, is_error: !!it.error || it.status === "failed" || it.success === false,
          status: it.status ?? null, content }, text: content.slice(0, 2000) });
        return;
      }
      case "collabAgentToolCall": case "subAgentActivity":
        this.ev("subagent", { subtype: it.type, tool: it.tool, kind: it.kind, status: it.status, agentPath: it.agentPath,
          description: trunc(it.prompt ?? "", 400) }, null, it.agentThreadId ?? it.id);
        return;
    }
    if (it.id) this.items.delete(it.id);
  }

  onServerRequest(id: number | string, method: string, p: any, raw: string) {
    this.sink({ type: "raw", line: raw });
    // S4: MCP tool calls ask via elicitation; auto-accept only for our own server.
    if (method === "mcpServer/elicitation/request" && p.serverName === MCP_SERVER_NAME && p._meta?.codex_approval_kind === "mcp_tool_call") {
      this.server.respond(id, { action: "accept", content: {} });
      this.ev("approval_resp", { request_id: `auto-${id}`, tool_name: `mcp__${p.serverName}`, behavior: "allow", auto: true, method });
      return;
    }
    const known = ["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/permissions/requestApproval",
      "mcpServer/elicitation/request", "applyPatchApproval", "execCommandApproval"];
    if (!known.includes(method)) {
      if (method === "item/tool/requestUserInput") {
        // Codex's own request_user_input (experimental): same flow as the ask_user MCP tool (question card, answer from the UI).
        const items = (Array.isArray(p.questions) ? p.questions : []).map((q: any, n: number) => ({ id: String(q?.id ?? n), text: String(q?.question ?? q?.header ?? ""),
          ...(Array.isArray(q?.options) && q.options.length ? { choices: q.options.map((o: any) => String(o?.label ?? "")).filter(Boolean) } : {}) })).filter((q: any) => q.text);
        if (!items.length) { this.server.respond(id, { answers: {} }); return; }
        const requestId = `q${this.server.generation}-${id}`;
        this.pending.set(requestId, { rpcId: id, method, params: p, generation: this.server.generation });
        this.sink({ type: "question_req", requestId, items });
      } else {
        this.server.respondError(id, -32601, `maestro-ai: unsupported request ${method}`);
        this.ev("error", { unsupported_request: method });
      }
      return;
    }
    if (this.isolated) {
      // Chat threads have nothing to approve (design §6.2): every approval / permissions / escalation request is
      // declined at once and never reaches the UI as a card; the event log records it.
      this.server.respond(id, approvalResponse({ rpcId: id, method, params: p, generation: this.server.generation }, false));
      this.ev("approval_resp", { request_id: `auto-${this.server.generation}-${id}`, behavior: "deny", auto: true, method,
        tool_name: method === "mcpServer/elicitation/request" ? `mcp__${p.serverName}` : method.includes("fileChange") || method === "applyPatchApproval" ? "file_change"
          : method.includes("permissions") ? "permissions" : "command",
        input: trunc(p.command ?? p.permissions ?? p.message ?? p.itemId ?? null, 300), reason: p.reason ?? null,
        message: "auto-declined: chat sessions have no approvable actions" }, `auto-declined ${method}`);
      return;
    }
    const requestId = `${this.server.generation}-${id}`;
    this.pending.set(requestId, { rpcId: id, method, params: p, generation: this.server.generation });
    let toolName = "command", input: any = {}, description: string | undefined = p.reason ?? undefined;
    if (method === "item/commandExecution/requestApproval" || method === "execCommandApproval") {
      toolName = "command"; input = { command: p.command, cwd: p.cwd };
    } else if (method === "item/fileChange/requestApproval" || method === "applyPatchApproval") {
      toolName = "file_change";
      const it = this.items.get(p.itemId);
      input = { changes: (it?.changes ?? []).map((c: any) => ({ path: c.path, kind: c.kind?.type ?? c.kind, diff: trunc(c.diff, 1500) })),
        grantRoot: p.grantRoot ?? undefined };
    } else if (method === "item/permissions/requestApproval") {
      toolName = "permissions"; input = { permissions: p.permissions, cwd: p.cwd };
    } else if (method === "mcpServer/elicitation/request") {
      toolName = `mcp__${p.serverName}`; input = { message: p.message, tool_params: p._meta?.tool_params };
      description = p._meta?.tool_description ?? description;
    }
    const readPaths = (Array.isArray(p.commandActions) ? p.commandActions : []).map((a: any) => a?.path).filter((x: unknown) => typeof x === "string" && x);
    this.sink({ type: "approval_req", request: { requestId, toolName, input, description,
      payload: { request_id: requestId, request: { subtype: method, tool_name: toolName, input, description }, codex: { method, params: p } },
      hints: { toolUseId: p.itemId ?? null, readPaths, grantRoot: typeof p.grantRoot === "string" ? p.grantRoot : null } } });
  }

  onServerDown(willRestart: boolean) {
    this.down = true;
    const dropped = [...this.pending.keys()];
    this.pending.clear();
    if (dropped.length) this.sink({ type: "approvals_dropped", requestIds: dropped });
    const wasActive = this.turnActive;
    if (wasActive) this.finishTurn(true, { status: "failed", error: "turn lost: codex app-server exited mid-turn" });
    if (!willRestart) {
      this.loaded = false;
      this.sink({ type: "exit", crashed: wasActive, payload: { thread: "lost", note: "codex app-server exited and was not restarted" } });
    } else {
      this.ev("status", { appserver: "exited", restarting: true });
    }
  }

  async onServerUp() {
    try {
      await this.open(this.threadId);
      this.ev("status", { appserver: "restarted", thread: "resumed", thread_id: this.threadId, generation: this.server.generation });
    } catch (e: any) {
      this.loaded = false;
      this.server.unregister(this.threadId);
      this.ev("error", { appserver: "restarted", thread_resume_failed: e.message });
      this.sink({ type: "exit", crashed: false, payload: { thread: "lost", error: e.message } });
    }
  }

  async stop() {
    if (!this.loaded) return;
    const dropped = [...this.pending.keys()];
    this.pending.clear();
    if (dropped.length) this.sink({ type: "approvals_dropped", requestIds: dropped });
    if (this.turnActive && this.turnId && this.server.alive) {
      await this.server.request("turn/interrupt", { threadId: this.threadId, turnId: this.turnId }, 10_000).catch(() => {});
    }
    if (this.server.alive) await this.server.request("thread/unsubscribe", { threadId: this.threadId }, 10_000).catch(() => {});
    this.server.unregister(this.threadId);
    this.loaded = false;
    const wasActive = this.turnActive;
    this.turnActive = false;
    this.adapter.forget(this);
    this.sink({ type: "exit", crashed: false, payload: { thread: "unloaded", thread_id: this.threadId, interrupted: wasActive } });
  }

  pushQuota(q: Quota, raw: unknown) { this.sink({ type: "quota", quota: q, raw }); }
}

/** thread/resume failed because Codex has no saved conversation for the thread (design §6.2, 二十六). */
export const rolloutGoneMessage = (threadId: string, isolated: boolean) =>
  `The saved Codex conversation for this session (thread ${threadId}) is gone${isolated ? ": chat sessions created before Maestro kept a stable Codex chat home lost it when the daemon restarted, or its data was removed" : ""}. `
  + `It cannot be resumed; use "Continue in new session" from the session menu to carry on in a fresh session with a handoff brief.`;

const violationMessage = (name: string) =>
  `Isolation violated: MCP server '${name}' started in an isolated Codex session (only '${MCP_SERVER_NAME}' is allowed); the thread was terminated`;

function approvalResponse(p: PendingReq, allow: boolean): unknown {
  switch (p.method) {
    case "item/commandExecution/requestApproval":
    case "item/fileChange/requestApproval":
      return { decision: allow ? "accept" : "decline" };
    case "item/permissions/requestApproval": // UNVERIFIED shape: grant what was asked for this turn, or nothing
      return allow ? { permissions: p.params.permissions ?? {}, scope: "turn" } : { permissions: {} };
    case "mcpServer/elicitation/request":
      return allow ? { action: "accept", content: {} } : { action: "decline" };
    default: // legacy v1 ReviewDecision
      return { decision: allow ? "approved" : "denied" };
  }
}

export interface CodexAdapterOptions {
  codexBin: string;
  dataDir: string;
  baseEnv?: NodeJS.ProcessEnv;
  restartDelayMs?: number;
  /** @openai/codex package dir for the chat profile; default: resolved from codexBin (resolveCodexPackageDir). Tests set it. */
  codexPackageDir?: string;
}

/** Legacy per-process temp CODEX_HOMEs of isolated app-servers (before 二十六) lived here; only swept for dead pids now. */
export const isolatedHomeRoot = (dataDir: string) => path.join(dataDir, "tmp");

export class CodexAdapter implements AgentAdapter {
  readonly agent = "codex" as const;
  readonly capabilities: Capabilities = {
    supportsResume: true,
    supportsMidTurnInput: false, // turn/steer exists but is not used in M2: messages queue
    supportsApprovals: true,
    emitsSubagentEvents: false, // app-server visibility of multi_agent children unverified (§6.4)
    reportsQuota: true,
    supportsMcp: true,
    supportsHardToolBlock: CODEX_HARD_TOOL_BLOCK_VERIFIED,
    supportsPlanMode: true, // experimental plan collaboration mode, per turn (m0-results K.4, P)
    supportsImages: true, // turn/start localImage{path}, read by the app-server itself, also for the chat_min sandbox (m0-results R.2)
  };
  readonly server: CodexAppServer;
  /** Separate app-server for chat/maestro roles; its CODEX_HOME is an isolated temp copy (S5c). */
  readonly isolatedServer: CodexAppServer;
  private readonly dataDir: string;
  private readonly o: CodexAdapterOptions;
  private packageDir: string | null = null;
  private sessions = new Set<CodexSession>();
  private lastActive: CodexSession | null = null;
  latestQuota: { quota: Quota; raw: unknown } | null = null;

  constructor(o: CodexAdapterOptions) {
    this.dataDir = o.dataDir;
    this.o = o;
    cleanupStaleCodexHomes(isolatedHomeRoot(o.dataDir)); // crashed daemon left temp homes (credential copies) behind
    this.server = new CodexAppServer({ codexBin: o.codexBin, baseEnv: o.baseEnv, restartDelayMs: o.restartDelayMs, experimentalApi: true });
    this.isolatedServer = new CodexAppServer({ codexBin: o.codexBin, baseEnv: o.baseEnv, restartDelayMs: o.restartDelayMs, experimentalApi: true,
      isolatedHome: { root: isolatedHomeRoot(o.dataDir), stableDir: chatHomeDir(o.dataDir), realHome: realCodexHome(o.baseEnv ?? process.env) }, allowedMcpServers: [MCP_SERVER_NAME] });
    for (const [srv, name] of [[this.server, "codex-app-server.err"], [this.isolatedServer, "codex-app-server-isolated.err"]] as const) {
      const errLog = path.join(o.dataDir, name);
      srv.on("stderr", (d: string) => { try { fs.mkdirSync(o.dataDir, { recursive: true }); fs.appendFileSync(errLog, d); } catch {} });
      srv.on("notification", (method: string, params: any) => {
        if (method !== "account/rateLimits/updated") return;
        const q = normalizeCodexQuota(params);
        if (!q) return;
        this.latestQuota = { quota: q, raw: params };
        // account-level: attribute to the session whose turn started last
        const target = this.lastActive && this.sessions.has(this.lastActive) ? this.lastActive : [...this.sessions].at(-1);
        target?.pushQuota(q, params);
      });
    }
  }

  /** model/list (hidden=false only), all pages. The list is account-level, so the shared server serves chat sessions too. */
  async listModels() {
    await this.server.ensure();
    const out: { id: string; label: string; description?: string; isDefault?: boolean }[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 20; i++) {
      const r: any = await this.server.request("model/list", { includeHidden: false, limit: 100, ...(cursor ? { cursor } : {}) }, 20_000);
      for (const m of r?.data ?? []) {
        if (m.hidden) continue;
        const id = String(m.model ?? m.id);
        const efforts = (m.supportedReasoningEfforts ?? []).map((e: any) => String(e?.reasoningEffort ?? "")).filter(Boolean);
        out.push({ id, label: m.displayName || id, ...(m.description ? { description: m.description } : {}), ...(m.isDefault ? { isDefault: true } : {}),
          ...(efforts.length ? { efforts, ...(m.defaultReasoningEffort ? { defaultEffort: String(m.defaultReasoningEffort) } : {}) } : {}) });
      }
      cursor = r?.nextCursor ?? null;
      if (!cursor) break;
    }
    return out;
  }

  /** Resolved lazily (first chat thread) and cached; a failure fails that session start with the resolver's error. */
  codexPackageDir(): string {
    this.packageDir ??= this.o.codexPackageDir ?? resolveCodexPackageDir(this.o.codexBin, this.o.baseEnv ?? process.env);
    return this.packageDir;
  }

  noteActive(s: CodexSession) { this.lastActive = s; }
  forget(s: CodexSession) { this.sessions.delete(s); if (this.lastActive === s) this.lastActive = null; }

  validate(spec: Pick<SessionSpec, "role" | "profile">) {
    if (spec.profile === "dev") throw new Error("Codex chat sessions have no dev mode (no Edit/Write/Bash tool set can be hard-blocked selectively); use a Codex worker or Claude");
  }

  toolset(spec: Pick<SessionSpec, "role" | "profile" | "cwd" | "workerRole">): ToolsetInfo {
    if (isIsolatedSpec(spec)) {
      return { profile: spec.profile, configured_tools: ["shell (exec_command; sees only Codex's minimal system files)", "built-in Codex tools"],
        mcp_servers: [MCP_SERVER_NAME],
        sandbox: `permission profile '${CHAT_PERMISSION_PROFILE}' (allow list: :minimal + the codex package dir, read only; no project, no home, no network; host files are never writable; thread cwd = an empty per-session dir that the sandbox does not mount, so commands start in a private empty home)`,
        approval_policy: `${CHAT_APPROVAL} (every approval request auto-declined)`,
        notes: "isolated CODEX_HOME: user MCP servers, apps, plugins, skills and memories are not loaded; startup assertion terminates the thread if any MCP server other than maestro-ai appears" };
    }
    const s = codexThreadSettings({ profile: spec.profile, cwd: spec.cwd, workerRole: spec.workerRole });
    return { profile: spec.profile, configured_tools: ["shell (exec_command)", "apply_patch", "built-in Codex tools"],
      mcp_servers: [MCP_SERVER_NAME, "(user-configured Codex MCP servers load; they run outside the sandbox)"],
      sandbox: (s as any).sandbox ?? "permission profile 'chat'", approval_policy: `${s.approvalPolicy} + daemon policy: file changes inside the worktree are auto-accepted; every command asks you (with a risk label), because an accepted command runs outside the sandbox`,
      notes: spec.workerRole === "reviewer" ? "reviewer: read-only sandbox; every command / file change / extra-permission request is denied by the daemon (no card). Not enforceable for Codex: subagents (multi_agent) and the MCP servers Codex loads from the user's config"
        : spec.workerRole === "tester" ? "tester: workspace-write sandbox; file changes (apply_patch) are denied by the daemon, commands ask you as usual. Not enforceable: a command can still write files once you accept it"
        : "workspace-write sandbox; credential dirs are always declined" };
  }

  private async open(spec: SessionSpec, resumeId: string | null, sink: Sink) {
    this.validate(spec);
    const isolated = isIsolatedSpec(spec);
    let runCwd: string | undefined;
    if (isolated) { runCwd = path.join(this.dataDir, "sessions", spec.sessionId, "cwd"); fs.mkdirSync(runCwd, { recursive: true, mode: 0o700 }); }
    const settings = codexThreadSettings({ ...spec, runCwd, codexPackageDir: isolated ? this.codexPackageDir() : undefined });
    const s = new CodexSession(this, isolated ? this.isolatedServer : this.server, settings, sink, isolated, { mode: spec.permissionMode, effort: spec.effort });
    await s.open(resumeId);
    this.sessions.add(s);
    return s;
  }

  start(spec: SessionSpec, sink: Sink): Promise<AgentSession> { return this.open(spec, null, sink); }
  resume(spec: SessionSpec & { nativeId: string }, sink: Sink): Promise<AgentSession> { return this.open(spec, spec.nativeId, sink); }
  normalizeQuota(raw: unknown) { return normalizeCodexQuota(raw); }
  async shutdown() { await Promise.all([this.server.stop(), this.isolatedServer.stop()]); }
}
