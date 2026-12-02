import fs from "node:fs";
import path from "node:path";
import { ClaudeRunner, claudeTools, MCP_TOKEN_ENV, sandboxDenyRead, type RunnerEvent, type SandboxOptions } from "../claude-runner.ts";
import type { PermissionMode } from "../policy.ts";
import type { AgentImage } from "../attachments.ts";
import type {
  AdapterEvent, AgentAdapter, AgentSession, ApprovalDecision, Capabilities, Quota, SessionSpec, Sink, ToolsetInfo,
} from "./types.ts";

function textOf(content: any): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b: any) => (b?.type === "text" ? b.text : "")).filter(Boolean).join("\n");
}

export function normalizeClaudeQuota(info: any): Quota | null {
  if (!info || typeof info !== "object") return null;
  const w = info.unifiedWindows ?? {};
  const windows = Object.entries(w).filter(([, v]: any) => typeof v?.utilization === "number")
    .map(([name, v]: any) => ({ name, used: v.utilization, resetsAt: v.resetsAt ?? null }));
  return { agent: "claude", windows, status: info.status ?? null, reached: info.status === "rejected" ? info.rateLimitType ?? "rejected" : null };
}

export interface ClaudeAdapterOptions {
  claudeBin: string;
  dataDir: string;
  baseEnv?: NodeJS.ProcessEnv;
  /** MAESTRO_CLAUDE_SANDBOX (default off): worker sessions run Bash inside Claude Code's own sandbox (m0-results Q). */
  sandbox?: { enabled: boolean; denyRead?: string[]; allowRead?: string[] };
}

/** One `claude -p` stream-json process per live session (wraps ClaudeRunner; parses its stream into normalized events). */
class ClaudeSession implements AgentSession {
  private readonly runner: ClaudeRunner;
  private readonly sink: Sink;
  private turnActive = false;
  private initModel: string | null = null;
  private lastCall: any = null; // usage of the latest top-level assistant message (the last API call of the turn)
  private lastCost = 0; // result.total_cost_usd is cumulative per process
  private cliMode: string;
  private manual: boolean;

  constructor(runner: ClaudeRunner, sink: Sink, mode: PermissionMode = "accept_edits") {
    this.cliMode = mode === "plan" ? "plan" : "default";
    this.manual = mode === "manual";
    this.runner = runner;
    this.sink = sink;
    runner.on("raw", (line: string) => sink({ type: "raw", line }));
    runner.on("event", (e: RunnerEvent) => this.onRunnerEvent(e));
  }

  get alive() { return this.runner.alive; }
  describe() { return { process: "started", pid: this.runner.pid, args: this.runner.args }; }
  send(text: string, images?: AgentImage[]) { this.runner.sendUserMessage(text, images); this.turnActive = true; }
  respondApproval(requestId: string, d: ApprovalDecision) { this.runner.respondPermission(requestId, d); }
  stop() { return this.runner.stop(); }
  /** plan <-> default (the CLI's own name for our non-plan modes) over control_request (m0-results K.2); effort is a CLI flag, so a change needs a process restart. */
  configure(c: { mode?: PermissionMode; effort?: string | null }) {
    if (c.effort !== undefined) return { applied: false, restart: true, note: "Claude effort is a startup flag: it applies when the session process restarts (next wake)" };
    if (c.mode === undefined) return { applied: true };
    // manual = --settings ask rules, a startup flag: crossing that boundary needs a restart (the manager does it when idle)
    if ((c.mode === "manual") !== this.manual) return { applied: false, restart: true, note: "manual mode is applied by restarting the CLI process (--resume) when it is idle" };
    const want = c.mode === "plan" ? "plan" : "default";
    if (want === this.cliMode) return { applied: true };
    this.runner.setPermissionMode(want);
    this.cliMode = want;
    return { applied: true };
  }

  /** Ask the CLI for its own category breakdown (get_context_usage, m0-results U) after a turn; best effort, nothing is invented when it fails. */
  private async reportContext() {
    const r = await this.runner.controlRequest("get_context_usage");
    const cats = Array.isArray(r?.categories) ? r.categories.filter((c: any) => c && typeof c.id === "string" && typeof c.tokens === "number") : [];
    if (!cats.length || typeof r.totalTokens !== "number" || typeof r.maxTokens !== "number") return;
    this.sink({ type: "context_breakdown", breakdown: { total: r.totalTokens, max: r.maxTokens, at: new Date().toISOString(),
      categories: cats.map((c: any) => ({ id: c.id, name: String(c.name ?? c.id), tokens: c.tokens, kind: String(c.kind ?? "used") })) } });
  }

  private ev(kind: Extract<AdapterEvent, { type: "event" }>["kind"], payload: unknown, extra: { text?: string | null; parentToolUseId?: string | null; agentId?: string | null } = {}) {
    this.sink({ type: "event", kind, payload, ...extra });
  }

  private onRunnerEvent(e: RunnerEvent) {
    switch (e.type) {
      case "init":
        this.initModel = typeof e.model === "string" ? e.model : null;
        this.sink({ type: "native_id", nativeId: e.sessionId, tools: e.tools,
          info: { model: e.model, mcp_servers: e.raw.mcp_servers, permissionMode: e.raw.permissionMode, apiKeySource: e.raw.apiKeySource } });
        return;
      case "text_delta":
        this.sink({ type: "delta", text: e.text, parentToolUseId: e.parentToolUseId });
        return;
      case "assistant": {
        const m = e.raw;
        if (!m.parent_tool_use_id && !m.agent_id && m.message?.usage) this.lastCall = m.message.usage;
        const common = { parentToolUseId: m.parent_tool_use_id ?? null, agentId: m.agent_id ?? null };
        for (const b of m.message?.content ?? []) {
          if (b.type === "text" && b.text) {
            this.ev(m.agent_id ? "subagent" : "assistant_msg", { text: b.text, id: m.message.id }, { ...common, text: b.text });
          } else if (b.type === "tool_use") {
            this.ev("tool_use", { id: b.id, name: b.name, input: b.input }, { ...common, text: `${b.name} ${JSON.stringify(b.input)}`.slice(0, 2000) });
          }
        }
        return;
      }
      case "user": {
        const m = e.raw;
        for (const b of Array.isArray(m.message?.content) ? m.message.content : []) {
          if (b.type === "tool_result") {
            const t = textOf(b.content);
            this.ev("tool_result", { tool_use_id: b.tool_use_id, is_error: !!b.is_error, content: t.slice(0, 4000) },
              { parentToolUseId: m.parent_tool_use_id ?? null, agentId: m.agent_id ?? null, text: t.slice(0, 2000) });
          }
        }
        return;
      }
      case "permission_request": {
        const r = e.raw?.request ?? {};
        const str = (v: unknown) => (typeof v === "string" && v ? v : null);
        this.sink({ type: "approval_req", request: { requestId: e.requestId, toolName: e.toolName, input: e.input,
          description: e.description, agentId: e.agentId, payload: e.raw,
          hints: { toolUseId: str(e.toolUseId), blockedPath: str(r.blocked_path), decisionReason: str(r.decision_reason), decisionReasonType: str(r.decision_reason_type) } } });
        return;
      }
      case "rate_limit": {
        const q = normalizeClaudeQuota(e.info);
        if (q) this.sink({ type: "quota", quota: q, raw: e.info });
        return;
      }
      case "result": {
        const r = e.raw;
        const u = r.usage ?? {};
        // result.usage is the SUM over every API call of the turn (m0-results T.1), so cache reads are counted once per call. What
        // fills the window is the prompt of the LAST call (+ its output, which becomes the next prompt): the CLI's own last
        // `iterations` entry, else the last top-level assistant message usage, else (no better data) the summed usage.
        const it = Array.isArray(u.iterations) && u.iterations.length ? u.iterations[u.iterations.length - 1] : null;
        const lc = it ?? this.lastCall ?? u;
        this.lastCall = null;
        const context = (lc.input_tokens ?? 0) + (lc.cache_read_input_tokens ?? 0) + (lc.cache_creation_input_tokens ?? 0) + (lc.output_tokens ?? 0);
        const mu = r.modelUsage && typeof r.modelUsage === "object" ? r.modelUsage : {};
        const mine = this.initModel && typeof mu[this.initModel]?.contextWindow === "number" ? mu[this.initModel] : Object.values<any>(mu).find((x) => typeof x?.contextWindow === "number");
        const contextWindow: number | null = mine ? mine.contextWindow : null;
        const cost = typeof r.total_cost_usd === "number" ? r.total_cost_usd : this.lastCost;
        const costDelta = Math.max(0, cost - this.lastCost);
        this.lastCost = cost;
        this.turnActive = false;
        void this.reportContext();
        this.sink({ type: "turn_done", contextTokens: context, contextWindow, costDeltaUsd: costDelta, isError: !!r.is_error,
          usage: { input_tokens: u.input_tokens ?? 0, output_tokens: u.output_tokens ?? 0,
            cache_read_input_tokens: u.cache_read_input_tokens ?? 0, cache_creation_input_tokens: u.cache_creation_input_tokens ?? 0 },
          payload: { subtype: r.subtype, is_error: r.is_error, usage: u, modelUsage: r.modelUsage,
            total_cost_usd: r.total_cost_usd, permission_denials: r.permission_denials, num_turns: r.num_turns,
            terminal_reason: r.terminal_reason, stop_reason: r.stop_reason, result: typeof r.result === "string" ? r.result.slice(0, 2000) : undefined },
          error: r.is_error ? { subtype: r.subtype, result: r.result, errors: r.errors } : undefined });
        return;
      }
      case "system": {
        const sub = e.subtype;
        if (sub === "status" && typeof e.raw?.permissionMode === "string" && e.raw.permissionMode !== this.cliMode) {
          // e.g. ExitPlanMode approved: the CLI switched itself back to default (m0-results K.2)
          this.cliMode = e.raw.permissionMode;
          this.sink({ type: "cli_mode", mode: e.raw.permissionMode });
        }
        if (sub.startsWith("task_") || sub === "background_tasks_changed") this.ev("subagent", e.raw, { agentId: e.raw.task_id ?? null });
        return; // other system events only go to raw.jsonl
      }
      case "stderr":
        this.ev("error", { stderr: e.text.slice(0, 4000) });
        return;
      case "parse_error":
        this.ev("error", { parse_error: e.line.slice(0, 2000) });
        return;
      case "exit": {
        if (e.pendingRequestIds.length) this.sink({ type: "approvals_dropped", requestIds: e.pendingRequestIds });
        const crashed = this.turnActive && e.signal == null && e.code !== 0;
        this.turnActive = false;
        this.sink({ type: "exit", crashed, payload: { process: "exited", code: e.code, signal: e.signal } });
        return;
      }
    }
  }
}

export class ClaudeAdapter implements AgentAdapter {
  readonly agent = "claude" as const;
  readonly capabilities: Capabilities = {
    supportsResume: true,
    supportsMidTurnInput: false, // messages queue until the turn's result
    supportsApprovals: true,
    emitsSubagentEvents: true,
    reportsQuota: true,
    supportsMcp: true,
    supportsHardToolBlock: true, // --tools allowlist + --strict-mcp-config (S1/S3)
    supportsPlanMode: true, // control_request set_permission_mode (m0-results K.2)
    supportsImages: true, // stream-json user message with base64 image blocks (m0-results R.1)
  };
  private readonly o: ClaudeAdapterOptions;
  constructor(o: ClaudeAdapterOptions) { this.o = o; }

  validate(_spec: Pick<SessionSpec, "role" | "profile">) { /* all roles supported */ }

  toolset(spec: Pick<SessionSpec, "role" | "profile" | "cwd" | "workerRole">): ToolsetInfo {
    return { profile: spec.profile, configured_tools: claudeTools(spec.profile, spec.workerRole), mcp_servers: ["maestro-ai (strict: no other MCP server)"],
      ...(this.sandboxFor(spec) ? { sandbox: this.sandboxFor(spec)!.autoAllow ? "Claude Bash sandbox (bubblewrap): sandboxed commands run without a card; writes only in the worktree + its git metadata, network per host with a card, escapes disabled; the session refuses to start when the sandbox is unavailable" : "Claude Bash sandbox (bubblewrap) enabled but commands still go through the policy cards; the session refuses to start when the sandbox is unavailable" } : {}),
      ...(spec.profile === "chat" ? {} : { approval_policy: "stdio, decided by the daemon policy: writes inside the session dir and read-only commands are auto-allowed; protected files, paths outside, network, installs and other risky commands ask you; credential dirs are denied" }),
      ...(spec.profile === "worker" && spec.workerRole === "reviewer" ? { notes: "reviewer: read-only. No Write/Edit/Agent; Bash only for the read-only allowlist (git status/diff/log/show, ls, cat, grep, ...), every other command is denied by the daemon without a card" } : {}),
      ...(spec.profile === "worker" && spec.workerRole === "tester" ? { notes: "tester: reads + runs commands; no Write/Edit/Agent. Bash asks as usual (allow-list/project rules cover test commands); the daemon cannot stop a command from writing files" } : {}) };
  }

  /** Sandbox settings for a session, or null: only worker profiles, only when MAESTRO_CLAUDE_SANDBOX is on. Reviewer / tester / manual keep every Bash request going to the policy. */
  private sandboxFor(spec: Pick<SessionSpec, "profile" | "workerRole" | "permissionMode">): SandboxOptions | null {
    const sb = this.o.sandbox;
    if (!sb?.enabled || spec.profile !== "worker") return null;
    const autoAllow = (spec.workerRole ?? "worker") === "worker" && spec.permissionMode !== "manual";
    return { autoAllow, denyRead: sandboxDenyRead(this.o.dataDir, sb.denyRead), allowRead: sb.allowRead };
  }

  private open(spec: SessionSpec, resumeId: string | null, sink: Sink): AgentSession {
    let mcpConfigPath: string | null = null;
    const extraEnv: Record<string, string> = {};
    const allowedTools: string[] = [];
    if (spec.mcpServers?.length) {
      if (spec.mcpServers.length > 1) throw new Error("only one MCP server (maestro-ai) is supported per session");
      const m = spec.mcpServers[0];
      const dir = path.join(this.o.dataDir, "run");
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      mcpConfigPath = path.join(dir, `mcp-${spec.sessionId}.json`);
      // OBSERVED (2.1.329): --mcp-config expands ${VAR} in headers from the CLI's own env, so the file carries only the
      // placeholder and the token lives in this child's env (never on disk, never in the recorded args).
      const mcpServers = { [m.name]: { type: "http", url: m.url, headers: { Authorization: `Bearer \${${MCP_TOKEN_ENV}}` } } };
      fs.writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers }), { mode: 0o600 });
      extraEnv[MCP_TOKEN_ENV] = m.token;
      for (const t of m.tools) allowedTools.push(`mcp__${m.name}__${t}`);
    }
    const runner = new ClaudeRunner({ claudeBin: this.o.claudeBin, cwd: spec.cwd, profile: spec.profile, workerRole: spec.workerRole, model: spec.model,
      resumeId, baseEnv: this.o.baseEnv, appendSystemPrompt: spec.instructions || null, mcpConfigPath, allowedTools, extraEnv,
      planMode: spec.permissionMode === "plan", effort: spec.effort, manual: spec.permissionMode === "manual", sandbox: this.sandboxFor(spec) });
    const s = new ClaudeSession(runner, sink, spec.permissionMode);
    runner.start();
    return s;
  }

  async start(spec: SessionSpec, sink: Sink) { return this.open(spec, null, sink); }
  async resume(spec: SessionSpec & { nativeId: string }, sink: Sink) { return this.open(spec, spec.nativeId, sink); }
  normalizeQuota(raw: unknown) { return normalizeClaudeQuota(raw); }
  async shutdown() {}
}
