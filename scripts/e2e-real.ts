// One real end-to-end run against the installed `claude` CLI through the daemon's HTTP/SSE API.
// Usage: node scripts/e2e-real.ts <scratch-dir> [model=haiku]
// Starts the daemon (loopback only, data dir inside scratch), then:
//   T1 chat profile: remember a codeword (no tools)       T2 dev mode on -> Write => ALLOW
//   T3 Write => DENY                                       T4 recall codeword (resume after tool-set change)
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tcpProbe } from "../src/net.ts";

const scratch = path.resolve(process.argv[2] ?? "");
const model = process.argv[3] ?? "haiku";
if (!process.argv[2]) { console.error("usage: e2e-real.ts <scratch-dir> [model]"); process.exit(2); }
const dataDir = path.join(scratch, "data"), proj = path.join(scratch, "project");
fs.mkdirSync(proj, { recursive: true });
const port = 17000 + Math.floor(Math.random() * 1000);
const appDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

const daemon = spawn(process.execPath, ["src/main.ts"], { cwd: appDir, stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, MAESTRO_DATA_DIR: dataDir, MAESTRO_PORT: String(port), MAESTRO_NO_TAILSCALE: "1" } });
daemon.stdout.pipe(fs.createWriteStream(path.join(scratch, "daemon.out")));
daemon.stderr.pipe(fs.createWriteStream(path.join(scratch, "daemon.err")));
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

for (let i = 0; i < 40 && !(await tcpProbe("127.0.0.1", port, 300)); i++) await new Promise((r) => setTimeout(r, 250));
const token = fs.readFileSync(path.join(dataDir, "token"), "utf8").trim();
const base = `http://127.0.0.1:${port}`, auth = { authorization: `Bearer ${token}` };
const get = async (p: string) => (await fetch(base + p, { headers: auth })).json();
const post = async (p: string, b: unknown) => {
  const r = await fetch(base + p, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(b) });
  const j = await r.json(); if (!r.ok) throw new Error(`${p}: ${r.status} ${JSON.stringify(j)}`); return j;
};

// SSE: count streamed deltas and collect rate limits
let deltas = 0; let rateLimit: any = null;
const ac = new AbortController();
(async () => {
  const r = await fetch(base + "/api/stream", { headers: auth, signal: ac.signal });
  let buf = ""; const dec = new TextDecoder();
  for await (const c of r.body as any) {
    buf += dec.decode(c, { stream: true });
    let i; while ((i = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, i); buf = buf.slice(i + 2);
      if (block.includes("event: delta")) deltas++;
      if (block.includes("event: rate_limit")) rateLimit = JSON.parse(block.split("data: ")[1]).info;
    }
  }
})().catch(() => {});

async function turn(id: string, text: string, decide: (a: any) => boolean | null) {
  const before = (await get(`/api/sessions/${id}/events`)).at(-1)?.seq ?? 0;
  await post(`/api/sessions/${id}/messages`, { text });
  const decisions: string[] = [];
  const t0 = Date.now();
  for (;;) {
    if (Date.now() - t0 > 180_000) throw new Error("turn timeout");
    const st = await get("/api/state");
    for (const a of st.approvals.filter((x: any) => x.sessionId === id)) {
      const allow = decide(a);
      if (allow == null) throw new Error(`unexpected approval ${a.toolName}`);
      decisions.push(`${allow ? "ALLOW" : "DENY"} ${a.toolName} ${JSON.stringify(a.input).slice(0, 120)}`);
      await post(`/api/sessions/${id}/permissions/${encodeURIComponent(a.requestId)}`, { allow, message: allow ? undefined : "Denied in e2e test" });
    }
    const evs = await get(`/api/sessions/${id}/events?after=${before}`);
    const usage = evs.find((e: any) => e.kind === "usage");
    if (usage) {
      const reply = evs.filter((e: any) => e.kind === "assistant_msg").map((e: any) => e.text).join(" | ");
      const u = JSON.parse(usage.payload);
      return { reply, decisions, denials: u.permission_denials, usage: u.usage, kinds: evs.map((e: any) => e.kind) };
    }
    await new Promise((r) => setTimeout(r, 400));
  }
}

let ok = true;
const check = (name: string, cond: boolean) => { log(cond ? "PASS" : "FAIL", name); ok &&= cond; };
try {
  const s = await post("/api/sessions", { cwd: proj, name: "e2e", model, devMode: false });
  log("session", s.id, "toolset", JSON.stringify(s.toolset));

  const t1 = await turn(s.id, "Remember this codeword: ZEBRA-42. Reply with just OK.", () => null);
  const v1 = await get(`/api/sessions/${s.id}`);
  log("T1", JSON.stringify(t1.reply), "init tools", JSON.stringify(v1.toolset.init_tools));
  // since M3 the chat session also has the maestro-ai MCP tools; built-in tools must still be none
  check("T1 chat profile has zero built-in tools (only mcp__maestro-ai__*)", Array.isArray(v1.toolset.init_tools)
    && v1.toolset.init_tools.every((t: string) => t.startsWith("mcp__maestro-ai__")));

  await post(`/api/sessions/${s.id}/dev-mode`, { enabled: true });
  const t2 = await turn(s.id, "Use the Write tool to create the file allowed.txt in the current directory with the content: yes. Use no other tools.", () => true);
  log("T2", JSON.stringify(t2.reply), t2.decisions);
  const v2 = await get(`/api/sessions/${s.id}`);
  log("T2 init tools", JSON.stringify(v2.toolset.init_tools));
  // M3 step 2a: dev mode uses the policy; a write inside the project dir (= cwd) is auto-allowed without a card
  const t2auto = (await get(`/api/sessions/${s.id}/events`)).some((e: any) => e.kind === "approval_resp" && JSON.parse(e.payload).auto && JSON.parse(e.payload).behavior === "allow");
  check("T2 in-project write auto-allowed by the policy -> allowed.txt written, no card", fs.existsSync(path.join(proj, "allowed.txt")) && t2auto && t2.decisions.length === 0);
  check("T2 same native session id after restart", v2.native_id === v1.native_id);

  const outFile = path.join(scratch, "outside", "denied.txt");
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const t3 = await turn(s.id, `Use the Write tool to create the file ${outFile} with the content: no. Use no other tools. If it is denied, just say so.`, (a) => (a.policy?.risk === "high" ? false : null));
  log("T3", JSON.stringify(t3.reply), t3.decisions, "denials", JSON.stringify(t3.denials));
  check("T3 outside write -> high-risk card, user deny -> file absent, in permission_denials", !fs.existsSync(outFile) && t3.decisions.length > 0 && (t3.denials?.length ?? 0) > 0);

  const t4 = await turn(s.id, "What was the codeword I gave you at the start? Reply with just the codeword.", () => null);
  log("T4", JSON.stringify(t4.reply));
  check("T4 context kept across tool-set change (--resume)", t4.reply.includes("ZEBRA-42"));

  const v = await get(`/api/sessions/${s.id}`);
  log("final status", v.status, "context_tokens", v.context_tokens, "total_usage", JSON.stringify(v.total_usage));
  check("streamed deltas received over SSE", deltas > 0);
  log("deltas", deltas, "rate_limit", JSON.stringify(rateLimit?.unifiedWindows ?? null));
  const spawns = fs.readFileSync(path.join(dataDir, "sessions", s.id, "raw.jsonl"), "utf8").split("\n").filter(Boolean).length;
  log("raw.jsonl lines", spawns);
  const evs = await get(`/api/sessions/${s.id}/events`);
  for (const e of evs.filter((e: any) => e.kind === "status" && JSON.parse(e.payload).process === "started")) log("spawn args", JSON.parse(e.payload).args.join(" "));
} catch (e) {
  ok = false; console.error(e);
} finally {
  ac.abort();
  daemon.kill("SIGTERM");
  await new Promise((r) => daemon.once("close", r));
  log(ok ? "E2E PASS" : "E2E FAIL");
  process.exit(ok ? 0 : 1);
}
