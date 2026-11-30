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
  const activeTree = (sessions, waiting, pwaiting) => buildTree(partition(sessions).active, waiting, pwaiting);
  /** Project tree of the archived sessions only (an archived parent keeps its archived children nested under it). */
  const archivedTree = (sessions) => buildTree(partition(sessions).archived, null, null);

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

  // Permission modes (design §6.6). `auto` needs a chat parent, so only worker sessions offer it. No bypass / full-access mode exists.
  const MODES = [
    { id: "manual", label: "Manual", desc: "Ask for every request (credential paths stay denied)" },
    { id: "default", label: "Default", desc: "Maestro policy: safe reads and worktree edits run, risky ones ask" },
    { id: "auto", label: "Auto", desc: "Default, and the parent session decides medium-risk requests", workerOnly: true },
    { id: "accept_edits", label: "Accept edits", desc: "Default, and edits inside the worktree never ask" },
    { id: "plan", label: "Plan", desc: "CLI plan mode: plan first, no edits (not a security boundary)" },
  ];
  const modeLabel = (id) => (MODES.find((m) => m.id === id) || { label: id || "Default" }).label;
  const modesFor = (s) => MODES.filter((m) => !m.workerOnly || (s && s.role === "worker"));
  // Effort choices for a session / new-session form from the /api/models answer: Claude has one list, Codex lists them per model.
  function effortChoices(list, model) {
    if (!list) return [];
    if (Array.isArray(list.efforts) && list.efforts.length) return list.efforts;
    const ms = list.models || [];
    const m = ms.find((x) => (model ? x.id === model : x.isDefault));
    if (m && m.efforts) return m.efforts;
    return [...new Set(ms.flatMap((x) => x.efforts || []))];
  }

  root.MaestroLogic = { MODES, modeLabel, modesFor, effortChoices, quotaAlert, QWARN, QCRIT, normStatus, fromTodoWrite, parseList, newTasks, apply, applyResult, describeTask, buildTree, partition, activeTree, archivedTree, menuStep };
})(globalThis);
