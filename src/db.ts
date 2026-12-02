import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { migrate, type MigrateResult } from "./migrations.ts";
import type { AllowRule, PermissionMode, RuleKind } from "./policy.ts";

export type SessionStatus =
  | "running" | "queued" | "waking" | "idle" | "awaiting_input" | "dormant" | "error" | "archived";

export type AgentKind = "claude" | "codex";
export type Role = "chat" | "worker" | "maestro";
export type PermissionProfile = "chat" | "worker" | "dev";
/** design §6.8: preset capability pack of a worker sub-session (session.role stays 'worker'). */
export type WorkerRole = "worker" | "reviewer" | "tester";
export const WORKER_ROLES: WorkerRole[] = ["worker", "reviewer", "tester"];

export type EventKind =
  | "user_msg" | "assistant_msg" | "tool_use" | "tool_result" | "subagent"
  | "approval_req" | "approval_resp" | "usage" | "rate_limit" | "status" | "error";

export interface SessionRow {
  id: string;
  project_id: string;
  name: string;
  agent: AgentKind;
  model: string | null;
  effort: string | null;
  native_id: string | null;
  parent_session_id: string | null;
  continued_from: string | null;
  role: Role;
  permission_profile: PermissionProfile;
  dev_mode: number;
  cwd: string;
  worktree: string | null;
  status: SessionStatus;
  wake_when_done: number;
  context_tokens: number | null;
  total_usage: string | null; // JSON
  tools: string | null; // JSON array: actual tools from the latest init event
  created_by: string;
  created_at: string;
  updated_at: string;
  node_id: string; // design §13.1: always 'local' for now
  report: string | null; // JSON: latest report_result of a worker sub-session (schema v3)
  branch: string | null; // git branch of the sub-session worktree (schema v3)
  worker_role: WorkerRole | null; // schema v5; NULL = plain worker (also every worker row from before v5)
  interactive: number; // schema v6; 1 = conversational sub-session (spawn_subsession interactive:true)
  permission_mode: PermissionMode; // schema v7; v15: default -> accept_edits (the default)
  prev_permission_mode: PermissionMode | null; // schema v15; last non-plan mode (leaving plan returns to it)
  context_window: number | null; // schema v10; context window size the CLI reported at the last finished turn (NULL = unknown)
  context_breakdown: string | null; // schema v11; JSON {categories,total,max,at} from Claude get_context_usage (NULL = not reported)
  resolved_model: string | null; // schema v9; model id the CLI reported at its last start (NULL = never started / unknown)
  notify_muted: number; // schema v12; 1 = no Slack notifications for this session
  digest_seq: number; // schema v14; sub-session activity digest cursor: highest event seq already delivered (or skipped) for this session
  archived_at: string | null; // schema v8; ISO time = archived (hidden from lists, never wakes), NULL = active
}

export type InboxStatus = "open" | "resolved" | "info";
export interface InboxRow {
  id: number; created_at: string; kind: string; session_id: string | null; session_name: string | null; project: string | null; agent: string | null;
  summary: string; risk: string | null; category: string | null; request_id: string | null; dedupe_key: string | null;
  status: InboxStatus; resolved_at: string | null; read_at: string | null; count: number;
}

export interface ProjectRow { id: string; name: string; path: string; trusted: number; created_at: string; node_id: string }

export interface EventRow {
  seq: number;
  session_id: string;
  ts: string;
  kind: EventKind;
  trigger: string | null;
  parent_tool_use_id: string | null;
  agent_id: string | null;
  payload: string;
  text: string | null;
}

const now = () => new Date().toISOString();

export class Store {
  readonly db: DatabaseSync;
  readonly migration: MigrateResult;
  readonly dbPath: string;
  private predeleteBackup: string | null = null;

  constructor(dbPath: string, opts: { backupDir?: string; log?: (s: string) => void } = {}) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ":memory:") fs.chmodSync(dbPath, 0o600);
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;");
    this.migration = migrate(this.db, { dbPath, backupDir: opts.backupDir, log: opts.log });
  }

  close() { this.db.close(); }

  ensureProject(projectPath: string): string {
    const abs = path.resolve(projectPath);
    const row = this.db.prepare("SELECT id FROM project WHERE path = ?").get(abs) as { id: string } | undefined;
    if (row) return row.id;
    const base = path.basename(abs) || "root";
    let name = base;
    for (let i = 2; this.db.prepare("SELECT 1 FROM project WHERE name = ?").get(name); i++) name = `${base}-${i}`;
    const id = crypto.randomUUID();
    this.db.prepare("INSERT INTO project (id, name, path, trusted, created_at) VALUES (?,?,?,0,?)")
      .run(id, name, abs, now());
    return id;
  }

  createSession(s: { cwd: string; name: string; model?: string | null; devMode: boolean; parentSessionId?: string | null;
    agent?: AgentKind; role?: Role; projectId?: string; wakeWhenDone?: boolean; worktree?: string | null; branch?: string | null;
    createdBy?: string; workerRole?: WorkerRole | null; continuedFrom?: string | null; interactive?: boolean; permissionMode?: PermissionMode; effort?: string | null }): SessionRow {
    const id = crypto.randomUUID();
    const projectId = s.projectId ?? this.ensureProject(s.cwd);
    const t = now();
    const role = s.role ?? "chat";
    const devMode = role === "chat" && s.devMode;
    const profile: PermissionProfile = role === "worker" ? "worker" : devMode ? "dev" : "chat"; // maestro = chat profile (no file tools)
    this.db.prepare(`INSERT INTO session (id, project_id, name, agent, model, native_id, parent_session_id, role,
      permission_profile, dev_mode, cwd, worktree, branch, status, wake_when_done, created_by, created_at, updated_at, node_id, worker_role, continued_from, interactive, permission_mode, effort)
      VALUES (?,?,?,?,?,NULL,?,?,?,?,?,?,?,'idle',?,?,?,?,'local',?,?,?,?,?)`)
      .run(id, projectId, s.name, s.agent ?? "claude", s.model ?? null, s.parentSessionId ?? null, role,
        profile, devMode ? 1 : 0, path.resolve(s.cwd), s.worktree ?? null, s.branch ?? null, s.wakeWhenDone ? 1 : 0,
        s.createdBy ?? "user", t, t, role === "worker" ? s.workerRole ?? null : null, s.continuedFrom ?? null, role === "worker" && s.interactive ? 1 : 0, s.permissionMode ?? "accept_edits", s.effort ?? null);
    return this.getSession(id)!;
  }

  /** A named project (the special `_maestro` project holds the Maestro role session; its path is an empty dir under the data dir). */
  ensureNamedProject(name: string, projectPath: string): string {
    const abs = path.resolve(projectPath);
    const row = this.db.prepare("SELECT id FROM project WHERE name = ?").get(name) as { id: string } | undefined;
    if (row) return row.id;
    const id = crypto.randomUUID();
    this.db.prepare("INSERT INTO project (id, name, path, trusted, created_at) VALUES (?,?,?,0,?)").run(id, name, abs, now());
    return id;
  }

  /** The live (non-archived) Maestro role session, if any: one per daemon. */
  maestroSession(): SessionRow | undefined {
    return this.db.prepare("SELECT * FROM session WHERE role = 'maestro' AND archived_at IS NULL ORDER BY created_at LIMIT 1").get() as SessionRow | undefined;
  }

  /** First user message of a session (its "goal" line in list_sessions). */
  firstUserText(sessionId: string): string | null {
    const r = this.db.prepare("SELECT text FROM event WHERE session_id = ? AND kind = 'user_msg' ORDER BY seq LIMIT 1").get(sessionId) as { text: string | null } | undefined;
    return r?.text ?? null;
  }

  getSession(id: string): SessionRow | undefined {
    return this.db.prepare("SELECT * FROM session WHERE id = ?").get(id) as SessionRow | undefined;
  }

  getProject(id: string): ProjectRow | undefined {
    return this.db.prepare("SELECT * FROM project WHERE id = ?").get(id) as ProjectRow | undefined;
  }

  /** Project by id or by its (unique) name: the `<key>` of /api/projects/<key>/... */
  projectByKey(key: string): ProjectRow | undefined {
    return this.db.prepare("SELECT * FROM project WHERE id = ? OR name = ? LIMIT 1").get(key, key) as ProjectRow | undefined;
  }

  listProjects(): ProjectRow[] {
    return this.db.prepare("SELECT * FROM project ORDER BY name").all() as unknown as ProjectRow[];
  }

  /** Allow rules of one project (schema v4, design §6.5), oldest first. */
  listRules(projectId: string): AllowRule[] {
    return this.db.prepare("SELECT * FROM allow_rule WHERE project = ? ORDER BY created_at, id").all(projectId) as unknown as AllowRule[];
  }

  addRule(r: { project: string; kind: RuleKind; pattern: string; createdBy: string; note?: string | null }): AllowRule {
    const id = crypto.randomUUID();
    this.db.prepare("INSERT INTO allow_rule (id, project, kind, pattern, created_by, created_at, note) VALUES (?,?,?,?,?,?,?)")
      .run(id, r.project, r.kind, r.pattern, r.createdBy, now(), r.note ?? null);
    return this.db.prepare("SELECT * FROM allow_rule WHERE id = ?").get(id) as unknown as AllowRule;
  }

  deleteRule(projectId: string, id: string): boolean {
    return Number(this.db.prepare("DELETE FROM allow_rule WHERE project = ? AND id = ?").run(projectId, id).changes) > 0;
  }

  /** Session of a project with this name, archived ones included (names stay reserved: an archived worker still owns its worktree dir and branch). */
  sessionByName(projectId: string, name: string): SessionRow | undefined {
    return this.db.prepare("SELECT * FROM session WHERE project_id = ? AND name = ? LIMIT 1")
      .get(projectId, name) as SessionRow | undefined;
  }

  children(id: string): SessionRow[] {
    return this.db.prepare("SELECT * FROM session WHERE parent_session_id = ? AND archived_at IS NULL ORDER BY created_at")
      .all(id) as unknown as SessionRow[];
  }

  /** All descendants (any depth; archived excluded unless `includeArchived`), breadth-first by creation. Cycle-safe via UNION. */
  descendants(id: string, includeArchived = false): SessionRow[] {
    return this.db.prepare(`WITH RECURSIVE d(id, depth) AS (
        SELECT id, 1 FROM session WHERE parent_session_id = ?
        UNION SELECT s.id, d.depth + 1 FROM session s JOIN d ON s.parent_session_id = d.id WHERE d.depth < 64)
      SELECT s.* FROM session s JOIN d ON d.id = s.id WHERE ${includeArchived ? "1" : "s.archived_at IS NULL"} ORDER BY d.depth, s.created_at`)
      .all(id) as unknown as SessionRow[];
  }

  /** True when `id` is a strict descendant of `ancestorId` (walks parent links up; bounded). */
  isDescendant(id: string, ancestorId: string): boolean {
    let cur = this.getSession(id)?.parent_session_id ?? null;
    for (let i = 0; cur && i < 64; i++) {
      if (cur === ancestorId) return true;
      cur = this.getSession(cur)?.parent_session_id ?? null;
    }
    return false;
  }

  /**
   * Sessions whose history `id` may search besides its own and its descendants: the sources along its `continued_from` chain
   * (nearest first, bounded, cycle-safe) and their descendants (design §7.3).
   */
  historyScope(id: string): string[] {
    const out: string[] = [], seen = new Set<string>([id]);
    let cur = this.getSession(id)?.continued_from ?? null;
    for (let i = 0; cur && !seen.has(cur) && i < 16; i++) {
      seen.add(cur); out.push(cur);
      for (const d of this.descendants(cur, true)) if (!seen.has(d.id)) { seen.add(d.id); out.push(d.id); }
      cur = this.getSession(cur)?.continued_from ?? null;
    }
    return out;
  }

  /** Number of ancestors (top-level session = 0). */
  depth(id: string): number {
    let n = 0, cur = this.getSession(id)?.parent_session_id ?? null;
    while (cur && n < 64) { n++; cur = this.getSession(cur)?.parent_session_id ?? null; }
    return n;
  }

  /** Latest event of one session matching a kind (e.g. last assistant_msg). */
  lastEventOf(sessionId: string, kinds: EventKind[]): EventRow | undefined {
    return this.db.prepare(`SELECT * FROM event WHERE session_id = ? AND kind IN (${kinds.map(() => "?").join(",")}) ORDER BY seq DESC LIMIT 1`)
      .get(sessionId, ...kinds) as EventRow | undefined;
  }

  /** Who archived a session: "user" or the name of the session that did it (latest archive event); null when unknown. */
  archivedBy(sessionId: string): string | null {
    const e = this.db.prepare("SELECT payload FROM event WHERE session_id = ? AND kind = 'status' AND payload LIKE '%\"archived\"%' ORDER BY seq DESC LIMIT 1").get(sessionId) as { payload: string } | undefined;
    try { const a = e ? JSON.parse(e.payload).archived : null; return a ? (a.by === "session" ? String(a.decided_by ?? "a session") : "user") : null; } catch { return null; }
  }

  /** Active sessions (archived ones only with `archived: true`, which returns just those). */
  listSessions(o: { archived?: boolean } = {}): (SessionRow & { project_name: string })[] {
    return this.db.prepare(`SELECT s.*, p.name AS project_name FROM session s JOIN project p ON p.id = s.project_id
      WHERE s.archived_at IS ${o.archived ? "NOT " : ""}NULL ORDER BY s.updated_at DESC`).all() as any;
  }

  /** Number of events of the given sessions (delete preview). */
  countEvents(ids: string[]): number {
    if (!ids.length) return 0;
    return Number((this.db.prepare(`SELECT COUNT(*) AS n FROM event WHERE session_id IN (${ids.map(() => "?").join(",")})`).get(...ids) as any).n);
  }

  /**
   * PERMANENT: remove sessions and their events. Sessions outside `ids` that were continued from one of them lose that link
   * (continued_from -> NULL). One transaction; the event delete trigger (v8) only lets events go once their session row is gone,
   * so the session rows are removed first with foreign keys deferred. Returns the number of events removed.
   */
  deleteSessions(ids: string[]): number {
    if (!ids.length) return 0;
    const ph = ids.map(() => "?").join(",");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec("PRAGMA defer_foreign_keys = ON");
      this.db.prepare(`UPDATE session SET continued_from = NULL WHERE continued_from IN (${ph})`).run(...ids);
      this.db.prepare(`UPDATE session SET parent_session_id = NULL WHERE parent_session_id IN (${ph}) AND id NOT IN (${ph})`).run(...ids, ...ids);
      this.db.prepare(`DELETE FROM notify_thread WHERE session_id IN (${ph})`).run(...ids);
      this.db.prepare(`DELETE FROM inbox_item WHERE session_id IN (${ph})`).run(...ids);
      this.db.prepare(`DELETE FROM session WHERE id IN (${ph})`).run(...ids);
      const n = Number(this.db.prepare(`DELETE FROM event WHERE session_id IN (${ph})`).run(...ids).changes);
      this.db.exec("COMMIT");
      return n;
    } catch (e) {
      try { this.db.exec("ROLLBACK"); } catch {}
      throw e;
    }
  }

  /** Notification settings (schema v12): stored kind toggles, the Slack thread of a session, per-session mute. */
  notifySettings(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const r of this.db.prepare("SELECT key, value FROM notify_setting").all() as { key: string; value: string }[]) out[r.key] = r.value;
    return out;
  }
  setNotifySetting(key: string, value: string) { this.db.prepare("INSERT INTO notify_setting (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value); }
  notifyThread(sessionId: string): { channel: string; thread_ts: string } | undefined {
    return this.db.prepare("SELECT channel, thread_ts FROM notify_thread WHERE session_id = ?").get(sessionId) as any;
  }
  setNotifyThread(sessionId: string, channel: string, ts: string) {
    this.db.prepare("INSERT INTO notify_thread (session_id, channel, thread_ts, created_at) VALUES (?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET channel = excluded.channel, thread_ts = excluded.thread_ts")
      .run(sessionId, channel, ts, now());
  }
  clearNotifyThread(sessionId: string) { this.db.prepare("DELETE FROM notify_thread WHERE session_id = ?").run(sessionId); }
  /** Does not touch updated_at (the sidebar orders by it; muting is not session activity). */
  setNotifyMuted(id: string, muted: boolean) { this.db.prepare("UPDATE session SET notify_muted = ? WHERE id = ?").run(muted ? 1 : 0, id); }

  /** In-app inbox (schema v13). The session name is the live one when the session still exists. */
  private readonly inboxSel = `SELECT i.id, i.created_at, i.kind, i.session_id, COALESCE(s.name, i.session_name) AS session_name, i.project, i.agent, i.summary, i.risk, i.category,
    i.request_id, i.dedupe_key, i.status, i.resolved_at, i.read_at, i.count FROM inbox_item i LEFT JOIN session s ON s.id = i.session_id`;
  inboxGet(id: number): InboxRow | undefined { return this.db.prepare(`${this.inboxSel} WHERE i.id = ?`).get(id) as any; }
  inboxByIds(ids: number[]): InboxRow[] {
    if (!ids.length) return [];
    return this.db.prepare(`${this.inboxSel} WHERE i.id IN (${ids.map(() => "?").join(",")}) ORDER BY i.id DESC`).all(...ids) as any;
  }
  inboxList(o: { unread?: boolean; limit?: number } = {}): InboxRow[] {
    const lim = Math.max(1, Math.min(o.limit ?? 100, 500));
    return this.db.prepare(`${this.inboxSel} WHERE ${o.unread ? "i.read_at IS NULL AND i.status != 'resolved'" : "1=1"} ORDER BY i.id DESC LIMIT ?`).all(lim) as any;
  }
  /** unread = not read and not resolved (open or informational); needs = still waiting for the user (open approvals/questions). */
  inboxCounts(): { unread: number; needs: number; total: number } {
    const r = this.db.prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(read_at IS NULL AND status != 'resolved'),0) AS unread, COALESCE(SUM(status = 'open'),0) AS needs FROM inbox_item`).get() as any;
    return { unread: Number(r.unread), needs: Number(r.needs), total: Number(r.total) };
  }
  /** Null when the dedupe key already exists. */
  inboxInsert(r: { kind: string; session_id: string | null; session_name: string | null; project: string | null; agent: string | null; summary: string; risk?: string | null;
    category?: string | null; request_id?: string | null; dedupe_key?: string | null; status: InboxStatus }): InboxRow | null {
    const res = this.db.prepare(`INSERT OR IGNORE INTO inbox_item (created_at, kind, session_id, session_name, project, agent, summary, risk, category, request_id, dedupe_key, status)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(now(), r.kind, r.session_id, r.session_name, r.project, r.agent, r.summary, r.risk ?? null, r.category ?? null, r.request_id ?? null, r.dedupe_key ?? null, r.status);
    return Number(res.changes) ? this.inboxGet(Number(res.lastInsertRowid)) ?? null : null;
  }
  inboxCoalesceTarget(sessionId: string, kind: string, sinceIso: string): InboxRow | undefined {
    return this.db.prepare(`${this.inboxSel} WHERE i.session_id = ? AND i.kind = ? AND i.status = 'info' AND i.created_at >= ? ORDER BY i.id DESC LIMIT 1`).get(sessionId, kind, sinceIso) as any;
  }
  inboxBump(id: number, summary: string) { this.db.prepare("UPDATE inbox_item SET count = count + 1, summary = ?, read_at = NULL WHERE id = ?").run(summary, id); }
  /** Open items of a request (or of the whole session when requestId is undefined) become resolved. Returns the ids changed. */
  inboxResolve(sessionId: string, requestId?: string): number[] {
    const where = requestId === undefined ? "session_id = ? AND status = 'open'" : "session_id = ? AND request_id = ? AND status = 'open'";
    const args = requestId === undefined ? [sessionId] : [sessionId, requestId];
    const ids = (this.db.prepare(`SELECT id FROM inbox_item WHERE ${where}`).all(...args) as { id: number }[]).map((x) => x.id);
    if (ids.length) this.db.prepare(`UPDATE inbox_item SET status = 'resolved', resolved_at = ? WHERE id IN (${ids.map(() => "?").join(",")})`).run(now(), ...ids);
    return ids;
  }
  inboxOpen(): InboxRow[] { return this.db.prepare(`${this.inboxSel} WHERE i.status = 'open'`).all() as any; }
  /** ids = those items; undefined = all. Returns the ids that changed. */
  inboxMarkRead(ids?: number[]): number[] {
    const sel = ids ? `id IN (${ids.map(() => "?").join(",") || "NULL"}) AND ` : "";
    const changed = (this.db.prepare(`SELECT id FROM inbox_item WHERE ${sel}read_at IS NULL`).all(...(ids ?? [])) as { id: number }[]).map((x) => x.id);
    if (changed.length) this.db.prepare(`UPDATE inbox_item SET read_at = ? WHERE id IN (${changed.map(() => "?").join(",")})`).run(now(), ...changed);
    return changed;
  }
  /** Removes resolved items and read informational ones; open items stay. Returns the removed ids. */
  inboxClear(): number[] {
    const ids = (this.db.prepare("SELECT id FROM inbox_item WHERE status = 'resolved' OR (status = 'info' AND read_at IS NOT NULL)").all() as { id: number }[]).map((x) => x.id);
    for (let i = 0; i < ids.length; i += 400) { const part = ids.slice(i, i + 400); this.db.prepare(`DELETE FROM inbox_item WHERE id IN (${part.map(() => "?").join(",")})`).run(...part); }
    return ids;
  }
  /** Retention: older than maxAgeMs, and everything beyond the newest maxItems. Open items are never pruned. Returns the removed ids. */
  inboxPrune(maxItems: number, maxAgeMs: number): number[] {
    const cutoff = new Date(Date.now() - maxAgeMs).toISOString();
    const ids = (this.db.prepare(`SELECT id FROM inbox_item WHERE status != 'open' AND (created_at < ? OR id NOT IN (SELECT id FROM inbox_item ORDER BY id DESC LIMIT ?))`).all(cutoff, maxItems) as { id: number }[]).map((x) => x.id);
    for (let i = 0; i < ids.length; i += 400) { const part = ids.slice(i, i + 400); this.db.prepare(`DELETE FROM inbox_item WHERE id IN (${part.map(() => "?").join(",")})`).run(...part); }
    return ids;
  }

  /** Copy of the DB file taken once, before the first delete of this daemon run (VACUUM INTO, like the migration backups). Null for :memory:. */
  backupBeforeDelete(): string | null {
    if (this.dbPath === ":memory:") return null;
    if (this.predeleteBackup) return this.predeleteBackup;
    const dir = path.join(path.dirname(this.dbPath), "backups");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `${path.basename(this.dbPath)}.predelete.${new Date().toISOString().replace(/[:.]/g, "-")}.bak`);
    this.db.prepare("VACUUM INTO ?").run(file);
    fs.chmodSync(file, 0o600);
    return (this.predeleteBackup = file);
  }

  updateSession(id: string, patch: Partial<Omit<SessionRow, "id">>) {
    const keys = Object.keys(patch);
    if (!keys.length) return;
    const sets = keys.map((k) => `${k} = ?`).join(", ");
    this.db.prepare(`UPDATE session SET ${sets}, updated_at = ? WHERE id = ?`)
      .run(...keys.map((k) => (patch as any)[k]), now(), id);
  }

  /** Model recorded by the latest init status event of a session (Claude init / Codex thread response), or null. Read-time backfill for rows from before v9. */
  lastInitModel(id: string): string | null {
    const rows = this.db.prepare(`SELECT payload FROM event WHERE session_id = ? AND kind = 'status' AND text IS NULL AND payload LIKE '%"init":true%' ORDER BY seq DESC LIMIT 5`).all(id) as { payload: string }[];
    for (const r of rows) {
      try { const m = JSON.parse(r.payload)?.model; if (typeof m === "string" && m.trim()) return m.trim(); } catch { /* skip */ }
    }
    return null;
  }

  /** Set resolved_model without touching updated_at (backfill is not session activity). */
  setResolvedModel(id: string, model: string) { this.db.prepare("UPDATE session SET resolved_model = ? WHERE id = ?").run(model, id); }

  /** Model the CLI used for the most recent session of `agent` that asked for the default (no explicit model): what a new default session would likely get. */
  latestDefaultModel(agent: AgentKind): string | null {
    const r = this.db.prepare(`SELECT resolved_model FROM session WHERE agent = ? AND (model IS NULL OR model = '') AND resolved_model IS NOT NULL
      ORDER BY updated_at DESC LIMIT 1`).get(agent) as { resolved_model: string } | undefined;
    return r?.resolved_model ?? null;
  }

  /** On daemon start: no process survives, so every live session becomes dormant (design §8.4). */
  markAllDormant() {
    this.db.prepare(`UPDATE session SET status = 'dormant', updated_at = ?
      WHERE status IN ('running','queued','waking','idle','awaiting_input')`).run(now());
  }

  appendEvent(e: { session_id: string; kind: EventKind; trigger?: string | null; parent_tool_use_id?: string | null;
    agent_id?: string | null; payload: unknown; text?: string | null }): EventRow {
    const ts = now();
    const payload = JSON.stringify(e.payload ?? null);
    const r = this.db.prepare(`INSERT INTO event (session_id, ts, kind, "trigger", parent_tool_use_id, agent_id, payload, text)
      VALUES (?,?,?,?,?,?,?,?)`).run(e.session_id, ts, e.kind, e.trigger ?? null, e.parent_tool_use_id ?? null,
        e.agent_id ?? null, payload, e.text ?? null);
    return { seq: Number(r.lastInsertRowid), session_id: e.session_id, ts, kind: e.kind, trigger: e.trigger ?? null,
      parent_tool_use_id: e.parent_tool_use_id ?? null, agent_id: e.agent_id ?? null, payload, text: e.text ?? null };
  }

  /** Highest event seq (0 when there are none). */
  maxEventSeq(): number { return Number((this.db.prepare("SELECT COALESCE(MAX(seq),0) AS m FROM event").get() as any).m); }
  /** Digest cursor; not session activity, so updated_at stays. */
  setDigestSeq(id: string, seq: number) { this.db.prepare("UPDATE session SET digest_seq = ? WHERE id = ?").run(seq, id); }
  /** Newest event of a session that is not usage / rate-limit bookkeeping: its "last activity". */
  lastActivity(sessionId: string): { ts: string; kind: EventKind } | undefined {
    return this.db.prepare("SELECT ts, kind FROM event WHERE session_id = ? AND kind NOT IN ('usage','rate_limit') ORDER BY seq DESC LIMIT 1").get(sessionId) as any;
  }

  eventsAfter(afterSeq: number, sessionId?: string, limit = 2000): EventRow[] {
    if (sessionId) {
      return this.db.prepare("SELECT * FROM event WHERE session_id = ? AND seq > ? ORDER BY seq LIMIT ?")
        .all(sessionId, afterSeq, limit) as unknown as EventRow[];
    }
    return this.db.prepare("SELECT * FROM event WHERE seq > ? ORDER BY seq LIMIT ?").all(afterSeq, limit) as unknown as EventRow[];
  }

  latestEvent(kind: EventKind, agent?: AgentKind): EventRow | undefined {
    if (agent) {
      return this.db.prepare(`SELECT e.* FROM event e JOIN session s ON s.id = e.session_id
        WHERE e.kind = ? AND s.agent = ? ORDER BY e.seq DESC LIMIT 1`).get(kind, agent) as EventRow | undefined;
    }
    return this.db.prepare("SELECT * FROM event WHERE kind = ? ORDER BY seq DESC LIMIT 1").get(kind) as EventRow | undefined;
  }

  /** FTS5 search over extracted event text (design §5.2 shape: short snippets, never whole transcripts). */
  search(query: string, o: { sessionId?: string; sessionIds?: string[]; limit?: number } = {}) {
    const limit = Math.min(Math.max(o.limit ?? 10, 1), 20);
    // quote every term so user input cannot inject FTS syntax
    const q = query.split(/\s+/).filter(Boolean).map((t) => `"${t.replace(/"/g, '""')}"`).join(" ");
    if (!q) return [];
    const ids = o.sessionIds ?? (o.sessionId ? [o.sessionId] : null);
    if (ids && !ids.length) return [];
    const rows = this.db.prepare(`SELECT e.seq, e.session_id, e.ts, e.kind, s.name AS session_name, s.agent,
        snippet(event_fts, 0, '[', ']', '...', 24) AS snippet
      FROM event_fts JOIN event e ON e.seq = event_fts.rowid JOIN session s ON s.id = e.session_id
      WHERE event_fts MATCH ? ${ids ? `AND e.session_id IN (${ids.map(() => "?").join(",")})` : ""}
      ORDER BY e.seq DESC LIMIT ?`).all(q, ...(ids ?? []), limit) as any[];
    return rows.map((r) => ({ ...r, snippet: String(r.snippet ?? "").slice(0, 500) }));
  }
}
