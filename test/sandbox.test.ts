// Claude Bash sandbox (MAESTRO_CLAUDE_SANDBOX, default off; m0-results Q): settings, wiring, and what still reaches the policy.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../src/db.ts";
import { SessionManager } from "../src/session-manager.ts";
import { createAdapterRegistry } from "../src/agents/registry.ts";
import { loadConfig } from "../src/config.ts";
import { buildClaudeArgs, claudeSettings, sandboxDenyRead, sandboxSettings, SANDBOX_DENY_READ_DEFAULT } from "../src/claude-runner.ts";
import { decide, type PolicyContext } from "../src/policy.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(here, "fake-claude.mjs");
const FAKE_CODEX = path.join(here, "fake-codex.mjs");

const settingsOf = (args: string[]) => { const i = args.indexOf("--settings"); return i < 0 ? null : JSON.parse(args[i + 1]); };

test("sandbox settings: failIfUnavailable, escapes off, no excludedCommands; one merged --settings with manual; none when off", () => {
  const sb = { autoAllow: true, denyRead: sandboxDenyRead("/data", ["~/secrets"]) };
  const s = settingsOf(buildClaudeArgs({ profile: "worker", sandbox: sb }))!;
  assert.equal(s.sandbox.enabled, true);
  assert.equal(s.sandbox.failIfUnavailable, true); // never a silent unsandboxed fallback (Q.5)
  assert.equal(s.sandbox.allowUnsandboxedCommands, false); // dangerouslyDisableSandbox is ignored (Q.3)
  assert.equal(s.sandbox.autoAllowBashIfSandboxed, true);
  assert.ok(!("excludedCommands" in s.sandbox) && !("allowWrite" in s.sandbox.filesystem));
  for (const p of ["~/.ssh", "~/.claude", "~/.codex", "~/.maestro-ai", "/data", "~/secrets"]) assert.ok(s.sandbox.filesystem.denyRead.includes(p), p);
  assert.equal(new Set(s.sandbox.filesystem.denyRead).size, s.sandbox.filesystem.denyRead.length);
  assert.ok(!("allowRead" in s.sandbox.filesystem));
  assert.deepEqual(sandboxSettings({ autoAllow: false, denyRead: ["~/"], allowRead: ["/opt/node"] }).filesystem, { denyRead: ["~/"], allowRead: ["/opt/node"] });
  // manual + sandbox: ONE --settings carrying both (a second flag would not merge)
  const a = buildClaudeArgs({ profile: "worker", manual: true, sandbox: { ...sb, autoAllow: false } });
  assert.equal(a.filter((x) => x === "--settings").length, 1);
  const m = settingsOf(a)!;
  assert.ok(m.permissions.ask.includes("Bash") && m.sandbox.autoAllowBashIfSandboxed === false);
  // off: identical to before
  assert.equal(settingsOf(buildClaudeArgs({ profile: "worker" })), null);
  assert.deepEqual(settingsOf(buildClaudeArgs({ profile: "worker", manual: true })), { permissions: { ask: ["Bash", "Read", "Glob", "Grep", "Write", "Edit", "NotebookEdit"] } });
  assert.equal(claudeSettings({}), null);
  assert.ok(SANDBOX_DENY_READ_DEFAULT.length > 5);
});

test("config: MAESTRO_CLAUDE_SANDBOX defaults to off; the read lists are comma separated", () => {
  assert.deepEqual(loadConfig({}).claudeSandbox, { enabled: false, denyRead: [], allowRead: [] });
  assert.equal(loadConfig({ MAESTRO_CLAUDE_SANDBOX: "1" }).claudeSandbox.enabled, true);
  assert.equal(loadConfig({ MAESTRO_CLAUDE_SANDBOX: "0" }).claudeSandbox.enabled, false);
  const c = loadConfig({ MAESTRO_CLAUDE_SANDBOX: "true", MAESTRO_CLAUDE_SANDBOX_DENY_READ: "~/a, ~/b ,", MAESTRO_CLAUDE_SANDBOX_ALLOW_READ: "/x" }).claudeSandbox;
  assert.deepEqual([c.denyRead, c.allowRead], [["~/a", "~/b"], ["/x"]]);
});

const ctx = (o: Partial<PolicyContext> = {}): PolicyContext => ({ role: "worker", profile: "worker", agent: "claude", cwd: "/p/wt", projectDir: "/p", home: "/nohome", dataDir: "/nodata", ...o });

test("policy: a Bash request that leaves the sandbox is never auto-allowed; deny stays deny; network hosts ask", () => {
  const plain = decide(ctx(), { tool: "Bash", input: { command: "git status --short" } });
  assert.equal(plain.tier, "allow");
  for (const req of [
    { tool: "Bash", input: { command: "git status --short", dangerouslyDisableSandbox: true } },
    { tool: "Bash", input: { command: "git status --short" }, decisionReasonType: "sandboxOverride" },
  ]) {
    const d = decide(ctx(), req);
    assert.equal(d.tier, "ask_user"); assert.equal(d.risk, "high"); assert.ok(d.reasons[0].includes("OUTSIDE Claude's sandbox"));
    assert.equal(d.offerRule, undefined);
  }
  const rule = { id: "r1", kind: "bash_exact" as const, pattern: "npm test", note: "", created_at: "" } as any;
  const withRule = decide(ctx({ rules: [rule] }), { tool: "Bash", input: { command: "npm test", dangerouslyDisableSandbox: true } });
  assert.equal(withRule.tier, "ask_user"); assert.equal(withRule.risk, "high"); assert.equal(withRule.rule, undefined); // a project rule does not cover an escape
  const denied = decide(ctx({ home: "/home/u" }), { tool: "Bash", input: { command: "cat /home/u/.ssh/id_rsa", dangerouslyDisableSandbox: true } });
  assert.equal(denied.tier, "deny");
  const net = decide(ctx(), { tool: "SandboxNetworkAccess", input: { host: "registry.npmjs.org" } });
  assert.deepEqual([net.tier, net.risk, net.summary], ["ask_user", "medium", "Network: registry.npmjs.org"]);
  for (const h of ["127.0.0.1", "localhost", "10.0.0.5", "nas.local", "db.internal", "", "[::1]"]) {
    const n = decide(ctx(), { tool: "SandboxNetworkAccess", input: { host: h } });
    assert.equal(n.tier, "ask_user"); assert.equal(n.risk, "high", h);
  }
  assert.equal(decide(ctx({ workerRole: "reviewer" }), { tool: "SandboxNetworkAccess", input: { host: "example.com" } }).tier, "deny");
  assert.equal(decide(ctx({ profile: "chat", role: "chat" as any }), { tool: "SandboxNetworkAccess", input: { host: "example.com" } }).tier, "ask_user");
});

async function setup(sandbox: boolean) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "maestro-sb-")));
  const proj = path.join(root, "proj"), dataDir = path.join(root, "data");
  fs.mkdirSync(proj);
  const claudeLog = path.join(root, "claude.log");
  const baseEnv = { ...process.env, FAKE_CLAUDE_LOG: claudeLog, MAESTRO_CHILD_ENV_PASSTHROUGH: "FAKE_CLAUDE_LOG", CODEX_HOME: path.join(root, "chome") };
  fs.mkdirSync(baseEnv.CODEX_HOME);
  const store = new Store(path.join(dataDir, "t.db"));
  const manager = new SessionManager({ store, dataDir, claudeBin: FAKE, baseEnv, home: path.join(root, "home"),
    adapters: createAdapterRegistry({ dataDir, claudeBin: FAKE, codexBin: FAKE_CODEX, baseEnv, codexPackageDir: path.join(root, "pkg"), claudeSandbox: { enabled: sandbox } }) });
  const msgs: any[] = [];
  const waiters: [(m: any) => boolean, (m: any) => void][] = [];
  manager.on("live", (m: any) => { msgs.push(m); for (const w of [...waiters]) if (w[0](m)) { waiters.splice(waiters.indexOf(w), 1); w[1](m); } });
  const next = (pred: (m: any) => boolean, ms = 8000) => { const hit = msgs.find(pred); return hit ? Promise.resolve(hit) : new Promise<any>((res, rej) => { const t = setTimeout(() => rej(new Error("timeout")), ms); waiters.push([pred, (m) => { clearTimeout(t); res(m); }]); }); };
  const reply = (id: string, re: RegExp) => next((m) => m.kind === "event" && m.event.session_id === id && m.event.kind === "assistant_msg" && re.test(m.event.text ?? ""));
  const spawns = () => (fs.existsSync(claudeLog) ? fs.readFileSync(claudeLog, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((l) => l.argv) : []);
  const card = async (id: string) => { for (let i = 0; i < 100; i++) { const a = manager.listApprovals().find((x) => x.sessionId === id); if (a) return a; await new Promise((r) => setTimeout(r, 50)); } throw new Error("no card"); };
  const close = async () => { await manager.shutdown(); store.close(); };
  return { manager, store, proj, reply, spawns, card, close };
}

const toolsArg = (s: any) => s.argv[s.argv.indexOf("--tools") + 1] as string;

test("adapter wiring (fake claude): flag on -> worker sessions get the sandbox settings, chat does not; reviewer / manual keep their Bash cards; flag off -> unchanged", async () => {
  for (const on of [true, false]) {
    const t = await setup(on);
    try {
      const chat = t.manager.createSession({ cwd: t.proj, name: "chat" });
      t.manager.sendMessage(chat.id, "hello");
      await t.reply(chat.id, /^echo: hello$/);
      const w = t.manager.createSession({ cwd: t.proj, role: "worker", name: "w" });
      t.manager.sendMessage(w.id, "hello");
      await t.reply(w.id, /^echo: hello$/);
      const rv = t.manager.createSession({ cwd: t.proj, role: "worker", name: "rv", workerRole: "reviewer" } as any);
      t.manager.sendMessage(rv.id, "hello");
      await t.reply(rv.id, /^echo: hello$/);
      const mn = t.manager.createSession({ cwd: t.proj, role: "worker", name: "mn", permissionMode: "manual" } as any);
      t.manager.sendMessage(mn.id, "hello");
      await t.reply(mn.id, /^echo: hello$/);
      const byTools = (pred: (s: any) => boolean) => t.spawns().filter(pred).map((s) => settingsOf(s.argv));
      const chats = byTools((s) => toolsArg(s) === "");
      const workers = byTools((s) => toolsArg(s).includes("Agent"));
      const reviewers = byTools((s) => toolsArg(s) === "Read,Glob,Grep,Bash,TaskCreate,TaskUpdate,TaskList,TaskGet");
      assert.equal(chats.length, 1); assert.equal(chats[0], null); // chat has no Bash: never sandboxed
      assert.equal(workers.length, 2); assert.equal(reviewers.length, 1);
      if (!on) { assert.ok([...workers, ...reviewers].every((x) => x === null || !x.sandbox)); continue; }
      const plainWorker = workers.find((x) => x && !x.permissions)!;
      assert.equal(plainWorker.sandbox.failIfUnavailable, true);
      assert.equal(plainWorker.sandbox.autoAllowBashIfSandboxed, true);
      assert.equal(plainWorker.sandbox.allowUnsandboxedCommands, false);
      assert.ok(plainWorker.sandbox.filesystem.denyRead.includes(path.join(path.dirname(t.proj), "data")));
      const manual = workers.find((x) => x && x.permissions)!;
      assert.equal(manual.sandbox.autoAllowBashIfSandboxed, false); assert.ok(manual.permissions.ask.includes("Bash"));
      assert.equal(reviewers[0]!.sandbox.enabled, true); assert.equal(reviewers[0]!.sandbox.autoAllowBashIfSandboxed, false);
    } finally { await t.close(); }
  }
});

test("flag on (fake claude): an escape from the sandbox and a network host reach the user as cards; read-only Bash still auto-allowed; reviewer network denied", async () => {
  const t = await setup(true);
  try {
    const w = t.manager.createSession({ cwd: t.proj, role: "worker", name: "w" });
    t.manager.sendMessage(w.id, "BASHESC{git status --short}");
    const a = await t.card(w.id);
    assert.equal(a.toolName, "Bash"); assert.equal(a.policy!.risk, "high"); assert.equal(a.policy!.tier, "ask_user");
    t.manager.respondApproval(w.id, a.requestId, false);
    await t.reply(w.id, /^bash: denied/);
    t.manager.sendMessage(w.id, "NET{registry.npmjs.org}");
    const n = await t.card(w.id);
    assert.equal(n.toolName, "SandboxNetworkAccess"); assert.equal(n.policy!.summary, "Network: registry.npmjs.org"); assert.equal(n.policy!.risk, "medium");
    t.manager.respondApproval(w.id, n.requestId, true);
    await t.reply(w.id, /^net: allowed$/);
    t.manager.sendMessage(w.id, "BASH{git status --short}");
    await t.reply(w.id, /^bash: allowed$/);
    assert.equal(t.manager.listApprovals().filter((x) => x.sessionId === w.id).length, 0);
    const rv = t.manager.createSession({ cwd: t.proj, role: "worker", name: "rv", workerRole: "reviewer" } as any);
    t.manager.sendMessage(rv.id, "NET{example.com}");
    await t.reply(rv.id, /^net: denied: Denied by Maestro policy: reviewer role: no network/);
  } finally { await t.close(); }
});
