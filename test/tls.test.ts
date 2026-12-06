import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.ts";
import { createHandler } from "../src/server.ts";
import { Store } from "../src/db.ts";
import { SessionManager } from "../src/session-manager.ts";
import { classifyPath, type PolicyContext } from "../src/policy.ts";
import { sandboxDenyRead } from "../src/claude-runner.ts";
import { CertStore, checkTailscaleName, createListener, isLoopbackHost, setupTls, splitPem, tailscaleCertFiles, type TlsConfig } from "../src/tls.ts";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const NAME = "host.tail1234.ts.net";
const made: string[] = [];
const tmp = (label: string) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), `maestro-tls-${label}-`)); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

/** Throwaway self-signed pair, generated per test run; nothing is checked in. */
function selfSigned(dir: string, stem: string, name = NAME) {
  const certFile = path.join(dir, `${stem}.crt`), keyFile = path.join(dir, `${stem}.key`);
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2",
    "-keyout", keyFile, "-out", certFile, "-subj", `/CN=${name}`, "-addext", `subjectAltName=DNS:${name}`], { stdio: "ignore" });
  return { certFile, keyFile, cert: fs.readFileSync(certFile, "utf8"), key: fs.readFileSync(keyFile, "utf8") };
}

const files = (certFile?: string, keyFile?: string): TlsConfig => ({ certFile, keyFile, tailscaleName: undefined, tailscaleBin: "tailscale" });
const quiet = () => {};

/** HTTPS request that trusts only `ca` and checks the certificate against NAME. */
function secureRequest(port: number, ca: string, o: { path?: string; method?: string; headers?: Record<string, string>; body?: string } = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; fingerprint: string }>((resolve, reject) => {
    const req = https.request({ host: "127.0.0.1", port, ca, servername: NAME, agent: false, path: o.path ?? "/", method: o.method ?? "GET",
      headers: { host: `${NAME}:${port}`, ...o.headers } }, (res) => {
      const fingerprint = (res.socket as import("node:tls").TLSSocket).getPeerCertificate().fingerprint256;
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, fingerprint }));
    });
    req.on("error", reject);
    req.end(o.body);
  });
}

const listen = (s: http.Server) => new Promise<number>((resolve) => s.listen(0, "127.0.0.1", () => resolve((s.address() as { port: number }).port)));

test("config: TLS is off by default; paths are made absolute", () => {
  assert.deepEqual(loadConfig({}).tls, { certFile: undefined, keyFile: undefined, tailscaleName: undefined, tailscaleBin: "tailscale" });
  const c = loadConfig({ MAESTRO_TLS_CERT: "a.crt", MAESTRO_TLS_KEY: "/k/a.key" }).tls;
  assert.equal(c.certFile, path.resolve("a.crt"));
  assert.equal(c.keyFile, "/k/a.key");
});

test("setup: nothing set = no TLS; half set, unreadable, invalid or mismatched files refuse to start", async () => {
  const dir = tmp("setup");
  const a = selfSigned(dir, "a"), b = selfSigned(dir, "b");
  assert.equal(await setupTls(files(), dir, quiet), null);
  await assert.rejects(setupTls(files(a.certFile), dir, quiet), /MAESTRO_TLS_KEY is not/);
  await assert.rejects(setupTls(files(undefined, a.keyFile), dir, quiet), /MAESTRO_TLS_CERT is not/);
  await assert.rejects(setupTls(files(path.join(dir, "nope"), a.keyFile), dir, quiet), /cannot read the TLS certificate file .*ENOENT/);
  fs.writeFileSync(path.join(dir, "empty"), "");
  await assert.rejects(setupTls(files(path.join(dir, "empty"), a.keyFile), dir, quiet), /not a valid PEM certificate/);
  await assert.rejects(setupTls(files(a.certFile, path.join(dir, "empty")), dir, quiet), /not a valid unencrypted PEM private key/);
  await assert.rejects(setupTls(files(a.certFile, b.keyFile), dir, quiet), /does not belong/);
  await assert.rejects(setupTls({ ...files(a.certFile, a.keyFile), tailscaleName: NAME }, dir, quiet), /not both/);
  const rt = (await setupTls(files(a.certFile, a.keyFile), dir, quiet))!;
  assert.equal(rt.hostName, NAME);
  rt.stop();
});

test("main.ts exits with a clear message instead of starting on http", () => {
  const dir = tmp("main");
  const env = { PATH: process.env.PATH, HOME: dir, MAESTRO_DATA_DIR: path.join(dir, "data"), MAESTRO_PORT: "1", MAESTRO_NO_TAILSCALE: "1", MAESTRO_TLS_CERT: path.join(dir, "only.crt") };
  const r = spawnSync(process.execPath, [path.join(ROOT, "src", "main.ts")], { env, encoding: "utf8", timeout: 20_000 });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /HTTPS: MAESTRO_TLS_CERT is set but MAESTRO_TLS_KEY is not/);
  assert.doesNotMatch(r.stdout, /listening/);
});

test("listeners: https off loopback, http on loopback; the cookie is Secure only over https; Host / Origin with a DNS name work", async () => {
  assert.ok(isLoopbackHost("127.0.0.1"));
  assert.ok(!isLoopbackHost("100.101.102.103"));
  const dir = tmp("listen");
  const a = selfSigned(dir, "a");
  const store = new Store(path.join(dir, "db.sqlite"));
  const manager = new SessionManager({ store, dataDir: dir, claudeBin: "false" });
  const handler = createHandler({ store, manager, token: "test-token", fsRoots: [dir] });
  const rt = (await setupTls(files(a.certFile, a.keyFile), dir, quiet))!;
  const lo = createListener("127.0.0.1", handler, rt);
  // the address is injected as non-loopback; the socket itself is bound to 127.0.0.1
  const wide = createListener("100.101.102.103", handler, rt);
  const off = createListener("100.101.102.103", handler, null);
  assert.deepEqual([lo.scheme, wide.scheme, off.scheme], ["http", "https", "http"]);
  const loPort = await listen(lo.server), widePort = await listen(wide.server);
  try {
    const body = JSON.stringify({ token: "test-token" });
    const login = (headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${loPort}/api/login`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
    const plain = await login();
    assert.equal(plain.status, 200);
    assert.doesNotMatch(plain.headers.get("set-cookie")!, /Secure/);
    assert.match((await login({ "x-forwarded-proto": "https" })).headers.get("set-cookie")!, /; Secure$/);

    const secure = await secureRequest(widePort, a.cert, { method: "POST", path: "/api/login", body, headers: { "content-type": "application/json", origin: `https://${NAME}:${widePort}` } });
    assert.equal(secure.status, 200);
    const cookie = secure.headers["set-cookie"]![0];
    assert.match(cookie, /HttpOnly; SameSite=Strict; Path=\/; Max-Age=\d+; Secure$/);
    const state = await secureRequest(widePort, a.cert, { path: "/api/state", headers: { cookie: cookie.split(";")[0] } });
    assert.equal(state.status, 200);
    await assert.rejects(fetch(`http://127.0.0.1:${widePort}/`), "plain http is not served on the TLS listener");
  } finally {
    rt.stop();
    for (const s of [lo.server, wide.server]) { s.close(); s.closeAllConnections(); }
    await manager.shutdown();
    store.close();
  }
});

test("hot reload: a new pair is served without restart; a bad or half-written one keeps the old and warns once", async () => {
  const dir = tmp("reload");
  const a = selfSigned(dir, "a"), b = selfSigned(dir, "b");
  const certFile = path.join(dir, "live.crt"), keyFile = path.join(dir, "live.key");
  fs.writeFileSync(certFile, a.cert); fs.writeFileSync(keyFile, a.key);
  const logs: string[] = [];
  const store = new CertStore(certFile, keyFile, (m) => logs.push(m));
  const { server } = createListener("10.0.0.1", (_q, res) => res.end("ok"), { store });
  const port = await listen(server);
  try {
    const first = (await secureRequest(port, a.cert)).fingerprint;
    assert.equal(store.check(), false);

    fs.writeFileSync(certFile, b.cert); // key not written yet: mismatch
    assert.equal(store.check(), false);
    assert.equal(store.check(), false);
    assert.equal(logs.filter((l) => /not reloaded.*does not belong/.test(l)).length, 1);
    assert.equal((await secureRequest(port, a.cert)).fingerprint, first);

    fs.rmSync(certFile);
    assert.equal(store.check(), false);
    assert.match(logs.at(-1)!, /not reloaded.*ENOENT/);

    fs.writeFileSync(certFile, b.cert); fs.writeFileSync(keyFile, b.key);
    assert.equal(store.check(), true);
    assert.notEqual((await secureRequest(port, b.cert)).fingerprint, first);
    assert.ok(logs.every((l) => !l.includes("PRIVATE KEY")));

    store.watch(20); // the timer picks up a change by itself
    fs.writeFileSync(certFile, a.cert); fs.writeFileSync(keyFile, a.key);
    for (let i = 0; i < 100 && store.pair.cert !== a.cert; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal((await secureRequest(port, a.cert)).fingerprint, first);
  } finally {
    store.stop();
    server.close(); server.closeAllConnections();
  }
});

/** A stand-in for `tailscale`: records its arguments, prints out.pem, or fails with the text in `fail`. Never the real binary. */
function fakeTailscale() {
  const dir = tmp("fake-ts");
  const bin = path.join(dir, "tailscale");
  fs.writeFileSync(bin, `#!/bin/sh\nd=$(dirname "$0")\necho "$@" >> "$d/args"\nif [ -f "$d/fail" ]; then cat "$d/fail" >&2; exit 1; fi\ncat "$d/out.pem"\n`, { mode: 0o755 });
  const put = (name: string, content: string) => fs.writeFileSync(path.join(dir, name), content);
  return { dir, bin, put, args: () => fs.readFileSync(path.join(dir, "args"), "utf8").trim().split("\n"), fail: (m: string) => put("fail", m), ok: () => fs.rmSync(path.join(dir, "fail"), { force: true }) };
}

test("tailscale name validation", () => {
  assert.equal(checkTailscaleName(" Host.Tail1234.ts.net. "), NAME);
  for (const bad of ["host", "tail1234.ts.net", "host.example.com", "-x.tail.ts.net", "a b.tail.ts.net", "host.tail.ts.net;id", "../x.tail.ts.net", "--help"]) {
    assert.throws(() => checkTailscaleName(bad), /MAESTRO_TLS_TAILSCALE/, bad);
  }
});

test("tailscale: issues into <data>/tls from stdout, renews, falls back to the earlier certificate, fails clearly without one", async () => {
  const dataDir = tmp("ts-data"), src = tmp("ts-src");
  const a = selfSigned(src, "a"), b = selfSigned(src, "b");
  const ts = fakeTailscale();
  const cfg: TlsConfig = { ...files(), tailscaleName: `${NAME}.`, tailscaleBin: ts.bin };
  const logs: string[] = [];
  const log = (m: string) => logs.push(m);

  ts.fail("Access denied: cert access denied");
  await assert.rejects(setupTls(cfg, dataDir, log), /cert access denied.*No usable certificate.*HTTPS Certificates/s);
  assert.ok(!fs.existsSync(path.join(dataDir, "tls")));
  await assert.rejects(setupTls({ ...cfg, tailscaleBin: path.join(src, "missing") }, dataDir, log), /program not found \(set MAESTRO_TAILSCALE_BIN\)/);

  ts.ok();
  ts.put("out.pem", a.cert.replace(/\n/g, "\r\n") + a.key); // CRLF as a Windows program might print
  const rt = (await setupTls(cfg, dataDir, log))!;
  const out = tailscaleCertFiles(dataDir, NAME);
  assert.equal(ts.args().at(-1), `cert --cert-file - --key-file - ${NAME}`);
  assert.equal(fs.statSync(path.join(dataDir, "tls")).mode & 0o777, 0o700);
  assert.equal(fs.statSync(out.keyFile).mode & 0o777, 0o600);
  assert.equal(rt.hostName, NAME);
  assert.equal(rt.store.pair.cert, a.cert);

  ts.put("out.pem", b.cert + b.key);
  await rt.refresh();
  assert.equal(rt.store.pair.cert, b.cert);
  ts.fail(`boom\n${a.key}`);
  await rt.refresh();
  assert.equal(rt.store.pair.cert, b.cert);
  assert.match(logs.at(-1)!, /renewal failed, keeping the current one.*boom/);
  rt.stop();

  logs.length = 0;
  const again = (await setupTls(cfg, dataDir, log))!;
  assert.equal(again.store.pair.cert, b.cert);
  assert.match(logs.join("\n"), /using the certificate issued earlier/);
  again.stop();

  // output that is not a usable pair for this name never replaces the files
  ts.ok();
  const other = selfSigned(src, "other", "else.tail1234.ts.net");
  for (const bad of ["not pem", a.cert, a.cert + b.key, other.cert + other.key]) {
    ts.put("out.pem", bad);
    const r = (await setupTls(cfg, dataDir, log))!;
    assert.equal(r.store.pair.cert, b.cert);
    r.stop();
  }
  assert.ok(logs.every((l) => !l.includes("PRIVATE KEY")), "no key material in the log");
  assert.throws(() => splitPem(a.key), /did not print/);
});

test("sessions cannot read the TLS key: <data>/tls and a key outside it are always denied and in the sandbox denyRead", () => {
  const home = tmp("home"), dataDir = path.join(home, "data"), elsewhere = tmp("keys"), proj = path.join(home, "proj");
  const key = path.join(elsewhere, "server.key");
  fs.writeFileSync(key, "x");
  const ctx: PolicyContext = { role: "worker", profile: "worker", agent: "claude", cwd: proj, projectDir: proj, home, dataDir, extraDeny: [key], rules: [] };
  assert.equal(classifyPath(tailscaleCertFiles(dataDir, NAME).keyFile, ctx).zone, "deny");
  assert.equal(classifyPath(key, ctx).zone, "deny");
  assert.ok(sandboxDenyRead(dataDir, [key]).includes(dataDir));
  assert.ok(sandboxDenyRead(dataDir, [key]).includes(key));
});
