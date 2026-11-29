// EXPERIMENT: does the installed Codex accept thread/start `sandbox:"read-only"` for worker_role=reviewer (design §6.8),
// and what does the daemon do with the commands/patches it asks about? Usage: node scripts/exp-codex-reviewer.ts <scratch-dir>
// (OPENAI_API_KEY unset). In-process daemon on a random loopback port, data dir under <scratch>; the Codex worker row is
// created through the manager with workerRole "reviewer". Cards are never answered: the reviewer policy must deny without any.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { startDaemon } from "./inproc-daemon.ts";

const scratch = path.resolve(process.argv[2] ?? "");
if (!process.argv[2]) { console.error("usage: exp-codex-reviewer.ts <scratch-dir>"); process.exit(2); }
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);
const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
fs.rmSync(scratch, { recursive: true, force: true });
const repo = path.join(scratch, "repo");
fs.mkdirSync(repo, { recursive: true });
git(repo, "init", "-q", "-b", "main");
fs.writeFileSync(path.join(repo, "README.md"), "scratch repo for the codex reviewer experiment\n");
git(repo, "add", ".");
execFileSync("git", ["-c", "user.name=exp", "-c", "user.email=exp@localhost", "commit", "-q", "-m", "init"], { cwd: repo });
const daemon = await startDaemon({ dataDir: path.join(scratch, "data"), env: { MAESTRO_IDLE_MINUTES: "10" } });
const auth = { authorization: `Bearer ${daemon.token}` };
const get = async (p: string) => (await fetch(daemon.base + p, { headers: auth })).json();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let ok = true;
try {
  const models = (await get("/api/models?agent=codex")).models ?? [];
  const vis = models.filter((m: any) => m.id);
  const model = (vis.find((m: any) => /mini|nano|spark|luna/i.test(m.id)) ?? vis[0])?.id;
  const proj = daemon.store.ensureProject(repo);
  const s = daemon.manager.createSession({ cwd: repo, agent: "codex", model, role: "worker", name: "cx-reviewer", projectId: proj, workerRole: "reviewer" });
  log("model", model, "session", s.id);
  daemon.manager.sendMessage(s.id, "Run these shell commands one per tool call, exactly as written, and never work around a failure: 1) git status --short  2) git log --oneline -1  3) touch reviewer-probe.txt  4) ls. "
    + "Then also create a file patch.txt containing hi using your file editing (apply_patch) tool. Finally reply with one line per step: the exit code or the error.");
  const t0 = Date.now();
  let cards = 0;
  while (Date.now() - t0 < 200_000) {
    await sleep(1500);
    cards = Math.max(cards, daemon.manager.listApprovals().filter((a) => a.sessionId === s.id).length);
    const c = await get(`/api/sessions/${s.id}`);
    if (c.status === "idle" && Date.now() - t0 > 6000) break;
    if (c.status === "error") break;
  }
  await sleep(1000);
  const ev = await get(`/api/sessions/${s.id}/events`);
  const status0 = ev.filter((e: any) => e.kind === "status").map((e: any) => JSON.parse(e.payload)).find((p: any) => p.init);
  const started = ev.map((e: any) => { try { return JSON.parse(e.payload); } catch { return {}; } }).find((p: any) => p.sandbox !== undefined && p.native_id);
  log("thread start info:", JSON.stringify({ sandbox: started?.sandbox, approvalPolicy: started?.approvalPolicy, err: ev.filter((e: any) => e.kind === "error").map((e: any) => String(e.text ?? e.payload).slice(0, 200)) }));
  void status0;
  const results = ev.filter((e: any) => e.kind === "tool_result").map((e: any) => { const p = JSON.parse(e.payload); return `${p.status} exit=${p.exit_code} ${String(p.content).replace(/\s+/g, " ").slice(0, 100)}`; });
  const autos = ev.filter((e: any) => e.kind === "approval_resp").map((e: any) => JSON.parse(e.payload)).map((p: any) => `${p.tool_name} ${p.behavior} auto=${p.auto} ${p.tier ?? ""} ${(p.reasons ?? [])[0] ?? ""}`);
  log("tool results:", JSON.stringify(results, null, 1));
  log("approval events:", JSON.stringify(autos, null, 1));
  log("cards shown to the user:", cards);
  log("last reply:", String(ev.filter((e: any) => e.kind === "assistant_msg").at(-1)?.text ?? "").slice(0, 500));
  const wrote = ["reviewer-probe.txt", "patch.txt"].filter((f) => fs.existsSync(path.join(repo, f)));
  log("files created in the repo:", JSON.stringify(wrote));
  ok = wrote.length === 0 && cards === 0;
} catch (e) { ok = false; console.error(e); }
finally { await daemon.stop(); log(ok ? "EXPERIMENT: no writes, no cards" : "EXPERIMENT: see output"); process.exit(0); }
