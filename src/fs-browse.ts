import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Directory-only browser for the new-session form. Never returns file names or contents. */
export const MAX_DIR_ENTRIES = 500;
const NEVER = ["/proc", "/sys"];

export class FsError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

export interface DirEntry { name: string; path: string; isGitRepo: boolean }
export interface DirListing { path: string; parent: string | null; entries: DirEntry[]; truncated: boolean; root: string }

const within = (p: string, root: string) => p === root || p.startsWith(root === path.sep ? root : root + path.sep);

/** MAESTRO_FS_ROOTS (colon-separated) -> realpaths; default $HOME. Nonexistent roots are dropped. */
export function resolveRoots(spec: string | undefined): string[] {
  const raw = (spec ?? "").split(":").map((s) => s.trim()).filter((s) => path.isAbsolute(s));
  if (!raw.length) raw.push(os.homedir());
  const out: string[] = [];
  for (const r of raw) { try { out.push(fs.realpathSync(r)); } catch { /* skip */ } }
  return out;
}

const allowed = (real: string, roots: string[]) =>
  !NEVER.some((n) => within(real, n)) && roots.some((r) => within(real, r));

export function listDirs(reqPath: string | undefined, roots: string[], showHidden: boolean): DirListing {
  if (!roots.length) throw new FsError(403, "no allowed roots configured");
  const start = reqPath === undefined || reqPath === "" ? (roots.find((r) => within(os.homedir(), r) && allowed(os.homedir(), roots)) ? os.homedir() : roots[0]) : reqPath;
  if (!path.isAbsolute(start)) throw new FsError(400, "path must be absolute");
  let real: string;
  try { real = fs.realpathSync(start); }
  catch (e: any) {
    if (e.code === "EACCES") throw new FsError(403, "permission denied");
    throw new FsError(e.code === "ENOENT" ? 404 : 400, "cannot resolve path");
  }
  if (!allowed(real, roots)) throw new FsError(403, "path outside allowed roots");
  let names: fs.Dirent[];
  try {
    if (!fs.statSync(real).isDirectory()) throw new FsError(400, "not a directory");
    names = fs.readdirSync(real, { withFileTypes: true });
  } catch (e: any) {
    if (e instanceof FsError) throw e;
    throw new FsError(e.code === "EACCES" || e.code === "EPERM" ? 403 : 400, e.code === "EACCES" ? "permission denied" : "cannot read directory");
  }
  const entries: DirEntry[] = [];
  for (const d of names) {
    if (!showHidden && d.name.startsWith(".")) continue;
    const full = path.join(real, d.name);
    let target = full;
    if (d.isSymbolicLink()) {
      // Show a symlinked dir only if it resolves to a directory that is itself allowed (no escape, no name leak).
      try { target = fs.realpathSync(full); if (!fs.statSync(target).isDirectory()) continue; } catch { continue; }
      if (!allowed(target, roots)) continue;
    } else if (!d.isDirectory()) continue;
    let git = false;
    try { git = fs.existsSync(path.join(target, ".git")); } catch { /* ignore */ }
    entries.push({ name: d.name, path: full, isGitRepo: git });
  }
  entries.sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }) || (a.name < b.name ? -1 : 1));
  const truncated = entries.length > MAX_DIR_ENTRIES;
  const par = path.dirname(real);
  const root = roots.filter((r) => within(real, r)).sort((a, b) => b.length - a.length)[0];
  return { path: real, parent: par !== real && allowed(par, roots) ? par : null,
    entries: entries.slice(0, MAX_DIR_ENTRIES), truncated, root };
}
