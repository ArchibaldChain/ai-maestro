#!/usr/bin/env node
// Fake `claude -p --input-format stream-json --output-format stream-json` for tests.
// Emits event shapes copied from real 2.1.329 output (docs/m0-samples, probe runs).
// Trigger words in the user message: WRITE -> can_use_tool round trip (writes out.txt in cwd on allow; WRITE@<path> writes
// that path instead, relative to cwd); BASH{<command>} -> Bash can_use_tool round trip (nothing is run); CRASH -> exit 3;
// GARBAGE -> non-JSON line; SLOW -> 400 ms turn. Only the text before the first "MCPCALL:" is scanned for these words.
// MCPCALL:<tool> <json args to end of message> -> calls the tool on the server from --mcp-config (streamable HTTP, ${VAR}
// expanded from env like the real CLI) and replies "mcp <tool>: <result text>".  MCPLIST -> replies with the tool names.
// A user message whose content is an array with image blocks (base64 source) is answered "echo: <text> [images: N image/png:123B,...]"
// (decoded sizes; FAKE_CLAUDE_LOG gets {images:[{media_type, bytes, magic}]}); the image data itself is never echoed.
import fs from "node:fs";
import readline from "node:readline";
import crypto from "node:crypto";

const argv = process.argv.slice(2);
const argVal = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
if (process.env.FAKE_CLAUDE_LOG) {
  fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ argv, cwd: process.cwd(),
    envHas: { ANTHROPIC_API_KEY: "ANTHROPIC_API_KEY" in process.env, OPENAI_API_KEY: "OPENAI_API_KEY" in process.env } }) + "\n");
}
const sessionId = argVal("--resume") || crypto.randomUUID();
const toolsArg = argVal("--tools") ?? "default";
const tools = toolsArg === "" ? [] : toolsArg.split(/[ ,]+/).filter(Boolean);
let permMode = argVal("--permission-mode") || "default"; // set_permission_mode control requests change it (m0-results K.2)
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const util = Number(process.env.FAKE_UTIL ?? 0.85);

const waiters = new Map();
let busy = Promise.resolve();
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.type === "control_request" && m.request?.subtype === "set_permission_mode") {
    if (process.env.FAKE_CLAUDE_LOG) fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ control: m.request }) + "\n");
    permMode = m.request.mode;
    out({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: { mode: permMode } } });
    out({ type: "system", subtype: "status", status: null, permissionMode: permMode, session_id: sessionId });
    return;
  }
  if (m.type === "control_request" && m.request?.subtype === "get_context_usage") {
    out({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: { totalTokens: 1200, maxTokens: 200000, categories: [
      { id: "system_prompt", name: "System prompt", tokens: 1000, color: "x", kind: "used" }, { id: "messages", name: "Messages", tokens: 200, color: "y", kind: "used" },
      { id: "autocompact_buffer", name: "Autocompact buffer", tokens: 33000, color: "z", kind: "buffer" }, { id: "free_space", name: "Free space", tokens: 165800, color: "w", kind: "free" }], gridRows: [[1]] } } });
    return;
  }
  if (m.type === "control_response") { const w = waiters.get(m.response.request_id); if (w) { waiters.delete(m.response.request_id); w(m.response.response); } return; }
  if (m.type === "user") busy = busy.then(() => turn(m.message.content));
});
rl.on("close", () => busy.then(() => process.exit(0)));

function mcpServer() {
  const f = argVal("--mcp-config");
  if (!f) throw new Error("no --mcp-config");
  const cfg = JSON.parse(fs.readFileSync(f, "utf8"));
  const [name, srv] = Object.entries(cfg.mcpServers)[0];
  const headers = Object.fromEntries(Object.entries(srv.headers ?? {}).map(([k, v]) => [k, String(v).replace(/\$\{(\w+)\}/g, (_, n) => process.env[n] ?? "")]));
  let id = 0;
  const rpc = async (method, params) => {
    const r = await fetch(srv.url, { method: "POST", headers: { ...headers, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
    if (r.status !== 200) throw new Error(`mcp http ${r.status}`);
    const j = await r.json();
    if (j.error) throw new Error(j.error.message);
    return j.result;
  };
  return { name, rpc };
}

// like the real CLI: aliases resolve to full ids (OBSERVED m0-results S: --model haiku -> claude-haiku-5-5); no --model -> the CLI default (env FAKE_CLAUDE_DEFAULT_MODEL, read at every start)
const ALIASES = { haiku: "claude-haiku-5-5", sonnet: "claude-sonnet-5-5" };
function fakeModel() { const m = argVal("--model"); return m ? ALIASES[m] || m : process.env.FAKE_CLAUDE_DEFAULT_MODEL || "claude-fake"; }

async function turn(content) {
  const blocks = Array.isArray(content) ? content : [{ type: "text", text: String(content) }];
  let text = blocks.filter((b) => b.type === "text").map((b) => b.text).join("\n");
  // a sub-session activity digest rides in front of the message (design §6.4): logged apart, not part of the message the keywords below look at
  const dg = /^\[sub-session activity[^\n]*\n[\s\S]*?\n\[end\]\n\n/.exec(text);
  if (dg) text = text.slice(dg[0].length);
  const images = blocks.filter((b) => b.type === "image").map((b) => {
    const buf = Buffer.from(b.source?.data ?? "", "base64");
    return { media_type: b.source?.media_type, bytes: buf.length, magic: buf.subarray(0, 4).toString("hex") };
  });
  if (images.length && process.env.FAKE_CLAUDE_LOG) fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ images }) + "\n");
  const pre = text.split("MCPCALL:")[0];
  out({ type: "system", subtype: "init", session_id: sessionId, cwd: process.cwd(), tools, mcp_servers: [], model: fakeModel(),
    permissionMode: permMode, apiKeySource: "none", claude_code_version: "2.1.329" });
  if (pre.includes("CRASH")) { process.stderr.write("fake crash\n"); process.exit(3); }
  if (pre.includes("GARBAGE")) process.stdout.write("this is not json\n");
  if (pre.includes("SLOW")) await new Promise((r) => setTimeout(r, 400));
  const denials = [];
  let reply = `echo: ${text}${images.length ? ` [images: ${images.length} ${images.map((i) => `${i.media_type}:${i.bytes}B`).join(",")}]` : ""}`;
  if (dg) reply += `\nDIGEST:\n${dg[0]}`; // the plain echo shows what rode in front of the message
  if (pre.includes("SHOWMODE")) reply = `mode: ${permMode}`;
  if (pre.includes("EXITPLAN")) { // ExitPlanMode approval: allow -> the CLI switches itself back to default (m0-results K.2)
    const toolUseId = "toolu_" + crypto.randomBytes(6).toString("hex");
    out({ type: "assistant", message: { id: "msg_p", role: "assistant", content: [{ type: "tool_use", id: toolUseId, name: "ExitPlanMode", input: {} }] }, parent_tool_use_id: null, session_id: sessionId });
    const requestId = crypto.randomUUID();
    const decision = await new Promise((resolve) => { waiters.set(requestId, resolve);
      out({ type: "control_request", request_id: requestId, request: { subtype: "can_use_tool", tool_name: "ExitPlanMode", input: {}, tool_use_id: toolUseId, requires_user_interaction: true } }); });
    if (decision.behavior === "allow") { permMode = "default"; out({ type: "system", subtype: "status", status: null, permissionMode: "default", session_id: sessionId }); }
    reply = `exitplan: ${decision.behavior}`;
  }
  const bash = /BASH(ESC)?\{([^}]*)\}/.exec(pre);
  const net = /NET\{([^}]*)\}/.exec(pre);
  if (net) {
    // Claude Bash sandbox network request (m0-results Q.3): tool_name SandboxNetworkAccess, input {host}
    const toolUseId = "toolu_" + crypto.randomBytes(6).toString("hex");
    const requestId = crypto.randomUUID();
    const decision = await new Promise((resolve) => {
      waiters.set(requestId, resolve);
      out({ type: "control_request", request_id: requestId, request: { subtype: "can_use_tool", tool_name: "SandboxNetworkAccess", display_name: "SandboxNetworkAccess",
        input: { host: net[1] }, permission_suggestions: [], tool_use_id: toolUseId } });
    });
    reply = `net: ${decision.behavior === "allow" ? "allowed" : `denied: ${decision.message}`}`;
  }
  if (bash) {
    const toolUseId = "toolu_" + crypto.randomBytes(6).toString("hex");
    const input = { command: bash[2], description: "fake bash", ...(bash[1] ? { dangerouslyDisableSandbox: true } : {}) };
    out({ type: "assistant", message: { id: "msg_b", role: "assistant", content: [{ type: "tool_use", id: toolUseId, name: "Bash", input }] }, parent_tool_use_id: null, session_id: sessionId });
    const requestId = crypto.randomUUID();
    const decision = await new Promise((resolve) => {
      waiters.set(requestId, resolve);
      out({ type: "control_request", request_id: requestId, request: { subtype: "can_use_tool", tool_name: "Bash", display_name: "Bash", input,
        description: "fake bash", permission_suggestions: [], tool_use_id: toolUseId, ...(bash[1] ? { decision_reason_type: "sandboxOverride" } : {}) } });
    });
    const ok = decision.behavior === "allow";
    out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, is_error: !ok, content: ok ? "(not run)" : decision.message }] }, parent_tool_use_id: null, session_id: sessionId });
    if (!ok) denials.push({ tool_name: "Bash", tool_use_id: toolUseId, tool_input: input });
    reply = ok ? "bash: allowed" : `bash: denied: ${decision.message}`;
  }
  if (pre.includes("WRITE")) {
    const toolUseId = "toolu_" + crypto.randomBytes(6).toString("hex");
    const target = /WRITE@(\S+)/.exec(pre)?.[1];
    const input = { file_path: target ? (target.startsWith("/") ? target : process.cwd() + "/" + target) : process.cwd() + "/out.txt", content: "hi" };
    out({ type: "assistant", message: { id: "msg_1", role: "assistant", content: [{ type: "tool_use", id: toolUseId, name: "Write", input }] }, parent_tool_use_id: null, session_id: sessionId });
    const requestId = crypto.randomUUID();
    const decision = await new Promise((resolve) => {
      waiters.set(requestId, resolve);
      out({ type: "control_request", request_id: requestId, request: { subtype: "can_use_tool", tool_name: "Write", display_name: "Write", input,
        description: "out.txt", permission_suggestions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }], tool_use_id: toolUseId } });
    });
    if (process.env.FAKE_CLAUDE_LOG) fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ decision }) + "\n");
    if (decision.behavior === "allow") {
      fs.writeFileSync(input.file_path, "hi\n");
      out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content: "File created successfully" }] }, parent_tool_use_id: null, session_id: sessionId });
      reply = "done: allowed";
    } else {
      out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, is_error: true, content: decision.message }] }, parent_tool_use_id: null, session_id: sessionId });
      denials.push({ tool_name: "Write", tool_use_id: toolUseId, tool_input: input });
      reply = "done: denied";
    }
  }
  const call = /MCPCALL:(\w+) ([\s\S]*)$/.exec(text);
  if (call || text.includes("MCPLIST")) {
    try {
      const m = mcpServer();
      await m.rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fake-claude", version: "0" } });
      if (call) {
        const toolUseId = "toolu_" + crypto.randomBytes(6).toString("hex");
        const args = JSON.parse(call[2]);
        out({ type: "assistant", message: { id: "msg_m", role: "assistant", content: [{ type: "tool_use", id: toolUseId, name: `mcp__${m.name}__${call[1]}`, input: args }] }, parent_tool_use_id: null, session_id: sessionId });
        const r = await m.rpc("tools/call", { name: call[1], arguments: args });
        const t = r.content.map((c) => c.text).join("");
        out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, is_error: !!r.isError, content: t }] }, parent_tool_use_id: null, session_id: sessionId });
        reply = `mcp ${call[1]}: ${r.isError ? "ERROR " : ""}${t}`;
      } else {
        reply = "tools: " + (await m.rpc("tools/list", {})).tools.map((x) => x.name).join(",");
      }
    } catch (e) { reply = `mcp failed: ${e.message}`; }
  }
  for (const chunk of [reply.slice(0, 3), reply.slice(3)]) {
    out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: chunk } }, session_id: sessionId, parent_tool_use_id: null });
  }
  // context size knobs: FAKE_CLAUDE_CTX = tokens of the last call's prompt (default 1110 = 10+100+1000), FAKE_CLAUDE_CTX_WINDOW = reported window (default 200000, "none" = not reported)
  const ctxIn = Number(process.env.FAKE_CLAUDE_CTX || 1110);
  const lastUsage = { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: ctxIn - 110, output_tokens: 5 };
  out({ type: "assistant", message: { id: "msg_2", role: "assistant", content: [{ type: "text", text: reply }], usage: lastUsage }, parent_tool_use_id: null, session_id: sessionId });
  out({ type: "rate_limit_event", rate_limit_info: { status: "allowed", rateLimitType: "five_hour", unifiedWindows: {
    five_hour: { utilization: util, status: "allowed" }, seven_day: { utilization: 0.2, status: "allowed" } } }, session_id: sessionId });
  out({ type: "result", subtype: "success", is_error: false, session_id: sessionId, num_turns: 1, result: reply, total_cost_usd: 0.001,
    // like the real CLI (m0-results T.1): result.usage is summed over the turn's calls (here: the last call counted twice), iterations holds the last call
    usage: { input_tokens: 12, cache_creation_input_tokens: 100, cache_read_input_tokens: 2 * (ctxIn - 110), output_tokens: 8, iterations: [{ ...lastUsage, type: "message" }] },
    modelUsage: process.env.FAKE_CLAUDE_CTX_WINDOW === "none" ? {} : { [fakeModel()]: { inputTokens: 12, outputTokens: 8, contextWindow: Number(process.env.FAKE_CLAUDE_CTX_WINDOW || 200000), maxOutputTokens: 64000 } },
    permission_denials: denials, terminal_reason: "completed" });
}
