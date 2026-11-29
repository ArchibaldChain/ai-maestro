import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertSafeArgs, buildChildEnv, buildClaudeArgs, childEnvPlan, ClaudeRunner, type RunnerEvent } from "../src/claude-runner.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(here, "fake-claude.mjs");
const SAMPLES = path.join(here, "..", "docs", "m0-samples", "claude-stream-events.jsonl");

test("args: chat profile has no built-in tools, stdio permission prompt, strict MCP, no resume", () => {
  const a = buildClaudeArgs({ profile: "chat" });
  for (const f of ["-p", "--verbose", "--strict-mcp-config", "--include-partial-messages"]) assert.ok(a.includes(f), f);
  assert.equal(a[a.indexOf("--input-format") + 1], "stream-json");
  assert.equal(a[a.indexOf("--output-format") + 1], "stream-json");
  assert.equal(a[a.indexOf("--permission-prompt-tool") + 1], "stdio");
  assert.deepEqual(a.slice(-2), ["--tools", ""]);
  assert.ok(!a.includes("--resume"));
  assert.ok(!a.includes("--mcp-config"));
});

test("args: dev profile + model + resume", () => {
  const a = buildClaudeArgs({ profile: "dev", model: "haiku", resumeId: "abc" });
  assert.deepEqual(a.slice(-2), ["--tools", "Read,Edit,Write,Bash"]);
  assert.equal(a[a.indexOf("--model") + 1], "haiku");
  assert.equal(a[a.indexOf("--resume") + 1], "abc");
});

test("G10: bypass flags rejected, API keys stripped", () => {
  assert.throws(() => assertSafeArgs(["-p", "--dangerously-skip-permissions"]));
  assert.throws(() => assertSafeArgs(["--permission-mode", "bypassPermissions"]));
  const env = buildChildEnv({ PATH: "/bin", ANTHROPIC_API_KEY: "x", OPENAI_API_KEY: "y" });
  assert.equal(env.PATH, "/bin");
  assert.ok(!("ANTHROPIC_API_KEY" in env) && !("OPENAI_API_KEY" in env));
});

test("G10: child env is a whitelist; a polluted host env yields a clean child env", () => {
  const polluted: NodeJS.ProcessEnv = {
    HOME: "/home/u", PATH: "/usr/bin:/bin", USER: "u", LOGNAME: "u", LANG: "C.UTF-8", LC_ALL: "C.UTF-8", LC_CTYPE: "C.UTF-8",
    SHELL: "/bin/zsh", TERM: "xterm", TMPDIR: "/tmp/u", TZ: "UTC", HTTPS_PROXY: "http://p:1", no_proxy: "localhost",
    // host Claude Code session variables (m0-results J) and other vendor/secret-ish variables
    CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "s", CLAUDE_CODE_MESSAGING_TOKEN: "t", CLAUDE_CODE_CHILD_NOTES_DIR: "/x",
    ANTHROPIC_BASE_URL: "http://x", ANTHROPIC_API_KEY: "k", OPENAI_API_KEY: "k", OPENAI_BASE_URL: "http://y",
    CODEX_HOME: "/elsewhere", codex_thing: "1", Claude_Lower: "1", MAESTRO_MCP_TOKEN: "host-token", AWS_SECRET_ACCESS_KEY: "s",
    GITHUB_TOKEN: "g", NODE_OPTIONS: "--require /x.js", XDG_RUNTIME_DIR: "/run/user/1", DISPLAY: ":0", SSH_AUTH_SOCK: "/s",
    MY_TOOL_VAR: "keep-me", CLAUDE_X: "never", MAESTRO_CHILD_ENV_PASSTHROUGH: "MY_TOOL_VAR, CLAUDE_X,OPENAI_API_KEY,MISSING",
  };
  const env = buildChildEnv(polluted);
  assert.deepEqual(Object.keys(env).sort(), ["HOME", "HTTPS_PROXY", "LANG", "LC_ALL", "LC_CTYPE", "LOGNAME", "MY_TOOL_VAR", "PATH",
    "SHELL", "TERM", "TMPDIR", "TZ", "USER", "no_proxy"]);
  assert.equal(env.MY_TOOL_VAR, "keep-me"); assert.equal(env.PATH, "/usr/bin:/bin");
  assert.ok(!Object.keys(env).some((k) => /^(claude|anthropic|openai|codex)/i.test(k)));
  const plan = childEnvPlan(polluted);
  assert.deepEqual(plan.refused, ["CLAUDE_X", "OPENAI_API_KEY"]);
  assert.equal(plan.kept.length + plan.dropped.length, Object.keys(polluted).length);
  assert.ok(plan.dropped.includes("MAESTRO_MCP_TOKEN") && plan.dropped.includes("NODE_OPTIONS"));
  assert.deepEqual(Object.keys(buildChildEnv({ PATH: "/bin", CLAUDECODE: "1" })), ["PATH"]); // passthrough defaults to empty
});

test("parses the verified M0 sample stream", () => {
  const r = new ClaudeRunner({ claudeBin: "unused", cwd: "/", profile: "chat" });
  const evs: RunnerEvent[] = [];
  r.on("event", (e) => evs.push(e));
  for (const line of fs.readFileSync(SAMPLES, "utf8").split("\n")) r.handleLine(line);
  const types = evs.map((e) => e.type);
  assert.equal(types[0], "init");
  assert.ok(types.includes("assistant") && types.includes("rate_limit") && types.includes("result"));
  const rl = evs.find((e) => e.type === "rate_limit") as any;
  assert.equal(rl.info.unifiedWindows.five_hour.utilization, 0.42);
  const pr = evs.find((e) => e.type === "permission_request") as any;
  assert.equal(pr.toolName, "Write");
  assert.equal(pr.agentId, "aa7fc2b41019068bd");
  assert.deepEqual(r.pendingRequestIds(), ["9788070f-8c49-4b9e-8b05-a6f85ff511be"]);
  assert.ok(evs.filter((e) => e.type === "system").some((e: any) => e.subtype === "task_started"));
  r.handleLine("not json");
  assert.equal(evs.at(-1)!.type, "parse_error");
});

function collect(r: ClaudeRunner) {
  const evs: RunnerEvent[] = [];
  const waiters: [(e: RunnerEvent) => boolean, (e: RunnerEvent) => void][] = [];
  r.on("event", (e: RunnerEvent) => {
    evs.push(e);
    for (const w of [...waiters]) if (w[0](e)) { waiters.splice(waiters.indexOf(w), 1); w[1](e); }
  });
  const next = (pred: (e: RunnerEvent) => boolean, ms = 5000) => new Promise<any>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout")), ms);
    waiters.push([pred, (e) => { clearTimeout(t); resolve(e); }]);
  });
  return { evs, next };
}

test("permission round trip (allow then deny) against fake claude, env sanitized", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-runner-"));
  const log = path.join(dir, "fake.log");
  const r = new ClaudeRunner({ claudeBin: FAKE, cwd: dir, profile: "dev", model: "haiku",
    baseEnv: { ...process.env, FAKE_CLAUDE_LOG: log, MAESTRO_CHILD_ENV_PASSTHROUGH: "FAKE_CLAUDE_LOG", ANTHROPIC_API_KEY: "leak", OPENAI_API_KEY: "leak" } });
  const { evs, next } = collect(r);
  r.start();

  r.sendUserMessage("please WRITE a file");
  const pr = await next((e) => e.type === "permission_request");
  assert.equal(pr.toolName, "Write");
  r.respondPermission(pr.requestId, { allow: true });
  const res1 = await next((e) => e.type === "result");
  assert.equal(res1.raw.result, "done: allowed");
  assert.deepEqual(res1.raw.permission_denials, []);
  assert.ok(evs.some((e) => e.type === "text_delta"));
  const init = evs.find((e) => e.type === "init") as any;
  assert.deepEqual(init.tools, ["Read", "Edit", "Write", "Bash"]);

  r.sendUserMessage("WRITE again");
  const pr2 = await next((e) => e.type === "permission_request");
  r.respondPermission(pr2.requestId, { allow: false, message: "no" });
  const res2 = await next((e) => e.type === "result");
  assert.equal(res2.raw.result, "done: denied");
  assert.equal(res2.raw.permission_denials.length, 1);
  assert.throws(() => r.respondPermission(pr2.requestId, { allow: true }), /no pending/);

  await r.stop();
  const lines = fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines[0].envHas, { ANTHROPIC_API_KEY: false, OPENAI_API_KEY: false });
  assert.equal(lines[1].decision.behavior, "allow");
  assert.deepEqual(lines[1].decision.updatedInput, { file_path: dir + "/out.txt", content: "hi" });
  assert.deepEqual(lines[2].decision, { behavior: "deny", message: "no" });
});

test("process exit reports pending permission requests", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maestro-runner-"));
  const r = new ClaudeRunner({ claudeBin: FAKE, cwd: dir, profile: "dev" });
  const { next } = collect(r);
  r.start();
  r.sendUserMessage("WRITE");
  const pr = await next((e) => e.type === "permission_request");
  const exitP = next((e) => e.type === "exit");
  await r.stop();
  const ex = await exitP;
  assert.deepEqual(ex.pendingRequestIds, [pr.requestId]);
  assert.equal(r.alive, false);
});
