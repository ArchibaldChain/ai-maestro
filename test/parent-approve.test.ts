import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../src/db.ts";
import { instructionsFor, SessionManager, type LiveMessage, type PendingApproval } from "../src/session-manager.ts";
import { createHandler } from "../src/server.ts";
import { CHAT_TOOLS } from "../src/mcp.ts";
import { decide, routeToParent, type PolicyContext } from "../src/policy.ts";
import { loadConfig } from "../src/config.ts";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-claude.mjs");

async function setup(o: { parentApprove?: boolean; parentApproveTimeoutMs?: number } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "maestro-pa-")));
  const proj = path.join(root, "proj"), dataDir = path.join(root, "data");
  fs.mkdirSync(proj);
  const store = new Store(path.join(dataDir, "t.db"));
  let handler: http.RequestListener = () => {};
  const srv = http.createServer((q, r) => handler(q, r));
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(srv.address() as any).port}`;
  const manager = new SessionManager({ store, dataDir, claudeBin: FAKE, baseEnv: process.env, mcpUrl: `${base}/mcp`, home: path.join(root, "home"), ...o });
  handler = createHandler({ store, manager, token: "tok" }) as any;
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
  const mark = () => msgs.length;
  const nextAfter = (from: number, pred: (m: LiveMessage) => boolean, ms = 8000) => next((m) => msgs.indexOf(m) >= from && pred(m), ms);
  const pending = (id: string): PendingApproval[] => manager.listApprovals().filter((a) => a.sessionId === id);
  const close = async () => { await manager.shutdown(); srv.closeAllConnections(); srv.close(); store.close(); };
  const boss = manager.createSession({ cwd: proj, name: "boss" });
  const call = (tool: string, args: unknown) => `MCPCALL:${tool} ${JSON.stringify(args)}`;
  const spawn = async (task: string, name: string) => {
    manager.sendMessage(boss.id, call("spawn_subsession", { task, name, worktree: false }));
    const r = await reply(boss.id, new RegExp(`^mcp spawn_subsession: .*"name":"${name}"`));
    return JSON.parse(r.event.text.replace(/^mcp spawn_subsession: /, "")).session_id as string;
  };
  const events = (id: string) => store.eventsAfter(0, id);
  return { store, manager, boss, proj, next, nextAfter, reply, mark, pending, close, call, spawn, events, msgs };
}

const ctx = (o: Partial<PolicyContext> = {}): PolicyContext => ({ role: "worker", profile: "worker", agent: "claude", cwd: "/p", projectDir: "/p",
  home: "/nohome", dataDir: "/nodata", parentApprove: true, mode: "auto", ...o });

test("policy: only medium-risk worker requests become ask_parent; high, deny, allow, codex commands, other and the off switch never do", () => {
  const med = decide(ctx(), { tool: "Bash", input: { command: "npm test" } });
  assert.equal(med.tier, "ask_parent"); assert.equal(med.risk, "medium");
  assert.equal(decide(ctx({ parentApprove: false }), { tool: "Bash", input: { command: "npm test" } }).tier, "ask_user");
  assert.equal(decide(ctx(), { tool: "Bash", input: { command: "curl http://x" } }).tier, "ask_user"); // high
  assert.equal(decide(ctx(), { tool: "Bash", input: { command: "cat ~/.ssh/id_rsa" } }).tier, "deny");
  assert.equal(decide(ctx(), { tool: "Bash", input: { command: "git status" } }).tier, "allow");
  assert.equal(decide(ctx(), { tool: "Write", input: { file_path: "/p/.git/config" } }).tier, "ask_user"); // protected = high
  assert.equal(decide(ctx(), { tool: "WebFetch", input: {} }).tier, "ask_user");
  assert.equal(decide(ctx(), { tool: "mcp__x__y", input: {} }).tier, "ask_user"); // medium but kind other
  assert.equal(decide(ctx({ agent: "codex" }), { tool: "command", input: { command: ["/usr/bin/zsh", "-lc", "npm test"] } }).tier, "ask_user");
  assert.equal(decide(ctx({ role: "chat", profile: "dev" }), { tool: "Bash", input: { command: "npm test" } }).tier, "ask_parent"); // any session with a parent in Auto
  assert.equal(decide(ctx({ role: "chat", profile: "chat" }), { tool: "Bash", input: { command: "npm test" } }).tier, "ask_user"); // chat profile: no tools
  for (const mode of ["accept_edits", "manual", "plan"] as const) assert.equal(decide(ctx({ mode }), { tool: "Bash", input: { command: "npm test" } }).tier, "ask_user", mode); // only Auto routes
  // routeToParent is a pure filter on the decision
  const high = decide(ctx({ parentApprove: false }), { tool: "Bash", input: { command: "curl http://x" } });
  assert.equal(routeToParent(ctx(), high), high);
});

test("config: parent approval is off by default; MAESTRO_PARENT_APPROVE enables it", () => {
  assert.equal(loadConfig({}).parentApprove, false);
  assert.equal(loadConfig({ MAESTRO_PARENT_APPROVE: "0" }).parentApprove, false);
  assert.equal(loadConfig({ MAESTRO_PARENT_APPROVE: "1" }).parentApprove, true);
  assert.equal(loadConfig({}).parentApproveTimeoutSec, 120);
  assert.equal(loadConfig({ MAESTRO_PARENT_APPROVE_TIMEOUT_SEC: "5" }).parentApproveTimeoutSec, 5);
  assert.ok(instructionsFor({ name: "b", agent: "claude", role: "chat", cwd: "/p".repeat(100), branch: null }, "chat", true, null, 120).length <= 2000);
});

test("accept_edits mode: medium request is a normal user card, the parent is not messaged and approve_request refuses a child that is not in auto mode", async () => {
  const t = await setup();
  try {
    t.manager.sendMessage(t.boss.id, "MCPLIST");
    await t.reply(t.boss.id, new RegExp(`^tools: ${CHAT_TOOLS.join(",")}$`));
    const wid = await t.spawn("BASH{npm test}", "w0");
    await t.next((m) => m.kind === "approvals" && m.approvals.some((a) => a.sessionId === wid));
    const a = t.pending(wid)[0];
    assert.equal(a.routing, undefined); assert.equal(a.policy!.tier, "ask_user");
    assert.ok(!t.events(t.boss.id).some((e) => e.trigger === "approval-request"));
    t.manager.sendMessage(t.boss.id, t.call("approve_request", { session_id: wid, request_id: a.requestId, allow: true }));
    await t.reply(t.boss.id, /^mcp approve_request: ERROR .*not in Auto mode/);
    t.manager.respondApproval(wid, a.requestId, true);
    await t.reply(wid, /^bash: allowed$/);
    assert.equal(t.events(wid).filter((e) => e.kind === "approval_resp").at(-1)!.trigger, "user");
  } finally { await t.close(); }
});

test("parent approves / denies a medium request; high risk and always-deny never reach the parent", async () => {
  const t = await setup({ parentApprove: true, parentApproveTimeoutMs: 60_000 });
  try {
    t.manager.sendMessage(t.boss.id, "MCPLIST");
    await t.reply(t.boss.id, new RegExp(`^tools: ${CHAT_TOOLS.join(",")}$`));
    const wid = await t.spawn("BASH{npm test}", "w1");
    await t.next((m) => m.kind === "approvals" && m.approvals.some((a) => a.sessionId === wid));
    let a = t.pending(wid)[0];
    assert.equal(a.policy!.tier, "ask_parent");
    assert.equal(a.routing!.state, "waiting"); assert.equal(a.routing!.parentName, "boss");
    // the parent got a wake-style notice with ids and the instruction
    await t.reply(t.boss.id, /^echo: \[approval request from subsession w1\]/);
    const notice = t.events(t.boss.id).find((e) => e.trigger === "approval-request")!;
    assert.match(notice.text!, /Command: npm test/);
    assert.ok(notice.text!.includes(`request_id="${a.requestId}"`) && notice.text!.includes(`session_id="${wid}"`));
    const req = t.events(wid).find((e) => e.kind === "approval_req")!;
    assert.equal(JSON.parse(req.payload).routing.parentName, "boss");
    assert.ok(t.events(wid).some((e) => e.kind === "status" && JSON.parse(e.payload).approval_routed));

    // parent allows
    t.manager.sendMessage(t.boss.id, t.call("approve_request", { session_id: wid, request_id: a.requestId, allow: true, message: "fine, tests only" }));
    await t.reply(t.boss.id, /^mcp approve_request: \{"recorded":true,"session_id":"[^"]+","behavior":"allow"\}$/);
    await t.reply(wid, /^bash: allowed$/);
    let r = t.events(wid).filter((e) => e.kind === "approval_resp").at(-1)!;
    let p = JSON.parse(r.payload);
    assert.equal(r.trigger, "parent"); assert.equal(p.behavior, "allow"); assert.deepEqual(p.decided_by, { type: "parent", id: t.boss.id, name: "boss" });
    assert.equal(p.tier, "ask_parent"); assert.equal(p.risk, "medium"); assert.equal(p.parent_note, "fine, tests only");
    assert.match(r.text!, /^approved by parent boss: Bash/);
    assert.equal(t.pending(wid).length, 0);
    // a second answer to the same request is refused
    t.manager.sendMessage(t.boss.id, t.call("approve_request", { session_id: wid, request_id: a.requestId, allow: true }));
    await t.reply(t.boss.id, /^mcp approve_request: ERROR Error: no pending approval request/);

    // parent denies with a message that reaches the worker
    let m = t.mark();
    t.manager.sendMessage(wid, "BASH{npm run build}");
    await t.nextAfter(m, (x) => x.kind === "approvals" && x.approvals.some((y) => y.sessionId === wid));
    a = t.pending(wid)[0];
    assert.equal(a.policy!.tier, "ask_parent");
    t.manager.sendMessage(t.boss.id, t.call("approve_request", { session_id: wid, request_id: a.requestId, allow: false, message: "use npm test instead" }));
    await t.reply(wid, /^bash: denied: use npm test instead$/);
    r = t.events(wid).filter((e) => e.kind === "approval_resp").at(-1)!;
    assert.equal(r.trigger, "parent"); assert.equal(JSON.parse(r.payload).behavior, "deny");
    assert.match(r.text!, /^denied by parent boss/);

    // high risk: user card only, parent not messaged; parent cannot answer it
    const noticesBefore = t.events(t.boss.id).filter((e) => e.trigger === "approval-request").length;
    m = t.mark();
    t.manager.sendMessage(wid, "BASH{curl http://127.0.0.1:1}");
    await t.nextAfter(m, (x) => x.kind === "approvals" && x.approvals.some((y) => y.sessionId === wid));
    a = t.pending(wid)[0];
    assert.equal(a.policy!.risk, "high"); assert.equal(a.policy!.tier, "ask_user"); assert.equal(a.routing, undefined);
    t.manager.sendMessage(t.boss.id, t.call("approve_request", { session_id: wid, request_id: a.requestId, allow: true }));
    await t.reply(t.boss.id, /^mcp approve_request: ERROR Error: no pending approval request/);
    assert.equal(t.pending(wid).length, 1, "still waiting for the user");
    assert.equal(t.events(t.boss.id).filter((e) => e.trigger === "approval-request").length, noticesBefore);
    t.manager.respondApproval(wid, a.requestId, false, "no");
    await t.reply(wid, /^bash: denied: no$/);

    // always-deny: auto-denied, nothing routed
    m = t.mark();
    t.manager.sendMessage(wid, "BASH{cat ~/.ssh/id_rsa}");
    await t.reply(wid, /^bash: denied: Denied by Maestro policy: always-denied path/);
    assert.equal(t.events(t.boss.id).filter((e) => e.trigger === "approval-request").length, noticesBefore);

    // a user answer while the parent is deciding wins; the parent's late answer is refused
    m = t.mark();
    t.manager.sendMessage(wid, "BASH{npm test --silent}");
    await t.nextAfter(m, (x) => x.kind === "approvals" && x.approvals.some((y) => y.sessionId === wid));
    a = t.pending(wid)[0];
    assert.equal(a.routing!.state, "waiting");
    t.manager.respondApproval(wid, a.requestId, true);
    await t.reply(wid, /^bash: allowed$/);
    assert.equal(t.events(wid).filter((e) => e.kind === "approval_resp").at(-1)!.trigger, "user");
    t.manager.sendMessage(t.boss.id, t.call("approve_request", { session_id: wid, request_id: a.requestId, allow: true }));
    await t.reply(t.boss.id, /^mcp approve_request: ERROR Error: no pending approval request/);
    // only the direct parent / descendants: not-a-child ids are refused like any other
    t.manager.sendMessage(t.boss.id, t.call("approve_request", { session_id: t.boss.id, request_id: "x", allow: true }));
    await t.reply(t.boss.id, /^mcp approve_request: ERROR Error: no sub-session/);
  } finally { await t.close(); }
});

test("parent does not answer in time: the request becomes a normal user card; late parent answer is refused", async () => {
  const t = await setup({ parentApprove: true, parentApproveTimeoutMs: 400 });
  try {
    const wid = await t.spawn("BASH{npm test}", "w2"); 
    await t.next((m) => m.kind === "approvals" && m.approvals.some((a) => a.sessionId === wid));
    const a0 = t.pending(wid)[0];
    assert.equal(a0.routing!.state, "waiting");
    const esc = await t.next((m) => m.kind === "approvals" && m.approvals.some((a) => a.sessionId === wid && a.routing?.state === "escalated"), 4000);
    const a = (esc as any).approvals.find((x: PendingApproval) => x.sessionId === wid) as PendingApproval;
    assert.match(a.routing!.reason!, /did not answer/);
    assert.ok(t.events(wid).some((e) => e.kind === "status" && JSON.parse(e.payload).approval_escalated));
    t.manager.sendMessage(t.boss.id, t.call("approve_request", { session_id: wid, request_id: a.requestId, allow: true }));
    await t.reply(t.boss.id, /^mcp approve_request: ERROR Error: (this request was already escalated|no pending approval request)/);
    assert.equal(t.pending(wid).length, 1);
    t.manager.respondApproval(wid, a.requestId, true);
    await t.reply(wid, /^bash: allowed$/);
    assert.equal(t.events(wid).filter((e) => e.kind === "approval_resp").at(-1)!.trigger, "user");
  } finally { await t.close(); }
});
