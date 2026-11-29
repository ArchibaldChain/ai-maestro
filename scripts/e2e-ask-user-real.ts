// Real end-to-end run of ask_user (M4a) against the installed Claude CLI (subscription login, no API keys): a chat session
// calls ask_user, the question must show up as a pending question (session awaiting_input, held-open MCP request), the
// answer is posted over the API and must come back as the tool result in the model's reply.
// Usage: node scripts/e2e-ask-user-real.ts <scratch-dir> [model]
import fs from "node:fs";
import path from "node:path";
import { startDaemon } from "./inproc-daemon.ts";

const scratch = path.resolve(process.argv[2] ?? "");
if (!process.argv[2]) { console.error("usage: e2e-ask-user-real.ts <scratch-dir> [model]"); process.exit(2); }
const model = process.argv[3] ?? "haiku";
delete process.env.ANTHROPIC_API_KEY; delete process.env.OPENAI_API_KEY;
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);
const proj = path.join(scratch, "proj"); fs.mkdirSync(proj, { recursive: true });
const daemon = await startDaemon({ dataDir: path.join(scratch, "data") });
const auth = { authorization: `Bearer ${daemon.token}`, "content-type": "application/json" };
const post = async (p: string, b: unknown) => { const r = await fetch(daemon.base + p, { method: "POST", headers: auth, body: JSON.stringify(b) }); return { status: r.status, body: await r.json() }; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let ok = true;
const check = (n: string, c: boolean) => { log(c ? "PASS" : "FAIL", n); ok &&= c; };
try {
  const s = (await post("/api/sessions", { cwd: proj, name: "asker", model })).body;
  await post(`/api/sessions/${s.id}/messages`, { text: 'Call the ask_user tool exactly once with question "Which colour should the logo be?" and choices ["teal","orange"]. Then reply with exactly: ANSWER=<the answer you received>. Nothing else.' });
  let q: any = null;
  for (let i = 0; i < 90 && !q; i++) { await sleep(1000); q = daemon.manager.listApprovals().find((a) => a.sessionId === s.id && a.question); }
  check("question appeared as a pending question", !!q);
  check("session is awaiting_input", daemon.store.getSession(s.id)!.status === "awaiting_input");
  if (q) {
    log("question:", JSON.stringify(q.question.items));
    await sleep(3000); // the MCP request stays open: still pending, session not dropped
    check("still pending after 3 s", daemon.manager.listApprovals().some((a) => a.requestId === q.requestId));
    const r = await post(`/api/sessions/${s.id}/answers/${q.requestId}`, { answers: ["teal"] });
    check("answer accepted", r.status === 200);
    let reply = "";
    for (let i = 0; i < 90 && !/ANSWER=/.test(reply); i++) { await sleep(1000); reply = daemon.store.lastEventOf(s.id, ["assistant_msg"])?.text ?? ""; }
    log("reply:", reply);
    check("model got the answer back as the tool result", /ANSWER=\s*teal/i.test(reply));
  }
} finally { await daemon.stop(); }
process.exit(ok ? 0 : 1);
