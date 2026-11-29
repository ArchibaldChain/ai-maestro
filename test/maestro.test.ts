import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../src/db.ts";
import { SessionManager, instructionsFor, type LiveMessage } from "../src/session-manager.ts";
import { createHandler } from "../src/server.ts";
import { createAdapterRegistry } from "../src/agents/registry.ts";
import { MAESTRO_TOOLS } from "../src/mcp.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(here, "fake-claude.mjs");
const FAKE_CODEX = path.join(here, "fake-codex.mjs");

async function setup() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-m4b-"));
  const projA = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-pa-"));
  const projB = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-pb-"));
  const store = new Store(path.join(dataDir, "t.db"));
  let handler: http.RequestListener = () => {};
  const srv = http.createServer((q, r) => handler(q, r));
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(srv.address() as any).port}`;
  const baseEnv = { ...process.env, FAKE_CODEX_STATE: path.join(dataDir, "codex-state.json"), MAESTRO_CHILD_ENV_PASSTHROUGH: "FAKE_CODEX_STATE" };
  const manager = new SessionManager({ store, dataDir, claudeBin: FAKE, baseEnv, mcpUrl: `${base}/mcp`,
    adapters: createAdapterRegistry({ dataDir, claudeBin: FAKE, codexBin: FAKE_CODEX, baseEnv, codexPackageDir: path.join(dataDir, "pkg") }) });
  handler = createHandler({ store, manager, token: "ui" }) as any;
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
  const nth = (id: string, re: RegExp, n = 1) => { let seen = 0; return next((m) => m.kind === "event" && m.event.session_id === id && m.event.kind === "assistant_msg" && re.test(m.event.text ?? "") && ++seen >= n); };
  const post = (p: string, b: unknown) => fetch(base + p, { method: "POST", headers: { authorization: "Bearer ui", "content-type": "application/json" }, body: JSON.stringify(b) });
  const close = async () => { await manager.shutdown(); srv.closeAllConnections(); srv.close(); store.close(); };
  return { store, manager, base, projA, projB, next, nth, post, close };
}
const call = (tool: string, args: unknown) => `MCPCALL:${tool} ${JSON.stringify(args)}`;
const result = (e: any) => { const t = String(e.event.text).replace(/^mcp \w+: (ERROR )?(Error: )?/, ""); try { return JSON.parse(t); } catch { return t; } };

test("maestro role: one per daemon, special project, chat profile, exactly the maestro tools; not creatable via /api/sessions", async () => {
  const t = await setup();
  try {
    assert.equal((await t.post("/api/sessions", { cwd: t.projA, role: "maestro" })).status, 400);
    const r = await t.post("/api/maestro", {});
    assert.equal(r.status, 201);
    const m = await r.json();
    assert.equal(m.role, "maestro"); assert.equal(m.project_name, "_maestro"); assert.equal(m.toolset.profile, "chat");
    assert.deepEqual(m.toolset.mcp_tools, MAESTRO_TOOLS.map((n) => `maestro-ai.${n}`));
    const again = await (await t.post("/api/maestro", {})).json();
    assert.equal(again.id, m.id);
    assert.equal(t.store.db.prepare("SELECT COUNT(*) AS n FROM session WHERE role='maestro'").get()!.n, 1);
    // "_maestro" is not listed as a user project
    t.store.ensureProject(t.projA);
    const projects = await (await fetch(t.base + "/api/projects", { headers: { authorization: "Bearer ui" } })).json();
    assert.deepEqual(projects.map((p: any) => p.path), [path.resolve(t.projA)]);

    t.manager.sendMessage(m.id, "MCPLIST");
    await t.nth(m.id, new RegExp(`^tools: ${MAESTRO_TOOLS.join(",")}$`));
    const args = JSON.parse(t.store.eventsAfter(0, m.id).find((e) => e.kind === "status" && JSON.parse(e.payload).args)!.payload).args as string[];
    assert.equal(args[args.indexOf("--tools") + 1], ""); // no file tools, no Agent
    assert.equal(args[args.indexOf("--allowedTools") + 1], MAESTRO_TOOLS.map((n) => `mcp__maestro-ai__${n}`).join(","));
    assert.match(instructionsFor({ name: "maestro", agent: "claude", role: "maestro", cwd: "/x", branch: null }, "chat", true, null), /Maestro/);
    // no spawn_subsession for the Maestro role
    t.manager.sendMessage(m.id, call("spawn_subsession", { task: "x" }));
    await t.nth(m.id, /not available to maestro sessions/);
  } finally { await t.close(); }
});

test("maestro tools: list_projects/list_sessions/start_session/read/send scoping, wake guard, get_quota unknown then reported", async () => {
  const t = await setup();
  try {
    const pa = t.store.ensureProject(t.projA), pb = t.store.ensureProject(t.projB);
    const nameA = t.store.getProject(pa)!.name;
    const other = t.manager.createSession({ cwd: t.projB, name: "mine-not" }); // a session the Maestro did not start
    const m = t.manager.createMaestro();
    const counts: Record<string, number> = {};
    const ask = async (tool: string, args: unknown, _n?: number) => { counts[tool] = (counts[tool] ?? 0) + 1; t.manager.sendMessage(m.id, call(tool, args)); return result(await t.nth(m.id, new RegExp(`^mcp ${tool}: `), counts[tool])); };
    let n = 0;
    const q0 = await ask("get_quota", {}, ++n);
    assert.deepEqual(q0.quota, { claude: "unknown", codex: "unknown" });
    const lp = await ask("list_projects", {}, ++n);
    assert.deepEqual(lp.projects.map((p: any) => p.name).sort(), [nameA, t.store.getProject(pb)!.name].sort());
    assert.ok(!JSON.stringify(lp).includes("_maestro"));

    const st = await ask("start_session", { project: nameA, name: "alpha", model: "haiku", message: "hello there" }, ++n);
    assert.equal(st.project, nameA); assert.equal(st.name, "alpha");
    const child = t.store.sessionByName(pa, "alpha")!;
    assert.equal(child.role, "chat"); assert.equal(child.parent_session_id, m.id); assert.equal(child.created_by, `session:${m.id}`);
    assert.equal(child.cwd, path.resolve(t.projA)); assert.equal(child.model, "haiku"); assert.equal(child.project_id, pa);
    await t.nth(child.id, /^echo: hello there$/);
    assert.equal(t.store.eventsAfter(0, child.id).find((e) => e.kind === "user_msg")!.trigger, "tool:start_session");
    // errors
    assert.match((await ask("start_session", { project: "nope" }, ++n)).toString(), /unknown project/);
    assert.match((await ask("start_session", { project: "_maestro" }, ++n)).toString(), /unknown project/);
    assert.match((await ask("start_session", { project: nameA, name: "alpha" }, ++n)).toString(), /already used/);

    const ls = await ask("list_sessions", {}, ++n);
    const byName = Object.fromEntries(ls.sessions.map((s: any) => [s.name, s]));
    assert.ok(!byName.maestro, "does not list itself");
    assert.equal(byName.alpha.mine, true); assert.equal(byName.alpha.goal, "hello there");
    assert.ok(byName["mine-not"] && !byName["mine-not"].mine);

    // read_session / send_to_session only on sessions it started
    assert.match((await ask("read_session", { session_id: other.id }, ++n)).toString(), /no sub-session/);
    assert.match((await ask("send_to_session", { session_id: other.id, message: "x" }, ++n)).toString(), /no sub-session/);
    const rd = await ask("read_session", { session_id: child.id }, ++n);
    assert.equal(rd.name, "alpha"); assert.match(rd.last_reply, /echo: hello there/);
    await ask("send_to_session", { session_id: child.id, message: "second" }, ++n);
    await t.nth(child.id, /^echo: second$/);

    // dormant target needs wake:true
    await t.manager.stopProcess(child.id);
    for (let i = 0; i < 100 && t.store.getSession(child.id)!.status !== "dormant"; i++) await new Promise((r) => setTimeout(r, 25));
    assert.match((await ask("send_to_session", { session_id: child.id, message: "third" }, ++n)).toString(), /dormant.*wake:true/);
    await ask("send_to_session", { session_id: child.id, message: "third", wake: true }, ++n);
    await t.nth(child.id, /^echo: third$/);

    // quota is reported once a turn ran (fake claude: five_hour 0.85)
    const q1 = await ask("get_quota", {}, ++n);
    assert.equal(q1.quota.claude.windows.find((w: any) => w.name === "five_hour").used_pct, 85);
    assert.equal(q1.quota.codex, "unknown");
  } finally { await t.close(); }
});

test("maestro context never gets awaiting events: a started session asks the user, the Maestro log shows nothing of it", async () => {
  const t = await setup();
  try {
    t.store.ensureProject(t.projA);
    const m = t.manager.createMaestro();
    t.manager.sendMessage(m.id, call("start_session", { project: path.basename(t.projA), name: "asker", message: call("ask_user", { question: "which?" }) }));
    await t.nth(m.id, /^mcp start_session: /);
    const child = t.store.sessionByName(t.store.projectByKey(path.basename(t.projA))!.id, "asker")!;
    for (let i = 0; i < 200 && !t.manager.listApprovals().some((a) => a.sessionId === child.id); i++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(t.manager.listApprovals().some((a) => a.sessionId === child.id && a.question));
    // it shows in list_sessions only when asked for (a tool result), and never as an event in the Maestro log
    t.manager.sendMessage(m.id, call("list_sessions", {}));
    const ls = result(await t.nth(m.id, /^mcp list_sessions: /));
    assert.equal(ls.sessions.find((s: any) => s.name === "asker").needs_input, true);
    const evs = t.store.eventsAfter(0, m.id);
    assert.ok(!evs.some((e) => e.kind === "approval_req" || e.trigger === "wake" || e.trigger === "approval-request"));
    assert.ok(!evs.some((e) => /which\?/.test(e.text ?? "") && e.kind !== "tool_use" && e.kind !== "tool_result" && e.kind !== "user_msg" && e.kind !== "assistant_msg"));
  } finally { await t.close(); }
});

test("codex maestro (fake codex) is accepted and runs isolated like a chat", async () => {
  const t = await setup();
  try {
    const m = t.manager.createMaestro({ agent: "codex" });
    assert.equal(m.role, "maestro"); assert.equal(m.agent, "codex");
    t.manager.sendMessage(m.id, "hi");
    await t.nth(m.id, /^echo: hi$/);
  } finally { await t.close(); }
});
