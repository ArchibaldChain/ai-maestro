import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../src/db.ts";
import { SessionManager, type LiveMessage } from "../src/session-manager.ts";
import { createAdapterRegistry } from "../src/agents/registry.ts";
import { createHandler } from "../src/server.ts";
import { ModelCatalog, claudeSettingsModel } from "../src/models.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(here, "fake-claude.mjs"), FAKE_CODEX = path.join(here, "fake-codex.mjs");

async function setup() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-rm-"));
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-rmp-"));
  const realHome = path.join(dataDir, "real-codex-home");
  fs.mkdirSync(realHome, { recursive: true });
  fs.writeFileSync(path.join(realHome, "auth.json"), "{}", { mode: 0o600 });
  // the same object is read at every spawn, so a test can change the fake CLI's default model between wakes
  const baseEnv: NodeJS.ProcessEnv = { ...process.env, CODEX_HOME: realHome, FAKE_CODEX_STATE: path.join(dataDir, "codex-state.json"),
    FAKE_CLAUDE_DEFAULT_MODEL: "claude-sonnet-5-5", MAESTRO_CHILD_ENV_PASSTHROUGH: "FAKE_CODEX_STATE,FAKE_CLAUDE_DEFAULT_MODEL" };
  const store = new Store(path.join(dataDir, "t.db"));
  let handler: http.RequestListener = () => {};
  const srv = http.createServer((q, r) => handler(q, r));
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(srv.address() as any).port}`;
  const manager = new SessionManager({ store, dataDir, claudeBin: FAKE, baseEnv, mcpUrl: `${base}/mcp`,
    adapters: createAdapterRegistry({ dataDir, claudeBin: FAKE, codexBin: FAKE_CODEX, baseEnv, codexRestartDelayMs: 50, codexPackageDir: path.join(dataDir, "codex-pkg") }) });
  handler = createHandler({ store, manager, token: "tk" }) as any;
  const msgs: LiveMessage[] = [];
  manager.on("live", (m: LiveMessage) => msgs.push(m));
  const h = { authorization: "Bearer tk", "content-type": "application/json" };
  const api = async (method: string, p: string, b?: unknown) => (await fetch(base + p, { method, headers: h, body: b === undefined ? undefined : JSON.stringify(b) })).json();
  const turn = async (id: string, text: string) => {
    const n = msgs.filter((m) => m.kind === "event" && m.event.session_id === id && m.event.kind === "usage").length;
    await api("POST", `/api/sessions/${id}/messages`, { text });
    for (let i = 0; i < 200; i++) {
      if (msgs.filter((m) => m.kind === "event" && m.event.session_id === id && m.event.kind === "usage").length > n) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("turn timeout");
  };
  const close = async () => { await manager.shutdown(); srv.closeAllConnections(); srv.close(); store.close(); };
  return { dataDir, proj, store, manager, base, api, turn, msgs, baseEnv, close };
}

test("resolved_model: Claude init model is stored per session, published over SSE, refreshed on every wake; alias resolves", async () => {
  const t = await setup();
  try {
    const s = await t.api("POST", "/api/sessions", { cwd: t.proj });
    assert.equal(s.model, null); assert.equal(s.resolved_model, null); // nothing known before the CLI starts
    await t.turn(s.id, "hi");
    let v = await t.api("GET", `/api/sessions/${s.id}`);
    assert.equal(v.model, null); assert.equal(v.resolved_model, "claude-sonnet-5-5");
    assert.ok(t.msgs.some((m) => m.kind === "session" && m.session.id === s.id && m.session.resolved_model === "claude-sonnet-5-5"), "session update carries resolved_model");
    // the CLI default changes between starts: the next wake records the new one
    t.baseEnv.FAKE_CLAUDE_DEFAULT_MODEL = "claude-opus-5-1";
    await t.manager.stopProcess(s.id);
    await t.turn(s.id, "again");
    v = await t.api("GET", `/api/sessions/${s.id}`);
    assert.equal(v.resolved_model, "claude-opus-5-1");
    // explicit alias: requested value kept, resolved id recorded
    const h = await t.api("POST", "/api/sessions", { cwd: t.proj, model: "haiku" });
    await t.turn(h.id, "hi");
    v = await t.api("GET", `/api/sessions/${h.id}`);
    assert.equal(v.model, "haiku"); assert.equal(v.resolved_model, "claude-haiku-5-5");
  } finally { await t.close(); }
});

test("resolved_model: Codex thread/start and thread/resume model", async () => {
  const t = await setup();
  try {
    const d = await t.api("POST", "/api/sessions", { cwd: t.proj, agent: "codex" });
    await t.turn(d.id, "hi");
    assert.equal((await t.api("GET", `/api/sessions/${d.id}`)).resolved_model, "gpt-fake");
    const m = await t.api("POST", "/api/sessions", { cwd: t.proj, agent: "codex", model: "gpt-fake-mini" });
    await t.turn(m.id, "hi");
    await t.manager.stopProcess(m.id);
    await t.turn(m.id, "again"); // thread/resume
    const v = await t.api("GET", `/api/sessions/${m.id}`);
    assert.equal(v.model, "gpt-fake-mini"); assert.equal(v.resolved_model, "gpt-fake-mini");
  } finally { await t.close(); }
});

test("resolved_model: old sessions are backfilled from their recorded init event (once, no guessing when there is none)", async () => {
  const t = await setup();
  try {
    const a = t.store.createSession({ cwd: t.proj, name: "old", devMode: false, agent: "claude" });
    const b = t.store.createSession({ cwd: t.proj, name: "never-started", devMode: false, agent: "claude" });
    t.store.appendEvent({ session_id: a.id, kind: "status", payload: { init: true, agent: "claude", native_id: "n1", model: "claude-sonnet-4-1" } });
    t.store.appendEvent({ session_id: a.id, kind: "status", payload: { init: true, agent: "claude", native_id: "n1", model: "claude-sonnet-5-5" } });
    t.store.appendEvent({ session_id: a.id, kind: "status", payload: { spawned: { model: "other" } } });
    assert.equal(a.resolved_model, null);
    const v = await t.api("GET", `/api/sessions/${a.id}`);
    assert.equal(v.resolved_model, "claude-sonnet-5-5"); // the latest init
    assert.equal(t.store.getSession(a.id)!.resolved_model, "claude-sonnet-5-5"); // persisted
    assert.equal(t.store.getSession(a.id)!.updated_at, a.updated_at); // backfill is not activity
    assert.equal((await t.api("GET", `/api/sessions/${b.id}`)).resolved_model, null);
    const list = await t.api("GET", "/api/state");
    assert.equal(list.sessions.find((x: any) => x.id === b.id).resolved_model, null);
  } finally { await t.close(); }
});

test("default model for the new-session form: Codex list default; Claude MAESTRO_DEFAULT_MODEL > settings.json model (that key only) > last default-model session; else null", async () => {
  const t = await setup();
  try {
    const cx = await t.api("GET", "/api/models?agent=codex");
    assert.deepEqual(cx.default_model, { id: "gpt-fake", source: "model list" });
    // nothing known yet
    assert.equal((await t.api("GET", "/api/models?agent=claude")).default_model, null);
    // last session that asked for the default (an explicit-model session does not count)
    const e = await t.api("POST", "/api/sessions", { cwd: t.proj, model: "haiku" });
    await t.turn(e.id, "hi");
    assert.equal((await t.api("GET", "/api/models?agent=claude")).default_model, null);
    const d = await t.api("POST", "/api/sessions", { cwd: t.proj });
    await t.turn(d.id, "hi");
    assert.deepEqual((await t.api("GET", "/api/models?agent=claude")).default_model, { id: "claude-sonnet-5-5", source: "last session" });
  } finally { await t.close(); }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-home-"));
  fs.mkdirSync(path.join(home, ".claude"));
  assert.equal(claudeSettingsModel(home), null);
  fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ model: "claude-opus-5-1", env: { SECRET: "x" } }));
  assert.equal(claudeSettingsModel(home), "claude-opus-5-1");
  fs.writeFileSync(path.join(home, ".claude", "settings.json"), "{not json");
  assert.equal(claudeSettingsModel(home), null);
  fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ model: "claude-opus-5-1" }));
  const mk = (env: NodeJS.ProcessEnv) => new ModelCatalog({ adapters: new Map(), env, home, lastDefaultModel: () => "claude-from-db" });
  assert.deepEqual((await mk({}).get("claude")).default_model, { id: "claude-opus-5-1", source: "claude settings.json" });
  assert.deepEqual((await mk({ MAESTRO_DEFAULT_MODEL: "claude-x" }).get("claude")).default_model, { id: "claude-x", source: "MAESTRO_DEFAULT_MODEL" });
  fs.rmSync(path.join(home, ".claude", "settings.json"));
  assert.deepEqual((await mk({}).get("claude")).default_model, { id: "claude-from-db", source: "last session" });
});
