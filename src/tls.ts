/**
 * Built-in HTTPS (design §8.2, docs/https.md). Non-loopback listeners serve HTTPS when a certificate is configured; loopback stays
 * plain http (the per-session MCP server and the CLI children use it). The certificate comes from two files (MAESTRO_TLS_CERT /
 * MAESTRO_TLS_KEY, any issuer) or, optionally, from `tailscale cert` (MAESTRO_TLS_TAILSCALE). Nothing here ever logs key material,
 * and a problem with a configured certificate never turns into plain http.
 */
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import tls from "node:tls";

export interface TlsConfig {
  certFile: string | undefined;
  keyFile: string | undefined;
  /** Full MagicDNS name (machine.tailnet.ts.net): the daemon obtains the certificate with `tailscale cert`. */
  tailscaleName: string | undefined;
  tailscaleBin: string;
}

type Log = (message: string) => void;

export interface CertPair { cert: string; key: string; names: string[]; notBefore: Date; notAfter: Date }

const RELOAD_MS = 10_000;
const REFRESH_MS = 24 * 3600_000;
const CERT_TIMEOUT_MS = 90_000;

const expired = (p: CertPair, now = Date.now()) => p.notAfter.getTime() <= now;

/** Parse and cross-check a PEM pair; throws a readable error (never containing the key). */
export function parsePair(cert: string, key: string): CertPair {
  let x509: crypto.X509Certificate;
  try { x509 = new crypto.X509Certificate(cert); } catch (e: any) { throw new Error(`the certificate is not a valid PEM certificate (${e.code ?? e.message})`); }
  let keyObject: crypto.KeyObject;
  try { keyObject = crypto.createPrivateKey(key); } catch (e: any) { throw new Error(`the private key is not a valid unencrypted PEM private key (${e.code ?? "parse error"})`); }
  if (!x509.checkPrivateKey(keyObject)) throw new Error("the private key does not belong to the certificate");
  // also checks the rest of the chain and what OpenSSL accepts (e.g. too weak keys)
  try { tls.createSecureContext({ cert, key }); } catch (e: any) { throw new Error(`OpenSSL rejects the certificate / key: ${e.message}`); }
  const names = (x509.subjectAltName ?? "").split(",").map((s) => s.trim()).filter((s) => s.startsWith("DNS:")).map((s) => s.slice(4));
  return { cert, key, names, notBefore: new Date(x509.validFrom), notAfter: new Date(x509.validTo) };
}

function readPem(file: string, what: string): string {
  try { return fs.readFileSync(file, "utf8"); }
  catch (e: any) { throw new Error(`cannot read the TLS ${what} file ${file} (${e.code ?? e.message})`); }
}

/** The live certificate: loaded once (throws), then re-read from its files and pushed into the HTTPS servers when they change. */
export class CertStore {
  readonly certFile: string;
  readonly keyFile: string;
  pair: CertPair;
  private readonly log: Log;
  private readonly servers = new Set<https.Server>();
  private seen: string;
  private lastProblem = "";
  private timer: NodeJS.Timeout | undefined;

  constructor(certFile: string, keyFile: string, log: Log) {
    this.certFile = certFile;
    this.keyFile = keyFile;
    this.log = log;
    const cert = readPem(certFile, "certificate"), key = readPem(keyFile, "private key");
    try { this.pair = parsePair(cert, key); }
    catch (e: any) { throw new Error(`invalid TLS files (certificate ${certFile}, key ${keyFile}): ${e.message}`); }
    this.seen = digest(cert, key);
    this.warnDates(this.pair);
  }

  attach(server: https.Server) { this.servers.add(server); }

  /** Re-read the files; true when a new certificate was installed. A bad or half-written new file keeps the old one. */
  check(): boolean {
    let cert: string, key: string, next: CertPair;
    try {
      cert = readPem(this.certFile, "certificate");
      key = readPem(this.keyFile, "private key");
      if (digest(cert, key) === this.seen) { this.lastProblem = ""; return false; }
      next = parsePair(cert, key);
      if (expired(next) && !expired(this.pair)) throw new Error(`the new certificate expired on ${next.notAfter.toISOString()}`);
    } catch (e: any) {
      if (e.message !== this.lastProblem) this.log(`WARNING: TLS certificate not reloaded, still using the previous one: ${e.message}`);
      this.lastProblem = e.message;
      return false;
    }
    for (const s of this.servers) s.setSecureContext({ cert, key });
    this.pair = next;
    this.seen = digest(cert, key);
    this.lastProblem = "";
    this.log(`TLS certificate reloaded (${describe(next)})`);
    this.warnDates(next);
    return true;
  }

  /** Poll (not fs.watch): survives rename and symlink swaps (certbot, lego) and works on any filesystem. */
  watch(ms = RELOAD_MS) {
    this.timer ??= setInterval(() => this.check(), ms);
    this.timer.unref();
  }

  stop() { clearInterval(this.timer); this.timer = undefined; this.servers.clear(); }

  private warnDates(p: CertPair) {
    if (expired(p)) this.log(`WARNING: the TLS certificate EXPIRED on ${p.notAfter.toISOString()}; browsers will refuse it`);
    else if (p.notBefore.getTime() > Date.now()) this.log(`WARNING: the TLS certificate is not valid before ${p.notBefore.toISOString()}`);
  }
}

const digest = (a: string, b: string) => crypto.createHash("sha256").update(a).update("\0").update(b).digest("hex");

export const describe = (p: CertPair) => `${p.names.join(", ") || "no DNS names"}; valid until ${p.notAfter.toISOString().slice(0, 10)}`;

// ---------------------------------------------------------------- Tailscale (optional)

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const TS_NAME = new RegExp(`^(?:${LABEL}\\.){2,}ts\\.net$`);

/** Lower-cased full ts.net name (a trailing dot, as in `tailscale status --json`, is dropped); throws on anything else. */
export function checkTailscaleName(raw: string): string {
  const name = raw.trim().toLowerCase().replace(/\.$/, "");
  if (name.length > 253 || !TS_NAME.test(name)) throw new Error(`MAESTRO_TLS_TAILSCALE must be the full MagicDNS name of this machine (machine.tailnet-name.ts.net), got ${JSON.stringify(raw.slice(0, 80))}`);
  return name;
}

const PEM_BLOCK = /-----BEGIN ([A-Z0-9 ]+)-----[\s\S]*?-----END \1-----/g;

/** Split the combined stdout of `tailscale cert --cert-file - --key-file -` into chain and key. */
export function splitPem(out: string): { cert: string; key: string } {
  const certs: string[] = [], keys: string[] = [];
  for (const m of out.replace(/\r\n/g, "\n").matchAll(PEM_BLOCK)) {
    if (m[1] === "CERTIFICATE") certs.push(m[0]);
    else if (m[1].endsWith("PRIVATE KEY")) keys.push(m[0]);
  }
  if (!certs.length || keys.length !== 1) throw new Error("`tailscale cert` did not print a certificate and one private key");
  return { cert: certs.join("\n") + "\n", key: keys[0] + "\n" };
}

/**
 * Both outputs go to stdout, so the binary never needs to write a file: this also works with the Windows tailscale.exe called from
 * WSL (no path translation, no access to the WSL filesystem), and the daemon alone decides the file modes. Errors quote stderr only.
 */
function runTailscaleCert(bin: string, name: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(bin, ["cert", "--cert-file", "-", "--key-file", "-", name], { timeout: timeoutMs, maxBuffer: 1024 * 1024, encoding: "utf8" }, (err: any, stdout, stderr) => {
      if (!err) return resolve(stdout);
      const detail = String(stderr).replace(PEM_BLOCK, "[PEM removed]").replace(/\s+/g, " ").trim().slice(0, 400);
      const why = err.code === "ENOENT" ? "program not found (set MAESTRO_TAILSCALE_BIN)" : err.killed ? `no result after ${timeoutMs / 1000}s` : detail || `exit ${err.code}`;
      reject(new Error(`\`${bin} cert ${name}\` failed: ${why}`));
    });
    child.stdin?.end();
  });
}

function writeAtomic(file: string, content: string, mode: number) {
  const tmp = `${file}.tmp`;
  fs.rmSync(tmp, { force: true });
  fs.writeFileSync(tmp, content, { mode, flag: "wx" });
  fs.renameSync(tmp, file);
}

export const tailscaleCertFiles = (dataDir: string, name: string) => ({ certFile: path.join(dataDir, "tls", `${name}.crt`), keyFile: path.join(dataDir, "tls", `${name}.key`) });

/** Obtain / renew the certificate into <data dir>/tls (dir 0700, key 0600). Nothing is written unless the output is a valid pair for `name`. */
export async function issueTailscaleCert(o: { bin: string; name: string; dataDir: string; timeoutMs?: number }): Promise<void> {
  const out = await runTailscaleCert(o.bin, o.name, o.timeoutMs ?? CERT_TIMEOUT_MS);
  const { cert, key } = splitPem(out);
  parsePair(cert, key);
  if (!new crypto.X509Certificate(cert).checkHost(o.name)) throw new Error(`\`tailscale cert\` returned a certificate that does not cover ${o.name}`);
  const { certFile, keyFile } = tailscaleCertFiles(o.dataDir, o.name);
  const dir = path.dirname(certFile);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  writeAtomic(keyFile, key, 0o600);
  writeAtomic(certFile, cert, 0o644);
}

// ---------------------------------------------------------------- setup + listeners

export interface TlsRuntime {
  store: CertStore;
  /** Name to put into links, when the configuration or the certificate gives one. */
  hostName: string | undefined;
  source: "files" | "tailscale";
  /** Tailscale only: run `tailscale cert` again and reload; failures are logged, never thrown. */
  refresh: () => Promise<void>;
  stop: () => void;
}

/** null = HTTPS not configured. Throws (the daemon must not start) when it is configured but cannot be served. */
export async function setupTls(cfg: TlsConfig, dataDir: string, log: Log): Promise<TlsRuntime | null> {
  const { certFile, keyFile, tailscaleName } = cfg;
  if (tailscaleName && (certFile || keyFile)) throw new Error("set either MAESTRO_TLS_TAILSCALE or MAESTRO_TLS_CERT + MAESTRO_TLS_KEY, not both");
  if (!tailscaleName) {
    if (!certFile && !keyFile) return null;
    if (!certFile || !keyFile) throw new Error(`${certFile ? "MAESTRO_TLS_CERT" : "MAESTRO_TLS_KEY"} is set but ${certFile ? "MAESTRO_TLS_KEY" : "MAESTRO_TLS_CERT"} is not; HTTPS needs both`);
    const store = new CertStore(certFile, keyFile, log);
    store.watch();
    return { store, source: "files", hostName: store.pair.names.find((n) => !n.includes("*")), refresh: async () => {}, stop: () => store.stop() };
  }

  const name = checkTailscaleName(tailscaleName);
  const files = tailscaleCertFiles(dataDir, name);
  const issue = () => issueTailscaleCert({ bin: cfg.tailscaleBin, name, dataDir });
  let failure: Error | undefined;
  try { await issue(); } catch (e: any) { failure = e; }
  let store: CertStore;
  try { store = new CertStore(files.certFile, files.keyFile, log); }
  catch (e: any) {
    throw new Error(`${failure?.message ?? e.message}. No usable certificate from an earlier run in ${path.dirname(files.certFile)}. `
      + "Check that HTTPS Certificates are enabled in the Tailscale admin console and see docs/https.md");
  }
  if (failure) log(`WARNING: ${failure.message}; using the certificate issued earlier (${describe(store.pair)})`);
  const refresh = async () => {
    try { await issue(); } catch (e: any) { log(`WARNING: certificate renewal failed, keeping the current one (${describe(store.pair)}): ${e.message}`); return; }
    store.check();
  };
  store.watch();
  const daily = setInterval(() => void refresh(), REFRESH_MS);
  daily.unref();
  return { store, source: "tailscale", hostName: name, refresh, stop: () => { clearInterval(daily); store.stop(); } };
}

export const isLoopbackHost = (host: string) => host === "localhost" || host === "::1" || /^127\./.test(host);

/** One listener's server: HTTPS for a non-loopback address when a certificate is configured, plain http otherwise. */
export function createListener(host: string, handler: http.RequestListener, runtime: Pick<TlsRuntime, "store"> | null,
  isLoopback: (h: string) => boolean = isLoopbackHost): { server: http.Server; scheme: "http" | "https" } {
  if (!runtime || isLoopback(host)) return { server: http.createServer(handler), scheme: "http" };
  const { cert, key } = runtime.store.pair;
  const server = https.createServer({ cert, key }, handler);
  runtime.store.attach(server);
  return { server, scheme: "https" };
}
