import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../src/db.ts";
import { SessionManager, type LiveMessage } from "../src/session-manager.ts";
import { createHandler } from "../src/server.ts";
import { createAdapterRegistry } from "../src/agents/registry.ts";
import { CHAT_TOOLS, WORKER_TOOLS } from "../src/mcp.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(here, "fake-claude.mjs");
const FAKE_CODEX = path.join(here, "fake-codex.mjs");

async function setup() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-ask-"));
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-askp-"));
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
  const reply = (id: string, re: RegExp) => next((m) => m.kind === "event" && m.event.session_id === id && m.event.kind === "assistant_msg" && re.test(m.event.text ?? ""));
  const pending = (id: string) => manager.listApprovals().filter((a) => a.sessionId === id && a.question);
  const waitQuestion = async (id: string) => { for (let i = 0; i < 200 && !pending(id).length; i++) await new Promise((r) => setTimeout(r, 25)); assert.ok(pending(id).length, "question did not appear"); return pending(id)[0]; };
  const post = (p: string, b: unknown) => fetch(base + p, { method: "POST", headers: { authorization: "Bearer ui", "content-type": "application/json" }, body: JSON.stringify(b) });
  const close = async () => { await manager.shutdown(); srv.closeAllConnections(); srv.close(); store.close(); };
  return { store, manager, base, proj, next, reply, pending, waitQuestion, post, close };
}
const call = (tool: string, args: unknown) => `MCPCALL:${tool} ${JSON.stringify(args)}`;

test("ask_user is in the chat and worker tool sets", () => {
  assert.ok(CHAT_TOOLS.includes("ask_user"));
  assert.ok(WORKER_TOOLS.includes("ask_user"));
});

test("ask_user (fake claude): awaiting_input, question event + approvals list, answer over HTTP returns the tool result and resumes", async () => {
  const t = await setup();
  try {
    const s = t.manager.createSession({ cwd: t.proj, name: "asker" });
    t.manager.sendMessage(s.id, call("ask_user", { question: "Ship it?", choices: ["yes", "no"] }));
    const q = await t.waitQuestion(s.id);
    assert.deepEqual(q.question!.items, [{ id: "0", text: "Ship it?", choices: ["yes", "no"] }]);
    assert.equal(t.store.getSession(s.id)!.status, "awaiting_input");
    const req = t.store.eventsAfter(0, s.id).find((e) => e.kind === "approval_req")!;
    assert.equal(JSON.parse(req.payload).request_id, q.requestId);
    // GET /api/state lists it (UI "Needs input" roll-ups use the same list)
    const st = await (await fetch(t.base + "/api/state", { headers: { authorization: "Bearer ui" } })).json();
    assert.equal(st.approvals.filter((a: any) => a.question).length, 1);

    // bad answers are rejected and the question stays open
    assert.equal((await t.post(`/api/sessions/${s.id}/answers/${q.requestId}`, { answers: [""] })).status, 409);
    assert.equal((await t.post(`/api/sessions/${s.id}/answers/${q.requestId}`, { answers: ["a", "b"] })).status, 409);
    assert.equal((await t.post(`/api/sessions/${s.id}/answers/nope`, { answer: "x" })).status, 409);
    assert.equal(t.pending(s.id).length, 1);

    assert.equal((await t.post(`/api/sessions/${s.id}/answers/${q.requestId}`, { answer: "yes, ship" })).status, 200);
    await t.reply(s.id, /^mcp ask_user: \{"answer":"yes, ship"\}$/);
    assert.equal(t.pending(s.id).length, 0);
    const resp = t.store.eventsAfter(0, s.id).find((e) => e.kind === "approval_resp")!;
    assert.deepEqual(JSON.parse(resp.payload), { request_id: q.requestId, tool_name: "ask_user", question: true, behavior: "answered", answers: ["yes, ship"] });
    assert.equal(t.store.getSession(s.id)!.status, "idle");
    // answering twice fails
    assert.equal((await t.post(`/api/sessions/${s.id}/answers/${q.requestId}`, { answer: "again" })).status, 409);
  } finally { await t.close(); }
});

test("ask_user validation, and a worker can ask too (the question belongs to the worker row)", async () => {
  const t = await setup();
  try {
    const s = t.manager.createSession({ cwd: t.proj, name: "asker" });
    t.manager.sendMessage(s.id, call("ask_user", { question: "  " }));
    await t.reply(s.id, /^mcp ask_user: ERROR Error: question required$/);
    t.manager.sendMessage(s.id, call("ask_user", { question: "q", choices: "yes" }));
    await t.reply(s.id, /ERROR Error: choices must be/);
    const w = t.manager.createSession({ cwd: t.proj, name: "wk", role: "worker", parentSessionId: s.id });
    t.manager.sendMessage(w.id, call("ask_user", { question: "Which db?" }));
    const q = await t.waitQuestion(w.id);
    assert.equal(t.store.getSession(w.id)!.status, "awaiting_input");
    assert.equal(t.pending(s.id).length, 0); // the parent is not asked, only the user
    t.manager.answerQuestion(w.id, q.requestId, ["sqlite"]);
    await t.reply(w.id, /^mcp ask_user: \{"answer":"sqlite"\}$/);
  } finally { await t.close(); }
});

test("stopping a session with an open question drops the question and ends the tool call", async () => {
  const t = await setup();
  try {
    const s = t.manager.createSession({ cwd: t.proj, name: "asker" });
    t.manager.sendMessage(s.id, call("ask_user", { question: "still there?" }));
    await t.waitQuestion(s.id);
    await t.manager.stopProcess(s.id);
    for (let i = 0; i < 100 && t.pending(s.id).length; i++) await new Promise((r) => setTimeout(r, 25));
    assert.equal(t.pending(s.id).length, 0);
    assert.equal(t.store.getSession(s.id)!.status, "dormant");
    // no answer can be given any more
    assert.throws(() => t.manager.answerQuestion(s.id, "q-x", ["a"]), /no such pending question/);
  } finally { await t.close(); }
});

test("an aborted ask_user call (client disconnect) closes the card and puts the session back to running", async () => {
  const t = await setup();
  try {
    const s = t.manager.createSession({ cwd: t.proj, name: "asker" });
    t.manager.sendMessage(s.id, "SLOW"); // a live process with a token
    await t.reply(s.id, /^echo: SLOW/);
    const token = (t.manager as any).tokenOf.get(s.id) as string;
    const ac = new AbortController();
    const p = fetch(t.base + "/mcp", { method: "POST", signal: ac.signal, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ask_user", arguments: { question: "hello?" } } }) }).catch(() => null);
    const q = await t.waitQuestion(s.id);
    ac.abort(); await p;
    for (let i = 0; i < 100 && t.pending(s.id).length; i++) await new Promise((r) => setTimeout(r, 25));
    assert.equal(t.pending(s.id).length, 0, "question removed after the caller went away");
    const resp = t.store.eventsAfter(0, s.id).filter((e) => e.kind === "approval_resp").map((e) => JSON.parse(e.payload)).find((p) => p.request_id === q.requestId);
    assert.equal(resp.behavior, "cancelled");
    assert.notEqual(t.store.getSession(s.id)!.status, "awaiting_input");
  } finally { await t.close(); }
});

test("codex item/tool/requestUserInput (fake codex) goes through the same question flow, answers map by question id", async () => {
  const t = await setup();
  try {
    const s = t.manager.createSession({ cwd: t.proj, name: "cx", agent: "codex" });
    t.manager.sendMessage(s.id, "ASK please");
    const q = await t.waitQuestion(s.id);
    assert.deepEqual(q.question!.items, [{ id: "color", text: "Which color?", choices: ["red", "blue"] }, { id: "why", text: "Why that one?" }]);
    assert.equal(t.store.getSession(s.id)!.status, "awaiting_input");
    assert.equal((await t.post(`/api/sessions/${s.id}/answers/${encodeURIComponent(q.requestId)}`, { answers: ["blue"] })).status, 409); // needs one per question
    t.manager.answerQuestion(s.id, q.requestId, ["blue", "it matches"]);
    const r: any = await t.reply(s.id, /^asked: /);
    assert.equal(r.event.text, `asked: ${JSON.stringify({ color: { answers: ["blue"] }, why: { answers: ["it matches"] } })}`);
    assert.equal(t.pending(s.id).length, 0);
  } finally { await t.close(); }
});
