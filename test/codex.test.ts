import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Store } from "../src/db.ts";
import { SessionManager, type LiveMessage } from "../src/session-manager.ts";
import { createAdapterRegistry } from "../src/agents/registry.ts";
import { assertSafeCodexParams, codexThreadSettings, normalizeCodexQuota } from "../src/agents/codex.ts";
import { resolveCodexPackageDir } from "../src/agents/codex-home.ts";
import { createHandler } from "../src/server.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE_CODEX = path.join(here, "fake-codex.mjs");
const FAKE_CLAUDE = path.join(here, "fake-claude.mjs");

function setup(o: { idleMs?: number; maxRunning?: number; mcpUrl?: string } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-cx-"));
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-cxp-"));
  const codexLog = path.join(dir, "codex.log"), claudeLog = path.join(dir, "claude.log");
  const realHome = path.join(dir, "real-codex-home"); // stands in for ~/.codex; never touch the real one
  fs.mkdirSync(realHome, { recursive: true });
  fs.writeFileSync(path.join(realHome, "auth.json"), '{"tokens":"fake-credential"}', { mode: 0o600 });
  fs.writeFileSync(path.join(realHome, "config.toml"), '[mcp_servers.notion]\ncommand = "x"\n');
  const baseEnv = { ...process.env, CODEX_HOME: realHome, FAKE_CODEX_LOG: codexLog, FAKE_CODEX_STATE: path.join(dir, "codex-state.json"),
    FAKE_CLAUDE_LOG: claudeLog, ANTHROPIC_API_KEY: "leak", OPENAI_API_KEY: "leak",
    MAESTRO_CHILD_ENV_PASSTHROUGH: "FAKE_CODEX_LOG,FAKE_CODEX_STATE,FAKE_CLAUDE_LOG,FAKE_CODEX_STARTUP_MCP,FAKE_CODEX_MODEL_LIST_FAIL,FAKE_CODEX_MODEL_PAGE,FAKE_CODEX_HOME_STATE,FAKE_CODEX_USED,FAKE_UTIL" };
  const codexPkg = path.join(dir, "codex-pkg"); // stands in for the @openai/codex npm package dir
  const store = new Store(path.join(dir, "t.db"));
  const mk = () => new SessionManager({ store, dataDir: dir, claudeBin: FAKE_CLAUDE, idleMs: o.idleMs, maxRunning: o.maxRunning, mcpUrl: o.mcpUrl,
    adapters: createAdapterRegistry({ dataDir: dir, claudeBin: FAKE_CLAUDE, codexBin: FAKE_CODEX, baseEnv, codexRestartDelayMs: 50, codexPackageDir: codexPkg }) });
  const manager = mk();
  const msgs: LiveMessage[] = [];
  const waiters: [(m: LiveMessage) => boolean, (m: LiveMessage) => void][] = [];
  const attach = (m: SessionManager) => m.on("live", (x: LiveMessage) => {
    msgs.push(x);
    for (const w of [...waiters]) if (w[0](x)) { waiters.splice(waiters.indexOf(w), 1); w[1](x); }
  });
  attach(manager);
  const next = (pred: (m: any) => boolean, ms = 5000) => new Promise<any>((resolve, reject) => {
    const err = new Error("timeout waiting for live message"); const t = setTimeout(() => reject(err), ms);
    waiters.push([pred, (m) => { clearTimeout(t); resolve(m); }]);
  });
  const reply = (id: string, text: string) => next((m) => m.kind === "event" && m.event.session_id === id && m.event.kind === "assistant_msg" && m.event.text === text);
  const approval = (id: string) => next((m) => m.kind === "approvals" && m.approvals.some((a: any) => a.sessionId === id));
  const status = (id: string, st: string, ms?: number) => store.getSession(id)?.status === st ? Promise.resolve() : next((m) => m.kind === "session" && m.session.id === id && m.session.status === st, ms);
  const codexCalls = () => fs.existsSync(codexLog) ? fs.readFileSync(codexLog, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  const claudeSpawns = () => fs.existsSync(claudeLog) ? fs.readFileSync(claudeLog, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((l) => l.argv) : [];
  return { dir, proj, realHome, codexPkg, baseEnv, store, manager, mk, attach, msgs, next, reply, approval, status, codexCalls, claudeSpawns };
}

test("codex profile settings and safety guards", () => {
  const w = codexThreadSettings({ profile: "worker", cwd: "/p", model: "m", instructions: "hi" }) as any;
  assert.equal(w.sandbox, "workspace-write");
  assert.equal(w.approvalPolicy, "untrusted");
  assert.equal(w.developerInstructions, "hi");
  const c = codexThreadSettings({ profile: "chat", cwd: "/p", runCwd: "/d/sessions/x/cwd", codexPackageDir: "/n/@openai/codex" }) as any;
  assert.equal(c.sandbox, undefined); // S5: never together with the named permission profile
  assert.equal(c.config.default_permissions, "chat_min");
  // allow list, no :root, no project path (K.1(a) leak), cwd = the empty per-session dir
  assert.deepEqual(c.config.permissions, { chat_min: { filesystem: { ":minimal": "read", "/n/@openai/codex": "read" } } });
  assert.equal(c.cwd, "/d/sessions/x/cwd");
  assert.equal(c.approvalPolicy, "on-request");
  assert.ok(!JSON.stringify(c).includes('"/p"') && !JSON.stringify(c).includes(":root"));
  assert.throws(() => codexThreadSettings({ profile: "chat", cwd: "/p" }), /package dir/);
  assert.throws(() => assertSafeCodexParams({ sandbox: "danger-full-access" }), /forbidden/);
  assert.throws(() => assertSafeCodexParams({ approvalPolicy: "never" }), /never/);
  const q = normalizeCodexQuota({ rateLimits: { primary: { usedPercent: 24, windowDurationMins: 10080, resetsAt: 1 }, secondary: null, rateLimitReachedType: null } })!;
  assert.deepEqual(q.windows, [{ name: "weekly", used: 0.24, resetsAt: 1, windowMins: 10080 }]);
});

test("codex worker: streams, approvals allow/deny, auto-accepts own MCP elicitation only", async () => {
  const t = setup();
  try {
    assert.throws(() => t.manager.createSession({ cwd: t.proj, agent: "codex", role: "maestro" }), /createMaestro/);
    assert.throws(() => t.manager.createSession({ cwd: t.proj, agent: "gemini" }), /unknown agent/);
    const s = t.manager.createSession({ cwd: t.proj, agent: "codex", model: "gpt-mini", role: "worker" });
    assert.equal(s.role, "worker"); assert.equal(s.permission_profile, "worker"); assert.equal(s.agent, "codex");
    assert.equal(t.manager.toolInfo(s).capabilities!.supportsHardToolBlock, true);

    t.manager.sendMessage(s.id, "hello");
    await t.reply(s.id, "echo: hello");
    assert.ok(t.msgs.some((m) => m.kind === "delta" && m.sessionId === s.id));
    const rl: any = t.msgs.find((m) => m.kind === "rate_limit");
    assert.equal(rl.agent, "codex"); assert.equal(rl.quota.windows[0].used, 0.24);
    await t.status(s.id, "idle");
    const v = t.store.getSession(s.id)!;
    assert.ok(v.native_id);
    assert.equal(v.context_tokens, 1050);
    assert.equal(v.context_window, 258400); // tokenUsage.modelContextWindow
    assert.deepEqual(JSON.parse(v.total_usage!), { input_tokens: 200, output_tokens: 50, cache_read_input_tokens: 800, cache_creation_input_tokens: 0, turns: 1, est_cost_usd_list: 0 });

    // command approval: allow
    t.manager.sendMessage(s.id, "CMD please");
    let ap = await t.approval(s.id);
    assert.equal(t.store.getSession(s.id)!.status, "awaiting_input");
    const a1 = ap.approvals[0];
    assert.equal(a1.toolName, "command"); assert.equal(a1.agent, "codex"); assert.match(a1.input.command, /touch x.txt/);
    t.manager.respondApproval(s.id, a1.requestId, true);
    await t.reply(s.id, "cmd: accepted");
    assert.throws(() => t.manager.respondApproval(s.id, a1.requestId, true), /no such pending/);
    // command approval: deny
    t.manager.sendMessage(s.id, "CMD again");
    ap = await t.approval(s.id);
    t.manager.respondApproval(s.id, ap.approvals[0].requestId, false, "no");
    await t.reply(s.id, "cmd: declined");
    assert.equal(a1.policy.risk, "medium"); assert.equal(a1.policy.tier, "ask_user"); // Codex commands always go to the user
    // file change inside the session cwd: auto-accepted by the policy (no card, approval_resp auto:true)
    t.manager.sendMessage(s.id, "PATCH");
    await t.reply(s.id, "patch: accepted");
    const auto = t.store.eventsAfter(0, s.id).filter((e) => e.kind === "approval_resp").map((e) => JSON.parse(e.payload)).find((p) => p.auto);
    assert.equal(auto.tier, "allow"); assert.equal(auto.tool_name, "file_change"); assert.match(auto.reasons[0], /inside the project/);
    assert.ok(auto.tool_use_id.startsWith("patch-"));
    // file change outside: card with risk high; it carries the diff from item/started
    t.manager.sendMessage(s.id, "PATCH@/etc/maestro-test-outside.txt");
    ap = await t.approval(s.id);
    assert.equal(ap.approvals[0].toolName, "file_change");
    assert.equal(ap.approvals[0].input.changes[0].path, "/etc/maestro-test-outside.txt");
    assert.equal(ap.approvals[0].policy.risk, "high");
    t.manager.respondApproval(s.id, ap.approvals[0].requestId, false);
    await t.reply(s.id, "patch: declined");
    // elicitation: our own server auto-accepted, any other server goes to the UI
    t.manager.sendMessage(s.id, "MCP:maestro-ai");
    await t.reply(s.id, "mcp maestro-ai: accept");
    t.manager.sendMessage(s.id, "MCP:notion");
    ap = await t.approval(s.id);
    assert.equal(ap.approvals[0].toolName, "mcp__notion");
    t.manager.respondApproval(s.id, ap.approvals[0].requestId, false);
    await t.reply(s.id, "mcp notion: decline");
    await t.status(s.id, "idle");

    const calls = t.codexCalls();
    assert.equal(calls.filter((c) => c.spawn).length, 1); // one shared app-server
    assert.equal(calls.find((c) => c.spawn).codexHome, t.realHome); // workers keep the normal home
    assert.equal(fs.existsSync(path.join(t.dir, "tmp")), false);
    assert.ok(calls.filter((c) => c.spawn).every((c) => !c.envHas.ANTHROPIC_API_KEY && !c.envHas.OPENAI_API_KEY));
    const start = calls.find((c) => c.method === "thread/start");
    assert.equal(start.params.sandbox, "workspace-write");
    assert.equal(start.params.approvalPolicy, "untrusted");
    assert.equal(start.params.model, "gpt-mini");
    assert.match(start.params.developerInstructions, /Maestro session/);
    assert.ok(!JSON.stringify(calls).includes("danger-full-access"));
    const decisions = calls.filter((c) => c.response != null).map((c) => c.result);
    assert.deepEqual(decisions.slice(0, 4), [{ decision: "accept" }, { decision: "decline" }, { decision: "accept" }, { decision: "decline" }]);
    assert.deepEqual(decisions[4], { action: "accept", content: {} });
    assert.deepEqual(decisions[5], { action: "decline" });
    const kinds = new Set(t.store.eventsAfter(0, s.id).map((e) => e.kind));
    for (const k of ["user_msg", "assistant_msg", "tool_use", "tool_result", "approval_req", "approval_resp", "usage", "rate_limit", "status"] as const) assert.ok(kinds.has(k), k);
    assert.ok(fs.readFileSync(path.join(t.dir, "sessions", s.id, "raw.jsonl"), "utf8").includes("item/agentMessage/delta"));
    assert.equal(t.store.search("declined")[0].session_id, s.id); // history searchable
  } finally { await t.manager.shutdown(); t.store.close(); }
});

test("codex app-server dies mid-turn: turn marked failed, server restarted, thread resumed with context", async () => {
  const t = setup();
  try {
    const s = t.manager.createSession({ cwd: t.proj, agent: "codex", role: "worker" });
    t.manager.sendMessage(s.id, "the word is OSPREY");
    await t.reply(s.id, "echo: the word is OSPREY");
    t.manager.sendMessage(s.id, "DIE now");
    await t.status(s.id, "error");
    await t.next((m) => m.kind === "event" && m.event.session_id === s.id && m.event.kind === "status" && JSON.parse(m.event.payload).appserver === "restarted");
    t.manager.sendMessage(s.id, "RECALL");
    await t.reply(s.id, "first: the word is OSPREY");
    const calls = t.codexCalls();
    assert.equal(calls.filter((c) => c.spawn).length, 2);
    const resume = calls.find((c) => c.method === "thread/resume");
    assert.equal(resume.params.threadId, t.store.getSession(s.id)!.native_id);
    assert.equal(resume.params.sandbox, "workspace-write");
    assert.ok(t.store.eventsAfter(0, s.id).some((e) => e.kind === "error" && e.payload.includes("turn lost")));
  } finally { await t.manager.shutdown(); t.store.close(); }
});

test("idle -> dormant -> wake (codex thread/resume and claude --resume), context kept, daemon restart -> wake", async () => {
  const t = setup({ idleMs: 150 });
  try {
    const cx = t.manager.createSession({ cwd: t.proj, agent: "codex", role: "worker" });
    const cl = t.manager.createSession({ cwd: t.proj, agent: "claude", name: "cl" });
    // register both waiters before either reply can arrive (the two fakes race)
    const replies = Promise.all([t.reply(cx.id, "echo: remember HERON"), t.reply(cl.id, "echo: hi")]);
    t.manager.sendMessage(cx.id, "remember HERON");
    t.manager.sendMessage(cl.id, "hi");
    await replies;
    await t.status(cx.id, "dormant", 3000);
    await t.status(cl.id, "dormant", 3000);
    assert.ok(t.codexCalls().some((c) => c.method === "thread/unsubscribe"));
    assert.ok(t.store.eventsAfter(0, cx.id).some((e) => e.kind === "status" && JSON.parse(e.payload).reason === "idle"));
    assert.equal(t.manager.runtimeInfo(cx.id).live, false);

    const waking = t.status(cx.id, "waking");
    t.manager.sendMessage(cx.id, "RECALL");
    await waking;
    await t.reply(cx.id, "first: remember HERON");
    const clWaking = t.status(cl.id, "waking");
    t.manager.sendMessage(cl.id, "again");
    await clWaking;
    await t.reply(cl.id, "echo: again");
    const spawns = t.claudeSpawns();
    assert.equal(spawns.length, 2);
    assert.equal(spawns[1].argv[spawns[1].argv.indexOf("--resume") + 1], t.store.getSession(cl.id)!.native_id);
    assert.ok(spawns[0].argv.includes("--append-system-prompt"));

    // daemon restart: everything dormant, next message wakes via thread/resume
    await t.manager.shutdown();
    t.store.updateSession(cx.id, { status: "running" });
    const m2 = t.mk(); t.attach(m2);
    assert.equal(t.store.getSession(cx.id)!.status, "dormant");
    assert.equal(m2.quota.codex?.windows[0].used, 0.24); // quota restored from the event log
    m2.sendMessage(cx.id, "RECALL");
    await t.reply(cx.id, "first: remember HERON");
    assert.equal(t.codexCalls().filter((c) => c.method === "thread/resume").length, 2);
    await m2.shutdown();
  } finally { await t.manager.shutdown(); t.store.close(); }
});

test("concurrency cap: overflow queued FIFO, idle LRU session evicted to dormant, busy sessions never evicted", async () => {
  const t = setup({ maxRunning: 1 });
  try {
    const a = t.manager.createSession({ cwd: t.proj, agent: "codex", name: "a", role: "worker" });
    const b = t.manager.createSession({ cwd: t.proj, agent: "codex", name: "b", role: "worker" });
    const c = t.manager.createSession({ cwd: t.proj, agent: "claude", name: "c" });
    t.manager.sendMessage(a.id, "SLOW one");
    await t.status(a.id, "running");
    const bq = t.status(b.id, "queued"), cq = t.status(c.id, "queued");
    t.manager.sendMessage(b.id, "from b");
    t.manager.sendMessage(c.id, "from c");
    await bq; await cq;
    assert.equal(t.manager.runtimeInfo(b.id).queue_position, 1);
    assert.equal(t.manager.runtimeInfo(c.id).queue_position, 2);
    assert.equal(t.store.getSession(a.id)!.status, "running"); // busy: not evicted
    await t.reply(a.id, "echo: SLOW one");
    // a goes idle -> evicted (dormant) -> b starts, then b idle -> evicted -> c starts
    await t.reply(b.id, "echo: from b");
    await t.reply(c.id, "echo: from c");
    assert.equal(t.store.getSession(a.id)!.status, "dormant");
    const order = t.msgs.filter((m: any) => m.kind === "event" && m.event.kind === "user_msg").map((m: any) => m.event.session_id);
    assert.deepEqual(order, [a.id, b.id, c.id]);
    assert.ok(t.store.eventsAfter(0, a.id).some((e) => e.kind === "status" && JSON.parse(e.payload).reason === "evicted"));
  } finally { await t.manager.shutdown(); t.store.close(); }
});

test("HTTP: chat-only create (worker/maestro 400), codex chat default, state exposes quota per agent and capabilities", async () => {
  const t = setup();
  const srv = http.createServer(createHandler({ store: t.store, manager: t.manager, token: "tk" }));
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(srv.address() as any).port}`;
  const h = { authorization: "Bearer tk", "content-type": "application/json" };
  try {
    const bad = await fetch(base + "/api/sessions", { method: "POST", headers: h, body: JSON.stringify({ cwd: t.proj, agent: "codex", role: "maestro" }) });
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /chat sessions/);
    const worker = await fetch(base + "/api/sessions", { method: "POST", headers: h, body: JSON.stringify({ cwd: t.proj, agent: "codex", role: "worker" }) });
    assert.equal(worker.status, 400);
    assert.match((await worker.json()).error, /spawn_subsession/);
    const dev = await fetch(base + "/api/sessions", { method: "POST", headers: h, body: JSON.stringify({ cwd: t.proj, agent: "codex", devMode: true }) });
    assert.equal(dev.status, 400); // Codex chat has no dev mode
    const chat = await fetch(base + "/api/sessions", { method: "POST", headers: h, body: JSON.stringify({ cwd: t.proj, agent: "codex", role: "chat" }) });
    assert.equal(chat.status, 201);
    const ok = await fetch(base + "/api/sessions", { method: "POST", headers: h, body: JSON.stringify({ cwd: t.proj, agent: "codex", model: "gpt-fake" }) });
    assert.equal(ok.status, 201);
    const s = await ok.json();
    assert.equal(s.agent, "codex"); assert.equal(s.role, "chat"); assert.equal(s.toolset.profile, "chat"); assert.equal(s.node_id, "local");
    const done = t.next((m) => m.kind === "event" && m.event.session_id === s.id && m.event.kind === "usage");
    await fetch(base + `/api/sessions/${s.id}/messages`, { method: "POST", headers: h, body: JSON.stringify({ text: "find FALCON" }) });
    await done;
    const st = await (await fetch(base + "/api/state", { headers: h })).json();
    assert.equal(st.quota.codex.windows[0].name, "weekly");
    assert.equal(st.agents.codex.capabilities.supportsHardToolBlock, true);
    assert.equal(st.agents.claude.capabilities.supportsHardToolBlock, true);
    const found = await (await fetch(base + "/api/search?q=FALCON", { headers: h })).json();
    assert.ok(found.length >= 1 && found.every((f: any) => f.session_id === s.id && f.snippet.length <= 500));
    assert.equal((await fetch(base + "/api/search", { headers: h })).status, 400);
  } finally { srv.closeAllConnections(); srv.close(); await t.manager.shutdown(); t.store.close(); }
});

const spawnsOf = (calls: any[]) => calls.filter((c) => c.spawn);
const homes = (dir: string) => { try { return fs.readdirSync(path.join(dir, "tmp")); } catch { return []; } };
const lastErr = (t: ReturnType<typeof setup>, id: string) => t.store.eventsAfter(0, id).filter((e) => e.kind === "error").map((e) => e.text ?? e.payload).join("\n");

test("codex chat: isolated app-server (own CODEX_HOME, no API key), chat_min allow-list profile + features, worker stays on shared server, stable home kept on stop", async () => {
  const t = setup();
  try {
    const w = t.manager.createSession({ cwd: t.proj, agent: "codex", role: "worker" });
    t.manager.sendMessage(w.id, "work");
    await t.reply(w.id, "echo: work");
    const c = t.manager.createSession({ cwd: t.proj, agent: "codex", role: "chat", model: "gpt-mini" });
    assert.equal(c.permission_profile, "chat");
    t.manager.sendMessage(c.id, "hello chat");
    await t.reply(c.id, "echo: hello chat");
    await t.status(c.id, "idle");

    const calls = t.codexCalls();
    const spawns = spawnsOf(calls);
    assert.equal(spawns.length, 2); // shared worker server + separate isolated one
    const [shared, iso] = spawns;
    assert.equal(shared.codexHome, t.realHome);
    assert.notEqual(iso.pid, shared.pid);
    assert.ok(iso.codexHome === path.join(t.dir, "codex-chat-home") && iso.codexHome !== t.realHome);
    assert.deepEqual(iso.home.files, ["auth.json", "config.toml"]); // ONLY these two
    assert.equal(iso.home.auth, '{"tokens":"fake-credential"}');
    assert.equal(iso.home.authMode, "600"); assert.equal(iso.home.dirMode, "700");
    assert.match(iso.home.config, /\[features\]\s+apps = false\s+plugins = false/);
    assert.ok(!iso.home.config.includes("notion")); // the user's config is not copied
    assert.ok(!iso.envHas.OPENAI_API_KEY && !iso.envHas.ANTHROPIC_API_KEY);
    assert.deepEqual(spawns.map((x) => x.spawn), [["app-server"], ["app-server"]]); // no -s / sandbox / bypass flags

    const starts = calls.filter((x) => x.method === "thread/start");
    assert.equal(starts.length, 2);
    const cs = starts[1].params;
    assert.equal(cs.sandbox, undefined);
    assert.equal(cs.model, "gpt-mini");
    assert.equal(cs.config.default_permissions, "chat_min");
    assert.equal(cs.approvalPolicy, "on-request");
    assert.equal(cs.cwd, path.join(t.dir, "sessions", c.id, "cwd")); // empty per-session dir, never the project
    assert.deepEqual(cs.config.permissions, { chat_min: { filesystem: { ":minimal": "read", [t.codexPkg]: "read" } } });
    assert.ok(!JSON.stringify(cs.config).includes(t.proj)); // no sandbox rule mentions the project (only the instructions name it)
    assert.deepEqual(cs.config.features, { apps: false, plugins: false });
    assert.equal(cs.config.mcp_servers, undefined); // no mcpUrl configured in this setup: nothing injected
    assert.equal(starts[0].params.sandbox, "workspace-write"); // worker path unchanged
    assert.equal(starts[0].params.config, undefined);
    const dir = iso.codexHome;
    assert.ok(fs.existsSync(dir));
    assert.equal(t.store.search("hello chat")[0].session_id, c.id);

    await t.manager.shutdown();
    assert.ok(fs.existsSync(dir), "stable CODEX_HOME kept on shutdown (rollouts must survive a restart)");
    assert.equal(fs.existsSync(dir + ".lock"), false, "lock released on shutdown");
    assert.deepEqual(homes(t.dir), []); // no per-pid temp homes any more
    assert.ok(fs.existsSync(t.realHome));
  } finally { await t.manager.shutdown(); t.store.close(); }
});

test("codex chat: every approval / permissions / foreign elicitation request is auto-declined and recorded, no UI card", async () => {
  const t = setup();
  try {
    const c = t.manager.createSession({ cwd: t.proj, agent: "codex", role: "chat" });
    for (const [msg, want] of [["CMD x", "cmd: declined"], ["PATCH x", "patch: declined"], ["PERMS x", "perms: none"], ["MCP:notion x", "mcp notion: decline"],
      ["MCP:maestro-ai x", "mcp maestro-ai: accept"]] as const) {
      const r = t.reply(c.id, want);
      t.manager.sendMessage(c.id, msg);
      await r;
      await t.status(c.id, "idle");
    }
    assert.ok(!t.msgs.some((m: any) => m.kind === "approvals" && m.approvals.some((a: any) => a.sessionId === c.id)), "no approval card for chat");
    const resp = t.store.eventsAfter(0, c.id).filter((e) => e.kind === "approval_resp").map((e) => JSON.parse(e.payload));
    assert.deepEqual(resp.filter((p) => p.behavior === "deny").map((p) => [p.method, p.tool_name, p.auto]), [
      ["item/commandExecution/requestApproval", "command", true], ["item/fileChange/requestApproval", "file_change", true],
      ["item/permissions/requestApproval", "permissions", true], ["mcpServer/elicitation/request", "mcp__notion", true]]);
    assert.equal(resp.filter((p) => p.behavior === "allow").length, 1); // own MCP server elicitation still auto-accepted
    // the worker path is unchanged: its approvals still go to the UI
    const w = t.manager.createSession({ cwd: t.proj, agent: "codex", role: "worker" });
    const ap = t.approval(w.id);
    t.manager.sendMessage(w.id, "PERMS y");
    assert.equal((await ap).approvals[0].toolName, "permissions");
  } finally { await t.manager.shutdown(); t.store.close(); }
});

test("codex package dir: resolved from the binary's realpath, clear error otherwise; chat start fails with it", async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-pkg-"));
  const pkg = path.join(d, "lib", "node_modules", "@openai", "codex");
  fs.mkdirSync(path.join(pkg, "bin"), { recursive: true });
  fs.writeFileSync(path.join(pkg, "package.json"), '{"name":"@openai/codex","version":"0.0.0"}');
  fs.writeFileSync(path.join(pkg, "bin", "codex.js"), "#!/bin/sh\n", { mode: 0o755 });
  fs.mkdirSync(path.join(d, "bin"));
  fs.symlinkSync(path.join(pkg, "bin", "codex.js"), path.join(d, "bin", "codex"));
  assert.equal(resolveCodexPackageDir("codex", { PATH: `/nonexistent:${path.join(d, "bin")}` }), fs.realpathSync(pkg));
  assert.equal(resolveCodexPackageDir(path.join(d, "bin", "codex"), {}), fs.realpathSync(pkg));
  assert.throws(() => resolveCodexPackageDir("codex", { PATH: "/nonexistent" }), /not found on PATH/);
  assert.throws(() => resolveCodexPackageDir(FAKE_CODEX, {}), /no ancestor package.json named @openai\/codex/);
  // an adapter without an explicit dir resolves from codexBin: the fake is not in an npm package -> session start fails clearly
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-cx-"));
  const store = new Store(path.join(dir, "t.db"));
  const m = new SessionManager({ store, dataDir: dir, claudeBin: FAKE_CLAUDE,
    adapters: createAdapterRegistry({ dataDir: dir, claudeBin: FAKE_CLAUDE, codexBin: FAKE_CODEX }) });
  try {
    const c = m.createSession({ cwd: d, agent: "codex", role: "chat" });
    m.sendMessage(c.id, "hi");
    for (let i = 0; i < 50 && store.getSession(c.id)!.status !== "error"; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(store.getSession(c.id)!.status, "error");
    assert.match(JSON.stringify(store.eventsAfter(0, c.id).filter((e) => e.kind === "error").map((e) => e.payload)), /@openai\/codex package dir/);
  } finally { await m.shutdown(); store.close(); }
});

test("codex chat: unexpected MCP server terminates the thread and marks the session error; own server is fine", async () => {
  const t = setup();
  try {
    const ok = t.manager.createSession({ cwd: t.proj, agent: "codex", role: "chat" });
    t.manager.sendMessage(ok.id, "SRVSTART:maestro-ai go");
    await t.reply(ok.id, "echo: SRVSTART:maestro-ai go");
    await t.status(ok.id, "idle");

    const bad = t.manager.createSession({ cwd: t.proj, agent: "codex", role: "chat" });
    t.manager.sendMessage(bad.id, "SRVSTART:notion go");
    await t.status(bad.id, "error");
    assert.match(lastErr(t, bad.id), /Isolation violated: MCP server 'notion'/);
    assert.equal(t.manager.runtimeInfo(bad.id).live, false);
    await new Promise((r) => setTimeout(r, 300)); // fake logs asynchronously
    const calls = t.codexCalls();
    assert.ok(calls.some((c) => c.method === "thread/unsubscribe")); // terminated on the server side
    assert.equal(t.store.getSession(ok.id)!.status, "idle"); // other thread unaffected
  } finally { await t.manager.shutdown(); t.store.close(); }
});

test("codex chat: server announcing an unexpected MCP server right at thread start fails session start", async () => {
  const t = setup();
  (t.baseEnv as any).FAKE_CODEX_STARTUP_MCP = "codex_apps"; // read at spawn time
  try {
    const c = t.manager.createSession({ cwd: t.proj, agent: "codex", role: "chat" });
    t.manager.sendMessage(c.id, "hi");
    await t.status(c.id, "error");
    assert.match(lastErr(t, c.id), /codex_apps/);
  } finally { await t.manager.shutdown(); t.store.close(); }
});

test("codex isolated home: legacy per-pid homes of dead daemons swept at startup, live ones kept; app-server restart reuses the stable home with a refreshed credential", async () => {
  const t = setup();
  const root = path.join(t.dir, "tmp");
  const deadPid = spawnSync(process.execPath, ["-e", "console.log(process.pid)"]).stdout.toString().trim(); // a pid that has exited
  fs.mkdirSync(path.join(root, `codex-home-${deadPid}-abc`), { recursive: true });
  fs.writeFileSync(path.join(root, `codex-home-${deadPid}-abc`, "auth.json"), "stale");
  fs.mkdirSync(path.join(root, `codex-home-${process.pid}-live`), { recursive: true });
  fs.mkdirSync(path.join(root, "unrelated"), { recursive: true });
  try {
    t.mk(); // a new daemon start: constructs adapters and sweeps
    assert.deepEqual(homes(t.dir).sort(), [`codex-home-${process.pid}-live`, "unrelated"]);

    const c = t.manager.createSession({ cwd: t.proj, agent: "codex", role: "chat" });
    t.manager.sendMessage(c.id, "one");
    await t.reply(c.id, "echo: one");
    const first = spawnsOf(t.codexCalls()).at(-1).codexHome;
    // credential rotated on disk; the app-server dies; the restart refreshes the credential in the SAME stable home
    fs.writeFileSync(path.join(t.realHome, "auth.json"), '{"tokens":"rotated"}');
    t.manager.sendMessage(c.id, "DIE now");
    await t.status(c.id, "error");
    await t.status(c.id, "idle", 8000).catch(() => {});
    const spawns = spawnsOf(t.codexCalls());
    const last = spawns.at(-1);
    assert.ok(spawns.length >= 2 && last.codexHome === first && first === path.join(t.dir, "codex-chat-home"));
    assert.equal(last.home.auth, '{"tokens":"rotated"}');
    assert.equal(last.home.authMode, "600"); assert.equal(last.home.dirMode, "700");
  } finally { await t.manager.shutdown(); t.store.close(); }
});

const spawnDeadPid = () => Number(spawnSync(process.execPath, ["-e", "console.log(process.pid)"]).stdout.toString().trim());

test("codex chat home: rollouts survive a daemon restart (same data dir): wake resumes with context; auth refreshed, config rewritten, nothing else copied", async () => {
  const t = setup();
  (t.baseEnv as any).FAKE_CODEX_HOME_STATE = "1"; // thread history lives in the home, like real rollouts
  let t2: SessionManager | null = null;
  try {
    const c = t.manager.createSession({ cwd: t.proj, agent: "codex", role: "chat" });
    t.manager.sendMessage(c.id, "remember pineapple");
    await t.reply(c.id, "echo: remember pineapple");
    await t.status(c.id, "idle");
    const home = path.join(t.dir, "codex-chat-home");
    assert.ok(fs.existsSync(path.join(home, "fake-rollouts.json")));
    await t.manager.shutdown();
    fs.writeFileSync(path.join(home, "stray.txt"), "x"); // codex-owned state stays; the credential is replaced
    fs.writeFileSync(path.join(t.realHome, "auth.json"), '{"tokens":"after-restart"}');
    t2 = t.mk(); // "new daemon" on the same data dir (markAllDormant)
    assert.equal(t.store.getSession(c.id)!.status, "dormant");
    t.attach(t2);
    t2.sendMessage(c.id, "RECALL");
    await t.reply(c.id, "first: remember pineapple"); // RECALL = the thread's first message: the old thread was resumed
    const resumes = t.codexCalls().filter((x) => x.method === "thread/resume");
    assert.equal(resumes.length, 1);
    const last = spawnsOf(t.codexCalls()).at(-1);
    assert.equal(last.codexHome, home);
    assert.equal(last.home.auth, '{"tokens":"after-restart"}');
    assert.match(last.home.config, /\[features\]\s+apps = false\s+plugins = false/);
    assert.ok(!last.home.config.includes("notion"));
    assert.equal(last.home.authMode, "600"); assert.equal(last.home.dirMode, "700");
    assert.equal(t.store.getSession(c.id)!.status === "error", false);
  } finally { await t2?.shutdown(); await t.manager.shutdown(); t.store.close(); }
});

test("codex chat home: a missing rollout gives a clear 'Continue in new session' message, not a raw JSON-RPC error", async () => {
  const t = setup();
  (t.baseEnv as any).FAKE_CODEX_HOME_STATE = "1";
  try {
    const c = t.manager.createSession({ cwd: t.proj, agent: "codex", role: "chat" });
    t.manager.sendMessage(c.id, "hi");
    await t.reply(c.id, "echo: hi");
    await t.status(c.id, "idle");
    await t.manager.shutdown();
    fs.rmSync(path.join(t.dir, "codex-chat-home", "fake-rollouts.json")); // rollout deleted / old-style temp home
    const m2 = t.mk(); t.attach(m2);
    m2.sendMessage(c.id, "again");
    await t.status(c.id, "error");
    const e = t.store.eventsAfter(0, c.id).filter((x) => x.kind === "error").map((x) => JSON.parse(x.payload as any)).find((p) => p.start_failed);
    assert.ok(e, "start_failed event recorded");
    assert.match(e.start_failed, /Continue in new session/);
    assert.ok(!e.start_failed.includes("-32600") && !e.start_failed.startsWith("{"));
    await m2.shutdown();
  } finally { await t.manager.shutdown(); t.store.close(); }
});

test("codex chat home: a live foreign owner blocks a second chat server; a dead owner's lock is taken over; one server per process", async () => {
  const t = setup();
  const home = path.join(t.dir, "codex-chat-home");
  try {
    fs.writeFileSync(home + ".lock", String(process.ppid)); // a live pid that is not us
    const a = t.manager.createSession({ cwd: t.proj, agent: "codex", role: "chat" });
    t.manager.sendMessage(a.id, "x");
    await t.status(a.id, "error");
    assert.match(lastErr(t, a.id), /in use by another Maestro process/);
    fs.writeFileSync(home + ".lock", String(spawnDeadPid())); // crashed daemon's lock
    const b = t.manager.createSession({ cwd: t.proj, agent: "codex", role: "chat" });
    t.manager.sendMessage(b.id, "y");
    await t.reply(b.id, "echo: y");
    assert.equal(fs.readFileSync(home + ".lock", "utf8"), String(process.pid));
    // a second adapter in this process must not share the dir while the first server runs
    const other = createAdapterRegistry({ dataDir: t.dir, claudeBin: FAKE_CLAUDE, codexBin: FAKE_CODEX, baseEnv: t.baseEnv, codexPackageDir: t.codexPkg }).get("codex") as any;
    await assert.rejects(other.isolatedServer.ensure(), /already used by another Codex chat server/);
    await other.shutdown();
  } finally { await t.manager.shutdown(); t.store.close(); }
});

test("codex: maestro-ai MCP injected per thread (streamable HTTP + per-session bearer header) for chat and worker; chat isolation accepts it", async () => {
  const t = setup({ mcpUrl: "http://127.0.0.1:1/mcp" });
  try {
    const c = t.manager.createSession({ cwd: t.proj, agent: "codex" });
    assert.equal(c.role, "chat"); // Codex default is chat now (manual sessions are chat only)
    const w = t.manager.createSession({ cwd: t.proj, agent: "codex", role: "worker", name: "w" });
    t.manager.sendMessage(c.id, "SRVSTART:maestro-ai hi");
    await t.reply(c.id, "echo: SRVSTART:maestro-ai hi");
    await t.status(c.id, "idle");
    const ct = (t.manager as any).tokenOf.get(c.id);
    t.manager.sendMessage(w.id, "hi w");
    await t.reply(w.id, "echo: hi w");
    const wt = (t.manager as any).tokenOf.get(w.id);
    await new Promise((r) => setTimeout(r, 200));
    const starts = t.codexCalls().filter((x) => x.method === "thread/start");
    const chatStart = starts.find((x) => x.params.config?.default_permissions === "chat_min");
    const workerStart = starts.find((x) => x.params.sandbox === "workspace-write");
    assert.deepEqual(chatStart.params.config.mcp_servers, { "maestro-ai": { url: "http://127.0.0.1:1/mcp", http_headers: { Authorization: `Bearer ${ct}` }, tool_timeout_sec: 86400 } });
    assert.deepEqual(workerStart.params.config.mcp_servers, { "maestro-ai": { url: "http://127.0.0.1:1/mcp", http_headers: { Authorization: `Bearer ${wt}` }, tool_timeout_sec: 86400 } });
    assert.ok(ct && wt && ct !== wt);
    assert.ok(!lastErr(t, c.id).includes("Isolation violated"));
    assert.match(chatStart.params.developerInstructions, /spawn_subsession/);
    assert.match(workerStart.params.developerInstructions, /report_result/);
    // nothing we persist carries the token
    const persisted = JSON.stringify(t.store.eventsAfter(0)) + fs.readFileSync(path.join(t.dir, "sessions", c.id, "raw.jsonl"), "utf8");
    assert.ok(!persisted.includes(ct) && !persisted.includes(wt));
  } finally { await t.manager.shutdown(); t.store.close(); }
});
