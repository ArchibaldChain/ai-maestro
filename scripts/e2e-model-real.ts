// Real end-to-end run of session.resolved_model (design change-log 三十三, m0-results S) through the in-process daemon:
// the model Maestro records and shows must equal what the real CLI reports (Claude init event + assistant message.model,
// Codex thread/start|resume response), for the default model and an explicit one, also after a dormant -> wake.
// Usage: node scripts/e2e-model-real.ts <scratch-dir>     (scratch under /var/tmp, not /tmp: m0-results P)
// Needs `claude` and `codex` logged in; ANTHROPIC_API_KEY / OPENAI_API_KEY are stripped by the daemon. Throwaway data dir, loopback only.
import fs from "node:fs";
import path from "node:path";
import { startDaemon } from "./inproc-daemon.ts";

if (!process.argv[2]) { console.error("usage: e2e-model-real.ts <scratch-dir>"); process.exit(2); }
const scratch = path.resolve(process.argv[2]);
const dataDir = path.join(scratch, "data"), proj = path.join(scratch, "project");
fs.mkdirSync(proj, { recursive: true });
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);
const daemon = await startDaemon({ dataDir });
const base = daemon.base, auth = { authorization: `Bearer ${daemon.token}` };
const get = async (p: string) => (await fetch(base + p, { headers: auth })).json();
const post = async (p: string, b: unknown) => { const r = await fetch(base + p, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(b) }); const j = await r.json(); if (!r.ok) throw new Error(`${p}: ${r.status} ${JSON.stringify(j)}`); return j; };
let failed = 0;
const check = (ok: boolean, what: string) => { log(ok ? "PASS" : "FAIL", what); if (!ok) failed++; };

async function turn(id: string) {
  const before = (await get(`/api/sessions/${id}/events`)).at(-1)?.seq ?? 0;
  await post(`/api/sessions/${id}/messages`, { text: "Reply with the single word ok." });
  const t0 = Date.now();
  for (;;) {
    if (Date.now() - t0 > 180_000) throw new Error("turn timeout");
    const evs = await get(`/api/sessions/${id}/events?after=${before}`);
    const err = evs.find((e: any) => e.kind === "error");
    if (err) throw new Error("session error: " + err.payload.slice(0, 400));
    if (evs.some((e: any) => e.kind === "usage")) return;
    await new Promise((r) => setTimeout(r, 400));
  }
}
const rawLines = (id: string) => fs.readFileSync(path.join(dataDir, "sessions", id, "raw.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
/** models the CLI itself reported, in order: Claude system/init + assistant message.model; Codex thread/start|resume response */
const claudeReported = (id: string) => rawLines(id).filter((m: any) => m.type === "system" && m.subtype === "init").map((m: any) => m.model);
const claudeAssistant = (id: string) => rawLines(id).filter((m: any) => m.type === "assistant").map((m: any) => m.message?.model);
const codexReported = (id: string) => rawLines(id).filter((m: any) => m.maestro === "thread/start" || m.maestro === "thread/resume").map((m: any) => m.response?.model);
async function dormant(id: string) {
  await post(`/api/sessions/${id}/stop`, {});
  for (let i = 0; i < 40 && daemon.store.getSession(id)!.status !== "dormant"; i++) await new Promise((r) => setTimeout(r, 250));
}

try {
  log("--- claude, explicit alias haiku");
  const h = await post("/api/sessions", { cwd: proj, agent: "claude", model: "haiku", name: "m-haiku" });
  check(h.resolved_model === null, "before the first start resolved_model is null");
  await turn(h.id);
  let v = await get(`/api/sessions/${h.id}`);
  const hr = claudeReported(h.id), ha = claudeAssistant(h.id);
  log("model", v.model, "resolved", v.resolved_model, "CLI init", hr, "assistant", ha);
  check(!!v.resolved_model && v.resolved_model === hr.at(-1) && v.resolved_model === ha.at(-1), "claude haiku: resolved_model == init model == assistant message.model");
  check(/haiku/.test(v.resolved_model ?? "") && v.model === "haiku", "claude haiku: alias kept as requested, full id resolved");

  log("--- claude, default model, then dormant -> wake");
  const d = await post("/api/sessions", { cwd: proj, agent: "claude", name: "m-default" });
  await turn(d.id);
  v = await get(`/api/sessions/${d.id}`);
  check(v.model === null && !!v.resolved_model && v.resolved_model === claudeReported(d.id).at(-1), `claude default: resolved ${v.resolved_model} == CLI init model`);
  const dm = (await get("/api/models?agent=claude")).default_model;
  log("form default (claude):", JSON.stringify(dm));
  check(!!dm && dm.id === v.resolved_model, "claude default: the new-session form default equals the model the last default session really ran");
  await dormant(d.id);
  await turn(d.id);
  v = await get(`/api/sessions/${d.id}`);
  check(claudeReported(d.id).length === 2 && v.resolved_model === claudeReported(d.id).at(-1), "claude default after wake: resolved == the new init model");

  log("--- codex, default model, then dormant -> wake");
  const list = await get("/api/models?agent=codex");
  const listDef = list.models.find((m: any) => m.isDefault)?.id;
  log("codex model list default:", listDef, "form default:", JSON.stringify(list.default_model));
  const c = await post("/api/sessions", { cwd: proj, agent: "codex", name: "c-default" });
  await turn(c.id);
  v = await get(`/api/sessions/${c.id}`);
  check(v.model === null && !!v.resolved_model && v.resolved_model === codexReported(c.id).at(-1), `codex default: resolved ${v.resolved_model} == thread/start response model`);
  check(!!listDef && v.resolved_model === listDef && list.default_model?.id === listDef, "codex default: equals the model/list default marker (what the form shows)");
  await dormant(c.id);
  await turn(c.id);
  v = await get(`/api/sessions/${c.id}`);
  check(codexReported(c.id).length === 2 && v.resolved_model === codexReported(c.id).at(-1), "codex default after wake (thread/resume): resolved == resume response model");

  log("--- codex, explicit non-default model");
  const other = list.models.find((m: any) => !m.isDefault)?.id;
  if (other) {
    const x = await post("/api/sessions", { cwd: proj, agent: "codex", model: other, name: "c-explicit" });
    await turn(x.id);
    v = await get(`/api/sessions/${x.id}`);
    check(v.model === other && v.resolved_model === other && codexReported(x.id).at(-1) === other, `codex ${other}: resolved == requested == thread/start response`);
  }

  // the SSE/state path carries it too
  const st = await get("/api/state");
  check(st.sessions.filter((s: any) => s.resolved_model).length >= 4, "/api/state lists resolved_model for every started session");
} catch (e: any) { failed++; console.error("ERROR", e.message); }
finally { await daemon.stop(); }
log(failed ? `${failed} FAILED` : "ALL PASSED", "scratch:", scratch);
process.exit(failed ? 1 : 0);
