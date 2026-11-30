// Real check (design §6.2, change log 二十六): a Codex chat session survives a daemon restart. Throwaway in-process
// daemon on a temp data dir, real `codex`, ANTHROPIC_API_KEY / OPENAI_API_KEY unset. Message 1 plants a word, the daemon
// is stopped, a NEW daemon starts on the SAME data dir, the session is woken and must remember the word.
// Usage: node scripts/e2e-codex-chat-resume-real.ts <scratch-dir> [model]
import fs from "node:fs";
import path from "node:path";
import { startDaemon } from "./inproc-daemon.ts";

delete process.env.ANTHROPIC_API_KEY; delete process.env.OPENAI_API_KEY;
if (!process.argv[2]) { console.error("usage: e2e-codex-chat-resume-real.ts <scratch-dir> [model]"); process.exit(2); }
const scratch = path.resolve(process.argv[2]);
const dataDir = path.join(scratch, "data"), proj = path.join(scratch, "project");
fs.mkdirSync(proj, { recursive: true });
const model = process.argv[3];
const WORD = `kumquat${Math.random().toString(36).slice(2, 6)}`;
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);
let ok = true;
const check = (n: string, c: boolean) => { log(c ? "PASS" : "FAIL", n); ok &&= c; };

async function turn(d: Awaited<ReturnType<typeof startDaemon>>, id: string, text: string) {
  const h = { authorization: `Bearer ${d.token}`, "content-type": "application/json" };
  const before = d.store.eventsAfter(0, id).at(-1)?.seq ?? 0;
  const r = await fetch(`${d.base}/api/sessions/${id}/messages`, { method: "POST", headers: h, body: JSON.stringify({ text }) });
  if (!r.ok) throw new Error(`send: ${r.status} ${await r.text()}`);
  const t0 = Date.now();
  for (;;) {
    if (Date.now() - t0 > 240_000) throw new Error("turn timeout");
    const evs = d.store.eventsAfter(before, id);
    if (evs.some((e) => e.kind === "usage" || e.kind === "error")) return { reply: evs.filter((e) => e.kind === "assistant_msg").map((e) => e.text).join(" | "), evs };
    await new Promise((r) => setTimeout(r, 400));
  }
}

let d = await startDaemon({ dataDir });
try {
  const h = { authorization: `Bearer ${d.token}`, "content-type": "application/json" };
  const cr = await fetch(`${d.base}/api/sessions`, { method: "POST", headers: h, body: JSON.stringify({ cwd: proj, name: "resume-e2e", agent: "codex", role: "chat", ...(model ? { model } : {}) }) });
  const s = await cr.json();
  if (!cr.ok) throw new Error(`create: ${JSON.stringify(s)}`);
  const t1 = await turn(d, s.id, `Remember this secret word: ${WORD}. Reply with just OK. Do not run any commands.`);
  log("T1", JSON.stringify(t1.reply));
  const native = d.store.getSession(s.id)!.native_id;
  check("T1 answered and a thread id is stored", !!native && t1.reply.length > 0);
  await d.stop();
  log("daemon 1 stopped; starting daemon 2 on the same data dir");
  const home = path.join(dataDir, "codex-chat-home");
  check("stable home kept after stop, lock released", fs.existsSync(path.join(home, "auth.json")) && !fs.existsSync(home + ".lock"));
  d = await startDaemon({ dataDir });
  check("session is dormant after restart", d.store.getSession(s.id)!.status === "dormant");
  const t2 = await turn(d, s.id, "What was the secret word I told you earlier? Answer with just the word.");
  log("T2", JSON.stringify(t2.reply));
  const err = d.store.eventsAfter(0, s.id).filter((e) => e.kind === "error").map((e) => e.payload).join("\n");
  check("resumed without 'no rollout found'", !/no rollout/i.test(err));
  check("the resumed session remembers the word", t2.reply.toLowerCase().includes(WORD));
  check("same native thread id", d.store.getSession(s.id)!.native_id === native);
} catch (e) { ok = false; console.error(e); }
finally { await d.stop(); log(ok ? "E2E PASS" : "E2E FAIL"); process.exit(ok ? 0 : 1); }
