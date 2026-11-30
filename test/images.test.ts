import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../src/db.ts";
import { SessionManager, type LiveMessage } from "../src/session-manager.ts";
import { createAdapterRegistry } from "../src/agents/registry.ts";
import { codexInput } from "../src/agents/codex.ts";
import { createHandler } from "../src/server.ts";
import { buildBrief } from "../src/handoff.ts";
import { ATTACH_LIMITS, AttachmentError, scrubRaw, sniffImage } from "../src/attachments.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(here, "fake-claude.mjs");
const FAKE_CODEX = path.join(here, "fake-codex.mjs");
const fx = (n: string) => fs.readFileSync(path.join(here, "fixtures", n));

test("sniffImage: type from magic bytes, dimensions from the header, refuses everything else", () => {
  for (const [f, mime, w, h] of [["tiny.png", "image/png", 96, 48], ["tiny.jpg", "image/jpeg", 96, 48], ["tiny.webp", "image/webp", 96, 48],
    ["tiny-ll.webp", "image/webp", 96, 48], ["vp8x.webp", "image/webp", 300, 200], ["tiny.gif", "image/gif", 96, 48]] as const) {
    const t = sniffImage(fx(f));
    assert.deepEqual([t.mime, t.width, t.height], [mime, w, h], f);
  }
  assert.throws(() => sniffImage(fx("tiny.svg")), (e: any) => e instanceof AttachmentError && e.status === 415 && /SVG/.test(e.message));
  assert.throws(() => sniffImage(Buffer.from("hello world, definitely not an image")), (e: any) => e.status === 415);
  assert.throws(() => sniffImage(fx("huge.png")), (e: any) => e.status === 413 && /9000x10/.test(e.message)); // width over the limit
  assert.throws(() => sniffImage(fx("tall.png")), (e: any) => e.status === 413);
  assert.throws(() => sniffImage(fx("tiny.png").subarray(0, 20)), (e: any) => e.status === 400); // truncated header
  assert.throws(() => sniffImage(fx("tiny.jpg").subarray(0, 12)), (e: any) => e.status === 400);
});

test("scrubRaw removes inline base64 from a log line and leaves normal lines alone", () => {
  const big = "A".repeat(5000);
  const line = JSON.stringify({ item: { type: "image", url: `data:image/png;base64,${big}` } });
  const out = scrubRaw(line);
  assert.ok(!out.includes("AAAA") && out.includes("5000 chars omitted") && out.length < 300);
  assert.equal(scrubRaw('{"a":"short base64,AAAA"}'), '{"a":"short base64,AAAA"}');
});

test("codexInput: images first as localImage paths, text only when present", () => {
  const img = { id: "a.png", mime: "image/png", size: 1, sha256: "a", width: 1, height: 1, path: "/d/a.png" };
  assert.deepEqual(codexInput("hi", [img]), [{ type: "localImage", path: "/d/a.png" }, { type: "text", text: "hi", text_elements: [] }]);
  assert.deepEqual(codexInput("", [img]), [{ type: "localImage", path: "/d/a.png" }]);
  assert.deepEqual(codexInput("hi"), [{ type: "text", text: "hi", text_elements: [] }]);
});

async function setup(o: { codex?: boolean } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-img-"));
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-imgp-"));
  const fakeLog = path.join(dataDir, "fake.log"), codexLog = path.join(dataDir, "codex.log");
  const realHome = path.join(dataDir, "real-codex-home");
  fs.mkdirSync(realHome, { recursive: true });
  fs.writeFileSync(path.join(realHome, "auth.json"), '{"tokens":"fake-credential"}', { mode: 0o600 });
  const baseEnv = { ...process.env, FAKE_CLAUDE_LOG: fakeLog, CODEX_HOME: realHome, FAKE_CODEX_LOG: codexLog, FAKE_CODEX_STATE: path.join(dataDir, "codex-state.json"),
    MAESTRO_CHILD_ENV_PASSTHROUGH: "FAKE_CLAUDE_LOG,FAKE_CODEX_LOG,FAKE_CODEX_STATE" };
  const store = new Store(path.join(dataDir, "t.db"));
  const token = "ui-token";
  let handler: http.RequestListener = () => {};
  const srv = http.createServer((q, r) => handler(q, r));
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(srv.address() as any).port}`;
  const manager = new SessionManager({ store, dataDir, claudeBin: FAKE, baseEnv, mcpUrl: `${base}/mcp`,
    ...(o.codex ? { adapters: createAdapterRegistry({ dataDir, claudeBin: FAKE, codexBin: FAKE_CODEX, baseEnv, codexRestartDelayMs: 50, codexPackageDir: path.join(dataDir, "codex-pkg") }) } : {}) });
  handler = createHandler({ store, manager, token }) as any;
  const msgs: LiveMessage[] = [];
  const waiters: [(m: LiveMessage) => boolean, (m: LiveMessage) => void][] = [];
  manager.on("live", (m: LiveMessage) => { msgs.push(m); for (const w of [...waiters]) if (w[0](m)) { waiters.splice(waiters.indexOf(w), 1); w[1](m); } });
  const next = (pred: (m: LiveMessage) => boolean, ms = 8000) => {
    const hit = msgs.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise<any>((resolve, reject) => { const t = setTimeout(() => reject(new Error("timeout waiting for live message")), ms); waiters.push([pred, (m) => { clearTimeout(t); resolve(m); }]); });
  };
  const reply = (id: string, re: RegExp) => next((m) => m.kind === "event" && m.event.session_id === id && m.event.kind === "assistant_msg" && re.test(m.event.text ?? ""));
  const auth = { authorization: `Bearer ${token}` };
  const json = { ...auth, "content-type": "application/json" };
  const api = (method: string, p: string, b?: unknown) => fetch(base + p, { method, headers: json, body: b === undefined ? undefined : JSON.stringify(b) });
  const upload = (id: string, body: Buffer | Uint8Array, type = "image/png", hd: Record<string, string> = auth) =>
    fetch(`${base}/api/sessions/${id}/attachments`, { method: "POST", headers: { ...hd, "content-type": type }, body: body as any });
  const lines = (f: string) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  const close = async () => { await manager.shutdown(); srv.closeAllConnections(); srv.close(); store.close(); };
  return { dataDir, proj, store, manager, base, auth, api, upload, next, reply, lines, fakeLog, codexLog, close };
}

test("images over HTTP: upload validation, auth, storage, send to Claude, no base64 in events or raw log, wake with an image", async () => {
  const t = await setup();
  try {
    const s = await (await t.api("POST", "/api/sessions", { cwd: t.proj, name: "img" })).json();
    // --- validation (the declared type is not trusted)
    assert.equal((await t.upload(s.id, fx("tiny.svg"), "image/svg+xml")).status, 415);
    const svgAsPng = await t.upload(s.id, fx("tiny.svg"), "image/png");
    assert.equal(svgAsPng.status, 415);
    assert.match((await svgAsPng.json()).error, /SVG/);
    assert.equal((await t.upload(s.id, Buffer.from("not an image at all"), "image/png")).status, 415);
    assert.equal((await t.upload(s.id, fx("tiny.png"), "text/html")).status, 415);
    assert.equal((await t.upload(s.id, fx("huge.png"))).status, 413);
    assert.equal((await t.upload(s.id, Buffer.alloc(0))).status, 400);
    assert.equal((await t.upload(s.id, fx("tiny.png"), "image/png", {})).status, 401); // no token
    // too many bytes: 413 with a readable message (the body is drained, the client gets the answer)
    const tooBig = await t.upload(s.id, Buffer.concat([fx("tiny.png"), Buffer.alloc(ATTACH_LIMITS.maxImageBytes)]));
    assert.equal(tooBig.status, 413);
    assert.match((await tooBig.json()).error, /limit is 8 MB/);
    // --- a good upload: declared JPEG, really a PNG -> stored as PNG
    const up = await t.upload(s.id, fx("tiny.png"), "image/jpeg");
    assert.equal(up.status, 201);
    const ref = await up.json();
    assert.match(ref.id, /^[0-9a-f]{64}\.png$/);
    assert.deepEqual([ref.mime, ref.width, ref.height, ref.size], ["image/png", 96, 48, fx("tiny.png").length]);
    const file = path.join(t.dataDir, "sessions", s.id, "attachments", ref.id);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
    assert.deepEqual(fs.readFileSync(file), fx("tiny.png"));
    assert.equal((await t.upload(s.id, fx("tiny.png"))).status, 201); // same bytes: same file
    // --- serving: UI token only, fixed headers
    const get = await fetch(`${t.base}/api/sessions/${s.id}/attachments/${ref.id}`, { headers: t.auth });
    assert.equal(get.status, 200);
    assert.equal(get.headers.get("content-type"), "image/png");
    assert.equal(get.headers.get("content-disposition"), "inline");
    assert.equal(get.headers.get("content-security-policy"), "sandbox");
    assert.equal(get.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(Buffer.from(await get.arrayBuffer()), fx("tiny.png"));
    assert.equal((await fetch(`${t.base}/api/sessions/${s.id}/attachments/${ref.id}`)).status, 401);
    assert.equal((await fetch(`${t.base}/api/sessions/${s.id}/attachments/${"0".repeat(64)}.png`, { headers: t.auth })).status, 404);
    assert.equal((await fetch(`${t.base}/api/sessions/${s.id}/attachments/..%2F..%2Ftoken`, { headers: t.auth })).status, 404);
    assert.equal((await fetch(`${t.base}/api/sessions/${s.id}/attachments/${ref.id.replace(".png", ".svg")}`, { headers: t.auth })).status, 404);
    // --- send: unknown id / too many / empty message
    assert.equal((await t.api("POST", `/api/sessions/${s.id}/messages`, { text: "x", attachments: ["f".repeat(64) + ".png"] })).status, 400);
    const six = await t.api("POST", `/api/sessions/${s.id}/messages`, { text: "x", attachments: Array.from({ length: 6 }, (_, i) => `${String(i).repeat(64)}.png`) });
    assert.equal(six.status, 413);
    assert.match((await six.json()).error, /at most 5 images/);
    assert.equal((await t.api("POST", `/api/sessions/${s.id}/messages`, { text: "  " })).status, 400);
    const sent = await t.api("POST", `/api/sessions/${s.id}/messages`, { text: "what is this", attachments: [ref.id] });
    assert.equal(sent.status, 202);
    const r1 = await t.reply(s.id, /^echo: what is this \[images: 1 image\/png:\d+B\]$/);
    assert.ok(r1);
    // the CLI got a real base64 image block (decoded PNG magic), and the event / raw log hold only the reference
    const seen = t.lines(t.fakeLog).filter((l) => l.images);
    assert.deepEqual(seen[0].images, [{ media_type: "image/png", bytes: fx("tiny.png").length, magic: "89504e47" }]);
    const um = t.store.eventsAfter(0, s.id).find((e) => e.kind === "user_msg")!;
    assert.deepEqual(JSON.parse(um.payload), { text: "what is this", images: [{ id: ref.id, mime: "image/png", size: ref.size, sha256: ref.sha256, width: 96, height: 48 }] });
    const b64 = fx("tiny.png").toString("base64").slice(0, 60);
    for (const e of t.store.eventsAfter(0, s.id)) assert.ok(!e.payload.includes(b64) && !(e.text ?? "").includes(b64));
    const raw = fs.readFileSync(path.join(t.dataDir, "sessions", s.id, "raw.jsonl"), "utf8");
    assert.ok(!raw.includes(b64));
    // --- image-only message works too
    assert.equal((await t.api("POST", `/api/sessions/${s.id}/messages`, { attachments: [ref.id] })).status, 202);
    await t.reply(s.id, /^echo:  \[images: 1 /);
    // --- dormant -> wake with an image: the new process gets --resume and the image block
    await t.manager.stopProcess(s.id);
    assert.equal(t.store.getSession(s.id)!.status, "dormant");
    const ref2 = await (await t.upload(s.id, fx("tiny.jpg"))).json();
    assert.equal(ref2.mime, "image/jpeg");
    await t.api("POST", `/api/sessions/${s.id}/messages`, { text: "after wake", attachments: [ref.id, ref2.id] });
    await t.reply(s.id, /^echo: after wake \[images: 2 image\/png:\d+B,image\/jpeg:\d+B\]$/);
    const spawns = t.lines(t.fakeLog).filter((l) => l.argv);
    assert.equal(spawns.length, 2);
    assert.ok(spawns[1].argv.includes("--resume"));
    // --- the handoff brief only notes the images
    const brief = buildBrief(t.store, s.id).text;
    assert.match(brief, /\[2 images omitted\] after wake/);
    assert.match(brief, /\[1 image omitted\]/);
    assert.ok(!brief.includes(b64));
  } finally { await t.close(); }
});

test("images: message total over the limit is a 413, archived sessions refuse, an agent without image support refuses", async () => {
  const t = await setup();
  try {
    const s = await (await t.api("POST", "/api/sessions", { cwd: t.proj })).json();
    // three ~7.9 MB images (each valid by its header, padded) exceed the 20 MB message total
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const pad = Buffer.alloc(ATTACH_LIMITS.maxImageBytes - 100000, i + 1);
      const r = await t.upload(s.id, Buffer.concat([fx("tiny.png"), pad]));
      assert.equal(r.status, 201);
      ids.push((await r.json()).id);
    }
    const r = await t.api("POST", `/api/sessions/${s.id}/messages`, { text: "x", attachments: ids });
    assert.equal(r.status, 413);
    assert.match((await r.json()).error, /total 20 MB/);
    // the same session can still send one of them
    assert.equal((await t.api("POST", `/api/sessions/${s.id}/messages`, { text: "one", attachments: [ids[0]] })).status, 202);
    await t.reply(s.id, /^echo: one \[images: 1 /);
    // an agent that has not been verified to take images refuses uploads and image messages with a clear message
    const cap = t.manager.adapters.get("claude")!.capabilities;
    cap.supportsImages = false;
    try {
      const up = await t.upload(s.id, fx("tiny.png"));
      assert.equal(up.status, 409);
      assert.match((await up.json()).error, /cannot take images/);
      const m = await t.api("POST", `/api/sessions/${s.id}/messages`, { text: "x", attachments: [ids[0]] });
      assert.equal(m.status, 409);
      assert.match((await m.json()).error, /cannot take images/);
    } finally { cap.supportsImages = true; }
    // archived: no uploads
    await t.manager.stopProcess(s.id);
    await t.api("POST", `/api/sessions/${s.id}/archive`, {});
    assert.equal((await t.upload(s.id, fx("tiny.png"))).status, 409);
  } finally { await t.close(); }
});

test("images: MCP session tokens cannot upload or fetch; delete removes only that session's attachments directory, archive keeps it", async () => {
  const t = await setup();
  try {
    const a = await (await t.api("POST", "/api/sessions", { cwd: t.proj, name: "a" })).json();
    const b = await (await t.api("POST", "/api/sessions", { cwd: t.proj, name: "b" })).json();
    const ra = await (await t.upload(a.id, fx("tiny.png"))).json();
    const rb = await (await t.upload(b.id, fx("tiny.gif"))).json();
    await t.api("POST", `/api/sessions/${a.id}/messages`, { text: "hi", attachments: [ra.id] });
    await t.reply(a.id, /^echo: hi /);
    const mcpToken = (t.manager as any).tokenOf.get(a.id) as string;
    assert.ok(mcpToken);
    const bearer = { authorization: `Bearer ${mcpToken}` };
    assert.equal((await fetch(`${t.base}/api/sessions/${a.id}/attachments/${ra.id}`, { headers: bearer })).status, 401);
    assert.equal((await t.upload(a.id, fx("tiny.png"), "image/png", bearer)).status, 401);
    // archive keeps the files
    await t.manager.stopProcess(a.id);
    assert.equal((await t.api("POST", `/api/sessions/${a.id}/archive`, {})).status, 200);
    const dirA = path.join(t.dataDir, "sessions", a.id, "attachments"), dirB = path.join(t.dataDir, "sessions", b.id, "attachments");
    assert.ok(fs.existsSync(path.join(dirA, ra.id)));
    assert.equal((await fetch(`${t.base}/api/sessions/${a.id}/attachments/${ra.id}`, { headers: t.auth })).status, 200); // still readable when archived
    // delete removes the attachments dir of that session only; raw.jsonl is not part of this change
    const del = await t.api("DELETE", `/api/sessions/${a.id}`);
    assert.equal(del.status, 200);
    assert.equal((await del.json()).attachment_dirs_removed, 1);
    assert.ok(!fs.existsSync(dirA));
    assert.ok(fs.existsSync(path.join(t.dataDir, "sessions", a.id, "raw.jsonl")));
    assert.ok(fs.existsSync(path.join(dirB, rb.id)));
  } finally { await t.close(); }
});

test("images to Codex: localImage path items for chat and worker threads, no base64 on the wire, wake keeps working", async () => {
  const t = await setup({ codex: true });
  try {
    const s = await (await t.api("POST", "/api/sessions", { cwd: t.proj, agent: "codex" })).json();
    assert.equal(s.agent, "codex");
    const ref = await (await t.upload(s.id, fx("tiny.webp"))).json();
    assert.equal(ref.mime, "image/webp");
    await t.api("POST", `/api/sessions/${s.id}/messages`, { text: "look", attachments: [ref.id] });
    await t.reply(s.id, /^echo: look \[images: 1 localImage\]$/);
    const imgCalls = t.lines(t.codexLog).filter((l) => l.images);
    assert.deepEqual(imgCalls[0].images, [{ type: "localImage", path: path.join(t.dataDir, "sessions", s.id, "attachments", ref.id), urlLen: null, exists: true }]);
    const turn = t.lines(t.codexLog).find((l) => l.method === "turn/start")!;
    assert.deepEqual(turn.params.input.map((i: any) => i.type), ["localImage", "text"]);
    assert.ok(!JSON.stringify(turn).includes("base64"));
    // wake: the thread is resumed and a new image still goes through
    await t.manager.stopProcess(s.id);
    await t.api("POST", `/api/sessions/${s.id}/messages`, { attachments: [ref.id] });
    await t.reply(s.id, /^echo:  \[images: 1 localImage\]$/);
    assert.ok(t.lines(t.codexLog).some((l) => l.method === "thread/resume"));
    // a worker thread (normal home server) takes them the same way
    const w = t.manager.createSession({ cwd: t.proj, agent: "codex", role: "worker" });
    const wref = await (await t.upload(w.id, fx("tiny.png"))).json();
    await t.api("POST", `/api/sessions/${w.id}/messages`, { text: "worker look", attachments: [wref.id] });
    await t.reply(w.id, /^echo: worker look \[images: 1 localImage\]$/);
  } finally { await t.close(); }
});
