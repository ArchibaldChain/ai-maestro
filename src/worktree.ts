import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { APP_NAME } from "./config.ts";

/**
 * Git worktrees for worker sub-sessions (design §3.2, §5.1): `<project>/.maestro-ai/worktrees/<name>` on a new branch
 * `maestro/<name>` from the main tree's HEAD. Only `git rev-parse`, `git show-ref` and `git worktree add` are run, plus an
 * idempotent append to `.git/info/exclude`; never anything that touches the user's main working tree or a remote.
 */
export const WORKTREE_DIR = path.join(`.${APP_NAME}`, "worktrees");
export const EXCLUDE_LINE = `.${APP_NAME}/`;
export const BRANCH_PREFIX = "maestro/";
/** Session names used as worktree dir + branch suffix. */
export const SUBSESSION_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("GIT_")) env[k] = v;
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, env: gitEnv(), encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** Read-only git query for the handoff brief (short timeout; callers only pass diff --stat / log). */
export function gitQuery(cwd: string, args: string[]): string {
  return execFileSync("git", ["--no-pager", ...args], { cwd, env: gitEnv(), encoding: "utf8", timeout: 5_000, maxBuffer: 1 << 20, stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export class WorktreeError extends Error {}

/** Repo toplevel containing `dir`, or null when it is not inside a git work tree. */
export function gitToplevel(dir: string): string | null {
  try { return git(dir, ["rev-parse", "--show-toplevel"]) || null; } catch { return null; }
}

/** Append `.maestro-ai/` to the repo's info/exclude unless an identical line is already there. Returns true if written. */
export function ensureExcluded(projectDir: string): boolean {
  const common = path.resolve(projectDir, git(projectDir, ["rev-parse", "--git-common-dir"]));
  const file = path.join(common, "info", "exclude");
  let cur = "";
  try { cur = fs.readFileSync(file, "utf8"); } catch {}
  if (cur.split(/\r?\n/).some((l) => l.trim() === EXCLUDE_LINE || l.trim() === `/${EXCLUDE_LINE}`)) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${cur && !cur.endsWith("\n") ? "\n" : ""}# ${APP_NAME} sub-session worktrees\n${EXCLUDE_LINE}\n`);
  return true;
}

export interface CreatedWorktree { path: string; branch: string; cwd: string; base: string }

/**
 * Create the worktree for sub-session `name` of the project at `projectDir`. The child's cwd is the same relative
 * location inside the worktree as the project is inside its repo (usually the worktree root).
 */
export function createWorktree(projectDir: string, name: string): CreatedWorktree {
  if (!SUBSESSION_NAME.test(name)) throw new WorktreeError(`invalid sub-session name '${name}' (letters, digits, . _ -; max 40)`);
  const top = gitToplevel(projectDir);
  if (!top) throw new WorktreeError(`${projectDir} is not inside a git repository`);
  const wt = path.join(projectDir, WORKTREE_DIR, name);
  const branch = BRANCH_PREFIX + name;
  if (fs.existsSync(wt)) throw new WorktreeError(`worktree path already exists: ${wt} (pick another name)`);
  try { git(projectDir, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]); throw new WorktreeError(`branch '${branch}' already exists (pick another name)`); }
  catch (e) { if (e instanceof WorktreeError) throw e; /* not found: fine */ }
  let base: string;
  try { base = git(projectDir, ["rev-parse", "--verify", "HEAD"]); }
  catch { throw new WorktreeError("the repository has no commits yet (HEAD missing); commit once or spawn with worktree:false"); }
  ensureExcluded(projectDir);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  try { git(projectDir, ["worktree", "add", "-b", branch, wt, base]); }
  catch (e: any) { throw new WorktreeError(`git worktree add failed: ${String(e.stderr || e.message).trim().slice(0, 300)}`); }
  const rel = path.relative(fs.realpathSync(top), fs.realpathSync(projectDir));
  const cwd = rel && !rel.startsWith("..") ? path.join(wt, rel) : wt;
  return { path: wt, branch, cwd, base };
}

export interface WorktreeCheck { exists: boolean; removable: boolean; reason?: string }

/**
 * Can this session's worktree + branch be removed without losing work? Only a Maestro-made worktree directly under
 * `<project>/.maestro-ai/worktrees/<name>` on branch `maestro/<name>` qualifies, it must be registered with git, clean (no
 * modified or untracked files) and its branch fully merged into the project's current HEAD. Read-only git queries.
 */
export function checkWorktree(projectDir: string, wtPath: string, branch: string): WorktreeCheck {
  const name = path.basename(wtPath);
  const root = path.resolve(projectDir, WORKTREE_DIR);
  if (path.resolve(wtPath) !== path.join(root, name) || branch !== BRANCH_PREFIX + name) return { exists: fs.existsSync(wtPath), removable: false, reason: "not a Maestro worktree under .maestro-ai/worktrees" };
  try {
    const exists = fs.existsSync(wtPath);
    if (exists) {
      const listed = git(projectDir, ["worktree", "list", "--porcelain"]).split("\n").some((l) => l.startsWith("worktree ") && path.resolve(l.slice(9)) === path.resolve(wtPath));
      if (!listed) return { exists, removable: false, reason: "the directory is not a registered git worktree" };
      if (git(wtPath, ["status", "--porcelain"])) return { exists, removable: false, reason: "it has uncommitted or untracked files" };
    }
    try { git(projectDir, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]); }
    catch { return { exists, removable: true }; } // branch already gone
    const ahead = Number(git(projectDir, ["rev-list", "--count", `HEAD..${branch}`]));
    if (!Number.isFinite(ahead)) return { exists, removable: false, reason: "could not compare the branch with HEAD" };
    if (ahead > 0) return { exists, removable: false, reason: `the branch has ${ahead} commit${ahead === 1 ? "" : "s"} not merged into the project's current branch` };
    return { exists, removable: true };
  } catch (e: any) {
    return { exists: fs.existsSync(wtPath), removable: false, reason: `git check failed: ${String(e.stderr || e.message).trim().slice(0, 160)}` };
  }
}

/** `git worktree remove` (no --force: git itself refuses a dirty one) then `git branch -d` (refuses an unmerged one). Call only after checkWorktree said removable. */
export function removeWorktree(projectDir: string, wtPath: string, branch: string): void {
  if (fs.existsSync(wtPath)) git(projectDir, ["worktree", "remove", wtPath]);
  try { git(projectDir, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]); } catch { return; }
  git(projectDir, ["branch", "-d", branch]);
}

/**
 * Read-only: does this session's worktree hold work that exists nowhere else? `dirty` = uncommitted / untracked files in the
 * worktree, `ahead` = commits of the branch not in the project's current HEAD. Used for the archive warning (nothing is removed).
 */
export function worktreeWork(projectDir: string, wtPath: string, branch: string): { dirty: boolean; ahead: number } | null {
  try {
    const dirty = fs.existsSync(wtPath) ? git(wtPath, ["status", "--porcelain"]) !== "" : false;
    let ahead = 0;
    try { git(projectDir, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]); ahead = Number(git(projectDir, ["rev-list", "--count", `HEAD..${branch}`])) || 0; } catch { /* branch gone */ }
    return { dirty, ahead };
  } catch { return null; }
}
