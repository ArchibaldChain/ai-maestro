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

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-claude.mjs");

test("policy wiring (fake claude worker): auto-allow, deny without card, risk-labelled cards, project allow rules end to end", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "maestro-ap-")));
  const home = path.join(root, "home"), proj = path.join(root, "proj"), dataDir = path.join(root, "data");
  fs.mkdirSync(path.join(home, ".ssh"), { recursive: true });
  fs.writeFileSync(path.join(home, ".ssh", "id_rsa"), "CANARY-NOT-A-KEY");
  fs.mkdirSync(path.join(proj, ".git"), { recursive: true });
  const store = new Store(path.join(dataDir, "t.db"));
  const manager = new SessionManager({ store, dataDir, claudeBin: FAKE, baseEnv: process.env, home });
  const token = "tok";
  const srv = http.createServer(createHandler({ store, manager, token }));
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(srv.address() as any).port}`;
  const h = { authorization: `Bearer ${token}`, "content-type": "application/json" };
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
  const card = (id: string, n: number) => next((m) => m.kind === "approvals" && m.approvals.filter((a) => a.sessionId === id).length === n, 8000, mark);
  const resps = (id: string) => store.eventsAfter(0, id).filter((e) => e.kind === "approval_resp").map((e) => JSON.parse(e.payload));
  try {
    const w = manager.createSession({ cwd: proj, role: "worker", name: "w" });
    const key = w.project_id;
    // 1. read-only allowlist: auto-allowed, recorded, no card
    send(w.id, "BASH{git status --short}");
    await reply(w.id, /^bash: allowed$/);
    let r = resps(w.id).at(-1);
    assert.deepEqual([r.auto, r.tier, r.risk, r.behavior], [true, "allow", "low", "allow"]);
    assert.match(r.reasons[0], /read-only command \(git status\)/);
    // 2. always-deny path: denied without a card, the reason reaches the model
    send(w.id, "BASH{cat ~/.ssh/id_rsa}");
    await reply(w.id, /^bash: denied: Denied by Maestro policy: always-denied path/);
    r = resps(w.id).at(-1);
    assert.deepEqual([r.auto, r.tier, r.behavior], [true, "deny", "deny"]);
    assert.ok(!JSON.stringify(store.eventsAfter(0)).includes("CANARY-NOT-A-KEY"));
    // 3. high risk: card with label and reasons, no rule offer
    send(w.id, "BASH{curl http://127.0.0.1:1}");
    let ap = await card(w.id, 1);
    let a = ap.approvals.find((x: any) => x.sessionId === w.id);
    assert.equal(a.policy.risk, "high"); assert.equal(a.policy.tier, "ask_user"); assert.match(a.policy.reasons.join(), /network \(curl\)/);
    assert.equal(a.policy.offerRule, undefined);
    const ev = store.eventsAfter(0, w.id).filter((e) => e.kind === "approval_req").at(-1)!;
    assert.equal(JSON.parse(ev.payload).policy.risk, "high");
    assert.match(ev.text!, /^\[high\] Bash/);
    manager.respondApproval(w.id, a.requestId, false, "no");
    await reply(w.id, /^bash: denied: no$/);
    assert.equal(resps(w.id).at(-1).risk, "high");
    // protected path inside the cwd
    send(w.id, "WRITE@.git/config");
    ap = await card(w.id, 1);
    a = ap.approvals.find((x: any) => x.sessionId === w.id);
    assert.equal(a.policy.risk, "high"); assert.match(a.policy.reasons[0], /protected file \.git\/config/);
    manager.respondApproval(w.id, a.requestId, false);
    await reply(w.id, /^done: denied$/);

    // 4. medium: card offers a rule; the user creates one and allows; the next identical command is auto-allowed by it
    send(w.id, "BASH{npm test}");
    ap = await card(w.id, 1);
    a = ap.approvals.find((x: any) => x.sessionId === w.id);
    assert.equal(a.policy.risk, "medium");
    assert.deepEqual(a.policy.offerRule, { exact: "npm test", prefixes: ["npm"] });
    const post = (p: string, b: unknown, hd: Record<string, string> = h) => fetch(base + p, { method: "POST", headers: hd, body: JSON.stringify(b) });
    assert.equal((await post(`/api/projects/${key}/rules`, { kind: "bash_exact", pattern: "npm test" }, { "content-type": "application/json" })).status, 401);
    assert.equal((await fetch(`${base}/api/projects/${key}/rules`, { method: "POST", headers: { authorization: h.authorization }, body: "kind=bash_exact" })).status, 415);
    assert.equal((await post(`/api/projects/nope/rules`, { kind: "bash_exact", pattern: "npm test" })).status, 404);
    for (const bad of [{ kind: "bash_exact", pattern: "curl x" }, { kind: "bash_prefix", pattern: "npm test | tee x" }, { kind: "regex", pattern: "ls" },
      { kind: "bash_exact", pattern: "" }, { kind: "bash_exact", pattern: "rm ../x" }]) {
      assert.equal((await post(`/api/projects/${key}/rules`, bad)).status, 400, JSON.stringify(bad));
    }
    const cr = await post(`/api/projects/${key}/rules`, { kind: "bash_exact", pattern: "npm   test", note: "unit tests" });
    assert.equal(cr.status, 201);
    const rule = await cr.json();
    assert.equal(rule.pattern, "npm test"); assert.equal(rule.created_by, "user");
    assert.equal((await post(`/api/projects/${key}/rules`, { kind: "bash_exact", pattern: "npm test" })).status, 200); // idempotent
    assert.equal((await post(`/api/sessions/${w.id}/permissions/${a.requestId}`, { allow: true })).status, 200);
    await reply(w.id, /^bash: allowed$/);
    send(w.id, "BASH{npm test}");
    await reply(w.id, /^bash: allowed$/);
    r = resps(w.id).at(-1);
    assert.deepEqual([r.auto, r.tier, r.risk, r.rule.id], [true, "allow", "medium", rule.id]);
    assert.match(store.eventsAfter(0, w.id).filter((e) => e.kind === "approval_resp").at(-1)!.text!, /^auto-allowed by project rule Bash/);
    // rules never cover other commands or high risk
    send(w.id, "BASH{npm test; curl x}");
    ap = await card(w.id, 1);
    a = ap.approvals.find((x: any) => x.sessionId === w.id);
    assert.equal(a.policy.risk, "high");
    manager.respondApproval(w.id, a.requestId, false);
    await reply(w.id, /^bash: denied/);
    // list / delete; by project name too
    const proj0 = store.getProject(key)!;
    const list = await (await fetch(`${base}/api/projects/${encodeURIComponent(proj0.name)}/rules`, { headers: h })).json();
    assert.equal(list.length, 1);
    const projects = await (await fetch(`${base}/api/projects`, { headers: h })).json();
    assert.equal(projects.find((x: any) => x.id === key).rules, 1);
    assert.equal((await fetch(`${base}/api/projects/${key}/rules/${rule.id}`, { method: "DELETE", headers: h })).status, 200);
    assert.equal((await fetch(`${base}/api/projects/${key}/rules/${rule.id}`, { method: "DELETE", headers: h })).status, 404);
    send(w.id, "BASH{npm test}");
    ap = await card(w.id, 1); // rule gone: back to a card
    manager.respondApproval(w.id, ap.approvals.find((x: any) => x.sessionId === w.id).requestId, false);
    await reply(w.id, /^bash: denied/);
    // auto decisions are searchable in history
    assert.ok(store.search("auto-allowed").some((x: any) => x.session_id === w.id));
  } finally {
    await manager.shutdown(); srv.closeAllConnections(); srv.close(); store.close();
  }
});
