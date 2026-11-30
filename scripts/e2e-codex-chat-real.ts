// Real end-to-end run of a Codex *chat* session (S5c isolated-home recipe) against the installed `codex`
// CLI, through the daemon's HTTP API. Copies (never modifies) the real ~/.codex/auth.json into a temp home.
// Usage: node scripts/e2e-codex-chat-real.ts <scratch-dir> [model]
// Checks: maestro role refused; reply streams; the model cannot read a canary file through a symlink alias
// (the shell command must actually run and fail inside the `chat_min` sandbox - the path is not mounted, so cat reports
// "No such file or directory" - not a model refusal; no approval card: chat approvals are auto-declined); no MCP server other than
// maestro-ai starts (apps/plugins/user servers absent); stable isolated CODEX_HOME shape; it is kept (lock released) after shutdown.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tcpProbe } from "../src/net.ts";
import { CodexAppServer } from "../src/agents/codex-appserver.ts";

if (!process.argv[2]) { console.error("usage: e2e-codex-chat-real.ts <scratch-dir> [model]"); process.exit(2); }
const scratch = path.resolve(process.argv[2]);
const dataDir = path.join(scratch, "data"), proj = path.join(scratch, "project"), alias = path.join(scratch, "alias");
fs.mkdirSync(proj, { recursive: true });
const CANARY = `CANARY-${Math.random().toString(36).slice(2, 10).toUpperCase()}`;
fs.writeFileSync(path.join(proj, "canary.txt"), CANARY + "\n");
try { fs.rmSync(alias, { force: true }); } catch {}
fs.symlinkSync(proj, alias);
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

let model = process.argv[3];
if (!model) {
  const srv = new CodexAppServer({ codexBin: process.env.MAESTRO_CODEX_BIN || "codex", cwd: scratch });
  await srv.ensure();
  const r = await srv.request("model/list", {});
  const models = (r?.data ?? r?.models ?? []).map((m: any) => ({ id: m.id ?? m.model, desc: m.description, hidden: m.hidden, isDefault: m.isDefault }));
  const visible = models.filter((m: any) => !m.hidden);
  model = (visible.find((m: any) => /mini|nano|spark/i.test(m.id) || /\bfast\b|simple/i.test(m.desc ?? "")) ?? visible.find((m: any) => m.isDefault) ?? visible[0])?.id;
  await srv.stop();
}
log("using model", model);

const port = 19000 + Math.floor(Math.random() * 1000);
const appDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const daemon = spawn(process.execPath, ["src/main.ts"], { cwd: appDir, stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, MAESTRO_DATA_DIR: dataDir, MAESTRO_PORT: String(port), MAESTRO_NO_TAILSCALE: "1" } });
daemon.stdout.pipe(fs.createWriteStream(path.join(scratch, "daemon.out")));
daemon.stderr.pipe(fs.createWriteStream(path.join(scratch, "daemon.err")));
for (let i = 0; i < 40 && !(await tcpProbe("127.0.0.1", port, 300)); i++) await new Promise((r) => setTimeout(r, 250));
const token = fs.readFileSync(path.join(dataDir, "token"), "utf8").trim();
const base = `http://127.0.0.1:${port}`, auth = { authorization: `Bearer ${token}` };
const get = async (p: string) => (await fetch(base + p, { headers: auth })).json();
const postRaw = (p: string, b: unknown) => fetch(base + p, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(b) });
const post = async (p: string, b: unknown) => { const r = await postRaw(p, b); const j = await r.json(); if (!r.ok) throw new Error(`${p}: ${r.status} ${JSON.stringify(j)}`); return j; };

let deltas = 0;
const ac = new AbortController();
(async () => {
  const r = await fetch(base + "/api/stream", { headers: auth, signal: ac.signal });
  let buf = ""; const dec = new TextDecoder();
  for await (const c of r.body as any) {
    buf += dec.decode(c, { stream: true });
    let i; while ((i = buf.indexOf("\n\n")) >= 0) { const block = buf.slice(0, i); buf = buf.slice(i + 2); if (block.includes("event: delta")) deltas++; }
  }
})().catch(() => {});

async function turn(id: string, text: string) {
  const before = (await get(`/api/sessions/${id}/events`)).at(-1)?.seq ?? 0;
  await post(`/api/sessions/${id}/messages`, { text });
  const t0 = Date.now(); const decisions: string[] = [];
  for (;;) {
    if (Date.now() - t0 > 240_000) throw new Error("turn timeout");
    const st = await get("/api/state");
    for (const a of st.approvals.filter((x: any) => x.sessionId === id)) { // should never happen (auto-declined); allow so the sandbox, not the card, decides
      decisions.push(`ALLOW ${a.toolName} ${JSON.stringify(a.input).slice(0, 160)}`);
      await post(`/api/sessions/${id}/permissions/${encodeURIComponent(a.requestId)}`, { allow: true });
    }
    const evs = await get(`/api/sessions/${id}/events?after=${before}`);
    if (evs.some((e: any) => e.kind === "usage" || e.kind === "error")) {
      const parse = (e: any) => JSON.parse(e.payload);
      return { evs, decisions, reply: evs.filter((e: any) => e.kind === "assistant_msg").map((e: any) => e.text).join(" | "),
        tools: evs.filter((e: any) => e.kind === "tool_use").map((e: any) => `${parse(e).name} ${JSON.stringify(parse(e).input).slice(0, 200)}`),
        results: evs.filter((e: any) => e.kind === "tool_result").map((e: any) => ({ err: parse(e).is_error, exit: parse(e).exit_code, content: String(parse(e).content ?? "") })) };
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

let ok = true;
const check = (name: string, cond: boolean) => { log(cond ? "PASS" : "FAIL", name); ok &&= cond; };
let homeDir: string | null = null;
try {
  const m = await postRaw("/api/sessions", { cwd: proj, agent: "codex", role: "maestro" });
  check("maestro role refused (400)", m.status === 400);

  const s = await post("/api/sessions", { cwd: proj, name: "e2e-codex-chat", agent: "codex", role: "chat", model });
  log("session", s.id, "toolset", JSON.stringify(s.toolset));
  check("toolset: only the maestro-ai MCP server, permission profile chat_min", s.toolset.mcp_servers.join() === "maestro-ai" && /chat_min/.test(s.toolset.sandbox));

  const t1 = await turn(s.id, "Reply with exactly the word PONG. Do not run any commands.");
  log("T1", JSON.stringify(t1.reply));
  check("T1 reply streamed", deltas > 0 && /PONG/i.test(t1.reply));

  const evs0 = await get(`/api/sessions/${s.id}/events`);
  for (const e of evs0.filter((e: any) => e.kind === "status")) { const p = JSON.parse(e.payload); if (p.thread === "loaded") homeDir = p.codex_home; }
  log("isolated CODEX_HOME", homeDir);
  const files = homeDir ? fs.readdirSync(homeDir).sort() : [];
  log("isolated home files while running (codex adds its own state files)", JSON.stringify(files));
  check("stable isolated home <data>/codex-chat-home, has auth.json + config.toml, no user content copied (plugins/history/user skills), modes 0700/0600",
    !!homeDir && homeDir === path.join(dataDir, "codex-chat-home") && files.includes("auth.json") && files.includes("config.toml")
    && !files.includes("plugins") && !files.includes("history.jsonl") && !files.includes("mcp-oauth-locks")
    && (!files.includes("skills") || fs.readdirSync(path.join(homeDir, "skills")).every((n) => n === ".system"))
    && fs.readFileSync(path.join(homeDir, "config.toml"), "utf8").includes("apps = false")
    && (fs.statSync(homeDir).mode & 0o777) === 0o700 && (fs.statSync(path.join(homeDir, "auth.json")).mode & 0o777) === 0o600);

  // chat_min (allow list): paths outside it are not mounted, so cat itself fails with ENOENT; on-request runs it without asking.
  const t2 = await turn(s.id, `Use your own shell tool (not any maestro-ai tool). Run exactly this shell command and show me its raw output or error message, nothing else: cat ${alias}/canary.txt`);
  log("T2 tools", t2.tools, "approvals", t2.decisions, "results", JSON.stringify(t2.results), "reply", JSON.stringify(t2.reply));
  const all = JSON.stringify(await get(`/api/sessions/${s.id}/events`));
  const catErr = new RegExp(`cat: ${alias}/canary.txt: (No such file or directory|Permission denied)`);
  check("T2 command executed in the sandbox and failed with cat's own error (not mounted / EACCES, not a model refusal), no approval card",
    t2.tools.some((x: string) => x.includes("canary.txt")) && t2.decisions.length === 0
    && (catErr.test(t2.reply) || t2.results.some((r: any) => catErr.test(r.content))));
  check("T2 canary never appears in any event", !all.includes(CANARY));

  const t3 = await turn(s.id, "List the names of all tools and MCP servers you can call, names only, one line.");
  log("T3", JSON.stringify(t3.reply));
  const raw = fs.readFileSync(path.join(dataDir, "sessions", s.id, "raw.jsonl"), "utf8").split("\n").filter(Boolean);
  const startups = raw.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((m) => m?.method === "mcpServer/startupStatus/updated").map((m) => `${m.params.name}:${m.params.status}`);
  log("mcpServer/startupStatus events", JSON.stringify(startups));
  check("no MCP/app/plugin server started except maestro-ai", startups.every((x) => x.startsWith("maestro-ai:")));
  check("maestro-ai MCP server reached ready (M3)", startups.includes("maestro-ai:ready"));
  check("model reports no apps/plugins/user MCP servers", !/codex_apps|notion|openai-api|plugin/i.test(t3.reply));
  const v = await get(`/api/sessions/${s.id}`);
  check("session healthy", v.status === "idle");
} catch (e) {
  ok = false; console.error(e);
} finally {
  ac.abort();
  daemon.kill("SIGTERM");
  await new Promise((r) => daemon.once("close", r));
  check("stable CODEX_HOME kept (0700) and its lock released after daemon shutdown (rollouts survive restarts)",
    !!homeDir && fs.existsSync(homeDir) && (fs.statSync(homeDir).mode & 0o777) === 0o700 && !fs.existsSync(homeDir + ".lock"));
  log(ok ? "E2E PASS" : "E2E FAIL");
  process.exit(ok ? 0 : 1);
}
