import type { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

/**
 * PRAGMA user_version based schema migrations, run at daemon start (Store constructor).
 * - Ordered list; migration N brings the DB from version N-1 to N.
 * - Each migration runs in its own transaction and the user_version bump happens inside
 *   that same transaction (user_version lives in the DB header page, so it rolls back too).
 * - Before migrating an existing (non-empty) DB file, a consistent copy is written to
 *   <data dir>/backups/ with VACUUM INTO (includes WAL content).
 * - Migrations that rebuild tables set `foreignKeys: false`: PRAGMA foreign_keys is a no-op
 *   inside a transaction, so it is switched off around the transaction and a
 *   foreign_key_check runs before COMMIT (SQLite "12-step" table rebuild).
 */
export interface Migration {
  version: number;
  name: string;
  foreignKeys?: boolean; // default true; false = run with FK enforcement off (table rebuild)
  up(db: DatabaseSync): void;
}

/** v1 = the M1 schema exactly as shipped (baseline). IF NOT EXISTS so un-versioned M1 DBs adopt it as-is. */
export const SCHEMA_V1 = `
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
  role TEXT NOT NULL DEFAULT 'chat' CHECK (role IN ('chat','worker','maestro')),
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

/** Event-table indexes and triggers (append-only guard + FTS feed), recreated by v2. */
const EVENT_OBJECTS_V2 = `
DROP TRIGGER IF EXISTS event_ai;
DROP TRIGGER IF EXISTS event_no_update;
DROP TRIGGER IF EXISTS event_no_delete;
DROP INDEX IF EXISTS event_session;
CREATE INDEX event_session ON event(session_id, seq);
CREATE TRIGGER event_ai AFTER INSERT ON event WHEN new.text IS NOT NULL BEGIN
  INSERT INTO event_fts(rowid, text) VALUES (new.seq, new.text);
END;
CREATE TRIGGER event_no_update BEFORE UPDATE ON event BEGIN
  SELECT RAISE(ABORT, 'event table is append-only');
END;
CREATE TRIGGER event_no_delete BEFORE DELETE ON event BEGIN
  SELECT RAISE(ABORT, 'event table is append-only');
END;
`;

const SESSION_COLS = `id, project_id, name, agent, model, effort, native_id, parent_session_id, continued_from, role,
  permission_profile, dev_mode, cwd, worktree, status, wake_when_done, context_tokens, total_usage, tools,
  created_by, created_at, updated_at`;

export const MIGRATIONS: Migration[] = [
  { version: 1, name: "M1 baseline", up: (db) => db.exec(SCHEMA_V1) },
  {
    version: 2,
    name: "node_id on project/session; session.role CHECK chat|worker|maestro (table rebuild)",
    foreignKeys: false,
    up: (db) => {
      db.exec(`ALTER TABLE project ADD COLUMN node_id TEXT NOT NULL DEFAULT 'local';`);
      db.exec(`
CREATE TABLE session_new (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id),
  name TEXT NOT NULL,
  agent TEXT NOT NULL CHECK (agent IN ('claude','codex')),
  model TEXT,
  effort TEXT,
  native_id TEXT,
  parent_session_id TEXT REFERENCES session(id),
  continued_from TEXT REFERENCES session(id),
  role TEXT NOT NULL DEFAULT 'chat' CHECK (role IN ('chat','worker','maestro')),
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
  updated_at TEXT NOT NULL,
  node_id TEXT NOT NULL DEFAULT 'local'
);
-- pre-rename DBs (role 'dispatch', created_by 'dispatch') are mapped to 'maestro'
INSERT INTO session_new (${SESSION_COLS}, node_id)
  SELECT id, project_id, name, agent, model, effort, native_id, parent_session_id, continued_from,
    CASE role WHEN 'dispatch' THEN 'maestro' ELSE role END,
    permission_profile, dev_mode, cwd, worktree, status, wake_when_done, context_tokens, total_usage, tools,
    CASE created_by WHEN 'dispatch' THEN 'maestro' ELSE created_by END,
    created_at, updated_at, 'local'
  FROM session;
DROP TABLE session;
ALTER TABLE session_new RENAME TO session;
CREATE INDEX session_parent ON session(parent_session_id);
${EVENT_OBJECTS_V2}`);
    },
  },
  {
    // M3: parent_session_id, wake_when_done, worktree, created_by already exist (v1). Missing for the session tree:
    // the worker's latest report_result (JSON), the worktree branch, and an index for per-project name checks.
    // Plain ADD COLUMN: the event table and its append-only / FTS triggers are not touched.
    version: 3,
    name: "session.report + session.branch for sub-sessions (M3)",
    up: (db) => {
      db.exec(`ALTER TABLE session ADD COLUMN report TEXT;
ALTER TABLE session ADD COLUMN branch TEXT;
CREATE INDEX IF NOT EXISTS session_project_name ON session(project_id, name);`);
    },
  },
  {
    // M3 step 2a (design §6.5, §6.6): per-project allow rules for medium-risk clean Bash commands. A new table only:
    // the event table and its append-only / FTS triggers are not touched.
    version: 4,
    name: "allow_rule table (per-project Bash allow rules, M3 step 2a)",
    up: (db) => {
      db.exec(`CREATE TABLE allow_rule (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL REFERENCES project(id),
  kind TEXT NOT NULL CHECK (kind IN ('bash_exact','bash_prefix')),
  pattern TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  note TEXT,
  UNIQUE (project, kind, pattern)
);
CREATE INDEX allow_rule_project ON allow_rule(project);`);
    },
  },
  {
    // M3 worker_role (design §6.8): the role of a worker sub-session (worker | reviewer | tester). session.role keeps its
    // chat|worker|maestro CHECK (a different thing: the kind of session), so this is a separate nullable column, validated
    // by the daemon. Plain ADD COLUMN: the event table and its triggers are not touched; NULL = plain worker.
    version: 5,
    name: "session.worker_role (M3 worker identities)",
    up: (db) => { db.exec(`ALTER TABLE session ADD COLUMN worker_role TEXT;`); },
  },
  {
    // Interactive sub-sessions (design §5.7): spawn_subsession interactive:true makes the child a conversation the user can
    // talk to directly (no report_result needed; the user's own messages do not wake the parent). Plain ADD COLUMN; 0 = task worker.
    version: 6,
    name: "session.interactive (conversational sub-sessions)",
    up: (db) => { db.exec(`ALTER TABLE session ADD COLUMN interactive INTEGER NOT NULL DEFAULT 0;`); },
  },
  {
    // Per-session permission mode (design §6.6): manual | auto | accept_edits | plan (default retired in v15), validated by the daemon
    // (no CHECK: ADD COLUMN stays trivial). Every existing session is 'default' (= today's behaviour). The `effort` column
    // has existed since v1 and is now used.
    version: 7,
    name: "session.permission_mode (per-session permission modes)",
    up: (db) => { db.exec(`ALTER TABLE session ADD COLUMN permission_mode TEXT NOT NULL DEFAULT 'default';`); },
  },
  {
    // Archive + delete. archived_at (ISO time, NULL = active) hides a session from the tree / Recents / Needs input; its events stay
    // (searchable, readable by an ancestor). Delete is permanent and needs the event table to allow DELETE, but only for events whose
    // session row is already gone (the daemon deletes the session first inside one transaction with deferred FKs): the append-only
    // guard stays for every other case. External-content FTS needs the old text fed back to drop the index rows (event_ad).
    version: 8,
    name: "session.archived_at; event delete allowed only for a removed session (archive + delete)",
    up: (db) => {
      db.exec(`ALTER TABLE session ADD COLUMN archived_at TEXT;
DROP TRIGGER IF EXISTS event_no_delete;
CREATE TRIGGER event_no_delete BEFORE DELETE ON event WHEN EXISTS (SELECT 1 FROM session WHERE id = old.session_id) BEGIN
  SELECT RAISE(ABORT, 'event table is append-only');
END;
CREATE TRIGGER event_ad AFTER DELETE ON event WHEN old.text IS NOT NULL BEGIN
  INSERT INTO event_fts(event_fts, rowid, text) VALUES ('delete', old.seq, old.text);
END;`);
    },
  },
  {
    // The model the CLI actually used (Claude init event model, Codex thread/start|resume response model): `model` is only what
    // was requested (NULL = the CLI default), which can change over time. Updated at every (re)start; NULL until a session has started once.
    version: 9,
    name: "session.resolved_model (actual model reported by the CLI)",
    up: (db) => { db.exec(`ALTER TABLE session ADD COLUMN resolved_model TEXT;`); },
  },
  {
    // Context window size (tokens) the CLI reported for the model (Claude result.modelUsage[model].contextWindow, Codex
    // thread/tokenUsage/updated modelContextWindow; m0-results T). Updated every turn; NULL until a turn reported one. Never guessed.
    version: 10,
    name: "session.context_window (model context window reported by the CLI)",
    up: (db) => { db.exec(`ALTER TABLE session ADD COLUMN context_window INTEGER;`); },
  },
  {
    // Context breakdown (JSON text) as the CLI itself reports it: Claude's `get_context_usage` control request after each turn
    // (m0-results U). NULL for Codex (its app-server has no per-category data) and until the first turn finished.
    version: 11,
    name: "session.context_breakdown (Claude get_context_usage categories)",
    up: (db) => { db.exec(`ALTER TABLE session ADD COLUMN context_breakdown TEXT;`); },
  },
  {
    // Slack notifications (design §8.6): per-session mute, the Slack thread of each session, and the event-kind toggles.
    version: 12,
    name: "notifications: session.notify_muted, notify_thread (Slack thread per session), notify_setting (kind toggles)",
    up: (db) => {
      db.exec(`ALTER TABLE session ADD COLUMN notify_muted INTEGER NOT NULL DEFAULT 0;`);
      db.exec(`CREATE TABLE notify_thread (session_id TEXT PRIMARY KEY, channel TEXT NOT NULL, thread_ts TEXT NOT NULL, created_at TEXT NOT NULL);`);
      db.exec(`CREATE TABLE notify_setting (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
    },
  },
  {
    // In-app notification inbox (design §8.6): attention events (approvals, questions, reports, errors, quota) kept for the web UI.
    // status: 'open' (approval/question still waiting), 'resolved' (answered / gone), 'info' (informational, nothing to answer).
    version: 13,
    name: "inbox_item (in-app notification inbox)",
    up: (db) => {
      db.exec(`CREATE TABLE inbox_item (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at TEXT NOT NULL,
        kind TEXT NOT NULL,
        session_id TEXT,
        session_name TEXT,
        project TEXT,
        agent TEXT,
        summary TEXT NOT NULL,
        risk TEXT,
        category TEXT,
        request_id TEXT,
        dedupe_key TEXT,
        status TEXT NOT NULL,
        resolved_at TEXT,
        read_at TEXT,
        count INTEGER NOT NULL DEFAULT 1
      );`);
      db.exec(`CREATE UNIQUE INDEX inbox_item_dedupe ON inbox_item(dedupe_key);`);
      db.exec(`CREATE INDEX inbox_item_session ON inbox_item(session_id, status);`);
    },
  },
  {
    // Sub-session activity digest (design §6.4): per-session cursor into the event log. Existing sessions start at the current end, so an upgrade does not replay history.
    version: 14,
    name: "session.digest_seq (sub-session activity digest cursor)",
    up: (db) => {
      db.exec(`ALTER TABLE session ADD COLUMN digest_seq INTEGER NOT NULL DEFAULT 0;`);
      db.exec(`UPDATE session SET digest_seq = (SELECT COALESCE(MAX(seq),0) FROM event);`);
    },
  },
  {
    // Four permission modes (design §6.6, change-log 46): `default` is gone (-> accept_edits, the new default). prev_permission_mode =
    // the last non-plan mode, so leaving plan mode returns to it. The column default stays 'default' (SQLite cannot change it); the
    // daemon always inserts an explicit mode and accepts `default` as an API alias of accept_edits.
    version: 15,
    name: "permission modes: default -> accept_edits, session.prev_permission_mode",
    up: (db) => {
      db.exec(`UPDATE session SET permission_mode = 'accept_edits' WHERE permission_mode NOT IN ('manual','auto','accept_edits','plan');`);
      db.exec(`ALTER TABLE session ADD COLUMN prev_permission_mode TEXT;`);
    },
  },
];

export const LATEST_VERSION = MIGRATIONS.at(-1)!.version;

export function userVersion(db: DatabaseSync): number {
  return Number((db.prepare("PRAGMA user_version").get() as any).user_version);
}

function hasUserTables(db: DatabaseSync): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' LIMIT 1").get();
}

export interface MigrateResult { from: number; to: number; backup: string | null; applied: string[] }

export function migrate(db: DatabaseSync, opts: { dbPath: string; backupDir?: string; migrations?: Migration[]; log?: (s: string) => void } ): MigrateResult {
  const migrations = opts.migrations ?? MIGRATIONS;
  const from = userVersion(db);
  const target = migrations.at(-1)?.version ?? 0;
  if (from > target) throw new Error(`database schema version ${from} is newer than this daemon supports (${target})`);
  const pending = migrations.filter((m) => m.version > from);
  const res: MigrateResult = { from, to: from, backup: null, applied: [] };
  if (!pending.length) return res;

  if (opts.dbPath !== ":memory:" && hasUserTables(db)) {
    const dir = opts.backupDir ?? path.join(path.dirname(opts.dbPath), "backups");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const file = path.join(dir, `${path.basename(opts.dbPath)}.v${from}.${stamp}.bak`);
    db.prepare("VACUUM INTO ?").run(file);
    fs.chmodSync(file, 0o600);
    res.backup = file;
    opts.log?.(`backed up DB (schema v${from}) to ${file}`);
  }

  for (const m of pending) {
    const fkOff = m.foreignKeys === false;
    if (fkOff) db.exec("PRAGMA foreign_keys=OFF");
    try {
      db.exec("BEGIN IMMEDIATE");
      try {
        m.up(db);
        if (fkOff) {
          const bad = db.prepare("PRAGMA foreign_key_check").all();
          if (bad.length) throw new Error(`migration v${m.version}: foreign key check failed: ${JSON.stringify(bad.slice(0, 3))}`);
        }
        db.exec(`PRAGMA user_version = ${m.version}`);
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    } finally {
      if (fkOff) db.exec("PRAGMA foreign_keys=ON");
    }
    res.to = m.version;
    res.applied.push(`v${m.version} ${m.name}`);
    opts.log?.(`migrated DB to schema v${m.version}: ${m.name}`);
  }
  return res;
}
