// Real end-to-end run (Claude haiku, subscription login, no API keys) of archive_session: a chat parent spawns a worker, the worker
// writes hello.txt (left uncommitted on purpose) and reports done, the parent is woken and archives the worker with archive_session.
// Checks: the worker is archived, who archived it is recorded (decided_by = parent name, trigger tool:archive_session), the tool result
// warns about the uncommitted worktree, worktree + branch are kept, the HTTP archive endpoint still rejects the parent's MCP token.
// Usage: node scripts/e2e-archive-real.ts <scratch-dir>   (npm run e2e:archive -- /var/tmp/maestro-e2e-archive)
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { startDaemon } from "./inproc-daemon.ts";

const scratch = path.resolve(process.argv[2] ?? "");
if (!process.argv[2]) { console.error("usage: e2e-archive-real.ts <scratch-dir>"); process.exit(2); }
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
const post = async (p: string, b: unknown) => { const r = await fetch(base + p, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(b) }); const j = await r.json(); if (!r.ok) throw new Error(`${p}: ${r.status} ${JSON.stringify(j)}`); return j; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let ok = true;
const check = (name: string, cond: boolean) => { log(cond ? "PASS" : "FAIL", name); ok &&= cond; };

try {
  const name = "arc-worker";
  const parent = await post("/api/sessions", { cwd: repo, name: "arc-boss", agent: "claude", model: "haiku" });
  check("parent has archive_session, no delete tool", parent.toolset.mcp_tools.includes("maestro-ai.archive_session") && !parent.toolset.mcp_tools.some((t: string) => /delete/.test(t)));
  const task = "Create a file named hello.txt containing exactly the text hi in your current working directory (do not commit it). Then call report_result with status done and a one-sentence summary. Do nothing else.";
  await post(`/api/sessions/${parent.id}/messages`, { text: `Call spawn_subsession exactly once with name "${name}", wake_when_done true, and this task: "${task}" Do not do the task yourself. Reply with just SPAWNED. `
    + "When you later receive a message starting with [subsession, read its report with read_session; the work is finished and the user has been told, so archive that sub-session with the archive_session tool (session_id from the notice), then reply with just ARCHIVED followed by the tool's result text." });
  let child: any = null, answer = "";
  const t0 = Date.now();
  while (Date.now() - t0 < 300_000) {
    await sleep(1000);
    const st = await get("/api/state");
    child ??= st.sessions.find((s: any) => s.parent_session_id === parent.id && s.name === name) ?? null;
    for (const a of st.approvals) { const allow = /hello\.txt/.test(JSON.stringify(a.input ?? {})); log("approval", a.toolName, allow ? "ALLOW" : "DENY"); await post(`/api/sessions/${a.sessionId}/permissions/${encodeURIComponent(a.requestId)}`, { allow }); }
    const pev = await get(`/api/sessions/${parent.id}/events`);
    const wake = pev.findIndex((e: any) => e.kind === "user_msg" && e.trigger === "wake");
    if (wake >= 0) { const r = pev.slice(wake).find((e: any) => e.kind === "assistant_msg" && /ARCHIVED/.test(e.text ?? "")); if (r) { answer = r.text; break; } }
  }
  log("parent final reply:", answer.slice(0, 600));
  const pev = await get(`/api/sessions/${parent.id}/events`);
  const use = pev.find((e: any) => e.kind === "tool_use" && /archive_session/.test(JSON.parse(e.payload).name));
  const res = pev.find((e: any) => e.kind === "tool_result" && /archived/.test(e.payload) && use && e.seq > use.seq);
  log("tool_use", use?.payload.slice(0, 300)); log("tool_result", res?.payload.slice(0, 700));
  check("parent called archive_session", !!use);
  check("worker created, archived, now hidden from active list", !!child && !!(await get(`/api/sessions/${child.id}`)).archived_at);
  const c = await get(`/api/sessions/${child.id}`);
  check("worker reported done before it was archived", c.report?.status === "done");
  check("session view says archived by the parent", c.archived_by === "arc-boss");
  const ev = (await get(`/api/sessions/${child.id}/events`)).find((e: any) => e.kind === "status" && JSON.parse(e.payload).archived);
  check("archive event: trigger tool:archive_session, decided_by arc-boss", ev?.trigger === "tool:archive_session" && JSON.parse(ev.payload).archived.decided_by === "arc-boss");
  check("tool result warns about the uncommitted worktree", !!res && /uncommitted/.test(res.payload));
  const wt = path.join(repo, ".maestro-ai", "worktrees", name);
  check("worktree and branch kept", fs.existsSync(path.join(wt, "hello.txt")) && git(repo, "branch", "--list", `maestro/${name}`) !== "");
  check("main tree untouched", git(repo, "status", "--porcelain") === "");
  const tok = (daemon.manager as any).tokenOf.get(parent.id) as string | undefined;
  if (tok) {
    const r = await fetch(`${base}/api/sessions/${child.id}/unarchive`, { method: "POST", headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" }, body: "{}" });
    check("HTTP unarchive with the parent's MCP token -> 401", r.status === 401);
  } else log("parent token not live; HTTP negative skipped (covered by npm test)");
} catch (e) {
  ok = false; console.error(e);
} finally {
  await daemon.stop();
  log(ok ? "E2E PASS" : "E2E FAIL");
  process.exit(ok ? 0 : 1);
}
