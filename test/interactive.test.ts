import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../src/db.ts";
import { createAdapterRegistry } from "../src/agents/registry.ts";
import { instructionsFor, SessionManager, type LiveMessage } from "../src/session-manager.ts";
import { createHandler } from "../src/server.ts";
import { TOOLS, WORKER_TOOLS } from "../src/mcp.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(here, "fake-claude.mjs");
const FAKE_CODEX = path.join(here, "fake-codex.mjs");

async function setup() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-ia-"));
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-iap-")); // not a git repo: no worktrees
  const store = new Store(path.join(dataDir, "t.db"));
  const token = "ui-token";
  let handler: http.RequestListener = () => {};
  const srv = http.createServer((q, r) => handler(q, r));
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(srv.address() as any).port}`;
  const baseEnv = { ...process.env, FAKE_CODEX_STATE: path.join(dataDir, "codex-state.json"), CODEX_HOME: path.join(dataDir, "codex-home"),
    MAESTRO_CHILD_ENV_PASSTHROUGH: "FAKE_CODEX_STATE" };
  fs.mkdirSync(baseEnv.CODEX_HOME, { recursive: true });
  fs.writeFileSync(path.join(baseEnv.CODEX_HOME, "auth.json"), "{}", { mode: 0o600 });
  fs.writeFileSync(path.join(baseEnv.CODEX_HOME, "config.toml"), "");
  const manager = new SessionManager({ store, dataDir, claudeBin: FAKE, mcpUrl: `${base}/mcp`,
    adapters: createAdapterRegistry({ dataDir, claudeBin: FAKE, codexBin: FAKE_CODEX, baseEnv, codexRestartDelayMs: 50, codexPackageDir: path.join(dataDir, "codex-pkg") }) });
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
  const post = (p: string, b: unknown) => fetch(base + p, { method: "POST", headers: h, body: JSON.stringify(b) });
  const close = async () => { await manager.shutdown(); srv.closeAllConnections(); srv.close(); store.close(); };
  return { store, manager, proj, post, next, reply, close };
}
const call = (tool: string, args: unknown) => `MCPCALL:${tool} ${JSON.stringify(args)}`;
const parse = (text: string) => JSON.parse(text.replace(/^mcp \w+: (ERROR )?/, ""));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const wakes = (t: Awaited<ReturnType<typeof setup>>, id: string) => t.store.eventsAfter(0, id).filter((e) => e.kind === "user_msg" && e.trigger === "wake");

test("interactive: tool schema documents it, task optional only with interactive:true, worker tool set unchanged", () => {
  const d = TOOLS.spawn_subsession;
  const props = (d.inputSchema as any).properties;
  assert.equal(props.interactive.type, "boolean");
  assert.match(d.description, /interactive:true/);
  assert.match(d.description, /user wants to talk with the sub-session directly/);
  assert.match(d.description, /Codex interactive sub-session is still a worker-class session/);
  assert.deepEqual((d.inputSchema as any).required, []);
  assert.deepEqual(WORKER_TOOLS, ["report_result", "ask_user"]);
});

test("interactive instructions: conversational, within G5; task workers keep the report_result rule", () => {
  const base = { name: "c", agent: "claude" as const, role: "worker" as const, cwd: "/p".repeat(40), branch: "maestro/c" };
  const ia = instructionsFor({ ...base, interactive: 1 }, "worker", true, "boss", 120);
  assert.ok(ia.length <= 2000);
  assert.match(ia, /interactive sub-session/);
  assert.match(ia, /talk to you directly/);
  assert.match(instructionsFor({ ...base, interactive: 0 }, "worker", true, "boss"), /When the task is finished, failed or blocked, call the report_result/);
  assert.doesNotMatch(instructionsFor({ ...base, interactive: 0 }, "worker", true, "boss"), /interactive/);
});

test("interactive child without a task: no first turn; user chats directly; parent is not woken by the user's messages but by send_to_session and report_result", async () => {
  const t = await setup();
  try {
    const boss = t.manager.createSession({ cwd: t.proj, name: "boss", model: "haiku" });
    // task worker still needs a task
    t.manager.sendMessage(boss.id, call("spawn_subsession", { name: "nt" }));
    assert.match((await t.reply(boss.id, /^mcp spawn_subsession: ERROR /)).event.text!, /task required/);
    // interactive: no task
    t.manager.sendMessage(boss.id, call("spawn_subsession", { name: "chatty", interactive: true, wake_when_done: true }));
    const res = parse((await t.reply(boss.id, /^mcp spawn_subsession: \{/)).event.text!);
    assert.equal(res.interactive, true); assert.equal(res.status, "idle");
    const child = t.store.getSession(res.session_id)!;
    assert.equal(child.interactive, 1); assert.equal(child.role, "worker"); assert.equal(child.status, "idle");
    assert.equal(t.store.eventsAfter(0, child.id).filter((e) => e.kind === "user_msg").length, 0, "no first turn");
    assert.ok(t.store.eventsAfter(0, child.id).some((e) => e.kind === "status" && JSON.parse(e.payload).interactive_start));
    assert.equal(t.store.getSession(boss.id)!.interactive, 0);

    // the user types into the child through the normal API
    assert.equal((await t.post(`/api/sessions/${child.id}/messages`, { text: "hello there" })).status, 202);
    await t.reply(child.id, /^echo: hello there/);
    const um = t.store.eventsAfter(0, child.id).filter((e) => e.kind === "user_msg");
    assert.equal(um.length, 1); assert.equal(um[0].trigger, "user");
    await sleep(200);
    assert.equal(wakes(t, boss.id).length, 0, "a user message to an interactive child does not wake the parent");

    // dormant child: the user's message wakes it and it answers
    await t.manager.stopProcess(child.id, "idle");
    await t.next((m) => m.kind === "session" && m.session.id === child.id && m.session.status === "dormant").catch(() => {});
    assert.equal(t.store.getSession(child.id)!.status, "dormant");
    await t.post(`/api/sessions/${child.id}/messages`, { text: "are you back" });
    await t.reply(child.id, /^echo: are you back/);
    assert.equal(wakes(t, boss.id).length, 0);

    // parent -> child via send_to_session: trigger differs, and the existing wake semantics apply
    t.manager.sendMessage(boss.id, call("send_to_session", { session_id: child.id, message: "status please" }));
    await t.reply(child.id, /^echo: status please/);
    const kinds = t.store.eventsAfter(0, child.id).filter((e) => e.kind === "user_msg").map((e) => e.trigger);
    assert.deepEqual(kinds, ["user", "user", "tool:send_to_session"]);
    await t.next((m) => m.kind === "event" && m.event.session_id === boss.id && m.event.kind === "user_msg" && m.event.trigger === "wake");
    assert.match(wakes(t, boss.id)[0].text!, /^\[subsession chatty finished a turn\]/);

    // report_result during a user-typed turn wakes the parent
    await t.post(`/api/sessions/${child.id}/messages`, { text: call("report_result", { status: "done", summary: "all good" }) });
    await t.next(() => wakes(t, boss.id).length === 2 ? true : false, 100).catch(() => {});
    for (let i = 0; i < 40 && wakes(t, boss.id).length < 2; i++) await sleep(50);
    assert.equal(wakes(t, boss.id).length, 2);
    assert.match(wakes(t, boss.id)[1].text!, /^\[subsession chatty finished\] done: all good/);
  } finally { await t.close(); }
});

test("task worker (default): user messages still wake the parent exactly as before", async () => {
  const t = await setup();
  try {
    const boss = t.manager.createSession({ cwd: t.proj, name: "boss", model: "haiku" });
    t.manager.sendMessage(boss.id, call("spawn_subsession", { name: "tw", task: "hello task", wake_when_done: true }));
    const res = parse((await t.reply(boss.id, /^mcp spawn_subsession: \{/)).event.text!);
    assert.equal(res.interactive, undefined);
    assert.equal(t.store.getSession(res.session_id)!.interactive, 0);
    await t.reply(res.session_id, /^echo: hello task/);
    for (let i = 0; i < 40 && wakes(t, boss.id).length < 1; i++) await sleep(50);
    assert.equal(wakes(t, boss.id).length, 1);
    await t.post(`/api/sessions/${res.session_id}/messages`, { text: "user chimes in" });
    await t.reply(res.session_id, /^echo: user chimes in/);
    for (let i = 0; i < 40 && wakes(t, boss.id).length < 2; i++) await sleep(50);
    assert.equal(wakes(t, boss.id).length, 2);
  } finally { await t.close(); }
});

test("interactive with a task: first turn is the task (trigger tool:spawn_subsession); codex interactive child is a worker-class session", async () => {
  const t = await setup();
  try {
    const boss = t.manager.createSession({ cwd: t.proj, name: "boss", model: "haiku" });
    const r = t.manager.spawnSubsession(boss.id, { task: "say hi", interactive: true, name: "withtask" });
    assert.equal(r.status === "started" || r.status === "queued", true);
    await t.reply(r.session_id, /^echo: say hi/);
    assert.equal(t.store.eventsAfter(0, r.session_id).find((e) => e.kind === "user_msg")!.trigger, "tool:spawn_subsession");

    const cx = t.manager.spawnSubsession(boss.id, { agent: "codex", interactive: true, name: "cxchat" });
    assert.equal(cx.status, "idle");
    const row = t.store.getSession(cx.session_id)!;
    assert.equal(row.agent, "codex"); assert.equal(row.role, "worker"); assert.equal(row.permission_profile, "worker"); assert.equal(row.interactive, 1);
    t.manager.sendMessage(cx.session_id, "hello codex");
    await t.reply(cx.session_id, /echo: hello codex/);
    assert.equal(t.store.eventsAfter(0, cx.session_id).find((e) => e.kind === "user_msg")!.trigger, "user");
  } finally { await t.close(); }
});
