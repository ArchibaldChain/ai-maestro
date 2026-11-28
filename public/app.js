"use strict";
// Minimal client: REST for actions, one SSE stream for live events. No framework.
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

const state = { sessions: new Map(), approvals: [], quota: {}, current: null, lastSeq: 0, streamEl: null, es: null };
const AGENT_LABEL = { claude: "Claude", codex: "Codex" };
const agentBadge = (a) => el("span", "agent " + (a || "claude"), AGENT_LABEL[a] || a || "Claude");

async function api(method, path, body) {
  const r = await fetch(path, { method, credentials: "same-origin",
    headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  if (r.status === 401) { showLogin(); throw new Error("unauthorized"); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}

function show(view) {
  for (const v of ["login", "home", "chat"]) $(v).hidden = v !== view;
  $("back").hidden = view !== "chat";
}
function showLogin() { show("login"); if (state.es) { state.es.close(); state.es = null; } }

// ---- login (token may arrive once in the URL fragment, which is never sent to the server) ----
$("login-form").onsubmit = async (ev) => { ev.preventDefault(); await login($("token").value); };
async function login(token) {
  try { await api("POST", "/api/login", { token }); $("login-err").textContent = ""; await boot(); }
  catch (e) { $("login-err").textContent = e.message; }
}

// ---- top bar ----
function pct(x) { return x == null ? "--" : Math.round(x * 100) + "%"; }
// Quota icon: whichever agents have reported windows; the label names the agent with the highest use.
function renderQuota() {
  const agents = Object.keys(state.quota || {}).filter((a) => state.quota[a] && state.quota[a].windows && state.quota[a].windows.length);
  let top = null;
  for (const a of agents) for (const w of state.quota[a].windows) if (!top || w.used > top.used) top = { agent: a, used: w.used };
  const b = $("quota");
  b.textContent = top ? `${AGENT_LABEL[top.agent] || top.agent} ${pct(top.used)}` : "--";
  b.className = "quota" + (top && top.used >= 0.95 ? " red" : top && top.used >= 0.8 ? " yellow" : "");
  const pop = $("quota-pop");
  pop.textContent = "";
  if (!agents.length) { pop.append(el("div", null, "No usage-limit data received yet.")); return; }
  for (const a of agents) {
    const q = state.quota[a];
    pop.append(el("div", null, AGENT_LABEL[a] || a));
    for (const w of q.windows) {
      const reset = w.resetsAt ? ` (resets ${new Date((typeof w.resetsAt === "number" && w.resetsAt < 1e12 ? w.resetsAt * 1000 : w.resetsAt)).toLocaleString()})` : "";
      pop.append(el("div", "note", `${w.name}: ${pct(w.used)}${reset}`));
    }
    if (q.status || q.reached) pop.append(el("div", "note", `status: ${q.reached || q.status}`));
  }
}
$("quota").onclick = () => { $("quota-pop").hidden = !$("quota-pop").hidden; };
function renderAwaiting() {
  const n = state.approvals.length;
  $("awaiting").hidden = n === 0; $("awaiting").textContent = String(n);
  document.title = (n ? `(${n}) ` : "") + "Maestro";
}

// ---- home ----
function renderSessions() {
  const ul = $("sessions"); ul.textContent = "";
  const waiting = new Set(state.approvals.map((a) => a.sessionId));
  const list = [...state.sessions.values()].sort((a, b) =>
    (waiting.has(b.id) - waiting.has(a.id)) || (b.updated_at > a.updated_at ? 1 : -1));
  for (const s of list) {
    const li = el("li", waiting.has(s.id) ? "awaiting" : "");
    const top = el("div"); top.append(el("b", null, s.name + " "), agentBadge(s.agent), " ", el("span", "status " + s.status, statusLabel(s)));
    li.append(top, el("div", "meta", `${s.cwd} - ${s.model || "default model"} - ${s.role === "worker" ? "worker" : s.dev_mode ? "dev" : "chat"} - ctx ${s.context_tokens ?? "-"} tok`));
    li.onclick = () => openSession(s.id);
    ul.append(li);
  }
  if (!list.length) ul.append(el("li", "meta", "No sessions yet."));
}
function statusLabel(s) {
  const r = s.runtime || {};
  if (s.status === "queued" && r.queue_position) return `queued #${r.queue_position}`;
  return s.status;
}
// Codex: worker only (no verified hard tool block, design §6.0/§13.2); the daemon refuses chat as well.
function syncNewForm() {
  const codex = $("new-agent").value === "codex";
  const chatOpt = $("new-role").querySelector('option[value="chat"]');
  chatOpt.disabled = codex;
  if (codex) $("new-role").value = "worker";
  $("new-role-note").hidden = !codex;
  $("new-dev-row").hidden = $("new-role").value !== "chat";
  loadModels($("new-agent").value);
}
// Model dropdown: repopulated per agent from /api/models; last choice per agent remembered; "Other..." = custom id.
const OTHER = "__other__";
let modelsReq = 0;
function modelValue() { const v = $("new-model").value; return v === OTHER ? $("new-model-other").value.trim() : v; }
function syncOther() { $("new-model-other-row").hidden = $("new-model").value !== OTHER; }
async function loadModels(agent) {
  const sel = $("new-model"), note = $("new-model-note"), mine = ++modelsReq;
  let saved = ""; try { saved = localStorage.getItem("model:" + agent) || ""; } catch {}
  let list = { models: [] };
  try { list = await api("GET", "/api/models?agent=" + agent); } catch (e) { list = { models: [], error: e.message }; }
  if (mine !== modelsReq) return; // agent changed meanwhile
  sel.textContent = "";
  const def = list.models.find((m) => m.isDefault);
  const hasEmpty = list.models.some((m) => m.id === "");
  if (!hasEmpty) sel.append(new Option("Default" + (def ? " (" + def.label + ")" : ""), ""));
  for (const m of list.models) sel.append(new Option(m.label + (m.isDefault ? " (default)" : "") + (m.id && m.id !== m.label ? " - " + m.id : ""), m.id));
  sel.append(new Option("Other\u2026 (custom id)", OTHER));
  note.hidden = !list.error; note.textContent = list.error ? list.error + " Use Default or Other\u2026." : "";
  const known = [...sel.options].some((o) => o.value === saved);
  sel.value = known ? saved : "";
  if (saved && !known && saved !== OTHER) { sel.value = OTHER; $("new-model-other").value = saved; }
  syncOther();
}
$("new-model").onchange = syncOther;
$("new-agent").onchange = syncNewForm; $("new-role").onchange = syncNewForm;
$("new-form").onsubmit = async (ev) => {
  ev.preventDefault();
  try {
    const role = $("new-role").value;
    const s = await api("POST", "/api/sessions", { cwd: $("new-cwd").value.trim(), name: $("new-name").value.trim() || undefined,
      model: modelValue() || undefined, agent: $("new-agent").value, role, devMode: role === "chat" && $("new-dev").checked });
    try { localStorage.setItem("lastCwd", $("new-cwd").value.trim()); localStorage.setItem("model:" + $("new-agent").value, modelValue()); } catch {}
    state.sessions.set(s.id, s); $("new-err").textContent = ""; openSession(s.id);
  } catch (e) { $("new-err").textContent = e.message; }
};

// ---- history search (FTS) ----
$("search-form").onsubmit = async (ev) => {
  ev.preventDefault();
  const q = $("search-q").value.trim(); const ul = $("search-results");
  if (!q) { ul.hidden = true; return; }
  try {
    const rows = await api("GET", "/api/search?q=" + encodeURIComponent(q) + "&limit=20");
    ul.textContent = ""; ul.hidden = false;
    if (!rows.length) ul.append(el("li", "meta", "No matches."));
    for (const r of rows) {
      const li = el("li"); li.append(el("div", "meta", `${r.session_name} (${AGENT_LABEL[r.agent] || r.agent}) - ${r.kind} - ${new Date(r.ts).toLocaleString()}`), el("div", null, r.snippet));
      li.onclick = () => { if (state.sessions.has(r.session_id)) openSession(r.session_id); };
      ul.append(li);
    }
  } catch (e) { ul.hidden = false; ul.textContent = e.message; }
};

// ---- directory browser ----
const fsb = { cur: null };
function fsbLoad(p) {
  const hid = $("fsb-hidden").checked ? "1" : "";
  const q = new URLSearchParams(); if (p) q.set("path", p); if (hid) q.set("hidden", "1");
  return api("GET", "/api/fs/dirs?" + q).then((d) => {
    fsb.cur = d; $("fsb-err").textContent = "";
    const crumbs = $("fsb-crumbs"); crumbs.textContent = "";
    const rel = d.path.slice(d.root.length).split("/").filter(Boolean);
    const crumbTo = (label, target, last) => {
      const b = el("button", "crumb" + (last ? " cur" : ""), label); b.type = "button";
      b.onclick = () => fsbGo(target); crumbs.append(b);
    };
    let acc = d.root;
    crumbTo(d.root === "/" ? "/" : d.root.split("/").pop(), d.root, rel.length === 0);
    rel.forEach((seg, i) => { acc = (acc === "/" ? "" : acc) + "/" + seg; crumbTo(seg, acc, i === rel.length - 1); });
    const ul = $("fsb-list"); ul.textContent = "";
    if (d.parent) {
      const li = el("li", "up", ".. (up)"); li.onclick = () => fsbGo(d.parent); ul.append(li);
    }
    for (const e of d.entries) {
      const li = el("li", null, ""); li.append(el("span", "nm", e.name));
      if (e.isGitRepo) li.append(el("span", "git", "git"));
      li.onclick = () => fsbGo(e.path); ul.append(li);
    }
    if (!d.entries.length) ul.append(el("li", "empty", "No subfolders"));
    if (d.truncated) ul.append(el("li", "empty", "List truncated (first 500)"));
  });
}
function fsbGo(p) { fsbLoad(p).catch((e) => { $("fsb-err").textContent = e.message; }); }
$("browse").onclick = () => {
  let start = $("new-cwd").value.trim(), last = "";
  try { last = localStorage.getItem("lastBrowse") || ""; } catch {}
  $("fsb").hidden = false; document.body.style.overflow = "hidden";
  fsbLoad(start.startsWith("/") ? start : last).catch(() => fsbLoad("").catch((e) => { $("fsb-err").textContent = e.message; }));
};
$("fsb-close").onclick = () => { $("fsb").hidden = true; document.body.style.overflow = ""; };
$("fsb-hidden").onchange = () => fsbGo(fsb.cur && fsb.cur.path);
$("fsb-pick").onclick = () => {
  if (!fsb.cur) return;
  $("new-cwd").value = fsb.cur.path;
  try { localStorage.setItem("lastBrowse", fsb.cur.path); } catch {}
  $("fsb-close").onclick();
};

// ---- chat ----
function renderHead() {
  const s = state.sessions.get(state.current); if (!s) return;
  $("title").textContent = s.name;
  const t = s.toolset || {};
  const tools = t.init_tools ? (t.init_tools.length ? t.init_tools.join(", ") : "none") : `${(t.configured_tools || []).join(", ") || "none"}${s.agent === "codex" ? "" : " (configured; not started yet)"}`;
  const ts = $("toolset"); ts.textContent = "";
  ts.append("role ", el("b", null, t.role || "chat"), " - profile ", el("b", null, t.profile || "chat"));
  if (t.role === "chat") ts.append(" - dev mode ", el("b", null, t.dev_mode ? "on" : "off"));
  if (t.sandbox) ts.append(" - sandbox ", el("b", null, t.sandbox), " - approvals ", el("b", null, t.approval_policy || "?"));
  ts.append(" - tools: ", el("b", null, tools), " - MCP: ", el("b", null, (t.mcp_servers || []).join(", ") || "none"));
  const u = s.total_usage;
  $("usage").textContent = u ? `context ${s.context_tokens ?? "-"} tok - total in ${u.input_tokens} / out ${u.output_tokens} / cache read ${u.cache_read_input_tokens} / cache write ${u.cache_creation_input_tokens} - ${u.turns} turns - list-price est $${(u.est_cost_usd_list || 0).toFixed(4)}` : "no usage yet";
  $("dev-toggle").textContent = s.dev_mode ? "Disable dev mode" : "Enable dev mode";
  $("dev-toggle").hidden = s.role !== "chat";
  const ab = $("sess-agent"); ab.className = "agent " + (s.agent || "claude"); ab.textContent = AGENT_LABEL[s.agent] || "Claude";
  $("sess-status").textContent = statusLabel(s); $("sess-status").className = "status " + s.status;
}
$("dev-toggle").onclick = async () => {
  const s = state.sessions.get(state.current);
  if (!confirm(`${s.dev_mode ? "Disable" : "Enable"} dev mode? The process restarts and resumes on the next message.`)) return;
  try { state.sessions.set(s.id, await api("POST", `/api/sessions/${s.id}/dev-mode`, { enabled: !s.dev_mode })); renderHead(); }
  catch (e) { alert(e.message); }
};
$("stop").onclick = () => api("POST", `/api/sessions/${state.current}/stop`).catch((e) => alert(e.message));

function scrollDown() { const l = $("log"); if (l.scrollHeight - l.scrollTop - l.clientHeight < 200) l.scrollTop = l.scrollHeight; }
function toolBlock(label, obj) {
  const d = el("details", "tool"); d.append(el("summary", null, label), el("pre", null, typeof obj === "string" ? obj : JSON.stringify(obj, null, 2)));
  return d;
}
function isPending(sessionId, requestId) { return state.approvals.some((a) => a.sessionId === sessionId && a.requestId === requestId); }

function renderApproval(sessionId, p, live) {
  const r = p.request || {};
  const card = el("div", "approval"); card.dataset.req = p.request_id;
  card.append(el("div", null, `Permission request: ${r.tool_name}${r.agent_id ? " (subagent)" : ""}`));
  if (r.description) card.append(el("div", "note", r.description));
  card.append(el("pre", null, JSON.stringify(r.input, null, 2)));
  // live events arrive before the 'approvals' list update, so trust them; history uses the pending list
  if (live || isPending(sessionId, p.request_id)) {
    const row = el("div", "row");
    const allow = el("button", "allow", "Allow"), deny = el("button", "deny", "Deny");
    const answer = async (ok) => {
      allow.disabled = deny.disabled = true;
      try { await api("POST", `/api/sessions/${sessionId}/permissions/${encodeURIComponent(p.request_id)}`, { allow: ok }); }
      catch (e) { alert(e.message); allow.disabled = deny.disabled = false; }
    };
    allow.onclick = () => answer(true); deny.onclick = () => answer(false);
    row.append(allow, deny); card.append(row);
  } else card.classList.add("done");
  return card;
}

function renderEvent(e, live) {
  const log = $("log"); const p = JSON.parse(e.payload);
  const sub = e.parent_tool_use_id || e.agent_id ? " [subagent]" : "";
  switch (e.kind) {
    case "user_msg": log.append(el("div", "msg user", p.text)); break;
    case "assistant_msg":
      if (state.streamEl) { state.streamEl.remove(); state.streamEl = null; }
      log.append(el("div", "msg assistant", p.text)); break;
    case "subagent": log.append(el("div", "note", `subagent: ${p.text || p.subtype || ""} ${p.description || ""}`)); break;
    case "tool_use": log.append(toolBlock(`tool call: ${p.name}${sub}`, p.input)); break;
    case "tool_result": log.append(toolBlock(`tool result${p.is_error ? " (error)" : ""}${sub}`, p.content)); break;
    case "approval_req": log.append(renderApproval(e.session_id, p, live)); break;
    case "approval_resp": {
      const card = log.querySelector(`.approval[data-req="${CSS.escape(p.request_id)}"]`);
      if (card) { card.classList.add("done"); const row = card.querySelector(".row"); if (row) row.remove(); }
      log.append(el("div", "note", `${p.behavior === "allow" ? "Allowed" : "Denied"}: ${p.tool_name}`));
      break;
    }
    case "usage": {
      const u = p.usage || {};
      if (p.codex_token_usage) {
        log.append(el("div", "note", `turn done (${p.subtype}) - in ${u.input_tokens ?? 0}, out ${u.output_tokens ?? 0}, cached ${u.cache_read_input_tokens ?? 0}`));
        break;
      }
      log.append(el("div", "note", `turn done (${p.subtype}) - in ${u.input_tokens ?? 0}, out ${u.output_tokens ?? 0}, cache read ${u.cache_read_input_tokens ?? 0}, cache write ${u.cache_creation_input_tokens ?? 0}` +
        (p.permission_denials && p.permission_denials.length ? ` - ${p.permission_denials.length} denied` : "")));
      for (const d of p.permission_denials || []) addDenial(`${d.tool_name} ${JSON.stringify(d.tool_input || {})}`);
      break;
    }
    case "status":
      if (p.init && p.agent === "codex") log.append(el("div", "note", `codex thread ${p.resumed ? "resumed" : "started"} - model ${p.model || "?"} - sandbox ${p.sandbox && p.sandbox.type || JSON.stringify(p.sandbox)} - approvals ${p.approvalPolicy || "?"}`));
      else if (p.init) log.append(el("div", "note", `claude init - model ${p.model} - tools: ${(p.tools || []).join(", ") || "none"} - MCP servers: ${(p.mcp_servers || []).length}`));
      else if (p.lifecycle) log.append(el("div", "note", `${p.lifecycle}${p.reason ? " (" + p.reason + ")" : ""}${p.lifecycle === "waking" && p.context_tokens ? " - context " + p.context_tokens + " tok" : ""}${p.position ? " - position " + p.position : ""}`));
      else if (p.process) log.append(el("div", "note", `process ${p.process}${p.code != null ? " (code " + p.code + ")" : ""}${p.args && p.args.includes("--resume") ? " with --resume" : ""}${p.reason ? " - " + p.reason : ""}`));
      else if (p.thread) log.append(el("div", "note", `codex thread ${p.thread}${p.reason ? " - " + p.reason : ""}`));
      else if (p.appserver) log.append(el("div", "note", `codex app-server ${p.appserver}${p.thread ? " - thread " + p.thread : ""}`));
      else if (p.dev_mode != null) log.append(el("div", "note", `dev mode ${p.dev_mode ? "on" : "off"} - ${p.note}`));
      break;
    case "error": {
      const f = !p.stderr && !p.parse_error && window.MaestroErr && window.MaestroErr.format(p);
      if (f) {
        const d = el("div", "note error", f.line);
        const det = el("details", "err-details"); det.append(el("summary", null, "details"), el("pre", null, f.details));
        d.append(det); log.append(d); break;
      }
      log.append(el("div", "note error", p.stderr || p.parse_error || (p.codex_error && (p.codex_error.message || JSON.stringify(p.codex_error))) || JSON.stringify(p))); break;
    }
    default: break; // rate_limit etc. shown in the top bar only
  }
}
function addDenial(text) {
  $("denials-box").hidden = false;
  $("denials").append(el("li", null, text));
  $("denials-n").textContent = String($("denials").children.length);
}

async function openSession(id) {
  state.current = id; state.lastSeq = 0; state.streamEl = null;
  location.hash = "s=" + id;
  $("log").textContent = ""; $("denials").textContent = ""; $("denials-box").hidden = true; $("denials-n").textContent = "0";
  show("chat"); renderHead();
  const events = await api("GET", `/api/sessions/${id}/events?after=0`);
  for (const e of events) { renderEvent(e); state.lastSeq = e.seq; }
  $("log").scrollTop = $("log").scrollHeight;
}
$("back").onclick = () => { state.current = null; history.replaceState(null, "", "#"); $("title").textContent = "Maestro"; show("home"); renderSessions(); };

$("send-form").onsubmit = async (ev) => {
  ev.preventDefault();
  const text = $("msg").value; if (!text.trim()) return;
  $("msg").value = ""; autosize();
  try { await api("POST", `/api/sessions/${state.current}/messages`, { text }); } catch (e) { alert(e.message); $("msg").value = text; }
};
function autosize() { const t = $("msg"); t.style.height = "auto"; t.style.height = Math.min(t.scrollHeight, window.innerHeight * 0.4) + "px"; }
$("msg").addEventListener("input", autosize);

// ---- live stream ----
function connect() {
  if (state.es) state.es.close();
  const es = new EventSource("/api/stream"); state.es = es;
  es.onopen = () => $("conn").classList.add("on");
  es.onerror = () => $("conn").classList.remove("on"); // EventSource reconnects itself, sending Last-Event-ID
  es.addEventListener("hello", (m) => {
    const d = JSON.parse(m.data); state.approvals = d.approvals; state.quota = d.quota || {};
    renderQuota(); renderAwaiting(); if (!state.current) renderSessions();
  });
  es.addEventListener("event", (m) => {
    const e = JSON.parse(m.data);
    if (e.session_id === state.current && e.seq > state.lastSeq) { renderEvent(e, true); state.lastSeq = e.seq; scrollDown(); }
  });
  es.addEventListener("delta", (m) => {
    const d = JSON.parse(m.data);
    if (d.sessionId !== state.current || d.parentToolUseId) return;
    if (!state.streamEl) { state.streamEl = el("div", "msg assistant streaming", ""); $("log").append(state.streamEl); }
    state.streamEl.textContent += d.text; scrollDown();
  });
  es.addEventListener("session", (m) => {
    const { session } = JSON.parse(m.data);
    const prev = state.sessions.get(session.id) || {};
    // live session rows are raw DB rows; refresh the full view (toolset, parsed usage) via REST
    api("GET", `/api/sessions/${session.id}`).then((s) => { state.sessions.set(s.id, { ...prev, ...s }); if (state.current === s.id) renderHead(); else if (!state.current) renderSessions(); }).catch(() => {});
  });
  es.addEventListener("approvals", (m) => {
    state.approvals = JSON.parse(m.data).approvals; renderAwaiting(); if (!state.current) renderSessions();
    // drop buttons of requests that are no longer pending (answered elsewhere, or process exited)
    for (const card of $("log").querySelectorAll(".approval:not(.done)")) {
      if (!isPending(state.current, card.dataset.req)) { card.classList.add("done"); const row = card.querySelector(".row"); if (row) row.remove(); }
    }
  });
  es.addEventListener("rate_limit", (m) => { const d = JSON.parse(m.data); if (d.agent && d.quota) state.quota[d.agent] = d.quota; renderQuota(); });
}

async function boot() {
  const st = await api("GET", "/api/state");
  state.sessions = new Map(st.sessions.map((s) => [s.id, s]));
  state.approvals = st.approvals; state.quota = st.quota || {};
  try { const c = localStorage.getItem("lastCwd"); if (c && !$("new-cwd").value) $("new-cwd").value = c; } catch {}
  syncNewForm(); renderQuota(); renderAwaiting(); connect();
  const m = /s=([0-9a-f-]{36})/.exec(location.hash);
  if (m && state.sessions.has(m[1])) openSession(m[1]); else { show("home"); renderSessions(); }
}

(async () => {
  const m = /token=([^&]+)/.exec(location.hash);
  if (m) {
    const sm = /s=([0-9a-f-]{36})/.exec(location.hash); // keep a session deep link, drop the token
    history.replaceState(null, "", location.pathname + (sm ? "#s=" + sm[1] : ""));
    await login(decodeURIComponent(m[1])); return;
  }
  boot().catch(() => {});
})();
