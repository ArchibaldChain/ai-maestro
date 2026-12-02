import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../src/db.ts";
import { SessionManager, type LiveMessage, type PendingApproval } from "../src/session-manager.ts";
import { createHandler } from "../src/server.ts";
import { createAdapterRegistry } from "../src/agents/registry.ts";
import { decide, PERMISSION_MODES, type PolicyContext } from "../src/policy.ts";
import { CLAUDE_EFFORTS, buildClaudeArgs } from "../src/claude-runner.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(here, "fake-claude.mjs");
const FAKE_CODEX = path.join(here, "fake-codex.mjs");

const ctx = (o: Partial<PolicyContext> = {}): PolicyContext => ({ role: "worker", profile: "worker", agent: "claude", cwd: "/p", projectDir: "/p", home: "/nohome", dataDir: "/nodata", ...o });
const bash = (c: string, o: Partial<PolicyContext> = {}) => decide(ctx(o), { tool: "Bash", input: { command: c } });

test("policy modes: manual turns every allow into a card but never touches deny / high; accept_edits = plan = auto base; auto only routes medium", () => {
  assert.deepEqual([bash("ls").tier, bash("ls", { mode: "accept_edits" }).tier, bash("ls", { mode: "plan" }).tier, bash("ls", { mode: "auto" }).tier], ["allow", "allow", "allow", "allow"]);
  const m = bash("ls", { mode: "manual" });
  assert.equal(m.tier, "ask_user"); assert.equal(m.risk, "low"); assert.match(m.reasons.join(), /manual mode/);
  assert.equal(decide(ctx({ mode: "manual" }), { tool: "Write", input: { file_path: "/p/a.txt" } }).tier, "ask_user");
  assert.equal(decide(ctx({ mode: "accept_edits" }), { tool: "Write", input: { file_path: "/p/a.txt" } }).tier, "allow");
  // deny stays deny, high stays a (high) card, in every mode
  for (const mode of PERMISSION_MODES) {
    assert.equal(bash("cat ~/.ssh/id_rsa", { mode, home: "/h" }).tier, "deny", mode);
    const hi = bash("curl http://x", { mode, parentApprove: true });
    assert.deepEqual([hi.tier, hi.risk], ["ask_user", "high"], mode);
  }
  // manual: a project rule no longer auto-allows, nothing routes to the parent even if routing is available
  const rules = [{ id: "r", project: "p", kind: "bash_exact" as const, pattern: "npm test", created_by: "user", created_at: "", note: null }];
  assert.equal(bash("npm test", { rules }).tier, "allow");
  assert.equal(bash("npm test", { rules, mode: "manual" }).tier, "ask_user");
  assert.equal(bash("npm test", { mode: "manual", parentApprove: true }).tier, "ask_user");
  // auto (ctx.parentApprove is only set by the manager for auto sessions with a parent): medium routes, high does not
  assert.equal(bash("npm test", { mode: "auto", parentApprove: true }).tier, "ask_parent");
  assert.equal(bash("npm test", { mode: "auto" }).tier, "ask_user"); // no live parent -> user card
});

test("policy accept_edits (the default): reads and edits inside the worktree AND the project dir run; protected / outside / deny / grantRoot / commands do not", () => {
  const c = (o: Partial<PolicyContext> = {}) => ctx({ cwd: "/p/.maestro-ai/worktrees/w", projectDir: "/p", mode: "accept_edits", ...o });
  const w = (file: string, tool = "Write", o: Partial<PolicyContext> = {}) => decide(c(o), { tool, input: { file_path: file } });
  for (const [f, tool] of [["/p/.maestro-ai/worktrees/w/a.txt", "Write"], ["/p/src/a.ts", "Write"], ["/p/src/a.ts", "Edit"], ["/p/README.md", "Read"], ["/p/.maestro-ai/worktrees/w/x", "Read"]] as const) {
    const d = w(f, tool); assert.deepEqual([d.tier, d.risk], ["allow", "low"], `${tool} ${f}`);
  }
  // protected paths still ask (risk high), in the worktree and in the project dir
  for (const f of ["/p/.git/config", "/p/.claude/settings.json", "/p/.codex/x", "/p/.env", "/p/.env.local", "/p/.github/workflows/ci.yml", "/p/.mcp.json", "/p/CLAUDE.md", "/p/AGENTS.md",
    "/p/.maestro-ai/worktrees/w/.git", "/p/.maestro-ai/worktrees/w/CLAUDE.md", "/p/.maestro-ai/worktrees/other/a.txt", "/p/.maestro-ai/x"]) {
    const d = w(f); assert.deepEqual([d.tier, d.risk], ["ask_user", "high"], f);
  }
  assert.equal(w("/etc/x").risk, "high"); assert.equal(w("/etc/x").tier, "ask_user");
  assert.equal(w("/nohome/.ssh/x").tier, "deny"); assert.equal(w("/nohome/.codex/auth.json", "Read").tier, "deny");
  // Claude disagreeing about a worktree path (workingDir) still asks; for the project dir (outside Claude's cwd) that flag is expected
  assert.equal(decide(c(), { tool: "Write", input: { file_path: "/p/.maestro-ai/worktrees/w/a.txt" }, decisionReasonType: "workingDir", decisionReason: "outside working dir" }).tier, "ask_user");
  assert.equal(decide(c(), { tool: "Write", input: { file_path: "/p/src/a.ts" }, decisionReasonType: "workingDir", decisionReason: "outside working dir" }).tier, "allow");
  assert.equal(bash("npm test", { mode: "accept_edits" }).tier, "ask_user"); // other commands: the classifier (medium card)
  // manual is the only mode that turns these into cards
  assert.equal(w("/p/src/a.ts", "Write", { mode: "manual" }).tier, "ask_user");
  // Codex: file changes inside the project are accepted, a whole-root grant and commands are not
  const cx = (o: Partial<PolicyContext> = {}) => c({ agent: "codex", ...o });
  assert.equal(decide(cx(), { tool: "file_change", input: { changes: [{ path: "/p/src/a" }, { path: "/p/.maestro-ai/worktrees/w/b" }] } }).tier, "allow");
  assert.equal(decide(cx(), { tool: "file_change", input: { changes: [{ path: "/p/.env" }] } }).tier, "ask_user");
  assert.equal(decide(cx(), { tool: "file_change", input: { changes: [{ path: "/p/a" }] }, grantRoot: "/p" }).risk, "high");
  assert.equal(decide(cx(), { tool: "command", input: { command: "ls" } }).tier, "ask_user"); // an accepted Codex command leaves its sandbox
  assert.equal(decide(cx({ mode: "auto", parentApprove: true }), { tool: "command", input: { command: "npm test" } }).tier, "ask_user"); // never routed
});

test("claude args: plan -> --permission-mode plan (the only mode ever passed), effort -> --effort for valid levels only; no bypass", () => {
  const base = { profile: "worker" as const };
  assert.ok(!buildClaudeArgs({ ...base }).some((a) => a === "--permission-mode" || a === "--effort"));
  const a = buildClaudeArgs({ ...base, planMode: true, effort: "high" });
  assert.deepEqual(a.slice(a.indexOf("--permission-mode"), a.indexOf("--permission-mode") + 2), ["--permission-mode", "plan"]);
  assert.deepEqual(a.slice(a.indexOf("--effort"), a.indexOf("--effort") + 2), ["--effort", "high"]);
  assert.ok(!buildClaudeArgs({ ...base, effort: "bogus" }).includes("--effort"));
  assert.deepEqual(CLAUDE_EFFORTS, ["low", "medium", "high", "xhigh", "max"]);
});

async function setup(o: { parentApprove?: boolean; parentApproveTimeoutMs?: number; codex?: boolean } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "maestro-md-")));
  const proj = path.join(root, "proj"), dataDir = path.join(root, "data");
  fs.mkdirSync(proj);
  const claudeLog = path.join(root, "claude.log"), codexLog = path.join(root, "codex.log");
  const realHome = path.join(root, "real-codex"); fs.mkdirSync(realHome); fs.writeFileSync(path.join(realHome, "auth.json"), "{}", { mode: 0o600 });
  const baseEnv = { ...process.env, CODEX_HOME: realHome, FAKE_CLAUDE_LOG: claudeLog, FAKE_CODEX_LOG: codexLog, FAKE_CODEX_STATE: path.join(root, "cx.json"),
    MAESTRO_CHILD_ENV_PASSTHROUGH: "FAKE_CLAUDE_LOG,FAKE_CODEX_LOG,FAKE_CODEX_STATE" };
  const store = new Store(path.join(dataDir, "t.db"));
  let handler: http.RequestListener = () => {};
  const srv = http.createServer((q, r) => handler(q, r));
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(srv.address() as any).port}`;
  const manager = new SessionManager({ store, dataDir, claudeBin: FAKE, baseEnv, mcpUrl: `${base}/mcp`, home: path.join(root, "home"), parentApprove: o.parentApprove, parentApproveTimeoutMs: o.parentApproveTimeoutMs,
    adapters: createAdapterRegistry({ dataDir, claudeBin: FAKE, codexBin: FAKE_CODEX, baseEnv, codexPackageDir: path.join(root, "pkg") }) });
  handler = createHandler({ store, manager, token: "tok" }) as any;
  const h = { authorization: "Bearer tok", "content-type": "application/json" };
  const api = async (method: string, p: string, body?: unknown) => { const r = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, json: await r.json() as any }; };
  const msgs: LiveMessage[] = [];
  const waiters: [(m: LiveMessage) => boolean, (m: LiveMessage) => void][] = [];
  manager.on("live", (m: LiveMessage) => { msgs.push(m); for (const w of [...waiters]) if (w[0](m)) { waiters.splice(waiters.indexOf(w), 1); w[1](m); } });
  const next = (pred: (m: LiveMessage) => boolean, ms = 8000, from = 0) => new Promise<any>((resolve, reject) => {
    const hit = msgs.slice(from).find(pred); if (hit) return resolve(hit);
    const t = setTimeout(() => reject(new Error("timeout")), ms);
    waiters.push([pred, (m) => { clearTimeout(t); resolve(m); }]);
  });
  let mark = 0;
  const send = (id: string, text: string) => { mark = msgs.length; manager.sendMessage(id, text); };
  const reply = (id: string, re: RegExp) => next((m) => m.kind === "event" && m.event.session_id === id && m.event.kind === "assistant_msg" && re.test(m.event.text ?? ""), 8000, mark);
  const card = (id: string) => next((m) => m.kind === "approvals" && m.approvals.some((a) => a.sessionId === id), 8000, mark);
  const pending = (id: string): PendingApproval[] => manager.listApprovals().filter((a) => a.sessionId === id);
  const events = (id: string) => store.eventsAfter(0, id);
  const modeEvents = (id: string) => events(id).filter((e) => e.kind === "status").map((e) => JSON.parse(e.payload)).filter((p) => p.permission_mode);
  const log = (f: string) => fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  const close = async () => { await manager.shutdown(); srv.closeAllConnections(); srv.close(); store.close(); };
  return { root, proj, store, manager, api, send, reply, card, pending, events, modeEvents, close, base, claudeLog, codexLog, log, next };
}

test("API: change the mode per session (user token), logged on every change; invalid / bypass-like values and auto on a chat are refused; MCP session tokens cannot reach it", async () => {
  const t = await setup();
  try {
    const c = await t.api("POST", "/api/sessions", { cwd: t.proj, name: "m1" });
    assert.equal(c.status, 201); assert.equal(c.json.permission_mode, "accept_edits");
    const id = c.json.id;
    for (const bad of ["bypass", "bypassPermissions", "full_access", "dontAsk", "", 5, null]) {
      const r = await t.api("POST", `/api/sessions/${id}/mode`, { mode: bad });
      assert.equal(r.status, 400, String(bad));
    }
    assert.equal((await t.api("POST", `/api/sessions/${id}/mode`, { mode: "auto" })).status, 400); // chat has no parent to route to
    const r = await t.api("POST", `/api/sessions/${id}/mode`, { mode: "manual" });
    assert.equal(r.status, 200); assert.equal(r.json.permission_mode, "manual");
    assert.equal((await t.api("PATCH", `/api/sessions/${id}`, { permission_mode: "plan" })).json.permission_mode, "plan");
    assert.equal((await t.api("PATCH", `/api/sessions/${id}`, { permission_mode: "plan" })).status, 200); // no-op, no event
    assert.deepEqual(t.modeEvents(id).map((p) => [p.permission_mode.from, p.permission_mode.to, p.permission_mode.by]), [["accept_edits", "manual", "user"], ["manual", "plan", "user"]]);
    const created = await t.api("POST", "/api/sessions", { cwd: t.proj, name: "m2", permission_mode: "manual" });
    assert.equal(created.json.permission_mode, "manual");
    // the retired name `default` is accepted as an alias of accept_edits (create, PATCH and /mode), no error
    const legacy = await t.api("POST", "/api/sessions", { cwd: t.proj, name: "m4", permission_mode: "default" });
    assert.equal(legacy.status, 201); assert.equal(legacy.json.permission_mode, "accept_edits");
    assert.equal((await t.api("PATCH", `/api/sessions/${legacy.json.id}`, { permission_mode: "manual" })).json.permission_mode, "manual");
    assert.equal((await t.api("POST", `/api/sessions/${legacy.json.id}/mode`, { mode: "default" })).json.permission_mode, "accept_edits");
    assert.equal((await t.api("POST", "/api/sessions", { cwd: t.proj, name: "m5", permission_mode: "auto" })).status, 400); // a new top-level session has no parent
    assert.equal((await t.api("POST", "/api/sessions", { cwd: t.proj, name: "m3", permission_mode: "yolo" })).status, 400);
    // a session's MCP token is not accepted on /api, and no MCP tool changes modes
    const tok = (t.manager as any).mintToken(id);
    const bad = await fetch(`${t.base}/api/sessions/${id}/mode`, { method: "POST", headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" }, body: JSON.stringify({ mode: "accept_edits" }) });
    assert.equal(bad.status, 401);
    assert.equal(t.store.getSession(id)!.permission_mode, "plan");
    const { TOOLS } = await import("../src/mcp.ts");
    assert.ok(!Object.keys(TOOLS).some((n) => /mode|permission/i.test(n)));
  } finally { await t.close(); }
});

test("manual mode (fake claude): a read-only Bash command that accept_edits auto-allows asks the user; always-deny stays denied", async () => {
  const t = await setup();
  try {
    const w = t.manager.createSession({ cwd: t.proj, role: "worker", name: "w" });
    t.send(w.id, "BASH{git status --short}");
    await t.reply(w.id, /^bash: allowed$/);
    assert.equal(t.pending(w.id).length, 0);
    await t.manager.setPermissionMode(w.id, "manual");
    t.send(w.id, "BASH{git status --short}");
    const ap = await t.card(w.id);
    const a = ap.approvals.find((x: any) => x.sessionId === w.id);
    assert.equal(a.policy.tier, "ask_user"); assert.equal(a.policy.risk, "low"); assert.match(a.policy.reasons.join(), /manual mode/);
    t.manager.respondApproval(w.id, a.requestId, true);
    await t.reply(w.id, /^bash: allowed$/);
    // the manual flag reaches the CLI: --settings with ask rules (the real CLI otherwise approves read-only commands itself, m0-results P)
    const spawns = t.log(t.claudeLog).filter((l) => l.argv);
    assert.equal(spawns.length, 2); // restarted (resume) when manual was switched on while idle
    assert.ok(!spawns[0].argv.includes("--settings") && spawns[1].argv.includes("--resume"));
    assert.deepEqual(JSON.parse(spawns[1].argv[spawns[1].argv.indexOf("--settings") + 1]), { permissions: { ask: ["Bash", "Read", "Glob", "Grep", "Write", "Edit", "NotebookEdit"] } });
    t.send(w.id, "BASH{cat ~/.ssh/id_rsa}");
    await t.reply(w.id, /^bash: denied: Denied by Maestro policy/);
    assert.equal(t.pending(w.id).length, 0);
    // back to accept_edits: auto-allow returns
    await t.manager.setPermissionMode(w.id, "accept_edits");
    t.send(w.id, "BASH{git status --short}");
    await t.reply(w.id, /^bash: allowed$/);
    assert.equal(t.pending(w.id).length, 0);
  } finally { await t.close(); }
});

test("inheritance: children of a manual parent are manual, switching a parent to manual tightens existing descendants, loosening the parent never loosens children", async () => {
  const t = await setup();
  try {
    const boss = t.manager.createSession({ cwd: t.proj, name: "boss" });
    const call = (tool: string, args: unknown) => `MCPCALL:${tool} ${JSON.stringify(args)}`;
    const spawn = async (name: string) => {
      t.send(boss.id, call("spawn_subsession", { task: "hi", name, worktree: false }));
      const r = await t.reply(boss.id, new RegExp(`^mcp spawn_subsession: .*"name":"${name}"`));
      return JSON.parse(r.event.text.replace(/^mcp spawn_subsession: /, "")).session_id as string;
    };
    const w1 = await spawn("w1");
    assert.equal(t.store.getSession(w1)!.permission_mode, "accept_edits");
    await t.manager.setPermissionMode(boss.id, "manual");
    assert.equal(t.store.getSession(w1)!.permission_mode, "manual"); // tightened
    assert.ok(t.modeEvents(w1).some((p) => p.permission_mode.by.startsWith("inherited from boss")));
    const w2 = await spawn("w2");
    assert.equal(t.store.getSession(w2)!.permission_mode, "manual"); // new child of a manual parent
    await t.manager.setPermissionMode(boss.id, "accept_edits");
    assert.equal(t.store.getSession(w1)!.permission_mode, "manual"); // looser never propagates
    await t.manager.setPermissionMode(boss.id, "plan");
    assert.equal(t.store.getSession(w2)!.permission_mode, "manual");
    // a child can be set independently of its parent (user decision)
    await t.manager.setPermissionMode(w1, "accept_edits");
    assert.equal(t.store.getSession(w1)!.permission_mode, "accept_edits");
  } finally { await t.close(); }
});

test("auto mode (no env flag): a medium request of an auto worker goes to the chat parent, the decision is logged; accept_edits workers are refused by approve_request", async () => {
  const t = await setup({ parentApproveTimeoutMs: 60_000 });
  try {
    const boss = t.manager.createSession({ cwd: t.proj, name: "boss" });
    const call = (tool: string, args: unknown) => `MCPCALL:${tool} ${JSON.stringify(args)}`;
    t.send(boss.id, "MCPLIST");
    await t.reply(boss.id, /^tools: .*approve_request/); // present from the start
    t.send(boss.id, call("spawn_subsession", { task: "hi", name: "w1", worktree: false }));
    const r = await t.reply(boss.id, /^mcp spawn_subsession: .*"name":"w1"/);
    const wid = JSON.parse(r.event.text.replace(/^mcp spawn_subsession: /, "")).session_id as string;
    assert.equal(t.store.getSession(wid)!.permission_mode, "accept_edits");
    // accept_edits: medium request = user card, parent refuses to answer
    t.send(wid, "BASH{npm test}");
    let ap = await t.card(wid);
    let a = ap.approvals.find((x: any) => x.sessionId === wid);
    assert.equal(a.routing, undefined);
    t.send(boss.id, call("approve_request", { session_id: wid, request_id: a.requestId, allow: true }));
    await t.reply(boss.id, /^mcp approve_request: ERROR .*not in Auto mode/);
    t.manager.respondApproval(wid, a.requestId, false);
    await t.reply(wid, /^bash: denied/);
    // auto: routed to the parent
    await t.manager.setPermissionMode(wid, "auto");
    t.send(wid, "BASH{npm test}");
    ap = await t.card(wid);
    a = ap.approvals.find((x: any) => x.sessionId === wid);
    assert.equal(a.policy.tier, "ask_parent"); assert.equal(a.routing.state, "waiting");
    await t.reply(boss.id, /^echo: \[approval request from subsession w1\]/);
    t.send(boss.id, call("approve_request", { session_id: wid, request_id: a.requestId, allow: true }));
    await t.reply(boss.id, /^mcp approve_request: \{"recorded":true/);
    await t.reply(wid, /^bash: allowed$/);
    const resp = t.events(wid).filter((e) => e.kind === "approval_resp").at(-1)!;
    assert.equal(resp.trigger, "parent"); assert.equal(JSON.parse(resp.payload).decided_by.id, boss.id);
    // high risk is never routed in auto mode
    t.send(wid, "BASH{curl http://127.0.0.1:1}");
    ap = await t.card(wid);
    a = ap.approvals.find((x: any) => x.sessionId === wid && x.policy?.risk === "high");
    assert.equal(a.routing, undefined); assert.equal(a.policy.tier, "ask_user");
    t.manager.respondApproval(wid, a.requestId, false);
    // manual wins over auto: nothing is routed or auto-allowed
    await t.manager.setPermissionMode(wid, "manual");
    t.send(wid, "BASH{npm test}");
    ap = await t.card(wid);
    a = ap.approvals.find((x: any) => x.sessionId === wid && x.toolName === "Bash" && x.input.command === "npm test");
    assert.equal(a.routing, undefined);
  } finally { await t.close(); }
});

test("global MAESTRO_PARENT_APPROVE default: new workers start in auto, an explicit per-session mode wins", async () => {
  const t = await setup({ parentApprove: true });
  try {
    const boss = t.manager.createSession({ cwd: t.proj, name: "boss" });
    const w = t.manager.createSession({ cwd: t.proj, role: "worker", name: "w", parentSessionId: boss.id });
    assert.equal(w.permission_mode, "auto");
    assert.equal(boss.permission_mode, "accept_edits"); // a top-level session is never auto
    await assert.rejects(() => t.manager.setPermissionMode(boss.id, "auto"), /parent/);
    await t.manager.setPermissionMode(w.id, "accept_edits");
    assert.equal(t.store.getSession(w.id)!.permission_mode, "accept_edits");
    const w2 = t.manager.createSession({ cwd: t.proj, role: "worker", name: "w2", parentSessionId: boss.id, permissionMode: "manual" });
    assert.equal(w2.permission_mode, "manual");
    // a worker without a parent defaults to accept_edits even with the flag, and cannot be Auto
    const w3 = t.manager.createSession({ cwd: t.proj, role: "worker", name: "w3" });
    assert.equal(w3.permission_mode, "accept_edits");
    assert.throws(() => t.manager.createSession({ cwd: t.proj, role: "worker", name: "w4", permissionMode: "auto" }), /parent/);
  } finally { await t.close(); }
});

test("plan mode (fake claude): starts with --permission-mode plan; switching mid-session sends set_permission_mode; leaving plan returns to the last non-plan mode, also when the CLI leaves it (ExitPlanMode approved)", async () => {
  const t = await setup();
  try {
    const c = t.manager.createSession({ cwd: t.proj, name: "p1", permissionMode: "plan" });
    t.send(c.id, "SHOWMODE");
    await t.reply(c.id, /^mode: plan$/);
    assert.ok(t.log(t.claudeLog).some((l) => l.argv?.includes("--permission-mode") && l.argv[l.argv.indexOf("--permission-mode") + 1] === "plan"));
    await t.manager.setPermissionMode(c.id, "accept_edits"); // live: control request
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(t.log(t.claudeLog).filter((l) => l.control).map((l) => l.control), [{ subtype: "set_permission_mode", mode: "default" }]);
    t.send(c.id, "SHOWMODE");
    await t.reply(c.id, /^mode: default$/);
    await t.manager.setPermissionMode(c.id, "plan");
    t.send(c.id, "SHOWMODE");
    await t.reply(c.id, /^mode: plan$/);
    assert.equal(t.log(t.claudeLog).filter((l) => l.control).length, 2);
    // the CLI leaves plan itself when the user approves ExitPlanMode
    t.send(c.id, "EXITPLAN");
    const ap = await t.card(c.id);
    const a = ap.approvals.find((x: any) => x.sessionId === c.id);
    t.manager.respondApproval(c.id, a.requestId, true);
    await t.reply(c.id, /^exitplan: allow$/);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(t.store.getSession(c.id)!.permission_mode, "accept_edits"); // the mode before plan
    const last = t.modeEvents(c.id).at(-1)!;
    assert.deepEqual([last.permission_mode.from, last.permission_mode.to], ["plan", "accept_edits"]);
    assert.match(last.permission_mode.by, /^cli/);
    // plan entered from manual: the CLI leaving plan returns to manual (and the process restarts to get the ask rules)
    await t.manager.setPermissionMode(c.id, "manual");
    await t.manager.setPermissionMode(c.id, "plan");
    assert.equal(t.store.getSession(c.id)!.prev_permission_mode, "manual");
    await t.manager.setPermissionMode(c.id, "plan"); // no-op keeps it
    assert.equal(t.store.getSession(c.id)!.prev_permission_mode, "manual");
  } finally { await t.close(); }
});

test("plan mode (fake codex): turn/start carries the plan collaboration mode while plan is on, then an explicit default; plan item shown as the reply", async () => {
  const t = await setup();
  try {
    const c = t.manager.createSession({ cwd: t.proj, agent: "codex", name: "cp" });
    t.send(c.id, "one");
    await t.reply(c.id, /^echo: one$/);
    await t.manager.setPermissionMode(c.id, "plan");
    t.send(c.id, "two");
    await t.reply(c.id, /^1\. plan for: two$/);
    await t.reply(c.id, /^planned: two$/);
    await t.manager.setPermissionMode(c.id, "accept_edits");
    t.send(c.id, "three");
    await t.reply(c.id, /^echo: three$/);
    const turns = t.log(t.codexLog).filter((l) => l.method === "turn/start").map((l) => l.params);
    assert.equal(turns[0].collaborationMode, undefined);
    assert.deepEqual(turns[1].collaborationMode, { mode: "plan", settings: { model: "gpt-fake", developer_instructions: null } });
    assert.equal(turns[2].collaborationMode.mode, "default");
    const init = t.log(t.codexLog).find((l) => l.method === "initialize")!;
    assert.equal(init.params.capabilities.experimentalApi, true);
  } finally { await t.close(); }
});

test("effort: validated per agent, stored, logged; Claude gets --effort at (re)start and an idle process restarts on change; Codex sends effort on turn/start", async () => {
  const t = await setup();
  try {
    const c = await t.api("POST", "/api/sessions", { cwd: t.proj, name: "e1", effort: "low" });
    assert.equal(c.status, 201); assert.equal(c.json.effort, "low");
    assert.equal((await t.api("POST", "/api/sessions", { cwd: t.proj, name: "e2", effort: "ultra" })).status, 400); // not a Claude level
    const id = c.json.id;
    t.send(id, "hello");
    await t.reply(id, /^echo: hello$/);
    const spawns = () => t.log(t.claudeLog).filter((l) => l.argv);
    assert.deepEqual(spawns().at(-1).argv.slice(spawns().at(-1).argv.indexOf("--effort"), spawns().at(-1).argv.indexOf("--effort") + 2), ["--effort", "low"]);
    const r = await t.api("POST", `/api/sessions/${id}/effort`, { effort: "high" });
    assert.equal(r.status, 200); assert.equal(r.json.effort, "high");
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(t.store.getSession(id)!.status, "dormant"); // idle process stopped; next message resumes with the new flag
    t.send(id, "again");
    await t.reply(id, /^echo: again$/);
    const argv = spawns().at(-1).argv;
    assert.deepEqual(argv.slice(argv.indexOf("--effort"), argv.indexOf("--effort") + 2), ["--effort", "high"]);
    assert.ok(argv.includes("--resume"));
    assert.ok(t.events(id).some((e) => e.kind === "status" && JSON.parse(e.payload).effort?.to === "high"));
    // clearing it
    assert.equal((await t.api("POST", `/api/sessions/${id}/effort`, { effort: null })).json.effort, null);
    // codex: model list has per-model efforts; unsupported ones are refused; supported ones go on turn/start
    const cx = await t.api("POST", "/api/sessions", { cwd: t.proj, name: "cx", agent: "codex", effort: "low" });
    assert.equal(cx.status, 201);
    t.send(cx.json.id, "go");
    await t.reply(cx.json.id, /^echo: go$/);
    assert.equal(t.log(t.codexLog).filter((l) => l.method === "turn/start").at(-1).params.effort, "low");
    assert.equal((await t.api("POST", `/api/sessions/${cx.json.id}/effort`, { effort: "warp9" })).status, 400);
    const ml = await t.api("GET", "/api/models?agent=claude");
    assert.deepEqual(ml.json.efforts, CLAUDE_EFFORTS);
  } finally { await t.close(); }
});

test("policy: Maestro's own MCP tools are allowed (the CLI asks for them in plan mode), other MCP tools still ask, manual still asks", () => {
  assert.equal(decide(ctx({ mode: "plan" }), { tool: "mcp__maestro-ai__report_result", input: {} }).tier, "allow");
  assert.equal(decide(ctx(), { tool: "mcp__other__x", input: {} }).tier, "ask_user");
  assert.equal(decide(ctx({ mode: "manual" }), { tool: "mcp__maestro-ai__report_result", input: {} }).tier, "ask_user");
});

test("auto mode: only sessions with a live parent; losing the parent (archived) falls back to accept_edits with a status event at the next request", async () => {
  const t = await setup({ parentApproveTimeoutMs: 60_000 });
  try {
    const boss = t.manager.createSession({ cwd: t.proj, name: "boss" });
    const w = t.manager.createSession({ cwd: t.proj, role: "worker", name: "w", parentSessionId: boss.id, permissionMode: "auto" });
    assert.equal(w.permission_mode, "auto");
    // a sub-session of the Maestro may be Auto too
    const m = t.manager.createMaestro();
    const kid = t.manager.createSession({ cwd: t.proj, name: "kid", parentSessionId: m.id, permissionMode: "auto" });
    assert.equal(kid.permission_mode, "auto");
    // the parent goes away: the session stays archived with it, so simulate the orphan the way unarchiving a child alone could leave it
    t.store.updateSession(boss.id, { archived_at: new Date().toISOString() });
    t.send(w.id, "BASH{npm test}");
    const ap = await t.card(w.id);
    const a = ap.approvals.find((x: any) => x.sessionId === w.id);
    assert.equal(a.policy.tier, "ask_user"); assert.equal(a.routing, undefined);
    assert.equal(t.store.getSession(w.id)!.permission_mode, "accept_edits");
    const ev = t.modeEvents(w.id).at(-1)!;
    assert.deepEqual([ev.permission_mode.from, ev.permission_mode.to], ["auto", "accept_edits"]);
    assert.match(ev.permission_mode.by, /parent/);
    await assert.rejects(() => t.manager.setPermissionMode(w.id, "auto"), /parent/);
  } finally { await t.close(); }
});
