import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { migrate, type MigrateResult } from "./migrations.ts";

export type SessionStatus =
  | "running" | "queued" | "waking" | "idle" | "awaiting_input" | "dormant" | "error" | "archived";

export type AgentKind = "claude" | "codex";
export type Role = "chat" | "worker" | "maestro";
export type PermissionProfile = "chat" | "worker" | "dev";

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
}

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

  constructor(dbPath: string, opts: { backupDir?: string; log?: (s: string) => void } = {}) {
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
    agent?: AgentKind; role?: Role }): SessionRow {
    const id = crypto.randomUUID();
    const projectId = this.ensureProject(s.cwd);
    const t = now();
    const role = s.role ?? "chat";
    const devMode = role === "chat" && s.devMode;
    const profile: PermissionProfile = role === "worker" ? "worker" : devMode ? "dev" : "chat";
    this.db.prepare(`INSERT INTO session (id, project_id, name, agent, model, native_id, parent_session_id, role,
      permission_profile, dev_mode, cwd, status, created_by, created_at, updated_at, node_id)
      VALUES (?,?,?,?,?,NULL,?,?,?,?,?,'idle','user',?,?,'local')`)
      .run(id, projectId, s.name, s.agent ?? "claude", s.model ?? null, s.parentSessionId ?? null, role,
        profile, devMode ? 1 : 0, path.resolve(s.cwd), t, t);
    return this.getSession(id)!;
  }

  getSession(id: string): SessionRow | undefined {
    return this.db.prepare("SELECT * FROM session WHERE id = ?").get(id) as SessionRow | undefined;
  }

  listSessions(): (SessionRow & { project_name: string })[] {
    return this.db.prepare(`SELECT s.*, p.name AS project_name FROM session s JOIN project p ON p.id = s.project_id
      WHERE s.status != 'archived' ORDER BY s.updated_at DESC`).all() as any;
  }

  updateSession(id: string, patch: Partial<Omit<SessionRow, "id">>) {
    const keys = Object.keys(patch);
    if (!keys.length) return;
    const sets = keys.map((k) => `${k} = ?`).join(", ");
    this.db.prepare(`UPDATE session SET ${sets}, updated_at = ? WHERE id = ?`)
      .run(...keys.map((k) => (patch as any)[k]), now(), id);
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
  search(query: string, o: { sessionId?: string; limit?: number } = {}) {
    const limit = Math.min(Math.max(o.limit ?? 10, 1), 20);
    // quote every term so user input cannot inject FTS syntax
    const q = query.split(/\s+/).filter(Boolean).map((t) => `"${t.replace(/"/g, '""')}"`).join(" ");
    if (!q) return [];
    const rows = this.db.prepare(`SELECT e.seq, e.session_id, e.ts, e.kind, s.name AS session_name, s.agent,
        snippet(event_fts, 0, '[', ']', '...', 24) AS snippet
      FROM event_fts JOIN event e ON e.seq = event_fts.rowid JOIN session s ON s.id = e.session_id
      WHERE event_fts MATCH ? ${o.sessionId ? "AND e.session_id = ?" : ""}
      ORDER BY e.seq DESC LIMIT ?`).all(...(o.sessionId ? [q, o.sessionId, limit] : [q, limit])) as any[];
    return rows.map((r) => ({ ...r, snippet: String(r.snippet ?? "").slice(0, 500) }));
  }
}
