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
import { isTailscaleIPv4, loadOrCreateToken, tcpProbe } from "../src/net.ts";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-claude.mjs");

/** Minimal SSE reader over fetch (Authorization header; EventSource cannot set headers). */
function sseClient(url: string, headers: Record<string, string>) {
  const msgs: { event: string; id?: string; data: any }[] = [];
  const waiters: [(m: any) => boolean, (m: any) => void][] = [];
  const ac = new AbortController();
  (async () => {
    const r = await fetch(url, { headers, signal: ac.signal });
    const dec = new TextDecoder();
    let buf = "";
    for await (const chunk of r.body as any) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        const m: any = { event: "message" };
        for (const l of block.split("\n")) {
          if (l.startsWith("event: ")) m.event = l.slice(7);
          else if (l.startsWith("id: ")) m.id = l.slice(4);
          else if (l.startsWith("data: ")) m.data = JSON.parse(l.slice(6));
        }
        if (m.data === undefined) continue;
        msgs.push(m);
        for (const w of [...waiters]) if (w[0](m)) { waiters.splice(waiters.indexOf(w), 1); w[1](m); }
      }
    }
  })().catch(() => {});
  const next = (pred: (m: any) => boolean, ms = 5000) => {
    const hit = msgs.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise<any>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("sse timeout")), ms);
      waiters.push([pred, (m) => { clearTimeout(t); resolve(m); }]);
    });
  };
  return { msgs, next, close: () => ac.abort() };
}

test("HTTP + SSE: auth, create session, stream, approval allow/deny, usage, rate limit, dev-mode restart with --resume", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-srv-"));
  const projDir = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-proj-"));
  const fakeLog = path.join(dataDir, "fake.log");
  const { token, created } = loadOrCreateToken(path.join(dataDir, "token"));
  assert.ok(created);
  assert.equal(fs.statSync(path.join(dataDir, "token")).mode & 0o777, 0o600);
  assert.equal(loadOrCreateToken(path.join(dataDir, "token")).token, token);

  const store = new Store(path.join(dataDir, "t.db"));
  const manager = new SessionManager({ store, dataDir, claudeBin: FAKE,
    baseEnv: { ...process.env, FAKE_CLAUDE_LOG: fakeLog, FAKE_UTIL: "0.96", MAESTRO_CHILD_ENV_PASSTHROUGH: "FAKE_CLAUDE_LOG,FAKE_UTIL", ANTHROPIC_API_KEY: "leak" } });
  const srv = http.createServer(createHandler({ store, manager, token }));
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(srv.address() as any).port}`;
  const auth = { authorization: `Bearer ${token}` };
  const post = (p: string, body: unknown, h: Record<string, string> = auth) =>
    fetch(base + p, { method: "POST", headers: { ...h, "content-type": "application/json" }, body: JSON.stringify(body) });

  try {
    assert.equal((await fetch(base + "/api/state")).status, 401);
    assert.equal((await fetch(base + "/api/state", { headers: { authorization: "Bearer nope" } })).status, 401);
    assert.equal((await fetch(base + "/")).status, 200); // static shell is public, holds no data
    for (const f of ["/brand/logo.png", "/brand/logo-192.png", "/favicon.ico"]) {
      const r = await fetch(base + f);
      assert.equal(r.status, 200, f);
      assert.match(r.headers.get("content-type") ?? "", /^image\//);
    }
    const login = await post("/api/login", { token }, {});
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie")!.split(";")[0];
    assert.match(login.headers.get("set-cookie")!, /HttpOnly; SameSite=Strict/);
    assert.equal((await fetch(base + "/api/state", { headers: { cookie } })).status, 200);
    // non-JSON POST rejected (CSRF guard)
    assert.equal((await fetch(base + "/api/sessions", { method: "POST", headers: auth, body: "cwd=/" })).status, 415);

    const sse = sseClient(base + "/api/stream", auth);
    await sse.next((m) => m.event === "hello");

    const cr = await post("/api/sessions", { cwd: projDir, model: "haiku", devMode: true });
    assert.equal(cr.status, 201);
    const s = await cr.json();
    assert.equal(s.toolset.profile, "dev");
    assert.equal(s.parent_session_id, null);
    assert.equal((await post("/api/sessions", { cwd: "/definitely/not/here" })).status, 400);

    // turn 0: WRITE inside the project dir (dev mode: cwd = project) -> auto-allowed by the policy, no card
    assert.equal((await post(`/api/sessions/${s.id}/messages`, { text: "WRITE please" })).status, 202);
    const auto = await sse.next((m) => m.event === "event" && m.data.kind === "approval_resp" && m.data.session_id === s.id);
    const ap0 = JSON.parse(auto.data.payload);
    assert.equal(ap0.auto, true); assert.equal(ap0.tier, "allow"); assert.equal(ap0.risk, "low"); assert.equal(ap0.behavior, "allow");
    assert.ok(ap0.tool_use_id); assert.match(auto.data.text, /^auto-allowed Write: Writes out\.txt/);
    await sse.next((m) => m.event === "event" && m.data.kind === "assistant_msg" && m.data.text === "done: allowed");
    assert.ok(fs.existsSync(path.join(projDir, "out.txt")));
    assert.ok(!sse.msgs.some((m) => m.event === "approvals" && m.data.approvals.length), "no card for an auto-allowed write");

    // turn 1: WRITE outside the project -> card (risk high) -> allow
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-out-"));
    assert.equal((await post(`/api/sessions/${s.id}/messages`, { text: `WRITE@${outDir}/x.txt please` })).status, 202);
    const ap = await sse.next((m) => m.event === "approvals" && m.data.approvals.length === 1);
    assert.equal(ap.data.approvals[0].policy.risk, "high");
    assert.match(ap.data.approvals[0].policy.summary, /^Outside project: /);
    const reqId = ap.data.approvals[0].requestId;
    assert.equal((await (await fetch(`${base}/api/sessions/${s.id}`, { headers: auth })).json()).status, "awaiting_input");
    assert.equal((await post(`/api/sessions/${s.id}/permissions/${reqId}`, { allow: true })).status, 200);
    assert.equal((await post(`/api/sessions/${s.id}/permissions/${reqId}`, { allow: true })).status, 409);
    await sse.next((m) => m.event === "delta" && m.data.sessionId === s.id);
    await sse.next((m) => m.event === "event" && m.data.kind === "assistant_msg" && m.data.text === "done: allowed");
    await sse.next((m) => m.event === "event" && m.data.kind === "usage");
    const rl = await sse.next((m) => m.event === "rate_limit");
    assert.equal(rl.data.info.unifiedWindows.five_hour.utilization, 0.96);

    // turn 2: WRITE outside -> deny
    await post(`/api/sessions/${s.id}/messages`, { text: `WRITE@${outDir}/y.txt again` });
    const ap2 = await sse.next((m) => m.event === "approvals" && m.data.approvals.length === 1 && m.data.approvals[0].requestId !== reqId);
    await post(`/api/sessions/${s.id}/permissions/${ap2.data.approvals[0].requestId}`, { allow: false, message: "nope" });
    await sse.next((m) => m.event === "event" && m.data.kind === "assistant_msg" && m.data.text === "done: denied");
    await sse.next((m) => m.event === "session" && m.data.session.id === s.id && m.data.session.status === "idle"
      && JSON.parse(m.data.session.total_usage ?? "{}").turns === 3);

    const view = await (await fetch(`${base}/api/sessions/${s.id}`, { headers: auth })).json();
    assert.equal(view.status, "idle");
    assert.ok(view.native_id);
    assert.deepEqual(view.toolset.init_tools, ["Read", "Edit", "Write", "Bash"]);
    assert.equal(view.total_usage.turns, 3);
    assert.equal(view.context_tokens, 1115); // the LAST call (10+100+1000+5), not the per-turn sum (result.usage counts the call twice in the fake)
    assert.equal(view.context_window, 200000); // result.modelUsage[model].contextWindow
    for (let i = 0; i < 40 && !(await (await fetch(`${base}/api/sessions/${s.id}`, { headers: auth })).json()).context_breakdown; i++) await new Promise((r) => setTimeout(r, 100));
    const bd = (await (await fetch(`${base}/api/sessions/${s.id}`, { headers: auth })).json()).context_breakdown; // CLI get_context_usage after the turn (schema v11)
    assert.equal(bd.total, 1200); assert.equal(bd.max, 200000);
    assert.deepEqual(bd.categories.map((c: any) => c.id), ["system_prompt", "messages", "autocompact_buffer", "free_space"]);
    assert.equal(bd.categories[0].color, undefined); // only id/name/tokens/kind are kept

    // event log: kinds and append-only
    const evs = await (await fetch(`${base}/api/sessions/${s.id}/events`, { headers: auth })).json();
    const kinds = new Set(evs.map((e: any) => e.kind));
    for (const k of ["user_msg", "assistant_msg", "tool_use", "tool_result", "approval_req", "approval_resp", "usage", "rate_limit", "status"]) assert.ok(kinds.has(k), k);
    assert.ok(evs.filter((e: any) => e.kind === "user_msg").every((e: any) => e.trigger === "user"));
    assert.throws(() => store.db.exec("DELETE FROM event"), /append-only/);
    assert.ok(fs.existsSync(path.join(dataDir, "sessions", s.id, "raw.jsonl")));

    // SSE resume via Last-Event-ID replays persisted events
    const lastSeq = evs.at(-1).seq;
    const sse2 = sseClient(base + "/api/stream", { ...auth, "last-event-id": String(evs[0].seq) });
    await sse2.next((m) => m.event === "event" && Number(m.id) === lastSeq);
    sse2.close();

    // dev mode off -> process restarted with --resume <native_id> and empty tool set
    const dm = await post(`/api/sessions/${s.id}/dev-mode`, { enabled: false });
    assert.equal((await dm.json()).toolset.profile, "chat");
    await post(`/api/sessions/${s.id}/messages`, { text: "hello" });
    await sse.next((m) => m.event === "event" && m.data.kind === "assistant_msg" && m.data.text === "echo: hello");
    const spawns = fs.readFileSync(fakeLog, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((l) => l.argv);
    assert.equal(spawns.length, 2);
    assert.ok(!spawns[0].argv.includes("--resume"));
    assert.equal(spawns[1].argv[spawns[1].argv.indexOf("--resume") + 1], view.native_id);
    assert.equal(spawns[1].argv[spawns[1].argv.indexOf("--tools") + 1], "");
    assert.ok(spawns.every((sp) => !sp.envHas.ANTHROPIC_API_KEY && !sp.envHas.OPENAI_API_KEY));

    // crash mid-turn -> status error
    await post(`/api/sessions/${s.id}/messages`, { text: "CRASH" });
    await sse.next((m) => m.event === "session" && m.data.session.id === s.id && m.data.session.status === "error");
    sse.close();
  } finally {
    await manager.shutdown();
    srv.closeAllConnections();
    srv.close();
    store.close();
  }
});

test("net helpers: tailscale range, short probe on closed port", async () => {
  assert.ok(isTailscaleIPv4("100.78.68.77"));
  assert.ok(!isTailscaleIPv4("100.10.0.1"));
  assert.ok(!isTailscaleIPv4("10.0.0.1"));
  const t0 = Date.now();
  const open = await tcpProbe("127.0.0.1", 1, 500);
  assert.equal(open, false);
  assert.ok(Date.now() - t0 < 1500);
});

test("daemon restart marks live sessions dormant", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-db-"));
  const st = new Store(path.join(dir, "x.db"));
  const s = st.createSession({ cwd: dir, name: "x", devMode: false });
  st.updateSession(s.id, { status: "running" });
  new SessionManager({ store: st, dataDir: dir, claudeBin: FAKE });
  assert.equal(st.getSession(s.id)!.status, "dormant");
  st.close();
});

test("GET /api/fs/dirs: auth, traversal, symlink escape, roots, hidden, truncation", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-fs-d-"));
  const base0 = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-fs-"));
  const root = fs.realpathSync(base0);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-fs-out-"));
  fs.mkdirSync(path.join(root, "zeta")); fs.mkdirSync(path.join(root, "Alpha", ".git"), { recursive: true });
  fs.mkdirSync(path.join(root, ".hid")); fs.writeFileSync(path.join(root, "secret.txt"), "x");
  fs.mkdirSync(path.join(outside, "inner"));
  fs.symlinkSync(outside, path.join(root, "escape"));
  fs.symlinkSync(path.join(root, "zeta"), path.join(root, "okLink"));
  fs.mkdirSync(path.join(root, "big"));
  for (let i = 0; i < 510; i++) fs.mkdirSync(path.join(root, "big", "d" + String(i).padStart(4, "0")));
  const store = new Store(path.join(dataDir, "t.db"));
  const manager = new SessionManager({ store, dataDir, claudeBin: FAKE, baseEnv: process.env });
  const token = "tok-fs";
  const srv = http.createServer(createHandler({ store, manager, token, fsRoots: [root] }));
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(srv.address() as any).port}`;
  const get = (q: string, auth = true) => fetch(`${base}/api/fs/dirs${q}`, { headers: auth ? { authorization: `Bearer ${token}` } : {} });
  const q = (p: string, extra = "") => `?path=${encodeURIComponent(p)}${extra}`;
  try {
    assert.equal((await get(q(root), false)).status, 401);
    const r = await get(q(root)); assert.equal(r.status, 200);
    const j: any = await r.json();
    assert.equal(j.path, root);
    assert.deepEqual(j.entries.map((e: any) => e.name), ["Alpha", "big", "okLink", "zeta"]); // sorted, no files, no hidden, no escaping link
    assert.equal(j.entries[0].isGitRepo, true); assert.equal(j.entries[3].isGitRepo, false);
    assert.equal(j.parent, null); assert.equal(j.truncated, false);
    assert.ok(!JSON.stringify(j).includes("secret.txt"));
    const h: any = await (await get(q(root, "&hidden=1"))).json();
    assert.ok(h.entries.some((e: any) => e.name === ".hid"));
    assert.equal((await get(q("relative/path"))).status, 400);
    assert.equal((await get(q(root + "/../../etc"))).status, 403);       // traversal resolves outside
    assert.equal((await get(q(path.join(root, "escape")))).status, 403); // symlink escape
    assert.equal((await get(q(path.join(root, "escape", "inner")))).status, 403);
    assert.equal((await get(q(outside))).status, 403);
    assert.equal((await get(q("/proc"))).status, 403);
    assert.equal((await get(q(path.join(root, "nope")))).status, 404);
    assert.equal((await get(q(path.join(root, "secret.txt")))).status, 400);
    const sub: any = await (await get(q(path.join(root, "zeta")))).json();
    assert.equal(sub.parent, root);
    const big: any = await (await get(q(path.join(root, "big")))).json();
    assert.equal(big.entries.length, 500); assert.equal(big.truncated, true);
    // default start with $HOME outside the only root falls back to the root
    const d: any = await (await get("")).json(); assert.ok(d.path === root || d.path === fs.realpathSync(os.homedir()));
  } finally { srv.closeAllConnections(); srv.close(); manager.shutdown?.(); store.close(); }
});

test("/api/state session rows carry parent_session_id and project_name (sidebar tree)", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-tree-"));
  const store = new Store(path.join(dataDir, "t.db"));
  const manager = new SessionManager({ store, dataDir, claudeBin: "/bin/false", baseEnv: process.env });
  const srv = http.createServer(createHandler({ store, manager, token: "tt" }));
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const p = store.createSession({ cwd: dataDir, name: "boss", devMode: false });
    store.createSession({ cwd: dataDir, name: "kid", devMode: false, role: "worker", parentSessionId: p.id });
    const base = `http://127.0.0.1:${(srv.address() as any).port}`;
    const st = await (await fetch(base + "/api/state", { headers: { authorization: "Bearer tt" } })).json();
    const kid = st.sessions.find((s: any) => s.name === "kid");
    assert.equal(kid.parent_session_id, p.id);
    assert.ok(kid.project_name);
    const one = await (await fetch(`${base}/api/sessions/${kid.id}`, { headers: { authorization: "Bearer tt" } })).json();
    assert.equal(one.project_name, kid.project_name);
  } finally { await manager.shutdown(); srv.closeAllConnections(); srv.close(); store.close(); }
});
