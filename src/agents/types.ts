import type { AgentKind, EventKind, PermissionProfile, Role, WorkerRole } from "../db.ts";
import type { PermissionMode } from "../policy.ts";
import type { AgentImage } from "../attachments.ts";

/**
 * AgentAdapter contract (design §13.2). SessionManager only sees this interface and the
 * normalized events below; every agent-native format (Claude stream-json, Codex app-server
 * JSON-RPC) is parsed inside its adapter.
 */

export interface Capabilities {
  supportsResume: boolean;
  supportsMidTurnInput: boolean;
  supportsApprovals: boolean;
  emitsSubagentEvents: boolean;
  reportsQuota: boolean;
  supportsMcp: boolean;
  /** Tool restrictions are hard-enforced by the agent. Without it: sandboxed worker sessions only (§6.0, §13.2). */
  supportsHardToolBlock: boolean;
  /** CLI-native plan mode can be switched on and off (Claude: set_permission_mode; Codex: plan collaboration mode per turn). */
  supportsPlanMode: boolean;
  /** User messages may carry images (AgentSession.send images). Verified per agent in m0-results R; without it the manager refuses images. */
  supportsImages: boolean;
}

/**
 * MCP server injected into one session: the daemon's own streamable-HTTP endpoint (M3). `token` is the per-session
 * credential that identifies the caller; adapters must never write it to a file, an event or a log line.
 */
export interface McpServerSpec { name: string; url: string; token: string; /** tool names to pre-approve (no prompt) */ tools: string[] }

export interface SessionSpec {
  sessionId: string;
  cwd: string;
  role: Role;
  profile: PermissionProfile;
  /** Worker sub-sessions: preset capability pack (design §6.8); undefined/worker = the plain worker. */
  workerRole?: WorkerRole | null;
  model?: string | null;
  /** Native session/thread id to resume (Claude session_id / Codex thread_id); null = fresh start. */
  nativeId?: string | null;
  /** MCP servers to inject for this session only (M3: exactly our own maestro-ai server). */
  mcpServers?: McpServerSpec[];
  /** Short per-session instructions incl. memory pointer (§7.2; G5: <= 2K chars). */
  instructions?: string;
  /** Permission mode; adapters only act on `plan` (the others are daemon policy, never passed to the CLI). */
  permissionMode?: PermissionMode;
  /** Reasoning effort (Claude --effort low|medium|high|xhigh|max; Codex turn/start effort); null = the CLI's default. */
  effort?: string | null;
}

export interface UsageDelta {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
}

/** Normalized quota window: fraction used 0..1. */
export interface QuotaWindow { name: string; used: number; resetsAt?: number | string | null; windowMins?: number | null }
export interface Quota { agent: AgentKind; windows: QuotaWindow[]; status?: string | null; reached?: string | null }

export interface ApprovalRequest {
  requestId: string;
  toolName: string;
  input: unknown;
  description?: string;
  agentId?: string;
  /** Payload persisted in the approval_req event. Shape: {request_id, request:{tool_name, input, description?, agent_id?}, ...}. */
  payload: unknown;
  /** Normalized extras for the approval policy (src/policy.ts); vendor parsing stays in the adapter. */
  hints?: ApprovalHints;
}

export interface ApprovalHints {
  /** id of the tool_use event this request belongs to (Claude tool_use_id / Codex itemId): auto-decisions attach to it in the UI */
  toolUseId?: string | null;
  /** Claude can_use_tool: CLI-resolved path (symlink target, `$PWD/..`), decision reason (m0-results J.2) */
  blockedPath?: string | null;
  decisionReason?: string | null;
  decisionReasonType?: string | null;
  /** Codex commandActions[].path (absolute) */
  readPaths?: string[];
  /** Codex fileChange grantRoot */
  grantRoot?: string | null;
}

/** One question shown to the user (ask_user MCP tool, or an agent-native question). */
export interface QuestionItem { id: string; text: string; choices?: string[] }

export interface ApprovalDecision { allow: boolean; message?: string; updatedInput?: unknown }

/** Normalized adapter output. `event` maps 1:1 onto a persisted event row (§3.1 kinds). */
export type AdapterEvent =
  | { type: "event"; kind: EventKind; payload: unknown; text?: string | null; parentToolUseId?: string | null; agentId?: string | null }
  | { type: "delta"; text: string; parentToolUseId: string | null }
  /** Raw native line/message, appended to sessions/<id>/raw.jsonl only. */
  | { type: "raw"; line: string }
  /** Agent reported its native id (and actual tool list when known); persisted to the session row + a status event. */
  | { type: "native_id"; nativeId: string; tools?: string[] | null; info?: Record<string, unknown> }
  | { type: "approval_req"; request: ApprovalRequest }
  /** Pending approvals that can no longer be answered (process exit, app-server restart). */
  | { type: "approvals_dropped"; requestIds: string[] }
  /** The agent itself asks the user something (Codex item/tool/requestUserInput); answered via AgentSession.respondQuestion. */
  | { type: "question_req"; requestId: string; items: QuestionItem[] }
  | { type: "quota"; quota: Quota; raw: unknown }
  /** The CLI changed its own permission mode (Claude: plan approved via ExitPlanMode switches back to default). */
  | { type: "cli_mode"; mode: string }
  /** Per-category context breakdown the CLI reported (Claude get_context_usage); never computed by us. */
  | { type: "context_breakdown"; breakdown: ContextBreakdown }
  /** One user turn finished. */
  | { type: "turn_done"; usage: UsageDelta; costDeltaUsd: number; contextTokens: number | null; /** window size the CLI reported, null = not reported (never guessed) */ contextWindow?: number | null; isError: boolean; payload: unknown; error?: unknown }
  /** Session handle is gone (process exited / thread unloaded). crashed = died mid-turn unexpectedly. */
  | { type: "exit"; crashed: boolean; payload: unknown };

export interface ContextCategory { id: string; name: string; tokens: number; kind: "used" | "buffer" | "free" | string }
export interface ContextBreakdown { categories: ContextCategory[]; total: number; max: number; at: string }

export type Sink = (e: AdapterEvent) => void;

/** One live session (a Claude process, or a loaded Codex thread on the shared app-server). */
export interface AgentSession {
  readonly alive: boolean;
  /** Info recorded in the process-started status event (pid, args, thread id...). */
  describe(): Record<string, unknown>;
  /** Begin a user turn. `images` are stored attachment files (paths); the adapter turns them into the agent's own input items. */
  send(text: string, images?: AgentImage[]): void;
  respondApproval(requestId: string, d: ApprovalDecision): void;
  /** Answer a `question_req` (one answer string per item, in order). Optional: only agents that ask natively. */
  respondQuestion?(requestId: string, answers: string[]): void;
  /** Apply a changed permission mode (plan on/off) and/or effort to the live session. `restart` = needs a process restart (Claude effort). */
  configure?(c: { mode?: PermissionMode; effort?: string | null }): { applied: boolean; restart?: boolean; note?: string };
  /** Stop the process / unload the thread. Emits `exit` once done. */
  stop(): Promise<void>;
}

export interface ToolsetInfo {
  profile: PermissionProfile;
  configured_tools: string[];
  mcp_servers: string[];
  sandbox?: string;
  approval_policy?: string;
  notes?: string;
}

export interface AgentAdapter {
  readonly agent: AgentKind;
  readonly capabilities: Capabilities;
  /** Throws a user-facing Error if this agent cannot run the requested role/profile. */
  validate(spec: Pick<SessionSpec, "role" | "profile">): void;
  toolset(spec: Pick<SessionSpec, "role" | "profile" | "cwd" | "workerRole">): ToolsetInfo;
  /** Fresh session. Resolves once the handle can accept send(). */
  start(spec: SessionSpec, sink: Sink): Promise<AgentSession>;
  /** Resume an existing native session (wake from dormant). */
  resume(spec: SessionSpec & { nativeId: string }, sink: Sink): Promise<AgentSession>;
  /** Re-normalize a persisted rate_limit payload (restoring the top-bar quota after restart). */
  normalizeQuota(raw: unknown): Quota | null;
  /** Account-level model catalog (visible models only). Optional: agents without a live list omit it. */
  listModels?(): Promise<{ id: string; label: string; description?: string; isDefault?: boolean }[]>;
  shutdown(): Promise<void>;
}

export type AdapterRegistry = Map<AgentKind, AgentAdapter>;
