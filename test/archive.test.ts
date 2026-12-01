import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../src/db.ts";
import { SessionManager, type LiveMessage } from "../src/session-manager.ts";
import { createHandler } from "../src/server.ts";
import { McpTools, CHAT_TOOLS, WORKER_TOOLS, MAESTRO_TOOLS, TOOLS, toolsForRole } from "../src/mcp.ts";
import { createWorktree } from "../src/worktree.ts";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-claude.mjs");
const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x",
  GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" } }).trim();

function gitRepo() {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "maestro-arc-repo-")));
  git(d, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(d, "README.md"), "x\n");
  git(d, "add", "."); git(d, "commit", "-q", "-m", "init");
  return d;
}

async function setup(o: { maxRunning?: number } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-arc-"));
  const store = new Store(path.join(dataDir, "t.db"));
  const token = "ui-token";
  let handler: http.RequestListener = () => {};
  const srv = http.createServer((q, r) => handler(q, r));
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(srv.address() as any).port}`;
  const manager = new SessionManager({ store, dataDir, claudeBin: FAKE, baseEnv: process.env, mcpUrl: `${base}/mcp`, ...o });
  handler = createHandler({ store, manager, token }) as any;
  const msgs: LiveMessage[] = [];
  const waiters: [(m: LiveMessage) => boolean, (m: LiveMessage) => void][] = [];
  manager.on("live", (m: LiveMessage) => { msgs.push(m); for (const w of [...waiters]) if (w[0](m)) { waiters.splice(waiters.indexOf(w), 1); w[1](m); } });
  const next = (pred: (m: LiveMessage) => boolean, ms = 8000) => {
    const hit = msgs.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise<any>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("timeout waiting for live message")), ms);
      waiters.push([pred, (m) => { clearTimeout(t); resolve(m); }]);
    });
  };
  const reply = (id: string, re: RegExp) => next((m) => m.kind === "event" && m.event.session_id === id && m.event.kind === "assistant_msg" && re.test(m.event.text ?? ""));
  const h = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const api = (method: string, p: string, b?: unknown, hd: Record<string, string> = h) => fetch(base + p, { method, headers: hd, body: b === undefined ? undefined : JSON.stringify(b) });
  const tok = (id: string) => (manager as any).tokenOf.get(id) as string | undefined;
  const close = async () => { await manager.shutdown(); srv.closeAllConnections(); srv.close(); store.close(); };
  return { store, manager, base, h, api, next, reply, tok, close, dataDir };
}

/** boss -> w1 -> w2 (workers), plus a separate top-level session. Rows only: nothing runs. */
function tree(t: Awaited<ReturnType<typeof setup>>, cwd: string) {
  const boss = t.manager.createSession({ cwd, name: "boss" });
  const w1 = t.manager.createSession({ cwd, name: "w1", role: "worker", parentSessionId: boss.id, projectId: boss.project_id });
  const w2 = t.manager.createSession({ cwd, name: "w2", role: "worker", parentSessionId: w1.id, projectId: boss.project_id });
  const other = t.manager.createSession({ cwd, name: "other" });
  t.store.appendEvent({ session_id: w2.id, kind: "assistant_msg", payload: { text: "the zebra needle" }, text: "the zebra needle" });
  return { boss, w1, w2, other };
}

test("archive: cascades to sub-sessions, leaves lists / concurrency / wakeups, stays searchable and readable by the ancestor", async () => {
  const t = await setup();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-arc-p-"));
  try {
    const { boss, w1, w2, other } = tree(t, cwd);
    const r = await t.api("POST", `/api/sessions/${w1.id}/archive`, {});
    assert.equal(r.status, 200);
    assert.deepEqual((await r.json()).archived.sort(), [w1.id, w2.id].sort());
    for (const s of [w1, w2]) assert.ok(t.store.getSession(s.id)!.archived_at);
    assert.equal(t.store.getSession(boss.id)!.archived_at, null);
    // status event logged on both
    assert.ok(t.store.eventsAfter(0, w1.id).some((e) => e.kind === "status" && JSON.parse(e.payload).archived));
    // listings: /api/state splits, store lists, children/descendants of the parent skip them
    const st = await (await t.api("GET", "/api/state")).json();
    assert.deepEqual(st.sessions.map((s: any) => s.name).sort(), ["boss", "other"]);
    assert.deepEqual(st.archived.map((s: any) => s.name).sort(), ["w1", "w2"]);
    assert.ok(st.archived.every((s: any) => s.archived_at));
    assert.deepEqual(t.store.children(boss.id), []);
    assert.equal(t.store.descendants(boss.id).length, 0);
    assert.equal(t.store.descendants(boss.id, true).length, 2);
    // an archived session never wakes
    assert.throws(() => t.manager.sendMessage(w1.id, "hi"), /archived/);
    assert.equal(t.manager.runtimeInfo(w1.id).running, 0);
    // the parent (MCP) can still read it and search its history; list_children does not show it
    const tools = new McpTools({ store: t.store, manager: t.manager });
    const read = JSON.parse(await tools.call(boss, "read_session", { session_id: w1.id }));
    assert.equal(read.id, w1.id);
    const hits = JSON.parse(await tools.call(boss, "search_history", { query: "zebra" }));
    assert.equal(hits.hits.length, 1);
    assert.equal(JSON.parse(await tools.call(boss, "list_children", {})).children.length, 0);
    await assert.rejects(tools.call(boss, "send_to_session", { session_id: w1.id, message: "x" }), /archived/);
    // not an ancestor: no access
    await assert.rejects(tools.call(other, "read_session", { session_id: w1.id }), /no sub-session/);
    // the UI search endpoint finds it too
    const found = await (await t.api("GET", "/api/search?q=zebra")).json();
    assert.equal(found.length, 1);
    // double archive and unarchive of a non-archived session are state errors
    assert.equal((await t.api("POST", `/api/sessions/${w1.id}/archive`, {})).status, 409);
    assert.equal((await t.api("POST", `/api/sessions/${other.id}/unarchive`, {})).status, 409);
    // unarchive brings back the session and the descendants that were archived
    const u = await t.api("POST", `/api/sessions/${w1.id}/unarchive`, {});
    assert.deepEqual((await u.json()).unarchived.sort(), [w1.id, w2.id].sort());
    assert.equal(t.store.descendants(boss.id).length, 2);
    assert.ok(t.store.eventsAfter(0, w1.id).some((e) => e.kind === "status" && JSON.parse(e.payload).unarchived));
    // archived session keeps its name reserved (its worktree dir / branch are still there)
    await t.api("POST", `/api/sessions/${w2.id}/archive`, {});
    assert.equal(t.store.sessionByName(boss.project_id, "w2")?.id, w2.id);
  } finally { await t.close(); }
});

test("archive: a running session needs stop (409 without, stopped + dropped approval with); archived never counts toward concurrency", async () => {
  const t = await setup({ maxRunning: 1 });
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-arc-p-"));
  try {
    const a = t.manager.createSession({ cwd, name: "a" });
    const b = t.manager.createSession({ cwd, name: "b" });
    t.manager.sendMessage(a.id, "WRITE please"); // chat session: the Write waits for the user
    await t.next((m) => m.kind === "approvals" && m.approvals.some((x) => x.sessionId === a.id));
    assert.equal(t.manager.listApprovals().length, 1);
    const no = await t.api("POST", `/api/sessions/${a.id}/archive`, {});
    assert.equal(no.status, 409);
    assert.match((await no.json()).error, /stop first/);
    assert.equal(t.store.getSession(a.id)!.archived_at, null);
    // b waits for the only slot
    t.manager.sendMessage(b.id, "hello");
    assert.equal(t.store.getSession(b.id)!.status, "queued");
    const ok = await t.api("POST", `/api/sessions/${a.id}/archive`, { stop: true });
    assert.equal(ok.status, 200);
    assert.deepEqual((await ok.json()).stopped, [a.id]);
    assert.equal(t.manager.listApprovals().length, 0);
    await t.reply(b.id, /echo: hello/); // the slot went to b
    const sa = t.store.getSession(a.id)!;
    assert.ok(sa.archived_at); assert.equal(sa.status, "dormant");
    assert.equal(t.manager.runtimeInfo(a.id).live, false);
  } finally { await t.close(); }
});

test("delete: cascades to sub-sessions and events, nulls continued_from, keeps handoff and search working; backup taken once", async () => {
  const t = await setup();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-arc-p-"));
  try {
    const { boss, w1, w2, other } = tree(t, cwd);
    t.store.appendEvent({ session_id: boss.id, kind: "user_msg", payload: { text: "bossword" }, text: "bossword" });
    t.store.appendEvent({ session_id: other.id, kind: "user_msg", payload: { text: "otherword" }, text: "otherword" });
    const cont = t.manager.createSession({ cwd, name: "cont", continuedFrom: boss.id });
    const pv = await (await t.api("GET", `/api/sessions/${boss.id}/delete-preview`)).json();
    assert.equal(pv.sub_sessions, 2); assert.equal(pv.events, 2); assert.equal(pv.continued_by, 1); assert.deepEqual(pv.running, []);
    assert.equal(pv.can_remove_worktrees, false);
    const r = await t.api("DELETE", `/api/sessions/${boss.id}`);
    assert.equal(r.status, 200);
    const out = await r.json();
    assert.deepEqual(out.deleted.sort(), [boss.id, w1.id, w2.id].sort());
    assert.equal(out.events, 2);
    assert.ok(out.backup && fs.existsSync(out.backup));
    for (const s of [boss, w1, w2]) assert.equal(t.store.getSession(s.id), undefined);
    assert.equal(t.store.eventsAfter(0, w2.id).length, 0);
    assert.equal(t.store.getSession(cont.id)!.continued_from, null);
    assert.equal(t.store.getSession(other.id)!.name, "other");
    // FTS index entries went with the events; the others still match
    assert.equal(t.store.search("zebra").length, 0);
    assert.equal(t.store.search("bossword").length, 0);
    assert.equal(t.store.search("otherword").length, 1);
    assert.equal(t.store.historyScope(cont.id).length, 0);
    // handoff of the survivor still builds
    assert.equal(t.store.db.prepare("PRAGMA foreign_key_check").all().length, 0);
    const brief = await (await t.api("GET", `/api/sessions/${other.id}/handoff`)).json();
    assert.match(brief.text, /otherword/);
    // later search_history of the continued session works (empty scope, own history)
    const tools = new McpTools({ store: t.store, manager: t.manager });
    t.store.appendEvent({ session_id: cont.id, kind: "assistant_msg", payload: { text: "kiwi" }, text: "kiwi" });
    assert.equal(JSON.parse(await tools.call(cont, "search_history", { query: "kiwi" })).hits.length, 1);
    // append-only still guarded for live sessions
    assert.throws(() => t.store.db.exec("DELETE FROM event"), /append-only/);
    // a second delete does not make another backup file
    const second = await (await t.api("DELETE", `/api/sessions/${cont.id}`)).json();
    assert.equal(second.backup, out.backup);
    assert.equal(fs.readdirSync(path.join(t.dataDir, "backups")).filter((f) => f.includes("predelete")).length, 1);
    assert.equal((await t.api("DELETE", `/api/sessions/${cont.id}`)).status, 404);
  } finally { await t.close(); }
});

test("delete: refuses while running; worktree removal only when clean and merged, otherwise 409 and nothing is deleted", async () => {
  const t = await setup();
  const repo = gitRepo();
  try {
    const boss = t.manager.createSession({ cwd: repo, name: "boss" });
    const mk = (name: string) => {
      const wt = createWorktree(repo, name);
      return t.manager.createSession({ cwd: wt.cwd, name, role: "worker", parentSessionId: boss.id, projectId: boss.project_id, worktree: wt.path, branch: wt.branch });
    };
    const clean = mk("clean"), dirty = mk("dirty"), ahead = mk("ahead");
    fs.writeFileSync(path.join(dirty.worktree!, "x.txt"), "wip\n");
    fs.writeFileSync(path.join(ahead.worktree!, "y.txt"), "y\n");
    git(ahead.worktree!, "add", "."); git(ahead.worktree!, "commit", "-q", "-m", "work");
    const pv = await (await t.api("GET", `/api/sessions/${boss.id}/delete-preview`)).json();
    const by = Object.fromEntries(pv.worktrees.map((w: any) => [w.session, w]));
    assert.equal(by.clean.removable, true);
    assert.equal(by.dirty.removable, false); assert.match(by.dirty.reason, /uncommitted/);
    assert.equal(by.ahead.removable, false); assert.match(by.ahead.reason, /not merged/);
    assert.equal(pv.can_remove_worktrees, false);
    // asking for removal while one worktree is dirty / unmerged: refused as a whole
    const bad = await t.api("DELETE", `/api/sessions/${boss.id}?remove_worktree=1`);
    assert.equal(bad.status, 409);
    assert.ok(t.store.getSession(boss.id));
    // running: refused
    t.manager.sendMessage(clean.id, "SLOW hi");
    const run = await t.api("DELETE", `/api/sessions/${clean.id}`);
    assert.equal(run.status, 409); assert.match((await run.json()).error, /stop first/);
    await t.reply(clean.id, /echo/);
    await t.manager.stopProcess(clean.id);
    await t.next((m) => m.kind === "session" && m.session.id === clean.id && m.session.status === "dormant");
    // delete only the clean one with removal: its worktree and branch go, the others stay
    const ok = await t.api("DELETE", `/api/sessions/${clean.id}?remove_worktree=1`);
    assert.equal(ok.status, 200);
    const out = await ok.json();
    assert.equal(out.worktrees_removed, 1); assert.deepEqual(out.worktree_errors, []);
    assert.ok(!fs.existsSync(clean.worktree!));
    assert.equal(git(repo, "branch", "--list", "maestro/clean"), "");
    assert.ok(fs.existsSync(dirty.worktree!)); assert.ok(fs.existsSync(ahead.worktree!));
    // default delete keeps the worktree and branch
    const keep = await t.api("DELETE", `/api/sessions/${dirty.id}`);
    assert.equal(keep.status, 200);
    assert.equal((await keep.json()).worktrees_removed, 0);
    assert.ok(fs.existsSync(dirty.worktree!));
    assert.match(git(repo, "branch", "--list", "maestro/dirty"), /maestro\/dirty/);
    assert.equal(git(repo, "status", "--porcelain"), "");
    // a row pointing at a path that is not a Maestro worktree is never removable
    const evil = t.manager.createSession({ cwd: repo, name: "evil", role: "worker", parentSessionId: boss.id, projectId: boss.project_id, worktree: path.join(repo, "src"), branch: "main" });
    fs.mkdirSync(path.join(repo, "src"));
    const pe = await (await t.api("GET", `/api/sessions/${evil.id}/delete-preview`)).json();
    assert.equal(pe.worktrees[0].removable, false);
    assert.equal((await t.api("DELETE", `/api/sessions/${evil.id}?remove_worktree=1`)).status, 409);
    assert.ok(fs.existsSync(path.join(repo, "src")));
  } finally { await t.close(); }
});

test("archive / unarchive / delete / rename are UI-token only: MCP session tokens and anonymous calls are rejected", async () => {
  const t = await setup();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-arc-p-"));
  try {
    const boss = t.manager.createSession({ cwd, name: "boss" });
    const kid = t.manager.createSession({ cwd, name: "kid", role: "worker", parentSessionId: boss.id, projectId: boss.project_id });
    t.manager.sendMessage(boss.id, "hello");
    await t.reply(boss.id, /echo: hello/);
    const mcpTok = t.tok(boss.id)!;
    assert.ok(mcpTok);
    for (const [method, sub, body] of [["POST", "/archive", {}], ["POST", "/unarchive", {}], ["DELETE", "", undefined], ["GET", "/delete-preview", undefined], ["PATCH", "", { name: "x" }]] as const) {
      for (const hd of [{ authorization: `Bearer ${mcpTok}`, "content-type": "application/json" }, { "content-type": "application/json" }] as Record<string, string>[]) {
        const r = await t.api(method, `/api/sessions/${kid.id}${sub}`, body, hd);
        assert.equal(r.status, 401, `${method} ${sub}`);
      }
    }
    assert.ok(t.store.getSession(kid.id)); assert.equal(t.store.getSession(kid.id)!.archived_at, null); assert.equal(t.store.getSession(kid.id)!.name, "kid");
    // there is no MCP tool for delete / rename (archive / unarchive exist, descendants only, see below)
    for (const role of ["chat", "worker", "maestro"] as const) {
      assert.ok(!toolsForRole(role).some((n) => /delete|rename/.test(n)), role);
    }
    assert.ok(!Object.keys(TOOLS).some((n) => /delete|rename/.test(n)));
  } finally { await t.close(); }
});

test("rename: PATCH name (UI), trimmed, unique per project, logged", async () => {
  const t = await setup();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-arc-p-"));
  try {
    const a = t.manager.createSession({ cwd, name: "a" });
    const b = t.manager.createSession({ cwd, name: "b" });
    const ok = await t.api("PATCH", `/api/sessions/${a.id}`, { name: "  New name " });
    assert.equal(ok.status, 200); assert.equal((await ok.json()).name, "New name");
    assert.ok(t.store.eventsAfter(0, a.id).some((e) => e.kind === "status" && JSON.parse(e.payload).renamed?.to === "New name"));
    assert.equal((await t.api("PATCH", `/api/sessions/${b.id}`, { name: "New name" })).status, 409);
    assert.equal((await t.api("PATCH", `/api/sessions/${b.id}`, { name: "  " })).status, 400);
    assert.equal((await t.api("PATCH", `/api/sessions/${b.id}`, {})).status, 400);
  } finally { await t.close(); }
});

const callTool = (t: Awaited<ReturnType<typeof setup>>, caller: string, name: string, args: unknown) =>
  new McpTools({ store: t.store, manager: t.manager }).call(t.store.getSession(caller)!, name, args).then((r) => JSON.parse(r), (e) => ({ error: String(e.message) }));

test("archive_session / unarchive_session (chat): descendants only, cascade, who is recorded, delete tool absent, tool sets", async () => {
  const t = await setup();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-arc-p-"));
  try {
    assert.ok(CHAT_TOOLS.includes("archive_session") && CHAT_TOOLS.includes("unarchive_session"));
    assert.ok(MAESTRO_TOOLS.includes("archive_session") && MAESTRO_TOOLS.includes("unarchive_session") && MAESTRO_TOOLS.includes("stop_session"));
    assert.ok(!WORKER_TOOLS.some((n) => /archive/.test(n)));
    const { boss, w1, w2, other } = tree(t, cwd);
    const sib = t.manager.createSession({ cwd, name: "sib", role: "worker", parentSessionId: boss.id, projectId: boss.project_id });
    // not a descendant == not found: itself, an ancestor, a sibling's subtree owner, an unrelated session
    const cc = t.manager.createSession({ cwd, name: "cc", parentSessionId: boss.id, projectId: boss.project_id });
    const cc2 = t.manager.createSession({ cwd, name: "cc2", parentSessionId: boss.id, projectId: boss.project_id });
    for (const [caller, target] of [[boss.id, boss.id], [cc.id, boss.id], [cc.id, cc2.id], [cc.id, w1.id], [boss.id, other.id], [other.id, w1.id]] as const) {
      const r = await callTool(t, caller, "archive_session", { session_id: target });
      assert.match(r.error, /no sub-session/, `${caller}->${target}`);
      assert.equal(t.store.getSession(target)!.archived_at, null);
    }
    assert.match((await callTool(t, boss.id, "archive_session", { session_id: "nope" })).error, /no sub-session/);
    // a worker has no such tool at all
    assert.match((await callTool(t, sib.id, "archive_session", { session_id: w1.id })).error, /not available to worker/);
    // chat parent archives w1: cascades to w2, records who
    const r = await callTool(t, boss.id, "archive_session", { session_id: w1.id });
    assert.deepEqual(r.archived, ["w1", "w2"]); assert.match(r.note, /unarchive/); assert.equal(r.warning, undefined);
    for (const s of [w1, w2]) {
      const ev = t.store.eventsAfter(0, s.id).find((e) => e.kind === "status" && JSON.parse(e.payload).archived)!;
      assert.equal(ev.trigger, "tool:archive_session");
      assert.equal(JSON.parse(ev.payload).archived.decided_by, "boss"); assert.equal(JSON.parse(ev.payload).archived.by, "session");
      assert.equal(t.store.archivedBy(s.id), "boss");
    }
    assert.equal(t.store.getSession(sib.id)!.archived_at, null);
    // already archived -> clear message; archived descendants stay addressable for unarchive
    assert.match((await callTool(t, boss.id, "archive_session", { session_id: w1.id })).error, /already archived/);
    const u = await callTool(t, boss.id, "unarchive_session", { session_id: w1.id });
    assert.deepEqual(u.unarchived, ["w1", "w2"]);
    assert.equal(t.store.archivedBy(w1.id), "boss"); // history keeps the last archive event
    assert.match((await callTool(t, boss.id, "unarchive_session", { session_id: w1.id })).error, /not archived/);
    assert.match((await callTool(t, w1.id, "unarchive_session", { session_id: boss.id })).error, /not available to worker/);
    // the UI archive records "user"
    await t.api("POST", `/api/sessions/${other.id}/archive`, {});
    assert.equal(t.store.archivedBy(other.id), "user");
    const view = await (await t.api("GET", `/api/sessions/${other.id}`)).json();
    assert.equal(view.archived_by, "user");
  } finally { await t.close(); }
});

test("archive_session: refuses while something in the subtree runs unless stop:true; warns about uncommitted / unmerged worktrees; keeps worktree and branch", async () => {
  const t = await setup();
  const repo = gitRepo();
  try {
    const boss = t.manager.createSession({ cwd: repo, name: "boss" });
    const mk = (name: string, parent = boss.id) => {
      const wt = createWorktree(repo, name);
      return t.manager.createSession({ cwd: wt.cwd, name, role: "worker", parentSessionId: parent, projectId: boss.project_id, worktree: wt.path, branch: wt.branch });
    };
    const w = mk("wk"), clean = mk("cln");
    fs.writeFileSync(path.join(w.worktree!, "a.txt"), "wip\n");
    fs.writeFileSync(path.join(w.worktree!, "b.txt"), "b\n");
    git(w.worktree!, "add", "b.txt"); git(w.worktree!, "commit", "-q", "-m", "work");
    // wk is running (idle process alive): refused, then stop:true
    t.manager.sendMessage(w.id, "hello");
    await t.reply(w.id, /echo: hello/);
    const no = await callTool(t, boss.id, "archive_session", { session_id: w.id });
    assert.match(no.error, /stop first.*wk.*running.*stop:true/);
    assert.equal(t.store.getSession(w.id)!.archived_at, null);
    const ok = await callTool(t, boss.id, "archive_session", { session_id: w.id, stop: true });
    assert.deepEqual(ok.archived, ["wk"]); assert.equal(ok.stopped, 1);
    assert.match(ok.warning, /wk.*uncommitted changes and 1 commit not merged/); assert.match(ok.note, /kept/);
    assert.ok(fs.existsSync(path.join(w.worktree!, "a.txt")));
    assert.match(git(repo, "branch", "--list", "maestro/wk"), /maestro\/wk/);
    // clean + merged worktree: no warning
    const c = await callTool(t, boss.id, "archive_session", { session_id: clean.id });
    assert.equal(c.warning, undefined);
    assert.ok(fs.existsSync(clean.worktree!));
    assert.ok(JSON.stringify(c).length <= 2000);
  } finally { await t.close(); }
});

test("Maestro: archive / unarchive / stop only sessions it started (and their descendants)", async () => {
  const t = await setup();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-arc-p-"));
  try {
    const m = t.manager.createMaestro();
    const mine = t.manager.createSession({ cwd, name: "mine", parentSessionId: m.id, projectId: t.store.getSession(m.id)!.project_id });
    const kid = t.manager.createSession({ cwd, name: "kid", role: "worker", parentSessionId: mine.id, projectId: mine.project_id });
    const foreign = t.manager.createSession({ cwd, name: "foreign" });
    assert.match((await callTool(t, m.id, "archive_session", { session_id: foreign.id })).error, /no sub-session/);
    assert.match((await callTool(t, m.id, "stop_session", { session_id: foreign.id })).error, /no sub-session/);
    assert.match((await callTool(t, m.id, "archive_session", { session_id: m.id })).error, /no sub-session/);
    t.manager.sendMessage(mine.id, "hello");
    await t.reply(mine.id, /echo: hello/);
    assert.deepEqual((await callTool(t, m.id, "stop_session", { session_id: mine.id })).stopped, ["mine"]);
    const r = await callTool(t, m.id, "archive_session", { session_id: mine.id });
    assert.deepEqual(r.archived, ["mine", "kid"]);
    assert.equal(t.store.archivedBy(kid.id), "maestro");
    assert.equal(t.store.getSession(foreign.id)!.archived_at, null);
    assert.deepEqual((await callTool(t, m.id, "unarchive_session", { session_id: mine.id })).unarchived, ["mine", "kid"]);
    // a started chat session cannot archive the Maestro or its siblings
    const sib = t.manager.createSession({ cwd, name: "sib", parentSessionId: m.id, projectId: mine.project_id });
    assert.match((await callTool(t, mine.id, "archive_session", { session_id: m.id })).error, /no sub-session/);
    assert.match((await callTool(t, mine.id, "archive_session", { session_id: sib.id })).error, /no sub-session/);
  } finally { await t.close(); }
});
