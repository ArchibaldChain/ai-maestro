import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Store } from "../src/db.ts";
import { LATEST_VERSION, MIGRATIONS, SCHEMA_V1, migrate, userVersion, type Migration } from "../src/migrations.ts";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "maestro-mig-"));

/** Schema objects (excluding FTS shadow tables), normalized for comparison. */
function schemaOf(db: DatabaseSync) {
  return (db.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master
    WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE 'event_fts_%' ORDER BY type, name`).all() as any[])
    .map((r) => ({ ...r, sql: r.sql == null ? null : String(r.sql).replace(/\s+/g, " ").replace(/IF NOT EXISTS /g, "") }));
}

/** Build a DB exactly as the M1 daemon left it: M1 schema, user_version 0, some rows. */
function buildM1Db(file: string, opts: { legacyDispatch?: boolean } = {}) {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;");
  db.exec(opts.legacyDispatch ? SCHEMA_V1.replace("('chat','worker','maestro')", "('chat','worker','dispatch')") : SCHEMA_V1);
  const t = "2026-11-27T10:00:00.000Z";
  db.prepare("INSERT INTO project (id,name,path,trusted,created_at) VALUES ('p1','proj','/tmp/proj',0,?)").run(t);
  const ins = db.prepare(`INSERT INTO session (id,project_id,name,agent,model,native_id,parent_session_id,role,permission_profile,
    dev_mode,cwd,status,total_usage,tools,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  ins.run("s1", "p1", "one", "claude", "haiku", "nat-1", null, "chat", "dev", 1, "/tmp/proj", "idle", '{"turns":2}', '["Read"]', "user", t, t);
  ins.run("s2", "p1", "two", "claude", null, null, "s1", opts.legacyDispatch ? "dispatch" : "worker", "worker", 0, "/tmp/proj", "dormant", null, null,
    opts.legacyDispatch ? "dispatch" : "session:s1", t, t);
  const ev = db.prepare(`INSERT INTO event (session_id,ts,kind,"trigger",payload,text) VALUES (?,?,?,?,?,?)`);
  ev.run("s1", t, "user_msg", "user", '{"text":"remember PELICAN"}', "remember PELICAN");
  ev.run("s1", t, "assistant_msg", null, '{"text":"ok"}', "ok");
  ev.run("s2", t, "status", null, '{"status":"dormant"}', null);
  db.close();
}

test("migrations: M1 DB (v0/v1) -> latest keeps data, adds node_id, fixes role CHECK, keeps append-only + FTS, backs up", () => {
  for (const legacyDispatch of [false, true]) {
    const dir = tmp();
    const file = path.join(dir, "maestro-ai.db");
    buildM1Db(file, { legacyDispatch });
    const logs: string[] = [];
    const st = new Store(file, { log: (s) => logs.push(s) });
    const db = st.db;
    assert.equal(userVersion(db), LATEST_VERSION);
    assert.equal(LATEST_VERSION, 15);
    assert.equal(st.migration.from, 0);
    assert.deepEqual(st.migration.applied.map((a) => a.split(" ")[0]), ["v1", "v2", "v3", "v4", "v5", "v6", "v7", "v8", "v9", "v10", "v11", "v12", "v13", "v14", "v15"]);

    // backup taken before migrating, and it is the untouched pre-migration DB
    assert.ok(st.migration.backup && fs.existsSync(st.migration.backup));
    assert.equal(path.dirname(st.migration.backup!), path.join(dir, "backups"));
    const bak = new DatabaseSync(st.migration.backup!, { readOnly: true });
    assert.equal(userVersion(bak), 0);
    assert.equal((bak.prepare("SELECT COUNT(*) c FROM event").get() as any).c, 3);
    bak.close();

    // data kept
    const s1 = st.getSession("s1")!;
    assert.equal(s1.model, "haiku"); assert.equal(s1.native_id, "nat-1"); assert.equal(s1.dev_mode, 1);
    assert.equal(s1.permission_mode, "accept_edits"); assert.equal(s1.prev_permission_mode, null); assert.equal(s1.effort, null); // v15: default -> accept_edits
    assert.equal(s1.total_usage, '{"turns":2}'); assert.equal(s1.node_id, "local");
    const s2 = st.getSession("s2")!;
    assert.equal(s2.parent_session_id, "s1");
    assert.equal(s2.role, legacyDispatch ? "maestro" : "worker");
    assert.equal(s2.created_by, legacyDispatch ? "maestro" : "session:s1");
    assert.equal((db.prepare("SELECT node_id FROM project WHERE id='p1'").get() as any).node_id, "local");
    // v3: report / branch columns exist and default to NULL on old rows (existing worker rows keep working)
    assert.equal(s2.report, null); assert.equal(s2.branch, null);
    assert.equal((db.prepare("SELECT COUNT(*) c FROM event").get() as any).c, 3);
    // v5: worker_role column: NULL on old worker rows (= plain worker), no CHECK on session.role touched
    assert.equal(s2.worker_role, null);
    // v4: allow_rule table, per project, kind CHECK, unique pattern, FK to project
    assert.deepEqual(st.listRules("p1"), []);
    const r1 = st.addRule({ project: "p1", kind: "bash_exact", pattern: "npm test", createdBy: "user", note: "tests" });
    assert.equal(st.listRules("p1")[0].id, r1.id);
    assert.throws(() => st.addRule({ project: "p1", kind: "bash_exact", pattern: "npm test", createdBy: "user" }), /UNIQUE/);
    assert.throws(() => db.prepare("INSERT INTO allow_rule VALUES ('x','p1','regex','a','u','t',NULL)").run(), /CHECK/);
    assert.throws(() => st.addRule({ project: "nope", kind: "bash_exact", pattern: "ls", createdBy: "user" }), /FOREIGN KEY/);
    assert.equal(st.deleteRule("p1", r1.id), true); assert.equal(st.deleteRule("p1", r1.id), false);

    // constraints
    const t = new Date().toISOString();
    const ins = db.prepare(`INSERT INTO session (id,project_id,name,agent,role,cwd,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)`);
    ins.run("s3", "p1", "m", "codex", "maestro", "/tmp/proj", t, t);
    assert.throws(() => ins.run("s4", "p1", "d", "claude", "dispatch", "/tmp/proj", t, t), /CHECK/);
    assert.throws(() => ins.run("s5", "p1", "x", "gemini", "chat", "/tmp/proj", t, t), /CHECK/);
    assert.throws(() => ins.run("s6", "nope", "x", "claude", "chat", "/tmp/proj", t, t), /FOREIGN KEY/);
    assert.equal(st.getSession("s3")!.node_id, "local");
    assert.equal((db.prepare("PRAGMA foreign_keys").get() as any).foreign_keys, 1);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    assert.throws(() => db.exec("UPDATE event SET kind='x'"), /append-only/);
    assert.throws(() => db.exec("DELETE FROM event"), /append-only/);
    assert.throws(() => db.exec("DELETE FROM session WHERE id='s1'"), /FOREIGN KEY/); // event still references it

    // FTS: old rows still indexed, new rows indexed by the recreated trigger
    st.appendEvent({ session_id: "s1", kind: "assistant_msg", payload: {}, text: "flamingo after migration" });
    assert.equal(st.search("PELICAN").length, 1);
    assert.equal(st.search("flamingo")[0].session_id, "s1");
    assert.ok(logs.some((l) => l.includes("backed up")));
    st.close();

    // re-open: nothing pending, no second backup
    const st2 = new Store(file);
    assert.equal(st2.migration.applied.length, 0);
    assert.equal(st2.migration.backup, null);
    assert.equal(fs.readdirSync(path.join(dir, "backups")).length, 1);
    st2.close();
  }
});

test("migrations: fresh DB reaches the same final schema as a migrated M1 DB, without a backup", () => {
  const dir = tmp();
  const m1 = path.join(dir, "old.db");
  buildM1Db(m1);
  const a = new Store(m1);
  const b = new Store(path.join(dir, "fresh.db"));
  assert.equal(b.migration.backup, null);
  assert.equal(userVersion(b.db), LATEST_VERSION);
  assert.deepEqual(schemaOf(b.db), schemaOf(a.db));
  const names = schemaOf(b.db).map((r) => `${r.type}:${r.name}`);
  for (const n of ["table:session", "table:project", "table:event", "table:allow_rule", "index:allow_rule_project", "index:session_parent", "index:session_project_name", "index:event_session",
    "trigger:event_ai", "trigger:event_no_update", "trigger:event_no_delete"]) assert.ok(names.includes(n), n);
  assert.ok(!names.includes("table:session_new"));
  a.close(); b.close();
});

test("migrations: a failing migration rolls back data and user_version", () => {
  const dir = tmp();
  const file = path.join(dir, "x.db");
  const db = new DatabaseSync(file);
  migrate(db, { dbPath: file, migrations: MIGRATIONS });
  db.exec("INSERT INTO project (id,name,path,trusted,created_at) VALUES ('p','p','/p',0,'t')");
  const bad: Migration = { version: LATEST_VERSION + 1, name: "boom", up: (d) => {
    d.exec("ALTER TABLE project ADD COLUMN junk TEXT; DELETE FROM project;");
    throw new Error("boom");
  } };
  assert.throws(() => migrate(db, { dbPath: file, migrations: [...MIGRATIONS, bad] }), /boom/);
  assert.equal(userVersion(db), LATEST_VERSION);
  assert.equal((db.prepare("SELECT COUNT(*) c FROM project").get() as any).c, 1);
  assert.ok(!(db.prepare("PRAGMA table_info(project)").all() as any[]).some((c) => c.name === "junk"));
  assert.equal(fs.readdirSync(path.join(dir, "backups")).length, 1); // backup still taken before attempting
  // a DB newer than the daemon is refused
  db.exec(`PRAGMA user_version = ${LATEST_VERSION + 5}`);
  assert.throws(() => migrate(db, { dbPath: file }), /newer/);
  db.close();
});
