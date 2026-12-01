// Local fake Slack for manual testing and unit tests (no network, no real credentials).
//   node scripts/slack-fake-server.ts [port]            (default 7790)
// Point a THROWAWAY daemon at it, e.g.:
//   d=$(mktemp -d /var/tmp/maestro-fake-XXXX); printf 'xoxb-fake-0000000000\n' > $d/slack-token; chmod 600 $d/slack-token
//   MAESTRO_DATA_DIR=$d MAESTRO_PORT=7791 MAESTRO_SLACK_CHANNEL=C0FAKE MAESTRO_SLACK_API_BASE=http://127.0.0.1:7790/api node src/main.ts
// It implements POST /api/chat.postMessage (Bearer xoxb-*, JSON body) and POST /hook (incoming webhook). Every message is
// printed; GET /messages returns them as JSON. Behaviour switches (POST /mode {"mode":...,"times":N}; times = only for N calls):
//   mode ok (default) | ratelimit (HTTP 429 + Retry-After) | error (HTTP 200 {ok:false,error}) | down (connection reset)
import http from "node:http";

export interface FakeMessage { channel?: string; text: string; thread_ts?: string; reply_broadcast?: boolean; ts: string; auth: boolean; raw: any }
export type FakeMode = "ok" | "ratelimit" | "error" | "down";

export async function startFakeSlack(o: { port?: number } = {}) {
  const messages: FakeMessage[] = [];
  const hooks: any[] = [];
  const st = { mode: "ok" as FakeMode, error: "channel_not_found", retryAfter: 1, /** when set: the mode applies to that many calls, then back to ok */ times: undefined as number | undefined, calls: 0 };
  let n = 0;
  const srv = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    const json = (code: number, b: unknown, h: Record<string, string> = {}) => { res.writeHead(code, { "content-type": "application/json", ...h }); res.end(JSON.stringify(b)); };
    const url = new URL(req.url ?? "/", "http://x");
    if (req.method === "GET" && url.pathname === "/messages") return json(200, messages.map(({ raw, ...m }) => m));
    if (req.method === "POST" && url.pathname === "/mode") { Object.assign(st, JSON.parse(body || "{}")); return json(200, st); }
    st.calls++;
    const mode: FakeMode = st.times === undefined ? st.mode : st.times-- > 0 ? st.mode : "ok";
    if (url.pathname === "/hook" || url.pathname === "/api/chat.postMessage") {
      if (mode === "down") { req.socket.destroy(); return; }
      if (mode === "ratelimit") return json(429, { ok: false, error: "ratelimited" }, { "retry-after": String(st.retryAfter) });
    }
    if (req.method === "POST" && url.pathname === "/hook") {
      let b: any = {}; try { b = JSON.parse(body); } catch { /* ignore */ }
      hooks.push(b);
      console.log(`[fake-slack] webhook: ${String(b.text).replace(/\n/g, " | ")}`);
      res.writeHead(200, { "content-type": "text/plain" }); return void res.end("ok");
    }
    if (req.method === "POST" && url.pathname === "/api/chat.postMessage") {
      const auth = /^Bearer xoxb-[A-Za-z0-9-]+$/.test(String(req.headers.authorization ?? ""));
      if (!auth) return json(200, { ok: false, error: "invalid_auth" });
      let b: any; try { b = JSON.parse(body); } catch { return json(200, { ok: false, error: "invalid_json" }); }
      if (mode === "error") return json(200, { ok: false, error: st.error });
      if (typeof b.text !== "string" || !b.text) return json(200, { ok: false, error: "no_text" });
      if (b.thread_ts && !messages.some((m) => m.ts === b.thread_ts)) return json(200, { ok: false, error: "thread_not_found" });
      const ts = `${1700000000 + ++n}.${String(n).padStart(6, "0")}`;
      messages.push({ channel: b.channel, text: b.text, thread_ts: b.thread_ts, reply_broadcast: b.reply_broadcast, ts, auth, raw: b });
      console.log(`[fake-slack] ${b.channel} ${b.thread_ts ? `(thread ${b.thread_ts}) ` : ""}${b.text.replace(/\n/g, " | ")}`);
      return json(200, { ok: true, channel: b.channel, ts, message: { text: b.text } });
    }
    json(404, { ok: false, error: "unknown_method" });
  });
  await new Promise<void>((r, j) => { srv.once("error", j); srv.listen(o.port ?? 0, "127.0.0.1", () => r()); });
  const port = (srv.address() as any).port as number;
  return { port, apiBase: `http://127.0.0.1:${port}/api`, hookUrl: `http://127.0.0.1:${port}/hook`, messages, hooks, state: st,
    close: async () => { srv.closeAllConnections(); await new Promise<void>((r) => srv.close(() => r())); } };
}

if (import.meta.main) {
  const port = Number(process.argv[2] ?? 7790);
  const f = await startFakeSlack({ port });
  console.log(`[fake-slack] listening on 127.0.0.1:${f.port}; MAESTRO_SLACK_API_BASE=${f.apiBase}  (POST /mode {"mode":"ratelimit|error|down|ok"} to inject failures; GET /messages)`);
}
