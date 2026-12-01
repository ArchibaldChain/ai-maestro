import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../src/db.ts";
import { AttentionFeed } from "../src/attention.ts";
import { Inbox } from "../src/inbox.ts";
import { SessionManager } from "../src/session-manager.ts";
import { createHandler } from "../src/server.ts";
import { createAdapterRegistry } from "../src/agents/registry.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(here, "fake-claude.mjs");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));

function setup(o: { maxItems?: number; maxAgeMs?: number } = {}) {
  const store = new Store(":memory:");
  let approvals: any[] = [];
  const source: any = Object.assign(new EventEmitter(), { listApprovals: () => approvals, quota: {} });
  const feed = new AttentionFeed({ store, source });
  const inbox = new Inbox({ store, feed, source, coalesceMs: 25, ...o });
  const mk = (name: string, p: { project?: string; role?: string } = {}) => store.createSession({ cwd: `/tmp/ib/${p.project ?? "proj"}`, name, devMode: false, role: (p.role ?? "chat") as any });
  const setApprovals = (list: any[]) => { approvals = list; source.emit("live", { kind: "approvals", approvals }); };
  const approval = (s: any, rid: string, over: any = {}) => ({ sessionId: s.id, requestId: rid, toolName: "Bash", input: { command: "rm -rf /home/x/secret" }, ts: new Date().toISOString(), agent: "claude",
    policy: { tier: "ask_user", risk: "high", reasons: [], kind: "command", summary: "Runs: rm -rf", command: "rm -rf /home/x/secret --token=abc123" }, ...over });
  const question = (s: any, rid: string, text: string) => ({ sessionId: s.id, requestId: rid, toolName: "ask_user", input: {}, ts: new Date().toISOString(), agent: "claude", question: { items: [{ text }] } });
  let seq = 100;
  const report = (s: any, status: string, summary: string) => source.emit("live", { kind: "event", event: { seq: ++seq, session_id: s.id, ts: new Date().toISOString(), kind: "status", trigger: "tool:report_result",
    parent_tool_use_id: null, agent_id: null, payload: JSON.stringify({ report: { status, summary, files_changed: [] } }), text: null } });
  const changes: any[] = [];
  inbox.on("change", (c) => changes.push(c));
  return { store, source, feed, inbox, mk, setApprovals, approval, question, report, changes };
}

test("approval and question become open items with safe summaries; no command, token or raw input is stored", () => {
  const t = setup();
  const s = t.mk("fixer");
  t.setApprovals([t.approval(s, "r1"), t.question(s, "q1", "Ship <!channel> https://evil.example/x now?")]);
  const items = t.inbox.list();
  assert.equal(items.length, 2);
  const ap = items.find((i) => i.kind === "approvals")!, q = items.find((i) => i.kind === "questions")!;
  assert.equal(ap.status, "open"); assert.equal(ap.risk, "high"); assert.match(ap.category!, /shell command/); assert.equal(ap.request_id, "r1");
  assert.equal(ap.project, "proj"); assert.equal(ap.agent, "claude"); assert.equal(ap.session_name, "fixer");
  assert.equal(ap.read_at, null);
  assert.ok(ap.summary.length <= 200);
  assert.ok(!JSON.stringify(items).match(/rm -rf|secret|abc123|evil|<!channel>/), JSON.stringify(items));
  assert.match(q.summary, /Question for you/);
  assert.deepEqual(t.inbox.counts(), { unread: 2, needs: 2, total: 2 });
  assert.equal(t.changes.filter((c) => c.type === "new").length, 2);
});

test("a request resolves when it disappears (answered, timeout, stop, archive: all go through the approvals list); the item is kept as resolved", () => {
  const t = setup();
  const s = t.mk("a");
  t.setApprovals([t.approval(s, "r1"), t.approval(s, "r2")]);
  t.setApprovals([t.approval(s, "r2")]);
  const byReq = (r: string) => t.inbox.list().find((i) => i.request_id === r)!;
  assert.equal(byReq("r1").status, "resolved"); assert.ok(byReq("r1").resolved_at);
  assert.equal(byReq("r2").status, "open");
  assert.deepEqual(t.inbox.counts(), { unread: 1, needs: 1, total: 2 }); // resolved items leave the unread count
  assert.equal(t.changes.at(-1).type, "resolved");
  t.setApprovals([]);
  assert.equal(byReq("r2").status, "resolved");
  assert.equal(t.inbox.counts().needs, 0);
});

test("dedupe: the same request re-announced does not add a row; routed-to-parent approvals appear only when escalated", () => {
  const t = setup();
  const s = t.mk("a");
  const routed = t.approval(s, "r1", { routing: { parentId: "p", parentName: "p", deadline: "x", state: "waiting" } });
  t.setApprovals([routed]);
  assert.equal(t.inbox.list().length, 0);
  t.setApprovals([{ ...routed, routing: { ...routed.routing, state: "escalated" } }]);
  assert.equal(t.inbox.list().length, 1);
  assert.match(t.inbox.list()[0].summary, /escalated/);
  t.setApprovals([{ ...routed, routing: { ...routed.routing, state: "escalated" } }]);
  assert.equal(t.inbox.list().length, 1);
  // the store itself refuses a duplicate dedupe key
  assert.equal(t.store.inboxInsert({ kind: "approvals", session_id: s.id, session_name: "a", project: "p", agent: "claude", summary: "x", dedupe_key: `req:${s.id}/r1`, status: "open" }), null);
});

test("reports: done is informational, failed/blocked too; archived sessions and the Maestro's own reports are skipped; the Slack mute does not apply", async () => {
  const t = setup();
  const s = t.mk("worker");
  t.report(s, "done", "All good");
  t.report(s, "failed", "Tests broke");
  const kinds = t.inbox.list().map((i) => `${i.kind}/${i.status}`);
  assert.deepEqual(kinds.sort(), ["failed/info", "finished/info"]);
  const m = t.mk("maestro", { role: "maestro" });
  t.report(m, "done", "own report");
  const arch = t.mk("old"); t.store.updateSession(arch.id, { archived_at: new Date().toISOString() });
  t.report(arch, "failed", "nope");
  assert.equal(t.inbox.list().length, 2);
  t.store.setNotifyMuted(s.id, true);
  await sleep(60);
  t.report(s, "done", "muted but still in the inbox");
  assert.equal(t.inbox.list().length, 3);
  // the Maestro's own questions still arrive
  t.setApprovals([t.question(m, "mq", "which project?")]);
  assert.equal(t.inbox.list().filter((i) => i.kind === "questions").length, 1);
});

test("bursts: informational items of one session and kind within the window become one row with a count; later ones are separate", async () => {
  const t = setup();
  const s = t.mk("w");
  t.report(s, "done", "one"); t.report(s, "done", "two"); t.report(s, "done", "three");
  let items = t.inbox.list();
  assert.equal(items.length, 1); assert.equal(items[0].count, 3); assert.match(items[0].summary, /^3 updates/);
  t.inbox.markRead([items[0].id]);
  await sleep(60);
  t.report(s, "done", "four");
  items = t.inbox.list();
  assert.equal(items.length, 2);
});

test("quota crossings are session-less informational items", () => {
  const t = setup();
  t.source.emit("live", { kind: "rate_limit", info: {}, agent: "claude", quota: { windows: [{ name: "five_hour", used: 0.85, resetsAt: "r1" }] } });
  t.source.emit("live", { kind: "rate_limit", info: {}, agent: "claude", quota: { windows: [{ name: "five_hour", used: 0.86, resetsAt: "r1" }] } });
  const items = t.inbox.list();
  assert.equal(items.length, 1); assert.equal(items[0].kind, "quota"); assert.equal(items[0].session_id, null); assert.match(items[0].summary, /Usage limit 80%/);
});

test("mark read, unread filter, clear removes resolved and read informational items but never open ones", () => {
  const t = setup();
  const s = t.mk("a");
  t.setApprovals([t.approval(s, "r1"), t.approval(s, "r2")]);
  t.report(s, "done", "d");
  t.setApprovals([t.approval(s, "r2")]); // r1 resolved
  assert.equal(t.inbox.list({ unread: true }).length, 2); // r2 + report (resolved r1 is not "unread")
  const rep = t.inbox.list().find((i) => i.kind === "finished")!;
  assert.equal(t.inbox.markRead([rep.id]), 1);
  assert.equal(t.inbox.markRead([rep.id]), 0);
  assert.equal(t.inbox.counts().unread, 1);
  assert.equal(t.inbox.clear(), 2); // resolved r1 + read report
  assert.deepEqual(t.inbox.list().map((i) => i.request_id), ["r2"]);
  assert.equal(t.inbox.markRead(), 1);
  assert.equal(t.inbox.counts().unread, 0);
  assert.equal(t.inbox.clear(), 0);
  assert.equal(t.inbox.list()[0].status, "open");
});

test("retention: older than 30 days or beyond the newest N is pruned (open items stay); prune runs on startup", () => {
  const t = setup({ maxItems: 5 });
  const s = t.mk("a");
  for (let i = 0; i < 8; i++) t.store.inboxInsert({ kind: "finished", session_id: s.id, session_name: "a", project: "p", agent: "claude", summary: `d${i}`, dedupe_key: `k${i}`, status: "info" });
  t.store.inboxInsert({ kind: "approvals", session_id: s.id, session_name: "a", project: "p", agent: "claude", summary: "open", dedupe_key: "ko", request_id: "ro", status: "open" });
  assert.equal(t.inbox.prune(), 4); // 9 rows, newest 5 kept (the open one is the newest and never pruned)
  assert.equal(t.store.inboxCounts().total, 5);
  // age
  t.store.db.prepare("UPDATE inbox_item SET created_at = ? WHERE summary = 'd7'").run(new Date(Date.now() - 31 * 24 * 3600_000).toISOString());
  assert.equal(t.inbox.prune(), 1);
  assert.ok(!t.inbox.list().some((i) => i.summary === "d7"));
  // startup: a new Inbox on the same store resolves open items whose request is gone and prunes
  const feed2 = new AttentionFeed({ store: t.store, source: t.source });
  const inbox2 = new Inbox({ store: t.store, feed: feed2, source: t.source, maxItems: 2 });
  assert.equal(t.store.inboxCounts().needs, 0);
  assert.equal(t.store.inboxCounts().total, 2);
  inbox2.dispose(); feed2.dispose();
});

test("deleting a session removes its inbox rows", () => {
  const t = setup();
  const s = t.mk("gone");
  t.report(s, "failed", "x");
  assert.equal(t.inbox.list().length, 1);
  t.store.deleteSessions([s.id]);
  assert.equal(t.inbox.list().length, 0);
});

// ---------------------------------------------------------------- HTTP

async function daemon() {
  const dataDir = tmp("maestro-inbox-d-");
  const proj = tmp("maestro-inbox-p-");
  const store = new Store(path.join(dataDir, "t.db"));
  let handler: http.RequestListener = () => {};
  const srv = http.createServer((q, r) => handler(q, r));
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(srv.address() as any).port}`;
  const baseEnv = { ...process.env };
  const manager = new SessionManager({ store, dataDir, claudeBin: FAKE, baseEnv, mcpUrl: `${base}/mcp`,
    adapters: createAdapterRegistry({ dataDir, claudeBin: FAKE, codexBin: FAKE, baseEnv, codexPackageDir: path.join(dataDir, "pkg") }) });
  const feed = new AttentionFeed({ store, source: manager });
  const inbox = new Inbox({ store, feed, source: manager, coalesceMs: 25 });
  handler = createHandler({ store, manager, token: "ui", inbox }) as any;
  const auth = { authorization: "Bearer ui", "content-type": "application/json" };
  const post = (p: string, b: unknown, h: any = auth) => fetch(base + p, { method: "POST", headers: h, body: JSON.stringify(b) });
  const close = async () => { inbox.dispose(); feed.dispose(); await manager.shutdown(); srv.closeAllConnections(); srv.close(); store.close(); fs.rmSync(dataDir, { recursive: true, force: true }); fs.rmSync(proj, { recursive: true, force: true }); };
  return { store, manager, inbox, base, proj, auth, post, close };
}

test("HTTP: list, unread filter, read, clear; UI token only (MCP session tokens and anonymous get 401)", async () => {
  const t = await daemon();
  try {
    const s = t.manager.createSession({ cwd: t.proj, name: "asker" });
    t.manager.sendMessage(s.id, `MCPCALL:ask_user ${JSON.stringify({ question: "Ship it?" })}`);
    let q: any;
    for (let i = 0; i < 200 && !(q = t.manager.listApprovals()[0]); i++) await sleep(25);
    assert.ok(q);
    const get = async (p: string, h: any = t.auth) => (await fetch(t.base + p, { headers: h })).json();
    let r = await get("/api/inbox");
    const item = r.items.find((i: any) => i.kind === "questions");
    assert.ok(item); assert.equal(item.status, "open"); assert.equal(item.session_name, "asker"); assert.equal(r.counts.needs, 1);
    assert.equal((await get("/api/inbox?unread=1&limit=1")).items.length, 1);

    // answering the question from the daemon side resolves the item
    t.manager.answerQuestion(s.id, q.requestId, ["yes"]);
    await sleep(100);
    r = await get("/api/inbox");
    assert.equal(r.items.find((i: any) => i.kind === "questions").status, "resolved");
    assert.equal(r.counts.needs, 0);

    assert.equal((await t.post("/api/inbox/read", {})).status, 400);
    assert.equal((await t.post("/api/inbox/read", { ids: ["x"] })).status, 400);
    assert.equal((await (await t.post("/api/inbox/read", { all: true })).json()).counts.unread, 0);
    const cl = await (await t.post("/api/inbox/clear", {})).json();
    assert.ok(cl.removed >= 1);
    assert.equal((await get("/api/inbox")).items.find((i: any) => i.kind === "questions"), undefined);

    const sessionToken = { authorization: "Bearer not-the-ui-token", "content-type": "application/json" };
    const anon = { "content-type": "application/json" };
    for (const h of [sessionToken, anon]) {
      assert.equal((await fetch(t.base + "/api/inbox", { headers: h })).status, 401);
      assert.equal((await fetch(t.base + "/api/inbox?unread=1", { headers: h })).status, 401);
      assert.equal((await t.post("/api/inbox/read", { all: true }, h)).status, 401);
      assert.equal((await t.post("/api/inbox/clear", {}, h)).status, 401);
    }
  } finally { await t.close(); }
});

test("SSE: inbox events are streamed live", async () => {
  const t = await daemon();
  try {
    const ctrl = new AbortController();
    const res = await fetch(t.base + "/api/stream", { headers: { authorization: "Bearer ui" }, signal: ctrl.signal });
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = "";
    const s = t.manager.createSession({ cwd: t.proj, name: "sse" });
    t.manager.sendMessage(s.id, `MCPCALL:ask_user ${JSON.stringify({ question: "Live?" })}`);
    for (let i = 0; i < 200 && !/event: inbox/.test(buf); i++) {
      const r = await Promise.race([reader.read(), sleep(100).then(() => null)]);
      if (r && !r.done) buf += dec.decode(r.value);
    }
    ctrl.abort();
    const m = /event: inbox\ndata: (.*)\n/.exec(buf);
    assert.ok(m, buf.slice(0, 300));
    const d = JSON.parse(m![1]);
    assert.equal(d.type, "new"); assert.equal(d.items[0].kind, "questions"); assert.ok(d.counts.needs >= 1);
  } finally { await t.close(); }
});
