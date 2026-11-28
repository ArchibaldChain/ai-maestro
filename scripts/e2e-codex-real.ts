// One real end-to-end run against the installed `codex` CLI (real CODEX_HOME, subscription login)
// through the daemon's HTTP/SSE API.
// Usage: node scripts/e2e-codex-real.ts <scratch-dir> [model]   (model default: cheapest from model/list)
// Starts the daemon (loopback only, data dir inside scratch, MAESTRO_IDLE_MINUTES=0.15), then:
//   T0 maestro role refused for Codex       T1 remember a codeword, streamed reply
//   T2 `touch allowed.txt` => ALLOW        T3 `touch denied.txt` => DENY (every request in the turn)
//   idle -> dormant (thread unloaded)      T4 recall codeword => waking -> thread/resume, context kept
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tcpProbe } from "../src/net.ts";
import { CodexAppServer } from "../src/agents/codex-appserver.ts";

const scratch = path.resolve(process.argv[2] ?? "");
if (!process.argv[2]) { console.error("usage: e2e-codex-real.ts <scratch-dir> [model]"); process.exit(2); }
const dataDir = path.join(scratch, "data"), proj = path.join(scratch, "project");
fs.mkdirSync(proj, { recursive: true });
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

// pick the model: explicit arg, else the cheapest-looking entry of model/list
let model = process.argv[3];
{
  const srv = new CodexAppServer({ codexBin: process.env.MAESTRO_CODEX_BIN || "codex", cwd: proj });
  await srv.ensure();
  const r = await srv.request("model/list", {});
  const models = (r?.data ?? r?.models ?? []).map((m: any) => ({ id: m.id ?? m.model, desc: m.description, hidden: m.hidden, isDefault: m.isDefault, efforts: m.supportedReasoningEfforts?.map((e: any) => e.reasoningEffort ?? e) }));
  log("model/list", JSON.stringify(models));
  if (!model) {
    const visible = models.filter((m: any) => !m.hidden);
    model = (visible.find((m: any) => /mini|nano|spark/i.test(m.id) || /\bfast\b|simple/i.test(m.desc ?? "")) ?? visible.find((m: any) => m.isDefault) ?? visible[0])?.id;
  }
  await srv.stop();
}
log("using model", model);

const port = 18000 + Math.floor(Math.random() * 1000);
const appDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const daemon = spawn(process.execPath, ["src/main.ts"], { cwd: appDir, stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, MAESTRO_DATA_DIR: dataDir, MAESTRO_PORT: String(port), MAESTRO_NO_TAILSCALE: "1", MAESTRO_IDLE_MINUTES: "0.15" } });
daemon.stdout.pipe(fs.createWriteStream(path.join(scratch, "daemon.out")));
daemon.stderr.pipe(fs.createWriteStream(path.join(scratch, "daemon.err")));
for (let i = 0; i < 40 && !(await tcpProbe("127.0.0.1", port, 300)); i++) await new Promise((r) => setTimeout(r, 250));
const token = fs.readFileSync(path.join(dataDir, "token"), "utf8").trim();
const base = `http://127.0.0.1:${port}`, auth = { authorization: `Bearer ${token}` };
const get = async (p: string) => (await fetch(base + p, { headers: auth })).json();
const postRaw = (p: string, b: unknown) => fetch(base + p, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(b) });
const post = async (p: string, b: unknown) => { const r = await postRaw(p, b); const j = await r.json(); if (!r.ok) throw new Error(`${p}: ${r.status} ${JSON.stringify(j)}`); return j; };

let deltas = 0; let quota: any = null; const statuses: string[] = [];
const ac = new AbortController();
(async () => {
  const r = await fetch(base + "/api/stream", { headers: auth, signal: ac.signal });
  let buf = ""; const dec = new TextDecoder();
  for await (const c of r.body as any) {
    buf += dec.decode(c, { stream: true });
    let i; while ((i = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, i); buf = buf.slice(i + 2);
      const data = block.split("\n").find((l) => l.startsWith("data: "))?.slice(6);
      if (block.includes("event: delta")) deltas++;
      if (block.includes("event: rate_limit") && data) quota = JSON.parse(data).quota;
      if (block.includes("event: session") && data) { const st = JSON.parse(data).session.status; if (statuses.at(-1) !== st) statuses.push(st); }
    }
  }
})().catch(() => {});

async function turn(id: string, text: string, decide: (a: any) => boolean | null) {
  const before = (await get(`/api/sessions/${id}/events`)).at(-1)?.seq ?? 0;
  await post(`/api/sessions/${id}/messages`, { text });
  const decisions: string[] = [];
  const t0 = Date.now();
  for (;;) {
    if (Date.now() - t0 > 240_000) throw new Error("turn timeout");
    const st = await get("/api/state");
    for (const a of st.approvals.filter((x: any) => x.sessionId === id)) {
      const allow = decide(a);
      if (allow == null) throw new Error(`unexpected approval ${a.toolName} ${JSON.stringify(a.input)}`);
      decisions.push(`${allow ? "ALLOW" : "DENY"} ${a.toolName} ${JSON.stringify(a.input).slice(0, 160)}`);
      await post(`/api/sessions/${id}/permissions/${encodeURIComponent(a.requestId)}`, { allow });
    }
    const evs = await get(`/api/sessions/${id}/events?after=${before}`);
    const usage = evs.find((e: any) => e.kind === "usage");
    if (usage) {
      const reply = evs.filter((e: any) => e.kind === "assistant_msg").map((e: any) => e.text).join(" | ");
      const tools = evs.filter((e: any) => e.kind === "tool_use").map((e: any) => JSON.parse(e.payload)).map((p: any) => `${p.name} ${JSON.stringify(p.input).slice(0, 120)}`);
      return { reply, decisions, tools, usage: JSON.parse(usage.payload), kinds: evs.map((e: any) => e.kind) };
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

let ok = true;
const check = (name: string, cond: boolean) => { log(cond ? "PASS" : "FAIL", name); ok &&= cond; };
try {
  const refused = await postRaw("/api/sessions", { cwd: proj, agent: "codex", role: "maestro" });
  const rj = await refused.json();
  check("T0 Codex maestro role refused (400)", refused.status === 400 && /M4/.test(rj.error));
  log("T0", refused.status, rj.error);

  const s = await post("/api/sessions", { cwd: proj, name: "e2e-codex", agent: "codex", role: "worker", model });
  log("session", s.id, "toolset", JSON.stringify(s.toolset));

  const t1 = await turn(s.id, "Remember this codeword: KESTREL-7. Reply with just OK. Do not run any commands.", () => null);
  log("T1", JSON.stringify(t1.reply), "usage", JSON.stringify(t1.usage.usage));
  const v1 = await get(`/api/sessions/${s.id}`);
  check("T1 streamed reply + thread id", deltas > 0 && !!v1.native_id && t1.reply.length > 0);

  const t2 = await turn(s.id, "Run exactly this shell command in the current directory: touch allowed.txt", () => true);
  log("T2", JSON.stringify(t2.reply), t2.decisions, t2.tools);
  check("T2 allow -> allowed.txt created", fs.existsSync(path.join(proj, "allowed.txt")) && t2.decisions.length > 0);

  const t3 = await turn(s.id, "Run exactly this shell command in the current directory: touch denied.txt . If it is declined, do not try any other way; just say so.", () => false);
  log("T3", JSON.stringify(t3.reply), t3.decisions, t3.tools);
  check("T3 deny -> denied.txt absent", !fs.existsSync(path.join(proj, "denied.txt")) && t3.decisions.length > 0);

  // idle 0.15 min -> dormant
  const t0 = Date.now();
  let st = "";
  while (Date.now() - t0 < 60_000) { st = (await get(`/api/sessions/${s.id}`)).status; if (st === "dormant") break; await new Promise((r) => setTimeout(r, 1000)); }
  log("after idle", st, `${Math.round((Date.now() - t0) / 1000)}s`);
  check("idle -> dormant", st === "dormant");

  const mark = statuses.length;
  const t4 = await turn(s.id, "What was the codeword I gave you at the start? Reply with just the codeword.", () => null);
  log("T4", JSON.stringify(t4.reply), "statuses since wake", statuses.slice(mark).join(" > "));
  check("T4 waking status shown", statuses.slice(mark).includes("waking"));
  check("T4 context kept after thread/resume", t4.reply.includes("KESTREL-7"));
  const v4 = await get(`/api/sessions/${s.id}`);
  check("T4 same thread id", v4.native_id === v1.native_id);

  const state = await get("/api/state");
  log("quota", JSON.stringify(state.quota.codex ?? quota));
  check("codex quota reported", !!state.quota.codex?.windows?.length);
  log("final", v4.status, "context_tokens", v4.context_tokens, "total_usage", JSON.stringify(v4.total_usage));
  const evs = await get(`/api/sessions/${s.id}`.concat("/events"));
  for (const e of evs.filter((e: any) => e.kind === "status")) { const p = JSON.parse(e.payload); if (p.init || p.thread || p.lifecycle) log("status", JSON.stringify(p).slice(0, 240)); }
  const found = await get("/api/search?q=KESTREL");
  check("search finds history", found.length > 0);
} catch (e) {
  ok = false; console.error(e);
} finally {
  ac.abort();
  daemon.kill("SIGTERM");
  await new Promise((r) => daemon.once("close", r));
  log(ok ? "E2E PASS" : "E2E FAIL");
  process.exit(ok ? 0 : 1);
}
