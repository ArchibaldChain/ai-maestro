import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store, WORKER_ROLES } from "../src/db.ts";
import { instructionsFor, SessionManager, type LiveMessage } from "../src/session-manager.ts";
import { createHandler } from "../src/server.ts";
import { buildClaudeArgs, claudeTools, WORKER_ROLE_TOOLS } from "../src/claude-runner.ts";
import { createAdapterRegistry } from "../src/agents/registry.ts";
import { codexThreadSettings } from "../src/agents/codex.ts";
import { decide, type PolicyContext } from "../src/policy.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(here, "fake-claude.mjs");
const FAKE_CODEX = path.join(here, "fake-codex.mjs");

test("tool sets per worker_role (Claude --tools)", () => {
  const tools = (r?: any) => buildClaudeArgs({ profile: "worker", workerRole: r }).at(-1)!.split(",");
  assert.deepEqual(tools(), ["Read", "Edit", "Write", "Bash", "Glob", "Grep", "TaskCreate", "TaskUpdate", "TaskList", "TaskGet", "Agent"]);
  assert.deepEqual(tools("worker"), tools());
  for (const r of ["reviewer", "tester"]) {
    const t = tools(r);
    assert.deepEqual(t, ["Read", "Glob", "Grep", "Bash", "TaskCreate", "TaskUpdate", "TaskList", "TaskGet"]);
    assert.ok(!t.includes("Write") && !t.includes("Edit") && !t.includes("Agent"));
  }
  assert.deepEqual(claudeTools("dev", "reviewer"), ["Read", "Edit", "Write", "Bash"]); // role only matters for workers
  assert.deepEqual(claudeTools("chat"), []);
  assert.deepEqual(Object.keys(WORKER_ROLE_TOOLS), WORKER_ROLES);
});

const ctx = (o: Partial<PolicyContext> = {}): PolicyContext => ({ role: "worker", workerRole: "worker", profile: "worker", agent: "claude", cwd: "/p", projectDir: "/p",
  home: "/nohome", dataDir: "/nodata", ...o });

test("policy by worker_role: reviewer read-only (Bash allowlist only), tester no file writes, worker unchanged, never routed to the parent", () => {
  const bash = (c: string, o: Partial<PolicyContext> = {}) => decide(ctx(o), { tool: "Bash", input: { command: c } });
  // reviewer
  assert.equal(bash("git diff main..maestro/x", { workerRole: "reviewer" }).tier, "allow");
  assert.equal(bash("grep -n foo src/a.ts", { workerRole: "reviewer" }).tier, "allow");
  for (const c of ["npm test", "echo hi > x", "node script.js", "curl http://x", "git commit -m x"]) {
    const d = bash(c, { workerRole: "reviewer" });
    assert.equal(d.tier, "deny", c); assert.match(d.reasons[0], /^reviewer role/, c);
  }
  assert.equal(bash("npm test", { workerRole: "reviewer", parentApprove: true, mode: "auto" }).tier, "deny"); // not routed either
  assert.equal(decide(ctx({ workerRole: "reviewer" }), { tool: "Write", input: { file_path: "/p/a.txt" } }).tier, "deny");
  assert.equal(decide(ctx({ workerRole: "reviewer" }), { tool: "Read", input: { file_path: "/p/a.txt" } }).tier, "allow");
  assert.equal(decide(ctx({ workerRole: "reviewer" }), { tool: "Read", input: { file_path: "/etc/hosts" } }).tier, "ask_user"); // outside: still a card
  // tester: Bash as for a worker (cards), file tools denied
  assert.equal(bash("npm test", { workerRole: "tester" }).tier, "ask_user");
  assert.equal(bash("git status", { workerRole: "tester" }).tier, "allow");
  assert.equal(decide(ctx({ workerRole: "tester" }), { tool: "Edit", input: { file_path: "/p/a.txt" } }).tier, "deny");
  assert.equal(bash("npm test", { workerRole: "tester", parentApprove: true, mode: "auto" }).tier, "ask_parent"); // tester commands may go to the parent
  // plain worker (and a missing role) unchanged
  assert.equal(bash("npm test").tier, "ask_user");
  assert.equal(bash("npm test", { workerRole: undefined }).tier, "ask_user");
  assert.equal(decide(ctx(), { tool: "Write", input: { file_path: "/p/a.txt" } }).tier, "allow");
  // Codex: reviewer cannot escalate or change files; tester cannot change files
  const cx = (tool: string, input: any, wr: string) => decide(ctx({ agent: "codex", workerRole: wr }), { tool, input });
  assert.equal(cx("command", { command: ["/usr/bin/zsh", "-lc", "git diff"] }, "reviewer").tier, "deny");
  assert.equal(cx("file_change", { changes: [{ path: "/p/a.txt" }] }, "reviewer").tier, "deny");
  assert.equal(cx("permissions", {}, "reviewer").tier, "deny");
  assert.equal(cx("file_change", { changes: [{ path: "/p/a.txt" }] }, "tester").tier, "deny");
  assert.equal(cx("command", { command: ["/usr/bin/zsh", "-lc", "npm test"] }, "tester").tier, "ask_user");
  assert.equal(cx("file_change", { changes: [{ path: "/p/a.txt" }] }, "worker").tier, "allow");
});

test("codex: reviewer thread sandbox is read-only, others workspace-write", () => {
  const rv = codexThreadSettings({ profile: "worker", cwd: "/p", workerRole: "reviewer" }) as any;
  assert.equal(rv.sandbox, "read-only"); assert.equal(rv.approvalPolicy, "on-request"); // read-only commands run without asking
  assert.equal((codexThreadSettings({ profile: "worker", cwd: "/p", workerRole: "tester" }) as any).approvalPolicy, "untrusted");
  assert.equal((codexThreadSettings({ profile: "worker", cwd: "/p", workerRole: "tester" }) as any).sandbox, "workspace-write");
  assert.equal((codexThreadSettings({ profile: "worker", cwd: "/p" }) as any).sandbox, "workspace-write");
});

test("instructions mention the role and stay within the 2K limit", () => {
  for (const wr of ["worker", "reviewer", "tester"] as const) {
    const txt = instructionsFor({ name: "n".repeat(40), agent: "claude", role: "worker", cwd: "/very/long/" + "d".repeat(200), branch: "maestro/" + "b".repeat(40), worker_role: wr }, "worker", true, "p".repeat(40));
    assert.ok(txt.length <= 2000, `${wr}: ${txt.length}`);
    assert.equal(/worker role is reviewer/.test(txt), wr === "reviewer");
    assert.equal(/worker role is tester/.test(txt), wr === "tester");
  }
});

async function setup() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "maestro-wr-")));
  const proj = path.join(root, "proj"), dataDir = path.join(root, "data");
  fs.mkdirSync(proj);
  const store = new Store(path.join(dataDir, "t.db"));
  let handler: http.RequestListener = () => {};
  const srv = http.createServer((q, r) => handler(q, r));
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(srv.address() as any).port}`;
  const claudeLog = path.join(root, "claude.log"), codexLog = path.join(root, "codex.log");
  const baseEnv = { ...process.env, FAKE_CLAUDE_LOG: claudeLog, FAKE_CODEX_LOG: codexLog, FAKE_CODEX_STATE: path.join(root, "cx.json"),
    MAESTRO_CHILD_ENV_PASSTHROUGH: "FAKE_CLAUDE_LOG,FAKE_CODEX_LOG,FAKE_CODEX_STATE", CODEX_HOME: path.join(root, "chome") };
  fs.mkdirSync(baseEnv.CODEX_HOME);
  const manager = new SessionManager({ store, dataDir, claudeBin: FAKE, baseEnv, mcpUrl: `${base}/mcp`, home: path.join(root, "home"),
    adapters: createAdapterRegistry({ dataDir, claudeBin: FAKE, codexBin: FAKE_CODEX, baseEnv, codexPackageDir: path.join(root, "pkg") }) });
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
  const close = async () => { await manager.shutdown(); srv.closeAllConnections(); srv.close(); store.close(); };
  const spawns = () => (fs.existsSync(claudeLog) ? fs.readFileSync(claudeLog, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((l) => l.argv) : []);
  const call = (tool: string, args: unknown) => `MCPCALL:${tool} ${JSON.stringify(args)}`;
  return { store, manager, proj, base, next, reply, close, spawns, call, codexLog, msgs };
}

test("spawn_subsession worker_role end to end (fake claude): stored, tool sets, policy, view, list_children", async () => {
  const t = await setup();
  try {
    const boss = t.manager.createSession({ cwd: t.proj, name: "boss" });
    const spawn = async (name: string, role: string | undefined, task: string) => {
      t.manager.sendMessage(boss.id, t.call("spawn_subsession", { task, name, worktree: false, ...(role ? { worker_role: role } : {}) }));
      const r = await t.reply(boss.id, new RegExp(`^mcp spawn_subsession: .*"name":"${name}"`));
      return JSON.parse(r.event.text.replace(/^mcp spawn_subsession: /, ""));
    };
    const w = await spawn("wk", undefined, "hello");
    const rv = await spawn("rv", "reviewer", "BASH{git status --short}");
    assert.equal(w.worker_role, "worker"); assert.equal(rv.worker_role, "reviewer");
    assert.equal(t.store.getSession(w.session_id)!.worker_role, "worker");
    assert.equal(t.store.getSession(rv.session_id)!.worker_role, "reviewer");
    assert.equal(t.store.getSession(boss.id)!.worker_role, null);
    // --tools of each child process (the fake echoes them in init; the argv log has them too)
    await t.reply(rv.session_id, /^bash: allowed$/); // read-only command: auto-allowed
    await t.reply(w.session_id, /^echo: hello$/);
    const argvTools = t.spawns().map((s) => s.argv[s.argv.indexOf("--tools") + 1]);
    assert.ok(argvTools.includes("Read,Edit,Write,Bash,Glob,Grep,TaskCreate,TaskUpdate,TaskList,TaskGet,Agent"));
    assert.ok(argvTools.includes("Read,Glob,Grep,Bash,TaskCreate,TaskUpdate,TaskList,TaskGet"));
    // reviewer: other Bash is denied without a card; writes too
    t.manager.sendMessage(rv.session_id, "BASH{npm test}");
    await t.reply(rv.session_id, /^bash: denied: Denied by Maestro policy: reviewer role: Bash is limited to the read-only allowlist/);
    assert.equal(t.manager.listApprovals().filter((a) => a.sessionId === rv.session_id).length, 0);
    t.manager.sendMessage(rv.session_id, "WRITE");
    await t.reply(rv.session_id, /^done: denied$/);
    const resp = t.store.eventsAfter(0, rv.session_id).filter((e) => e.kind === "approval_resp").map((e) => JSON.parse(e.payload));
    assert.ok(resp.every((p) => p.auto) && resp.at(-1).tier === "deny");
    // a plain worker still writes inside its cwd without a card
    t.manager.sendMessage(w.session_id, "WRITE");
    await t.reply(w.session_id, /^done: allowed$/);
    // views
    const h = { authorization: "Bearer tok" };
    const view = await (await fetch(`${t.base}/api/sessions/${rv.session_id}`, { headers: h })).json();
    assert.equal(view.worker_role, "reviewer"); assert.equal(view.toolset.worker_role, "reviewer");
    assert.deepEqual(view.toolset.configured_tools, ["Read", "Glob", "Grep", "Bash", "TaskCreate", "TaskUpdate", "TaskList", "TaskGet"]);
    assert.match(view.toolset.notes, /reviewer: read-only/);
    const st = await (await fetch(`${t.base}/api/state`, { headers: h })).json();
    assert.equal(st.sessions.find((s: any) => s.id === rv.session_id).worker_role, "reviewer");
    assert.equal(st.sessions.find((s: any) => s.id === boss.id).toolset.worker_role, null);
    // list_children: role shown only when not the default
    t.manager.sendMessage(boss.id, t.call("list_children", {}));
    const lc = JSON.parse((await t.reply(boss.id, /^mcp list_children: /)).event.text.replace(/^mcp list_children: /, ""));
    assert.equal(lc.children.find((c: any) => c.name === "rv").worker_role, "reviewer");
    assert.equal(lc.children.find((c: any) => c.name === "wk").worker_role, undefined);
    // invalid role
    t.manager.sendMessage(boss.id, t.call("spawn_subsession", { task: "x", worker_role: "root" }));
    await t.reply(boss.id, /^mcp spawn_subsession: ERROR Error: invalid worker_role 'root'/);
    // spawned event carries the role for the UI
    assert.equal(t.store.eventsAfter(0, boss.id).filter((e) => e.kind === "status").map((e) => JSON.parse(e.payload).spawned).filter(Boolean).find((x: any) => x.name === "rv").worker_role, "reviewer");
  } finally { await t.close(); }
});

test("codex worker_role (fake codex): reviewer thread is read-only and escalations are denied without a card; tester file changes are denied", async () => {
  const t = await setup();
  try {
    const rv = t.manager.createSession({ cwd: t.proj, agent: "codex", role: "worker", name: "crv", workerRole: "reviewer" });
    const te = t.manager.createSession({ cwd: t.proj, agent: "codex", role: "worker", name: "cte", workerRole: "tester" });
    const wk = t.manager.createSession({ cwd: t.proj, agent: "codex", role: "worker", name: "cwk" });
    t.manager.sendMessage(rv.id, "CMD please");
    await t.reply(rv.id, /^cmd: declined$/);
    t.manager.sendMessage(rv.id, "PATCH");
    await t.reply(rv.id, /^patch: declined$/);
    t.manager.sendMessage(te.id, "PATCH");
    await t.reply(te.id, /^patch: declined$/);
    t.manager.sendMessage(wk.id, "PATCH");
    await t.reply(wk.id, /^patch: accepted$/);
    assert.equal(t.manager.listApprovals().length, 0);
    const starts = fs.readFileSync(t.codexLog, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((c) => /thread\/start/.test(JSON.stringify(c)));
    const sandboxes = starts.map((c) => JSON.stringify(c).match(/"sandbox":"([a-z-]+)"/)?.[1]);
    assert.deepEqual(sandboxes.sort(), ["read-only", "workspace-write", "workspace-write"]);
    const denied = t.store.eventsAfter(0, rv.id).filter((e) => e.kind === "approval_resp").map((e) => JSON.parse(e.payload));
    assert.ok(denied.length === 2 && denied.every((p) => p.auto && p.tier === "deny" && /^reviewer role/.test(p.reasons[0])));
    assert.equal(t.manager.toolInfo(t.store.getSession(rv.id)!).worker_role, "reviewer");
  } finally { await t.close(); }
});
