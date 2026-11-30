#!/usr/bin/env node
// Fake `codex app-server` (stdio JSON-RPC) for tests. Message shapes follow codex-cli 0.154.0
// (docs/m0-samples/codex-appserver-s4.txt and `codex app-server generate-json-schema`).
// Trigger words in a user message:
//   CMD -> commandExecution approval round trip    PATCH -> fileChange approval round trip (PATCH@<path>: that path, default hello.txt)
//   MCP:<server> -> mcpServer/elicitation/request   DIE -> exit(1) mid-turn
//   SRVSTART:<server> -> mcpServer/startupStatus/updated for <server> during the turn
//   env FAKE_CODEX_STARTUP_MCP=a,b -> startupStatus events for these servers right after thread/start
//   SLOW -> 300 ms before completing               RECALL -> reply with the thread's first message
//   PERMS -> item/permissions/requestApproval (escalation request)
//   ASK -> item/tool/requestUserInput with two questions (the first has options); replies "asked: <answers json>"
//   turn input items of type localImage / image are counted: the reply gets " [images: N localImage,image]" and the log "images" (path or
//   data URL length; a localImage path must exist, else the turn fails like the real app-server's "no image at that path" answer)
// Thread history persists in $FAKE_CODEX_STATE so thread/resume works across restarts.
import fs from "node:fs";
import readline from "node:readline";
import crypto from "node:crypto";

const LOG = process.env.FAKE_CODEX_LOG;
// FAKE_CODEX_HOME_STATE=1: thread history lives in $CODEX_HOME (like real rollouts), so it survives only as long as the home does.
const STATE = process.env.FAKE_CODEX_HOME_STATE && process.env.CODEX_HOME ? process.env.CODEX_HOME + "/fake-rollouts.json" : process.env.FAKE_CODEX_STATE;
const log = (o) => { if (LOG) fs.appendFileSync(LOG, JSON.stringify(o) + "\n"); };
const HOME = process.env.CODEX_HOME;
const homeSnap = () => { try {
  const mode = (f) => (fs.statSync(f).mode & 0o777).toString(8);
  return { dir: HOME, dirMode: mode(HOME), files: fs.readdirSync(HOME).sort(), auth: fs.readFileSync(HOME + "/auth.json", "utf8"), authMode: mode(HOME + "/auth.json"),
    config: fs.readFileSync(HOME + "/config.toml", "utf8") };
} catch { return null; } };
log({ spawn: process.argv.slice(2), pid: process.pid, codexHome: HOME ?? null, home: homeSnap(),
  envHas: { ANTHROPIC_API_KEY: "ANTHROPIC_API_KEY" in process.env, OPENAI_API_KEY: "OPENAI_API_KEY" in process.env } });
if (process.argv[2] !== "app-server") { process.stderr.write("fake codex: only app-server\n"); process.exit(2); }

const load = () => { try { return JSON.parse(fs.readFileSync(STATE, "utf8")); } catch { return { threads: {} }; } };
const save = (s) => { if (STATE) fs.writeFileSync(STATE, JSON.stringify(s)); };
const out = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\n");
const notify = (method, params) => out({ method, params });
const loaded = new Set();
const waiters = new Map();
let nextReq = 0;
const serverRequest = (method, params) => new Promise((resolve) => { const id = nextReq++; waiters.set(id, resolve); out({ id, method, params }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let total = { totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 };

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  const m = JSON.parse(line);
  if (m.id != null && !m.method) { log({ response: m.id, result: m.result, error: m.error }); const w = waiters.get(m.id); waiters.delete(m.id); w?.(m.result); return; }
  log({ method: m.method, params: m.params });
  const reply = (result) => out({ id: m.id, result });
  const p = m.params ?? {};
  switch (m.method) {
    case "initialize": return reply({ userAgent: "fake-codex/0.154.0" });
    case "initialized": return;
    case "thread/start": {
      const id = crypto.randomUUID();
      const st = load(); st.threads[id] = { msgs: [], cwd: p.cwd }; save(st); loaded.add(id);
      reply({ thread: { id, status: { type: "idle" } }, model: p.model || "gpt-fake", modelProvider: "openai", cwd: p.cwd,
        sandbox: p.sandbox ?? null, approvalPolicy: p.approvalPolicy, approvalsReviewer: "user" });
      notify("thread/started", { thread: { id } });
      for (const name of (process.env.FAKE_CODEX_STARTUP_MCP ?? "").split(",").filter(Boolean)) startup(id, name);
      return;
    }
    case "thread/resume": {
      const st = load();
      if (!st.threads[p.threadId]) return out({ id: m.id, error: { code: -32600, message: `no rollout found for thread id ${p.threadId}` } });
      loaded.add(p.threadId);
      return reply({ thread: { id: p.threadId, status: { type: "idle" } }, model: p.model || "gpt-fake", modelProvider: "openai", cwd: p.cwd,
        sandbox: p.sandbox ?? null, approvalPolicy: p.approvalPolicy, approvalsReviewer: "user" });
    }
    case "model/list": {
      // env FAKE_CODEX_MODEL_LIST_FAIL=1 -> JSON-RPC error; FAKE_CODEX_MODEL_PAGE=n -> n models per page (cursor = offset)
      if (process.env.FAKE_CODEX_MODEL_LIST_FAIL) return out({ id: m.id, error: { code: -32603, message: "model/list unavailable" } });
      const all = [
        { id: "gpt-fake", model: "gpt-fake", displayName: "GPT-Fake", description: "fake default", hidden: false, isDefault: true, defaultReasoningEffort: "medium",
          supportedReasoningEfforts: ["low", "medium", "high"].map((e) => ({ reasoningEffort: e, description: e })) },
        { id: "gpt-fake-mini", model: "gpt-fake-mini", displayName: "GPT-Fake-Mini", description: "", hidden: false, isDefault: false },
        { id: "gpt-hidden", model: "gpt-hidden", displayName: "Hidden", description: "", hidden: true, isDefault: false },
      ].filter((x) => p.includeHidden || !x.hidden);
      const page = Number(process.env.FAKE_CODEX_MODEL_PAGE || 100), off = Number(p.cursor || 0);
      const data = all.slice(off, off + page);
      return reply({ data, nextCursor: off + page < all.length ? String(off + page) : null });
    }
    case "thread/unsubscribe": loaded.delete(p.threadId); return reply({});
    case "turn/interrupt": interrupted.add(p.turnId); return reply({});
    case "turn/start": {
      if (!loaded.has(p.threadId)) return out({ id: m.id, error: { code: -32600, message: "thread not loaded" } });
      const turnId = crypto.randomUUID();
      reply({ turn: { id: turnId, status: "inProgress", items: [] } });
      const items = p.input ?? [];
      const imgs = items.filter((i) => i.type === "localImage" || i.type === "image");
      if (imgs.length) log({ images: imgs.map((i) => ({ type: i.type, path: i.path ?? null, urlLen: i.url ? i.url.length : null, exists: i.path ? fs.existsSync(i.path) : null })) });
      return runTurn(p.threadId, turnId, items.find((i) => i.type === "text")?.text ?? "", p, imgs);
    }
    default: return out({ id: m.id, error: { code: -32601, message: `fake: ${m.method}` } });
  }
});
const interrupted = new Set();
const startup = (threadId, name) => { notify("mcpServer/startupStatus/updated", { threadId, name, status: "starting", error: null, failureReason: null });
  notify("mcpServer/startupStatus/updated", { threadId, name, status: "ready", error: null, failureReason: null }); };

async function runTurn(threadId, turnId, text, params = {}, imgs = []) {
  const st = load(); st.threads[threadId].msgs.push(text); save(st);
  const first = st.threads[threadId].msgs[0];
  notify("turn/started", { threadId, turn: { id: turnId, status: "inProgress" } });
  notify("thread/status/changed", { threadId, status: { type: "active", activeFlags: [] } });
  if (text.includes("DIE")) { await sleep(20); process.exit(1); }
  let answer = `echo: ${text}${imgs.length ? ` [images: ${imgs.length} ${imgs.map((i) => i.type).join(",")}]` : ""}`;
  const sm = /SRVSTART:(\S+)/.exec(text);
  if (sm) { startup(threadId, sm[1]); await sleep(150); }
  if (text.includes("CMD")) {
    const itemId = "exec-" + crypto.randomUUID();
    const item = { type: "commandExecution", id: itemId, command: "/usr/bin/zsh -lc 'touch x.txt'", cwd: st.threads[threadId].cwd, status: "inProgress", commandActions: [] };
    notify("item/started", { threadId, turnId, item });
    const r = await serverRequest("item/commandExecution/requestApproval", { threadId, turnId, itemId, command: item.command, cwd: item.cwd,
      reason: "needs write", availableDecisions: ["accept", "acceptForSession", "decline", "cancel"] });
    notify("serverRequest/resolved", { threadId, requestId: nextReq - 1 });
    const ok = r?.decision === "accept";
    notify("item/completed", { threadId, turnId, item: { ...item, status: ok ? "completed" : "declined", exitCode: ok ? 0 : null, aggregatedOutput: ok ? "" : null } });
    answer = `cmd: ${ok ? "accepted" : "declined"}`;
  }
  if (text.includes("PATCH")) {
    const itemId = "patch-" + crypto.randomUUID();
    const item = { type: "fileChange", id: itemId, status: "inProgress", changes: [{ path: /PATCH@(\S+)/.exec(text)?.[1] ?? "hello.txt", kind: { type: "add" }, diff: "+hi\n" }] };
    notify("item/started", { threadId, turnId, item });
    const r = await serverRequest("item/fileChange/requestApproval", { threadId, turnId, itemId, startedAtMs: Date.now(), reason: null });
    const ok = r?.decision === "accept";
    notify("item/completed", { threadId, turnId, item: { ...item, status: ok ? "completed" : "declined" } });
    answer = `patch: ${ok ? "accepted" : "declined"}`;
  }
  if (text.includes("PERMS")) {
    const r = await serverRequest("item/permissions/requestApproval", { threadId, turnId, itemId: "perm-1", cwd: st.threads[threadId].cwd,
      reason: "need home read", permissions: { fileSystem: { read: ["/home"] } } });
    answer = `perms: ${r?.permissions && Object.keys(r.permissions).length ? "granted" : "none"}`;
  }
  if (text.includes("ASK")) {
    const r = await serverRequest("item/tool/requestUserInput", { threadId, turnId, itemId: "ask-1", isBlocking: true, questions: [
      { id: "color", header: "Color", question: "Which color?", isOther: true, isSecret: false, options: [{ label: "red", description: "" }, { label: "blue", description: "" }] },
      { id: "why", header: "Why", question: "Why that one?", isOther: true, isSecret: false, options: null }] });
    notify("serverRequest/resolved", { threadId, requestId: nextReq - 1 });
    answer = `asked: ${JSON.stringify(r?.answers)}`;
  }
  const mcp = /MCP:(\S+)/.exec(text);
  if (mcp) {
    const r = await serverRequest("mcpServer/elicitation/request", { threadId, turnId, serverName: mcp[1], mode: "form", message: "Allow tool call?",
      _meta: { codex_approval_kind: "mcp_tool_call", tool_description: "stub", tool_params: { a: 1 } }, requestedSchema: { type: "object", properties: {} } });
    answer = `mcp ${mcp[1]}: ${r?.action}`;
  }
  if (text.includes("RECALL")) answer = `first: ${first}`;
  if (text.includes("SLOW")) await sleep(300);
  if (interrupted.has(turnId)) {
    notify("turn/completed", { threadId, turn: { id: turnId, status: "interrupted", items: [], error: null } });
    return;
  }
  if (params.collaborationMode?.mode === "plan") { // experimental plan collaboration mode: a plan item, no approval step (m0-results K.4)
    const planId = turnId + "-plan";
    notify("item/plan/delta", { threadId, turnId, itemId: planId, delta: "1. " });
    notify("item/completed", { threadId, turnId, item: { type: "plan", id: planId, text: `1. plan for: ${text}` } });
    answer = `planned: ${text}`;
  }
  const msgId = "msg_" + crypto.randomUUID();
  notify("item/started", { threadId, turnId, item: { type: "agentMessage", id: msgId, text: "" } });
  for (const d of [answer.slice(0, 4), answer.slice(4)]) notify("item/agentMessage/delta", { threadId, turnId, itemId: msgId, delta: d });
  notify("item/completed", { threadId, turnId, item: { type: "agentMessage", id: msgId, text: answer, phase: "final_answer" } });
  const last = { totalTokens: 1050, inputTokens: 1000, cachedInputTokens: 800, cacheWriteInputTokens: 0, outputTokens: 50, reasoningOutputTokens: 0 };
  total = Object.fromEntries(Object.entries(total).map(([k, v]) => [k, v + last[k]]));
  notify("thread/tokenUsage/updated", { threadId, turnId, tokenUsage: { total, last, modelContextWindow: 258400 } });
  notify("account/rateLimits/updated", { rateLimits: { limitId: "codex", primary: { usedPercent: Number(process.env.FAKE_CODEX_USED ?? 24), windowDurationMins: 10080, resetsAt: 1795805695 },
    secondary: null, planType: "plus", rateLimitReachedType: null } });
  notify("thread/status/changed", { threadId, status: { type: "idle" } });
  notify("turn/completed", { threadId, turn: { id: turnId, status: "completed", items: [], error: null, durationMs: 12 } });
}
