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

/** Stable chat home (design §6.2, change log 二十六): lives under the data dir, survives daemon restarts so rollouts (thread/resume) survive. */
export const CHAT_HOME_DIRNAME = "codex-chat-home";
export const chatHomeDir = (dataDir: string) => path.join(dataDir, CHAT_HOME_DIRNAME);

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

function readAuthStamp(file: string): number {
  try { const t = Date.parse(JSON.parse(fs.readFileSync(file, "utf8"))?.last_refresh); return Number.isFinite(t) ? t : 0; } catch { return 0; }
}

function atomicWrite(file: string, data: Buffer | string) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

/** In-process owners of stable homes (dir -> owner token); a second CodexAppServer in this process may not share one. */
const heldHere = new Map<string, object>();

/**
 * Stable isolated CODEX_HOME. Only one chat app-server may use it at a time: a `<dir>.lock` file holds the owner pid
 * (a live foreign pid, or another server in this process, makes the start fail with a clear error; a dead pid's lock is
 * taken over). At each start auth.json is refreshed from the real home (0600, atomic) unless the copy in the stable home
 * carries a strictly newer `last_refresh` (Codex rotated the token there), and config.toml is rewritten. Everything
 * else in the dir is Codex's own state (rollouts, sqlite). cleanup() only releases the lock; the dir is kept.
 */
export function prepareStableCodexHome(dir: string, realHome: string, owner: object = {}): IsolatedHome {
  const authSrc = path.join(realHome, "auth.json");
  let auth: Buffer;
  try { auth = fs.readFileSync(authSrc); }
  catch (e: any) { throw new Error(`cannot copy Codex credentials from ${authSrc} (${e.code ?? e.message}); run 'codex login' first`); }
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  const lock = `${dir}.lock`;
  const holder = heldHere.get(dir);
  if (holder && holder !== owner) throw new Error(`the Codex chat home ${dir} is already used by another Codex chat server in this process`);
  let prev = 0;
  try { prev = Number(fs.readFileSync(lock, "utf8").trim()); } catch {}
  if (prev && prev !== process.pid && pidAlive(prev)) throw new Error(`the Codex chat home ${dir} is in use by another Maestro process (pid ${prev}); only one daemon per data directory can run Codex chat sessions`);
  fs.writeFileSync(lock, String(process.pid), { mode: 0o600 });
  heldHere.set(dir, owner);
  const release = () => { if (heldHere.get(dir) !== owner) return; heldHere.delete(dir); try { fs.rmSync(lock, { force: true }); } catch {} };
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    const dest = path.join(dir, "auth.json");
    if (!(fs.existsSync(dest) && readAuthStamp(dest) > readAuthStamp(authSrc))) atomicWrite(dest, auth);
    else fs.chmodSync(dest, 0o600);
    atomicWrite(path.join(dir, "config.toml"), ISOLATED_CONFIG_TOML);
  } catch (e) { release(); throw e; }
  return { dir, cleanup: release };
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

/**
 * The @openai/codex npm package dir (realpath). The chat permission profile must list it as readable, otherwise
 * bwrap cannot exec Codex's own sandbox helper and every command fails (m0-results K.1(b), L). Resolved from the
 * `codex` binary: PATH lookup (or the given path) -> realpath -> nearest ancestor whose package.json is
 * "@openai/codex". Never a hard-coded path; throws a clear error when it cannot be resolved.
 */
export function resolveCodexPackageDir(codexBin: string, env: NodeJS.ProcessEnv = process.env): string {
  let bin: string | null = null;
  if (codexBin.includes("/")) bin = path.resolve(codexBin);
  else {
    for (const d of (env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
      const f = path.join(d, codexBin);
      try { fs.accessSync(f, fs.constants.X_OK); if (fs.statSync(f).isFile()) { bin = f; break; } } catch {}
    }
  }
  if (!bin) throw new Error(`cannot resolve the @openai/codex package dir: '${codexBin}' not found on PATH (Codex chat sessions need it readable in their sandbox profile)`);
  let real: string;
  try { real = fs.realpathSync(bin); } catch (e: any) { throw new Error(`cannot resolve the @openai/codex package dir: realpath of ${bin} failed (${e.code ?? e.message})`); }
  for (let d = path.dirname(real); ; d = path.dirname(d)) {
    try {
      if (JSON.parse(fs.readFileSync(path.join(d, "package.json"), "utf8"))?.name === "@openai/codex") return d;
    } catch {}
    if (path.dirname(d) === d) break;
  }
  throw new Error(`cannot resolve the @openai/codex package dir from ${real} (no ancestor package.json named @openai/codex); `
    + "Codex chat sessions need an npm-installed codex (its package dir must be readable in the chat sandbox profile)");
}
