import os from "node:os";
import path from "node:path";
import { childEnvPassthrough } from "./claude-runner.ts";
import type { TlsConfig } from "./tls.ts";

/**
 * Placeholder product name. Rename here only: it drives the data dir
 * (~/.<APP_NAME>), the SQLite file name, the cookie name and the MCP server
 * name that later milestones will register with the CLIs.
 */
export const APP_NAME = "maestro-ai";

/** MCP server name (tools appear as mcp__<MCP_SERVER_NAME>__<tool>). Served by the daemon at MCP_PATH (M3). */
export const MCP_SERVER_NAME = APP_NAME;
/** Streamable-HTTP MCP endpoint on the daemon's own listeners; auth = per-session bearer token (never the UI token). */
export const MCP_PATH = "/mcp";

export const COOKIE_NAME = `${APP_NAME}_token`;

export interface ModelOption { id: string; label: string; description?: string; isDefault?: boolean; /** Codex: reasoning efforts this model supports (model/list) and its default. */ efforts?: string[]; defaultEffort?: string }

/** Claude model choices for the new-session form: the single place to edit. Aliases are accepted by `claude --model`. */
export const CLAUDE_MODEL_ALIASES: ModelOption[] = [
  { id: "opus", label: "Opus", description: "Latest Opus" },
  { id: "sonnet", label: "Sonnet", description: "Latest Sonnet" },
  { id: "haiku", label: "Haiku", description: "Latest Haiku (fast, cheap)" },
];

/** Default (no --model) first, then the aliases; MAESTRO_CLAUDE_MODELS (comma-separated ids) replaces the aliases. */
export function claudeModelList(env: NodeJS.ProcessEnv = process.env): { source: "static" | "env"; models: ModelOption[] } {
  const ids = (env.MAESTRO_CLAUDE_MODELS ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  const def: ModelOption = { id: "", label: "Default", description: "CLI default (no --model)", isDefault: true };
  if (!ids.length) return { source: "static", models: [def, ...CLAUDE_MODEL_ALIASES] };
  return { source: "env", models: [def, ...[...new Set(ids)].map((id) => ({ id, label: id }))] };
}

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
  /** Max sub-session depth below a top-level session (1 = children only). */
  maxDepth: number;
  /** Max live (not dormant/error/archived) children per parent. */
  maxChildren: number;
  /**
   * MAESTRO_CHILD_ENV_PASSTHROUGH: comma-separated names of extra host env variables passed to the CLI children
   * (default empty). Children otherwise get only the whitelist in src/claude-runner.ts (HOME, PATH, USER, LOGNAME,
   * LANG, LC_*, SHELL, TERM, TMPDIR, TZ, proxy variables). CLAUDE*, ANTHROPIC*, OPENAI*, CODEX* are never passed,
   * even when listed here (design §6.7, §8.4).
   */
  childEnvPassthrough: string[];
  /**
   * MAESTRO_PARENT_APPROVE (default OFF): new worker sessions that have a parent start in Auto mode instead of Accept edits; in Auto,
   * medium-risk approval requests are first sent to the parent session (MCP tool approve_request); high risk and always-deny are never routed (design §6.6, step 2b).
   */
  parentApprove: boolean;
  /** MAESTRO_PARENT_APPROVE_TIMEOUT_SEC (default 120): without an answer the request falls back to the user card. */
  parentApproveTimeoutSec: number;
  /**
   * MAESTRO_CLAUDE_SANDBOX (default OFF): Claude worker sessions get Claude Code's own Bash sandbox (bubblewrap + socat; Linux/WSL2),
   * with failIfUnavailable (no silent fallback) and sandboxed Bash auto-allowed; everything else still goes through the policy
   * (m0-results Q, design §6.7). MAESTRO_CLAUDE_SANDBOX_DENY_READ / _ALLOW_READ: extra comma-separated paths (`~/` allowed).
   */
  claudeSandbox: { enabled: boolean; denyRead: string[]; allowRead: string[] };
  /**
   * Built-in HTTPS for non-loopback listeners (design §8.2, docs/https.md; default off). MAESTRO_TLS_CERT + MAESTRO_TLS_KEY: PEM files
   * from any issuer. Or MAESTRO_TLS_TAILSCALE=<machine.tailnet.ts.net>: obtained with `tailscale cert` (MAESTRO_TAILSCALE_BIN).
   */
  tls: TlsConfig;
  /** Slack notifications, outbound only (design §8.6). Credentials are read from files, never from env or the DB. */
  slack: SlackConfig;
}

export interface SlackConfig {
  /** MAESTRO_SLACK_CHANNEL: channel id (C...) for chat.postMessage. */
  channel: string | undefined;
  /** MAESTRO_SLACK_TOKEN_FILE (default <data dir>/slack-token = ~/.maestro-ai/slack-token): bot token xoxb-..., must be 0600. */
  tokenFile: string;
  /** MAESTRO_SLACK_WEBHOOK_FILE (default <data dir>/slack-webhook): incoming-webhook URL fallback (cannot thread). */
  webhookFile: string;
  /** MAESTRO_SLACK_API_BASE (tests): default https://slack.com/api; plain http only for loopback. */
  apiBase: string | undefined;
  /** MAESTRO_SLACK_DETAIL=1: approvals also carry a truncated (<=160 chars) command / path. Default off. */
  detail: boolean;
  /** MAESTRO_PUBLIC_URL: base of the links in messages; main.ts falls back to the Tailscale URL. */
  publicUrl: string | undefined;
  /** MAESTRO_SLACK_MAX_PER_MIN (default 20). */
  maxPerMinute: number;
}

const truthy = (v: string | undefined) => /^(1|true|yes|on)$/i.test((v ?? "").trim());

const list = (v: string | undefined) => (v ?? "").split(",").map((x) => x.trim()).filter(Boolean);

/** Absolute, so the same path is what gets read and what sessions are denied. */
const filePath = (v: string | undefined) => (v?.trim() ? path.resolve(v.trim()) : undefined);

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
    maxDepth: Math.floor(num(env.MAESTRO_MAX_DEPTH, 2, 1)),
    maxChildren: Math.floor(num(env.MAESTRO_MAX_CHILDREN, 8, 1)),
    childEnvPassthrough: childEnvPassthrough(env),
    parentApprove: truthy(env.MAESTRO_PARENT_APPROVE),
    parentApproveTimeoutSec: num(env.MAESTRO_PARENT_APPROVE_TIMEOUT_SEC, 120, 0.05),
    claudeSandbox: { enabled: truthy(env.MAESTRO_CLAUDE_SANDBOX), denyRead: list(env.MAESTRO_CLAUDE_SANDBOX_DENY_READ), allowRead: list(env.MAESTRO_CLAUDE_SANDBOX_ALLOW_READ) },
    tls: {
      certFile: filePath(env.MAESTRO_TLS_CERT),
      keyFile: filePath(env.MAESTRO_TLS_KEY),
      tailscaleName: env.MAESTRO_TLS_TAILSCALE?.trim() || undefined,
      tailscaleBin: env.MAESTRO_TAILSCALE_BIN?.trim() || "tailscale",
    },
    slack: {
      channel: env.MAESTRO_SLACK_CHANNEL?.trim() || undefined,
      tokenFile: env.MAESTRO_SLACK_TOKEN_FILE || path.join(dataDir, "slack-token"),
      webhookFile: env.MAESTRO_SLACK_WEBHOOK_FILE || path.join(dataDir, "slack-webhook"),
      apiBase: env.MAESTRO_SLACK_API_BASE?.trim() || undefined,
      detail: truthy(env.MAESTRO_SLACK_DETAIL),
      publicUrl: env.MAESTRO_PUBLIC_URL?.trim() || undefined,
      maxPerMinute: Math.floor(num(env.MAESTRO_SLACK_MAX_PER_MIN, 20, 1)),
    },
  };
}
