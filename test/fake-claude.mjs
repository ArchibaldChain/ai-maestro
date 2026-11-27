#!/usr/bin/env node
// Fake `claude -p --input-format stream-json --output-format stream-json` for tests.
// Emits event shapes copied from real 2.1.329 output (docs/m0-samples, probe runs).
// Trigger words in the user message: WRITE -> can_use_tool round trip; CRASH -> exit 3; GARBAGE -> non-JSON line.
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
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const util = Number(process.env.FAKE_UTIL ?? 0.85);

const waiters = new Map();
let busy = Promise.resolve();
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.type === "control_response") { const w = waiters.get(m.response.request_id); if (w) { waiters.delete(m.response.request_id); w(m.response.response); } return; }
  if (m.type === "user") busy = busy.then(() => turn(m.message.content));
});
rl.on("close", () => busy.then(() => process.exit(0)));

async function turn(text) {
  out({ type: "system", subtype: "init", session_id: sessionId, cwd: process.cwd(), tools, mcp_servers: [], model: argVal("--model") || "claude-fake",
    permissionMode: "default", apiKeySource: "none", claude_code_version: "2.1.329" });
  if (text.includes("CRASH")) { process.stderr.write("fake crash\n"); process.exit(3); }
  if (text.includes("GARBAGE")) process.stdout.write("this is not json\n");
  const denials = [];
  let reply = `echo: ${text}`;
  if (text.includes("WRITE")) {
    const toolUseId = "toolu_" + crypto.randomBytes(6).toString("hex");
    const input = { file_path: process.cwd() + "/out.txt", content: "hi" };
    out({ type: "assistant", message: { id: "msg_1", role: "assistant", content: [{ type: "tool_use", id: toolUseId, name: "Write", input }] }, parent_tool_use_id: null, session_id: sessionId });
    const requestId = crypto.randomUUID();
    const decision = await new Promise((resolve) => {
      waiters.set(requestId, resolve);
      out({ type: "control_request", request_id: requestId, request: { subtype: "can_use_tool", tool_name: "Write", display_name: "Write", input,
        description: "out.txt", permission_suggestions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }], tool_use_id: toolUseId } });
    });
    if (process.env.FAKE_CLAUDE_LOG) fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ decision }) + "\n");
    if (decision.behavior === "allow") {
      out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content: "File created successfully" }] }, parent_tool_use_id: null, session_id: sessionId });
      reply = "done: allowed";
    } else {
      out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, is_error: true, content: decision.message }] }, parent_tool_use_id: null, session_id: sessionId });
      denials.push({ tool_name: "Write", tool_use_id: toolUseId, tool_input: input });
      reply = "done: denied";
    }
  }
  for (const chunk of [reply.slice(0, 3), reply.slice(3)]) {
    out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: chunk } }, session_id: sessionId, parent_tool_use_id: null });
  }
  out({ type: "assistant", message: { id: "msg_2", role: "assistant", content: [{ type: "text", text: reply }] }, parent_tool_use_id: null, session_id: sessionId });
  out({ type: "rate_limit_event", rate_limit_info: { status: "allowed", rateLimitType: "five_hour", unifiedWindows: {
    five_hour: { utilization: util, status: "allowed" }, seven_day: { utilization: 0.2, status: "allowed" } } }, session_id: sessionId });
  out({ type: "result", subtype: "success", is_error: false, session_id: sessionId, num_turns: 1, result: reply, total_cost_usd: 0.001,
    usage: { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 5 }, permission_denials: denials, terminal_reason: "completed" });
}
