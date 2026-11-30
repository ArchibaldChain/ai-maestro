import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import readline from "node:readline";
import { assertSafeArgs, buildChildEnv } from "../claude-runner.ts";
import { createIsolatedCodexHome, prepareStableCodexHome, realCodexHome, type IsolatedHome } from "./codex-home.ts";

/**
 * One shared `codex app-server` process (stdio, newline-delimited JSON-RPC; m0-results C.6).
 * Started lazily on first use. If it dies while threads are registered it is restarted
 * (bounded: maxRestarts within restartWindowMs) and every registered thread handler gets
 * onServerUp() so it can thread/resume.
 */
export interface ThreadHandler {
  onNotification(method: string, params: any, raw: string): void;
  onServerRequest(id: number | string, method: string, params: any, raw: string): void;
  /** Server process went away. willRestart=false: gave up; the thread is gone. */
  onServerDown(willRestart: boolean): void;
  /** Server restarted (new generation); resume the thread. */
  onServerUp(): Promise<void>;
  /** Isolated mode: an MCP server outside allowedMcpServers started on this thread. */
  onViolation?(serverName: string): void;
}

export interface AppServerOptions {
  codexBin: string;
  baseEnv?: NodeJS.ProcessEnv;
  cwd?: string;
  requestTimeoutMs?: number;
  restartDelayMs?: number;
  maxRestarts?: number;
  restartWindowMs?: number;
  clientVersion?: string;
  /** Run with CODEX_HOME = a fresh per-process temp copy (auth.json + apps/plugins off) under `root`; deleted when the process stops. */
  isolatedHome?: { root: string; realHome: string; /** Use this stable dir (kept across restarts, lock-protected) instead of a per-process temp copy. */ stableDir?: string };
  /** initialize capabilities.experimentalApi (needed for turn/start collaborationMode = plan; m0-results K.4, P). */
  experimentalApi?: boolean;
  /** When set, any mcpServer/startupStatus/updated for another server name is a violation (emits "violation"). */
  allowedMcpServers?: string[];
}

export class RpcError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(code: number, message: string, data?: unknown) { super(message); this.code = code; this.data = data; }
}

export class CodexAppServer extends EventEmitter {
  private child: ChildProcess | null = null;
  private starting: Promise<void> | null = null;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout; method: string }>();
  private threads = new Map<string, ThreadHandler>();
  private stopping = false;
  private restarts: number[] = [];
  private home: IsolatedHome | null = null;
  /** threadId -> first disallowed MCP server seen (also for threads not registered yet). */
  private violations = new Map<string, string>();
  /** Increments on every (re)start; approval request ids are namespaced by it. */
  generation = 0;
  readonly o: Required<Omit<AppServerOptions, "baseEnv" | "cwd" | "isolatedHome" | "allowedMcpServers" | "experimentalApi">> & Pick<AppServerOptions, "baseEnv" | "cwd" | "isolatedHome" | "allowedMcpServers" | "experimentalApi">;

  constructor(o: AppServerOptions) {
    super();
    this.o = { requestTimeoutMs: 120_000, restartDelayMs: 1000, maxRestarts: 3, restartWindowMs: 5 * 60_000, clientVersion: "0.2.0", ...o };
  }

  get alive() { return !!this.child && this.child.exitCode == null && this.child.signalCode == null; }
  get pid() { return this.child?.pid; }
  get homeDir() { return this.home?.dir ?? null; }
  violationFor(threadId: string) { return this.violations.get(threadId); }

  register(threadId: string, h: ThreadHandler) { this.threads.set(threadId, h); }
  unregister(threadId: string) { this.threads.delete(threadId); this.violations.delete(threadId); }

  /** Lazily start + initialize. */
  ensure(): Promise<void> {
    if (this.alive && !this.starting) return Promise.resolve();
    if (!this.starting) {
      this.stopping = false;
      this.starting = this.spawnAndInit().finally(() => { this.starting = null; });
    }
    return this.starting;
  }

  private async spawnAndInit() {
    const args = ["app-server"];
    assertSafeArgs(args);
    const base = this.o.baseEnv ?? process.env;
    const env = buildChildEnv(base); // whitelist: no host CODEX, OPENAI, CLAUDE, ANTHROPIC variables (design §6.7)
    let home: IsolatedHome | null = null;
    if (this.o.isolatedHome) {
      const ih = this.o.isolatedHome;
      home = ih.stableDir ? prepareStableCodexHome(ih.stableDir, ih.realHome, this) : createIsolatedCodexHome(ih.root, ih.realHome); // credential copy refreshed per start
      env.CODEX_HOME = home.dir;
    } else {
      env.CODEX_HOME = realCodexHome(base); // set explicitly (the whitelist drops the host's CODEX_HOME)
    }
    this.home = home;
    let child: ChildProcess;
    try { child = spawn(this.o.codexBin, args, { cwd: this.o.cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: true }); }
    catch (e) { home?.cleanup(); this.home = null; throw e; }
    child.once("close", () => home?.cleanup());
    child.once("error", () => home?.cleanup());
    this.child = child;
    this.generation++;
    const gen = this.generation;
    const spawned = new Promise<void>((resolve, reject) => {
      child.once("spawn", () => resolve());
      child.once("error", (err) => reject(err));
    });
    child.stdin!.on("error", () => {});
    readline.createInterface({ input: child.stdout! }).on("line", (l) => this.onLine(l));
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (d: string) => this.emit("stderr", d));
    child.on("close", (code, signal) => this.onClose(gen, code, signal));
    await spawned;
    await this.request("initialize", { clientInfo: { name: "maestro-ai", title: "Maestro", version: this.o.clientVersion }, ...(this.o.experimentalApi ? { capabilities: { experimentalApi: true } } : {}) });
    this.notify("initialized");
    this.emit("started", { pid: child.pid, generation: gen });
  }

  private onClose(gen: number, code: number | null, signal: string | null) {
    if (gen !== this.generation) return;
    this.child = null;
    this.home = null;
    for (const [id, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error(`codex app-server exited (${p.method})`)); this.pending.delete(id); }
    this.emit("exit", { code, signal, intentional: this.stopping });
    if (this.stopping) return;
    const now = Date.now();
    this.restarts = this.restarts.filter((t) => now - t < this.o.restartWindowMs);
    const willRestart = this.threads.size > 0 && this.restarts.length < this.o.maxRestarts;
    const handlers = [...this.threads.values()];
    for (const h of handlers) h.onServerDown(willRestart);
    if (!willRestart) { this.threads.clear(); return; }
    this.restarts.push(now);
    setTimeout(() => {
      this.ensure().then(async () => {
        this.emit("restarted", { generation: this.generation });
        for (const h of [...this.threads.values()]) await h.onServerUp().catch(() => {});
      }).catch((e) => {
        this.emit("stderr", `restart failed: ${e.message}\n`);
        for (const h of [...this.threads.values()]) h.onServerDown(false);
        this.threads.clear();
      });
    }, this.o.restartDelayMs).unref();
  }

  private write(obj: unknown) {
    if (!this.child?.stdin?.writable) throw new Error("codex app-server is not running");
    this.child.stdin.write(JSON.stringify(obj) + "\n");
  }

  request(method: string, params?: unknown, timeoutMs = this.o.requestTimeoutMs): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`codex app-server: ${method} timed out`)); }, timeoutMs);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer, method });
      try { this.write({ jsonrpc: "2.0", id, method, params: params ?? {} }); }
      catch (e) { clearTimeout(timer); this.pending.delete(id); reject(e as Error); }
    });
  }

  notify(method: string, params?: unknown) { this.write({ jsonrpc: "2.0", method, ...(params ? { params } : {}) }); }
  respond(id: number | string, result: unknown) { this.write({ jsonrpc: "2.0", id, result }); }
  respondError(id: number | string, code: number, message: string) { this.write({ jsonrpc: "2.0", id, error: { code, message } }); }

  private onLine(line: string) {
    if (!line.trim()) return;
    let m: any;
    try { m = JSON.parse(line); } catch { this.emit("parse_error", line); return; }
    if (m.method && m.id != null) {
      const h = m.params?.threadId ? this.threads.get(m.params.threadId) : undefined;
      if (h) h.onServerRequest(m.id, m.method, m.params, line);
      else {
        this.emit("unrouted_request", m);
        try { this.respondError(m.id, -32601, `maestro-ai: unsupported request ${m.method}`); } catch {}
      }
      return;
    }
    if (m.method) {
      if (m.method === "mcpServer/startupStatus/updated" && this.o.allowedMcpServers && !this.o.allowedMcpServers.includes(m.params?.name)) {
        const tid = String(m.params?.threadId ?? "");
        if (!this.violations.has(tid)) this.violations.set(tid, String(m.params?.name));
        this.emit("violation", { threadId: tid, name: m.params?.name });
        this.threads.get(tid)?.onViolation?.(String(m.params?.name));
      }
      const h = m.params?.threadId ? this.threads.get(m.params.threadId) : undefined;
      if (h) h.onNotification(m.method, m.params, line);
      else this.emit("notification", m.method, m.params, line);
      return;
    }
    const p = this.pending.get(m.id);
    if (!p) return;
    this.pending.delete(m.id);
    clearTimeout(p.timer);
    if (m.error) p.reject(new RpcError(m.error.code, m.error.message, m.error.data));
    else p.resolve(m.result);
  }

  /** Kill the process group. */
  stop(graceMs = 3000): Promise<void> {
    this.stopping = true;
    this.threads.clear();
    const child = this.child;
    if (!child || !this.alive) { this.home?.cleanup(); this.home = null; return Promise.resolve(); }
    return new Promise((resolve) => {
      child.once("close", () => resolve());
      try { child.stdin!.end(); } catch {}
      const kill = (sig: NodeJS.Signals) => { try { process.kill(-child.pid!, sig); } catch {} };
      kill("SIGTERM");
      setTimeout(() => { if (child.exitCode == null && child.signalCode == null) kill("SIGKILL"); }, graceMs).unref();
    });
  }
}
