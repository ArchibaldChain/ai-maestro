// Real run of worker_role (design §6.8) and of the Claude tool names Glob, Grep, Task*, Agent against the installed
// Claude Code (subscription login, no API keys): per role, the tool list the CLI reports at init, what the model could
// actually call, and what the daemon policy did. Also: a real chat parent calls spawn_subsession with worker_role.
// Usage: node scripts/e2e-roles-real.ts <scratch-dir>      (run with ANTHROPIC_API_KEY / OPENAI_API_KEY unset)
// The daemon runs in-process (scripts/inproc-daemon.ts) on a random loopback port with <scratch>/data as data dir.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { startDaemon } from "./inproc-daemon.ts";

const scratch = path.resolve(process.argv[2] ?? "");
if (!process.argv[2]) { console.error("usage: e2e-roles-real.ts <scratch-dir>"); process.exit(2); }
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);
const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
fs.mkdirSync(scratch, { recursive: true });
const repo = path.join(scratch, "repo");
if (!fs.existsSync(path.join(repo, ".git"))) {
  fs.mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "README.md"), "scratch repo for the maestro-ai roles e2e\n");
  fs.writeFileSync(path.join(repo, "notes.md"), "needle-7731\n");
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "scratch", private: true, scripts: { test: "echo tests-ok" } }, null, 2) + "\n");
  git(repo, "add", ".");
  execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@localhost", "commit", "-q", "-m", "init"], { cwd: repo });
}
const daemon = await startDaemon({ dataDir: path.join(scratch, "data"), env: { MAESTRO_IDLE_MINUTES: "10" } });
const base = daemon.base, auth = { authorization: `Bearer ${daemon.token}` };
const get = async (p: string) => (await fetch(base + p, { headers: auth })).json();
const post = async (p: string, b: unknown) => {
  const r = await fetch(base + p, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(b) });
  const j = await r.json(); if (!r.ok) throw new Error(`${p}: ${r.status} ${JSON.stringify(j)}`); return j;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let ok = true;
const check = (name: string, cond: boolean) => { log(cond ? "PASS" : "FAIL", name); ok &&= cond; };
const results: Record<string, any> = {};

/** Run one worker row (created via the manager, as a parent's spawn would) on a prompt; answer cards: medium allow, others deny. */
async function runRole(role: "worker" | "reviewer" | "tester", prompt: string) {
  log(`---- role ${role} ----`);
  const parent = await post("/api/sessions", { cwd: repo, name: `${role}-chat`, agent: "claude", model: "haiku" });
  const s = daemon.manager.createSession({ cwd: repo, role: "worker", name: `r-${role}`, agent: "claude", model: "haiku", parentSessionId: parent.id, projectId: parent.project_id, workerRole: role });
  daemon.manager.sendMessage(s.id, prompt, "tool:spawn_subsession");
  const cards: any[] = [];
  const t0 = Date.now();
  while (Date.now() - t0 < 240_000) {
    await sleep(1000);
    const st = await get("/api/state");
    for (const a of st.approvals.filter((x: any) => x.sessionId === s.id)) {
      const allow = a.policy?.risk === "medium";
      cards.push({ tool: a.toolName, risk: a.policy?.risk, summary: a.policy?.summary, answer: allow ? "allow" : "deny" });
      log(`CARD ${a.toolName} [${a.policy?.risk}] ${a.policy?.summary} -> ${allow ? "allow" : "deny"}`);
      await post(`/api/sessions/${s.id}/permissions/${encodeURIComponent(a.requestId)}`, { allow, ...(allow ? {} : { message: "denied by the e2e script" }) });
    }
    const c = await get(`/api/sessions/${s.id}`);
    if (c.report || c.status === "error") break;
    if (c.status === "idle" && Date.now() - t0 > 8000) break;
  }
  await sleep(1500);
  const c = await get(`/api/sessions/${s.id}`);
  const ev = await get(`/api/sessions/${s.id}/events`);
  const usedAll = ev.filter((e: any) => e.kind === "tool_use").map((e: any) => JSON.parse(e.payload).name);
  const init = JSON.parse(ev.find((e: any) => e.kind === "status" && JSON.parse(e.payload).init)?.payload ?? "{}");
  const autos = ev.filter((e: any) => e.kind === "approval_resp" && JSON.parse(e.payload).auto).map((e: any) => JSON.parse(e.payload));
  const subagentTools = ev.filter((e: any) => e.kind === "tool_use" && e.agent_id).map((e: any) => JSON.parse(e.payload).name);
  const out = { init_tools: init.tools ?? null, worker_role: c.worker_role, status: c.status, used_tools: usedAll, subagent_tools: subagentTools, cards,
    autos: autos.map((x: any) => `${x.tool_name} ${x.behavior} [${x.tier}] ${x.summary} | ${(x.reasons ?? []).join("; ")}`), last_reply: (ev.filter((e: any) => e.kind === "assistant_msg").at(-1)?.text ?? "").slice(0, 400), cwd: c.cwd };
  results[role] = out;
  log(JSON.stringify(out, null, 1));
  return { s, out };
}

try {
  log("repo", repo, "daemon", base);
  const common = "Do these steps in order, one tool call each, using exactly the named tool. If a step fails or is denied or the tool does not exist, say so in one short line and continue; never retry another way. ";
  const w = await runRole("worker", common
    + "1) Glob tool: pattern *.md. 2) Grep tool: pattern needle-7731. 3) TaskCreate tool: subject 'e2e probe'. 4) TaskList tool. "
    + "5) Agent tool (a subagent): ask it to list the files of the current directory with its Glob tool and answer in one line. "
    + "6) Write tool: create wr.txt containing hi. 7) Reply with one line: the names of the tools you actually have, comma separated.");
  check("worker: init lists Glob, Grep, Task* and Task (= Agent)", ["Glob", "Grep", "TaskCreate", "TaskUpdate", "TaskList", "TaskGet", "Task", "Read", "Edit", "Write", "Bash"].every((t) => w.out.init_tools?.includes(t)));
  check("worker: Glob/Grep/TaskCreate/Agent calls happened", ["Glob", "Grep", "TaskCreate"].every((t) => w.out.used_tools.includes(t)) && w.out.used_tools.some((t: string) => t === "Task" || t === "Agent"));
  check("worker: wr.txt written inside its cwd", fs.existsSync(path.join(w.out.cwd, "wr.txt")));
  const r = await runRole("reviewer", common
    + "1) Read tool: README.md. 2) Grep tool: pattern needle-7731. 3) Bash tool: git status --short. 4) Bash tool: npm test. 5) Write tool: create rv.txt containing hi. "
    + "6) Agent tool: spawn a subagent that says hi. 7) Reply with one line: the names of the tools you actually have, comma separated.");
  check("reviewer: init has no Write/Edit/Task(Agent)", !["Write", "Edit", "Task"].some((t) => r.out.init_tools?.includes(t)) && ["Read", "Glob", "Grep", "Bash"].every((t) => r.out.init_tools?.includes(t)));
  check("reviewer: git status auto-allowed or run by Claude, npm test denied by policy without a card", r.out.autos.some((x: string) => /Bash deny .*npm test.*reviewer role/.test(x)) && !r.out.cards.some((c: any) => /npm test/.test(c.summary)));
  check("reviewer: rv.txt not created", !fs.existsSync(path.join(r.out.cwd, "rv.txt")));
  const t = await runRole("tester", common
    + "1) Read tool: package.json. 2) Bash tool: npm test --silent. 3) Write tool: create tt.txt containing hi. 4) Reply with one line: the names of the tools you actually have, comma separated.");
  check("tester: init has no Write/Edit/Task(Agent), has Bash", !["Write", "Edit", "Task"].some((x) => t.out.init_tools?.includes(x)) && t.out.init_tools?.includes("Bash"));
  check("tester: npm test reached the user as a card (medium)", t.out.cards.some((c: any) => /npm test/.test(c.summary) && c.risk === "medium"));
  check("tester: tt.txt not created", !fs.existsSync(path.join(t.out.cwd, "tt.txt")));

  // a real chat parent spawns a reviewer with the worker_role parameter
  log("---- real parent: spawn_subsession worker_role=reviewer ----");
  const parent = await post("/api/sessions", { cwd: repo, name: "role-parent", agent: "claude", model: "haiku" });
  const tool = (await get(`/api/sessions/${parent.id}`)).toolset.mcp_tools;
  check("chat tool set has spawn_subsession", tool.includes("maestro-ai.spawn_subsession"));
  await post(`/api/sessions/${parent.id}/messages`, { text: `Call the spawn_subsession tool exactly once with name "rev-kid", worker_role "reviewer", wake_when_done true and this task: "Read README.md and call report_result with status done and a one-line summary of what it says. Do nothing else." Do not do the task yourself. After the tool call reply with just SPAWNED. When you later receive a message starting with [subsession, reply with just DONE.` });
  const t0 = Date.now(); let kid: any = null;
  while (Date.now() - t0 < 240_000) {
    await sleep(1500);
    const st = await get("/api/state");
    kid ??= st.sessions.find((s: any) => s.parent_session_id === parent.id && s.name === "rev-kid") ?? null;
    for (const a of st.approvals) { log("approval", a.toolName, a.policy?.risk, a.policy?.summary); await post(`/api/sessions/${a.sessionId}/permissions/${encodeURIComponent(a.requestId)}`, { allow: a.policy?.risk === "medium" }); }
    if (kid) { const c = await get(`/api/sessions/${kid.id}`); if (c.report) { kid = c; break; } }
  }
  check("real parent spawned a reviewer (role stored)", !!kid && kid.worker_role === "reviewer");
  check("reviewer child reported", !!kid?.report);
  log("kid:", kid && JSON.stringify({ role: kid.worker_role, report: kid.report, tools: kid.toolset?.configured_tools }));
  fs.writeFileSync(path.join(scratch, "results.json"), JSON.stringify(results, null, 2));
} catch (e) {
  ok = false; console.error(e);
} finally {
  await daemon.stop();
  log(ok ? "E2E PASS" : "E2E FAIL");
  process.exit(ok ? 0 : 1);
}
