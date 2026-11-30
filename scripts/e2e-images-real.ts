// Real end-to-end run of image input (design change-log 三十, m0-results R) through the in-process daemon:
// a PNG with a random word drawn into it (ffmpeg drawtext) is uploaded to a Claude (haiku) chat session and to a Codex chat session
// (isolated CODEX_HOME, chat_min sandbox); each must read the word back. Then the session goes dormant and is woken: the model must still
// know the word (the image is part of the resumed conversation). Finally no image bytes may be in any event row or in raw.jsonl.
// Usage: node scripts/e2e-images-real.ts <scratch-dir> [codex-model]     (scratch under /var/tmp, not /tmp: m0-results P)
// Needs: ffmpeg with drawtext + a DejaVu font, `claude` and `codex` logged in. Uses the in-process daemon (loopback, throwaway data dir).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { CodexAppServer } from "../src/agents/codex-appserver.ts";
import { startDaemon } from "./inproc-daemon.ts";

if (!process.argv[2]) { console.error("usage: e2e-images-real.ts <scratch-dir> [codex-model]"); process.exit(2); }
const scratch = path.resolve(process.argv[2]);
const dataDir = path.join(scratch, "data"), proj = path.join(scratch, "project");
fs.mkdirSync(proj, { recursive: true });
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);
// letters only, no look-alikes (0/O, 1/I/L): the check is about the model seeing the image, not about OCR ambiguity
const WORD = "QUINCE" + Array.from({ length: 4 }, () => "BCDFGHKMNPRSTVWXZ"[Math.floor(Math.random() * 17)]).join("");
const png = path.join(scratch, "word.png");
const font = ["/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"].find((f) => fs.existsSync(f));
if (!font) throw new Error("no DejaVu font found for ffmpeg drawtext");
execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-f", "lavfi", "-i", `color=c=0x8a2be2:s=640x220,drawtext=fontfile=${font}:text='${WORD}':fontsize=72:fontcolor=white:x=(w-text_w)/2:y=(h-text_h)/2`, "-frames:v", "1", png]);
const bytes = fs.readFileSync(png);
log("word", WORD, "image bytes", bytes.length);

let codexModel = process.argv[3];
if (!codexModel) {
  const srv = new CodexAppServer({ codexBin: process.env.MAESTRO_CODEX_BIN || "codex", cwd: proj });
  await srv.ensure();
  const r = await srv.request("model/list", {});
  const models = (r?.data ?? r?.models ?? []).map((m: any) => ({ id: m.id ?? m.model, desc: m.description, hidden: m.hidden, isDefault: m.isDefault }));
  const visible = models.filter((m: any) => !m.hidden);
  codexModel = (visible.find((m: any) => /mini|nano|spark/i.test(m.id) || /\bfast\b|simple/i.test(m.desc ?? "")) ?? visible.find((m: any) => m.isDefault) ?? visible[0])?.id;
  await srv.stop();
}
log("codex model", codexModel);

const daemon = await startDaemon({ dataDir });
const base = daemon.base, auth = { authorization: `Bearer ${daemon.token}` };
const get = async (p: string) => (await fetch(base + p, { headers: auth })).json();
const post = async (p: string, b: unknown) => { const r = await fetch(base + p, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(b) }); const j = await r.json(); if (!r.ok) throw new Error(`${p}: ${r.status} ${JSON.stringify(j)}`); return j; };
let failed = 0;
const check = (ok: boolean, what: string) => { log(ok ? "PASS" : "FAIL", what); if (!ok) failed++; };

async function turn(id: string, body: Record<string, unknown>) {
  const before = (await get(`/api/sessions/${id}/events`)).at(-1)?.seq ?? 0;
  await post(`/api/sessions/${id}/messages`, body);
  const t0 = Date.now();
  for (;;) {
    if (Date.now() - t0 > 180_000) throw new Error("turn timeout");
    const evs = await get(`/api/sessions/${id}/events?after=${before}`);
    const err = evs.find((e: any) => e.kind === "error");
    if (err) throw new Error("session error: " + err.payload.slice(0, 400));
    if (evs.some((e: any) => e.kind === "usage")) return evs.filter((e: any) => e.kind === "assistant_msg").map((e: any) => e.text).join(" | ");
    await new Promise((r) => setTimeout(r, 400));
  }
}

try {
  for (const [agent, model] of [["claude", "haiku"], ["codex", codexModel]] as const) {
    log(`--- ${agent} chat session`);
    const s = await post("/api/sessions", { cwd: proj, agent, model, name: `img-${agent}` });
    const up = await fetch(`${base}/api/sessions/${s.id}/attachments`, { method: "POST", headers: { ...auth, "content-type": "image/png" }, body: bytes });
    const ref = await up.json();
    check(up.status === 201 && ref.width === 640 && ref.height === 220, `${agent}: upload accepted (${JSON.stringify(ref)})`);
    const a1 = await turn(s.id, { text: "What word is written in the attached image? Reply with only that word.", attachments: [ref.id] });
    log(`${agent} answer:`, a1);
    check(a1.replace(/[^A-Za-z]/g, "").toUpperCase().includes(WORD), `${agent}: read the word back from the image`);
    // dormant -> wake (Claude --resume / Codex thread/resume): the image is still part of the conversation
    await post(`/api/sessions/${s.id}/stop`, {});
    for (let i = 0; i < 40 && daemon.store.getSession(s.id)!.status !== "dormant"; i++) await new Promise((r) => setTimeout(r, 250));
    check(daemon.store.getSession(s.id)!.status === "dormant", `${agent}: dormant after stop`);
    const a2 = await turn(s.id, { text: "What word was written in the image I sent earlier? Reply with only that word." });
    log(`${agent} answer after wake:`, a2);
    check(a2.replace(/[^A-Za-z]/g, "").toUpperCase().includes(WORD), `${agent}: still knows the word after wake`);
    // a second, new image after the wake (new process / resumed thread takes images too)
    const a3 = await turn(s.id, { text: "Same image again. Reply with only the word.", attachments: [ref.id] });
    check(a3.replace(/[^A-Za-z]/g, "").toUpperCase().includes(WORD), `${agent}: image sent after wake is read too`);
    // no bytes in events or the raw log
    const evs = await get(`/api/sessions/${s.id}/events`);
    const sample = bytes.toString("base64").slice(100, 160);
    check(!JSON.stringify(evs).includes(sample) && !JSON.stringify(evs).includes("base64,"), `${agent}: no base64 in event rows`);
    const raw = fs.readFileSync(path.join(dataDir, "sessions", s.id, "raw.jsonl"), "utf8");
    check(!raw.includes(sample) && !/base64,[A-Za-z0-9+/=]{200}/.test(raw), `${agent}: no base64 in raw.jsonl`);
    const um = evs.find((e: any) => e.kind === "user_msg" && /images/.test(e.payload));
    check(!!um && JSON.parse(um.payload).images?.[0]?.id === ref.id, `${agent}: user_msg event carries the image reference`);
  }
} catch (e: any) { failed++; console.error("ERROR", e.message); }
finally { await daemon.stop(); }
log(failed ? `${failed} FAILED` : "ALL PASSED", "scratch:", scratch);
process.exit(failed ? 1 : 0);
