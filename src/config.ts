import os from "node:os";
import path from "node:path";

/**
 * Placeholder product name. Rename here only: it drives the data dir
 * (~/.<APP_NAME>), the SQLite file name, the cookie name and the MCP server
 * name that later milestones will register with the CLIs.
 */
export const APP_NAME = "maestro-ai";

/** MCP server name (tools appear as mcp__<MCP_SERVER_NAME>__<tool>). Server itself arrives in M3. */
export const MCP_SERVER_NAME = APP_NAME;

export const COOKIE_NAME = `${APP_NAME}_token`;

export interface Config {
  dataDir: string;
  dbPath: string;
  tokenPath: string;
  port: number;
  claudeBin: string;
  codexBin: string;
  defaultModel: string | undefined;
  codexDefaultModel: string | undefined;
  /** Idle minutes before a live session goes dormant (fractions allowed, for tests). */
  idleMinutes: number;
  /** Max live sessions (Claude processes + loaded Codex threads); overflow queues. */
  maxRunning: number;
}

function num(v: string | undefined, def: number, min: number): number {
  const n = v == null || v === "" ? def : Number(v);
  if (!Number.isFinite(n) || n < min) throw new Error(`invalid number: ${v}`);
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const dataDir = env.MAESTRO_DATA_DIR || path.join(os.homedir(), `.${APP_NAME}`);
  return {
    dataDir,
    dbPath: path.join(dataDir, `${APP_NAME}.db`),
    tokenPath: path.join(dataDir, "token"),
    port: Number(env.MAESTRO_PORT || 7777),
    claudeBin: env.MAESTRO_CLAUDE_BIN || "claude",
    codexBin: env.MAESTRO_CODEX_BIN || "codex",
    defaultModel: env.MAESTRO_DEFAULT_MODEL || undefined,
    codexDefaultModel: env.MAESTRO_CODEX_DEFAULT_MODEL || undefined,
    idleMinutes: num(env.MAESTRO_IDLE_MINUTES, 60, 0.01),
    maxRunning: Math.floor(num(env.MAESTRO_MAX_RUNNING, 6, 1)),
  };
}
