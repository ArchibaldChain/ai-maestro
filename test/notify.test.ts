import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store, type SessionRow } from "../src/db.ts";
import { Notifier } from "../src/notify.ts";
import { loadSlack, safeText } from "../src/slack.ts";
import { loadConfig } from "../src/config.ts";
import { SessionManager } from "../src/session-manager.ts";
import { createHandler } from "../src/server.ts";
import { createAdapterRegistry } from "../src/agents/registry.ts";
import { McpTools, MAESTRO_TOOLS, CHAT_TOOLS, WORKER_TOOLS, MAX_RESULT, TOOLS } from "../src/mcp.ts";
import { denyRoots } from "../src/policy.ts";
import { SANDBOX_DENY_READ_DEFAULT } from "../src/claude-runner.ts";
import { startFakeSlack } from "../scripts/slack-fake-server.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(here, "fake-claude.mjs");
const TOKEN = "xoxb-test-0000000000-secrettoken";
const URL_BASE = "http://100.64.0.9:7777";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function tmp(p: string) { return fs.mkdtempSync(path.join(os.tmpdir(), p)); }

async function setup(over: Record<string, unknown> = {}, o: { webhook?: boolean } = {}) {
  const fake = await startFakeSlack();
  const dir = tmp("maestro-notify-");
  const tokenFile = path.join(dir, "slack-token"), webhookFile = path.join(dir, "slack-webhook");
  if (o.webhook) fs.writeFileSync(webhookFile, fake.hookUrl + "\n", { mode: 0o600 });
  else fs.writeFileSync(tokenFile, TOKEN + "\n", { mode: 0o600 });
  const cred = loadSlack({ channel: "C0TEST", tokenFile, webhookFile, apiBase: fake.apiBase });
  assert.ok(cred.transport, cred.status);
  const store = new Store(":memory:");
  let approvals: any[] = [];
  const source: any = Object.assign(new EventEmitter(), { listApprovals: () => approvals, quota: {} });
  const logs: string[] = [];
  const notifier = new Notifier({ store, source, transport: cred.transport, status: cred.status, coalesceMs: 25, retryBaseMs: 10, windowMs: 400, maxPerMinute: 100,
    publicUrl: URL_BASE, log: (m: string) => logs.push(m), ...over } as any);
  const mk = (name: string, p: { project?: string; agent?: string; role?: string } = {}) => {
    const proj = p.project ?? "proj";
    const s = store.createSession({ cwd: path.join(dir, proj), name, devMode: false, agent: (p.agent ?? "claude") as any, role: (p.role ?? "chat") as any });
    return s;
  };
  const setApprovals = (list: any[]) => { approvals = list; source.emit("live", { kind: "approvals", approvals }); };
  const approval = (s: SessionRow, rid: string, over: any = {}) => ({ sessionId: s.id, requestId: rid, toolName: "Bash", input: { command: "rm -rf /home/x/secret && echo <!channel> https://evil.example/x" }, ts: new Date().toISOString(), agent: "claude",
    policy: { tier: "ask_user", risk: "high", reasons: ["outside the project"], kind: "command", summary: "Runs: rm -rf", command: "rm -rf /home/x/secret && echo <!channel> https://evil.example/x" }, ...over });
  let seq = 100;
  const report = (s: SessionRow, status: string, summary: string) => source.emit("live", { kind: "event", event: { seq: ++seq, session_id: s.id, ts: new Date().toISOString(), kind: "status", trigger: "tool:report_result",
    parent_tool_use_id: null, agent_id: null, payload: JSON.stringify({ report: { status, summary, files_changed: [] } }), text: null } });
  const close = async () => { notifier.dispose(); await fake.close(); store.close(); fs.rmSync(dir, { recursive: true, force: true }); };
  return { fake, dir, tokenFile, webhookFile, store, source, notifier, logs, mk, setApprovals, approval, report, close, emit: (m: any) => source.emit("live", m) };
}

test("ok flow: parent message, summary only (no command), link; later events reply in the thread; thread_ts stored", async () => {
  const t = await setup();
  try {
    const s = t.mk("fixer");
    t.setApprovals([t.approval(s, "r1")]);
    await t.notifier.idle();
    assert.equal(t.fake.messages.length, 1);
    const m1 = t.fake.messages[0];
    assert.equal(m1.channel, "C0TEST");
    assert.equal(m1.thread_ts, undefined);
    assert.match(m1.text, /\*Approval needed\* · \*fixer\* \(proj · claude\)/);
    assert.match(m1.text, /Risk: high · shell command, outside the project|Risk: high · shell command/);
    assert.ok(m1.text.includes(`<${URL_BASE}/#s=${s.id}|Open in Maestro>`));
    for (const bad of ["rm -rf", "secret", "evil", "<!channel>", TOKEN]) assert.ok(!m1.text.includes(bad), bad);
    assert.equal((m1.raw as any).unfurl_links, false);
    assert.equal(t.store.notifyThread(s.id)?.thread_ts, m1.ts);

    t.report(s, "done", "All finished fine");
    await t.notifier.idle();
    assert.equal(t.fake.messages.length, 2);
    assert.equal(t.fake.messages[1].thread_ts, m1.ts);
    assert.match(t.fake.messages[1].text, /\*Finished\*/);
    assert.match(t.fake.messages[1].text, /Report: All finished fine/);
    // another session = another thread
    const s2 = t.mk("other");
    t.report(s2, "failed", "tests red");
    await t.notifier.idle();
    assert.equal(t.fake.messages[2].thread_ts, undefined);
    assert.match(t.fake.messages[2].text, /\*Failed\*/);
    assert.ok(t.store.notifyThread(s2.id)!.thread_ts !== m1.ts);
    // questions broadcast to the channel, reports do not
    t.setApprovals([{ sessionId: s.id, requestId: "q1", toolName: "ask_user", input: {}, ts: "", question: { items: [{ id: "0", text: "Ship it? " + "x".repeat(400) }] } }]);
    await t.notifier.idle();
    const q = t.fake.messages[3];
    assert.equal(q.thread_ts, m1.ts); assert.equal(q.reply_broadcast, true);
    assert.match(q.text, /\*Question for you\*/);
    assert.ok(q.text.length < 450);
    assert.equal(t.fake.messages[1].reply_broadcast, undefined);
    assert.ok(!t.logs.join("\n").includes(TOKEN));
  } finally { await t.close(); }
});

test("dedupe: the same request id / report event posts once; a burst for one session is one message", async () => {
  const t = await setup();
  try {
    const s = t.mk("d");
    const a = t.approval(s, "r1");
    t.setApprovals([a]); t.setApprovals([a]); t.setApprovals([a, t.approval(s, "r2")]);
    await t.notifier.idle();
    assert.equal(t.fake.messages.length, 1); // r1 and r2 arrived within the coalescing window: one message, two lines
    assert.match(t.fake.messages[0].text, /\*2 updates\*/);
    t.setApprovals([a, t.approval(s, "r2")]);
    await t.notifier.idle();
    assert.equal(t.fake.messages.length, 1);
    const ev = { seq: 5000, session_id: s.id, ts: "", kind: "status", trigger: "tool:report_result", parent_tool_use_id: null, agent_id: null, payload: JSON.stringify({ report: { status: "done", summary: "x", files_changed: [] } }), text: null };
    t.emit({ kind: "event", event: ev }); t.emit({ kind: "event", event: ev });
    await t.notifier.idle();
    assert.equal(t.fake.messages.length, 2);
    // non-report status events and other triggers are ignored
    t.emit({ kind: "event", event: { ...ev, seq: 5001, trigger: "user" } });
    t.emit({ kind: "event", event: { ...ev, seq: 5002, kind: "assistant_msg" } });
    await t.notifier.idle();
    assert.equal(t.fake.messages.length, 2);
  } finally { await t.close(); }
});

test("rate limit: over the cap is dropped and summarized in one line", async () => {
  const t = await setup({ maxPerMinute: 2, windowMs: 300 });
  try {
    for (let i = 0; i < 5; i++) { const s = t.mk("rl" + i); t.report(s, "done", "ok " + i); await sleep(40); } // each flushes on its own
    await t.notifier.idle(3000);
    const texts = t.fake.messages.map((m) => m.text);
    assert.equal(texts.length, 3, texts.join("\n---\n"));
    assert.match(texts[2], /3 more notifications suppressed/);
    assert.equal(t.notifier.stats.suppressed, 3);
  } finally { await t.close(); }
});

test("429 with Retry-After is retried; network down drops after the attempts and the daemon goes on; ok:false is not retried", async () => {
  const t = await setup();
  try {
    const s = t.mk("r");
    t.fake.state.mode = "ratelimit"; t.fake.state.times = 1; t.fake.state.retryAfter = 1;
    const t0 = Date.now();
    t.report(s, "done", "after a 429");
    await t.notifier.idle(6000);
    assert.equal(t.fake.messages.length, 1);
    assert.ok(Date.now() - t0 >= 900, "waited for Retry-After");
    assert.equal(t.fake.state.calls, 2);

    t.fake.state.mode = "down"; t.fake.state.times = undefined;
    const before = t.fake.state.calls;
    t.report(s, "done", "network down");
    await t.notifier.idle(6000);
    assert.equal(t.fake.state.calls - before, 4); // 4 attempts, then dropped
    assert.equal(t.notifier.stats.failed, 1);
    assert.equal(t.notifier.stats.lastError, "network_error");

    t.fake.state.mode = "error"; t.fake.state.error = "channel_not_found";
    const c2 = t.fake.state.calls;
    t.report(s, "done", "bad channel");
    await t.notifier.idle();
    assert.equal(t.fake.state.calls - c2, 1);
    assert.equal(t.notifier.stats.lastError, "channel_not_found");
    assert.ok(t.logs.some((l) => /delivery failed \(channel_not_found\)/.test(l)));
    assert.ok(!t.logs.join("\n").includes(TOKEN) && !t.logs.join("\n").includes("xoxb"));

    t.fake.state.mode = "ok";
    t.report(s, "done", "recovered");
    await t.notifier.idle();
    assert.match(t.fake.messages.at(-1)!.text, /recovered/);
  } finally { await t.close(); }
});

test("a deleted parent message (thread_not_found) starts a new thread", async () => {
  const t = await setup();
  try {
    const s = t.mk("tn");
    t.store.setNotifyThread(s.id, "C0TEST", "1.000001");
    t.report(s, "done", "hello");
    await t.notifier.idle();
    assert.equal(t.fake.messages.length, 1);
    assert.equal(t.fake.messages[0].thread_ts, undefined);
    assert.equal(t.store.notifyThread(s.id)?.thread_ts, t.fake.messages[0].ts);
  } finally { await t.close(); }
});

test("model-produced text cannot ping, link or format", async () => {
  const evil = "<!channel> <!here> <@U123> <#C123> <!subteam^S1|@team> <https://evil.example/a|click me> https://evil.example/b www.evil.example mailto:a@b.c *bold* _it_ ~s~ `c` :tada: @here #general &amp; <b>x</b>";
  const out = safeText(evil, 500);
  assert.ok(!/<[^>]*>/.test(out), out);
  for (const bad of ["<!channel>", "<@U123>", "evil.example", "http", "mailto"]) assert.ok(!out.includes(bad), bad + " in " + out);
  assert.ok(!/(^|\s)[@#]\w/.test(out.replace(/​/g, "")) || /[@#]​/.test(out));
  assert.ok(!/\*bold\*/.test(out) && !/_it_/.test(out) && !/:tada:/.test(out));
  assert.ok(safeText("x".repeat(1000), 200).length <= 200);
  assert.equal(safeText("a\nb\r\nc\t d"), "a b c d");

  const t = await setup();
  try {
    const s = t.mk("<!channel>-evil");
    t.report(s, "failed", evil);
    await t.notifier.idle();
    const text = t.fake.messages[0].text;
    const noLink = text.replace(`<${URL_BASE}/#s=${s.id}|Open in Maestro>`, "");
    assert.ok(!/[<>]/.test(noLink), noLink);
    assert.ok(!text.includes("evil.example") && !text.includes("<!channel>") && !text.includes("<@U123>"));
  } finally { await t.close(); }
});

test("detail off: no command; MAESTRO_SLACK_DETAIL on: truncated (<=160) and escaped command", async () => {
  const long = "echo " + "a".repeat(300) + " <!here> https://evil.example";
  for (const detail of [false, true]) {
    const t = await setup({ detail });
    try {
      const s = t.mk("det");
      t.setApprovals([t.approval(s, "r1", { policy: { tier: "ask_user", risk: "medium", reasons: [], kind: "command", summary: "Runs", command: long } })]);
      await t.notifier.idle();
      const text = t.fake.messages[0].text;
      const line = text.split("\n").find((l) => l.startsWith("Command:"));
      if (!detail) { assert.ok(!line); assert.ok(!text.includes("echo")); }
      else { assert.ok(line); assert.ok(line!.length <= 170, String(line!.length)); assert.ok(!line!.includes("<!here>") && !line!.includes("evil.example")); assert.ok(line!.startsWith("Command: echo aaa")); }
    } finally { await t.close(); }
  }
});

test("credential files: group/world readable is refused (clear problem, no content); shape, channel and base are checked; webhook cannot thread", async () => {
  const dir = tmp("maestro-cred-");
  const tokenFile = path.join(dir, "slack-token"), webhookFile = path.join(dir, "slack-webhook");
  try {
    fs.writeFileSync(tokenFile, TOKEN + "\n", { mode: 0o644 }); fs.chmodSync(tokenFile, 0o644);
    let c = loadSlack({ channel: "C1", tokenFile, webhookFile });
    assert.equal(c.transport, null);
    assert.match(c.problem!, /644|group\/world/); assert.match(c.problem!, /chmod 600/);
    assert.ok(!JSON.stringify(c).includes(TOKEN));
    fs.chmodSync(tokenFile, 0o600);
    assert.ok(loadSlack({ channel: "C1", tokenFile, webhookFile }).transport);
    assert.equal(loadSlack({ channel: undefined, tokenFile, webhookFile }).transport, null);
    assert.match(loadSlack({ channel: undefined, tokenFile, webhookFile }).problem!, /MAESTRO_SLACK_CHANNEL/);
    assert.equal(loadSlack({ channel: "C1", tokenFile, webhookFile, apiBase: "http://example.com/api" }).transport, null); // token never over plain http to a remote host
    fs.writeFileSync(tokenFile, "not-a-token\n", { mode: 0o600 });
    c = loadSlack({ channel: "C1", tokenFile, webhookFile });
    assert.equal(c.transport, null); assert.ok(!JSON.stringify(c).includes("not-a-token"));
    fs.rmSync(tokenFile);
    assert.equal(loadSlack({ channel: "C1", tokenFile, webhookFile }).transport, null);
    assert.match(loadSlack({ channel: "C1", tokenFile, webhookFile }).status, /no credentials/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }

  const t = await setup({}, { webhook: true });
  try {
    assert.equal(t.notifier.info().mode, "webhook");
    const s = t.mk("hook");
    t.report(s, "done", "one"); await t.notifier.idle();
    t.report(s, "done", "two"); await t.notifier.idle();
    assert.equal(t.fake.hooks.length, 2);
    assert.ok(t.fake.hooks.every((h) => !("thread_ts" in h)));
    assert.match(t.fake.hooks[1].text, /hook/);
    assert.equal(t.store.notifyThread(s.id), undefined);
  } finally { await t.close(); }
});

test("disabled kinds are silent and persist; muted, archived and Maestro sessions are silent", async () => {
  const t = await setup();
  try {
    const s = t.mk("k");
    t.notifier.setKinds({ approvals: false, finished: false });
    t.setApprovals([t.approval(s, "r1")]);
    t.report(s, "done", "quiet");
    await t.notifier.idle();
    assert.equal(t.fake.messages.length, 0);
    t.report(s, "failed", "loud");
    await t.notifier.idle();
    assert.equal(t.fake.messages.length, 1);
    assert.equal(t.store.notifySettings().approvals, "0");
    assert.equal(new Notifier({ store: t.store, source: t.source, transport: null }).info().kinds.approvals, false);
    t.notifier.setKinds({ approvals: true, finished: true, bogus: true } as any);
    assert.equal(t.notifier.info().kinds.finished, true);

    t.store.setNotifyMuted(s.id, true);
    t.report(s, "done", "muted 1");
    const arch = t.mk("arch");
    t.store.updateSession(arch.id, { archived_at: new Date().toISOString() });
    t.report(arch, "failed", "archived 1");
    const m = t.mk("maestro", { role: "maestro" });
    t.report(m, "done", "maestro report");
    t.emit({ kind: "session", session: { ...t.store.getSession(m.id)!, status: "idle" } });
    t.emit({ kind: "session", session: { ...t.store.getSession(m.id)!, status: "error" } });
    await t.notifier.idle();
    assert.equal(t.fake.messages.length, 1);
    // muting during the coalescing window also drops what is already buffered
    const w = t.mk("w");
    t.report(w, "done", "buffered"); t.store.setNotifyMuted(w.id, true);
    await t.notifier.idle();
    assert.equal(t.fake.messages.length, 1);
    // the Maestro's own question still reaches the user
    t.setApprovals([{ sessionId: m.id, requestId: "q", toolName: "ask_user", input: {}, ts: "", question: { items: [{ id: "0", text: "which project?" }] } }]);
    await t.notifier.idle();
    assert.equal(t.fake.messages.length, 2);
  } finally { await t.close(); }
});

test("no replay at startup: pending approvals, existing errors and existing quota levels are not announced", async () => {
  const fake = await startFakeSlack();
  const dir = tmp("maestro-replay-");
  try {
    fs.writeFileSync(path.join(dir, "t"), TOKEN, { mode: 0o600 });
    const cred = loadSlack({ channel: "C0", tokenFile: path.join(dir, "t"), webhookFile: path.join(dir, "w"), apiBase: fake.apiBase });
    const store = new Store(":memory:");
    const s = store.createSession({ cwd: dir, name: "old", devMode: false });
    store.updateSession(s.id, { status: "error" });
    const pend = { sessionId: s.id, requestId: "r0", toolName: "Bash", input: {}, ts: "" };
    const source: any = Object.assign(new EventEmitter(), { listApprovals: () => [pend], quota: { claude: { agent: "claude", windows: [{ name: "5h", used: 0.9, resetsAt: 111 }] } } });
    const n = new Notifier({ store, source, transport: cred.transport, coalesceMs: 10 });
    source.emit("live", { kind: "approvals", approvals: [pend] });
    source.emit("live", { kind: "session", session: store.getSession(s.id) });
    source.emit("live", { kind: "rate_limit", info: {}, agent: "claude", quota: source.quota.claude });
    await n.idle();
    assert.equal(fake.messages.length, 0);
    source.emit("live", { kind: "rate_limit", info: {}, agent: "claude", quota: { agent: "claude", windows: [{ name: "5h", used: 0.97, resetsAt: 111 }] } });
    await n.idle();
    assert.equal(fake.messages.length, 1); // 95% is a new level
    n.dispose(); store.close();
  } finally { await fake.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("routed approvals: silent while the parent decides, one message when escalated to the user", async () => {
  const t = await setup();
  try {
    const s = t.mk("child", { role: "worker" });
    const routed = t.approval(s, "r1", { routing: { parentId: "p", parentName: "boss", deadline: "", state: "waiting" } });
    t.setApprovals([routed]);
    await t.notifier.idle();
    assert.equal(t.fake.messages.length, 0);
    t.setApprovals([{ ...routed, routing: { ...routed.routing, state: "escalated", reason: "timeout" } }]);
    await t.notifier.idle();
    assert.equal(t.fake.messages.length, 1);
    assert.match(t.fake.messages[0].text, /escalated from the parent session/);
    // answered by the parent: gone from the list without ever notifying
    const s2 = t.mk("child2", { role: "worker" });
    t.setApprovals([t.approval(s2, "r9", { routing: { parentId: "p", parentName: "boss", deadline: "", state: "waiting" } })]);
    t.setApprovals([]);
    await t.notifier.idle();
    assert.equal(t.fake.messages.length, 1);
  } finally { await t.close(); }
});

test("quota: 80% and 95% once per window and level; a new window starts over; errors announce once", async () => {
  const t = await setup();
  try {
    const q = (used: number, reset = 1) => ({ kind: "rate_limit", info: {}, agent: "claude", quota: { agent: "claude", windows: [{ name: "5h", used, resetsAt: reset }] } });
    t.emit(q(0.5)); t.emit(q(0.79)); await t.notifier.idle();
    assert.equal(t.fake.messages.length, 0);
    t.emit(q(0.82)); await t.notifier.idle(); t.emit(q(0.84)); await t.notifier.idle();
    assert.equal(t.fake.messages.length, 1);
    assert.match(t.fake.messages[0].text, /Usage limit 80%[\s\S]*claude: 5h window at 82%/);
    assert.equal(t.fake.messages[0].thread_ts, undefined);
    t.emit(q(0.96)); await t.notifier.idle(); t.emit(q(0.97)); await t.notifier.idle();
    assert.equal(t.fake.messages.length, 2);
    t.emit(q(0.85, 2)); await t.notifier.idle();
    assert.equal(t.fake.messages.length, 3);

    const s = t.mk("crash");
    t.emit({ kind: "session", session: { ...s, status: "running" } });
    t.emit({ kind: "session", session: { ...s, status: "error" } });
    t.emit({ kind: "session", session: { ...s, status: "error" } });
    await t.notifier.idle();
    assert.equal(t.fake.messages.length, 4);
    assert.match(t.fake.messages[3].text, /Session error[\s\S]*Error:/);
  } finally { await t.close(); }
});

test("no tool lets a session post to Slack; the secret files are always denied to sessions", () => {
  for (const set of [CHAT_TOOLS, WORKER_TOOLS, MAESTRO_TOOLS]) assert.ok(!set.some((n) => /notify|slack|post|message/i.test(n) && n !== "send_to_session"));
  assert.ok(!Object.keys(TOOLS).some((n) => /notify|slack/i.test(n)));
  const home = "/home/u";
  const deny = denyRoots({ home, dataDir: path.join(home, ".maestro-ai"), extraDeny: ["/secrets/slack-token"] });
  assert.ok(deny.includes(path.join(home, ".maestro-ai")) && deny.includes("/secrets/slack-token"));
  assert.ok(SANDBOX_DENY_READ_DEFAULT.includes("~/.maestro-ai"));
  const cfg = loadConfig({ MAESTRO_DATA_DIR: "/var/tmp/x" } as any);
  assert.equal(cfg.slack.tokenFile, "/var/tmp/x/slack-token"); // default is inside the data dir (always-deny, sandbox denyRead)
  assert.equal(cfg.slack.webhookFile, "/var/tmp/x/slack-webhook");
  assert.equal(cfg.slack.detail, false);
  assert.equal(loadConfig({ MAESTRO_SLACK_DETAIL: "1" } as any).slack.detail, true);
});

// ---------------------------------------------------------------- HTTP endpoints + a real session through the manager

async function daemon() {
  const fake = await startFakeSlack();
  const dataDir = tmp("maestro-notify-d-");
  const proj = tmp("maestro-notify-p-");
  fs.writeFileSync(path.join(dataDir, "slack-token"), TOKEN, { mode: 0o600 });
  const cred = loadSlack({ channel: "C0TEST", tokenFile: path.join(dataDir, "slack-token"), webhookFile: path.join(dataDir, "slack-webhook"), apiBase: fake.apiBase });
  const store = new Store(path.join(dataDir, "t.db"));
  let handler: http.RequestListener = () => {};
  const srv = http.createServer((q, r) => handler(q, r));
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(srv.address() as any).port}`;
  const baseEnv = { ...process.env };
  const manager = new SessionManager({ store, dataDir, claudeBin: FAKE, baseEnv, mcpUrl: `${base}/mcp`,
    adapters: createAdapterRegistry({ dataDir, claudeBin: FAKE, codexBin: FAKE, baseEnv, codexPackageDir: path.join(dataDir, "pkg") }) });
  const notifier = new Notifier({ store, source: manager, transport: cred.transport, status: cred.status, coalesceMs: 25, publicUrl: base });
  handler = createHandler({ store, manager, token: "ui", notifier }) as any;
  const auth = { authorization: "Bearer ui", "content-type": "application/json" };
  const post = (p: string, b: unknown, h: any = auth) => fetch(base + p, { method: "POST", headers: h, body: JSON.stringify(b) });
  const close = async () => { notifier.dispose(); await manager.shutdown(); srv.closeAllConnections(); srv.close(); await fake.close(); store.close(); };
  return { fake, store, manager, notifier, base, proj, auth, post, close };
}

test("HTTP: status without credentials, settings, per-session mute, test message; MCP/anonymous tokens refused", async () => {
  const t = await daemon();
  try {
    const info = await (await fetch(t.base + "/api/notify", { headers: t.auth })).json();
    assert.equal(info.configured, true); assert.equal(info.channel, "C0TEST"); assert.equal(info.mode, "api");
    assert.ok(!JSON.stringify(info).includes(TOKEN) && !JSON.stringify(info).includes("xoxb"));
    assert.deepEqual(Object.keys(info.kinds).sort(), ["approvals", "failed", "finished", "questions", "quota"]);
    const set = await (await t.post("/api/notify/settings", { kinds: { quota: false } })).json();
    assert.equal(set.kinds.quota, false);
    assert.equal((await t.post("/api/notify/settings", { kinds: { nope: true } })).status, 400);
    assert.equal((await t.post("/api/notify/settings", { kinds: { quota: "yes" } })).status, 400);

    const s = t.manager.createSession({ cwd: t.proj, name: "mutable" });
    const m1 = await (await t.post(`/api/sessions/${s.id}/notify-mute`, { muted: true })).json();
    assert.equal(m1.notify_muted, 1);
    assert.equal((await t.post(`/api/sessions/${s.id}/notify-mute`, { muted: "x" })).status, 400);

    const r = await t.post("/api/notify/test", {});
    assert.equal(r.status, 200);
    assert.equal(t.fake.messages.length, 1);
    assert.match(t.fake.messages[0].text, /Maestro test message/);
    assert.equal(t.fake.messages[0].thread_ts, undefined);
    assert.equal((await t.post("/api/notify/test", {})).status, 429);

    // a per-session MCP token / no token never reaches these endpoints
    const sessionToken = { authorization: "Bearer not-the-ui-token", "content-type": "application/json" };
    for (const [p, b] of [["/api/notify/test", {}], ["/api/notify/settings", { kinds: { quota: true } }], [`/api/sessions/${s.id}/notify-mute`, { muted: false }]] as const) {
      assert.equal((await t.post(p, b, sessionToken)).status, 401, p);
      assert.equal((await t.post(p, b, { "content-type": "application/json" })).status, 401, p);
    }
    assert.equal((await fetch(t.base + "/api/notify", { headers: sessionToken })).status, 401);
    assert.equal((await fetch(t.base + "/mcp", { method: "POST", headers: { authorization: "Bearer ui", "content-type": "application/json" }, body: "{}" })).status, 401);
    assert.equal(t.store.getSession(s.id)!.notify_muted, 1);
  } finally { await t.close(); }
});

test("a real session's ask_user reaches Slack as a question with a link, and nothing is replayed after answering", async () => {
  const t = await daemon();
  try {
    const s = t.manager.createSession({ cwd: t.proj, name: "asker" });
    t.manager.sendMessage(s.id, `MCPCALL:ask_user ${JSON.stringify({ question: "Ship <!channel> it?" })}`);
    const qs = () => t.fake.messages.filter((m) => /Question for you/.test(m.text)); // the fake CLI also reports a rate limit: that is a (correct) quota message
    for (let i = 0; i < 200 && !qs().length; i++) await sleep(25);
    assert.equal(qs().length, 1);
    const text = qs()[0].text;
    assert.match(text, /\*Question for you\* · \*asker\*/);
    assert.ok(text.includes(`#s=${s.id}|Open in Maestro`));
    assert.ok(!text.includes("<!channel>"));
    const q = t.manager.listApprovals()[0];
    t.manager.answerQuestion(s.id, q.requestId, ["yes"]);
    await sleep(200);
    assert.equal(qs().length, 1);
  } finally { await t.close(); }
});

// ---------------------------------------------------------------- get_overview

function overviewSetup() {
  const store = new Store(":memory:");
  let approvals: any[] = [];
  const manager: any = { listApprovals: () => approvals, quota: {}, adapters: new Map() };
  const tools = new McpTools({ store, manager });
  const mk = (project: string, name: string, p: Record<string, unknown> = {}) => {
    const dir = `/tmp/ov/${project}`;
    const s = store.createSession({ cwd: dir, name, devMode: false });
    if (Object.keys(p).length) store.updateSession(s.id, p as any);
    return store.getSession(s.id)!;
  };
  return { store, tools, mk, setApprovals: (a: any[]) => { approvals = a; } };
}

test("get_overview: per-project counts, waiting items, last reports; maestro only; read-only", async () => {
  const o = overviewSetup();
  const maestro = o.store.getSession(o.store.createSession({ cwd: "/tmp/ov/_m", name: "maestro", devMode: false, role: "maestro", projectId: o.store.ensureNamedProject("_maestro", "/tmp/ov/_m") }).id)!;
  const run = o.mk("alpha", "a-run", { status: "running" });
  const wait = o.mk("alpha", "a-wait", { status: "awaiting_input" });
  const done = o.mk("alpha", "a-done", { report: JSON.stringify({ status: "done", summary: "Implemented the thing", ts: "2026-11-30T10:00:00Z" }) });
  const fail = o.mk("beta", "b-fail", { status: "error" });
  const blocked = o.mk("beta", "b-blk", { report: JSON.stringify({ status: "blocked", summary: "needs a decision", ts: "2026-11-30T11:00:00Z" }) });
  o.mk("beta", "b-idle", {});
  const arch = o.mk("beta", "b-arch", { archived_at: "2026-11-30T00:00:00Z", status: "running" });
  o.setApprovals([
    { sessionId: wait.id, requestId: "r1", toolName: "Bash", input: {}, ts: "", policy: { risk: "high" } },
    { sessionId: wait.id, requestId: "q1", toolName: "ask_user", input: {}, ts: "", question: { items: [{ id: "0", text: "Which branch should I use?" }] } },
    { sessionId: run.id, requestId: "r2", toolName: "Bash", input: {}, ts: "", policy: { risk: "medium" }, routing: { state: "waiting" } },
  ]);
  const out = JSON.parse(await o.tools.call(maestro, "get_overview", {}));
  const alpha = out.projects.find((p: any) => p.project === "alpha"), beta = out.projects.find((p: any) => p.project === "beta");
  assert.deepEqual([alpha.running, alpha.waiting, alpha.finished, alpha.failed], [1, 1, 1, 0]);
  assert.deepEqual([beta.running, beta.waiting, beta.finished, beta.failed], [0, 0, 0, 2]);
  assert.equal(beta.idle, 1);
  assert.deepEqual(alpha.waiting_items.map((w: any) => [w.session, w.kind]), [["a-wait", "approval"], ["a-wait", "question"]]);
  assert.match(alpha.waiting_items[1].text, /Which branch/);
  assert.match(alpha.last_reports[0], /^a-done: done: Implemented the thing/);
  assert.ok(!JSON.stringify(out).includes("b-arch") && !JSON.stringify(out).includes("maestro"));
  assert.equal(out.projects[0].project, "alpha"); // projects that need you come first
  void done; void fail; void blocked; void arch;
  // other roles do not have the tool
  const chat = o.mk("alpha", "chatty");
  await assert.rejects(o.tools.call(chat, "get_overview", {}), /not available/);
  assert.ok(MAESTRO_TOOLS.includes("get_overview") && !CHAT_TOOLS.includes("get_overview") && !WORKER_TOOLS.includes("get_overview"));
  assert.ok(TOOLS.get_overview.description.length < 400);
  assert.ok(/ALL active/.test(TOOLS.get_overview.description));
});

test("get_overview stays within the size cap with many projects and long text", async () => {
  const o = overviewSetup();
  const maestro = o.store.getSession(o.store.createSession({ cwd: "/tmp/ov/_m", name: "maestro", devMode: false, role: "maestro", projectId: o.store.ensureNamedProject("_maestro", "/tmp/ov/_m") }).id)!;
  const approvals: any[] = [];
  for (let i = 0; i < 80; i++) {
    for (let j = 0; j < 3; j++) {
      const s = o.mk(`project-number-${i}`, `session-with-a-long-name-${j}`, { report: JSON.stringify({ status: "done", summary: "long ".repeat(200), ts: "2026-11-30T10:00:00Z" }), status: j === 0 ? "awaiting_input" : "idle" });
      if (j === 0) approvals.push({ sessionId: s.id, requestId: "q" + i, toolName: "ask_user", input: {}, ts: "", question: { items: [{ id: "0", text: "question ".repeat(100) }] } });
    }
  }
  o.setApprovals(approvals);
  const text = await o.tools.call(maestro, "get_overview", {});
  assert.ok(text.length <= MAX_RESULT, String(text.length));
  const out = JSON.parse(text);
  assert.ok(out.projects.length > 3 && out.more_projects > 0);
  assert.equal(out.projects.length + out.more_projects, 80);
});
