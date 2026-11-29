// Real end-to-end run of the Maestro role (M4b) against the installed Claude CLI (subscription login, no API keys):
// the Maestro session lists projects, starts a chat session in one of them with a first message, and reads its reply.
// Usage: node scripts/e2e-maestro-real.ts <scratch-dir> [model]
import fs from "node:fs";
import path from "node:path";
import { startDaemon } from "./inproc-daemon.ts";

const scratch = path.resolve(process.argv[2] ?? "");
if (!process.argv[2]) { console.error("usage: e2e-maestro-real.ts <scratch-dir> [model]"); process.exit(2); }
const model = process.argv[3] ?? "haiku";
delete process.env.ANTHROPIC_API_KEY; delete process.env.OPENAI_API_KEY;
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);
const proj = path.join(scratch, "alpha-project"); fs.mkdirSync(proj, { recursive: true });
const daemon = await startDaemon({ dataDir: path.join(scratch, "data") });
const auth = { authorization: `Bearer ${daemon.token}`, "content-type": "application/json" };
const post = async (p: string, b: unknown) => { const r = await fetch(daemon.base + p, { method: "POST", headers: auth, body: JSON.stringify(b) }); return { status: r.status, body: await r.json() }; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let ok = true;
const check = (n: string, c: boolean) => { log(c ? "PASS" : "FAIL", n); ok &&= c; };
try {
  daemon.store.ensureProject(proj);
  const m = (await post("/api/maestro", { model })).body;
  check("maestro session created in _maestro with the maestro tools", m.role === "maestro" && m.toolset.mcp_tools.length === 7);
  await post(`/api/sessions/${m.id}/messages`, { text: 'Call list_projects. Then call start_session for the project named "alpha-project" with agent claude, model haiku and message "Reply with exactly: PONG". Then wait a few seconds is not possible, so just call read_session once on the new session id. Finally reply with one line: DONE <the new session name>.' });
  let reply = "";
  for (let i = 0; i < 150 && !/DONE/.test(reply); i++) { await sleep(1000); reply = daemon.store.lastEventOf(m.id, ["assistant_msg"])?.text ?? ""; }
  log("maestro reply:", reply);
  const kids = daemon.store.children(m.id);
  check("a chat session was started as a child of the Maestro", kids.length === 1 && kids[0].role === "chat" && kids[0].cwd === proj);
  if (kids[0]) {
    for (let i = 0; i < 60 && !/PONG/.test(daemon.store.lastEventOf(kids[0].id, ["assistant_msg"])?.text ?? ""); i++) await sleep(1000);
    check("the started session ran its first message", /PONG/.test(daemon.store.lastEventOf(kids[0].id, ["assistant_msg"])?.text ?? ""));
  }
  const init = JSON.parse(daemon.store.eventsAfter(0, m.id).find((e) => e.kind === "status" && JSON.parse(e.payload).init)!.payload);
  log("init tools:", JSON.stringify(init.tools));
  check("no built-in tools in the Maestro's init", (init.tools as string[]).every((t) => t.startsWith("mcp__maestro-ai__")));
} finally { await daemon.stop(); }
process.exit(ok ? 0 : 1);
