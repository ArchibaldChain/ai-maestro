import fs from "node:fs";
import path from "node:path";
import { MCP_SERVER_NAME } from "./config.ts";

/**
 * Deterministic approval policy (design §6.6, §6.7 steps 1-2; M3 step 2a). Every approval request of a worker or
 * dev-mode session goes through decide(): the daemon, never a model, picks the tier. Pure apart from reading the
 * filesystem to resolve symlinks (lstat / readlink); nothing is ever executed.
 *
 *  allow     - answered at once, recorded as an approval_resp event with auto:true (no card)
 *  ask_user  - UI approval card, with risk label and reasons
 *  ask_parent- step 2b: only for medium-risk requests of a worker whose parent may decide (ctx.parentApprove); the
 *              daemon routes it to the chat parent (MCP approve_request) and falls back to the user card on timeout.
 *              High risk and deny are never routed. Without ctx.parentApprove (default) it is never produced.
 *  deny      - answered at once with a reason, recorded, no card
 */
/**
 * Per-session permission mode (design §6.6, change log 二十七 / 四十六). There is deliberately NO bypass / full-access mode.
 *  auto         accept_edits + medium-risk requests go to the session's parent session first (step 2b), user card on timeout;
 *               only for sessions that have a parent. High risk and always-deny are never routed and never auto-allowed.
 *  manual       every request becomes a user card (always-deny paths and role denials stay denied); no auto-allow tier
 *  accept_edits the default: reads / edits inside the project (worktree and project dir, except protected paths) and the
 *               read-only command allowlist run without a card; everything else asks
 *  plan         CLI-native plan mode (Claude set_permission_mode, Codex plan collaboration mode); NOT a security boundary,
 *               the policy decisions are the accept_edits ones
 * `default` is a legacy alias of accept_edits (API input only; stored rows were migrated in schema v15).
 */
export type PermissionMode = "auto" | "manual" | "accept_edits" | "plan";
export const PERMISSION_MODES: PermissionMode[] = ["auto", "manual", "accept_edits", "plan"];
export const isPermissionMode = (x: unknown): x is PermissionMode => typeof x === "string" && (PERMISSION_MODES as string[]).includes(x);
/** API input -> mode: accepts the legacy name `default` (= accept_edits); null for anything else. */
export const parsePermissionMode = (x: unknown): PermissionMode | null => (x === "default" ? "accept_edits" : isPermissionMode(x) ? x : null);

export type Tier = "allow" | "ask_parent" | "ask_user" | "deny";
export type Risk = "low" | "medium" | "high";
export type RuleKind = "bash_exact" | "bash_prefix";
export const RULE_KINDS: RuleKind[] = ["bash_exact", "bash_prefix"];

export interface AllowRule {
  id: string;
  project: string;
  kind: RuleKind;
  pattern: string;
  created_by: string;
  created_at: string;
  note: string | null;
}

export interface PolicyContext {
  role: string;
  /** Worker sub-sessions (design §6.8): reviewer = read-only, tester = no source writes. Default worker. */
  workerRole?: string;
  profile: string;
  agent: string;
  /** Session cwd: the worker's worktree (or the project dir for dev mode / non-git projects). The auto-allow scope. */
  cwd: string;
  projectDir: string;
  home: string;
  /** The daemon's own data dir (DB, token, logs): always denied. */
  dataDir: string;
  /** Extra always-denied files (the Slack token / webhook files when they live outside the data dir). */
  extraDeny?: string[];
  /** Allow rules of the session's project. Only ever applied to medium-risk clean Bash commands. */
  rules?: AllowRule[];
  /** Step 2b: the session is in auto mode and has a chat parent that may answer medium-risk requests (set by the manager). */
  parentApprove?: boolean;
  /** The session's permission mode (default accept_edits). */
  mode?: PermissionMode;
}

export interface PolicyRequest {
  /** Claude tool name (Read, Write, Bash, ...) or the normalized Codex name (command, file_change, permissions, mcp__<server>). */
  tool: string;
  input: any;
  /** Claude can_use_tool extras (m0-results J.2). */
  blockedPath?: string | null;
  decisionReason?: string | null;
  decisionReasonType?: string | null;
  /** Codex commandActions[].path (absolute read paths Codex parsed out of the command). */
  readPaths?: string[];
  /** Codex fileChange grantRoot (asks for write access to a whole root). */
  grantRoot?: string | null;
}

export type Zone = "deny" | "outside" | "protected" | "project" | "worktree";
export interface PathInfo { path: string; real: string; rel: string; zone: Zone; detail: string }

export interface Decision {
  tier: Tier;
  risk: Risk;
  reasons: string[];
  rule?: { id: string; kind: RuleKind; pattern: string };
  kind: "file_read" | "file_write" | "command" | "file_change" | "other";
  /** One line for the card / transcript ("Runs: ...", "Writes src/a.ts", "Outside project: /etc/x"). */
  summary: string;
  /** Full command text (commands only). */
  command?: string;
  /** Substrings of `command` worth highlighting (outside paths, network tools, rm/sudo, |, $(...)). */
  highlights?: string[];
  paths?: { path: string; rel: string; zone: Zone }[];
  /** Offered on medium-risk clean Claude Bash cards: "Allow this command for this project". */
  offerRule?: { exact: string; prefixes: string[] };
  /** Extra line for the card (e.g. the Codex accept semantics). */
  note?: string;
}

// ---------------------------------------------------------------- paths

const RISK_ORDER: Record<Risk, number> = { low: 0, medium: 1, high: 2 };
const ZONE_ORDER: Record<Zone, number> = { worktree: 0, project: 1, protected: 2, outside: 3, deny: 4 };
const maxRisk = (a: Risk, b: Risk): Risk => (RISK_ORDER[a] >= RISK_ORDER[b] ? a : b);

export function isUnder(p: string, root: string) {
  if (p === root) return true;
  return p.startsWith(root.endsWith("/") ? root : root + "/");
}

class LoopError extends Error {}

/**
 * Physical (symlink-resolved) absolute path, without requiring it to exist: every existing prefix is resolved through
 * its symlinks (incl. dangling ones, whose target is where a write would land); the not-yet-existing rest is appended.
 * `~` / `~/x` expand to `home` (shell semantics for Bash arguments; Claude file tools always send absolute paths).
 */
export function physicalPath(p: string, cwd: string, home: string, depth = 0): string {
  if (depth > 40) throw new LoopError("too many symlinks");
  let s = p;
  if (s === "~") s = home; else if (s.startsWith("~/")) s = path.join(home, s.slice(2));
  const abs = path.isAbsolute(s) ? s : cwd.replace(/\/+$/, "") + "/" + s;
  const parts = abs.split("/").filter(Boolean);
  let cur = "/";
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (seg === ".") continue;
    if (seg === "..") { cur = path.dirname(cur); continue; }
    const next = cur === "/" ? "/" + seg : cur + "/" + seg;
    let st: fs.Stats;
    try { st = fs.lstatSync(next); }
    catch {
      const rest = parts.slice(i + 1);
      const lexical = path.resolve(next, ...rest);
      // a later ".." may climb back into existing (possibly symlinked) dirs: resolve that result again
      return rest.includes("..") ? physicalPath(lexical, "/", home, depth + 1) : lexical;
    }
    if (st.isSymbolicLink()) {
      let target: string;
      try { target = fs.readlinkSync(next); } catch { throw new LoopError("unreadable symlink"); }
      cur = physicalPath(target.startsWith("~") ? "./" + target : target, cur, home, depth + 1); // no ~ expansion in link targets
    } else cur = next;
  }
  return cur;
}

/** Protected names inside the worktree / project (never auto-allowed, risk high). `rel` is relative to the scope root. */
export function protectedReason(rel: string): string | null {
  if (!rel || rel === ".") return null;
  const seg = rel.split("/").filter(Boolean);
  const baseName = seg.at(-1) ?? "";
  for (let i = 0; i < seg.length; i++) {
    const s = seg[i];
    if (s === ".git") return "git metadata (.git)";
    if (s === ".claude") return "Claude config (.claude/)";
    if (s === ".codex") return "Codex config (.codex/)";
    if (s === ".maestro-ai") return "Maestro dir (.maestro-ai/)";
    if (s === ".github" && seg[i + 1] === "workflows") return "CI workflow (.github/workflows/)";
    if (s.startsWith(".env")) return "env file (.env*)";
  }
  if (baseName === ".mcp.json") return "MCP config (.mcp.json)";
  if (baseName === "CLAUDE.md" || baseName === "CLAUDE.local.md" || baseName === "AGENTS.md") return `agent instructions (${baseName})`;
  return null;
}

/** Always-denied roots (no card): credentials, CLI homes, the daemon's data dir. Resolved physically per call. */
export function denyRoots(ctx: Pick<PolicyContext, "home" | "dataDir" | "extraDeny">): string[] {
  const h = ctx.home;
  const raw = [".ssh", ".gnupg", ".aws", ".config/gcloud", ".codex", ".claude", ".claude.json", ".maestro-ai", ".netrc", ".git-credentials"]
    .map((x) => path.join(h, x));
  raw.push(ctx.dataDir, "/etc/shadow", "/etc/gshadow", ...(ctx.extraDeny ?? []));
  const out = new Set<string>();
  for (const r of raw) {
    out.add(path.resolve(r));
    try { out.add(physicalPath(r, "/", h)); } catch {}
  }
  return [...out];
}

const PROC_ENVIRON = /^\/proc\/.*\/environ$/;

function realOr(p: string, home: string) { try { return physicalPath(p, "/", home); } catch { return path.resolve(p); } }

/** Classify one path (as the tool would see it: relative paths are relative to the session cwd). */
export function classifyPath(p: string, ctx: PolicyContext, deny = denyRoots(ctx)): PathInfo {
  let real: string;
  try { real = physicalPath(p, ctx.cwd, ctx.home); }
  catch { return { path: p, real: p, rel: p, zone: "outside", detail: `path cannot be resolved (symlink loop): ${p}` }; }
  if (PROC_ENVIRON.test(real) || PROC_ENVIRON.test(path.resolve(ctx.cwd, p))) return { path: p, real, rel: real, zone: "deny", detail: `process environment (${real})` };
  for (const r of deny) if (isUnder(real, r)) return { path: p, real, rel: real, zone: "deny", detail: `always-denied path ${real}` };
  const cwd = realOr(ctx.cwd, ctx.home), proj = realOr(ctx.projectDir, ctx.home);
  if (isUnder(real, cwd)) {
    const rel = path.relative(cwd, real) || ".";
    const pr = protectedReason(rel);
    return pr ? { path: p, real, rel, zone: "protected", detail: `protected file ${rel}: ${pr}` } : { path: p, real, rel, zone: "worktree", detail: `inside worktree: ${rel}` };
  }
  if (isUnder(real, proj)) {
    const rel = path.relative(proj, real) || ".";
    const pr = protectedReason(rel);
    return pr ? { path: p, real, rel: `<project>/${rel}`, zone: "protected", detail: `protected file <project>/${rel}: ${pr}` }
      : { path: p, real, rel: `<project>/${rel}`, zone: "project", detail: `path outside worktree: <project>/${rel}` };
  }
  return { path: p, real, rel: real, zone: "outside", detail: `outside project: ${real}` };
}

function worst(infos: PathInfo[]): PathInfo | null {
  let w: PathInfo | null = null;
  for (const i of infos) if (!w || ZONE_ORDER[i.zone] > ZONE_ORDER[w.zone]) w = i;
  return w;
}

// ---------------------------------------------------------------- shell lexer

export interface Word {
  /** Value after quote removal (as the command would receive it, minus expansions). */
  text: string;
  raw: string;
  quoted: boolean;
  /** Contains an expansion we cannot evaluate: $VAR, ${..}, $(..), `..` */
  expand: boolean;
  /** Unquoted glob characters (* ? [). */
  glob: boolean;
  /** Unquoted leading ~ */
  tilde: boolean;
}
export interface Segment { words: Word[]; redirs: { op: string; target: Word | null }[] }
export interface Lexed { segments: Segment[]; issues: string[]; subs: string[]; heredocs: number }

const OPS = ["&>>", "<<<", "<<-", "<<", ">>", ">&", "<&", "&>", ">|", "<>", "&&", "||", "|&", ";;", ";&", "|", "&", ";", "(", ")", "<", ">"];
const OP_ISSUE: Record<string, string> = { "|": "pipe (|)", "|&": "pipe (|)", "&&": "command chain (&&)", "||": "command chain (||)", ";": "command chain (;)", ";;": "command chain (;)",
  ";&": "command chain (;)", "&": "background job (&)", "(": "subshell ( )", ")": "subshell ( )" };

function matchClose(src: string, open: number, o: string, c: string): number {
  let depth = 0;
  for (let j = open; j < src.length; j++) {
    const ch = src[j];
    if (ch === "\\") { j++; continue; }
    if (ch === "'" ) { const k = src.indexOf("'", j + 1); if (k < 0) return src.length; j = k; continue; }
    if (ch === o) depth++;
    else if (ch === c) { depth--; if (depth === 0) return j; }
  }
  return src.length;
}

/** Tokenise a shell command without executing anything. Conservative: anything unusual becomes an issue. */
export function lexShell(src: string): Lexed {
  const segments: Segment[] = [];
  let seg: Segment = { words: [], redirs: [] };
  const issues = new Set<string>();
  const subs: string[] = [];
  let w: (Word & { start: number }) | null = null;
  let pendingRedir: string | null = null;
  let wantDelim: { strip: boolean } | null = null;
  const heredocs: { delim: string; strip: boolean }[] = [];
  let heredocCount = 0;
  const word = (i: number) => (w ??= { text: "", raw: "", quoted: false, expand: false, glob: false, tilde: false, start: i });
  const endWord = (i: number) => {
    if (!w) return;
    const x: Word = { text: w.text, raw: src.slice(w.start, i), quoted: w.quoted, expand: w.expand, glob: w.glob, tilde: w.tilde };
    w = null;
    if (wantDelim) { heredocs.push({ delim: x.text, strip: wantDelim.strip }); wantDelim = null; seg.redirs.push({ op: "<<", target: null }); }
    else if (pendingRedir) { seg.redirs.push({ op: pendingRedir, target: x }); pendingRedir = null; }
    else seg.words.push(x);
  };
  const breakSeg = () => { if (seg.words.length || seg.redirs.length) segments.push(seg); seg = { words: [], redirs: [] }; };
  const substitution = (i: number, kind: "$(" | "`" | "${"): number => {
    // returns index after the construct; records the inner command for recursive analysis
    const x = word(i); x.expand = true;
    let end: number;
    if (kind === "`") { end = src.indexOf("`", i + 1); if (end < 0) end = src.length; issues.add("backtick substitution (`...`)"); subs.push(src.slice(i + 1, end)); }
    else if (kind === "$(") { end = matchClose(src, i + 1, "(", ")"); issues.add("command substitution $(...)"); subs.push(src.slice(i + 2, end)); }
    else { end = matchClose(src, i + 1, "{", "}"); issues.add("variable expansion ($)"); }
    x.text += src.slice(i, end + 1);
    return end + 1;
  };
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === " " || c === "\t" || c === "\r") { endWord(i); i++; continue; }
    if (c === "\n") {
      endWord(i); breakSeg();
      i++;
      if (heredocs.length) {
        while (heredocs.length) {
          const h = heredocs.shift()!;
          let found = false;
          while (i < src.length) {
            let j = src.indexOf("\n", i); if (j < 0) j = src.length;
            const line = src.slice(i, j); i = j + 1;
            if ((h.strip ? line.replace(/^\t+/, "") : line) === h.delim) { found = true; break; }
          }
          if (!found) issues.add("unterminated heredoc");
        }
      } else if (src.slice(i).trim()) issues.add("multiple lines");
      continue;
    }
    if (c === "#" && !w) { issues.add("comment (#)"); const j = src.indexOf("\n", i); i = j < 0 ? src.length : j; continue; }
    if (c === "\\") {
      if (src[i + 1] === "\n") { i += 2; continue; }
      const x = word(i); x.quoted = true; if (i + 1 < src.length) x.text += src[i + 1]; i += 2; continue;
    }
    if (c === "'") {
      const x = word(i); x.quoted = true;
      const j = src.indexOf("'", i + 1);
      if (j < 0) { issues.add("unbalanced quote"); x.text += src.slice(i + 1); i = src.length; continue; }
      x.text += src.slice(i + 1, j); i = j + 1; continue;
    }
    if (c === '"') {
      const x = word(i); x.quoted = true;
      let j = i + 1;
      while (j < src.length && src[j] !== '"') {
        const d = src[j];
        if (d === "\\" && j + 1 < src.length && '"\\$`\n'.includes(src[j + 1])) { x.text += src[j + 1]; j += 2; continue; }
        if (d === "$" && src[j + 1] === "(") { j = substitution(j, "$("); continue; }
        if (d === "$" && src[j + 1] === "{") { j = substitution(j, "${"); continue; }
        if (d === "$" && /[A-Za-z0-9_@*#?$!-]/.test(src[j + 1] ?? "")) { x.expand = true; issues.add("variable expansion ($)"); }
        if (d === "`") { j = substitution(j, "`"); continue; }
        x.text += d; j++;
      }
      if (j >= src.length) issues.add("unbalanced quote");
      i = j + 1; continue;
    }
    if (c === "$") {
      if (src[i + 1] === "(") { i = substitution(i, "$("); continue; }
      if (src[i + 1] === "{") { i = substitution(i, "${"); continue; }
      if (src[i + 1] === "'" || src[i + 1] === '"') { issues.add("ANSI-C / locale quoting ($'...')"); word(i).expand = true; i++; continue; }
      const x = word(i); x.text += c;
      if (/[A-Za-z0-9_@*#?$!-]/.test(src[i + 1] ?? "")) { x.expand = true; issues.add("variable expansion ($)"); }
      i++; continue;
    }
    if (c === "`") { i = substitution(i, "`"); continue; }
    if (c === "{" && src[i + 1] === "}") { const x = word(i); x.text += "{}"; i += 2; continue; } // find/xargs placeholder
    if (c === "{" || c === "}") { issues.add("braces { }"); endWord(i); breakSeg(); i++; continue; }
    if (c === "*" || c === "?" || c === "[") { const x = word(i); x.glob = true; x.text += c; i++; continue; }
    if (c === "~" && !w) { const x = word(i); x.tilde = true; x.text += c; i++; continue; }
    if (";&|()<>".includes(c)) {
      // "2>" / "1>>": a bare number right before a redirect is the fd, not a word
      const cw = w as Word | null;
      if (cw && /^\d+$/.test(cw.text) && !cw.quoted && (c === "<" || c === ">")) w = null;
      const op = OPS.find((o) => src.startsWith(o, i))!;
      endWord(i);
      i += op.length;
      if (op === "<<" || op === "<<-") { issues.add("heredoc (<<)"); heredocCount++; wantDelim = { strip: op === "<<-" }; continue; }
      if (op === "<<<") { issues.add("here-string (<<<)"); pendingRedir = op; continue; }
      if (op.includes("<") || op.includes(">")) {
        pendingRedir = op;
        // "2>&1" style fd duplication is harmless; file redirects are not
        if ((op === ">&" || op === "<&") && /^\s*\d+(\s|$)/.test(src.slice(i))) continue;
        issues.add(op.includes(">") ? "redirect to a file (>)" : "input redirect (<)");
        continue;
      }
      issues.add(OP_ISSUE[op] ?? `shell operator ${op}`);
      breakSeg();
      continue;
    }
    word(i).text += c; i++;
  }
  endWord(src.length);
  breakSeg();
  if (pendingRedir || wantDelim) issues.add("dangling redirect");
  return { segments, issues: [...issues], subs, heredocs: heredocCount };
}

/** POSIX single-quote a word when needed (canonical form of commands in allow rules). */
export function shQuote(s: string): string {
  if (s !== "" && /^[A-Za-z0-9_@%+=:,./-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

// ---------------------------------------------------------------- Bash classifier

const base = (s: string) => s.split("/").filter(Boolean).pop() ?? s;

const NETWORK = new Set(["curl", "wget", "ssh", "scp", "sftp", "rsync", "nc", "ncat", "netcat", "socat", "telnet", "ftp", "tftp", "lftp",
  "aria2c", "http", "https", "httpie", "xh", "lynx", "w3m", "links", "ping", "ping6", "dig", "nslookup", "host", "nmap", "gh", "glab",
  "tailscale", "ssh-copy-id", "sshpass", "mosh", "openssl", "gcloud", "aws", "az", "rclone", "s3cmd", "npx", "pnpx", "bunx", "uvx", "pipx"]);
const PRIV = new Set(["sudo", "su", "doas", "pkexec", "runuser", "sg", "newgrp"]);
const KILL = new Set(["kill", "killall", "pkill", "xkill", "skill", "killpg"]);
const CONTAINER = new Set(["docker", "podman", "nerdctl", "kubectl", "docker-compose", "lxc", "incus", "multipass", "vagrant"]);
const SYSTEM = new Set(["dd", "wipefs", "fdisk", "sfdisk", "gdisk", "parted", "mount", "umount", "losetup", "swapon", "swapoff", "shutdown", "reboot",
  "poweroff", "halt", "systemctl", "service", "crontab", "at", "batch", "chroot", "nsenter", "unshare", "insmod", "rmmod", "modprobe", "sysctl",
  "iptables", "nft", "ufw", "useradd", "userdel", "usermod", "passwd", "chpasswd", "visudo", "setcap",
  // services / sessions / network configuration / accounts (change-log 46 adversarial table)
  "systemd-run", "systemd-nspawn", "systemd-analyze", "loginctl", "machinectl", "hostnamectl", "timedatectl", "localectl", "busctl", "networkctl", "resolvectl", "launchctl",
  "ip", "ifconfig", "route", "nmcli", "tc", "ethtool", "ldconfig", "update-alternatives", "apt-key", "dpkg-reconfigure", "adduser", "deluser", "groupadd", "groupdel", "groupmod",
  "chsh", "chfn", "ssh-add", "ssh-agent", "xdg-open", "wall", "write", "setenforce", "modinfo", "kexec", "grub-install", "update-grub", "mknod", "losetup"]);
/** Commands that print the process environment (API keys, tokens): never auto-allowed. */
const ENV_DUMP = new Set(["printenv", "set", "declare", "typeset", "export", "readonly", "compgen", "getent"]);
/** tar options that run a program. */
const TAR_EXEC = /^--(to-command|checkpoint-action|use-compress-program|info-script|new-volume-script|rsh-command|index-file)(=|$)|^-[A-Za-z]*I.*$/;
/** sed programs that execute commands (e / s///e) or read / write files (r R w W): not a plain text filter. */
const SED_EXEC = [/s(.)(?:\\.|(?!\1).)*\1(?:\\.|(?!\1).)*\1[a-zA-Z0-9]*[ewW]/, /(^|[;{}\n])\s*(?:[0-9$]+|\/(?:\\.|[^\/])*\/)?(?:,\s*(?:[0-9$]+|\/(?:\\.|[^\/])*\/))?\s*!?\s*[ewWrR]\b/];
/** Control characters (except tab / newline), invisible format characters and look-alike spaces: the shell would read the command differently than a human or a regex does. */
const ODD_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Zs}](?<![ \t\n])/u;
const CODE_STRING = new Set(["eval", "exec", "source", "."]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "mksh", "fish", "busybox", "tcsh", "csh", "rbash"]);
const INTERP = /^(python[0-9.]*|pypy[0-9.]*|node|nodejs|deno|bun|perl|ruby|php|lua|luajit|Rscript|osascript|pwsh|powershell|tclsh|wish|irb|ts-node|tsx|jshell|julia|guile|racket|gawk|awk|mawk|nawk|expect)$/;
const INTERP_INLINE = new Set(["-c", "-e", "-E", "-r", "-p", "--eval", "--print", "-x", "--command", "-Command"]);
const PKG_INSTALL: Record<string, Set<string> | "all"> = {
  npm: new Set(["install", "i", "in", "ins", "inst", "isntall", "add", "ci", "update", "up", "upgrade", "exec", "x", "dlx", "create", "init", "publish", "login", "adduser", "link", "rebuild", "install-test", "it", "pack", "audit", "outdated", "view", "info", "search"]),
  pnpm: new Set(["install", "i", "add", "update", "up", "upgrade", "dlx", "exec", "create", "init", "publish", "login", "fetch", "import", "link", "rebuild", "audit", "outdated"]),
  yarn: new Set(["", "install", "add", "upgrade", "up", "dlx", "create", "init", "publish", "login", "global", "import", "link", "npm", "audit", "outdated", "set"]),
  bun: new Set(["install", "i", "add", "a", "update", "upgrade", "x", "create", "init", "publish", "link", "pm"]),
  pip: new Set(["install", "download", "wheel", "uninstall"]), pip3: new Set(["install", "download", "wheel", "uninstall"]),
  uv: new Set(["pip", "add", "sync", "lock", "tool", "run", "init", "python", "venv", "remove", "self"]),
  poetry: new Set(["add", "install", "update", "lock", "remove", "self", "publish"]), pdm: new Set(["add", "install", "update", "sync", "lock"]),
  conda: new Set(["install", "create", "update", "env"]), mamba: new Set(["install", "create", "update", "env"]),
  gem: new Set(["install", "update", "fetch"]), bundle: new Set(["", "install", "update", "add", "exec"]), composer: new Set(["install", "require", "update", "create-project"]),
  cargo: new Set(["install", "add", "fetch", "update", "search", "publish", "login", "generate-lockfile"]),
  go: new Set(["get", "install", "mod", "work"]),
  deno: new Set(["install", "add", "upgrade", "cache"]),
  apt: "all", "apt-get": "all", aptitude: "all", dpkg: "all", snap: "all", brew: "all", port: "all", yum: "all", dnf: "all", pacman: "all", zypper: "all", apk: "all", nix: "all", "nix-env": "all", flatpak: "all",
};
const WRITE_CMDS = new Set(["rm", "rmdir", "mv", "cp", "ln", "install", "truncate", "shred", "unlink", "chmod", "chown", "chgrp", "chattr", "setfacl", "tee", "touch", "mkdir", "tar", "unzip", "patch", "sed"]);
const WRAPPERS = new Set(["sudo", "doas", "env", "nice", "nohup", "time", "timeout", "command", "builtin", "xargs", "stdbuf", "ionice", "chrt", "taskset", "setsid", "then", "do", "else", "if", "while", "until", "!", "exec", "strace", "ltrace", "watch", "flock", "unbuffer", "script"]);
const SAFE_DEV = new Set(["/dev/null", "/dev/stdin", "/dev/stdout", "/dev/stderr", "/dev/tty", "/dev/zero", "/dev/urandom", "/dev/random", "/dev/fd/0", "/dev/fd/1", "/dev/fd/2"]);
const NET_GIT = new Set(["clone", "fetch", "pull", "push", "remote", "submodule", "ls-remote", "send-email", "request-pull", "svn", "p4", "credential", "daemon", "http-backend", "imap-send", "archive", "bundle"]);
/** Mentions of credential locations we could not resolve to a path (e.g. behind $HOME): never auto-allowed. */
const CRED_TEXT = /(^|[\s'"=:/])(\.ssh|\.gnupg|\.aws|\.config\/gcloud|\.netrc|\.git-credentials|\.claude\.json|\.maestro-ai\/token|slack-token|slack-webhook|\.codex\/auth\.json)(\/|$|[\s'"])|\/etc\/shadow|\/environ\b/;

interface Cmd { w: Word; name: string; argv: Word[] }

/** Directory part of a glob word (everything before the segment with the first glob character). */
function globBase(t: string): string {
  const g = t.search(/[*?[]/);
  const pre = t.slice(0, g);
  const cut = pre.lastIndexOf("/");
  return cut < 0 ? "." : pre.slice(0, cut) || "/";
}

/**
 * Expand a glob whose wildcards are only in the last segment (what the shell would pass), so a symlink matched by
 * `cat *` is resolved like a named argument. null = wildcards in a directory segment (not expanded; not clean).
 */
function expandGlob(t: string, ctx: PolicyContext): string[] | null {
  const cut = t.lastIndexOf("/");
  const dir = cut < 0 ? "." : t.slice(0, cut) || "/";
  const pat = cut < 0 ? t : t.slice(cut + 1);
  if (/[*?[]/.test(dir)) return null;
  let re: RegExp;
  try {
    re = new RegExp("^" + pat.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]") + "$");
  } catch { return null; }
  let names: string[];
  try { names = fs.readdirSync(physicalPath(dir, ctx.cwd, ctx.home)).slice(0, 5000); } catch { return []; }
  return names.filter((n) => (pat.startsWith(".") || !n.startsWith(".")) && re.test(n)).map((n) => (dir === "." ? n : `${dir}/${n}`));
}

/** Commands of one segment: the first word after env assignments, plus commands behind wrappers (sudo, env, xargs, find -exec ...). */
function commandsOf(words: Word[], out: Cmd[] = [], depth = 0): { cmds: Cmd[]; envAssign: boolean } {
  let envAssign = false;
  let i = 0;
  while (i < words.length && depth < 8) {
    while (i < words.length && !words[i].quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i].raw)) { envAssign = true; i++; }
    if (i >= words.length) break;
    const w = words[i];
    const name = base(w.text);
    const argv = words.slice(i + 1);
    out.push({ w, name, argv });
    if (name === "find") {
      for (let k = 0; k < argv.length; k++) {
        if (["-exec", "-execdir", "-ok", "-okdir"].includes(argv[k].text)) {
          let e = k + 1; while (e < argv.length && argv[e].text !== ";" && argv[e].text !== "+") e++;
          commandsOf(argv.slice(k + 1, e), out, depth + 1);
          k = e;
        }
      }
      break;
    }
    if (!WRAPPERS.has(name)) break;
    i++;
    // skip the wrapper's own options (and their values where common)
    const withVal: Record<string, string[]> = { sudo: ["-u", "-g", "-C", "-D", "-h", "-p", "-r", "-t", "-U"], timeout: ["-s", "-k", "--signal", "--kill-after"],
      xargs: ["-I", "-i", "-n", "-P", "-L", "-l", "-d", "-a", "-s", "-E", "-e", "--max-args", "--max-procs", "--delimiter", "--arg-file"], nice: ["-n"],
      env: ["-u", "-C", "-S", "--unset", "--chdir"], ionice: ["-c", "-n", "-p"], chrt: ["-p"], taskset: ["-p", "-c"], flock: ["-w", "-E"], watch: ["-n", "-d"], strace: ["-o", "-e", "-p", "-s"] };
    while (i < words.length) {
      const t = words[i].text;
      if (name === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) { envAssign = true; i++; continue; }
      if (t.startsWith("-") && t !== "-") { i += (withVal[name] ?? []).includes(t) ? 2 : 1; continue; }
      if (name === "timeout" && /^\d+(\.\d+)?[smhd]?$/.test(t)) { i++; continue; }
      if (name === "chrt" && /^\d+$/.test(t)) { i++; continue; }
      break;
    }
  }
  return { cmds: out, envAssign };
}

export interface BashAnalysis {
  /** No shell metacharacters / expansions / redirects / env assignments and every path argument is inside the worktree. */
  clean: boolean;
  /** Plain-words reasons the command is not clean (pipe, redirect, path outside worktree, ...). */
  issues: string[];
  high: string[];
  deny: string[];
  /** On the default read-only allowlist (only meaningful when clean). */
  allowlisted: string | null;
  highlights: string[];
  paths: PathInfo[];
  /** Canonical single-quoted form of the words (single segment only). */
  canonical: string | null;
  words: string[];
}

const SAFE_FLAGS: Record<string, RegExp> = {
  ls: /^(-[aAlhrtSRdFG1ciuUXvnpQgos]+|--(all|almost-all|long|human-readable|reverse|recursive|directory|classify|color(=\w+)?|group-directories-first|sort=\w+|time=\w+|full-time|size|inode|numeric-uid-gid|literal|quoting-style=\w+))$/,
  wc: /^(-[lwcmL]+|--(lines|words|bytes|chars|max-line-length))$/,
  head: /^(-[qvz]+|-[nc]|-\d+|-[nc]-?\d+[kKmMbB]?|--(lines|bytes)=-?\d+|--(quiet|silent|verbose))$/,
  tail: /^(-[qvz]+|-[nc]|-\d+|-[nc][+-]?\d+[kKmMbB]?|--(lines|bytes)=[+-]?\d+|--(quiet|silent|verbose))$/,
  cat: /^(-[nbAETvset]+|--(number|number-nonblank|show-all|show-ends|show-tabs|squeeze-blank|show-nonprinting))$/,
  grep: /^(-[rnilLcwxvEFHhosqIzZ]+|-[ABCmef]|-[ABCm]\d+|--(recursive|line-number|ignore-case|files-with-matches|files-without-match|count|word-regexp|line-regexp|invert-match|extended-regexp|fixed-strings|with-filename|no-filename|only-matching|no-messages|quiet|silent|binary-files=\w+|color(=\w+)?|colour(=\w+)?|include=.+|exclude=.+|exclude-dir=.+|max-count=\d+|context=\d+|after-context=\d+|before-context=\d+|regexp=.+|null))$/,
  rg: /^(-[nilcwvFSsuoqHIN0x]+|-[ABCmegtTM]|-[ABCm]\d+|--(line-number|no-line-number|ignore-case|smart-case|case-sensitive|files-with-matches|files-without-match|count|count-matches|word-regexp|line-regexp|invert-match|fixed-strings|only-matching|quiet|hidden|no-ignore|no-heading|heading|with-filename|no-filename|files|type-list|color=\w+|colors=.+|glob=.+|iglob=.+|type=\w+|type-not=\w+|max-count=\d+|context=\d+|after-context=\d+|before-context=\d+|regexp=.+|max-columns=\d+|max-depth=\d+|sort=\w+|stats|json|vimgrep|column|trim|null|multiline|pcre2|unrestricted))$/,
};
/** Options of grep/rg/head/tail that take the next word as their value (that word is not a path). */
const VALUE_FLAGS: Record<string, string[]> = { grep: ["-A", "-B", "-C", "-m", "-e", "-f"], rg: ["-A", "-B", "-C", "-m", "-e", "-g", "-t", "-T", "-M"], head: ["-n", "-c"], tail: ["-n", "-c"] };
const GIT_READ: Record<string, RegExp> = {
  status: /^(-[sbuvz]+|-u\w+|--(short|branch|porcelain(=v[12])?|long|verbose|untracked-files(=\w+)?|ignored(=\w+)?|ignore-submodules(=\w+)?|show-stash|ahead-behind|no-ahead-behind|renames|no-renames|column|no-column|null))$/,
  diff: null as any, log: null as any, show: null as any,
  branch: /^(-[arvl]+|-vv|--(all|remotes|verbose|list|show-current|no-color|color(=\w+)?|contains(=.+)?|no-contains(=.+)?|merged(=.+)?|no-merged(=.+)?|sort=.+|format=.+|points-at=.+|column|no-column|abbrev=\d+|no-abbrev))$/,
  "rev-parse": /^--(show-toplevel|show-prefix|show-cdup|git-dir|git-common-dir|absolute-git-dir|is-inside-work-tree|is-inside-git-dir|is-bare-repository|is-shallow-repository|abbrev-ref(=\w+)?|short(=\d+)?|verify|quiet|symbolic|symbolic-full-name|all|branches|tags|show-object-format|show-superproject-working-tree)$|^-q$/,
  "ls-files": /^(-[cdmoiskuvtz]+|--(cached|deleted|modified|others|ignored|stage|killed|unmerged|exclude-standard|directory|no-empty-directory|full-name|error-unmatch|eol|deduplicate|recurse-submodules|abbrev(=\d+)?|format=.+))$/,
};
const LOGLIKE = /^(-p|-u|-s|-w|-b|-M\d*|-C\d*|-R|-z|-\d+|-n\d*|-U\d+|--(patch|no-patch|stat(=[\d,]+)?|shortstat|numstat|dirstat(=[\w,]+)?|summary|name-only|name-status|raw|patch-with-stat|patch-with-raw|oneline|graph|decorate(=\w+)?|no-decorate|all|branches(=.+)?|tags(=.+)?|first-parent|no-merges|merges|reverse|follow|cached|staged|abbrev(=\d+)?|abbrev-commit|no-abbrev-commit|full-index|binary|color(=\w+)?|no-color|color-words(=.+)?|word-diff(=\w+)?|word-diff-regex=.+|ignore-space-change|ignore-all-space|ignore-blank-lines|ignore-space-at-eol|ignore-cr-at-eol|minimal|patience|histogram|diff-algorithm=\w+|no-renames|find-renames(=\d+%?)?|find-copies(=\d+%?)?|diff-filter=\w+|relative(=.+)?|unified=\d+|max-count=\d+|skip=\d+|since=.+|after=.+|until=.+|before=.+|author=.+|committer=.+|grep=.+|format=.+|pretty(=.+)?|date=.+|left-right|cherry-pick|cherry-mark|boundary|no-textconv|no-ext-diff|exit-code|quiet|check|merge-base|show-signature|source|parents|children|topo-order|date-order|author-date-order|stdin))$|^-[SG].+$|^-n$/;
GIT_READ.diff = LOGLIKE; GIT_READ.log = LOGLIKE; GIT_READ.show = LOGLIKE;

function gitSub(argv: Word[]): { sub: string | null; idx: number; risky: string[]; globals: Word[] } {
  const risky: string[] = [];
  const globals: Word[] = [];
  let i = 0;
  while (i < argv.length) {
    const t = argv[i].text;
    if (!t.startsWith("-")) break;
    globals.push(argv[i]);
    if (t === "-c" || t.startsWith("--config-env")) { risky.push("git -c can run arbitrary programs"); i += t === "-c" ? 2 : 1; continue; }
    if (t.startsWith("--exec-path")) { risky.push("git --exec-path can run arbitrary programs"); i += t.includes("=") ? 1 : 1; continue; }
    if (t === "-C" || t === "--git-dir" || t === "--work-tree" || t === "--namespace" || t === "--super-prefix") { if (argv[i + 1]) globals.push(argv[i + 1]); i += 2; continue; }
    i++;
  }
  return { sub: argv[i]?.text ?? null, idx: i, risky, globals };
}

/**
 * Conservative Bash classifier (design §6.6; m0-results J.2/K). Tokenises without executing, finds every command
 * (incl. behind pipes, wrappers, $(...)), checks every argument path physically against the worktree.
 */
export function analyzeBash(cmd: string, ctx: PolicyContext, deny = denyRoots(ctx), depth = 0): BashAnalysis {
  const lx = lexShell(cmd);
  const issues = new Set(lx.issues);
  const high = new Set<string>(), denyR = new Set<string>(), hl = new Set<string>();
  if (depth === 0 && ODD_CHARS.test(cmd)) high.add("contains control, invisible or look-alike whitespace characters");
  const paths: PathInfo[] = [];
  let outsideWorktree = false;
  let cmdCount = 0;
  let envAssign = false;
  const allCmds: Cmd[] = [];
  const pathCheck = (w: Word, write: boolean, destructive: boolean) => {
    const t = w.text;
    if (!t) return;
    // $VAR / $(..) in an argument: unknown until it runs (blocked_path from Claude covers some of it)
    if (w.expand) { if (destructive) { high.add(`path cannot be checked before it runs: ${w.raw}`); hl.add(w.raw); } return; }
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t) || /^[\w.-]+@[\w.-]+:/.test(t)) return; // URL / scp-style remote (network is judged by the command)
    if (SAFE_DEV.has(t)) return;
    if (w.tilde && t.startsWith("~") && t !== "~" && !t.startsWith("~/")) { high.add(`another user's home directory: ${w.raw}`); hl.add(w.raw); return; }
    let cands = [t];
    if (w.glob) {
      const ex = expandGlob(t, ctx);
      if (ex === null) { issues.add("glob pattern across directories"); outsideWorktree = true; cands = [globBase(t)]; }
      else cands = [globBase(t), ...ex];
    }
    for (const cand of cands) {
      const info = classifyPath(cand, ctx, deny);
      if (info.zone === "worktree") continue;
      paths.push(info);
      hl.add(w.raw);
      if (info.zone === "deny") denyR.add(info.detail);
      else if (info.zone === "outside") high.add(info.detail);
      else if (info.zone === "protected") high.add(info.detail);
      else if (info.zone === "project") {
        outsideWorktree = true;
        if (write || destructive) high.add(`writes outside worktree: ${info.rel}`); else issues.add(info.detail);
      }
    }
  };
  for (const seg of lx.segments) {
    const { cmds, envAssign: ea } = commandsOf(seg.words);
    if (ea) { envAssign = true; issues.add("environment variable assignment"); }
    cmdCount += cmds.length;
    allCmds.push(...cmds);
    const cmdWords = new Set(cmds.map((c) => c.w));
    const destructive = cmds.some((c) => WRITE_CMDS.has(c.name));
    for (const c of cmds) classifyCommand(c, high, issues, hl);
    const xi = cmds.findIndex((c) => c.name === "xargs");
    if (xi >= 0 && cmds.slice(xi + 1).some((c) => WRITE_CMDS.has(c.name))) high.add(`changes files named by piped input (xargs ${cmds.slice(xi + 1).find((c) => WRITE_CMDS.has(c.name))!.name})`);
    // arguments: everything that is not a command name; skip option values of known flags
    const first = cmds[0];
    const vf = first ? VALUE_FLAGS[first.name] ?? [] : [];
    let positional = 0;
    for (let k = 0; k < seg.words.length; k++) {
      const w = seg.words[k];
      if (cmdWords.has(w)) continue;
      const t = w.text;
      if (t.startsWith("-") && t.length > 1) {
        if (vf.includes(t)) { k++; continue; }
        const eq = t.indexOf("=");
        if (eq > 0) pathCheck({ ...w, text: t.slice(eq + 1), tilde: t.slice(eq + 1).startsWith("~") }, false, destructive);
        continue;
      }
      // grep/rg: the first positional is the pattern, not a path
      if (first && (first.name === "grep" || first.name === "rg" || first.name === "egrep" || first.name === "fgrep") && positional++ === 0
        && !seg.words.slice(0, k).some((x) => x.text === "-e" || x.text === "-f" || x.text.startsWith("--regexp") || x.text === "--files")) continue;
      pathCheck(w, false, destructive);
    }
    for (const r of seg.redirs) {
      if (!r.target) continue;
      if ((r.op === ">&" || r.op === "<&") && /^\d+-?$/.test(r.target.text)) continue;
      if (r.op === "<<<") continue;
      pathCheck(r.target, r.op.includes(">"), r.op.includes(">"));
    }
  }
  if (CRED_TEXT.test(cmd) && !denyR.size) { const m = CRED_TEXT.exec(cmd)!; high.add(`mentions a credential location (${m[0].trim()})`); hl.add(m[0].trim().replace(/^[=:'"]/, "")); }
  for (const s of lx.subs) {
    if (depth > 4) { high.add("nested substitutions too deep to check"); break; }
    const r = analyzeBash(s, ctx, deny, depth + 1);
    r.high.forEach((x) => high.add(x)); r.deny.forEach((x) => denyR.add(x)); r.highlights.forEach((x) => hl.add(x)); paths.push(...r.paths);
  }
  if (cmd.includes("|")) hl.add("|");
  if (cmd.includes("$(")) hl.add("$(");
  if (cmd.includes("`")) hl.add("`");
  for (const c of allCmds) if (/^(rm|sudo|su|doas|dd|mkfs.*|chmod|chown|kill.*|pkill|eval|exec|source)$/.test(c.name) || NETWORK.has(c.name)) hl.add(c.w.raw);
  const clean = !issues.size && !envAssign && !outsideWorktree && lx.segments.length === 1;
  const words = lx.segments.length === 1 ? lx.segments[0].words.map((w) => w.text) : [];
  const allowlisted = clean && !high.size && !denyR.size && cmdCount === 1 ? allowlistMatch(lx.segments[0].words) : null;
  return { clean, issues: [...issues], high: [...high], deny: [...denyR], allowlisted, highlights: [...hl].filter(Boolean), paths,
    canonical: clean ? words.map(shQuote).join(" ") : null, words };
}

function classifyCommand(c: Cmd, high: Set<string>, issues: Set<string>, hl: Set<string>) {
  const n = c.name, argv = c.argv.map((w) => w.text);
  if (c.w.expand) { high.add(`command name is computed at run time: ${c.w.raw}`); hl.add(c.w.raw); return; }
  if (/[^\x00-\x7f]/.test(c.w.text)) { high.add(`command name has non-ASCII characters (look-alike of another command): ${c.w.raw}`); hl.add(c.w.raw); return; }
  if (ENV_DUMP.has(n) && (!argv.some((a) => !a.startsWith("-")) || n === "printenv" || n === "getent" || argv.some((a) => /^-[a-zA-Z]*[pxf]/.test(a)))) { high.add(`prints environment variables or shell state (${n})`); return; }
  if (n === "env" && !argv.some((a) => !a.startsWith("-") && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(a))) { high.add("prints the environment (env)"); return; }
  if (n === "tar" && argv.some((a) => TAR_EXEC.test(a))) { high.add("tar option that runs a program"); return; }
  if (n === "sed") {
    const sc: string[] = []; let k = 0, useFile = false, haveE = false;
    for (; k < argv.length; k++) {
      const a = argv[k];
      if (a === "-e" || a === "--expression") { haveE = true; if (argv[k + 1] != null) sc.push(argv[++k]); }
      else if (a.startsWith("--expression=")) { haveE = true; sc.push(a.slice(13)); }
      else if (/^-[A-Za-z]*e$/.test(a)) { haveE = true; if (argv[k + 1] != null) sc.push(argv[++k]); }
      else if (a === "-f" || a.startsWith("--file") || /^-[A-Za-z]*f$/.test(a)) { useFile = true; k++; }
      else if (!a.startsWith("-") && !haveE && !sc.length) { sc.push(a); }
    }
    if (useFile) { high.add("sed script from a file"); return; }
    if (sc.some((x) => SED_EXEC.some((re) => re.test(x)))) { high.add("sed program that runs commands or reads / writes other files (e, r, w)"); return; }
  }
  if (NETWORK.has(n)) { high.add(`uses the network (${n})`); return; }
  if (PRIV.has(n)) { high.add(`runs as another user (${n})`); return; }
  if (KILL.has(n)) { high.add(`kills processes (${n})`); return; }
  if (CONTAINER.has(n)) { high.add(`controls containers (${n})`); return; }
  if (SYSTEM.has(n) || /^mkfs/.test(n)) { high.add(`changes the system (${n})`); return; }
  if (CODE_STRING.has(n)) { high.add(`runs code from a string or file (${n})`); return; }
  if (SHELLS.has(n)) {
    if (argv.some((a) => /^-[A-Za-z]*c[A-Za-z]*$/.test(a))) high.add(`runs a code string (${n} -c)`);
    else if (!argv.some((a) => !a.startsWith("-"))) high.add(`reads code from stdin (${n})`);
    else issues.add(`runs a shell script (${n})`);
    return;
  }
  if (INTERP.test(n)) {
    if (/awk$/.test(n) || n === "expect") {
      const prog = argv.find((a) => !a.startsWith("-")) ?? "";
      if (/system|getline|\||>|print\s*>|close\(/.test(prog) || n === "expect") high.add(`${n} program can run commands or write files`);
      else issues.add(`${n} program`);
      return;
    }
    if (argv.some((a) => INTERP_INLINE.has(a) || /^-[A-Za-z]*c$/.test(a) && /^python|pypy/.test(n))) { high.add(`runs an inline code string (${n} ${argv.find((a) => a.startsWith("-"))})`); return; }
    const mi = argv.indexOf("-m");
    if (mi >= 0 && /^(pip|pip3|ensurepip|venv|pipx|uv)$/.test(argv[mi + 1] ?? "")) { high.add(`installs or downloads packages (${n} -m ${argv[mi + 1]})`); return; }
    if ((n === "deno" || n === "bun") && argv.some((a) => /^https?:\/\//.test(a))) { high.add(`runs remote code (${n})`); return; }
    if ((n === "bun" || n === "deno") && PKG_INSTALL[n] !== "all" && (PKG_INSTALL[n] as Set<string>).has(argv[0] ?? "")) { high.add(`installs or downloads packages (${n} ${argv[0]})`); return; }
    if (!argv.length || argv.includes("-") || !argv.some((a) => !a.startsWith("-"))) {
      if (argv.some((a) => /^(-V|--version|-v|--help|-h)$/.test(a))) { issues.add(`runs ${n}`); return; }
      high.add(`reads code from stdin (${n})`); return;
    }
    issues.add(`runs a script (${n})`);
    return;
  }
  if (n === "git") {
    const g = gitSub(c.argv);
    g.risky.forEach((r) => high.add(r));
    const sub = g.sub;
    if (sub && NET_GIT.has(sub)) { high.add(`uses the network (git ${sub})`); hl.add(sub); return; }
    if (sub === "config" && !argv.slice(g.idx + 1).some((a) => /^(--get|--get-all|--get-regexp|--list|-l)$/.test(a))) { high.add("changes git config (can make git run programs)"); return; }
    return;
  }
  const pk = PKG_INSTALL[n];
  if (pk) {
    if (pk === "all") { high.add(`package manager (${n})`); return; }
    const first = argv.find((a) => !a.startsWith("-")) ?? "";
    if (pk.has(first)) { high.add(`installs or downloads packages (${n}${first ? " " + first : ""})`); return; }
    if (n === "go" && first === "run" && argv.some((a) => /@/.test(a))) { high.add("installs or downloads packages (go run pkg@version)"); return; }
  }
  if (n === "find" && argv.includes("-delete")) issues.add("find -delete removes files");
  if (n === "sed" && argv.some((a) => /^(-i|--in-place)/.test(a))) issues.add("sed -i edits files");
}

function allowlistMatch(words: Word[]): string | null {
  const t = words.map((w) => w.text);
  const n = base(t[0] ?? ""), args = t.slice(1);
  if (t[0] !== n) return null; // /bin/ls etc.: keep it simple
  const flagsOk = (re: RegExp, a: string[], valueFlags: string[] = []) => {
    for (let i = 0; i < a.length; i++) {
      const x = a[i];
      if (x === "--") return true;
      if (!x.startsWith("-") || x === "-") continue;
      if (!re.test(x)) return false;
      if (valueFlags.includes(x)) i++;
    }
    return true;
  };
  switch (n) {
    case "pwd": return args.length === 0 || (args.length === 1 && /^-[LP]$/.test(args[0])) ? "pwd" : null;
    case "ls": return flagsOk(SAFE_FLAGS.ls, args) ? "ls" : null;
    case "wc": return args.some((a) => a.startsWith("--files0-from")) ? null : flagsOk(SAFE_FLAGS.wc, args) ? "wc" : null;
    case "head": case "tail": return flagsOk(SAFE_FLAGS[n], args, VALUE_FLAGS[n]) ? n : null;
    case "cat": return flagsOk(SAFE_FLAGS.cat, args) ? "cat" : null;
    case "grep": return !args.some((a) => /^-[a-zA-Z]*R|^--dereference-recursive|^-f$|^--file/.test(a)) && flagsOk(SAFE_FLAGS.grep, args, VALUE_FLAGS.grep) ? "grep" : null;
    case "rg": return !args.some((a) => /^--(pre|pre-glob|search-zip|follow)|^-[a-zA-Z]*[zL]/.test(a)) && flagsOk(SAFE_FLAGS.rg, args, VALUE_FLAGS.rg) ? "rg" : null;
    case "sed": return args[0] === "-n" && /^(\d+|\$)(,(\d+|\$))?p$/.test(args[1] ?? "") && args.slice(2).every((a) => !a.startsWith("-")) ? "sed -n" : null;
    case "git": {
      let a = args;
      if (a[0] === "--no-pager") a = a.slice(1);
      const sub = a[0];
      if (!sub || !(sub in GIT_READ)) return null;
      const rest = a.slice(1);
      if (rest.some((x) => /^--(output|ext-diff|textconv|exec|upload-pack|receive-pack|open-files-in-pager)/.test(x) || /^-O/.test(x) || x === "-o")) return null;
      if (!flagsOk(GIT_READ[sub], rest)) return null;
      if (sub === "branch" && rest.some((x) => !x.startsWith("-"))) return null; // creating / deleting branches
      return `git ${sub}`;
    }
  }
  return null;
}

// ---------------------------------------------------------------- rules

/** Canonical form of a rule pattern; throws a user-facing Error when it is not a clean single command. */
export function canonicalRulePattern(kind: RuleKind, pattern: string, ctx: PolicyContext): string {
  if (!RULE_KINDS.includes(kind)) throw new Error(`kind must be one of ${RULE_KINDS.join(", ")}`);
  if (typeof pattern !== "string" || !pattern.trim() || pattern.length > 500) throw new Error("pattern required (max 500 chars)");
  const a = analyzeBash(pattern.trim(), ctx);
  if (!a.clean || !a.canonical) throw new Error(`pattern must be one plain command without shell operators, expansions or paths outside the worktree (${a.issues.join(", ") || "not clean"})`);
  if (a.high.length || a.deny.length) throw new Error(`high-risk commands can never be allowed by a rule (${[...a.deny, ...a.high].join(", ")})`);
  return a.canonical;
}

export function matchRule(a: BashAnalysis, rules: AllowRule[] = []): AllowRule | null {
  if (!a.clean || !a.canonical || a.high.length || a.deny.length) return null;
  for (const r of rules) {
    if (r.kind === "bash_exact" && r.pattern === a.canonical) return r;
    if (r.kind === "bash_prefix") {
      const p = lexShell(r.pattern).segments[0]?.words.map((w) => w.text) ?? [];
      if (p.length && p.length <= a.words.length && p.every((x, i) => x === a.words[i])) return r;
    }
  }
  return null;
}

// ---------------------------------------------------------------- decide

const FILE_WRITE = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const FILE_READ = new Set(["Read", "Glob", "Grep", "LS", "NotebookRead"]);
const short = (s: string, n = 80) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

function fileDecision(ctx: PolicyContext, req: PolicyRequest, write: boolean, deny: string[]): Decision {
  const i = req.input ?? {};
  let p: string | undefined = i.file_path ?? i.notebook_path ?? i.path;
  if (!p && (req.tool === "Glob" || req.tool === "Grep")) p = ".";
  const kind = write ? "file_write" : "file_read";
  if (typeof p !== "string" || !p) return { tier: "ask_user", risk: "medium", kind, reasons: ["no file path in the request"], summary: `${req.tool} (no path)` };
  const cands = [p];
  if (req.blockedPath && req.blockedPath !== p) cands.push(req.blockedPath);
  const infos = cands.map((c) => classifyPath(c, ctx, deny));
  const w = worst(infos)!;
  const paths = infos.map((x) => ({ path: x.path, rel: x.rel, zone: x.zone }));
  const verb = write ? "Writes" : "Reads";
  const relMain = infos[0].rel;
  const reasons = [...new Set(infos.filter((x) => x.zone !== "worktree").map((x) => x.detail))];
  if (req.decisionReason && w.zone !== "worktree") reasons.push(`Claude: ${req.decisionReason}`);
  switch (w.zone) {
    case "deny": return { tier: "deny", risk: "high", kind, reasons, summary: `${verb} ${w.real}`, paths };
    case "outside": return { tier: "ask_user", risk: "high", kind, reasons, summary: `Outside project: ${w.real}`, paths };
    case "protected": return { tier: "ask_user", risk: "high", kind, reasons, summary: `${verb} ${w.rel}`, paths };
    // the project's main directory (the worktree is a copy of it): inside the project, protected paths are a separate zone
    case "project": return { tier: "allow", risk: "low", kind, reasons: [`${write ? "writes" : "reads"} inside the project (${w.rel})`], summary: `${verb} ${w.rel}`, paths };
  }
  if (req.decisionReasonType === "workingDir") {
    // Claude says it is outside its working dirs while we resolve it inside: disagreement, let the user look
    return { tier: "ask_user", risk: "medium", kind, reasons: [`Claude flagged it: ${req.decisionReason ?? "outside working directory"}`], summary: `${verb} ${relMain}`, paths };
  }
  return { tier: "allow", risk: "low", kind, reasons: [write ? `writes inside worktree (${relMain})` : `reads inside worktree (${relMain})`], summary: `${verb} ${relMain}`, paths };
}

function bashDecision(ctx: PolicyContext, command: string, deny: string[], extra: { blockedPath?: string | null; readPaths?: string[]; codex?: boolean }): Decision {
  const a = analyzeBash(command, ctx, deny);
  const highS = new Set(a.high), denyS = new Set(a.deny);
  const paths = a.paths.map((x) => ({ path: x.path, rel: x.rel, zone: x.zone }));
  for (const bp of [extra.blockedPath, ...(extra.readPaths ?? [])]) {
    if (!bp) continue;
    const info = classifyPath(bp, ctx, deny);
    if (info.zone === "worktree") continue;
    paths.push({ path: info.path, rel: info.rel, zone: info.zone });
    if (info.zone === "deny") denyS.add(info.detail);
    else if (info.zone === "outside" || info.zone === "protected") highS.add(info.detail);
    else { a.issues.push(info.detail); a.clean = false; }
  }
  const summary = `Runs: ${short(command.replace(/\s+/g, " ").trim())}`;
  const base0: Pick<Decision, "kind" | "summary" | "command" | "highlights" | "paths"> = { kind: "command", summary, command, highlights: a.highlights, paths };
  const note = extra.codex ? "Codex: an accepted command runs outside Codex's sandbox (m0-results J.4), so Codex commands are never auto-accepted." : undefined;
  if (denyS.size) return { ...base0, tier: "deny", risk: "high", reasons: [...denyS, ...highS], note };
  if (highS.size) return { ...base0, tier: "ask_user", risk: "high", reasons: [...highS, ...a.issues], note };
  const clean = a.clean && !a.issues.length;
  if (clean && a.allowlisted) {
    if (extra.codex) return { ...base0, tier: "ask_user", risk: "low", reasons: [`read-only command (${a.allowlisted})`], note };
    return { ...base0, tier: "allow", risk: "low", reasons: [`read-only command (${a.allowlisted})`] };
  }
  const reasons = a.issues.length ? [...a.issues] : ["not on the read-only allowlist"];
  if (!extra.codex && clean) {
    const r = matchRule(a, ctx.rules);
    if (r) return { ...base0, tier: "allow", risk: "medium", reasons: [`project rule (${r.kind === "bash_exact" ? "exact" : "prefix"}): ${r.pattern}`], rule: { id: r.id, kind: r.kind, pattern: r.pattern } };
  }
  const offerRule = !extra.codex && clean && a.canonical
    ? { exact: a.canonical, prefixes: a.words.slice(0, -1).map((_, i) => a.words.slice(0, i + 1).map(shQuote).join(" ")).filter((p) => p.length <= 200) }
    : undefined;
  return { ...base0, tier: "ask_user", risk: "medium", reasons, offerRule, note };
}

/** Codex wraps commands as `/usr/bin/zsh -lc '<cmd>'` (m0-results K.1(c)); classify the inner command. */
export function unwrapCodexCommand(command: unknown): string {
  if (Array.isArray(command)) {
    if (command.length === 3 && SHELLS.has(base(String(command[0]))) && /^-l?c$/.test(String(command[1]))) return String(command[2]);
    return command.map((x) => shQuote(String(x))).join(" ");
  }
  const s = String(command ?? "");
  const lx = lexShell(s);
  const w = lx.segments.length === 1 ? lx.segments[0].words : [];
  if (!lx.issues.length && w.length === 3 && SHELLS.has(base(w[0].text)) && /^-l?c$/.test(w[1].text)) return w[2].text;
  return s;
}

/**
 * Step 2b routing, applied after the base decision: only a plain medium-risk ask_user of an auto-mode session with a parent becomes ask_parent.
 * Codex commands never route (an accepted Codex command runs outside the sandbox, J.4). high / deny / allow are untouched.
 */
export function routeToParent(ctx: PolicyContext, d: Decision): Decision {
  if (ctx.mode !== "auto" || !ctx.parentApprove || ctx.profile === "chat") return d;
  if (d.tier !== "ask_user" || d.risk !== "medium") return d;
  if (d.kind === "other") return d;
  if (ctx.agent === "codex" && d.kind === "command") return d;
  return { ...d, tier: "ask_parent", reasons: [...d.reasons, "medium risk: your parent session may decide"] };
}

/**
 * worker_role limits (design §6.8), applied to the base decision: only ever turns a decision into deny, never the other way.
 * reviewer = read-only: no file writes; Claude Bash only when the read-only allowlist auto-allows it (everything else is
 * denied, no card); Codex (read-only sandbox) commands / file changes / extra permissions are denied.
 * tester: no file writes through the file tools (they are not in its tool set either); Bash keeps the normal cards.
 */
export function restrictForRole(ctx: PolicyContext, req: PolicyRequest, d: Decision): Decision {
  const wr = ctx.workerRole;
  if (ctx.role !== "worker" || (wr !== "reviewer" && wr !== "tester") || d.tier === "deny") return d;
  const deny = (why: string): Decision => ({ ...d, tier: "deny", risk: "high", reasons: [`${wr} role: ${why}`, ...d.reasons.filter((r) => !r.startsWith("medium risk:"))], offerRule: undefined });
  if (ctx.agent === "codex") {
    if (req.tool === "file_change") return deny("no file changes (read-only role)");
    if (wr === "reviewer" && (req.tool === "command" || req.tool === "permissions")) return deny("its sandbox is read-only; commands that ask to leave it are denied");
    return d;
  }
  if (FILE_WRITE.has(req.tool)) return deny("no file writes");
  if (wr === "reviewer" && req.tool === "Bash" && d.tier !== "allow") return deny("Bash is limited to the read-only allowlist");
  if (wr === "reviewer" && req.tool === "SandboxNetworkAccess") return deny("no network");
  return d;
}

/**
 * Permission mode, applied after the role restriction and before routing. Only manual changes a decision (allow -> card);
 * deny is never touched and nothing is ever loosened here: accept_edits / auto / plan share the base policy (which already
 * auto-allows reads and edits inside the project), auto only adds the parent route in routeToParent.
 */
export function applyMode(ctx: PolicyContext, _req: PolicyRequest, d: Decision): Decision {
  if (d.tier === "deny" || ctx.profile === "chat") return d;
  if (ctx.mode === "manual" && d.tier === "allow") {
    return { ...d, tier: "ask_user", rule: undefined, reasons: [...d.reasons, "manual mode: every request asks you"] };
  }
  return d;
}

export function decide(ctx: PolicyContext, req: PolicyRequest): Decision {
  return routeToParent(ctx, applyMode(ctx, req, restrictForRole(ctx, req, decideBase(ctx, req))));
}

function decideBase(ctx: PolicyContext, req: PolicyRequest): Decision {
  const deny = denyRoots(ctx);
  const tool = req.tool;
  if (ctx.profile === "chat") {
    return { tier: "ask_user", risk: "medium", kind: "other", reasons: ["unexpected request from a chat session (it has no tools of its own)"], summary: tool };
  }
  if (ctx.agent === "codex") {
    if (tool === "command") return bashDecision(ctx, unwrapCodexCommand(req.input?.command), deny, { readPaths: req.readPaths, codex: true });
    if (tool === "file_change") {
      const ch: any[] = Array.isArray(req.input?.changes) ? req.input.changes : [];
      const infos = ch.filter((c) => typeof c?.path === "string").map((c) => classifyPath(c.path, ctx, deny));
      const paths = infos.map((x) => ({ path: x.path, rel: x.rel, zone: x.zone }));
      const names = infos.map((x) => x.rel);
      const summary = names.length ? `Writes ${short(names.join(", "))}` : "File change";
      const reasons = [...new Set(infos.filter((x) => x.zone !== "worktree").map((x) => x.detail))];
      if (req.grantRoot) reasons.push(`asks for write access to ${req.grantRoot}`);
      const w = worst(infos);
      if (!w) return { tier: "ask_user", risk: "medium", kind: "file_change", reasons: ["changed files are unknown", ...reasons], summary };
      if (w.zone === "deny") return { tier: "deny", risk: "high", kind: "file_change", reasons, summary, paths };
      if (w.zone === "outside" || w.zone === "protected" || req.grantRoot) return { tier: "ask_user", risk: "high", kind: "file_change", reasons, summary: w.zone === "outside" ? `Outside project: ${w.real}` : summary, paths };
      return { tier: "allow", risk: "low", kind: "file_change", reasons: [`all ${infos.length} changed file${infos.length === 1 ? "" : "s"} inside the project`], summary, paths };
    }
    if (tool === "permissions") return { tier: "ask_user", risk: "high", kind: "other", reasons: ["asks for extra sandbox permissions"], summary: "Extra permissions" };
    if (tool.startsWith("mcp__")) return { tier: "ask_user", risk: "medium", kind: "other", reasons: [`tool of MCP server ${tool.slice(5)} (runs outside the sandbox)`], summary: `MCP tool (${tool.slice(5)})` };
    return { tier: "ask_user", risk: "medium", kind: "other", reasons: [`unknown request ${tool}`], summary: tool };
  }
  if (FILE_WRITE.has(tool)) return fileDecision(ctx, req, true, deny);
  if (FILE_READ.has(tool)) return fileDecision(ctx, req, false, deny);
  if (tool === "Bash") {
    const c = req.input?.command;
    if (typeof c !== "string" || !c.trim()) return { tier: "ask_user", risk: "medium", kind: "command", reasons: ["empty command"], summary: "Runs: (empty)" };
    const d = bashDecision(ctx, c, deny, { blockedPath: req.blockedPath });
    // Claude Bash sandbox (m0-results Q.3): a command that asks to run OUTSIDE the sandbox (dangerouslyDisableSandbox / sandboxOverride) is never auto-allowed,
    // whatever the command looks like; deny stays deny.
    if (d.tier !== "deny" && (req.input?.dangerouslyDisableSandbox === true || req.decisionReasonType === "sandboxOverride")) {
      return { ...d, tier: "ask_user", risk: "high", rule: undefined, offerRule: undefined, reasons: ["runs OUTSIDE Claude's sandbox (dangerouslyDisableSandbox)", ...d.reasons.filter((r) => !r.startsWith("project rule") && !r.startsWith("read-only command"))] };
    }
    return d;
  }
  // Claude Bash sandbox: a sandboxed command wants to reach a host (m0-results Q.3). The sandbox is only the filesystem / loopback floor; the host list is ours.
  if (tool === "SandboxNetworkAccess") {
    const host = typeof req.input?.host === "string" ? req.input.host.trim() : "";
    const local = !host || host === "localhost" || /^[\d.:\[\]]+$/.test(host) || /(^|\.)(local|internal|localhost|lan|home\.arpa)$/i.test(host);
    return { tier: "ask_user", risk: local ? "high" : "medium", kind: "other", summary: `Network: ${host || "(unknown host)"}`,
      reasons: [local ? "a sandboxed command wants to reach an IP address or local / internal host" : "a sandboxed command wants to reach this host"] };
  }
  if (tool === "WebFetch" || tool === "WebSearch") return { tier: "ask_user", risk: "high", kind: "other", reasons: ["uses the network"], summary: tool };
  if (tool === "ExitPlanMode") return { tier: "ask_user", risk: "low", kind: "other", reasons: ["plan approval"], summary: "Approve plan" };
  // Our own MCP tools are pre-approved with --allowedTools, but the CLI sends them as requests anyway in plan mode (OBSERVED, m0-results P);
  // what each role may call is limited server-side by the per-session token.
  if (tool.startsWith(`mcp__${MCP_SERVER_NAME}__`)) return { tier: "allow", risk: "low", kind: "other", reasons: ["Maestro's own MCP tool"], summary: tool };
  if (tool.startsWith("mcp__")) return { tier: "ask_user", risk: "medium", kind: "other", reasons: [`MCP tool ${tool} is not pre-approved`], summary: tool };
  return { tier: "ask_user", risk: "medium", kind: "other", reasons: [`no rule for tool ${tool}`], summary: tool };
}

/** Tier to act on when the parent route is unavailable (disabled, no live parent, timeout): the user card. */
export function effectiveTier(t: Tier): Exclude<Tier, "ask_parent"> { return t === "ask_parent" ? "ask_user" : t; }
export { maxRisk };
