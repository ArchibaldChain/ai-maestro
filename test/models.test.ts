import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../src/db.ts";
import { SessionManager } from "../src/session-manager.ts";
import { createHandler } from "../src/server.ts";
import { createAdapterRegistry } from "../src/agents/registry.ts";
import { ModelCatalog } from "../src/models.ts";
import { claudeModelList } from "../src/config.ts";
import "../public/errfmt.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE_CODEX = path.join(here, "fake-codex.mjs"), FAKE_CLAUDE = path.join(here, "fake-claude.mjs");
const ME = (globalThis as any).MaestroErr;

async function setup(extraEnv: Record<string, string> = {}, claudeEnv: NodeJS.ProcessEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-mdl-"));
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-mdlp-"));
  const log = path.join(dir, "codex.log");
  const home = path.join(dir, "home"); fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, "auth.json"), "{}", { mode: 0o600 });
  const baseEnv = { ...process.env, CODEX_HOME: home, FAKE_CODEX_LOG: log, FAKE_CODEX_STATE: path.join(dir, "st.json"), ...extraEnv,
    MAESTRO_CHILD_ENV_PASSTHROUGH: ["FAKE_CODEX_LOG", "FAKE_CODEX_STATE", ...Object.keys(extraEnv)].join(",") };
  const store = new Store(path.join(dir, "t.db"));
  const manager = new SessionManager({ store, dataDir: dir, claudeBin: FAKE_CLAUDE,
    adapters: createAdapterRegistry({ dataDir: dir, claudeBin: FAKE_CLAUDE, codexBin: FAKE_CODEX, baseEnv }) });
  let now = 1_000_000;
  const models = new ModelCatalog({ adapters: manager.adapters, env: claudeEnv, now: () => now });
  const srv = http.createServer(createHandler({ store, manager, token: "tk", models }));
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(srv.address() as any).port}`;
  const h = { authorization: "Bearer tk", "content-type": "application/json" };
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []).filter((c) => c.method === "model/list");
  const close = async () => { srv.closeAllConnections(); srv.close(); await manager.shutdown(); store.close(); };
  return { base, h, proj, calls, close, tick: (ms: number) => { now += ms; } };
}

test("/api/models: auth, validation, codex list from app-server (hidden excluded, paginated), cached ~10 min", async () => {
  const t = await setup({ FAKE_CODEX_MODEL_PAGE: "1" });
  try {
    assert.equal((await fetch(t.base + "/api/models?agent=codex")).status, 401);
    assert.equal((await fetch(t.base + "/api/models?agent=nope", { headers: t.h })).status, 400);
    const r = await (await fetch(t.base + "/api/models?agent=codex", { headers: t.h })).json();
    assert.equal(r.source, "app-server"); assert.equal(r.error, undefined);
    assert.deepEqual(r.models.map((m: any) => m.id), ["gpt-fake", "gpt-fake-mini"]);
    assert.equal(r.models[0].isDefault, true); assert.equal(r.models[0].label, "GPT-Fake");
    assert.equal(t.calls().length, 2); // two pages
    assert.ok(t.calls().every((c) => c.params.includeHidden === false));
    await fetch(t.base + "/api/models?agent=codex", { headers: t.h });
    assert.equal(t.calls().length, 2); // cached
    t.tick(9 * 60_000);
    await fetch(t.base + "/api/models?agent=codex", { headers: t.h });
    assert.equal(t.calls().length, 2);
    t.tick(2 * 60_000);
    await fetch(t.base + "/api/models?agent=codex", { headers: t.h });
    assert.equal(t.calls().length, 4); // expired -> refetched
  } finally { await t.close(); }
});

test("/api/models codex: app-server error -> empty list + error note; create validation skipped", async () => {
  const t = await setup({ FAKE_CODEX_MODEL_LIST_FAIL: "1" });
  try {
    const r = await (await fetch(t.base + "/api/models?agent=codex", { headers: t.h })).json();
    assert.deepEqual(r.models, []); assert.equal(r.source, "unavailable"); assert.match(r.error, /could not fetch/);
    const c = await fetch(t.base + "/api/sessions", { method: "POST", headers: t.h, body: JSON.stringify({ cwd: t.proj, agent: "codex", model: "whatever" }) });
    assert.equal(c.status, 201);
  } finally { await t.close(); }
});

test("/api/models codex: unreachable app-server binary -> fallback, not a 500", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-mdl2-"));
  const store = new Store(path.join(dir, "t.db"));
  const manager = new SessionManager({ store, dataDir: dir, claudeBin: FAKE_CLAUDE,
    adapters: createAdapterRegistry({ dataDir: dir, claudeBin: FAKE_CLAUDE, codexBin: path.join(dir, "no-such-codex") }) });
  try {
    const l = await new ModelCatalog({ adapters: manager.adapters }).get("codex");
    assert.deepEqual(l.models, []); assert.ok(l.error);
  } finally { await manager.shutdown(); store.close(); }
});

test("/api/models claude: static default + aliases; MAESTRO_CLAUDE_MODELS overrides", async () => {
  const a = await setup();
  try {
    const r = await (await fetch(a.base + "/api/models?agent=claude", { headers: a.h })).json();
    assert.equal(r.source, "static");
    assert.deepEqual(r.models.map((m: any) => m.id), ["", "opus", "sonnet", "haiku"]);
    assert.equal(r.models[0].isDefault, true);
    assert.equal(a.calls().length, 0); // never touches codex
  } finally { await a.close(); }
  const b = await setup({}, { MAESTRO_CLAUDE_MODELS: " sonnet, claude-x ,,sonnet" });
  try {
    const r = await (await fetch(b.base + "/api/models?agent=claude", { headers: b.h })).json();
    assert.equal(r.source, "env");
    assert.deepEqual(r.models.map((m: any) => m.id), ["", "sonnet", "claude-x"]);
  } finally { await b.close(); }
  assert.equal(claudeModelList({}).models.length, 4);
});

test("create session: codex model validated against the list (400 lists valid ids), empty/valid ok, claude unchecked", async () => {
  const t = await setup();
  try {
    const post = (b: object) => fetch(t.base + "/api/sessions", { method: "POST", headers: t.h, body: JSON.stringify({ cwd: t.proj, ...b }) });
    const bad = await post({ agent: "codex", model: "gpt-6" });
    assert.equal(bad.status, 400);
    const msg = (await bad.json()).error;
    assert.match(msg, /'gpt-6'/); assert.match(msg, /gpt-fake, gpt-fake-mini/);
    assert.equal((await post({ agent: "codex", model: "gpt-fake-mini" })).status, 201);
    assert.equal((await post({ agent: "codex", model: "" })).status, 201);
    assert.equal((await post({ agent: "codex" })).status, 201);
    assert.equal((await post({ agent: "claude", model: "anything-goes" })).status, 201);
  } finally { await t.close(); }
});

test("error formatter: Codex model_not_found body -> one line with status, code, hint; raw JSON kept for details", () => {
  const body = { error: { message: "The 'gpt-6' model is not supported when using Codex with a ChatGPT account.", type: "invalid_request_error", code: "model_not_found", subreason: "model_not_in_accessible_catalog" } };
  const f = ME.format({ turn_status: "failed", error: { message: "unexpected status 400 Bad Request: " + JSON.stringify(body), codexErrorInfo: "other" } });
  assert.equal(f.line, "The 'gpt-6' model is not supported when using Codex with a ChatGPT account. (HTTP 400, model_not_found, model_not_in_accessible_catalog) - pick a model from the list");
  assert.equal(f.hint, "pick a model from the list");
  assert.deepEqual(JSON.parse(f.details), body);
  // nested: message is itself a JSON string holding {error:{message}}
  const g = ME.format({ codex_error: { message: JSON.stringify({ status: 429, error: { message: "slow down", code: "rate_limit_exceeded" } }) } });
  assert.equal(g.line, "slow down (HTTP 429, rate_limit_exceeded)");
  assert.equal(g.hint, null);
  // Claude: result text with "API Error: 404 {...}"
  const c = ME.format({ subtype: "success", result: 'API Error: 404 {"type":"error","error":{"type":"not_found_error","message":"model: foo"}}' });
  assert.equal(c.line, "model: foo (HTTP 404, not_found_error)");
  // no JSON body -> null (caller falls back to the old rendering)
  assert.equal(ME.format({ stderr: "boom" }), null);
  assert.equal(ME.format({ error: { message: "plain failure" } }), null);
  assert.equal(ME.format({ error: { message: "bad { not json }" } }), null);
});

test("errfmt: start_failed / send_failed payloads become one readable line, raw payload under details", () => {
  const f = ME.format({ start_failed: "The saved Codex conversation is gone. use \"Continue in new session\" from the menu", agent: "codex", wake: true });
  assert.match(f.line, /^Could not wake this Codex session: The saved Codex conversation is gone/);
  assert.equal(f.hint, "Continue in new session");
  assert.match(f.details, /"start_failed"/);
  assert.match(ME.format({ start_failed: "spawn ENOENT", agent: "claude", wake: false }).line, /^Could not start this Claude session: spawn ENOENT$/);
  assert.match(ME.format({ send_failed: "boom" }).line, /^Could not send the message: boom$/);
  assert.equal(ME.format({ stderr: "x" }), null);
});
