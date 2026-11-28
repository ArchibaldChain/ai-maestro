import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Isolated CODEX_HOME for chat/maestro-role Codex sessions (S5c recipe, design §6.2).
 * It holds ONLY a fresh copy of the real auth.json (0600) and a config.toml that turns apps and
 * plugins off, so none of the user's MCP servers, apps, plugins, skills or memories load.
 * The directory name carries the owner pid so a later daemon start can tell stale homes
 * (owner dead) from live ones.
 */
export const CODEX_HOME_PREFIX = "codex-home-";
export const ISOLATED_CONFIG_TOML = "[features]\napps = false\nplugins = false\n";

export interface IsolatedHome { dir: string; cleanup(): void }

export function realCodexHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.CODEX_HOME || path.join(os.homedir(), ".codex");
}

export function createIsolatedCodexHome(root: string, realHome: string): IsolatedHome {
  const authSrc = path.join(realHome, "auth.json");
  let auth: Buffer;
  try { auth = fs.readFileSync(authSrc); }
  catch (e: any) { throw new Error(`cannot copy Codex credentials from ${authSrc} (${e.code ?? e.message}); run 'codex login' first`); }
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(path.join(root, `${CODEX_HOME_PREFIX}${process.pid}-`));
  const cleanup = () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} };
  try {
    fs.chmodSync(dir, 0o700);
    fs.writeFileSync(path.join(dir, "auth.json"), auth, { mode: 0o600 });
    fs.chmodSync(path.join(dir, "auth.json"), 0o600);
    fs.writeFileSync(path.join(dir, "config.toml"), ISOLATED_CONFIG_TOML, { mode: 0o600 });
  } catch (e) { cleanup(); throw e; }
  return { dir, cleanup };
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e: any) { return e.code === "EPERM"; }
}

/** Remove isolated homes left behind by a crashed daemon (owner pid no longer running). Returns removed dirs. */
export function cleanupStaleCodexHomes(root: string): string[] {
  const removed: string[] = [];
  let names: string[];
  try { names = fs.readdirSync(root); } catch { return removed; }
  for (const n of names) {
    if (!n.startsWith(CODEX_HOME_PREFIX)) continue;
    const pid = Number(/^(\d+)-/.exec(n.slice(CODEX_HOME_PREFIX.length))?.[1]);
    if (pid && pidAlive(pid)) continue;
    try { fs.rmSync(path.join(root, n), { recursive: true, force: true }); removed.push(n); } catch {}
  }
  return removed;
}
