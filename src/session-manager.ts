import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { ClaudeRunner, PROFILE_TOOLS, type RunnerEvent } from "./claude-runner.ts";
import type { EventRow, SessionRow, SessionStatus, Store } from "./db.ts";

export interface PendingApproval {
  sessionId: string;
  requestId: string;
  toolName: string;
  input: any;
  description?: string;
  agentId?: string;
  ts: string;
}

/** Live (non-persisted) notifications pushed over SSE in addition to persisted events. */
export type LiveMessage =
  | { kind: "event"; event: EventRow }
  | { kind: "delta"; sessionId: string; text: string; parentToolUseId: string | null }
  | { kind: "session"; session: SessionRow }
  | { kind: "rate_limit"; info: any }
  | { kind: "approvals"; approvals: PendingApproval[] };

interface Live {
  runner: ClaudeRunner;
  queue: string[];
  turnActive: boolean;
  raw: fs.WriteStream;
  lastCost: number; // result.total_cost_usd is cumulative per process
}

export interface ManagerOptions {
  store: Store;
  dataDir: string;
  claudeBin: string;
  defaultModel?: string;
  baseEnv?: NodeJS.ProcessEnv;
}

function sumUsage(prev: any, u: any, costDelta: number) {
  const p = prev ?? { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
    turns: 0, est_cost_usd_list: 0 };
  return {
    input_tokens: p.input_tokens + (u?.input_tokens ?? 0),
    output_tokens: p.output_tokens + (u?.output_tokens ?? 0),
    cache_read_input_tokens: p.cache_read_input_tokens + (u?.cache_read_input_tokens ?? 0),
    cache_creation_input_tokens: p.cache_creation_input_tokens + (u?.cache_creation_input_tokens ?? 0),
    turns: p.turns + 1,
    // list-priced estimate (costBasis "list", m0-results B.1): reference only under a subscription.
    est_cost_usd_list: p.est_cost_usd_list + costDelta,
  };
}

function textOf(content: any): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b: any) => (b?.type === "text" ? b.text : "")).filter(Boolean).join("\n");
}

export class SessionManager extends EventEmitter {
  private live = new Map<string, Live>();
  private approvals = new Map<string, PendingApproval>(); // key: sessionId/requestId
  rateLimit: any = null;
  private readonly o: ManagerOptions;

  constructor(o: ManagerOptions) {
    super();
    this.o = o;
    o.store.markAllDormant();
    const last = o.store.latestEvent("rate_limit");
    if (last) this.rateLimit = JSON.parse(last.payload);
  }

  private publish(m: LiveMessage) { this.emit("live", m); }

  private record(sessionId: string, e: Omit<Parameters<Store["appendEvent"]>[0], "session_id">) {
    const row = this.o.store.appendEvent({ session_id: sessionId, ...e });
    this.publish({ kind: "event", event: row });
    return row;
  }

  private setStatus(id: string, status: SessionStatus, extra: Partial<SessionRow> = {}) {
    const before = this.o.store.getSession(id);
    this.o.store.updateSession(id, { status, ...extra });
    if (before?.status !== status) this.record(id, { kind: "status", payload: { status } });
    this.publish({ kind: "session", session: this.o.store.getSession(id)! });
  }

  listApprovals(): PendingApproval[] { return [...this.approvals.values()]; }

  createSession(p: { cwd: string; name?: string; model?: string; devMode?: boolean }): SessionRow {
    const cwd = path.resolve(p.cwd);
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new Error(`not a directory: ${cwd}`);
    const s = this.o.store.createSession({ cwd, name: p.name || path.basename(cwd), model: p.model || this.o.defaultModel,
      devMode: !!p.devMode });
    this.publish({ kind: "session", session: s });
    return s;
  }

  toolInfo(s: SessionRow) {
    const profile = s.dev_mode ? "dev" : "chat";
    return {
      role: s.role,
      profile,
      dev_mode: !!s.dev_mode,
      configured_tools: PROFILE_TOOLS[profile],
      // Actual tool list reported by the CLI's latest init event (null until the first turn).
      init_tools: s.tools ? JSON.parse(s.tools) : null,
      mcp_servers: [],
    };
  }

  private ensureRunner(s: SessionRow): Live {
    const existing = this.live.get(s.id);
    if (existing?.runner.alive) return existing;
    const runner = new ClaudeRunner({
      claudeBin: this.o.claudeBin, cwd: s.cwd, profile: s.dev_mode ? "dev" : "chat", model: s.model,
      resumeId: s.native_id, baseEnv: this.o.baseEnv,
    });
    const dir = path.join(this.o.dataDir, "sessions", s.id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const raw = fs.createWriteStream(path.join(dir, "raw.jsonl"), { flags: "a" });
    const live: Live = { runner, queue: [], turnActive: false, raw, lastCost: 0 };
    this.live.set(s.id, live);
    runner.on("raw", (line: string) => raw.write(line + "\n"));
    runner.on("event", (e: RunnerEvent) => this.onRunnerEvent(s.id, live, e));
    runner.start();
    this.record(s.id, { kind: "status", payload: { process: "started", pid: runner.pid, args: runner.args } });
    return live;
  }

  sendMessage(id: string, text: string) {
    const s = this.o.store.getSession(id);
    if (!s) throw new Error("no such session");
    if (s.status === "archived") throw new Error("session archived");
    const live = this.ensureRunner(s);
    live.queue.push(text);
    this.pump(id, live);
  }

  private pump(id: string, live: Live) {
    if (live.turnActive || !live.queue.length || !live.runner.alive) return;
    const text = live.queue.shift()!;
    live.turnActive = true;
    this.record(id, { kind: "user_msg", trigger: "user", payload: { text }, text });
    live.runner.sendUserMessage(text);
    this.setStatus(id, "running");
  }

  respondApproval(sessionId: string, requestId: string, allow: boolean, message?: string) {
    const key = `${sessionId}/${requestId}`;
    const a = this.approvals.get(key);
    if (!a) throw new Error("no such pending approval");
    const live = this.live.get(sessionId);
    if (!live?.runner.alive) throw new Error("session process is not running");
    live.runner.respondPermission(requestId, { allow, message });
    this.approvals.delete(key);
    this.record(sessionId, { kind: "approval_resp", trigger: "user", payload: { request_id: requestId, tool_name: a.toolName,
      behavior: allow ? "allow" : "deny", message: allow ? undefined : message || "Denied by user" } });
    this.publish({ kind: "approvals", approvals: this.listApprovals() });
    const stillWaiting = [...this.approvals.values()].some((x) => x.sessionId === sessionId);
    this.setStatus(sessionId, stillWaiting ? "awaiting_input" : "running");
  }

  /** Toolset is fixed at process start: restart with the new --tools and --resume (design §6.3). */
  async setDevMode(id: string, enabled: boolean) {
    const s = this.o.store.getSession(id);
    if (!s) throw new Error("no such session");
    if (s.role !== "chat") throw new Error("dev mode only applies to chat sessions");
    await this.stopProcess(id);
    this.o.store.updateSession(id, { dev_mode: enabled ? 1 : 0, permission_profile: enabled ? "dev" : "chat" });
    this.record(id, { kind: "status", payload: { dev_mode: enabled, note: "process restarts with --resume on next message" } });
    this.publish({ kind: "session", session: this.o.store.getSession(id)! });
  }

  async stopProcess(id: string) {
    const live = this.live.get(id);
    if (live?.runner.alive) await live.runner.stop();
  }

  async shutdown() {
    await Promise.all([...this.live.keys()].map((id) => this.stopProcess(id)));
  }

  private onRunnerEvent(id: string, live: Live, e: RunnerEvent) {
    switch (e.type) {
      case "init": {
        this.o.store.updateSession(id, { native_id: e.sessionId, tools: JSON.stringify(e.tools) });
        this.record(id, { kind: "status", payload: { init: true, native_id: e.sessionId, tools: e.tools, model: e.model,
          mcp_servers: e.raw.mcp_servers, permissionMode: e.raw.permissionMode, apiKeySource: e.raw.apiKeySource } });
        this.publish({ kind: "session", session: this.o.store.getSession(id)! });
        return;
      }
      case "text_delta":
        this.publish({ kind: "delta", sessionId: id, text: e.text, parentToolUseId: e.parentToolUseId });
        return;
      case "assistant": {
        const m = e.raw;
        const common = { parent_tool_use_id: m.parent_tool_use_id ?? null, agent_id: m.agent_id ?? null };
        for (const b of m.message?.content ?? []) {
          if (b.type === "text" && b.text) {
            this.record(id, { ...common, kind: m.agent_id ? "subagent" : "assistant_msg", payload: { text: b.text, id: m.message.id }, text: b.text });
          } else if (b.type === "tool_use") {
            this.record(id, { ...common, kind: "tool_use", payload: { id: b.id, name: b.name, input: b.input }, text: `${b.name} ${JSON.stringify(b.input)}`.slice(0, 2000) });
          }
        }
        return;
      }
      case "user": {
        const m = e.raw;
        for (const b of Array.isArray(m.message?.content) ? m.message.content : []) {
          if (b.type === "tool_result") {
            const t = textOf(b.content);
            this.record(id, { kind: "tool_result", parent_tool_use_id: m.parent_tool_use_id ?? null, agent_id: m.agent_id ?? null,
              payload: { tool_use_id: b.tool_use_id, is_error: !!b.is_error, content: t.slice(0, 4000) }, text: t.slice(0, 2000) });
          }
        }
        return;
      }
      case "permission_request": {
        const a: PendingApproval = { sessionId: id, requestId: e.requestId, toolName: e.toolName, input: e.input,
          description: e.description, agentId: e.agentId, ts: new Date().toISOString() };
        this.approvals.set(`${id}/${e.requestId}`, a);
        this.record(id, { kind: "approval_req", agent_id: e.agentId ?? null, payload: e.raw,
          text: `${e.toolName} ${JSON.stringify(e.input)}`.slice(0, 2000) });
        this.publish({ kind: "approvals", approvals: this.listApprovals() });
        this.setStatus(id, "awaiting_input");
        return;
      }
      case "rate_limit": {
        this.rateLimit = e.info;
        this.record(id, { kind: "rate_limit", payload: e.info });
        this.publish({ kind: "rate_limit", info: e.info });
        return;
      }
      case "result": {
        const r = e.raw;
        const s = this.o.store.getSession(id)!;
        const u = r.usage ?? {};
        const context = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0);
        const cost = typeof r.total_cost_usd === "number" ? r.total_cost_usd : live.lastCost;
        const total = sumUsage(s.total_usage ? JSON.parse(s.total_usage) : null, u, Math.max(0, cost - live.lastCost));
        live.lastCost = cost;
        this.o.store.updateSession(id, { context_tokens: context, total_usage: JSON.stringify(total) });
        this.record(id, { kind: "usage", payload: { subtype: r.subtype, is_error: r.is_error, usage: u, modelUsage: r.modelUsage,
          total_cost_usd: r.total_cost_usd, permission_denials: r.permission_denials, num_turns: r.num_turns,
          terminal_reason: r.terminal_reason, stop_reason: r.stop_reason, result: typeof r.result === "string" ? r.result.slice(0, 2000) : undefined } });
        if (r.is_error) this.record(id, { kind: "error", payload: { subtype: r.subtype, result: r.result, errors: r.errors } });
        live.turnActive = false;
        const waiting = [...this.approvals.values()].some((x) => x.sessionId === id);
        this.setStatus(id, waiting ? "awaiting_input" : r.is_error ? "error" : "idle");
        this.pump(id, live);
        return;
      }
      case "system": {
        const sub = e.subtype;
        if (sub.startsWith("task_") || sub === "background_tasks_changed") {
          this.record(id, { kind: "subagent", payload: e.raw, agent_id: e.raw.task_id ?? null });
        }
        return; // other system events only go to raw.jsonl
      }
      case "stderr":
        this.record(id, { kind: "error", payload: { stderr: e.text.slice(0, 4000) } });
        return;
      case "parse_error":
        this.record(id, { kind: "error", payload: { parse_error: e.line.slice(0, 2000) } });
        return;
      case "exit": {
        for (const rid of e.pendingRequestIds) this.approvals.delete(`${id}/${rid}`);
        if (e.pendingRequestIds.length) this.publish({ kind: "approvals", approvals: this.listApprovals() });
        const wasActive = live.turnActive;
        live.turnActive = false;
        live.queue.length = 0;
        live.raw.end();
        if (this.live.get(id) === live) this.live.delete(id);
        this.record(id, { kind: "status", payload: { process: "exited", code: e.code, signal: e.signal } });
        const crashed = wasActive && e.signal == null && e.code !== 0;
        this.setStatus(id, crashed ? "error" : "dormant");
        return;
      }
    }
  }
}
