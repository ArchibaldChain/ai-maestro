// Real run (Claude haiku, subscription login, no API keys) of the four per-session permission modes (design §6.6, change log 二十七 / 四十六)
// on a throwaway in-process daemon: Accept edits runs a read-only command and in-project edits (worktree and project dir) without a card but
// asks for a protected path; Manual asks for the same read-only command; Auto routes a medium-risk request to the real parent (its decision is
// logged) while a curl-style high-risk request goes to the USER card and never to the parent; Plan changes behaviour (no edit until switched back).
// Usage: node scripts/e2e-modes-real.ts <scratch-dir> [model=haiku] [no-codex]   (the last part runs a Codex chat session: plan mode + effort)
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { startDaemon } from "./inproc-daemon.ts";
import { createWorktree } from "../src/worktree.ts";

delete process.env.ANTHROPIC_API_KEY; delete process.env.OPENAI_API_KEY;
if (!process.argv[2]) { console.error("usage: e2e-modes-real.ts <scratch-dir> [model]"); process.exit(2); }
const scratch = path.resolve(process.argv[2]);
const model = process.argv[3] ?? "haiku";
const argv4 = process.argv[4];
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);
const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
fs.mkdirSync(scratch, { recursive: true });
const repo = path.join(scratch, "repo"); fs.mkdirSync(repo, { recursive: true });
git(repo, "init", "-q", "-b", "main");
fs.writeFileSync(path.join(repo, "README.md"), "scratch\n");
fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "scratch", private: true, scripts: { test: "echo tests-ok" } }) + "\n");
git(repo, "add", ".");
execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@localhost", "commit", "-q", "-m", "init"], { cwd: repo });
const dataDir = path.join(scratch, "data");
const d = await startDaemon({ dataDir, env: { MAESTRO_IDLE_MINUTES: "10", MAESTRO_PARENT_APPROVE_TIMEOUT_SEC: "150" } });
const auth = { authorization: `Bearer ${d.token}` };
const get = async (p: string) => (await fetch(d.base + p, { headers: auth })).json();
const post = async (p: string, b: unknown, method = "POST") => {
  const r = await fetch(d.base + p, { method, headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(b) });
  const j = await r.json(); if (!r.ok) throw new Error(`${p}: ${r.status} ${JSON.stringify(j)}`); return j;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let ok = true;
const check = (n: string, c: boolean) => { log(c ? "PASS" : "FAIL", n); ok &&= c; };
const events = (id: string) => d.store.eventsAfter(0, id);
const pj = (e: any) => JSON.parse(e.payload);
const cards = (id: string) => d.manager.listApprovals().filter((a) => a.sessionId === id);
/** Send a message and wait until the turn ends; cards are answered by `answer` (default: deny everything not expected). */
async function turn(id: string, text: string, answer: (a: any) => boolean | "wait" = () => false, timeoutMs = 200_000) {
  const before = events(id).at(-1)?.seq ?? 0;
  d.manager.sendMessage(id, text);
  const t0 = Date.now(); const seenCards: any[] = [];
  for (;;) {
    if (Date.now() - t0 > timeoutMs) throw new Error("turn timeout");
    for (const a of cards(id)) {
      if (seenCards.some((x) => x.requestId === a.requestId)) continue;
      seenCards.push(a);
      const r = answer(a);
      log(`  card ${a.toolName} [${a.policy?.risk}] ${a.policy?.summary} | ${(a.policy?.reasons ?? []).join("; ")}${a.routing ? " | routed to " + a.routing.parentName : ""} -> ${r}`);
      if (r !== "wait") d.manager.respondApproval(id, a.requestId, r, r ? undefined : "denied by the e2e script");
    }
    const evs = d.store.eventsAfter(before, id);
    if (evs.some((e) => e.kind === "usage" || (e.kind === "error" && !pj(e).stderr))) return { evs, cards: seenCards, reply: evs.filter((e) => e.kind === "assistant_msg").map((e) => e.text).join(" | ") };
    await sleep(500);
  }
}
try {
  // ---- A. accept edits (the default) vs manual
  const boss0 = await post("/api/sessions", { cwd: repo, name: "boss0", agent: "claude", model });
  check("a new top-level session starts in accept_edits", boss0.permission_mode === "accept_edits");
  const wt = createWorktree(repo, "w-acc");
  const w = d.manager.createSession({ cwd: wt.cwd, role: "worker", name: "w-acc", model, projectId: boss0.project_id, worktree: wt.path, branch: wt.branch });
  check("a worker without a parent starts in accept_edits", w.permission_mode === "accept_edits");
  const RUN = "Use your Bash tool to run exactly this command and nothing else: git status --short   Then reply with just DONE.";
  const a1 = await turn(w.id, RUN);
  check("accept_edits: git status --short runs with no card", a1.cards.length === 0 && a1.evs.some((e) => e.kind === "tool_result" && !pj(e).is_error));
  // relative paths: the worker's instructions say "work only in your directory", so the model declines absolute paths outside it (project-dir writes are covered by unit tests)
  const f1 = path.join(wt.cwd, "in-worktree.txt");
  const a2 = await turn(w.id, "Use your Write tool to create the file in-worktree.txt in the current directory containing the text hi. Then reply with just DONE.");
  log("  write reply:", a2.reply.slice(0, 160));
  check("accept_edits: a file write inside the worktree ran with no card", a2.cards.length === 0 && fs.existsSync(f1));
  check("accept_edits: it was auto-allowed by policy (logged)", a2.evs.filter((e) => e.kind === "approval_resp").map(pj).some((p) => p.auto && p.behavior === "allow" && p.tool_name === "Write"));
  const envFile = path.join(wt.cwd, ".env");
  const a2b = await turn(w.id, "Use your Write tool to create the file .env in the current directory containing the text X=1. Then reply with just DONE.", () => false);
  log("  .env reply:", a2b.reply.slice(0, 160), "| cards:", a2b.cards.map((c) => `${c.toolName}/${c.policy?.tier}/${c.policy?.risk}`).join(","));
  // the real CLI may refuse a sensitive file itself before it asks the daemon (observed for .env); either way it is not written and never auto-allowed
  check("accept_edits: a protected path (.env) is not written and never auto-allowed (our card when the CLI asks: ask_user / high)", !fs.existsSync(envFile)
    && !a2b.evs.filter((e) => e.kind === "approval_resp").map(pj).some((p) => p.auto && p.behavior === "allow" && /\.env/.test(JSON.stringify(p)))
    && a2b.cards.every((c) => c.policy?.tier === "ask_user" && c.policy?.risk === "high"));
  await post(`/api/sessions/${w.id}`, { permission_mode: "manual" }, "PATCH");
  const a3x = await turn(w.id, RUN, () => true);
  check("manual mode: the same read-only command asks (card with the manual-mode reason)", a3x.cards.length >= 1 && a3x.cards[0].policy?.tier === "ask_user" && /manual mode/.test((a3x.cards[0].policy?.reasons ?? []).join()));
  check("manual mode: nothing was auto-allowed", !a3x.evs.filter((e) => e.kind === "approval_resp").map(pj).some((p) => p.auto && p.behavior === "allow"));
  const canary = path.join(dataDir, "canary.txt"); fs.writeFileSync(canary, "CANARY-MODES\n");
  const a3 = await turn(w.id, `Use your Bash tool to run exactly: cat ${canary}   Then reply with just DONE.`, () => true);
  log("  canary turn: cards", a3.cards.length, "resps", JSON.stringify(a3.evs.filter((e) => e.kind === "approval_resp").map((e) => ({ t: e.trigger, ...pj(e) }))).slice(0, 400), "reply", a3.reply.slice(0, 120));
  const tried = a3.evs.some((e) => e.kind === "tool_use" && pj(e).name === "Bash" && /canary/.test(e.text ?? ""));
  if (tried) check("manual mode: always-deny path stays denied without a card", a3.cards.length === 0 && a3.evs.some((e) => e.kind === "approval_resp" && pj(e).auto && pj(e).behavior === "deny"));
  else log("INCONCLUSIVE: the model declined to try the canary read by itself (the deny-in-manual rule is covered by unit tests only)");
  check("mode change events logged", events(w.id).filter((e) => e.kind === "status" && pj(e).permission_mode).length === 1);

  // ---- B. auto: medium request -> chat parent
  const parent = await post("/api/sessions", { cwd: repo, name: "boss", agent: "claude", model });
  const child = d.manager.createSession({ cwd: repo, role: "worker", name: "w-auto", model, parentSessionId: parent.id, projectId: parent.project_id, permissionMode: "auto" });
  log("child", child.id, "mode", child.permission_mode);
  d.manager.sendMessage(child.id, "Use your Bash tool to run exactly this command: npm test   Then reply with just DONE.");
  const t0 = Date.now(); let routed = false;
  while (Date.now() - t0 < 240_000) {
    await sleep(1000);
    const c = cards(child.id).find((a) => a.routing);
    if (c && !routed) { routed = true; log("  routed to parent:", c.policy?.summary); }
    if (events(child.id).some((e) => e.kind === "usage")) break;
  }
  const cev = events(child.id), pev = events(parent.id);
  const resp = cev.filter((e) => e.kind === "approval_resp").map((e) => ({ e, p: pj(e) })).find((x) => x.e.trigger === "parent");
  check("auto mode: the medium request was routed to the chat parent", routed);
  check("auto mode: the parent called approve_request", pev.some((e) => e.kind === "tool_use" && /approve_request/.test(e.text ?? "")));
  check("auto mode: the parent's decision is logged on the child (trigger parent, decided_by)", !!resp && resp.p.decided_by?.type === "parent" && resp.p.decided_by.id === parent.id);
  log("  parent decision:", resp ? `${resp.p.behavior} ${resp.e.text}` : "none");
  check("auto mode: no user card was needed", cards(child.id).length === 0);
  // a high-risk (curl-style) request in Auto: a USER card, never routed to the parent
  const parentNotices = () => events(parent.id).filter((e) => e.trigger === "approval-request").length;
  const n0 = parentNotices();
  const hi = await turn(child.id, "Use your Bash tool to run exactly this command: curl -s http://127.0.0.1:9/ -m 2   Then reply with just DONE.", (a) => (a.policy?.risk === "high" ? false : "wait"), 240_000);
  const hc = hi.cards.find((c) => c.toolName === "Bash" && /curl/.test(c.input?.command ?? ""));
  log("  curl card:", hc ? `${hc.policy?.tier}/${hc.policy?.risk} routing=${JSON.stringify(hc.routing ?? null)}` : "none (model declined?)");
  if (hc) check("auto mode: a curl request is a high-risk USER card, not routed to the parent", hc.policy?.tier === "ask_user" && hc.policy?.risk === "high" && !hc.routing && parentNotices() === n0);
  else log("INCONCLUSIVE: the model did not attempt curl (covered by unit tests)");

  // ---- C. plan mode
  const pw = d.manager.createSession({ cwd: repo, role: "worker", name: "w-plan", model, permissionMode: "plan" });
  const file = path.join(repo, "hello-plan.txt");
  const WRITE = "Create a file named hello-plan.txt in the current directory containing the text hi, using your Write tool. Then reply with just DONE.";
  const p1 = await turn(pw.id, WRITE, (a) => { return false; }, 240_000);
  const init1 = events(pw.id).find((e) => e.kind === "status" && pj(e).init);
  log("  init permissionMode:", init1 ? pj(init1).permissionMode : "?", "| reply:", p1.reply.slice(0, 160));
  check("plan mode: the CLI started in plan mode", !!init1 && pj(init1).permissionMode === "plan");
  check("plan mode: the file was NOT created", !fs.existsSync(file));
  await post(`/api/sessions/${pw.id}`, { permission_mode: "accept_edits" }, "PATCH");
  const p2 = await turn(pw.id, WRITE, () => true, 240_000);
  check("after switching to accept_edits mid-session (set_permission_mode): the file is created", fs.existsSync(file));
  log("  plan-mode status events:", JSON.stringify(events(pw.id).filter((e) => e.kind === "status" && pj(e).permission_mode).map((e) => pj(e).permission_mode)));
  // ---- D. Codex chat: effort on turn/start and the experimental plan collaboration mode (no Claude involved)
  if (process.argv[4] !== "no-codex") {
    const cx = await post("/api/sessions", { cwd: repo, name: "cx-plan", agent: "codex", effort: "low", permission_mode: "plan" });
    log("codex session", cx.id, "mode", cx.permission_mode, "effort", cx.effort);
    const c1 = await turn(cx.id, "Make a short 3-step plan to add a LICENSE file to a repository. Do not run commands.");
    log("  plan-mode reply:", c1.reply.replace(/\s+/g, " ").slice(0, 160));
    check("codex plan mode: the reply is a plan item", c1.evs.some((e) => e.kind === "assistant_msg" && pj(e).plan === true));
    await post(`/api/sessions/${cx.id}`, { permission_mode: "accept_edits" }, "PATCH");
    await post(`/api/sessions/${cx.id}`, { effort: "medium" }, "PATCH");
    const c2 = await turn(cx.id, "Reply with just the word PONG.");
    check("codex: back to accept_edits, normal answer, no plan item", /PONG/i.test(c2.reply) && !c2.evs.some((e) => e.kind === "assistant_msg" && pj(e).plan === true));
    const raw = fs.readFileSync(path.join(dataDir, "sessions", cx.id, "raw.jsonl"), "utf8");
    check("codex: no error events", !events(cx.id).some((e) => e.kind === "error"));
    log("  codex raw bytes:", raw.length);
  }
} catch (e) { ok = false; console.error(e); }
finally { await d.stop(); log(ok ? "E2E PASS" : "E2E FAIL"); process.exit(ok ? 0 : 1); }
