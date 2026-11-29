import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../src/db.ts";
import { instructionsFor, SessionManager, type LiveMessage } from "../src/session-manager.ts";
import { createHandler } from "../src/server.ts";
import { CHAT_TOOLS, fitResult, MAX_RESULT, WORKER_TOOLS } from "../src/mcp.ts";
import { ensureExcluded } from "../src/worktree.ts";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-claude.mjs");
const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x",
  GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" } }).trim();

function gitRepo() {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "maestro-repo-")));
  git(d, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(d, "README.md"), "x\n");
  git(d, "add", "."); git(d, "commit", "-q", "-m", "init");
  return d;
}

async function setup(o: { maxChildren?: number; maxDepth?: number; maxRunning?: number } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-mcp-"));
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
  const post = (p: string, b: unknown, hd: Record<string, string> = h) => fetch(base + p, { method: "POST", headers: hd, body: JSON.stringify(b) });
  const tok = (id: string) => (manager as any).tokenOf.get(id) as string | undefined;
  const mcp = (bearer: string, body: unknown, extra: Record<string, string> = {}) =>
    fetch(base + "/mcp", { method: "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json", ...extra }, body: JSON.stringify(body) });
  const close = async () => { await manager.shutdown(); srv.closeAllConnections(); srv.close(); store.close(); };
  return { store, manager, base, h, post, next, reply, tok, mcp, close, msgs, dataDir };
}

const call = (tool: string, args: unknown) => `MCPCALL:${tool} ${JSON.stringify(args)}`;
const parse = (text: string) => JSON.parse(text.replace(/^mcp \w+: (ERROR )?/, ""));

test("spawn_subsession end to end (fake claude): worktree, approval on the child, report_result, wake_when_done notice", async () => {
  const t = await setup();
  const repo = gitRepo();
  try {
    // UI/API path: chat only
    const w = await t.post("/api/sessions", { cwd: repo, role: "worker" });
    assert.equal(w.status, 400);
    assert.match((await w.json()).error, /spawn_subsession/);
    const cr = await t.post("/api/sessions", { cwd: repo, name: "boss", model: "haiku" });
    assert.equal(cr.status, 201);
    const boss = await cr.json();
    assert.equal(boss.role, "chat");
    assert.deepEqual(boss.toolset.mcp_tools, CHAT_TOOLS.map((n) => `maestro-ai.${n}`));

    // chat sees exactly the chat tool set
    t.manager.sendMessage(boss.id, "MCPLIST");
    await t.reply(boss.id, new RegExp(`^tools: ${CHAT_TOOLS.join(",")}$`));
    const claudeArgs = JSON.parse(t.store.eventsAfter(0, boss.id).find((e) => e.kind === "status" && JSON.parse(e.payload).args)!.payload).args as string[];
    assert.equal(claudeArgs[claudeArgs.indexOf("--allowedTools") + 1], CHAT_TOOLS.map((n) => `mcp__maestro-ai__${n}`).join(","));
    assert.equal(claudeArgs[claudeArgs.indexOf("--tools") + 1], "");
    const cfgFile = claudeArgs[claudeArgs.indexOf("--mcp-config") + 1];
    const cfgText = fs.readFileSync(cfgFile, "utf8");
    assert.ok(cfgText.includes("${MAESTRO_MCP_TOKEN}"));
    assert.ok(!cfgText.includes(t.tok(boss.id)!), "token must not be written to the MCP config file");
    assert.ok(!JSON.stringify(t.store.eventsAfter(0)).includes(t.tok(boss.id)!), "token must not be in the event log");

    const task = `WRITE hello then ${call("report_result", { status: "done", summary: "wrote out.txt with hi", files_changed: ["out.txt"] })}`;
    t.manager.sendMessage(boss.id, call("spawn_subsession", { task, name: "w1", wake_when_done: true }));
    const sp = await t.reply(boss.id, /^mcp spawn_subsession: /);
    const res = parse(sp.event.text);
    assert.equal(res.name, "w1");
    assert.equal(res.branch, "maestro/w1");
    const wt = path.join(repo, ".maestro-ai", "worktrees", "w1");
    assert.equal(res.worktree, wt);
    const child = t.store.getSession(res.session_id)!;
    assert.equal(child.parent_session_id, boss.id);
    assert.equal(child.role, "worker"); assert.equal(child.project_id, boss.project_id);
    assert.equal(child.cwd, wt); assert.equal(child.wake_when_done, 1);
    assert.equal(child.created_by, `session:${boss.id}`);
    assert.equal(child.model, "haiku"); // inherited
    assert.equal(git(wt, "rev-parse", "--abbrev-ref", "HEAD"), "maestro/w1");
    assert.match(fs.readFileSync(path.join(repo, ".git", "info", "exclude"), "utf8"), /^\.maestro-ai\/$/m);
    assert.equal(git(repo, "status", "--porcelain"), ""); // main tree untouched

    // the worker's write inside its own worktree is auto-allowed by the policy: no card, an auto approval_resp event

    // report_result recorded, parent woken with a short notice (trigger wake)
    await t.reply(child.id, /^mcp report_result: /);
    assert.equal(fs.readFileSync(path.join(wt, "out.txt"), "utf8"), "hi\n");
    assert.ok(!fs.existsSync(path.join(repo, "out.txt")));
    const notice = await t.next((m) => m.kind === "event" && m.event.session_id === boss.id && m.event.kind === "user_msg" && m.event.trigger === "wake");
    const nt = (notice as any).event.text as string;
    assert.match(nt, /^\[subsession w1 finished\] done: wrote out\.txt with hi \(id [0-9a-f-]{36}; read_session for more\)$/);
    assert.ok(nt.length <= 500, "G7");
    await t.reply(boss.id, /^echo: \[subsession w1 finished\]/);
    const rep = JSON.parse(t.store.getSession(child.id)!.report!);
    assert.equal(rep.status, "done"); assert.deepEqual(rep.files_changed, ["out.txt"]);
    // exactly one notice for that turn
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(t.store.eventsAfter(0, boss.id).filter((e) => e.kind === "user_msg" && e.trigger === "wake").length, 1);

    // list_children / read_session (summary + paged transcript) / search_history
    t.manager.sendMessage(boss.id, call("list_children", {}));
    const lc = parse((await t.reply(boss.id, /^mcp list_children: /)).event.text);
    assert.equal(lc.children.length, 1);
    assert.equal(lc.children[0].name, "w1"); assert.match(lc.children[0].report, /^done: wrote out\.txt/);
    t.manager.sendMessage(boss.id, call("read_session", { session_id: child.id }));
    const rs = parse((await t.reply(boss.id, /^mcp read_session: /)).event.text);
    assert.equal(rs.report.status, "done"); assert.equal(rs.branch, "maestro/w1");
    t.manager.sendMessage(boss.id, call("read_session", { session_id: child.id, full: true }));
    const full = parse((await t.reply(boss.id, /^mcp read_session: \{"id"[^]*"lines"/)).event.text);
    assert.ok(full.lines.some((l: string) => /user \(tool:spawn_subsession\): WRITE hello/.test(l)));
    assert.ok(full.lines.some((l: string) => /approval Write: allow/.test(l)));
    assert.ok(!t.msgs.some((m) => m.kind === "approvals" && m.approvals.some((a) => a.sessionId === child.id)), "no card for the in-worktree write");
    const autoResp = t.store.eventsAfter(0, child.id).filter((e) => e.kind === "approval_resp").map((e) => JSON.parse(e.payload));
    assert.equal(autoResp.length, 1); assert.equal(autoResp[0].auto, true); assert.equal(autoResp[0].tier, "allow");
    t.manager.sendMessage(boss.id, call("search_history", { query: "wrote", session_id: child.id }));
    const sh = parse((await t.reply(boss.id, /^mcp search_history: /)).event.text);
    assert.ok(sh.hits.some((x: any) => x.session === "w1"));

    // name collision -> clean tool error, nothing created
    const before = t.store.listSessions().length;
    t.manager.sendMessage(boss.id, call("spawn_subsession", { task: "x", name: "w1" }));
    assert.match((await t.reply(boss.id, /^mcp spawn_subsession: ERROR/)).event.text, /already used/);
    assert.equal(t.store.listSessions().length, before);

    // send_to_session wakes / queues on the child (trigger recorded)
    t.manager.sendMessage(boss.id, call("send_to_session", { session_id: child.id, message: "and now say bye" }));
    await t.reply(boss.id, /^mcp send_to_session: \{"queued":true/);
    await t.reply(child.id, /^echo: and now say bye$/);
    assert.ok(t.store.eventsAfter(0, child.id).some((e) => e.kind === "user_msg" && e.trigger === "tool:send_to_session"));

    // a worker cannot use chat-only tools
    t.manager.sendMessage(child.id, call("spawn_subsession", { task: "nested" }));
    assert.match((await t.reply(child.id, /^mcp spawn_subsession: ERROR/)).event.text, /not available to worker/);
    t.manager.sendMessage(child.id, "MCPLIST");
    await t.reply(child.id, new RegExp(`^tools: ${WORKER_TOOLS.join(",")}$`));
  } finally { await t.close(); }
});

test("MCP identity: per-session token only, descendants only, UI token and session token not interchangeable", async () => {
  const t = await setup();
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-plain-")); // not a git repo
  try {
    const a = t.manager.createSession({ cwd: proj, name: "a" });
    const b = t.manager.createSession({ cwd: proj, name: "b" });
    t.manager.sendMessage(a.id, "hi a"); t.manager.sendMessage(b.id, "hi b");
    await t.reply(a.id, /echo: hi a/); await t.reply(b.id, /echo: hi b/);
    const ta = t.tok(a.id)!, tb = t.tok(b.id)!;
    assert.ok(ta && tb && ta !== tb);

    // non-git project: worker runs in the project dir, no worktree
    t.manager.sendMessage(a.id, call("spawn_subsession", { task: "SLOW work", name: "a-kid", worktree: true }));
    const r = parse((await t.reply(a.id, /^mcp spawn_subsession: /)).event.text);
    assert.equal(r.worktree, null); assert.match(r.note, /not a git repository/);
    assert.equal(t.store.getSession(r.session_id)!.cwd, path.resolve(proj));

    // credential separation
    assert.equal((await fetch(t.base + "/api/state", { headers: { authorization: `Bearer ${ta}` } })).status, 401);
    assert.equal((await t.mcp("ui-token", { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 401);
    assert.equal((await t.mcp("garbage", { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 401);
    assert.equal((await t.mcp(ta, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { origin: "http://evil.example" })).status, 403);
    assert.equal((await fetch(t.base + "/mcp", { headers: { authorization: `Bearer ${ta}` } })).status, 405);
    const init = await (await t.mcp(ta, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })).json();
    assert.equal(init.result.serverInfo.name, "maestro-ai"); assert.equal(init.result.protocolVersion, "2025-06-18");
    assert.equal((await t.mcp(ta, { jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
    const unknown = await (await t.mcp(ta, { jsonrpc: "2.0", id: 2, method: "server/discover" })).json();
    assert.equal(unknown.error.code, -32601);

    // b is not an ancestor of a-kid: read/send/stop are refused with the same message as a missing id
    for (const [tool, args] of [["read_session", { session_id: r.session_id }], ["stop_session", { session_id: r.session_id }],
      ["send_to_session", { session_id: r.session_id, message: "hi" }], ["read_session", { session_id: a.id }],
      ["search_history", { query: "SLOW", session_id: r.session_id }]] as const) {
      const j = await (await t.mcp(tb, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: tool, arguments: args } })).json();
      assert.equal(j.result.isError, true, tool);
      assert.match(j.result.content[0].text, /no sub-session .* own descendants/, tool);
    }
    const sh = await (await t.mcp(tb, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "search_history", arguments: { query: "SLOW" } } })).json();
    assert.deepEqual(JSON.parse(sh.result.content[0].text).hits, []); // b's own scope does not include a's tree
    assert.equal(t.store.getSession(r.session_id)!.status === "running" || t.store.getSession(r.session_id)!.status === "idle", true);

    // the parent going dormant does not stop its running child
    await t.manager.stopProcess(a.id);
    await t.next((m) => m.kind === "session" && m.session.id === a.id && m.session.status === "dormant");
    assert.equal(t.tok(a.id), undefined); // revoked on exit
    assert.equal((await t.mcp(ta, { jsonrpc: "2.0", id: 5, method: "tools/list" })).status, 401);
    assert.ok((t.manager as any).live.get(r.session_id)?.handle?.alive, "child keeps running");
    await t.reply(r.session_id, /^echo: SLOW work$/);
  } finally { await t.close(); }
});

test("limits, stop_session cascade, stop notices, G4/G5 bounds", async () => {
  const t = await setup({ maxChildren: 2, maxDepth: 1 });
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-plain-"));
  try {
    const p = t.manager.createSession({ cwd: proj, name: "p" });
    assert.throws(() => t.manager.spawnSubsession(p.id, { task: "x", name: "bad name!" }), /invalid name/);
    const c1 = t.manager.spawnSubsession(p.id, { task: "SLOW one", name: "c1", wakeWhenDone: true });
    t.manager.spawnSubsession(p.id, { task: "SLOW two", name: "c2" });
    assert.throws(() => t.manager.spawnSubsession(p.id, { task: "three" }), /too many live sub-sessions \(2\/2/);
    assert.throws(() => t.manager.spawnSubsession(c1.session_id, { task: "x" }), /worker sessions cannot spawn/);
    // depth: a chat child (internal path only) at depth 1 with maxDepth 1 cannot spawn further
    const deep = t.manager.createSession({ cwd: proj, name: "deep", parentSessionId: p.id });
    assert.throws(() => t.manager.spawnSubsession(deep.id, { task: "x" }), /depth limit/);

    // cascade: stopping p with cascade stops c1 and c2; a parent-caused stop sends no wake notice
    await t.next((m) => m.kind === "session" && m.session.id === c1.session_id && m.session.status === "running");
    const stopped = await t.manager.stopTree(p.id, "user");
    assert.deepEqual(new Set(stopped.map((s) => s.name)), new Set(["c1", "c2"]));
    assert.equal(t.store.getSession(c1.session_id)!.status, "dormant");
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(t.store.eventsAfter(0, p.id).filter((e) => e.kind === "user_msg").length, 0, "no notice into the parent for a cascade stop");
    assert.equal(t.manager.spawnSubsession(p.id, { task: "again", name: "c3" }).name, "c3"); // dormant children do not count

    // a user stop of a wake_when_done child mid-turn notifies the parent once
    t.msgs.length = 0;
    t.manager.sendMessage(c1.session_id, "SLOW again");
    await t.next((m) => m.kind === "session" && m.session.id === c1.session_id && m.session.status === "running");
    await t.manager.stopProcess(c1.session_id);
    const n = await t.next((m) => m.kind === "event" && m.event.session_id === p.id && m.event.kind === "user_msg" && m.event.trigger === "wake");
    assert.match((n as any).event.text, /^\[subsession c1 stopped\] stopped by the user/);

    // G4 guard and G5 instruction length
    const big = fitResult({ a: "x".repeat(5000), b: ["y".repeat(3000), { c: "z".repeat(3000) }] });
    assert.ok(big.length <= MAX_RESULT); JSON.parse(big);
    for (const role of ["chat", "worker"] as const) {
      const txt = instructionsFor({ name: "n".repeat(40), agent: "claude", role, cwd: "/very/long/" + "d".repeat(200), branch: "maestro/" + "b".repeat(40) }, role === "chat" ? "chat" : "worker", true, "p".repeat(40));
      assert.ok(txt.length <= 2000, `G5 ${role}: ${txt.length}`);
    }
  } finally { await t.close(); }
});

test("worktree exclude is idempotent", () => {
  const repo = gitRepo();
  assert.equal(ensureExcluded(repo), true);
  assert.equal(ensureExcluded(repo), false);
  assert.equal(fs.readFileSync(path.join(repo, ".git", "info", "exclude"), "utf8").split("\n").filter((l) => l === ".maestro-ai/").length, 1);
});
