// Real end-to-end run of M3 step 1 against the installed CLIs (subscription login, no API keys):
// a chat session calls spawn_subsession, the worker runs in a real git worktree of a scratch repo, its write goes
// through the approval flow (M3 step 2a: auto-allowed by the policy inside the worktree; other cards approved here via the API), it calls report_result, and the parent is woken by
// wake_when_done. Plus negative checks on identity / descendant scoping that need no model turns.
// Usage: node scripts/e2e-subsession-real.ts <scratch-dir> [claude|codex|both] [codex-model]
// The daemon runs in-process (scripts/inproc-daemon.ts) on a random loopback port with <scratch>/data as data dir.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startDaemon } from "./inproc-daemon.ts";

const scratch = path.resolve(process.argv[2] ?? "");
if (!process.argv[2]) { console.error("usage: e2e-subsession-real.ts <scratch-dir> [claude|codex|both] [codex-model]"); process.exit(2); }
const which = process.argv[3] ?? "both";
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);
const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();

const repo = path.join(scratch, "repo");
if (!fs.existsSync(path.join(repo, ".git"))) {
  fs.mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "README.md"), "scratch repo for maestro-ai e2e\n");
  git(repo, "add", ".");
  execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@localhost", "commit", "-q", "-m", "init"], { cwd: repo });
}
const daemon = await startDaemon({ dataDir: path.join(scratch, "data"), env: { MAESTRO_IDLE_MINUTES: "10" } });
const base = daemon.base, auth = { authorization: `Bearer ${daemon.token}` };
const get = async (p: string) => (await fetch(base + p, { headers: auth })).json();
const postRaw = (p: string, b: unknown, h: Record<string, string> = auth) => fetch(base + p, { method: "POST", headers: { ...h, "content-type": "application/json" }, body: JSON.stringify(b) });
const post = async (p: string, b: unknown) => { const r = await postRaw(p, b); const j = await r.json(); if (!r.ok) throw new Error(`${p}: ${r.status} ${JSON.stringify(j)}`); return j; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tokens = new Set<string>();
const tokenOf = (id: string) => { const t = (daemon.manager as any).tokenOf.get(id) as string | undefined; if (t) tokens.add(t); return t; };
const harvest = setInterval(() => { for (const t of (daemon.manager as any).tokenOf.values()) tokens.add(t); }, 200);
const mcp = async (token: string, name: string, args: unknown) => {
  const r = await fetch(base + "/mcp", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
  return { status: r.status, body: r.status === 200 ? await r.json() : null };
};

let ok = true;
const check = (name: string, cond: boolean) => { log(cond ? "PASS" : "FAIL", name); ok &&= cond; };

/** Approve requests of `childId` that only touch hello.txt; deny anything else. */
function decide(a: any): boolean {
  const s = JSON.stringify(a.input ?? {});
  return /hello\.txt/.test(s) && !/push|rm -|curl|wget/.test(s);
}

async function runCase(agent: "claude" | "codex", model: string | undefined, name: string) {
  log(`---- ${agent} (${model || "default"}) ----`);
  const parent = await post("/api/sessions", { cwd: repo, name: `${agent}-chat`, agent, model });
  check(`${agent}: parent is a chat session with the spawn tool set`, parent.role === "chat" && parent.toolset.mcp_tools.includes("maestro-ai.spawn_subsession"));
  const task = "Create a file named hello.txt containing exactly the text hi (one line) in your current working directory. "
    + "Then call the report_result tool with status done and a one-sentence summary. Do nothing else.";
  const prompt = `Call the spawn_subsession tool exactly once with name "${name}", wake_when_done true, and this task: "${task}" `
    + "Do not do the task yourself. After the tool call reply with just the word SPAWNED. "
    + "Later, when you receive a message starting with [subsession, reply with RESULT: followed by its summary, and nothing else.";
  await post(`/api/sessions/${parent.id}/messages`, { text: prompt });
  const t0 = Date.now();
  let child: any = null;
  const decisions: string[] = [];
  let woke = false, parentResult = "";
  while (Date.now() - t0 < 300_000) {
    await sleep(1000);
    const st = await get("/api/state");
    child ??= st.sessions.find((s: any) => s.parent_session_id === parent.id && s.name === name) ?? null;
    if (child) tokenOf(child.id);
    tokenOf(parent.id);
    for (const a of st.approvals) {
      if (!child || a.sessionId !== child.id) { log("unexpected approval on", a.sessionId === parent.id ? "parent" : a.sessionId, a.toolName, JSON.stringify(a.input).slice(0, 160)); continue; }
      const allow = decide(a);
      decisions.push(`${allow ? "ALLOW" : "DENY"} ${a.toolName} ${JSON.stringify(a.input).slice(0, 200)}`);
      log("approval on child", decisions.at(-1));
      await post(`/api/sessions/${a.sessionId}/permissions/${encodeURIComponent(a.requestId)}`, { allow });
    }
    const pev = await get(`/api/sessions/${parent.id}/events`);
    const wakeIdx = pev.findIndex((e: any) => e.kind === "user_msg" && e.trigger === "wake");
    if (wakeIdx >= 0) {
      woke = true;
      const after = pev.slice(wakeIdx);
      const r = after.find((e: any) => e.kind === "assistant_msg");
      if (r && after.some((e: any) => e.kind === "usage")) { parentResult = r.text; break; }
    }
    if (pev.some((e: any) => e.kind === "error")) log("parent error", JSON.stringify(pev.filter((e: any) => e.kind === "error").map((e: any) => e.payload)).slice(0, 500));
  }
  const pev = await get(`/api/sessions/${parent.id}/events`);
  const spawnUse = pev.find((e: any) => e.kind === "tool_use" && /spawn_subsession/.test(JSON.parse(e.payload).name));
  log("parent tool_use", spawnUse ? spawnUse.payload.slice(0, 400) : "(none)");
  check(`${agent}: parent called spawn_subsession`, !!spawnUse);
  check(`${agent}: child created`, !!child);
  if (!child) return null;
  const c = await get(`/api/sessions/${child.id}`);
  const wt = path.join(repo, ".maestro-ai", "worktrees", name);
  log("child", JSON.stringify({ id: c.id, role: c.role, agent: c.agent, model: c.model, cwd: c.cwd, branch: c.branch, status: c.status, report: c.report }));
  check(`${agent}: child is a worker in the worktree on maestro/${name}`, c.role === "worker" && c.cwd === wt && c.branch === `maestro/${name}`);
  const autoAllowed = (await get(`/api/sessions/${child.id}/events`)).some((e: any) => e.kind === "approval_resp" && JSON.parse(e.payload).auto
    && JSON.parse(e.payload).behavior === "allow" && /hello\.txt/.test(e.text ?? ""));
  // M3 step 2a: a write inside the worker's own worktree is auto-allowed by the policy (no card)
  check(`${agent}: write went through the approval flow (card allowed or auto-allowed by the policy)`, decisions.some((d) => d.startsWith("ALLOW")) || autoAllowed);
  const hello = path.join(wt, "hello.txt");
  check(`${agent}: hello.txt in the worktree contains hi`, fs.existsSync(hello) && fs.readFileSync(hello, "utf8").trim() === "hi");
  check(`${agent}: main working tree untouched`, !fs.existsSync(path.join(repo, "hello.txt")) && git(repo, "status", "--porcelain") === "");
  check(`${agent}: report_result recorded`, c.report?.status === "done");
  const notice = pev.find((e: any) => e.kind === "user_msg" && e.trigger === "wake");
  log("wake notice", notice?.text);
  check(`${agent}: parent woken by wake_when_done (<= 500 chars)`, woke && !!notice && notice.text.length <= 500);
  log("parent reply after wake", JSON.stringify(parentResult));
  check(`${agent}: parent saw the result`, /RESULT/i.test(parentResult));
  const cev = await get(`/api/sessions/${child.id}/events`);
  log("child tools", cev.filter((e: any) => e.kind === "tool_use").map((e: any) => { const p = JSON.parse(e.payload); return `${p.name} ${JSON.stringify(p.input).slice(0, 100)}`; }));
  log("child init", cev.filter((e: any) => e.kind === "status" && JSON.parse(e.payload).init).map((e: any) => e.payload.slice(0, 400)));
  return { parent, child: c };
}

try {
  log("repo", repo, "daemon", base);
  // API-level negatives
  const w = await postRaw("/api/sessions", { cwd: repo, role: "worker" });
  check("POST /api/sessions role=worker -> 400", w.status === 400);
  log("400 body", (await w.json()).error);

  const results: Record<string, any> = {};
  if (which === "claude" || which === "both") results.claude = await runCase("claude", "haiku", "hello-claude");
  if (which === "codex" || which === "both") {
    let model = process.argv[4];
    if (!model) {
      const list = await get("/api/models?agent=codex");
      const vis = (list.models ?? []).filter((m: any) => m.id);
      model = (vis.find((m: any) => /mini|nano|spark|luna/i.test(m.id)) ?? vis.find((m: any) => m.isDefault) ?? vis[0])?.id;
      log("codex models", vis.map((m: any) => m.id).join(", "), "-> using", model);
    }
    results.codex = await runCase("codex", model, "hello-codex");
  }

  // identity negatives with real tokens (no model turns)
  const anyParent = results.claude?.parent ?? results.codex?.parent;
  const anyChild = results.claude?.child ?? results.codex?.child;
  if (anyParent && anyChild) {
    const pt = tokenOf(anyParent.id), ct = tokenOf(anyChild.id);
    if (ct) {
      const r = await mcp(ct, "list_children", {});
      check("worker cannot call chat-only tools", r.body?.result?.isError === true && /not available to worker/.test(r.body.result.content[0].text));
      check("per-session credential rejected by the web API", (await fetch(base + "/api/state", { headers: { authorization: `Bearer ${ct}` } })).status === 401);
    } else log("child token not live (process stopped); worker-tool negative skipped");
    // an unrelated chat session (fresh, no model turn needed: started with an empty process) cannot touch the child
    const other = daemon.manager.createSession({ cwd: repo, name: "outsider", model: "haiku" });
    daemon.manager.sendMessage(other.id, "Reply with just OK.");
    for (let i = 0; i < 60 && !tokenOf(other.id); i++) await sleep(250);
    const ot = tokenOf(other.id)!;
    for (const [tool, args] of [["read_session", { session_id: anyChild.id }], ["stop_session", { session_id: anyChild.id }], ["send_to_session", { session_id: anyChild.id, message: "x" }]] as const) {
      const r = await mcp(ot, tool, args);
      check(`non-ancestor chat cannot ${tool}`, r.body?.result?.isError === true && /own descendants/.test(r.body.result.content[0].text));
    }
    if (pt) {
      const r = await mcp(pt, "read_session", { session_id: anyChild.id });
      check("parent can read its own child", r.body?.result?.isError !== true);
    }
    check("UI token rejected by /mcp", (await fetch(base + "/mcp", { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: "{}" })).status === 401);
  }
  if (results.claude && results.codex) {
    const ct = tokenOf(results.codex.parent.id);
    if (ct) {
      const r = await mcp(ct, "read_session", { session_id: results.claude.child.id });
      check("codex parent cannot read the claude parent's child", r.body?.result?.isError === true);
    }
  }
} catch (e) {
  ok = false; console.error(e);
} finally {
  clearInterval(harvest);
  await daemon.stop();
  // the per-session tokens must not appear in anything we or the CLIs persisted
  const roots = [path.join(scratch, "data"), repo, path.join(os.homedir(), ".codex", "sessions"), path.join(os.homedir(), ".claude", "projects")];
  const hits: string[] = [];
  const since = Date.now() - 60 * 60_000;
  const walk = (d: string) => {
    let ents: fs.Dirent[] = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) { if (e.name !== ".git") walk(f); continue; }
      try { const st = fs.statSync(f); if (st.mtimeMs < since || st.size > 50_000_000) continue; const txt = fs.readFileSync(f, "utf8"); for (const t of tokens) if (txt.includes(t)) hits.push(f); } catch {}
    }
  };
  for (const r of roots) walk(r);
  log(`token scan: ${tokens.size} tokens, files containing one:`, hits.length ? hits : "none");
  check("per-session tokens not persisted (data dir, repo, recent ~/.codex/sessions, ~/.claude/projects)", hits.length === 0);
  log(ok ? "E2E PASS" : "E2E FAIL");
  process.exit(ok ? 0 : 1);
}
