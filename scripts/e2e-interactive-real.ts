// Real end-to-end run of interactive sub-sessions against the installed claude CLI (subscription login, no API keys):
// a chat parent calls spawn_subsession {interactive:true} WITHOUT a task, then the user types straight into the child
// (POST /api/sessions/<child>/messages) and the child answers; the parent must not be woken by that message.
// Usage: node scripts/e2e-interactive-real.ts <scratch-dir> [model]   (default haiku; ANTHROPIC_API_KEY/OPENAI_API_KEY must be unset)
import fs from "node:fs";
import path from "node:path";
import { startDaemon } from "./inproc-daemon.ts";

const scratch = path.resolve(process.argv[2] ?? "");
if (!process.argv[2]) { console.error("usage: e2e-interactive-real.ts <scratch-dir> [model]"); process.exit(2); }
const model = process.argv[3] ?? "haiku";
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);
const repo = path.join(scratch, "proj");
fs.mkdirSync(repo, { recursive: true });
const daemon = await startDaemon({ dataDir: path.join(scratch, "data"), env: { MAESTRO_IDLE_MINUTES: "10" } });
const auth = { authorization: `Bearer ${daemon.token}` };
const get = async (p: string) => (await fetch(daemon.base + p, { headers: auth })).json();
const post = async (p: string, b: unknown) => { const r = await fetch(daemon.base + p, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(b) }); const j = await r.json(); if (!r.ok) throw new Error(`${p}: ${r.status} ${JSON.stringify(j)}`); return j; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let ok = true;
const check = (n: string, c: boolean) => { log(c ? "PASS" : "FAIL", n); ok &&= c; };
try {
  const parent = await post("/api/sessions", { cwd: repo, name: "chat-parent", agent: "claude", model });
  await post(`/api/sessions/${parent.id}/messages`, { text: "The user wants to talk with a sub-conversation directly. Call spawn_subsession exactly once with name \"talk1\", interactive true, wake_when_done true and NO task argument. Then reply with just the word OPENED." });
  let child: any = null;
  for (let i = 0; i < 120 && !child; i++) { await sleep(1000); child = (await get("/api/state")).sessions.find((s: any) => s.parent_session_id === parent.id && s.name === "talk1") ?? null; }
  check("child exists, interactive, worker role", !!child && child.interactive === 1 && child.role === "worker");
  if (!child) throw new Error("no child");
  await sleep(1500);
  const cev0 = await get(`/api/sessions/${child.id}/events`);
  check("no first turn was run for the child", !cev0.some((e: any) => e.kind === "user_msg"));
  const pev0 = await get(`/api/sessions/${parent.id}/events`);
  log("parent events before user message:", pev0.filter((e: any) => e.kind === "user_msg").length, "user_msg");
  await post(`/api/sessions/${child.id}/messages`, { text: "Hi! Please answer with one short sentence that contains the word PINEAPPLE." });
  let answer = "";
  for (let i = 0; i < 90 && !answer; i++) { await sleep(1000); const ev = await get(`/api/sessions/${child.id}/events`); answer = ev.filter((e: any) => e.kind === "assistant_msg").map((e: any) => e.text).join(" "); }
  log("child answer:", answer.slice(0, 200));
  check("child answered the user directly", /pineapple/i.test(answer));
  const cev = await get(`/api/sessions/${child.id}/events`);
  check("user message recorded with trigger user", cev.some((e: any) => e.kind === "user_msg" && e.trigger === "user"));
  await sleep(4000);
  const pev = await get(`/api/sessions/${parent.id}/events`);
  check("parent not woken by the user's message to the child", !pev.some((e: any) => e.kind === "user_msg" && e.trigger === "wake"));
  const st = await get(`/api/sessions/${child.id}`);
  log("child status", st.status, "profile", st.permission_profile, "tools", JSON.stringify(st.toolset?.mcp_tools));
} catch (e) { ok = false; console.error(e); }
await daemon.stop();
log(ok ? "ALL PASS" : "FAILED");
process.exit(ok ? 0 : 1);
