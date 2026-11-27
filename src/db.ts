import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export type SessionStatus =
  | "running" | "queued" | "idle" | "awaiting_input" | "dormant" | "error" | "archived";

export type EventKind =
  | "user_msg" | "assistant_msg" | "tool_use" | "tool_result" | "subagent"
  | "approval_req" | "approval_resp" | "usage" | "rate_limit" | "status" | "error";

export interface SessionRow {
  id: string;
  project_id: string;
  name: string;
  agent: "claude" | "codex";
  model: string | null;
  effort: string | null;
  native_id: string | null;
  parent_session_id: string | null;
  continued_from: string | null;
  role: "chat" | "worker" | "dispatch";
  permission_profile: "chat" | "worker" | "dev";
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

const SCHEMA = `
CREATE TABLE IF NOT EXISTS project (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  path TEXT NOT NULL UNIQUE,
  trusted INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS session (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id),
  name TEXT NOT NULL,
  agent TEXT NOT NULL CHECK (agent IN ('claude','codex')),
  model TEXT,
  effort TEXT,
  native_id TEXT,
  parent_session_id TEXT REFERENCES session(id),
  continued_from TEXT REFERENCES session(id),
  role TEXT NOT NULL DEFAULT 'chat' CHECK (role IN ('chat','worker','dispatch')),
  permission_profile TEXT NOT NULL DEFAULT 'chat' CHECK (permission_profile IN ('chat','worker','dev')),
  dev_mode INTEGER NOT NULL DEFAULT 0,
  cwd TEXT NOT NULL,
  worktree TEXT,
  status TEXT NOT NULL DEFAULT 'idle',
  wake_when_done INTEGER NOT NULL DEFAULT 0,
  context_tokens INTEGER,
  total_usage TEXT,
  tools TEXT,
  created_by TEXT NOT NULL DEFAULT 'user',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS session_parent ON session(parent_session_id);
CREATE TABLE IF NOT EXISTS event (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES session(id),
  ts TEXT NOT NULL,
  kind TEXT NOT NULL,
  "trigger" TEXT,
  parent_tool_use_id TEXT,
  agent_id TEXT,
  payload TEXT NOT NULL,
  text TEXT
);
CREATE INDEX IF NOT EXISTS event_session ON event(session_id, seq);
CREATE VIRTUAL TABLE IF NOT EXISTS event_fts USING fts5(text, content='event', content_rowid='seq');
CREATE TRIGGER IF NOT EXISTS event_ai AFTER INSERT ON event WHEN new.text IS NOT NULL BEGIN
  INSERT INTO event_fts(rowid, text) VALUES (new.seq, new.text);
END;
-- append-only: forbid UPDATE/DELETE on event
CREATE TRIGGER IF NOT EXISTS event_no_update BEFORE UPDATE ON event BEGIN
  SELECT RAISE(ABORT, 'event table is append-only');
END;
CREATE TRIGGER IF NOT EXISTS event_no_delete BEFORE DELETE ON event BEGIN
  SELECT RAISE(ABORT, 'event table is append-only');
END;
`;

const now = () => new Date().toISOString();

export class Store {
  readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ":memory:") fs.chmodSync(dbPath, 0o600);
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;");
    this.db.exec(SCHEMA);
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

  createSession(s: { cwd: string; name: string; model?: string | null; devMode: boolean; parentSessionId?: string | null }): SessionRow {
    const id = crypto.randomUUID();
    const projectId = this.ensureProject(s.cwd);
    const t = now();
    this.db.prepare(`INSERT INTO session (id, project_id, name, agent, model, native_id, parent_session_id, role,
      permission_profile, dev_mode, cwd, status, created_by, created_at, updated_at)
      VALUES (?,?,?,'claude',?,NULL,?,'chat',?,?,?,'idle','user',?,?)`)
      .run(id, projectId, s.name, s.model ?? null, s.parentSessionId ?? null,
        s.devMode ? "dev" : "chat", s.devMode ? 1 : 0, path.resolve(s.cwd), t, t);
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
      WHERE status IN ('running','queued','idle','awaiting_input')`).run(now());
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

  latestEvent(kind: EventKind): EventRow | undefined {
    return this.db.prepare("SELECT * FROM event WHERE kind = ? ORDER BY seq DESC LIMIT 1").get(kind) as EventRow | undefined;
  }
}
