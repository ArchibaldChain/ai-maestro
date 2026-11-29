import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../src/db.ts";
import { SessionManager, type LiveMessage } from "../src/session-manager.ts";
import { createHandler } from "../src/server.ts";
import { createAdapterRegistry } from "../src/agents/registry.ts";
import { buildBrief, BRIEF_BUDGET } from "../src/handoff.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(here, "fake-claude.mjs");
const FAKE_CODEX = path.join(here, "fake-codex.mjs");
const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" } }).trim();

function gitRepo() {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "maestro-ho-")));
  git(d, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(d, "a.txt"), "one\n"); git(d, "add", "."); git(d, "commit", "-q", "-m", "first commit");
  fs.writeFileSync(path.join(d, "a.txt"), "one\ntwo\n"); fs.writeFileSync(path.join(d, "b.txt"), "b\n"); git(d, "add", "b.txt");
  return d;
}

async function setup() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-hod-"));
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
    return new Promise<any>((resolve, reject) => { const t = setTimeout(() => reject(new Error("timeout")), ms); waiters.push([pred, (m) => { clearTimeout(t); resolve(m); }]); });
  };
  const reply = (id: string, re: RegExp) => next((m) => m.kind === "event" && m.event.session_id === id && m.event.kind === "assistant_msg" && re.test(m.event.text ?? ""));
  const req = (method: string, p: string, b?: unknown) => fetch(base + p, { method, headers: { authorization: "Bearer ui", "content-type": "application/json" }, body: b ? JSON.stringify(b) : undefined });
  const close = async () => { await manager.shutdown(); srv.closeAllConnections(); srv.close(); store.close(); };
  return { store, manager, req, reply, next, close, dataDir };
}
const tu = (store: Store, id: string, name: string, input: unknown, tid: string) => store.appendEvent({ session_id: id, kind: "tool_use", payload: { id: tid, name, input } });
const tr = (store: Store, id: string, tid: string, content: string) => store.appendEvent({ session_id: id, kind: "tool_result", payload: { tool_use_id: tid, content } });

test("brief: header, live git diff --stat / log, checklist snapshot, last messages, pending question, search_history pointer", async () => {
  const t = await setup();
  const repo = gitRepo();
  try {
    const s = t.manager.createSession({ cwd: repo, name: "work", model: "haiku" });
    const a = t.store.appendEvent.bind(t.store);
    a({ session_id: s.id, kind: "user_msg", payload: { text: "please refactor a.txt" }, text: "please refactor a.txt" });
    a({ session_id: s.id, kind: "assistant_msg", payload: { text: "Done the first part." }, text: "Done the first part." });
    tu(t.store, s.id, "TaskCreate", { subject: "Refactor a.txt" }, "t1"); tr(t.store, s.id, "t1", "Task #1 created successfully");
    tu(t.store, s.id, "TaskCreate", { subject: "Write tests" }, "t2"); tr(t.store, s.id, "t2", "Task #2 created successfully");
    tu(t.store, s.id, "TaskUpdate", { taskId: "1", status: "completed" }, "t3"); tr(t.store, s.id, "t3", "Updated task #1 status");
    const live = t.manager as any;
    // pending question (through the manager so it is a real open question)
    t.manager.sendMessage(s.id, "MCPCALL:ask_user " + JSON.stringify({ question: "Keep the old API?", choices: ["yes", "no"] }));
    for (let i = 0; i < 200 && !t.manager.listApprovals().length; i++) await new Promise((r) => setTimeout(r, 25));
    const b = buildBrief(t.store, s.id, { pending: t.manager.listApprovals() });
    assert.match(b.text, new RegExp(`^# Handoff from session ${s.id} \\(claude/haiku\\)`));
    assert.match(b.text, /## Files changed \(git diff --stat HEAD, live\)\n[\s\S]*a\.txt/);
    assert.match(b.text, /b\.txt/); // staged new file counts
    assert.match(b.text, /## Recent git log \(live\)\n[0-9a-f]+ first commit/);
    assert.match(b.text, /## Current plan \/ todo[^\n]*\n\[x\] Refactor a\.txt\n\[ \] Write tests/);
    assert.match(b.text, /user: please refactor a\.txt\nassistant: Done the first part\./);
    assert.match(b.text, /## Pending question \/ awaiting input\n- question waiting for the user: Keep the old API\? \[yes \| no\]/);
    assert.match(b.text, new RegExp(`search_history \\(session_id="${s.id}"\\)`));
    assert.ok(b.text.length <= BRIEF_BUDGET); assert.equal(b.has_plan, true); assert.equal(b.git, true);
    void live;
  } finally { await t.close(); }
});

test("brief: not a git repo / missing worktree degrade with a note; over budget trims recent messages first and keeps git + plan", async () => {
  const t = await setup();
  const repo = gitRepo();
  try {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-hop-"));
    const p = t.manager.createSession({ cwd: plain, name: "plain" });
    assert.match(buildBrief(t.store, p.id).text, /is not a git repository: no git state/);
    const w = t.store.createSession({ cwd: repo, name: "gone", devMode: false, role: "worker", worktree: path.join(repo, ".maestro-ai", "worktrees", "gone"), branch: "maestro/gone" });
    assert.match(buildBrief(t.store, w.id).text, /worktree .* no longer exists/);

    // budget: many long messages + many changed files
    for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(repo, `file-${"x".repeat(60)}-${i}.txt`), "x\n");
    git(repo, "add", "-A");
    const s = t.manager.createSession({ cwd: repo, name: "big" });
    tu(t.store, s.id, "TaskCreate", { subject: "Keep this plan item" }, "p1"); tr(t.store, s.id, "p1", "Task #1 created");
    for (let i = 0; i < 12; i++) t.store.appendEvent({ session_id: s.id, kind: i % 2 ? "assistant_msg" : "user_msg", payload: { text: "m" }, text: `msg${i} ` + "long ".repeat(200) });
    const full = buildBrief(t.store, s.id, { budget: 100_000 });
    assert.equal(full.messages, 6); assert.equal(full.truncated, false);
    const small = buildBrief(t.store, s.id, { budget: 2500 });
    assert.ok(small.text.length <= 2500, `len ${small.text.length}`);
    assert.ok(small.messages < 6, "messages were trimmed first");
    assert.match(small.text, /## Files changed/); assert.match(small.text, /Keep this plan item/); assert.match(small.text, /^# Handoff from session/);
    assert.equal(small.truncated, true);
    // the newest messages survive, not the oldest
    assert.match(small.text, /msg11/);
    assert.ok(!/msg6 /.test(small.text));
    assert.ok(buildBrief(t.store, s.id).text.length <= BRIEF_BUDGET);
  } finally { await t.close(); }
});

test("continue: preview endpoint, new session with continued_from + edited brief as first message (agent switch), search_history reaches the source chain only", async () => {
  const t = await setup();
  const repo = gitRepo(), other = gitRepo();
  try {
    const src = t.manager.createSession({ cwd: repo, name: "origin" });
    t.manager.sendMessage(src.id, "remember the zebrafish plan");
    await t.reply(src.id, /^echo: remember the zebrafish plan$/);
    const unrelated = t.manager.createSession({ cwd: repo, name: "unrelated" });
    t.manager.sendMessage(unrelated.id, "quokka secrets");
    await t.reply(unrelated.id, /^echo: quokka secrets$/);

    const pv = await (await t.req("GET", `/api/sessions/${src.id}/handoff`)).json();
    assert.match(pv.text, /zebrafish/); assert.equal(pv.source.name, "origin"); assert.equal(pv.budget, 6000);
    assert.equal((await t.req("POST", `/api/sessions/${src.id}/continue`, { brief: "  " })).status, 400);
    assert.equal((await t.req("POST", `/api/sessions/${src.id}/continue`, { brief: "x", project: "nope" })).status, 400);

    const edited = pv.text + "\n\nUser note: also check the logs.";
    const r = await t.req("POST", `/api/sessions/${src.id}/continue`, { brief: edited, agent: "codex", project: other });
    assert.equal(r.status, 400); // projects are chosen among known ones by name or id, not by path
    const pid = t.store.ensureProject(other);
    const ok = await t.req("POST", `/api/sessions/${src.id}/continue`, { brief: edited, agent: "codex", project: pid, name: "next" });
    assert.equal(ok.status, 201);
    const n = await ok.json();
    assert.equal(n.continued_from, src.id); assert.equal(n.agent, "codex"); assert.equal(n.project_id, pid); assert.equal(n.role, "chat");
    for (let i = 0; i < 100 && !t.store.eventsAfter(0, n.id).some((e) => e.kind === "user_msg"); i++) await new Promise((r) => setTimeout(r, 25));
    const first = t.store.eventsAfter(0, n.id).find((e) => e.kind === "user_msg")!;
    assert.equal(first.trigger, "handoff"); assert.equal(first.text, edited);

    // Claude continuation: search_history now reaches the source (not the unrelated session)
    const c = await (await t.req("POST", `/api/sessions/${src.id}/continue`, { brief: "carry on", agent: "claude" })).json();
    t.manager.sendMessage(c.id, 'MCPCALL:search_history {"query":"zebrafish"}');
    const hit: any = await t.reply(c.id, /^mcp search_history: /);
    assert.match(hit.event.text, /zebrafish/); assert.match(hit.event.text, /"session":"origin"/);
    t.manager.sendMessage(c.id, 'MCPCALL:search_history {"query":"quokka"}');
    const miss: any = await t.next((m: any) => m.kind === "event" && m.event.session_id === c.id && m.event.kind === "assistant_msg" && /^mcp search_history: .*quokka/.test(m.event.text ?? ""));
    assert.ok(!/"session":"unrelated"/.test(miss.event.text), "unrelated session is not searchable");
    t.manager.sendMessage(c.id, `MCPCALL:search_history ${JSON.stringify({ query: "zebrafish", session_id: unrelated.id })}`);
    await t.reply(c.id, /^mcp search_history: ERROR Error: no sub-session/);
    assert.deepEqual(t.store.historyScope(c.id), [src.id]);
  } finally { await t.close(); }
});
