import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { createAdapterRegistry } from "./agents/registry.ts";
import type { AdapterEvent, AdapterRegistry, AgentAdapter, AgentSession, Quota, SessionSpec } from "./agents/types.ts";
import type { AgentKind, EventRow, PermissionProfile, Role, SessionRow, SessionStatus, Store } from "./db.ts";

export interface PendingApproval {
  sessionId: string;
  requestId: string;
  toolName: string;
  input: any;
  description?: string;
  agentId?: string;
  agent?: AgentKind;
  ts: string;
}

/** Live (non-persisted) notifications pushed over SSE in addition to persisted events. */
export type LiveMessage =
  | { kind: "event"; event: EventRow }
  | { kind: "delta"; sessionId: string; text: string; parentToolUseId: string | null }
  | { kind: "session"; session: SessionRow }
  | { kind: "rate_limit"; info: any; agent: AgentKind; quota: Quota }
  | { kind: "approvals"; approvals: PendingApproval[] };

/** Per-session runtime state. A session holds a "slot" while its handle is alive or starting. */
interface Live {
  adapter: AgentAdapter;
  handle: AgentSession | null;
  starting: boolean;
  queue: string[];
  turnActive: boolean;
  raw: fs.WriteStream | null;
  idleTimer: NodeJS.Timeout | null;
  lastActive: number;
  stopReason: string | null;
}

export interface ManagerOptions {
  store: Store;
  dataDir: string;
  claudeBin: string;
  codexBin?: string;
  /** Default model for Claude sessions (M1: MAESTRO_DEFAULT_MODEL). */
  defaultModel?: string;
  defaultModels?: Partial<Record<AgentKind, string>>;
  baseEnv?: NodeJS.ProcessEnv;
  /** Adapter registry; defaults to the built-in Claude + Codex adapters. */
  adapters?: AdapterRegistry;
  /** Idle time before a live session goes dormant (design §4: 60 min). */
  idleMs?: number;
  /** Max live sessions (processes / loaded threads); overflow is queued FIFO (design §4, §8.4: 6). */
  maxRunning?: number;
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
    // list-priced estimate (Claude costBasis "list", m0-results B.1): reference only under a subscription.
    est_cost_usd_list: p.est_cost_usd_list + costDelta,
  };
}

function profileOf(s: Pick<SessionRow, "role" | "dev_mode">): PermissionProfile {
  return s.role === "worker" ? "worker" : s.dev_mode ? "dev" : "chat";
}

export class SessionManager extends EventEmitter {
  private live = new Map<string, Live>();
  private waitlist: string[] = []; // FIFO of queued session ids
  private approvals = new Map<string, PendingApproval>(); // key: sessionId/requestId
  /** Latest Claude rate_limit_event info (M1 shape, kept for compatibility). */
  rateLimit: any = null;
  /** Latest normalized quota per agent (top-bar icon). */
  quota: Partial<Record<AgentKind, Quota>> = {};
  readonly adapters: AdapterRegistry;
  readonly idleMs: number;
  readonly maxRunning: number;
  private readonly o: ManagerOptions;
  private shuttingDown = false;

  constructor(o: ManagerOptions) {
    super();
    this.o = o;
    this.adapters = o.adapters ?? createAdapterRegistry({ dataDir: o.dataDir, claudeBin: o.claudeBin, codexBin: o.codexBin, baseEnv: o.baseEnv });
    this.idleMs = o.idleMs ?? 60 * 60_000;
    this.maxRunning = Math.max(1, o.maxRunning ?? 6);
    o.store.markAllDormant();
    for (const [agent, ad] of this.adapters) {
      const last = o.store.latestEvent("rate_limit", agent);
      if (!last) continue;
      const raw = JSON.parse(last.payload);
      if (agent === "claude") this.rateLimit = raw;
      const q = ad.normalizeQuota(raw);
      if (q) this.quota[agent] = q;
    }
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
  private hasApprovals(id: string) { return [...this.approvals.values()].some((x) => x.sessionId === id); }

  private adapterFor(agent: string): AgentAdapter {
    const a = this.adapters.get(agent as AgentKind);
    if (!a) throw new Error(`unknown agent '${agent}' (available: ${[...this.adapters.keys()].join(", ")})`);
    return a;
  }

  createSession(p: { cwd: string; name?: string; model?: string; devMode?: boolean; agent?: string; role?: string }): SessionRow {
    const agent = (p.agent || "claude") as AgentKind;
    const adapter = this.adapterFor(agent);
    const role = (p.role || (agent === "codex" ? "worker" : "chat")) as Role;
    if (!["chat", "worker", "maestro"].includes(role)) throw new Error(`invalid role '${role}'`);
    if (role === "maestro") throw new Error("the Maestro role is not available yet (milestone M4)");
    const devMode = role === "chat" && !!p.devMode;
    adapter.validate({ role, profile: profileOf({ role, dev_mode: devMode ? 1 : 0 }) });
    const cwd = path.resolve(p.cwd);
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new Error(`not a directory: ${cwd}`);
    const model = p.model || this.o.defaultModels?.[agent] || (agent === "claude" ? this.o.defaultModel : undefined);
    const s = this.o.store.createSession({ cwd, name: p.name || path.basename(cwd), model, devMode, agent, role });
    this.publish({ kind: "session", session: s });
    return s;
  }

  toolInfo(s: SessionRow) {
    const profile = profileOf(s);
    const ad = this.adapters.get(s.agent);
    const t = ad?.toolset({ role: s.role, profile, cwd: s.cwd });
    return {
      agent: s.agent,
      role: s.role,
      profile,
      dev_mode: !!s.dev_mode,
      configured_tools: t?.configured_tools ?? [],
      // Actual tool list reported by the CLI (Claude init event; null until the first turn / unknown for Codex).
      init_tools: s.tools ? JSON.parse(s.tools) : null,
      mcp_servers: t?.mcp_servers ?? [],
      sandbox: t?.sandbox,
      approval_policy: t?.approval_policy,
      notes: t?.notes,
      capabilities: ad?.capabilities,
    };
  }

  /** Runtime view for the API: queue position etc. */
  runtimeInfo(id: string) {
    const l = this.live.get(id);
    const qi = this.waitlist.indexOf(id);
    return { live: !!l?.handle?.alive, starting: !!l?.starting, queued_messages: l?.queue.length ?? 0,
      queue_position: qi >= 0 ? qi + 1 : null, running: this.slotsUsed(), max_running: this.maxRunning,
      idle_minutes: this.idleMs / 60_000 };
  }

  private slotsUsed() {
    let n = 0;
    for (const l of this.live.values()) if (l.starting || l.handle?.alive) n++;
    return n;
  }

  private spec(s: SessionRow): SessionSpec {
    const profile = profileOf(s);
    return { sessionId: s.id, cwd: s.cwd, role: s.role, profile, model: s.model, nativeId: s.native_id, mcpServers: [],
      // G5: short fixed text; memory pointer arrives in M5.
      instructions: `You are running inside Maestro session "${s.name}" (agent ${s.agent}, role ${s.role}, profile ${profile}). Work only in ${s.cwd}.` };
  }

  sendMessage(id: string, text: string) {
    const s = this.o.store.getSession(id);
    if (!s) throw new Error("no such session");
    if (s.status === "archived") throw new Error("session archived");
    let live = this.live.get(id);
    if (!live) {
      live = { adapter: this.adapterFor(s.agent), handle: null, starting: false, queue: [], turnActive: false, raw: null,
        idleTimer: null, lastActive: Date.now(), stopReason: null };
      this.live.set(id, live);
    }
    live.queue.push(text);
    live.lastActive = Date.now();
    this.clearIdle(live);
    if (live.handle?.alive) { this.pump(id, live); return; }
    if (live.starting || this.waitlist.includes(id)) return; // message waits for the start / the slot
    this.activate(s, live);
  }

  /** Start or wake a session handle, or queue it when all slots are taken. */
  private activate(s: SessionRow, live: Live) {
    if (this.slotsUsed() >= this.maxRunning) {
      this.waitlist.push(s.id);
      this.record(s.id, { kind: "status", payload: { lifecycle: "queued", position: this.waitlist.length, running: this.slotsUsed(), max_running: this.maxRunning } });
      this.setStatus(s.id, "queued");
      this.evictIdle();
      return;
    }
    const wake = !!s.native_id && live.adapter.capabilities.supportsResume;
    live.starting = true;
    live.stopReason = null;
    if (wake) {
      this.record(s.id, { kind: "status", payload: { lifecycle: "waking", native_id: s.native_id, context_tokens: s.context_tokens } });
      this.setStatus(s.id, "waking");
    }
    const dir = path.join(this.o.dataDir, "sessions", s.id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    live.raw = fs.createWriteStream(path.join(dir, "raw.jsonl"), { flags: "a" });
    const sink = (e: AdapterEvent) => this.onAdapterEvent(s.id, live, e);
    const spec = this.spec(s);
    const p = wake ? live.adapter.resume({ ...spec, nativeId: s.native_id! }, sink) : live.adapter.start(spec, sink);
    p.then((handle) => {
      live.starting = false;
      live.handle = handle;
      if (this.shuttingDown) { handle.stop().catch(() => {}); return; }
      this.record(s.id, { kind: "status", payload: { ...handle.describe(), ...(wake ? { lifecycle: "woke" } : {}) } });
      if (live.queue.length) this.pump(s.id, live);
      else { this.setStatus(s.id, "idle"); this.armIdle(s.id, live); }
    }).catch((err: Error) => {
      live.starting = false;
      live.queue.length = 0;
      live.raw?.end(); live.raw = null;
      if (this.live.get(s.id) === live) this.live.delete(s.id);
      this.record(s.id, { kind: "error", payload: { start_failed: err.message, agent: s.agent, wake } });
      this.setStatus(s.id, "error");
      this.startNext();
    });
  }

  /** Free a slot for the head of the queue by sending the least recently used idle session to dormant. */
  private evictIdle() {
    let victim: [string, Live] | null = null;
    for (const [id, l] of this.live) {
      if (!l.handle?.alive || l.starting || l.turnActive || l.queue.length || l.stopReason || this.hasApprovals(id)) continue;
      if (!victim || l.lastActive < victim[1].lastActive) victim = [id, l];
    }
    if (!victim) return;
    const [id, l] = victim;
    l.stopReason = "evicted";
    this.clearIdle(l);
    this.record(id, { kind: "status", payload: { lifecycle: "dormant", reason: "slot needed by a queued session" } });
    l.handle!.stop().catch(() => {});
  }

  private startNext() {
    if (this.shuttingDown) return;
    while (this.waitlist.length && this.slotsUsed() < this.maxRunning) {
      const id = this.waitlist.shift()!;
      const s = this.o.store.getSession(id);
      const live = this.live.get(id);
      if (!s || !live || !live.queue.length) continue;
      this.activate(s, live);
    }
    if (this.waitlist.length) this.evictIdle();
  }

  private clearIdle(live: Live) { if (live.idleTimer) { clearTimeout(live.idleTimer); live.idleTimer = null; } }

  private armIdle(id: string, live: Live) {
    this.clearIdle(live);
    if (!live.handle?.alive || live.turnActive || live.queue.length || this.hasApprovals(id)) return;
    live.idleTimer = setTimeout(() => {
      live.idleTimer = null;
      if (!live.handle?.alive || live.turnActive || live.queue.length || this.hasApprovals(id)) return;
      live.stopReason = "idle";
      this.record(id, { kind: "status", payload: { lifecycle: "dormant", reason: "idle", idle_minutes: this.idleMs / 60_000 } });
      live.handle.stop().catch(() => {});
    }, this.idleMs);
    live.idleTimer.unref();
  }

  private pump(id: string, live: Live) {
    if (live.turnActive || !live.queue.length || !live.handle?.alive) return;
    const text = live.queue.shift()!;
    live.turnActive = true;
    live.lastActive = Date.now();
    this.clearIdle(live);
    this.record(id, { kind: "user_msg", trigger: "user", payload: { text }, text });
    try { live.handle.send(text); }
    catch (e: any) {
      live.turnActive = false;
      this.record(id, { kind: "error", payload: { send_failed: e.message } });
      this.setStatus(id, "error");
      return;
    }
    this.setStatus(id, "running");
  }

  respondApproval(sessionId: string, requestId: string, allow: boolean, message?: string) {
    const key = `${sessionId}/${requestId}`;
    const a = this.approvals.get(key);
    if (!a) throw new Error("no such pending approval");
    const live = this.live.get(sessionId);
    if (!live?.handle?.alive) throw new Error("session process is not running");
    live.handle.respondApproval(requestId, { allow, message });
    this.approvals.delete(key);
    this.record(sessionId, { kind: "approval_resp", trigger: "user", payload: { request_id: requestId, tool_name: a.toolName,
      behavior: allow ? "allow" : "deny", message: allow ? undefined : message || "Denied by user" } });
    this.publish({ kind: "approvals", approvals: this.listApprovals() });
    this.setStatus(sessionId, this.hasApprovals(sessionId) ? "awaiting_input" : "running");
  }

  /** Toolset is fixed at process start: restart with the new tool set and resume (design §6.3). */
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
    const qi = this.waitlist.indexOf(id);
    if (qi >= 0) {
      this.waitlist.splice(qi, 1);
      this.live.delete(id);
      const s = this.o.store.getSession(id);
      this.setStatus(id, s?.native_id ? "dormant" : "idle");
      return;
    }
    const live = this.live.get(id);
    if (live?.handle?.alive) {
      live.stopReason ??= "user";
      this.clearIdle(live);
      await live.handle.stop();
    }
  }

  async shutdown() {
    this.shuttingDown = true;
    for (const l of this.live.values()) this.clearIdle(l);
    await Promise.all([...this.live.keys()].map((id) => this.stopProcess(id)));
    await Promise.all([...this.adapters.values()].map((a) => a.shutdown().catch(() => {})));
  }

  private onAdapterEvent(id: string, live: Live, e: AdapterEvent) {
    switch (e.type) {
      case "raw":
        live.raw?.write(e.line + "\n");
        return;
      case "event":
        this.record(id, { kind: e.kind, payload: e.payload, text: e.text ?? null, parent_tool_use_id: e.parentToolUseId ?? null, agent_id: e.agentId ?? null });
        return;
      case "delta":
        this.publish({ kind: "delta", sessionId: id, text: e.text, parentToolUseId: e.parentToolUseId });
        return;
      case "native_id": {
        this.o.store.updateSession(id, { native_id: e.nativeId, ...(e.tools ? { tools: JSON.stringify(e.tools) } : {}) });
        this.record(id, { kind: "status", payload: { init: true, agent: live.adapter.agent, native_id: e.nativeId, tools: e.tools ?? null, ...(e.info ?? {}) } });
        this.publish({ kind: "session", session: this.o.store.getSession(id)! });
        if (live.handle?.alive && !live.turnActive) this.pump(id, live); // e.g. Codex thread resumed after app-server restart
        return;
      }
      case "approval_req": {
        const r = e.request;
        const a: PendingApproval = { sessionId: id, requestId: r.requestId, toolName: r.toolName, input: r.input,
          description: r.description, agentId: r.agentId, agent: live.adapter.agent, ts: new Date().toISOString() };
        this.approvals.set(`${id}/${r.requestId}`, a);
        this.clearIdle(live);
        this.record(id, { kind: "approval_req", agent_id: r.agentId ?? null, payload: r.payload,
          text: `${r.toolName} ${JSON.stringify(r.input)}`.slice(0, 2000) });
        this.publish({ kind: "approvals", approvals: this.listApprovals() });
        this.setStatus(id, "awaiting_input");
        return;
      }
      case "approvals_dropped": {
        let n = 0;
        for (const rid of e.requestIds) if (this.approvals.delete(`${id}/${rid}`)) n++;
        if (n) this.publish({ kind: "approvals", approvals: this.listApprovals() });
        return;
      }
      case "quota": {
        const agent = live.adapter.agent;
        this.quota[agent] = e.quota;
        if (agent === "claude") this.rateLimit = e.raw;
        this.record(id, { kind: "rate_limit", payload: e.raw });
        this.publish({ kind: "rate_limit", info: e.raw, agent, quota: e.quota });
        return;
      }
      case "turn_done": {
        const s = this.o.store.getSession(id)!;
        const total = sumUsage(s.total_usage ? JSON.parse(s.total_usage) : null, e.usage, e.costDeltaUsd);
        this.o.store.updateSession(id, { ...(e.contextTokens != null ? { context_tokens: e.contextTokens } : {}), total_usage: JSON.stringify(total) });
        this.record(id, { kind: "usage", payload: e.payload });
        if (e.isError && e.error !== undefined) this.record(id, { kind: "error", payload: e.error });
        live.turnActive = false;
        live.lastActive = Date.now();
        this.setStatus(id, this.hasApprovals(id) ? "awaiting_input" : e.isError ? "error" : "idle");
        this.pump(id, live);
        this.armIdle(id, live);
        if (this.waitlist.length) this.evictIdle(); // this session may now be idle and give its slot away
        return;
      }
      case "exit": {
        const dropped = [...this.approvals.keys()].filter((k) => k.startsWith(`${id}/`));
        for (const k of dropped) this.approvals.delete(k);
        if (dropped.length) this.publish({ kind: "approvals", approvals: this.listApprovals() });
        this.clearIdle(live);
        live.turnActive = false;
        live.queue.length = 0;
        live.handle = null;
        live.raw?.end(); live.raw = null;
        if (this.live.get(id) === live) this.live.delete(id);
        this.record(id, { kind: "status", payload: { ...(e.payload as object), ...(live.stopReason ? { reason: live.stopReason } : {}) } });
        this.setStatus(id, e.crashed ? "error" : "dormant");
        this.startNext();
        return;
      }
    }
  }
}
