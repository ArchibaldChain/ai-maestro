import type http from "node:http";
import { MCP_SERVER_NAME } from "./config.ts";
import type { EventRow, Role, SessionRow, Store } from "./db.ts";
import { MAESTRO_PROJECT, type PendingApproval, type SessionManager } from "./session-manager.ts";
import { UNTRUSTED_NOTE, digestText, stripCtrl } from "./digest.ts";

/**
 * The daemon's own MCP server "maestro-ai" (design §2, §5), streamable HTTP at MCP_PATH on the daemon's listeners.
 * - Every request carries `Authorization: Bearer <per-session token>`; the token maps to exactly one live session
 *   (minted when its process/thread starts, revoked when it exits, memory only). The UI token is not accepted here and
 *   session tokens are not accepted by /api (server.ts).
 * - Stateless JSON responses (no SSE stream, no Mcp-Session-Id): GET/DELETE answer 405, which the spec allows.
 * - Tool sets per role (design §5.5): chat = spawn group + archive/unarchive (descendants) + search_history; worker = report_result only.
 * - Every target session is checked deterministically against the caller's descendants (parent_session_id chain).
 * - G4: every tool result is <= MAX_RESULT chars.
 */

export const MCP_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
export const MAX_RESULT = 2000;
const SERVER_VERSION = "0.3.0";

interface ToolDef { name: string; description: string; inputSchema: Record<string, unknown> }

const idArg = { session_id: { type: "string", description: "Sub-session id (from spawn_subsession / list_children)" } };

export const TOOLS: Record<string, ToolDef> = {
  spawn_subsession: {
    name: "spawn_subsession",
    description: "Start a sub-session on a task (default worker_role worker: read/write tools in its own worktree, risky requests go to the user; reviewer: read-only; tester: reads and runs test commands, no source edits). Returns its id at once; it runs in the background. In a git project it gets its own worktree + branch by default. By default it is a task worker: it does the task, calls report_result and goes dormant. Set interactive:true when the user wants to talk with the sub-session directly (e.g. \"open a Claude and a Codex conversation\"): it stays a normal conversation the user opens in the UI and types to, it need not call report_result, and the user's own messages do not wake you (your send_to_session messages and its report_result still do). With interactive:true the task may be omitted: no first turn is run and the sub-session waits for the user's first message. A Codex interactive sub-session is still a worker-class session (sandboxed, approval cards go to the user).",
    inputSchema: { type: "object", required: [], additionalProperties: false, properties: {
      task: { type: "string", description: "Complete instructions; this is the worker's first message. Required unless interactive:true" },
      interactive: { type: "boolean", description: "Conversational sub-session the user can chat with directly (default false = task worker). task becomes optional." },
      agent: { type: "string", enum: ["claude", "codex"], description: "Default: same as yours" },
      model: { type: "string", description: "Default: yours (same agent) or the agent default" },
      name: { type: "string", description: "Short unique name (letters, digits, . _ -); also the worktree/branch name" },
      worktree: { type: "boolean", description: "Git projects: own worktree (default true)" },
      worker_role: { type: "string", enum: ["worker", "reviewer", "tester"], description: "Default worker. reviewer: read-only code review (give it only the task and the branch/diff to review, not the author's reasoning); tester: runs tests, never edits source" },
      wake_when_done: { type: "boolean", description: "Get a short message when it finishes a turn (default false: poll list_children/read_session)" },
    } },
  },
  list_children: {
    name: "list_children",
    description: "List your sub-sessions: id, name, agent, status, branch, last_activity, last report line, and pending (the open approval request or question: request_id, risk, what, wait_s).",
    inputSchema: { type: "object", additionalProperties: false, properties: { recursive: { type: "boolean", description: "Include deeper descendants" } } },
  },
  read_session: {
    name: "read_session",
    description: "Read a descendant: summary (report, last reply, pending requests with full details) by default; full:true pages through the transcript (pass next_cursor as after_seq).",
    inputSchema: { type: "object", required: ["session_id"], additionalProperties: false, properties: {
      ...idArg, full: { type: "boolean" }, after_seq: { type: "integer", description: "Cursor for full:true" } } },
  },
  send_to_session: {
    name: "send_to_session",
    description: "Queue a message to a descendant (wakes it if dormant; runs after its current turn).",
    inputSchema: { type: "object", required: ["session_id", "message"], additionalProperties: false, properties: { ...idArg, message: { type: "string" },
      wake: { type: "boolean", description: "Maestro role only: must be true to wake a dormant session (costs a resume)" } } },
  },
  stop_session: {
    name: "stop_session",
    description: "Interrupt and stop a descendant and all of its own sub-sessions (process stops, data kept; send_to_session wakes it again).",
    inputSchema: { type: "object", required: ["session_id"], additionalProperties: false, properties: { ...idArg } },
  },
  archive_session: {
    name: "archive_session",
    description: "Archive a finished descendant and its sub-sessions: hidden from the UI lists, never wakes; nothing is deleted (worktree and branch stay, the user can unarchive). Only after reading its report; not while it has open questions or unmerged work the user has not been told about. If unsure, leave it. Refuses while something runs unless stop:true.",
    inputSchema: { type: "object", required: ["session_id"], additionalProperties: false, properties: { ...idArg, stop: { type: "boolean", description: "Stop running sessions in the subtree first" } } },
  },
  unarchive_session: {
    name: "unarchive_session",
    description: "Undo archive_session for a descendant (and the sub-sessions archived with it).",
    inputSchema: { type: "object", required: ["session_id"], additionalProperties: false, properties: { ...idArg } },
  },
  approve_request: {
    name: "approve_request",
    description: "Answer an approval request of one of your sub-sessions that was sent to you as a message starting with '[approval request from subsession ...]'. Only medium-risk requests of sub-sessions in Auto permission mode are ever sent to you; system-level (high-risk) requests always go to the user. Allow only what the task clearly needs; deny when unsure (the user is asked if you do not answer in time).",
    inputSchema: { type: "object", required: ["session_id", "request_id", "allow"], additionalProperties: false, properties: {
      ...idArg, request_id: { type: "string", description: "request_id from the notice" }, allow: { type: "boolean" },
      message: { type: "string", description: "Optional: shown to the sub-session when you deny (say what to do instead)" } } },
  },
  search_history: {
    name: "search_history",
    description: "Full-text search over your own and your descendants' history, plus the history of the session you were continued from (see the handoff brief). Returns short snippets with seq.",
    inputSchema: { type: "object", required: ["query"], additionalProperties: false, properties: {
      query: { type: "string" }, session_id: { type: "string", description: "Limit to yourself or one descendant" },
      limit: { type: "integer", minimum: 1, maximum: 20, description: "Default 5" } } },
  },
  list_sessions: {
    name: "list_sessions",
    description: "List all sessions across projects: id, project, name, agent, status, needs_input (waiting for the user), one-line goal, mine (you started it).",
    inputSchema: { type: "object", additionalProperties: false, properties: { project: { type: "string", description: "Only this project (name or id)" } } },
  },
  get_overview: {
    name: "get_overview",
    description: "Read-only status summary per project over ALL active (non-archived) sessions, not only the ones you started: counts of running / waiting for the user / finished / failed, the waiting items, last report lines. Start here.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
  },
  list_projects: {
    name: "list_projects",
    description: "List the known projects: id, name, path and how many sessions each has. Projects are created by the user, not by you.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
  },
  start_session: {
    name: "start_session",
    description: "Start a chat session in a known project (it becomes your child in the tree; no approval needed). It does the project work; you only coordinate. Give it a first message, or send one later with send_to_session.",
    inputSchema: { type: "object", required: ["project"], additionalProperties: false, properties: {
      project: { type: "string", description: "Project name or id (list_projects)" },
      agent: { type: "string", enum: ["claude", "codex"], description: "Default claude" },
      model: { type: "string", description: "Model id; default: the agent's default" },
      name: { type: "string", description: "Short unique name in that project (letters, digits, . _ -)" },
      message: { type: "string", description: "First message for the new session" },
    } },
  },
  get_quota: {
    name: "get_quota",
    description: "Usage-limit windows (fraction used, reset time) per agent as last reported by the agent CLIs. 'unknown' when an agent has not reported any yet.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
  },
  ask_user: {
    name: "ask_user",
    description: "Ask the user a question and wait for the answer (the tool call returns it). Use it when you cannot go on without a decision or information only the user has; do not ask what you can find out or decide yourself. Optional choices are suggestions: the user may type something else.",
    inputSchema: { type: "object", required: ["question"], additionalProperties: false, properties: {
      question: { type: "string", description: "One clear question (max 2000 characters)" },
      choices: { type: "array", maxItems: 8, items: { type: "string" }, description: "Optional short answer options (max 8, each up to 200 characters)" },
    } },
  },
  report_result: {
    name: "report_result",
    description: "Report your final result to the session that spawned you. Call once when the task is done, failed or blocked.",
    inputSchema: { type: "object", required: ["status", "summary"], additionalProperties: false, properties: {
      status: { type: "string", enum: ["done", "failed", "blocked"] },
      summary: { type: "string", description: "What you did / found, a few sentences" },
      files_changed: { type: "array", items: { type: "string" } },
    } },
  },
};

/**
 * approve_request is always in a chat session's tool set: the set is fixed when the process / thread starts and a child can be switched
 * to Auto mode at any time (design §6.6, 二十七 / 四十六). It only works for children whose permission mode is auto (checked per call). The Maestro has it too: its started sessions can be in Auto.
 */
export const CHAT_TOOLS = ["spawn_subsession", "list_children", "read_session", "send_to_session", "stop_session", "archive_session", "unarchive_session", "search_history", "ask_user", "approve_request"];
/** Design §5.5 gives workers only report_result; it is silent on workers spawning, so they cannot (no nested spawn in M3 step 1). */
export const WORKER_TOOLS = ["report_result", "ask_user"];
/** Maestro role (M4b): coordination tools only; read / send / stop / archive / unarchive reach only sessions it started (its descendants). No delete or rename tool exists for any role. */
export const MAESTRO_TOOLS = ["get_overview", "list_sessions", "list_projects", "start_session", "get_quota", "read_session", "send_to_session", "stop_session", "archive_session", "unarchive_session", "ask_user", "approve_request"];

export function toolsForRole(role: Role, _legacyParentApprove = false): string[] {
  if (role === "chat") return CHAT_TOOLS;
  if (role === "worker") return WORKER_TOOLS;
  return MAESTRO_TOOLS;
}

export class ToolError extends Error {}

const clip = (s: unknown, n: number) => {
  const t = typeof s === "string" ? s : JSON.stringify(s ?? "");
  return t.length > n ? t.slice(0, Math.max(0, n - 1)) + "…" : t;
};
const oneLine = (s: unknown, n: number) => clip(stripCtrl(String(s ?? "")).replace(/\s+/g, " ").trim(), n);
const agoText = (ts: string) => { const x = Math.max(0, Math.round((Date.now() - Date.parse(ts)) / 1000)); return x < 60 ? `${x}s` : x < 3600 ? `${Math.round(x / 60)}m` : `${Math.round(x / 3600)}h`; };

/** G4 guard: compact JSON, shrinking the longest string fields until it fits. */
export function fitResult(obj: unknown, max = MAX_RESULT): string {
  let s = JSON.stringify(obj);
  if (s.length <= max) return s;
  const copy = JSON.parse(s);
  for (let budget = 600; budget >= 20 && s.length > max; budget = Math.floor(budget * 0.6)) {
    const walk = (v: any): any => {
      if (typeof v === "string") return clip(v, budget);
      if (Array.isArray(v)) return v.map(walk);
      if (v && typeof v === "object") { for (const k of Object.keys(v)) v[k] = walk(v[k]); }
      return v;
    };
    walk(copy);
    s = JSON.stringify(copy);
  }
  if (s.length > max) s = JSON.stringify({ truncated: true, text: s.slice(0, max - 40) });
  return s.slice(0, max);
}

function reportOf(s: SessionRow): any { try { return s.report ? JSON.parse(s.report) : null; } catch { return null; } }

function lastReply(store: Store, s: SessionRow): string | null {
  const e = store.lastEventOf(s.id, ["assistant_msg"]);
  return e?.text ?? null;
}

export interface McpDeps { store: Store; manager: SessionManager }

export class McpTools {
  private readonly store: Store;
  private readonly manager: SessionManager;
  constructor(d: McpDeps) { this.store = d.store; this.manager = d.manager; }

  list(caller: SessionRow): ToolDef[] { return toolsForRole(caller.role).map((n) => TOOLS[n]); }

  private target(caller: SessionRow, id: unknown): SessionRow {
    if (typeof id !== "string" || !id) throw new ToolError("session_id required");
    const t = this.store.getSession(id);
    // archived descendants stay readable (read_session / search_history); send_to_session refuses them in the manager
    // same message for "missing" and "not yours": do not leak which ids exist
    if (!t || !this.store.isDescendant(t.id, caller.id)) throw new ToolError(`no sub-session ${id} under this session (you can only operate on your own descendants)`);
    return t;
  }

  private needsInput(id: string) { return this.manager.listApprovals().some((a) => a.sessionId === id); }

  private pendingOf(id: string): PendingApproval[] { return this.manager.listApprovals().filter((a) => a.sessionId === id); }

  /** One open request in short form (list_children) or with the detail a parent needs to explain it (read_session). */
  private pendingItem(a: PendingApproval, full: boolean) {
    const risk = a.policy?.risk;
    const what = a.question ? digestText(a.question.items[0]?.text, full ? 600 : 80) : digestText(a.policy?.summary ?? `${a.toolName} ${JSON.stringify(a.input ?? {})}`, full ? 200 : 80);
    const base: Record<string, unknown> = { kind: a.question ? "question" : "approval", request_id: a.requestId, ...(risk ? { risk } : {}), what,
      wait_s: Math.max(0, Math.round((Date.now() - Date.parse(a.ts)) / 1000)) };
    if (a.routing) base.routing = a.routing.state === "waiting" ? `waiting for parent ${a.routing.parentName}` : "parent did not answer: waits for the user";
    if (!full) return base;
    if (a.question) return { ...base, ...(a.question.items.length > 1 ? { more_questions: a.question.items.length - 1 } : {}), ...(a.question.items[0]?.choices?.length ? { choices: a.question.items[0].choices!.slice(0, 6).map((c) => digestText(c, 60)) } : {}) };
    const target = a.policy?.command ?? a.policy?.paths?.[0]?.path ?? a.input?.file_path ?? a.input?.path ?? a.input?.command;
    return { ...base, tool: a.toolName, ...(target ? { target: stripCtrl(clip(target, 600)) } : {}), ...(a.policy?.reasons?.length ? { reasons: digestText(a.policy.reasons.join("; "), 300) } : {}),
      ...(risk === "high" ? { note: "high risk: only the user can decide" } : {}) };
  }

  private row(s: SessionRow, depth?: number) {
    const r = reportOf(s);
    const pend = this.pendingOf(s.id);
    const act = this.store.lastActivity(s.id);
    return { id: s.id, name: s.name, agent: s.agent, ...(s.worker_role && s.worker_role !== "worker" ? { worker_role: s.worker_role } : {}), status: s.status, ...(s.branch ? { branch: s.branch } : {}),
      ...(pend.length ? { pending: this.pendingItem(pend[0], false), ...(pend.length > 1 ? { pending_more: pend.length - 1 } : {}) } : {}),
      ...(act ? { last_activity: `${agoText(act.ts)} ago` } : {}),
      ...(depth && depth > 1 ? { depth } : {}), ...(r ? { report: `${r.status}: ${digestText(r.summary, 100)}` } : {}) };
  }

  /**
   * get_overview (Maestro): same visibility as list_sessions (every active session of every project except the Maestro itself).
   * waiting = has a request that is the user's turn (a request still routed to a parent session is not counted); finished / failed
   * come from the latest report_result or an error status. Capped at MAX_RESULT: projects that do not fit are counted in `more`.
   */
  private overview(): string {
    const waitingBy = new Map<string, { kind: string; text: string }[]>();
    for (const a of this.manager.listApprovals()) {
      if (a.routing?.state === "waiting") continue;
      const l = waitingBy.get(a.sessionId) ?? []; waitingBy.set(a.sessionId, l);
      l.push(a.question ? { kind: "question", text: oneLine(a.question.items[0]?.text ?? "", 60) } : { kind: "approval", text: `${a.policy?.risk ?? "?"} risk ${a.toolName}` });
    }
    interface P { project: string; running: number; waiting: number; finished: number; failed: number; idle: number; waiting_items: any[]; last_reports: string[]; ts: string }
    const by = new Map<string, P>();
    for (const s of this.store.listSessions()) {
      if (s.role === "maestro" || s.project_name === MAESTRO_PROJECT) continue;
      const p = by.get(s.project_id) ?? { project: s.project_name, running: 0, waiting: 0, finished: 0, failed: 0, idle: 0, waiting_items: [], last_reports: [], ts: "" };
      by.set(s.project_id, p);
      const w = waitingBy.get(s.id);
      const r = reportOf(s);
      if (w) { p.waiting++; for (const x of w) if (p.waiting_items.length < 4) p.waiting_items.push({ session: s.name, ...x }); }
      else if (s.status === "error" || (r && (r.status === "failed" || r.status === "blocked"))) p.failed++;
      else if (["running", "queued", "waking"].includes(s.status)) p.running++;
      else if (r?.status === "done") p.finished++;
      else p.idle++;
      if (r && (!w)) { p.last_reports.push(`${s.name}: ${r.status}: ${oneLine(r.summary, 70)}`); }
      if (r?.ts && r.ts > p.ts) p.ts = r.ts;
    }
    const rows = [...by.values()].sort((a, b) => b.waiting - a.waiting || b.failed - a.failed || b.running - a.running || a.project.localeCompare(b.project));
    const out: any[] = []; let size = 80;
    for (const p of rows) {
      const { ts: _ts, ...r } = p;
      const row: any = { ...r, last_reports: r.last_reports.slice(-2) };
      for (const k of ["idle", "waiting_items", "last_reports"]) if (Array.isArray(row[k]) ? !row[k].length : !row[k]) delete row[k];
      let n = JSON.stringify(row).length + 1;
      if (size + n > MAX_RESULT - 60 && row.last_reports) { delete row.last_reports; n = JSON.stringify(row).length + 1; }
      if (size + n > MAX_RESULT - 60) break;
      out.push(row); size += n;
    }
    return fitResult({ projects: out, ...(out.length < rows.length ? { more_projects: rows.length - out.length } : {}) });
  }

  async call(caller: SessionRow, name: string, args: any, signal?: AbortSignal): Promise<string> {
    if (!toolsForRole(caller.role).includes(name)) throw new ToolError(`tool '${name}' is not available to ${caller.role} sessions`);
    args = args && typeof args === "object" ? args : {};
    switch (name) {
      case "spawn_subsession": {
        if (args.task != null && typeof args.task !== "string") throw new ToolError("task must be a string");
        if (args.interactive != null && typeof args.interactive !== "boolean") throw new ToolError("interactive must be a boolean");
        if ((typeof args.task !== "string" || !args.task.trim()) && args.interactive !== true) throw new ToolError("task required (omit it only with interactive:true)");
        try {
          return fitResult(this.manager.spawnSubsession(caller.id, { task: args.task, interactive: args.interactive === true, agent: args.agent, model: args.model, name: args.name,
            worktree: args.worktree, wakeWhenDone: !!args.wake_when_done, workerRole: args.worker_role }));
        } catch (e: any) { throw new ToolError(e.message); }
      }
      case "list_children": {
        const rows = args.recursive
          ? this.store.descendants(caller.id).map((s) => this.row(s, this.store.depth(s.id) - this.store.depth(caller.id)))
          : this.store.children(caller.id).map((s) => this.row(s));
        const out: any[] = [];
        let size = 90;
        for (const r of rows) { const n = JSON.stringify(r).length + 1; if (size + n > MAX_RESULT - 60) break; out.push(r); size += n; }
        return fitResult({ untrusted: UNTRUSTED_NOTE, children: out, ...(out.length < rows.length ? { more: rows.length - out.length } : {}) });
      }
      case "read_session": {
        const t = this.target(caller, args.session_id);
        if (!args.full) {
          const r = reportOf(t);
          const pend = this.pendingOf(t.id).slice(0, 3).map((a) => this.pendingItem(a, true));
          return fitResult({ untrusted: UNTRUSTED_NOTE, id: t.id, name: t.name, agent: t.agent, model: t.model, worker_role: t.worker_role ?? "worker", status: t.status, needs_input: pend.length > 0,
            ...(pend.length ? { pending: pend } : {}), last_activity: ((a) => (a ? `${agoText(a.ts)} ago` : null))(this.store.lastActivity(t.id)),
            cwd: t.cwd, branch: t.branch, report: r ? { status: r.status, summary: clip(oneLine(r.summary, 700), 700), files_changed: (r.files_changed ?? []).slice(0, 20).map((f: unknown) => oneLine(f, 120)) } : null,
            last_reply: clip(stripCtrl(lastReply(this.store, t) ?? ""), pend.length ? 350 : r ? 500 : 1100) });
        }
        const after = Number.isFinite(Number(args.after_seq)) ? Number(args.after_seq) : 0;
        const lines: string[] = [];
        let size = 0, last = after, more = false;
        for (const e of this.store.eventsAfter(after, t.id, 500)) {
          const l = transcriptLine(e);
          last = e.seq;
          if (!l) continue;
          if (size + l.length > 1600) { more = true; last = e.seq - 1; break; }
          lines.push(l); size += l.length + 1;
        }
        return fitResult({ untrusted: UNTRUSTED_NOTE, id: t.id, name: t.name, status: t.status, lines, next_cursor: more ? last : null });
      }
      case "send_to_session": {
        const t = this.target(caller, args.session_id);
        if (typeof args.message !== "string" || !args.message.trim()) throw new ToolError("message required");
        if (args.message.length > 20_000) throw new ToolError("message too long (max 20000 chars)");
        const wasDormant = t.status === "dormant";
        if (caller.role === "maestro" && wasDormant && args.wake !== true) throw new ToolError("that session is dormant: sending wakes it (a resume costs quota and context). Call again with wake:true if you want that.");
        try { this.manager.sendMessage(t.id, args.message, "tool:send_to_session"); } catch (e: any) { throw new ToolError(e.message); }
        return fitResult({ queued: true, session_id: t.id, status: this.store.getSession(t.id)!.status, ...(wasDormant ? { note: "was dormant: woken (resume)" } : {}) });
      }
      case "stop_session": {
        const t = this.target(caller, args.session_id);
        const stopped = await this.manager.stopTree(t.id, "parent");
        return fitResult({ stopped: stopped.map((s) => s.name) });
      }
      case "archive_session": {
        const t = this.target(caller, args.session_id);
        if (args.stop != null && typeof args.stop !== "boolean") throw new ToolError("stop must be a boolean");
        let r;
        try { r = await this.manager.archiveSession(t.id, { stop: args.stop === true, by: { name: caller.name } }); } catch (e: any) { throw new ToolError(e.message); }
        const names = r.archived.map((i) => this.store.getSession(i)?.name ?? i);
        return fitResult({ archived: names, ...(r.stopped.length ? { stopped: r.stopped.length } : {}), ...(r.warnings.length ? { warning: `NOT cleaned up, tell the user: ${r.warnings.join("; ")}` } : {}),
          note: "Nothing was deleted: worktree and branch are kept. The user can unarchive it from the Archived section in the UI (or you with unarchive_session)." });
      }
      case "unarchive_session": {
        const t = this.target(caller, args.session_id);
        try { return fitResult({ unarchived: this.manager.unarchiveSession(t.id, { by: { name: caller.name } }).unarchived.map((i) => this.store.getSession(i)?.name ?? i) }); }
        catch (e: any) { throw new ToolError(e.message); }
      }
      case "approve_request": {
        const t = this.target(caller, args.session_id);
        if (typeof args.request_id !== "string" || !args.request_id) throw new ToolError("request_id required");
        if (typeof args.allow !== "boolean") throw new ToolError("allow (boolean) required");
        if (args.message != null && typeof args.message !== "string") throw new ToolError("message must be a string");
        try { this.manager.parentDecide(caller.id, t.id, args.request_id, args.allow, args.message ? clip(args.message, 1000) : undefined); }
        catch (e: any) { throw new ToolError(e.message); }
        return fitResult({ recorded: true, session_id: t.id, behavior: args.allow ? "allow" : "deny" });
      }
      case "search_history": {
        if (typeof args.query !== "string" || !args.query.trim()) throw new ToolError("query required");
        // own + descendants + (handoff) the sessions this one was continued from, and their descendants (design §7.3)
        const scope = this.store.historyScope(caller.id);
        const ids = args.session_id ? [args.session_id === caller.id ? caller.id : scope.includes(args.session_id) ? args.session_id : this.target(caller, args.session_id).id]
          : [caller.id, ...this.store.descendants(caller.id, true).map((s) => s.id), ...scope];
        const limit = Math.min(Math.max(Number(args.limit) || 5, 1), 20);
        const hits = this.store.search(args.query, { sessionIds: ids, limit });
        const per = Math.max(60, Math.floor((MAX_RESULT - 80) / Math.max(1, hits.length)) - 90);
        return fitResult({ untrusted: UNTRUSTED_NOTE, hits: hits.map((h: any) => ({ seq: h.seq, ts: h.ts, session: h.session_name, kind: h.kind, snippet: clip(stripCtrl(h.snippet), Math.min(per, 500)) })) });
      }
      case "get_overview": return this.overview();
      case "list_projects": {
        const rows = this.store.listProjects().filter((p) => p.name !== MAESTRO_PROJECT);
        const counts = new Map<string, number>();
        for (const x of this.store.listSessions()) counts.set(x.project_id, (counts.get(x.project_id) ?? 0) + 1);
        const out: any[] = []; let size = 30;
        for (const p of rows) { const r = { id: p.id, name: p.name, path: p.path, sessions: counts.get(p.id) ?? 0 }; const n = JSON.stringify(r).length + 1; if (size + n > MAX_RESULT - 60) break; out.push(r); size += n; }
        return fitResult({ projects: out, ...(out.length < rows.length ? { more: rows.length - out.length } : {}) });
      }
      case "list_sessions": {
        let only: string | null = null;
        if (args.project != null) {
          const p = this.store.projectByKey(String(args.project));
          if (!p) throw new ToolError(`unknown project '${args.project}' (list_projects)`);
          only = p.id;
        }
        const all = this.store.listSessions().filter((s) => s.id !== caller.id && s.project_name !== MAESTRO_PROJECT && (!only || s.project_id === only));
        const mine = new Set(this.store.descendants(caller.id).map((s) => s.id));
        const out: any[] = []; let size = 30;
        for (const s of all) {
          const r = { id: s.id, project: s.project_name, name: s.name, agent: s.agent, ...(s.role === "worker" ? { role: s.worker_role ?? "worker" } : {}), status: s.status,
            ...(this.needsInput(s.id) ? { needs_input: true } : {}), ...(mine.has(s.id) ? { mine: true } : {}), goal: oneLine(this.store.firstUserText(s.id) ?? "", 70) };
          const n = JSON.stringify(r).length + 1; if (size + n > MAX_RESULT - 60) break; out.push(r); size += n;
        }
        return fitResult({ sessions: out, ...(out.length < all.length ? { more: all.length - out.length } : {}) });
      }
      case "start_session": {
        if (typeof args.project !== "string" || !args.project.trim()) throw new ToolError("project required");
        if (args.message != null && typeof args.message !== "string") throw new ToolError("message must be a string");
        if (typeof args.message === "string" && args.message.length > 20_000) throw new ToolError("message too long (max 20000 chars)");
        try { return fitResult(this.manager.startSession(caller.id, { project: args.project, agent: args.agent, model: args.model, name: args.name, message: args.message })); }
        catch (e: any) { throw new ToolError(e.message); }
      }
      case "get_quota": {
        const out: Record<string, unknown> = {};
        for (const agent of this.manager.adapters.keys()) {
          const q = this.manager.quota[agent];
          out[agent] = q && q.windows.length ? { windows: q.windows.map((w) => ({ name: w.name, used_pct: Math.round(w.used * 100), ...(w.resetsAt != null ? { resets_at: w.resetsAt } : {}) })),
            ...(q.status ? { status: q.status } : {}), ...(q.reached ? { limit_reached: q.reached } : {}) } : "unknown";
        }
        return fitResult({ quota: out, note: "usage limits as last reported by each CLI during a turn; 'unknown' = nothing reported yet" });
      }
      case "ask_user": {
        const q = typeof args.question === "string" ? args.question.trim() : "";
        if (!q) throw new ToolError("question required");
        if (q.length > 2000) throw new ToolError("question too long (max 2000 characters)");
        if (args.choices != null && (!Array.isArray(args.choices) || args.choices.some((c: unknown) => typeof c !== "string" || !c.trim() || c.length > 200) || args.choices.length > 8)) {
          throw new ToolError("choices must be at most 8 non-empty strings of up to 200 characters");
        }
        const choices: string[] = args.choices?.map((c: string) => c.trim()) ?? [];
        let answers: string[];
        try { answers = await this.manager.askUser(caller.id, [{ id: "0", text: q, ...(choices.length ? { choices } : {}) }], signal); }
        catch (e: any) { throw new ToolError(e.message); }
        return fitResult({ answer: clip(answers[0], 1700) });
      }
      case "report_result": {
        if (!["done", "failed", "blocked"].includes(args.status)) throw new ToolError("status must be done, failed or blocked");
        if (typeof args.summary !== "string" || !args.summary.trim()) throw new ToolError("summary required");
        const files = Array.isArray(args.files_changed) ? args.files_changed.filter((f: unknown) => typeof f === "string").slice(0, 100) : [];
        this.manager.reportResult(caller.id, { status: args.status, summary: clip(args.summary, 4000), files_changed: files });
        const parent = caller.parent_session_id ? this.store.getSession(caller.parent_session_id) : null;
        return fitResult({ recorded: true, parent: parent?.name ?? null,
          note: parent ? (caller.wake_when_done ? "your parent is notified when this turn ends" : "your parent reads it with list_children/read_session") : "no parent session" });
      }
    }
    throw new ToolError(`unknown tool ${name}`);
  }
}

function transcriptLine(e: EventRow): string | null {
  const p = (() => { try { return JSON.parse(e.payload); } catch { return {}; } })();
  switch (e.kind) {
    case "user_msg": return `#${e.seq} user${e.trigger && e.trigger !== "user" ? ` (${e.trigger})` : ""}: ${clip(stripCtrl(p.text ?? e.text), 400)}`;
    case "assistant_msg": return `#${e.seq} assistant: ${clip(stripCtrl(p.text ?? e.text), 500)}`;
    case "approval_req": return `#${e.seq} asked ${p.question ? "the user" : "approval"}: ${oneLine(p.question?.items?.[0]?.text ?? p.policy?.summary ?? p.request?.tool_name, 160)} (req ${p.request_id})`;
    case "tool_use": return `#${e.seq} tool ${p.name}: ${oneLine(JSON.stringify(p.input ?? {}), 160)}`;
    case "tool_result": return `#${e.seq} result${p.is_error ? " (error)" : ""}: ${oneLine(p.content, 160)}`;
    case "approval_resp": return `#${e.seq} approval ${p.tool_name}: ${p.behavior}`;
    case "error": return `#${e.seq} error: ${oneLine(e.text ?? JSON.stringify(p), 200)}`;
    case "status": return p.report ? `#${e.seq} report ${p.report.status}: ${oneLine(p.report.summary, 300)}` : null;
    default: return null;
  }
}

// ---------------------------------------------------------------- JSON-RPC over streamable HTTP

type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: any };

export function createMcpHandler(d: McpDeps) {
  const tools = new McpTools(d);
  const send = (res: http.ServerResponse, status: number, body?: unknown, extra: Record<string, string> = {}) => {
    res.writeHead(status, { "cache-control": "no-store", ...(body !== undefined ? { "content-type": "application/json" } : {}), ...extra });
    res.end(body !== undefined ? JSON.stringify(body) : undefined);
  };

  const handleOne = async (caller: SessionRow, m: Rpc, signal?: AbortSignal): Promise<unknown | null> => {
    const isNotification = m.id === undefined || m.id === null;
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id: m.id, result });
    const err = (code: number, message: string) => ({ jsonrpc: "2.0", id: m.id ?? null, error: { code, message } });
    if (typeof m?.method !== "string") return isNotification ? null : err(-32600, "invalid request");
    if (isNotification) return null; // notifications/initialized, cancelled, ...
    switch (m.method) {
      case "initialize": {
        const want = m.params?.protocolVersion;
        return ok({ protocolVersion: MCP_PROTOCOL_VERSIONS.includes(want) ? want : MCP_PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } }, serverInfo: { name: MCP_SERVER_NAME, version: SERVER_VERSION } });
      }
      case "ping": return ok({});
      case "tools/list": return ok({ tools: tools.list(caller) });
      case "tools/call": {
        const name = String(m.params?.name ?? "");
        // re-read: role/status may have changed since the token was minted
        const fresh = d.store.getSession(caller.id) ?? caller;
        try {
          const text = await tools.call(fresh, name, m.params?.arguments, signal);
          return ok({ content: [{ type: "text", text }] });
        } catch (e: any) {
          if (!(e instanceof ToolError)) console.error(`[mcp] ${name}:`, e);
          return ok({ content: [{ type: "text", text: clip(`Error: ${e.message}`, MAX_RESULT) }], isError: true });
        }
      }
      default: return err(-32601, `method not found: ${m.method}`);
    }
  };

  return async (req: http.IncomingMessage, res: http.ServerResponse) => {
    // DNS-rebinding guard: the CLIs never send Origin; browsers always do on cross-origin POSTs.
    if (req.headers.origin) return send(res, 403, { error: "origin not allowed" });
    const h = req.headers.authorization;
    const caller = h?.startsWith("Bearer ") ? d.manager.mcpCaller(h.slice(7).trim()) : null;
    if (!caller) return send(res, 401, { error: "unknown or expired session token" });
    if (req.method !== "POST") return send(res, 405, { error: "only POST (no SSE stream)" }, { allow: "POST" });
    // a tool call may wait for a person (ask_user): if the client goes away meanwhile, the call is cancelled
    const ac = new AbortController();
    res.on("close", () => { if (!res.writableEnded) ac.abort(); });
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const c of req) { size += (c as Buffer).length; if (size > 1_000_000) return send(res, 413, { error: "body too large" }); chunks.push(c as Buffer); }
    let msg: any;
    try { msg = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { return send(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }); }
    if (Array.isArray(msg)) {
      const out = (await Promise.all(msg.map((x) => handleOne(caller, x, ac.signal)))).filter((x) => x !== null);
      return out.length ? send(res, 200, out) : send(res, 202);
    }
    const r = await handleOne(caller, msg, ac.signal);
    return r === null ? send(res, 202) : send(res, 200, r);
  };
}
