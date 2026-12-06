import fs from "node:fs";
import type http from "node:http";
import { APP_NAME, MCP_PATH, loadConfig } from "./config.ts";
import { Store } from "./db.ts";
import { SessionManager } from "./session-manager.ts";
import { createHandler } from "./server.ts";
import { detectTailscaleIP, loadOrCreateToken, tcpProbe } from "./net.ts";
import { childEnvPlan } from "./claude-runner.ts";
import { resolveCodexPackageDir } from "./agents/codex-home.ts";
import { loadSlack } from "./slack.ts";
import { Notifier, cleanPublicUrl } from "./notify.ts";
import { AttentionFeed } from "./attention.ts";
import { Inbox } from "./inbox.ts";
import { createListener, describe, setupTls, type TlsRuntime } from "./tls.ts";

const cfg = loadConfig();
const { token, created } = loadOrCreateToken(cfg.tokenPath);

if (await tcpProbe("127.0.0.1", cfg.port, 500)) {
  console.error(`[${APP_NAME}] port ${cfg.port} on 127.0.0.1 is already in use (another instance?). Set MAESTRO_PORT.`);
  process.exit(1);
}

// Bind only loopback + the Tailscale address; never 0.0.0.0 (design §8.2).
const tsIP = process.env.MAESTRO_NO_TAILSCALE ? null : await detectTailscaleIP();

const log = (m: string) => console.log(`[${APP_NAME}] ${m}`);

// HTTPS (design §8.2, docs/https.md): configured but unusable = do not start; never fall back to http.
let tls: TlsRuntime | null = null;
try { tls = await setupTls(cfg.tls, cfg.dataDir, log); }
catch (e: any) {
  console.error(`[${APP_NAME}] HTTPS: ${e.message}`);
  process.exit(1);
}

// Slack credential files and the TLS private key must never be readable by sessions: always-deny paths + sandbox denyRead
// (design §8.6, §8.2). <data dir>/tls is covered by the data dir itself; a key elsewhere (and a symlink's target) is added here.
const tlsKeys = cfg.tls.keyFile ? [...new Set([cfg.tls.keyFile, fs.realpathSync(cfg.tls.keyFile)])] : [];
const secretPaths = [cfg.slack.tokenFile, cfg.slack.webhookFile, ...tlsKeys];
cfg.claudeSandbox.denyRead = [...new Set([...cfg.claudeSandbox.denyRead, ...secretPaths])];

const store = new Store(cfg.dbPath, { log: (m) => console.log(`[${APP_NAME}] ${m}`) });
const manager = new SessionManager({ store, dataDir: cfg.dataDir, claudeBin: cfg.claudeBin, codexBin: cfg.codexBin,
  defaultModel: cfg.defaultModel, defaultModels: { codex: cfg.codexDefaultModel }, idleMs: cfg.idleMinutes * 60_000, maxRunning: cfg.maxRunning,
  // The CLIs run on this host and always reach the MCP endpoint over loopback (bound below).
  mcpUrl: `http://127.0.0.1:${cfg.port}${MCP_PATH}`, maxDepth: cfg.maxDepth, maxChildren: cfg.maxChildren,
  parentApprove: cfg.parentApprove, parentApproveTimeoutMs: cfg.parentApproveTimeoutSec * 1000, claudeSandbox: cfg.claudeSandbox, secretPaths });
const slack = loadSlack(cfg.slack);
// With HTTPS the link needs the certificate's name; the bare address would not match it.
const publicUrl = cleanPublicUrl(cfg.slack.publicUrl) ?? (tsIP ? `${tls ? "https" : "http"}://${tls?.hostName ?? tsIP}:${cfg.port}` : undefined);
const feed = new AttentionFeed({ store, source: manager, log });
const inbox = new Inbox({ store, feed, source: manager, log });
const notifier = new Notifier({ store, source: manager, feed, transport: slack.transport, status: slack.status, problem: slack.problem, detail: cfg.slack.detail, publicUrl,
  maxPerMinute: cfg.slack.maxPerMinute, log: (m) => console.log(`[${APP_NAME}] ${m}`) });
const handler = createHandler({ store, manager, token, notifier, inbox });

const hosts = ["127.0.0.1", ...(tsIP ? [tsIP] : [])];
const servers: http.Server[] = [];
const schemes = new Map<http.Server, "http" | "https">();
for (const host of hosts) {
  const { server: srv, scheme } = createListener(host, handler, tls);
  schemes.set(srv, scheme);
  srv.requestTimeout = 0; // SSE connections are long-lived
  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(cfg.port, host, () => resolve());
  }).catch((e) => {
    console.error(`[${APP_NAME}] cannot bind ${host}:${cfg.port}: ${e.message}`);
    if (host === "127.0.0.1") process.exit(1);
  });
  if (srv.listening) servers.push(srv);
}

console.log(`[${APP_NAME}] data dir: ${cfg.dataDir} (schema v${store.migration.to})`);
console.log(`[${APP_NAME}] idle -> dormant after ${cfg.idleMinutes} min; max ${cfg.maxRunning} live sessions; sub-sessions: depth ${cfg.maxDepth}, ${cfg.maxChildren} live children per parent`);
{
  // names only, never values (design §6.7)
  const env = childEnvPlan(process.env);
  console.log(`[${APP_NAME}] child env: whitelist; ${env.dropped.length} host variables dropped, ${env.kept.length} passed (${env.kept.join(", ")}); MAESTRO_CHILD_ENV_PASSTHROUGH: ${cfg.childEnvPassthrough.length ? cfg.childEnvPassthrough.join(", ") : "(empty)"}`);
  if (env.refused.length) console.warn(`[${APP_NAME}] MAESTRO_CHILD_ENV_PASSTHROUGH: never passed (CLAUDE*/ANTHROPIC*/OPENAI*/CODEX*): ${env.refused.join(", ")}`);
}
console.log(`[${APP_NAME}] Claude Bash sandbox for worker sessions: ${cfg.claudeSandbox.enabled ? "ON (MAESTRO_CLAUDE_SANDBOX; failIfUnavailable: a session refuses to start without bwrap + socat)" : "off (MAESTRO_CLAUDE_SANDBOX=1 enables it)"}`);
console.log(`[${APP_NAME}] permission modes: Auto (sub-sessions only; medium-risk requests reviewed by the parent session, system-level ones still ask you), Manual, Accept edits (default), Plan. ${cfg.parentApprove ? `New workers that have a parent start in Auto (parent timeout ${cfg.parentApproveTimeoutSec}s, then the user is asked)` : `MAESTRO_PARENT_APPROVE=1 makes Auto the default for new workers that have a parent (parent timeout ${cfg.parentApproveTimeoutSec}s)`}`);
try { console.log(`[${APP_NAME}] Codex chat sandbox profile chat_min reads: :minimal + ${resolveCodexPackageDir(cfg.codexBin)}`); }
catch (e: any) { console.warn(`[${APP_NAME}] Codex chat sessions will fail to start: ${e.message}`); }
if (slack.transport) console.log(`[${APP_NAME}] Slack notifications: ON (${slack.status}); message detail: ${cfg.slack.detail ? "ON (truncated command/path of approvals)" : "off (summaries only)"}; links: ${publicUrl ? publicUrl : "none (set MAESTRO_PUBLIC_URL)"}; max ${cfg.slack.maxPerMinute}/min`);
else console.log(`[${APP_NAME}] Slack notifications: OFF (${slack.status})`);
if (slack.problem) console.warn(`[${APP_NAME}] Slack: ${slack.problem}`);
console.log(`[${APP_NAME}] MCP server '${APP_NAME}' at http://127.0.0.1:${cfg.port}${MCP_PATH} (per-session tokens)`);
console.log(`[${APP_NAME}] token file: ${cfg.tokenPath} (0600)${created ? " - generated now" : ""}`);
if (created) console.log(`[${APP_NAME}] token: ${token}`);
for (const s of servers) {
  const a = s.address() as { address: string; port: number };
  const scheme = schemes.get(s)!;
  const url = scheme === "https" && tls?.hostName ? `https://${tls.hostName}:${a.port}/ (on ${a.address})` : `${scheme}://${a.address}:${a.port}/`;
  console.log(`[${APP_NAME}] listening: ${url}   (first visit: append #token=<token>)`);
}
if (tls) {
  log(`HTTPS certificate (${tls.source === "tailscale" ? "tailscale cert, renewed daily" : "files"}): ${describe(tls.store.pair)}; reloaded when the files change`);
  if (![...schemes].some(([s, scheme]) => scheme === "https" && s.listening)) console.warn(`[${APP_NAME}] WARNING: HTTPS is configured but there is no non-loopback listener, so nothing is served over HTTPS`);
}
if (!tsIP) console.log(`[${APP_NAME}] ${process.env.MAESTRO_NO_TAILSCALE ? "MAESTRO_NO_TAILSCALE set" : "no Tailscale address found"}; loopback only`);

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  notifier.dispose(); inbox.dispose(); feed.dispose(); tls?.stop();
  for (const s of servers) { s.close(); s.closeAllConnections(); }
  await manager.shutdown();
  store.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
