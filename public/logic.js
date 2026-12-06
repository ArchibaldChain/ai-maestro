"use strict";
// Pure UI logic without DOM: the sidebar session tree (grouped by project) and Claude's task list tools
// (TodoWrite, TaskCreate/TaskUpdate/TaskList/TaskGet). Classic script in the browser, imported by tests;
// exposes globalThis.MaestroLogic. Every function tolerates unknown shapes.
(function (root) {
  const isObj = (x) => x && typeof x === "object" && !Array.isArray(x);
  const str = (x) => (typeof x === "string" ? x : x == null ? "" : String(x));

  // ---- task lists ----
  const STATUS = { completed: "completed", done: "completed", complete: "completed", in_progress: "in_progress", "in progress": "in_progress",
    active: "in_progress", running: "in_progress", pending: "pending", todo: "pending", deleted: "deleted", cancelled: "deleted" };
  const normStatus = (s) => STATUS[str(s).toLowerCase().trim()] || "pending";

  /** TodoWrite input -> items (empty when the shape is unknown). */
  function fromTodoWrite(input) {
    const todos = isObj(input) && Array.isArray(input.todos) ? input.todos : [];
    return todos.map((t, n) => isObj(t)
      ? { id: str(t.id ?? n + 1), text: str(t.content ?? t.subject ?? t.text ?? t.title), active: str(t.activeForm), status: normStatus(t.status) }
      : { id: String(n + 1), text: str(t), active: "", status: "pending" }).filter((t) => t.text);
  }

  /** Text of a TaskList/TaskGet result -> items. Understands "#1 [pending] subject", "1. [completed] subject", "- [x] subject". */
  function parseList(text) {
    const out = [];
    for (const line of str(text).split("\n")) {
      let m = /^\s*(?:[-*]\s*)?#?(\d+)[.:)]?\s*[\[(]?\s*(pending|in_progress|in progress|completed|deleted)\s*[\])]?\s*[-:]?\s*(.+?)\s*$/i.exec(line);
      if (m) { out.push({ id: m[1], text: m[3], active: "", status: normStatus(m[2]) }); continue; }
      m = /^\s*(?:[-*]\s*)?#?(\d+)[.:)]?\s+(.+?)\s*[\[(]\s*(pending|in_progress|in progress|completed|deleted)\s*[\])]\s*$/i.exec(line);
      if (m) out.push({ id: m[1], text: m[2], active: "", status: normStatus(m[3]) });
    }
    return out;
  }

  const newTasks = () => ({ items: [] });
  const snapshot = (st) => st.items.map((t) => ({ ...t }));

  /**
   * Fold one tool call into the running list. Returns { items, changed } where items is a snapshot to render and
   * changed the id/text of the touched item (or null). `pending` on the result lets the caller fill the id of a
   * TaskCreate later (applyResult).
   */
  function apply(st, name, input) {
    const i = isObj(input) ? input : {};
    const n = str(name);
    if (n === "TodoWrite") {
      const items = fromTodoWrite(i);
      if (isObj(input) && Array.isArray(input.todos)) st.items = items;
      return { items: snapshot(st), changed: null };
    }
    if (n === "TaskCreate") {
      const t = { id: "", text: str(i.subject || i.title || i.description), active: str(i.activeForm), status: "pending" };
      if (t.text) st.items.push(t);
      return { items: snapshot(st), changed: t.text ? t : null, created: t.text ? t : null };
    }
    if (n === "TaskUpdate") {
      const id = str(i.taskId ?? i.id);
      const t = st.items.find((x) => x.id === id);
      if (t) {
        if (i.status != null) t.status = normStatus(i.status);
        if (i.subject) t.text = str(i.subject);
        if (i.activeForm) t.active = str(i.activeForm);
        if (t.status === "deleted") st.items = st.items.filter((x) => x !== t);
      }
      return { items: snapshot(st), changed: t || { id, text: i.subject ? str(i.subject) : "#" + id, status: i.status != null ? normStatus(i.status) : "pending" } };
    }
    return { items: snapshot(st), changed: null };
  }

  /** Result text of a call: TaskCreate carries the new id ("Task #3 created ..."), TaskList/TaskGet carry the whole list. */
  function applyResult(st, name, created, resultText) {
    const n = str(name), text = typeof resultText === "string" ? resultText : JSON.stringify(resultText ?? "");
    if (n === "TaskCreate" && created) {
      const m = /#\s*(\d+)|\bid\W{0,3}(\d+)/i.exec(text);
      created.id = m ? m[1] || m[2] : created.id || "n" + st.items.length;
    } else if (n === "TaskList") {
      const items = parseList(text);
      if (items.length) st.items = items;
    }
    return snapshot(st);
  }

  /** One-line label/desc for a task tool call, or null when `name` is not a task tool. */
  function describeTask(name, input) {
    const i = isObj(input) ? input : {};
    switch (str(name)) {
      case "TodoWrite": { const t = fromTodoWrite(input); const done = t.filter((x) => x.status === "completed").length;
        return { label: "Todos", desc: t.length ? `${done}/${t.length} done` : "update" }; }
      case "TaskCreate": return { label: "New task", desc: str(i.subject || i.title) };
      case "TaskUpdate": return { label: "Update task", desc: `#${str(i.taskId ?? i.id)}${i.status ? " → " + str(i.status).replace("_", " ") : ""}${i.subject ? " " + str(i.subject) : ""}` };
      case "TaskList": return { label: "Tasks", desc: "list" };
      case "TaskGet": return { label: "Task", desc: "#" + str(i.taskId ?? i.id) };
      default: return null;
    }
  }

  // ---- sidebar tree ----
  // waiting = ids with a request the user must decide; pwaiting = ids whose request is only waiting for the parent
  // session (step 2b, may still escalate): those are shown separately and not counted as "needs input".
  const WAIT = (s, waiting, pwaiting) => (waiting && waiting.has(s.id)) || (s.status === "awaiting_input" && !(pwaiting && pwaiting.has(s.id)));
  const PWAIT = (s, waiting, pwaiting) => !!(pwaiting && pwaiting.has(s.id)) && !(waiting && waiting.has(s.id));
  const BUSY = new Set(["running", "waking", "queued"]);
  const byCreated = (a, b) => (a.created_at > b.created_at ? 1 : a.created_at < b.created_at ? -1 : a.id > b.id ? 1 : -1);

  /**
   * Group sessions into projects, each with a forest. A session is a root when it has no parent, the parent is
   * not in the list (archived) or the parent belongs to another project. Cycles cannot hang it (visited set).
   * Returns [{ id, name, count, recent, roots: [node] }] newest project first; node = { s, kids, desc, wait, busy }
   * where wait/busy count descendants (excluding the node itself).
   */
  function buildTree(sessions, waiting, pwaiting) {
    const list = [...sessions];
    const ids = new Map(list.map((s) => [s.id, s]));
    const kidsOf = new Map();
    for (const s of list) {
      const p = s.parent_session_id && ids.get(s.parent_session_id);
      if (p && p.project_id === s.project_id && p.id !== s.id) { if (!kidsOf.has(p.id)) kidsOf.set(p.id, []); kidsOf.get(p.id).push(s); }
    }
    const seen = new Set();
    const mk = (s) => {
      seen.add(s.id);
      const kids = (kidsOf.get(s.id) || []).filter((k) => !seen.has(k.id)).sort(byCreated).map(mk);
      const desc = kids.reduce((n, k) => n + 1 + k.desc, 0);
      const wait = kids.reduce((n, k) => n + (WAIT(k.s, waiting, pwaiting) ? 1 : 0) + k.wait, 0);
      const pwait = kids.reduce((n, k) => n + (PWAIT(k.s, waiting, pwaiting) ? 1 : 0) + k.pwait, 0);
      const busy = kids.reduce((n, k) => n + (BUSY.has(k.s.status) ? 1 : 0) + k.busy, 0);
      const recent = kids.reduce((m, k) => (k.recent > m ? k.recent : m), s.updated_at || "");
      return { s, kids, desc, wait, pwait, busy, recent };
    };
    const isRoot = (s) => { const p = s.parent_session_id && ids.get(s.parent_session_id); return !(p && p.project_id === s.project_id && p.id !== s.id); };
    const roots = list.filter(isRoot).sort((a, b) => (b.updated_at > a.updated_at ? 1 : -1)).map(mk);
    for (const s of list) if (!seen.has(s.id)) roots.push(mk(s)); // cycle members
    const projects = new Map();
    for (const r of roots) {
      const k = r.s.project_id || r.s.project_name || "";
      if (!projects.has(k)) projects.set(k, { id: k, name: r.s.project_name || "(no project)", count: 0, recent: "", wait: 0, pwait: 0, busy: 0, roots: [] });
      const g = projects.get(k);
      g.roots.push(r); g.count += 1 + r.desc; if (r.recent > g.recent) g.recent = r.recent;
      g.wait += (WAIT(r.s, waiting, pwaiting) ? 1 : 0) + r.wait; g.pwait += (PWAIT(r.s, waiting, pwaiting) ? 1 : 0) + r.pwait; g.busy += (BUSY.has(r.s.status) ? 1 : 0) + r.busy;
    }
    const out = [...projects.values()];
    for (const g of out) g.roots.sort((a, b) => (b.recent > a.recent ? 1 : -1));
    return out.sort((a, b) => (b.recent > a.recent ? 1 : -1));
  }

  // ---- archive ----
  // An archived session (archived_at set) leaves the project tree, Recents and Needs input and is listed under "Archived".
  /** { active, archived } split of a session list; tolerates unknown shapes. */
  function partition(sessions) {
    const active = [], archived = [];
    for (const s of Array.isArray(sessions) ? sessions : []) if (isObj(s)) (s.archived_at ? archived : active).push(s);
    return { active, archived };
  }
  /** Project tree of the sessions that are not archived. A child whose parent is archived (unarchived alone) is a root. */
  const activeTree = (sessions, waiting, pwaiting) => buildTree(partition(sessions).active.filter((s) => !isMaestro(s)), waiting, pwaiting);
  /** Project tree of the archived sessions only (an archived parent keeps its archived children nested under it). */
  const archivedTree = (sessions) => buildTree(partition(sessions).archived.filter((s) => !isMaestro(s)), null, null);

  /**
   * Next enabled entry of a popover menu in direction dir (+1 / -1), wrapping around; separators and disabled items are skipped.
   * `from` is the current index (-1 = none). Returns -1 when nothing is selectable.
   */
  function menuStep(items, from, dir) {
    const n = (items || []).length;
    if (!n) return -1;
    let i = from;
    for (let k = 0; k < n; k++) {
      i = i < 0 ? (dir > 0 ? 0 : n - 1) : (i + dir + n) % n;
      const it = items[i];
      if (it && !it.sep && !it.disabled && !it.header) return i;
    }
    return -1;
  }

  // ---- usage-limit hint (design §7.4): only from quota windows the CLIs really reported (0..1 fraction used) ----
  const QWARN = 0.8, QCRIT = 0.95;
  /**
   * The most pressing window at >= 80% (yellow) / >= 95% (red), or null. `dismissed` (object of keys) hides one
   * agent/window/level; reaching a higher level shows it again. Never invents data: no quota -> null.
   */
  function quotaAlert(quota, dismissed) {
    let top = null;
    for (const agent of Object.keys(quota || {})) {
      const q = quota[agent];
      for (const w of (q && Array.isArray(q.windows) ? q.windows : [])) {
        if (typeof w.used !== "number" || !(w.used >= QWARN)) continue;
        const level = w.used >= QCRIT ? "red" : "yellow";
        if (dismissed && dismissed[agent + ":" + w.name + ":" + level]) continue;
        if (!top || w.used > top.used) top = { agent, window: w.name, used: w.used, level, key: agent + ":" + w.name + ":" + level, resetsAt: w.resetsAt == null ? null : w.resetsAt };
      }
    }
    if (!top) return null;
    // suggest the other agent only when it reported its own usage and is not itself near the limit
    const other = Object.keys(quota).find((a) => a !== top.agent);
    const oq = other && quota[other] && Array.isArray(quota[other].windows) ? quota[other].windows : [];
    top.alt = other && oq.length && oq.every((w) => !(w.used >= QWARN)) ? other : null;
    return top;
  }

  // Permission modes (design §6.6, change-log 46): the menu order is Auto, Manual, Accept edits, Plan (numbered 1-4 over the visible entries).
  // Auto needs a parent session that can decide (needsParent), so top-level sessions do not offer it. No bypass / full-access mode exists.
  const MODES = [
    { id: "auto", label: "Auto", desc: "Sub-session requests are reviewed by the parent session; system-level commands still ask you", needsParent: true },
    { id: "manual", label: "Manual", desc: "Ask for every request (credential paths stay denied)" },
    { id: "accept_edits", label: "Accept edits", desc: "File edits inside the project and sandboxed commands run without asking; risky ones ask" },
    { id: "plan", label: "Plan", desc: "CLI plan mode: plan first, no edits (not a security boundary)" },
  ];
  // `default` is the retired name of accept_edits (old rows are migrated; kept so a stale client still shows a label).
  const modeLabel = (id) => (MODES.find((m) => m.id === (id === "default" ? "accept_edits" : id)) || { label: id || "Accept edits" }).label;
  // Auto is offered only to a session with a live parent (chat session or Maestro): `parent` = the parent's session object.
  const canAuto = (s, parent) => !!(s && s.parent_session_id && parent && !parent.archived_at && (parent.role === "chat" || parent.role === "maestro"));
  const modesFor = (s, parent) => MODES.filter((m) => !m.needsParent || canAuto(s, parent));
  // Effort choices for a session / new-session form from the /api/models answer: Claude has one list, Codex lists them per model.
  function effortChoices(list, model) {
    if (!list) return [];
    if (Array.isArray(list.efforts) && list.efforts.length) return list.efforts;
    const ms = list.models || [];
    const m = ms.find((x) => (model ? x.id === model : x.isDefault));
    if (m && m.efforts) return m.efforts;
    return [...new Set(ms.flatMap((x) => x.efforts || []))];
  }

  /** Text of the combined composer chip: "agent · model · Effort" (new form) or "model · Effort" (session, agent omitted). Empty parts are skipped. */
  const capFirst = (x) => (x ? x.charAt(0).toUpperCase() + x.slice(1) : "");
  /** Display name for a model id the CLI reported. Only a mechanical rewrite of Claude ids ("claude-haiku-5-5" -> "Haiku 5.5", "claude-3-5-sonnet-20241022" -> "Sonnet 3.5"); everything else (Codex ids, aliases, unknown shapes) is shown exactly as given. */
  function prettyModel(id) {
    if (!id) return "";
    const fam = (x) => x.charAt(0).toUpperCase() + x.slice(1);
    let m = /^claude-(opus|sonnet|haiku)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(\[[^\]]*\])?$/.exec(id);
    if (m) return `${fam(m[1])} ${m[2]}${m[3] ? "." + m[3] : ""}${m[4] ? " " + m[4] : ""}`;
    m = /^claude-(\d+)(?:-(\d{1,2}))?-(opus|sonnet|haiku)(?:-\d{8})?(\[[^\]]*\])?$/.exec(id);
    if (m) return `${fam(m[3])} ${m[1]}${m[2] ? "." + m[2] : ""}${m[4] ? " " + m[4] : ""}`;
    return id;
  }
  /** Model of a session row for display: what the CLI really ran (resolved_model), else the requested one, else "" (= unknown default). */
  const sessionModelId = (s) => (s && (s.resolved_model || s.model)) || "";
  const sessionModelName = (s) => prettyModel(sessionModelId(s));
  /** Model line for the side panel / tooltips: exact id, plus the requested value when it differs ("claude-haiku-5-5 (requested: haiku)"). */
  function sessionModelText(s) {
    if (!s) return "default";
    if (!s.resolved_model) return s.model || "default";
    return s.model && s.model !== s.resolved_model ? `${s.resolved_model} (requested: ${s.model})` : s.resolved_model;
  }
  // Which big mark the new-session hero shows: Codex has its own, everything else the Claude-style asterisk.
  const heroMark = (agent) => (agent === "codex" ? "codex" : "spark");
  const modelEffortLabel = (parts) => [parts.agent, parts.model || "Default", capFirst(parts.effort)].filter(Boolean).join(" \u00b7 ");

  // ---- context ring (composer): tokens of the last turn's prompt vs the model's context window, both as reported by the CLI ----
  const CTX_WARN = 0.8, CTX_CRIT = 0.95;
  const num = (x) => (typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : null);
  /**
   * { tokens, window, frac, pct, level } for the ring. frac (0..1, clamped) / pct are null unless BOTH numbers are known
   * (a missing window is never guessed); level is "ok" | "warn" (>= 80%) | "bad" (>= 95%) | "none" (no fraction).
   */
  function ctxRing(tokens, window) {
    const t = num(tokens), w = num(window);
    if (t == null || !w) return { tokens: t, window: w || null, frac: null, pct: null, level: "none" };
    const r = t / w;
    return { tokens: t, window: w, frac: Math.min(1, r), pct: Math.round(r * 100), level: r >= CTX_CRIT ? "bad" : r >= CTX_WARN ? "warn" : "ok" };
  }
  /** Tooltip text: "15,532 / 200,000 tokens (8%)"; without a window only the token count; without tokens a short note. `locale` is for tests. */
  function ctxText(tokens, window, locale) {
    const c = ctxRing(tokens, window), f = (n) => n.toLocaleString(locale);
    if (c.tokens == null) return "Context size not reported yet";
    if (c.frac == null) return `${f(c.tokens)} tokens in context (context window size not reported)`;
    const pct = c.tokens > 0 && c.pct === 0 ? "<1%" : c.pct + "%";
    return `${f(c.tokens)} / ${f(c.window)} tokens (${pct})`;
  }

  // ---- right panel: context headline / segments / legend, sub-session summary (only data the CLI or the daemon really reported) ----
  /** 278400 -> "278.4K", 1000000 -> "1M", 39 -> "39", 15282 -> "15.3K". */
  function fmtTok(n) {
    const x = num(n);
    if (x == null) return "-";
    if (x < 1000) return String(Math.round(x));
    const t = (v) => String(Math.round(v * 10) / 10);
    return x < 1e6 ? t(x / 1000) + "K" : t(x / 1e6) + "M";
  }
  /** "28% used" / "<1% used"; null when the window is unknown (never guessed). */
  function ctxPercentText(tokens, window) {
    const c = ctxRing(tokens, window);
    if (c.frac == null) return null;
    return (c.tokens > 0 && c.pct === 0 ? "<1" : String(c.pct)) + "% used";
  }
  /** "15.3K / 258.4K"; only the token count when the window is unknown; "-" when nothing is reported. */
  const ctxRatioText = (tokens, window) => (num(tokens) == null ? "-" : num(window) ? `${fmtTok(tokens)} / ${fmtTok(window)}` : fmtTok(tokens));
  const CAT_CLASS = { system_prompt: "c-sys", system_tools: "c-tools", mcp_tools: "c-mcp", messages: "c-msg", skills: "c-skill", memory_files: "c-mem", custom_agents: "c-agent" };
  /**
   * Bar segments + legend rows from the CLI's own breakdown ({categories:[{id,name,tokens,kind}], max}). `breakdown` null (Codex, or no turn
   * yet) -> one "Used" segment from the token count and no legend: categories are never invented. Fractions are of the window (the
   * breakdown's own max when it has one). Free space is the CLI's category, or the remainder when it did not send one.
   */
  function ctxBreakdown(tokens, window, breakdown) {
    const w = num(breakdown && breakdown.max) || num(window) || null;
    const cats = breakdown && Array.isArray(breakdown.categories) ? breakdown.categories.filter((c) => isObj(c) && num(c.tokens) != null && c.tokens > 0) : [];
    const frac = (t) => (w ? Math.min(1, t / w) : null);
    if (!cats.length) {
      const t = num(tokens);
      return { window: w, segments: t != null && w && t > 0 ? [{ id: "used", name: "Used", tokens: t, frac: frac(t), cls: "c-msg", kind: "used" }] : [], legend: [], detailed: false };
    }
    const pct = (t) => (w ? (t / w * 100).toFixed(1) + "%" : "");
    const rows = cats.map((c) => ({ id: str(c.id), name: str(c.name || c.id), tokens: c.tokens, tokensText: fmtTok(c.tokens), frac: frac(c.tokens), pctText: pct(c.tokens),
      kind: str(c.kind) || "used", cls: c.kind === "buffer" ? "c-buf" : c.kind === "free" ? "c-free" : CAT_CLASS[c.id] || "c-other" }));
    return { window: w, segments: rows.filter((r) => r.kind !== "free"), legend: rows, detailed: true };
  }
  const RUNNING = new Set(["running", "waking", "queued", "awaiting_input"]);
  /** Dot colour class of a session status for the Sub-sessions list. */
  const statusDot = (s) => (!isObj(s) ? "idle" : s.status === "error" || (isObj(s.report) && s.report.status === "failed") ? "bad" : s.status === "awaiting_input" ? "wait" : RUNNING.has(s.status) ? "run" : "ok");
  /** Direct children of a session: { running: [s], finished: n, failed: n, all: [s] } (oldest first). Archived children are not counted. */
  function childSummary(sessions, parentId) {
    const all = (Array.isArray(sessions) ? sessions : []).filter((s) => isObj(s) && s.parent_session_id === parentId && !s.archived_at)
      .sort((a, b) => (str(a.created_at) > str(b.created_at) ? 1 : str(a.created_at) < str(b.created_at) ? -1 : 0));
    const running = all.filter((s) => RUNNING.has(s.status));
    const failed = all.filter((s) => statusDot(s) === "bad").length;
    const archived = (Array.isArray(sessions) ? sessions : []).filter((s) => isObj(s) && s.parent_session_id === parentId && s.archived_at).length;
    return { running, finished: all.length - running.length - failed, failed, all, archived };
  }
  /** "Archived by you" / "Archived by <session>" from the session's archived_by (server: the archive event), else just "Archived". */
  const archivedByText = (s) => (!isObj(s) || !s.archived_by ? "Archived" : s.archived_by === "user" ? "Archived by you" : `Archived by ${s.archived_by}`);
  /** The hidden Maestro coordinator session (its helper project "_maestro" is never a sidebar group). */
  const isMaestro = (s) => isObj(s) && (s.role === "maestro" || s.project_name === "_maestro");

  /**
   * The one-line notice under the composer, or null (= no row). Only states the user must notice: waking, queued, error, awaiting input.
   * Idle / dormant / running (the send button is a stop button then) / archived (own banner) show nothing. level: "info" | "warn" | "bad".
   */
  function sessionNotice(s, o) {
    if (!isObj(s)) return null;
    const opt = o || {};
    switch (s.status) {
      case "waking": return { text: "Waking\u2026", level: "info" };
      case "queued": return { text: opt.queuePosition ? `Queued #${opt.queuePosition}` : "Queued", level: "info" };
      case "error": return { text: "Error", level: "bad" };
      case "awaiting_input": return opt.waitingForParent ? { text: "Waiting for parent", level: "info" } : { text: "Needs input", level: "warn" };
      default: return null;
    }
  }

  // ---- image attachments (composer): which files are accepted, when and how to downscale / re-encode before upload ----
  // The server re-checks everything (magic bytes, 8 MB per image, 5 per message, 20 MB per message, 8000 px); these numbers only keep
  // phone photos small. Pure functions: the DOM / canvas part lives in app.js.
  const IMG = { types: ["image/png", "image/jpeg", "image/webp", "image/gif"], maxImages: 5, maxSide: 2000, targetBytes: 3 * 1024 * 1024, hardBytes: 8 * 1024 * 1024 };
  /** "ok" (try it), "svg" (refused: scripts), "other" (not an image). A file without a type is tried: the decoder decides. */
  function classifyImage(f) {
    const type = str(f && f.type).toLowerCase(), name = str(f && f.name).toLowerCase();
    if (type === "image/svg+xml" || (!type && /\.svgz?$/.test(name))) return "svg";
    if (type.startsWith("image/") || !type) return "ok";
    return "other";
  }
  /** Image files out of a clipboard / drop item list ([{kind, type, getAsFile}] or File[]), in order. */
  function imageFiles(items) {
    const out = [];
    for (const it of Array.from(items || [])) {
      const f = it && typeof it.getAsFile === "function" ? (it.kind === "file" ? it.getAsFile() : null) : it;
      if (f && classifyImage(f) !== "other") out.push(f);
    }
    return out;
  }
  /** How many of `n` new images fit next to `have` already attached ones. */
  const imageRoom = (have, n) => Math.max(0, Math.min(n, IMG.maxImages - have));
  /**
   * What to do with a decoded image { type, size, width, height }: keep the original bytes, or re-encode at `width` x `height`
   * trying `steps` in order until one is below the target (the last one is used regardless). PNG first only when it helps
   * (downscaling, or a type change); photos and big PNGs go straight to JPEG.
   */
  function planImage(f) {
    const type = str(f.type).toLowerCase(), w = f.width, h = f.height, longest = Math.max(w, h);
    const scale = longest > IMG.maxSide ? IMG.maxSide / longest : 1;
    const allowed = IMG.types.includes(type);
    const reencode = !allowed || scale < 1 || f.size > IMG.targetBytes;
    const width = Math.max(1, Math.round(w * scale)), height = Math.max(1, Math.round(h * scale));
    const jpegs = [0.9, 0.8, 0.7, 0.55].map((quality) => ({ type: "image/jpeg", quality }));
    const pngFirst = type !== "image/jpeg" && (scale < 1 || !allowed) && !(f.size > IMG.targetBytes && scale === 1);
    return { reencode, width, height, steps: !reencode ? [] : pngFirst ? [{ type: "image/png" }, ...jpegs] : jpegs };
  }
  const fmtBytes = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + " MB" : n >= 1024 ? Math.round(n / 1024) + " KB" : n + " B");


  // ---- in-app inbox (design §8.6): items are rows of GET /api/inbox { id, created_at, kind, session_id, session_name, project, agent, summary,
  // risk, category, request_id, status: open|resolved|info, resolved_at, read_at, count }, newest first ----
  const INBOX_KINDS = [
    { id: "approvals", label: "Approvals", icon: "shield" },
    { id: "questions", label: "Questions", icon: "info" },
    { id: "finished", label: "Finished", icon: "check" },
    { id: "failed", label: "Failed", icon: "bolt" },
    { id: "quota", label: "Usage", icon: "bell" },
  ];
  const inboxKind = (k) => INBOX_KINDS.find((x) => x.id === k) || { id: str(k), label: str(k) || "Other", icon: "bell" };
  /** Approvals and questions that still wait for the user. */
  const inboxNeedsYou = (it) => !!it && it.status === "open" && (it.kind === "approvals" || it.kind === "questions");
  /** Unread = not read and not resolved (open or informational). */
  const inboxUnread = (it) => !!it && !it.read_at && it.status !== "resolved";
  /** Sidebar badge: unread open + unread informational. */
  const inboxBadge = (items) => (Array.isArray(items) ? items.filter(inboxUnread).length : 0);
  /**
   * Browser tab count: sessions waiting for an approval/answer are already in `approvalsWaiting` (state.approvals, the same requests
   * as the open inbox items); on top come unread failed/blocked/errored items, which also need the user.
   */
  const inboxTitleCount = (approvalsWaiting, items) => Math.max(0, approvalsWaiting | 0) + (Array.isArray(items) ? items.filter((i) => i.kind === "failed" && inboxUnread(i)).length : 0);
  /** { needs, recent }: "Needs you" (open approvals/questions) first, everything else as recent activity; both newest first. `kinds` = set/array of kind ids to keep (empty = all). */
  function inboxGroups(items, kinds) {
    const want = kinds && (kinds.size != null ? kinds.size : kinds.length) ? new Set(kinds) : null;
    const list = (Array.isArray(items) ? items : []).filter((i) => !want || want.has(i.kind)).sort((a, b) => b.id - a.id);
    return { needs: list.filter(inboxNeedsYou), recent: list.filter((i) => !inboxNeedsYou(i)) };
  }
  /** Apply one SSE "inbox" message ({ type, items, removed, sessions }) to the item list; returns a new array, newest first. */
  function inboxApply(items, msg) {
    let out = Array.isArray(items) ? items.slice() : [];
    if (!msg) return out;
    const up = new Map((msg.items || []).map((i) => [i.id, i]));
    if (up.size) {
      out = out.map((i) => (up.has(i.id) ? up.get(i.id) : i));
      const have = new Set(out.map((i) => i.id));
      for (const [id, i] of up) if (!have.has(id)) out.push(i);
    }
    if (msg.removed && msg.removed.length) { const rm = new Set(msg.removed); out = out.filter((i) => !rm.has(i.id)); }
    if (msg.sessions && msg.sessions.length) { const rs = new Set(msg.sessions); out = out.filter((i) => !rs.has(i.session_id)); }
    return out.sort((a, b) => b.id - a.id);
  }
  // ---- requests from sub-sessions (design §9 "From sub-sessions" dock) ----
  // approvals = state.approvals (PendingApproval rows: sessionId, requestId, ts, question?, routing?, policy?). Pure: no DOM, no clock unless passed.
  /** Descendants of rootId (any depth, oldest first per level). Archived sessions and everything below them are skipped; cycles cannot hang it. */
  function descendantsOf(sessions, rootId) {
    const list = (Array.isArray(sessions) ? sessions : []).filter((s) => isObj(s) && !s.archived_at);
    const by = new Map(list.map((s) => [s.id, s]));
    const kids = new Map();
    for (const s of list) if (s.parent_session_id) { if (!kids.has(s.parent_session_id)) kids.set(s.parent_session_id, []); kids.get(s.parent_session_id).push(s); }
    const out = [], seen = new Set([rootId]);
    let level = [{ id: rootId, depth: 0 }];
    while (level.length) {
      const next = [];
      for (const { id, depth } of level) {
        for (const k of (kids.get(id) || []).sort(byCreated)) {
          if (seen.has(k.id)) continue;
          seen.add(k.id); out.push({ s: k, depth: depth + 1, via: depth >= 1 && by.get(id) ? by.get(id).name : null }); next.push({ id: k.id, depth: depth + 1 });
        }
      }
      level = next;
    }
    return out;
  }
  const waitingForParent = (a) => !!(a && a.routing && a.routing.state === "waiting");
  /**
   * Pending requests (approvals and ask_user questions) of every descendant of rootId, oldest first (ts, then ids).
   * Own requests of rootId are not included (they are cards in its transcript). Row: { key, sessionId, requestId, approval, session, depth, via,
   * question, risk, waitingParent }. Requests of archived or unknown sessions are skipped.
   */
  function subRequests(sessions, approvals, rootId) {
    const d = new Map(descendantsOf(sessions, rootId).map((x) => [x.s.id, x]));
    const out = [];
    for (const a of Array.isArray(approvals) ? approvals : []) {
      const x = isObj(a) && d.get(a.sessionId);
      if (!x) continue;
      out.push({ key: a.sessionId + "/" + a.requestId, sessionId: a.sessionId, requestId: a.requestId, approval: a, session: x.s, depth: x.depth, via: x.via,
        question: !!a.question, risk: (a.policy && a.policy.risk) || null, waitingParent: waitingForParent(a) });
    }
    return out.sort((p, q) => (str(p.approval.ts) > str(q.approval.ts) ? 1 : str(p.approval.ts) < str(q.approval.ts) ? -1 : p.key > q.key ? 1 : p.key < q.key ? -1 : 0));
  }
  /** Which requests the dock lists: the oldest `max` (default 5), or all when `expanded`. */
  function dockWindow(reqs, max, expanded) {
    const list = Array.isArray(reqs) ? reqs : [], n = max == null ? 5 : max;
    const shown = expanded || list.length <= n ? list : list.slice(0, n);
    return { shown, hidden: list.length - shown.length, total: list.length };
  }
  /** Counts: needs = waiting for the user, parent = only waiting for the parent session (may still escalate), high = high-risk ones for the user. */
  function dockCounts(reqs) {
    const list = Array.isArray(reqs) ? reqs : [];
    const parent = list.filter((r) => r.waitingParent).length;
    return { total: list.length, needs: list.length - parent, parent, high: list.filter((r) => !r.waitingParent && r.risk === "high").length };
  }
  /** Bar text: "3 requests from sub-sessions" (+ " · 1 waiting for parent"). */
  function dockSummary(reqs) {
    const c = dockCounts(reqs);
    return `${c.total} request${c.total === 1 ? "" : "s"} from sub-sessions` + (c.parent ? ` \u00b7 ${c.parent} waiting for parent` : "");
  }
  /** Seconds until the routed request's parent window ends (0 when over or unknown). */
  function routeLeft(routing, nowMs) {
    const t = routing ? Date.parse(str(routing.deadline)) : NaN;
    return Number.isFinite(t) ? Math.max(0, Math.ceil((t - (nowMs == null ? Date.now() : nowMs)) / 1000)) : 0;
  }
  /** Muted line of a request routed to the parent. `pageId` = the session whose page shows it ("this session" when it is the parent). */
  function routeLine(routing, pageId, nowMs) {
    if (!routing) return "";
    const self = !!routing.parentId && routing.parentId === pageId, name = str(routing.parentName) || "the parent session";
    if (routing.state === "waiting") return `Waiting for ${self ? "this session" : name}\u2019s decision (${routeLeft(routing, nowMs)}s left) \u2013 you can decide now`;
    return `${self ? "This session" : name} did not answer${routing.reason ? " (" + routing.reason + ")" : ""}: your decision is needed`;
  }
  /** Origin of a request for its header: { name, agent, label } where label is role / interactive / branch ("worker", "reviewer \u00b7 fix-x"). */
  function requestOrigin(s) {
    const o = isObj(s) ? s : {};
    const wr = o.worker_role || (isObj(o.toolset) && o.toolset.worker_role) || "worker";
    const parts = o.role === "worker" ? [wr, o.interactive ? "interactive" : "", str(o.branch).replace(/^maestro\//, "")] : [o.role === "maestro" ? "maestro" : "chat"];
    return { name: str(o.name), agent: o.agent === "codex" ? "codex" : "claude", label: parts.filter(Boolean).join(" \u00b7 ") };
  }
  /** Reference line inserted into a parent's composer by "Ask <parent>": `Re: <child> request <short id> — `; without a request id just `Re: <child> — `. Names are single-line already; control characters are dropped anyway. */
  function askRef(name, requestId) {
    const clean = (v) => str(v).replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
    const rid = clean(requestId).replace(/^q-/, "").slice(0, 8);
    return `Re: ${clean(name)}${rid ? ` request ${rid}` : ""} \u2014 `;
  }
  /** Composer text after "Ask <parent>": an existing draft is kept, the reference goes on a new line after it (a repeated reference is not added twice). */
  function withAskRef(draft, ref) {
    const d = str(draft);
    if (!d.trim()) return ref;
    if (d.includes(ref.trim())) return d;
    return d.replace(/\s+$/, "") + "\n" + ref;
  }
  /** Nearest ancestor of `id` that is still listed and not archived (null for a root). */
  function nearestAncestor(sessions, id) {
    const by = new Map((Array.isArray(sessions) ? sessions : []).filter(isObj).map((s) => [s.id, s]));
    const seen = new Set([id]);
    let cur = by.get(id);
    while (cur && cur.parent_session_id && !seen.has(cur.parent_session_id)) {
      seen.add(cur.parent_session_id);
      cur = by.get(cur.parent_session_id);
      if (cur && !cur.archived_at) return cur;
    }
    return null;
  }
  /** Page that shows an open inbox item: the nearest ancestor's (its dock holds the card) for an open request of a sub-session, else the item's own session. */
  function inboxPage(sessions, it) {
    if (!isObj(it) || !it.session_id) return null;
    const open = it.status === "open" && it.request_id && (it.kind === "approvals" || it.kind === "questions");
    const anc = open ? nearestAncestor(sessions, it.session_id) : null;
    return { page: anc ? anc.id : it.session_id, owner: it.session_id, inDock: !!anc };
  }
  /** Number of requests that wait for the user (each pending request once; routed-to-parent ones do not count). Basis of the tab title and the "Needs input" badge. */
  function needsCount(approvals) {
    const seen = new Set();
    for (const a of Array.isArray(approvals) ? approvals : []) if (isObj(a) && !waitingForParent(a)) seen.add(a.sessionId + "/" + a.requestId);
    return seen.size;
  }

  /** The browser notification (Web Notification API) is for things that need the user: approvals, questions and failures. */
  const inboxWantsPopup = (it) => !!it && (it.kind === "approvals" || it.kind === "questions" || it.kind === "failed");
  /** Compact "Needs you" list for the home page overview. */
  const inboxOverview = (items, max) => inboxGroups(items).needs.slice(0, max == null ? 5 : max);
  /** "now", "5m", "3h", "2d", else a short date. */
  function relTime(iso, nowMs) {
    const t = Date.parse(str(iso));
    if (!Number.isFinite(t)) return "";
    const d = Math.max(0, ((nowMs == null ? Date.now() : nowMs) - t) / 1000);
    if (d < 45) return "now";
    if (d < 3600) return Math.round(d / 60) + "m";
    if (d < 86400) return Math.round(d / 3600) + "h";
    if (d < 7 * 86400) return Math.round(d / 86400) + "d";
    return new Date(t).toISOString().slice(0, 10);
  }

  // ---- voice input (Web Speech API): text merging and restart guard; the recogniser itself lives in app.js ----
  const VOICE_LANGS = [{ id: "zh-CN", label: "中文" }, { id: "en-US", label: "English" }];
  /** Remembered choice, else the browser language (zh* / en*), else Chinese. */
  function voiceLang(saved, browser) {
    if (VOICE_LANGS.some((l) => l.id === saved)) return saved;
    return /^en\b/i.test(str(browser)) ? "en-US" : "zh-CN";
  }
  const CJK = /[⺀-鿿豈-﫿︰-﹏＀-￯]/;
  /** Concatenate two pieces of dictated / typed text: a space between Latin words, none next to Chinese text or full-width punctuation. */
  function voiceJoin(a, b) {
    a = str(a); b = str(b);
    if (!a || !b) return a + b;
    const x = a[a.length - 1], y = b[0];
    const tight = /\s/.test(x) || /\s/.test(y) || CJK.test(x) || CJK.test(y) || /[([{<"'`@#\/\\_-]/.test(x) || /[.,;:!?)\]}>%\/\\_-]/.test(y);
    return a + (tight ? "" : " ") + b;
  }
  const voiceKey = (t) => t.toLowerCase().replace(/[\s.,!?;:、。，！？；：]+/g, "");
  /**
   * Transcripts of one recogniser's result list -> pieces. Android Chrome in continuous mode repeats finals and makes them cumulative
   * ("open", "open the", "open the file"); there (`cumulative`) a result that repeats or extends the previous piece replaces it.
   */
  function voiceSegments(results, cumulative) {
    const out = [];
    for (const r of Array.isArray(results) ? results : []) {
      const t = str(r).trim();
      if (!t) continue;
      const prev = out.length ? voiceKey(out[out.length - 1]) : "";
      if (cumulative && prev && voiceKey(t).startsWith(prev)) out[out.length - 1] = t; else out.push(t);
    }
    return out;
  }
  /**
   * Dictation state: the textarea is `before` + dictated + `after`. `heard` are the pieces written so far by the current recogniser,
   * `skip` the ones that already belong to the user's text (they edited or moved the cursor), so they are never written twice.
   */
  function voiceBegin(value, caret) {
    const v = str(value), c = Number.isInteger(caret) && caret >= 0 && caret <= v.length ? caret : v.length;
    return { before: v.slice(0, c), after: v.slice(c), value: v, caret: c, heard: [], skip: [] };
  }
  /** The user changed the text or moved the cursor: what is there stays theirs, later words go in at the new cursor. */
  function voiceRebase(st, value, caret) { return { ...voiceBegin(value, caret), heard: st.heard, skip: st.heard }; }
  /** New pieces from the recogniser -> state with the new textarea `value` and `caret`. */
  function voiceHear(st, segments) {
    let said = "";
    (Array.isArray(segments) ? segments : []).forEach((t, i) => {
      let part = str(t);
      const old = st.skip[i];
      // a piece the user already has: only what was spoken after it is new (a mere revision of it is dropped)
      if (old != null) part = part.toLowerCase().startsWith(old.toLowerCase()) ? part.slice(old.length).trim() : "";
      said = voiceJoin(said, part);
    });
    if (!said) return { ...st, heard: segments, value: st.before + st.after, caret: st.before.length };
    const head = voiceJoin(st.before, said);
    return { ...st, heard: segments, value: voiceJoin(head, st.after), caret: head.length };
  }
  /**
   * The recogniser ended by itself while the user still wants to listen. `g` counts consecutive cycles without speech (`empty`) and
   * consecutive immediate deaths (`quick`); `restart` is false once either shows a loop or a long silence.
   */
  function voiceRestart(g, cycle) {
    const heard = !!(cycle && cycle.heard);
    const empty = heard ? 0 : ((g && g.empty) || 0) + 1;
    const quick = !heard && cycle && cycle.ms < 1500 ? ((g && g.quick) || 0) + 1 : 0;
    return { empty, quick, restart: empty < 6 && quick < 3 };
  }
  /** Readable text for a SpeechRecognitionErrorEvent.error code ("" = nothing to report). */
  function voiceError(code, lang) {
    const name = (VOICE_LANGS.find((l) => l.id === lang) || {}).label || str(lang);
    switch (code) {
      case "not-allowed": case "service-not-allowed": return "Microphone permission denied. Allow it in the browser’s site settings, then try again.";
      case "audio-capture": return "No microphone found.";
      case "network": return "Network error: speech recognition could not be reached.";
      case "language-not-supported": return `${name} is not supported for voice input in this browser.`;
      case "no-speech": case "aborted": return "";
      default: return `Voice input failed${code ? ` (${str(code)})` : ""}.`;
    }
  }

  root.MaestroLogic = { VOICE_LANGS, voiceLang, voiceJoin, voiceSegments, voiceBegin, voiceRebase, voiceHear, voiceRestart, voiceError, heroMark, IMG, classifyImage, imageFiles, imageRoom, planImage, fmtBytes, MODES, modeLabel, canAuto, modesFor, effortChoices, modelEffortLabel, ctxRing, ctxText, fmtTok, ctxPercentText, ctxRatioText, ctxBreakdown, statusDot, childSummary, archivedByText, isMaestro, sessionNotice, CTX_WARN, CTX_CRIT, prettyModel, sessionModelId, sessionModelName, sessionModelText, capFirst, quotaAlert, QWARN, QCRIT, normStatus, fromTodoWrite, parseList, newTasks, apply, applyResult, describeTask, buildTree, partition, activeTree, archivedTree, menuStep, INBOX_KINDS, inboxKind, inboxNeedsYou, inboxUnread, inboxBadge, inboxTitleCount, inboxGroups, inboxApply, inboxWantsPopup, inboxOverview, relTime, descendantsOf, subRequests, dockWindow, dockCounts, dockSummary, routeLeft, routeLine, requestOrigin, askRef, withAskRef, nearestAncestor, inboxPage, needsCount };
})(globalThis);
