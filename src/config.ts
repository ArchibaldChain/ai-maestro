import os from "node:os";
import path from "node:path";

/**
 * Placeholder product name. Rename here only: it drives the data dir
 * (~/.<APP_NAME>), the SQLite file name, the cookie name and the MCP server
 * name that later milestones will register with the CLIs.
 */
export const APP_NAME = "maestro-ai";

/** MCP server name (tools appear as mcp__<MCP_SERVER_NAME>__<tool>). Unused in M1. */
export const MCP_SERVER_NAME = APP_NAME;

export const COOKIE_NAME = `${APP_NAME}_token`;

export interface Config {
  dataDir: string;
  dbPath: string;
  tokenPath: string;
  port: number;
  claudeBin: string;
  defaultModel: string | undefined;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const dataDir = env.MAESTRO_DATA_DIR || path.join(os.homedir(), `.${APP_NAME}`);
  return {
    dataDir,
    dbPath: path.join(dataDir, `${APP_NAME}.db`),
    tokenPath: path.join(dataDir, "token"),
    port: Number(env.MAESTRO_PORT || 7777),
    claudeBin: env.MAESTRO_CLAUDE_BIN || "claude",
    defaultModel: env.MAESTRO_DEFAULT_MODEL || undefined,
  };
}
