import { ClaudeAdapter } from "./claude.ts";
import { CodexAdapter } from "./codex.ts";
import type { AdapterRegistry, AgentAdapter } from "./types.ts";
import type { AgentKind } from "../db.ts";

/** The only place that knows the concrete adapters (design §13.2). */
export function createAdapterRegistry(o: { dataDir: string; claudeBin: string; codexBin?: string; baseEnv?: NodeJS.ProcessEnv;
  codexRestartDelayMs?: number; codexPackageDir?: string; claudeSandbox?: { enabled: boolean; denyRead?: string[]; allowRead?: string[] } }): AdapterRegistry {
  return new Map<AgentKind, AgentAdapter>([
    ["claude", new ClaudeAdapter({ claudeBin: o.claudeBin, dataDir: o.dataDir, baseEnv: o.baseEnv, sandbox: o.claudeSandbox })],
    ["codex", new CodexAdapter({ codexBin: o.codexBin ?? "codex", dataDir: o.dataDir, baseEnv: o.baseEnv, restartDelayMs: o.codexRestartDelayMs,
      codexPackageDir: o.codexPackageDir })],
  ]);
}
