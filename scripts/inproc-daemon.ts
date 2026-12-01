// In-process daemon for real e2e scripts: same wiring as src/main.ts (Store, SessionManager with the MCP URL, HTTP
// handler incl. /mcp), loopback only, a throwaway data dir. Scripts use it when they need the internal manager path,
// e.g. to create a worker row directly (POST /api/sessions accepts chat only).
import http from "node:http";
import path from "node:path";
import { MCP_PATH, loadConfig } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { SessionManager } from "../src/session-manager.ts";
import { createHandler } from "../src/server.ts";
import { loadOrCreateToken } from "../src/net.ts";
import { AttentionFeed } from "../src/attention.ts";
import { Inbox } from "../src/inbox.ts";

export async function startDaemon(o: { dataDir: string; port?: number; env?: Record<string, string> }) {
  const port = o.port ?? 18000 + Math.floor(Math.random() * 1000);
  const cfg = loadConfig({ ...process.env, ...o.env, MAESTRO_DATA_DIR: o.dataDir, MAESTRO_PORT: String(port) });
  const { token } = loadOrCreateToken(cfg.tokenPath);
  const store = new Store(cfg.dbPath);
  const manager = new SessionManager({ store, dataDir: cfg.dataDir, claudeBin: cfg.claudeBin, codexBin: cfg.codexBin,
    defaultModel: cfg.defaultModel, defaultModels: { codex: cfg.codexDefaultModel }, idleMs: cfg.idleMinutes * 60_000,
    maxRunning: cfg.maxRunning, mcpUrl: `http://127.0.0.1:${port}${MCP_PATH}`, maxDepth: cfg.maxDepth, maxChildren: cfg.maxChildren,
    parentApprove: cfg.parentApprove, parentApproveTimeoutMs: cfg.parentApproveTimeoutSec * 1000, claudeSandbox: cfg.claudeSandbox });
  const feed = new AttentionFeed({ store, source: manager });
  const inbox = new Inbox({ store, feed, source: manager });
  const srv = http.createServer(createHandler({ store, manager, token, inbox }));
  srv.requestTimeout = 0;
  await new Promise<void>((r, j) => { srv.once("error", j); srv.listen(port, "127.0.0.1", () => r()); });
  const base = `http://127.0.0.1:${port}`;
  const stop = async () => { inbox.dispose(); feed.dispose(); await manager.shutdown(); srv.closeAllConnections(); srv.close(); store.close(); };
  return { base, port, token, store, manager, inbox, stop, dbPath: path.resolve(cfg.dbPath) };
}
