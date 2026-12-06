"use strict";
// Maestro web client: REST for actions, one SSE stream for live events. Plain JS, no framework, no build step.
// One file on purpose: the daemon serves a fixed set of static paths (src/server.ts STATIC).
// Sections: 1. DOM helpers + icons  2. Markdown  3. Conversation view  4. App (layout, sidebar session tree, new session, chat, stream)
(() => {
// ==== 1. DOM helpers + icons ====
// Small DOM helpers and inline SVG icons (trusted constants only; no untrusted text goes through innerHTML here).
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};

const P = {
  plus: '<path d="M12 5v14M5 12h14"/>',
  mic: '<rect x="9" y="3.5" width="6" height="11" rx="3"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/>',
  sidebar: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M9.5 4.5v15"/>',
  panel: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M14.5 4.5v15"/>',
  menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
  chevDown: '<path d="m7 10 5 5 5-5"/>',
  chevRight: '<path d="m10 7 5 5-5 5"/>',
  arrowUp: '<path d="M12 19V5M6 11l6-6 6 6"/>',
  stop: '<rect x="7" y="7" width="10" height="10" rx="1.5" fill="currentColor" stroke="none"/>',
  folder: '<path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/>',
  more: '<circle cx="6" cy="12" r="1.3" fill="currentColor"/><circle cx="12" cy="12" r="1.3" fill="currentColor"/><circle cx="18" cy="12" r="1.3" fill="currentColor"/>',
  x: '<path d="M6 6l12 12M18 6 6 18"/>',
  copy: '<rect x="8.5" y="8.5" width="11" height="11" rx="2"/><path d="M15.5 8.5v-2a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  terminal: '<path d="m6 8 4 4-4 4M12.5 16H18"/>',
  file: '<path d="M7 3.5h7l4 4v13H7z"/><path d="M14 3.5v4h4"/>',
  tool: '<path d="M14.5 6.5a4 4 0 0 0-5.3 5.3L4.5 16.5l3 3 4.7-4.7a4 4 0 0 0 5.3-5.3l-2.5 2.5-2.5-.5-.5-2.5z"/>',
  bolt: '<path d="M13 3 5 14h6l-1 7 8-11h-6z"/>',
  info: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5M12 8h.01"/>',
  shield: '<path d="M12 3.5 5 6.5v5c0 4.2 3 7.6 7 9 4-1.4 7-4.8 7-9v-5z"/>',
  // Codex mark: cloud outline with a ">_" prompt (hand-drawn after OpenAI's artwork supplied by the user; same as brand/codex-mark.svg)
  codex: '<path d="M4.7 14C2.2 12 2.5 8 6.8 6.5C8 2.5 12.5 2.5 14.2 4.8C18 4 20 6.5 20 10.7C22.5 12.5 21 15.5 17.7 17.3C17 20.5 14 22.5 10.3 19.8C7 20.5 4.3 19 4.7 14Z"/><path d="m7.8 9.3 1.8 3-1.8 2.9M12.7 14.9h4"/>',
  bell: '<path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 1.5h-15z"/><path d="M10 20.5a2 2 0 0 0 4 0"/>',
  spark: '<path d="M12 2.5v19M2.5 12h19M5.3 5.3l13.4 13.4M18.7 5.3 5.3 18.7"/>',
  up: '<path d="M12 19V5M6 11l6-6 6 6"/>',
  branch: '<circle cx="7" cy="6" r="2"/><circle cx="7" cy="18" r="2"/><circle cx="17" cy="8" r="2"/><path d="M7 8v8M17 10c0 4-4 4-8 6"/>',
  corner: '<path d="M9 5v8a3 3 0 0 0 3 3h7M15 12l4 4-4 4"/>',
};

function icon(name, cls) {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", "0 0 24 24");
  s.setAttribute("aria-hidden", "true");
  s.setAttribute("class", "ic" + (cls ? " " + cls : ""));
  s.innerHTML = P[name] || "";
  return s;
}

/** Replace every <i data-icon="name"></i> placeholder in the static markup with its SVG. */
function hydrateIcons(root = document) {
  for (const i of root.querySelectorAll("i[data-icon]")) i.replaceWith(icon(i.dataset.icon, i.className || ""));
}

/** Copy text; falls back to execCommand where navigator.clipboard is unavailable (plain http over Tailscale). */
async function copyText(text) {
  try { if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; } } catch {}
  const ta = el("textarea"); ta.value = text; ta.setAttribute("readonly", "");
  ta.className = "offscreen"; document.body.append(ta); ta.select();
  let ok = false; try { ok = document.execCommand("copy"); } catch {}
  ta.remove(); return ok;
}

const isTouch = () => window.matchMedia("(pointer: coarse)").matches;
const isNarrow = () => window.matchMedia("(max-width: 800px)").matches;

// ==== 2. Markdown ====
// Minimal, safe Markdown -> HTML. Every piece of source text is HTML-escaped before it reaches the output;
// the only markup emitted is the fixed set of tags below. Links are limited to http(s)/mailto.
// Supports: fenced code, headings, hr, blockquote, nested lists, GFM tables, paragraphs,
// inline code, bold, italic, strikethrough, links, bare URLs.

const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ESC[c]);

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/;
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
const HR = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^ {0,3}>\s?/;
const LIST = /^(\s*)([-*+]|\d{1,9}[.)])\s+/;
const TABLE_SEP = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/;

const indentOf = (l) => /^\s*/.exec(l)[0].replace(/\t/g, "    ").length;
const startsBlock = (l) => FENCE.test(l) || HEADING.test(l) || HR.test(l) || QUOTE.test(l) || LIST.test(l);

function inline(src) {
  const slots = [];
  const hold = (html) => `\u0000${slots.push(html) - 1}\u0000`;
  let s = src;
  // code spans first: their content is literal
  s = s.replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, (_, _t, c) => hold(`<code>${esc(c.replace(/^ ([\s\S]*) $/, "$1"))}</code>`));
  // [text](url)
  s = s.replace(/\[([^\]\n]+)\]\(\s*<?([^()\s<>]+)>?(?:\s+"[^"\n]*")?\s*\)/g, (m, t, u) =>
    /^(https?:|mailto:)/i.test(u) ? hold(`<a href="${esc(u)}" target="_blank" rel="noopener noreferrer">${emph(esc(t))}</a>`) : m);
  // bare URLs
  s = s.replace(/\bhttps?:\/\/[^\s<>"'`\u0000]+[^\s<>"'`\u0000.,;:!?)\]]/g, (u) =>
    hold(`<a href="${esc(u)}" target="_blank" rel="noopener noreferrer">${esc(u)}</a>`));
  s = emph(esc(s)).replace(/\n/g, "<br>");
  for (let k = 0; k < 3 && s.includes("\u0000"); k++) s = s.replace(/\u0000(\d+)\u0000/g, (_, n) => slots[Number(n)]);
  return s;
}

function emph(s) {
  return s
    .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^\w])__(?=\S)([\s\S]*?\S)__(?!\w)/g, "$1<strong>$2</strong>")
    .replace(/(^|[^*\w])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?!\*)/g, "$1<em>$2</em>")
    .replace(/(^|[^\w])_(?=[^\s_])([^_\n]*?[^\s_])_(?!\w)/g, "$1<em>$2</em>")
    .replace(/~~(?=\S)([^~\n]*?\S)~~/g, "<del>$1</del>");
}

function codeBlock(lang, body) {
  const l = lang ? `<span class="code-lang">${esc(lang)}</span>` : "<span></span>";
  return `<div class="code"><div class="code-head">${l}<button type="button" class="code-copy" aria-label="Copy code">Copy</button></div>` +
    `<pre><code>${esc(body)}</code></pre></div>`;
}

const splitRow = (l) => {
  let t = l.trim();
  if (t.startsWith("|")) t = t.slice(1);
  if (t.endsWith("|") && !t.endsWith("\\|")) t = t.slice(0, -1);
  return t.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
};

function table(head, sep, rows) {
  const al = splitRow(sep).map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : c.startsWith(":") ? "left" : ""));
  const cell = (tag, c, i) => `<${tag}${al[i] ? ` class="al-${al[i]}"` : ""}>${inline(c)}</${tag}>`;
  const h = splitRow(head);
  let out = `<div class="tbl"><table><thead><tr>${h.map((c, i) => cell("th", c, i)).join("")}</tr></thead><tbody>`;
  for (const r of rows) { const cs = splitRow(r); out += `<tr>${h.map((_, i) => cell("td", cs[i] ?? "", i)).join("")}</tr>`; }
  return out + "</tbody></table></div>";
}

function list(lines, i) {
  const first = LIST.exec(lines[i]);
  const base = indentOf(first[1]);
  const ordered = /\d/.test(first[2]);
  const start = ordered ? parseInt(first[2], 10) : 1;
  const items = [];
  let cur = null, loose = false;
  while (i < lines.length) {
    const l = lines[i];
    const m = LIST.exec(l);
    if (m && indentOf(m[1]) <= base + 1) {
      if (/\d/.test(m[2]) !== ordered) break;
      cur = { lines: [l.slice(m[0].length)], indent: m[0].length };
      items.push(cur); i++; continue;
    }
    if (!l.trim()) {
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j++;
      const nx = lines[j];
      if (nx != null && (indentOf(nx) > base + 1 || (LIST.test(nx) && indentOf(LIST.exec(nx)[1]) <= base + 1 && /\d/.test(LIST.exec(nx)[2]) === ordered))) {
        if (indentOf(nx) <= base + 1) loose = true;
        cur.lines.push(""); i++; continue;
      }
      break;
    }
    if (indentOf(l) > base + 1) { cur.lines.push(l.replace(/^\s+/, (w) => w.slice(Math.min(w.length, cur.indent)))); i++; continue; }
    if (startsBlock(l)) break;
    cur.lines.push(l); i++; // lazy continuation
  }
  const tag = ordered ? "ol" : "ul";
  const attr = ordered && start !== 1 ? ` start="${start}"` : "";
  const body = items.map((it) => `<li>${blocks(it.lines)}</li>`).join("");
  return [`<${tag}${attr}${loose ? ' class="loose"' : ""}>${body}</${tag}>`, i];
}

function blocks(lines) {
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) { i++; continue; }
    let m;
    if ((m = FENCE.exec(l))) {
      const fence = m[1], lang = m[2], ind = indentOf(l), body = [];
      i++;
      while (i < lines.length && !new RegExp(`^ {0,3}${fence[0] === "`" ? "`" : "~"}{${fence.length},}\\s*$`).test(lines[i])) {
        body.push(lines[i].replace(new RegExp(`^ {0,${ind}}`), "")); i++;
      }
      i++; // closing fence (or EOF)
      out.push(codeBlock(lang, body.join("\n"))); continue;
    }
    if ((m = HEADING.exec(l))) { const n = m[1].length; out.push(`<h${n}>${inline(m[2])}</h${n}>`); i++; continue; }
    if (HR.test(l)) { out.push("<hr>"); i++; continue; }
    if (QUOTE.test(l)) {
      const q = [];
      while (i < lines.length && lines[i].trim() && (QUOTE.test(lines[i]) || !startsBlock(lines[i]))) { q.push(lines[i].replace(QUOTE, "")); i++; }
      out.push(`<blockquote>${blocks(q)}</blockquote>`); continue;
    }
    if (l.includes("|") && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]) && lines[i + 1].includes("-")) {
      const head = l, sep = lines[i + 1], rows = [];
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) { rows.push(lines[i]); i++; }
      out.push(table(head, sep, rows)); continue;
    }
    if (LIST.test(l)) { const [html, j] = list(lines, i); out.push(html); i = j; continue; }
    const para = [l.trim()];
    i++;
    while (i < lines.length && lines[i].trim() && !startsBlock(lines[i]) &&
      !(lines[i].includes("|") && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]))) { para.push(lines[i].trim()); i++; }
    out.push(`<p>${inline(para.join("\n"))}</p>`);
  }
  return out.join("");
}

function renderMarkdown(text) {
  return blocks(String(text ?? "").replace(/\u0000/g, "").replace(/\r\n?/g, "\n").split("\n"));
}

// ==== 3. Conversation view ====
// Conversation view: user bubbles, markdown assistant text, tool activity collapsed into one summary line per run
// of tool events ("Edited a.py, ran 3 commands · +4 −4 ›"), inline approval cards, streaming text, working indicator.

const base = (p) => String(p || "").split("/").filter(Boolean).pop() || String(p || "");
const firstLine = (s) => String(s ?? "").split("\n")[0];
const short = (v, n = 140) => { const s = typeof v === "string" ? v : JSON.stringify(v); return s && s.length > n ? s.slice(0, n - 1) + "…" : s || ""; };
const pretty = (v) => (typeof v === "string" ? v : JSON.stringify(v, null, 2));

/** Line-level change count between two texts (common prefix/suffix trimmed). */
function diffCount(a, b) {
  const x = String(a ?? "").split("\n"), y = String(b ?? "").split("\n");
  if (a === "" || a == null) x.length = 0;
  if (b === "" || b == null) y.length = 0;
  let i = 0; while (i < x.length && i < y.length && x[i] === y[i]) i++;
  let j = 0; while (j < x.length - i && j < y.length - i && x[x.length - 1 - j] === y[y.length - 1 - j]) j++;
  return { add: y.length - i - j, del: x.length - i - j };
}
function unifiedCount(diff) {
  let add = 0, del = 0;
  for (const l of String(diff || "").split("\n")) {
    if (l.startsWith("+++") || l.startsWith("---")) continue;
    if (l.startsWith("+")) add++; else if (l.startsWith("-")) del++;
  }
  return { add, del };
}

/** Classify one tool call: kind drives the summary phrase, desc is the one-line detail. */
function describeTool(name, input) {
  const i = input && typeof input === "object" ? input : {};
  const n = String(name || "tool");
  switch (n) {
    case "Bash": case "command": {
      const c = Array.isArray(i.command) ? i.command.join(" ") : i.command;
      return { kind: "cmd", label: n === "Bash" ? "Bash" : "Command", desc: firstLine(c) };
    }
    case "Read": return { kind: "read", label: "Read", desc: i.file_path, file: i.file_path };
    case "Edit": { const d = diffCount(i.old_string, i.new_string); return { kind: "edit", label: "Edit", desc: i.file_path, file: i.file_path, ...d }; }
    case "MultiEdit": {
      let add = 0, del = 0;
      for (const e of i.edits || []) { const d = diffCount(e.old_string, e.new_string); add += d.add; del += d.del; }
      return { kind: "edit", label: "Edit", desc: i.file_path, file: i.file_path, add, del };
    }
    case "NotebookEdit": return { kind: "edit", label: "Edit", desc: i.notebook_path, file: i.notebook_path };
    case "Write": { const d = diffCount("", i.content); return { kind: "write", label: "Write", desc: i.file_path, file: i.file_path, ...d }; }
    case "file_change": {
      let add = 0, del = 0; const files = [];
      for (const c of i.changes || []) { const d = unifiedCount(c.diff); add += d.add; del += d.del; files.push(c.path); }
      return { kind: "edit", label: "Edit", desc: files.join(", "), files, add, del };
    }
    case "Grep": return { kind: "search", label: "Grep", desc: i.pattern + (i.path ? "  " + i.path : "") };
    case "Glob": return { kind: "search", label: "Glob", desc: i.pattern };
    case "LS": return { kind: "read", label: "List", desc: i.path, file: i.path };
    case "WebFetch": return { kind: "web", label: "Fetch", desc: i.url };
    case "WebSearch": case "webSearch": return { kind: "web", label: "Web search", desc: i.query ?? short(input) };
    case "Task": case "Agent": return { kind: "agent", label: "Agent", desc: i.description || i.subagent_type || short(i.prompt) };
    case "TodoWrite": case "TaskCreate": case "TaskUpdate": case "TaskList": case "TaskGet":
      return { kind: "todo", todo: true, ...MaestroLogic.describeTask(n, input) };
    default: {
      const m = /^mcp__(.+?)__(.+)$/.exec(n);
      if (m && m[2] === "spawn_subsession") return { kind: "agent", label: "Spawn sub-session", desc: (i.name ? i.name + ": " : "") + firstLine(i.task), tool: m[2] };
      if (m && m[2] === "ask_user") return { kind: "mcp", label: "Ask user", desc: firstLine(i.question), tool: m[2] };
      if (m && m[2] === "report_result") return { kind: "mcp", label: "Report result", desc: `${i.status || ""}: ${firstLine(i.summary)}`, tool: m[2] };
      if (m) return { kind: "mcp", label: m[2], desc: short(input), tool: m[2] };
      return { kind: "other", label: n, desc: short(input), tool: n };
    }
  }
}

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const low = (s) => s.charAt(0).toLowerCase() + s.slice(1);
const plural = (n, one, many) => (n === 1 ? one : many.replace("N", String(n)));

/** Summary line for a list of described tools. */
function summarize(descs, errors = 0) {
  const order = [], by = {};
  for (const d of descs) { if (!by[d.kind]) { by[d.kind] = []; order.push(d.kind); } by[d.kind].push(d); }
  const files = (arr) => [...new Set(arr.flatMap((d) => d.files || (d.file ? [d.file] : [])))];
  const parts = order.map((k) => {
    const a = by[k], fs = files(a);
    switch (k) {
      case "cmd": return plural(a.length, "Ran a command", "Ran N commands");
      case "edit": return fs.length === 1 ? `Edited ${base(fs[0])}` : `Edited ${fs.length || a.length} files`;
      case "write": return fs.length === 1 ? `Created ${base(fs[0])}` : `Created ${fs.length} files`;
      case "read": return fs.length === 1 ? `Read ${base(fs[0])}` : `Read ${fs.length || a.length} files`;
      case "search": return plural(a.length, "Searched code", "Searched code N times");
      case "web": return plural(a.length, "Searched the web", "Made N web requests");
      case "agent": return a.every((x) => x.tool === "spawn_subsession") ? plural(a.length, "Spawned a sub-session", "Spawned N sub-sessions") : plural(a.length, "Ran a subagent", "Ran N subagents");
      case "todo": return "Updated todos";
      default: { const names = [...new Set(a.map((d) => d.tool))]; return names.length === 1 ? `Used ${names[0]}` : `Used ${a.length} tools`; }
    }
  });
  let s = parts.map((p, i) => (i ? low(p) : cap(p))).join(", ");
  const add = descs.reduce((t, d) => t + (d.add || 0), 0), del = descs.reduce((t, d) => t + (d.del || 0), 0);
  return { text: s, add, del, errors };
}

function diffSpan(add, del) {
  const f = document.createDocumentFragment();
  if (add) f.append(el("span", "plus", "+" + add));
  if (del) f.append(el("span", "minus", "−" + del));
  return f;
}

const TOOL_ICON = { cmd: "terminal", edit: "file", write: "file", read: "file", search: "search", web: "search", agent: "bolt", todo: "check", mcp: "tool", other: "tool" };

function createConversation(root, opts) {
  const c = { tasks: MaestroLogic.newTasks(), group: null, streamEl: null, streamText: "", rows: new Map(), cards: new Map(), working: null, raf: 0 };

  root.addEventListener("click", async (ev) => {
    const b = ev.target.closest(".code-copy");
    if (!b) return;
    const code = b.closest(".code").querySelector("code");
    if (await copyText(code.textContent)) { b.textContent = "Copied"; setTimeout(() => { b.textContent = "Copy"; }, 1200); }
  });

  function put(node) { if (c.working && c.working.parentNode === root) root.insertBefore(node, c.working); else root.append(node); }

  function reset() {
    root.textContent = ""; c.tasks = MaestroLogic.newTasks(); c.group = null; c.streamEl = null; c.streamText = ""; c.rows.clear(); c.cards.clear();
    c.working = el("div", "working"); c.working.hidden = true;
    c.working.append(el("span", "spinner"), el("span", "working-label", "Working…"));
    root.append(c.working);
  }

  // ---- activity groups ----
  function closeGroup() { c.group = null; }
  function group() {
    if (c.group) return c.group;
    const g = { el: el("div", "act"), descs: [], errors: 0, pending: 0, quiet: [], attached: false };
    const head = el("button", "act-head"); head.type = "button"; head.setAttribute("aria-expanded", "false");
    g.sum = el("span", "act-sum"); g.diff = el("span", "act-diff"); g.err = el("span", "act-err"); g.spin = el("span", "spinner sm"); g.spin.hidden = true;
    head.append(g.spin, g.sum, g.diff, g.err, icon("chevRight", "act-chev"));
    g.body = el("div", "act-body"); g.body.hidden = true;
    head.onclick = () => { const open = g.body.hidden; g.body.hidden = !open; head.setAttribute("aria-expanded", String(open)); g.el.classList.toggle("open", open); };
    g.el.append(head, g.body);
    c.group = g; return g;
  }
  function attach(g) {
    if (g.attached) return;
    g.attached = true;
    for (const q of g.quiet) g.body.prepend(q);
    put(g.el);
  }
  function refresh(g) {
    const s = summarize(g.descs);
    g.sum.textContent = s.text || g.label || "Activity";
    g.diff.textContent = ""; if (s.add || s.del) { g.diff.append(el("span", "sep", "·")); g.diff.append(diffSpan(s.add, s.del)); }
    g.err.textContent = g.errors ? `· ${g.errors} failed` : "";
    g.spin.hidden = g.pending === 0;
  }
  function noteRow(text, cls) { return el("div", "act-note" + (cls ? " " + cls : ""), text); }

  // A quiet note (init, process start, usage) shows inside a group only if that group ends up with real activity.
  function quiet(text) { const g = group(); const n = noteRow(text); if (g.attached) g.body.append(n); else g.quiet.push(n); }
  // A loud note is a standalone muted line in the transcript.
  function loud(text, cls) { closeGroup(); put(el("div", "sys" + (cls ? " " + cls : ""), text)); }

  // Paths inside the session directory are shown relative to it.
  let relCwd = null; // set while a dock card of another session is built: paths are shown relative to that session's directory
  function rel(v) {
    const cwd = relCwd || (opts.cwd && opts.cwd());
    if (!cwd || typeof v !== "string") return v;
    const pre = cwd.replace(/\/+$/, "") + "/";
    return v.split(pre).join("");
  }
  function toolRow(p, sub, live) {
    const d = describeTool(p.name, p.input);
    d.desc = rel(d.desc);
    const row = el("div", "trow");
    const head = el("button", "trow-head"); head.type = "button";
    const spin = el("span", "spinner sm"); spin.hidden = !live;
    const meta = el("span", "trow-meta");
    if (d.add || d.del) meta.append(diffSpan(d.add, d.del));
    head.append(icon(TOOL_ICON[d.kind] || "tool", "trow-ic"), el("span", "trow-name", d.label), el("span", "trow-desc", d.desc ? String(d.desc) : ""), meta, spin);
    const body = el("div", "trow-body"); body.hidden = true;
    body.append(el("div", "io-label", "Input"), el("pre", "io", pretty(p.input ?? "")));
    head.onclick = () => { body.hidden = !body.hidden; row.classList.toggle("open", !body.hidden); };
    const subBox = el("div", "trow-sub"); subBox.hidden = true;
    const r = { row, body, spin, meta, d, subBox, pending: !!live, group: null, steps: 0, name: p.name };
    if (d.todo) {
      r.list = el("div", "checklist");
      const a = MaestroLogic.apply(c.tasks, p.name, p.input);
      r.created = a.created || null; r.changed = a.changed;
      renderChecklist(r.list, a.items, a.changed);
      row.append(head, r.list, body, subBox);
    } else row.append(head, body, subBox);
    if (p.id) c.rows.set(p.id, r);
    return r;
  }
  function renderChecklist(box, items, changed) {
    box.textContent = "";
    if (!items.length) { box.hidden = true; return; }
    box.hidden = false;
    const ul = el("ul", "ck");
    for (const t of items) {
      const li = el("li", "ck-item ck-" + t.status + (changed && (changed === t || (changed.id && changed.id === t.id)) ? " hit" : ""));
      const mark = el("span", "ck-box"); if (t.status === "completed") mark.append(icon("check"));
      li.append(mark, el("span", "ck-text", t.status === "in_progress" && t.active ? t.active : t.text));
      ul.append(li);
    }
    box.append(ul);
  }
  function resultInto(r, p) {
    if (r.list && !p.is_error) {
      const text = typeof p.content === "string" ? p.content : JSON.stringify(p.content ?? "");
      const items = MaestroLogic.applyResult(c.tasks, r.name, r.created, text);
      renderChecklist(r.list, items, r.changed);
    }
    r.body.append(el("div", "io-label" + (p.is_error ? " bad" : ""), p.is_error ? "Error" : "Result"), el("pre", "io" + (p.is_error ? " bad" : ""), pretty(p.content ?? "")));
    r.spin.hidden = true;
    if (p.is_error) { r.row.classList.add("failed"); r.meta.append(el("span", "minus", "failed")); }
    if (r.pending && r.group) { r.pending = false; r.group.pending = Math.max(0, r.group.pending - 1); }
    if (p.is_error && r.group) r.group.errors++;
    if (r.group) refresh(r.group);
  }
  function nested(parentId) {
    const r = parentId && c.rows.get(parentId);
    if (!r) return null;
    r.subBox.hidden = false; r.steps++;
    let st = r.meta.querySelector(".steps"); if (!st) { st = el("span", "steps"); r.meta.prepend(st); }
    st.textContent = `${r.steps} step${r.steps === 1 ? "" : "s"}`;
    return r.subBox;
  }

  // ---- approvals ----
  const RISK_LABEL = { low: "Low risk", medium: "Medium risk", high: "High risk" };

  /** Text with the risky substrings (outside paths, network tools, rm/sudo, |, $( ...) wrapped in <mark>; never via innerHTML. */
  function highlighted(text, marks) {
    const f = document.createDocumentFragment();
    const list = [...new Set([...(marks || []), "|", "$(", "`", ";", "&&", "||", ">"])].filter((m) => m && text.includes(m)).sort((a, b) => b.length - a.length);
    if (!list.length) { f.append(text); return f; }
    const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(list.map((m) => (/^[\w.-]+$/.test(m) ? `(?<![\\w./-])${esc(m)}(?![\\w/-])` : esc(m))).join("|"), "g");
    let last = 0;
    for (const mt of text.matchAll(re)) {
      if (mt.index > last) f.append(text.slice(last, mt.index));
      f.append(el("mark", "hl", mt[0]));
      last = mt.index + mt[0].length;
    }
    if (last < text.length) f.append(text.slice(last));
    return f;
  }

  /** Monospace block collapsed to ~3 lines (CSS) with an expander; the full text is always in the DOM, never truncated. */
  function expandable(node, label) {
    const wrap = el("div", "ap-x");
    node.classList.add("ap-clamp");
    const more = el("button", "ap-more", label); more.type = "button"; more.hidden = true;
    more.onclick = () => {
      const open = node.classList.toggle("open");
      more.textContent = open ? "Show less" : label;
    };
    wrap.append(node, more);
    // only offer the expander when the text is actually clipped
    requestAnimationFrame(() => { if (node.scrollHeight > node.clientHeight + 2 || node.classList.contains("open")) more.hidden = false; });
    return wrap;
  }

  function previewOf(tool, input) {
    const i = input && typeof input === "object" ? input : {};
    if (tool === "Write") return { label: "Show full content", text: String(i.content ?? "") };
    if (tool === "Edit") return { label: "Show full diff", text: String(i.old_string ?? "").split("\n").map((l) => "- " + l).join("\n") + "\n" + String(i.new_string ?? "").split("\n").map((l) => "+ " + l).join("\n") };
    if (tool === "MultiEdit") return { label: "Show full diff", text: (i.edits || []).map((e) => String(e.old_string ?? "").split("\n").map((l) => "- " + l).join("\n") + "\n" + String(e.new_string ?? "").split("\n").map((l) => "+ " + l).join("\n")).join("\n…\n") };
    if (tool === "NotebookEdit") return { label: "Show full content", text: String(i.new_source ?? "") };
    if (tool === "file_change") return { label: "Show full diff", text: (i.changes || []).map((ch) => `${ch.kind || "change"} ${ch.path}\n${ch.diff || ""}`).join("\n") };
    return null;
  }

  function approvalCard(sessionId, p, live, hk) {
    const r = p.request || {};
    const pol = p.policy || null;
    const tool = r.tool_name || "tool";
    const d = describeTool(tool, r.input);
    const risk = pol ? pol.risk : null;
    const card = el("div", "approval" + (risk ? " risk-" + risk : "")); card.dataset.req = p.request_id; card.dataset.tool = tool + (r.agent_id ? " (subagent)" : "");
    const h = el("div", "ap-head"); h.append(icon("shield", "ap-ic"), el("span", "ap-title", `Allow ${tool}${r.agent_id ? " (subagent)" : ""}?`));
    if (risk) h.append(el("span", "risk-badge " + risk, RISK_LABEL[risk] || risk));
    card.append(h);
    const summary = pol ? pol.summary : (r.description || (d.desc ? String(d.desc) : ""));
    if (summary) card.append(el("div", "ap-sum", rel(summary)));
    if (pol && pol.reasons && pol.reasons.length) {
      const ul = el("ul", "ap-reasons");
      for (const x of pol.reasons) ul.append(el("li", null, rel(x)));
      card.append(ul);
    }
    if (pol && pol.note) card.append(el("div", "ap-note", pol.note));
    if ((p.routing || (pol && pol.tier === "ask_parent")) && !(hk && hk.dock)) { const rn = el("div", "ap-route"); card.append(rn); card.dataset.routed = "1"; paintRoute(rn, opts.routingOf(sessionId, p.request_id) || p.routing); }
    const i = r.input && typeof r.input === "object" ? r.input : {};
    const cmd = pol && pol.command != null ? pol.command : (tool === "Bash" || tool === "command") ? (Array.isArray(i.command) ? i.command.join(" ") : String(i.command ?? "")) : null;
    if (cmd != null) {
      const pre = el("pre", "ap-cmd"); pre.append(highlighted(cmd, pol && pol.highlights));
      card.append(expandable(pre, "Show full command"));
    } else {
      const pv = previewOf(tool, r.input);
      if (pv) {
        if (d.file || (d.files && d.files.length)) card.append(el("div", "ap-path", rel(d.file || d.files.join(", "))));
        card.append(expandable(el("pre", "ap-cmd preview", pv.text || "(empty)"), pv.label));
      } else card.append(expandable(el("pre", "ap-cmd", pretty(r.input ?? {})), "Show all"));
    }
    if (r.description && pol && r.description !== cmd && r.description !== (d.file || "")) card.append(el("div", "ap-desc", "Agent says: " + rel(r.description)));
    const raw = el("details", "ap-raw"); raw.append(el("summary", null, "Raw request"), el("pre", "io", pretty(r.input ?? {}))); card.append(raw);
    if (live || opts.isPending(sessionId, p.request_id)) {
      const row = el("div", "ap-actions");
      const deny = el("button", "btn", "Deny"), allow = el("button", "btn primary", "Allow");
      deny.type = allow.type = "button";
      const btns = [deny, allow];
      const answer = async (ok, before) => {
        btns.forEach((b) => (b.disabled = true));
        try { if (before) await before(); await opts.answer(sessionId, p.request_id, ok); if (hk && hk.decided) hk.decided({ behavior: ok ? "allow" : "deny" }); }
        catch (e) { opts.onError(e); btns.forEach((b) => (b.disabled = false)); }
      };
      deny.onclick = () => answer(false);
      let armed = null;
      allow.onclick = () => {
        // high risk: a second, explicit tap
        if (risk === "high" && !allow.classList.contains("armed")) {
          allow.classList.add("armed"); allow.textContent = "Allow anyway";
          card.classList.add("confirming");
          clearTimeout(armed); armed = setTimeout(() => { allow.classList.remove("armed"); allow.textContent = "Allow"; card.classList.remove("confirming"); }, 6000);
          return;
        }
        answer(true);
      };
      if (pol && pol.offerRule && opts.addRule) {
        const ruleBtn = el("button", "btn", "Allow for project…"); ruleBtn.type = "button"; btns.push(ruleBtn);
        const box = el("div", "ap-rule"); box.hidden = true;
        box.append(el("div", "ap-rule-h", "Allow this command for this project from now on (never applies to high-risk commands):"));
        const name = "rule-" + p.request_id;
        const opt = (value, kind, text, checked) => {
          const lab = el("label", "ap-rule-opt"); const inp = el("input"); inp.type = "radio"; inp.name = name; inp.value = value; inp.dataset.kind = kind; inp.checked = !!checked;
          lab.append(inp, el("span", "ap-rule-k", kind === "bash_exact" ? "Exactly" : "Starts with"), el("code", null, text)); return lab;
        };
        box.append(opt(pol.offerRule.exact, "bash_exact", pol.offerRule.exact, true));
        for (const pre of pol.offerRule.prefixes.slice().reverse()) box.append(opt(pre, "bash_prefix", pre + " …"));
        const save = el("button", "btn primary", "Save rule and allow"); save.type = "button"; btns.push(save);
        const cancel = el("button", "btn", "Cancel"); cancel.type = "button";
        const brow = el("div", "ap-actions"); brow.append(cancel, save); box.append(brow);
        ruleBtn.onclick = () => { box.hidden = false; row.hidden = true; };
        cancel.onclick = () => { box.hidden = true; row.hidden = false; };
        save.onclick = () => {
          const sel = box.querySelector(`input[name="${name}"]:checked`);
          answer(true, () => opts.addRule(sessionId, { kind: sel.dataset.kind, pattern: sel.value }));
        };
        row.append(deny, ruleBtn, allow); card.append(row, box);
      } else { row.append(deny, allow); card.append(row); }
    } else resolveCard(card, null);
    ((hk && hk.reg) || c.cards).set(p.request_id, card);
    return card;
  }

  /** ask_user / Codex request_user_input: a question to the user. Choices fill the answer box; with one question a choice sends at once. */
  function questionCard(sessionId, p, live, hk) {
    const items = (p.question && p.question.items) || [];
    const card = el("div", "approval askq"); card.dataset.req = p.request_id; card.dataset.q = "1";
    const h = el("div", "ap-head"); h.append(icon("info", "ap-ic"), el("span", "ap-title", items.length > 1 ? "The session has questions for you" : "The session has a question for you"));
    card.append(h);
    const fields = [];
    for (const it of items) {
      const box = el("div", "aq-item");
      const q = el("div", "aq-q md"); q.innerHTML = renderMarkdown(it.text); box.append(q);
      const ta = el("textarea", "aq-ans"); ta.rows = 1; ta.placeholder = "Your answer"; ta.setAttribute("aria-label", "Answer: " + short(it.text, 60));
      fields.push(ta);
      if (it.choices && it.choices.length) {
        const row = el("div", "aq-choices");
        for (const ch of it.choices) {
          const b = el("button", "btn aq-choice", ch); b.type = "button";
          b.onclick = () => { ta.value = ch; autosizeTa(ta); if (items.length === 1) send(); else ta.focus(); };
          row.append(b);
        }
        box.append(row);
      }
      box.append(ta);
      card.append(box);
    }
    function autosizeTa(t) { t.style.height = "auto"; t.style.height = Math.min(t.scrollHeight, 200) + "px"; }
    for (const ta of fields) ta.addEventListener("input", () => autosizeTa(ta));
    const row = el("div", "ap-actions"); const sendBtn = el("button", "btn primary", items.length > 1 ? "Send answers" : "Send"); sendBtn.type = "button";
    row.append(sendBtn);
    async function send() {
      const answers = fields.map((f) => f.value.trim());
      if (answers.some((a) => !a)) { opts.onError(new Error(items.length > 1 ? "Answer every question first" : "Write an answer or pick a choice")); return; }
      sendBtn.disabled = true; for (const b of card.querySelectorAll(".aq-choice")) b.disabled = true;
      try { await opts.answerQuestion(sessionId, p.request_id, answers); if (hk && hk.decided) hk.decided({ behavior: "answered", answers }); }
      catch (e) { opts.onError(e); sendBtn.disabled = false; for (const b of card.querySelectorAll(".aq-choice")) b.disabled = false; }
    }
    sendBtn.onclick = send;
    for (const ta of fields) ta.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing && !isTouch()) { e.preventDefault(); send(); } });
    if (live || opts.isPending(sessionId, p.request_id)) card.append(row); else resolveQuestion(card, null);
    ((hk && hk.reg) || c.cards).set(p.request_id, card);
    return card;
  }
  /**
   * Card for a pending request of ANOTHER session (the "From sub-sessions" dock): the same card as in that session's transcript, built from a
   * PendingApproval row. hk = { cwd, decided({behavior, answers}) }; never registered in the transcript's card map.
   */
  function pendingCard(sessionId, a, hk) {
    const p = { request_id: a.requestId, request: { tool_name: a.toolName, input: a.input, agent_id: a.agentId, description: a.description }, policy: a.policy, question: a.question };
    const h = { dock: true, reg: new Map(), decided: hk && hk.decided };
    relCwd = (hk && hk.cwd) || null;
    try { return a.question ? questionCard(sessionId, p, true, h) : approvalCard(sessionId, p, true, h); } finally { relCwd = null; }
  }
  /** The request behind a dock card is gone: outcome = what this tab did ({behavior, answers}), else it was answered elsewhere. */
  function closeCard(card, outcome) {
    const word = (o) => (o.behavior === "allow" ? "Allowed" : o.behavior === "deny" ? "Denied" : "Answered");
    if (card.classList.contains("done")) { // closed by the live update before our own answer returned: fix the label
      const st = card.querySelector(".ap-state");
      if (st && outcome && st.textContent === "No longer pending") { st.textContent = word(outcome); st.className = "ap-state " + (outcome.behavior === "deny" ? "deny" : "allow"); }
      return;
    }
    if (card.dataset.q) {
      resolveQuestion(card, outcome && outcome.answers ? outcome.answers : null, outcome ? "answered" : "elsewhere");
      const st = card.querySelector(".ap-state"); if (st && !outcome) st.textContent = "No longer pending";
      return;
    }
    resolveCard(card, outcome ? outcome.behavior : null, null, outcome ? null : "No longer pending");
  }

  /** answers = the given answers, or null when the question closed without one (session stopped, asker went away). */
  function resolveQuestion(card, answers, why) {
    card.classList.add("done");
    for (const x of card.querySelectorAll(".ap-actions, .aq-choices")) x.remove();
    for (const ta of card.querySelectorAll(".aq-ans")) {
      if (answers) { const a = el("div", "aq-given", answers[[...card.querySelectorAll(".aq-ans")].indexOf(ta)] || ""); ta.replaceWith(a); } else ta.remove();
    }
    const head = card.querySelector(".ap-head");
    if (!head.querySelector(".ap-state")) head.append(el("span", "ap-state " + (answers ? "allow" : "expired"), answers ? "Answered" : why === "cancelled" ? "Cancelled" : "Closed"));
  }

  /** Medium-risk request routed to the parent session (step 2b): who may answer, until when; later "escalated to you". */
  function paintRoute(node, rt) {
    if (!rt) { node.textContent = ""; node.hidden = true; return; }
    node.hidden = false;
    node.className = "ap-route " + rt.state;
    node.textContent = rt.state === "waiting"
      ? `Sent to parent session ${rt.parentName}; it may answer until ${new Date(rt.deadline).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}. You can still decide now.`
      : `Parent session ${rt.parentName} did not answer (${rt.reason || "timed out"}): your decision is needed.`;
  }

  /** Auto-resolved request (policy allow/deny, chat auto-decline): a muted line under its tool row, never a card. */
  function autoNote(p) {
    const verb = p.behavior === "allow" ? (p.rule ? "auto-allowed by project rule" : "auto-allowed") : p.tier ? "denied by policy" : "auto-declined";
    const why = (p.reasons && p.reasons.length ? p.reasons.join("; ") : p.message || p.method || "");
    const n = noteRow(`${verb}${why ? ": " + rel(why) : ""}`, "auto " + (p.behavior === "allow" ? "ok" : "bad"));
    const r = p.tool_use_id && c.rows.get(p.tool_use_id);
    if (r) {
      r.body.prepend(n);
      r.meta.prepend(el("span", "auto-chip " + (p.behavior === "allow" ? "ok" : "bad"), p.behavior === "allow" ? "auto" : "denied"));
      return;
    }
    const g = group(); attach(g); g.body.append(n); refresh(g);
  }
  function resolveCard(card, behavior, by, label) {
    card.classList.add("done");
    card.querySelector(".ap-title").textContent = card.dataset.tool;
    for (const x of card.querySelectorAll(".ap-actions, .ap-rule")) x.remove();
    card.classList.remove("confirming");
    let st = card.querySelector(".ap-state");
    if (!st) { st = el("span", "ap-state"); card.querySelector(".ap-head").append(st); }
    st.textContent = label || (behavior === "allow" ? "Allowed" : behavior === "deny" ? "Denied" : "Expired") + (by ? " by parent " + by.name : "");
    const rn = card.querySelector(".ap-route"); if (rn) rn.remove();
    st.className = "ap-state " + (behavior || "expired");
  }

  // ---- streaming ----
  function delta(text) {
    if (!c.streamEl) { closeGroup(); c.streamEl = el("div", "msg-asst md streaming"); c.streamText = ""; put(c.streamEl); }
    c.streamText += text;
    if (!c.raf) c.raf = requestAnimationFrame(() => { c.raf = 0; if (c.streamEl) c.streamEl.innerHTML = renderMarkdown(c.streamText); });
  }
  function assistant(text) {
    const m = el("div", "msg-asst md"); m.innerHTML = renderMarkdown(text);
    if (c.streamEl) { c.streamEl.replaceWith(m); c.streamEl = null; } else put(m);
    closeGroup();
  }

  function statusText(p) {
    if (p.permission_mode) return { l: `Permission mode: ${globalThis.MaestroLogic.modeLabel(p.permission_mode.from)} \u2192 ${globalThis.MaestroLogic.modeLabel(p.permission_mode.to)} (${p.permission_mode.by})${p.note ? " · " + p.note : ""}` };
    if (p.effort && typeof p.effort === "object") return { l: `Effort: ${p.effort.from || "default"} \u2192 ${p.effort.to || "default"} · ${p.note || ""}` };
    if (p.init && p.agent === "codex") return { q: `Codex thread ${p.resumed ? "resumed" : "started"} · model ${p.model || "?"} · sandbox ${(p.sandbox && p.sandbox.type) || JSON.stringify(p.sandbox)} · approvals ${p.approvalPolicy || "?"}` };
    if (p.init) return { q: `Claude started · model ${p.model} · tools: ${(p.tools || []).join(", ") || "none"} · MCP servers: ${(p.mcp_servers || []).length}` };
    if (p.lifecycle) {
      const L = { queued: "Queued", waking: "Waking", woke: "Resumed", dormant: "Went dormant" };
      return { l: `${L[p.lifecycle] || p.lifecycle}${p.reason ? " (" + p.reason + ")" : ""}${p.lifecycle === "waking" && p.context_tokens ? " · context " + p.context_tokens + " tok" : ""}${p.position ? " · position " + p.position : ""}` };
    }
    if (p.process) {
      const t = `Process ${p.process}${p.code != null ? " (code " + p.code + ")" : ""}${p.args && p.args.includes("--resume") ? " with --resume" : ""}${p.reason ? " · " + p.reason : ""}`;
      return (p.code != null && p.code !== 0) || p.reason ? { l: t } : { q: t };
    }
    if (p.thread) return { q: `Codex thread ${p.thread}${p.reason ? " · " + p.reason : ""}` };
    if (p.appserver) return { q: `Codex app-server ${p.appserver}${p.thread ? " · thread " + p.thread : ""}` };
    if (p.archived) return { l: (p.archived.by === "session" ? `Archived by ${p.archived.decided_by || "a session"}` : "Archived") + (p.archived.with_sub_sessions ? ` with ${p.archived.with_sub_sessions} sub-session${p.archived.with_sub_sessions === 1 ? "" : "s"}` : p.archived.with_parent ? ` with parent ${p.archived.with_parent}` : "") };
    if (p.unarchived) return { l: p.unarchived.by === "session" ? `Unarchived by ${p.unarchived.decided_by || "a session"}` : "Unarchived" };
    if (p.renamed) return { l: `Renamed: ${p.renamed.from} \u2192 ${p.renamed.to}` };
    if (p.dev_mode != null) return { l: `Dev mode ${p.dev_mode ? "on" : "off"} · ${p.note}` };
    if (p.spawned) return { l: `Started sub-session ${p.spawned.name} (${p.spawned.agent}${p.spawned.worker_role && p.spawned.worker_role !== "worker" ? " · " + p.spawned.worker_role : ""}${p.spawned.branch ? " · " + p.spawned.branch : ""}${p.spawned.interactive ? " · interactive" : ""}${p.spawned.wake_when_done ? " · wakes this session when done" : ""})` };
    if (p.interactive_start) return { l: "Interactive sub-session: no first turn, send it a message to start the conversation" };
    if (p.approval_routed) return { l: `${p.approval_routed.tool_name} request sent to parent session ${p.approval_routed.parent} (answers within ${p.approval_routed.timeout_s}s, else it asks you)` };
    if (p.approval_escalated) return { l: `Parent session ${p.approval_escalated.parent} did not answer (${p.approval_escalated.reason}): ${p.approval_escalated.tool_name} now needs you` };
    if (p.approval_route_failed) return { q: `Could not send the request to the parent session: ${p.approval_route_failed.error}` };
    if (p.continued_from) return { l: `Continued from session ${p.continued_from.name} (${p.continued_from.agent}${p.continued_from.model ? " / " + p.continued_from.model : ""}); its history is searchable with search_history` };
    if (p.report) return { l: `Reported ${p.report.status}: ${short(p.report.summary, 200)}` };
    return {};
  }

  /** The daemon put sub-session activity in front of this turn: show that it did and what it said (model-visible text, so the user can check it). */
  function digestNote(d) {
    closeGroup();
    const n = Number(d.events) || 0;
    const box = el("details", "sys digest-note");
    box.append(el("summary", null, `Sub-session activity shared with this session: ${n} event${n === 1 ? "" : "s"}`), el("pre", "digest-text", String(d.text || "")));
    put(box);
  }

  function add(e, live) {
    let p; try { p = JSON.parse(e.payload); } catch { p = {}; }
    const parent = e.parent_tool_use_id;
    switch (e.kind) {
      case "user_msg": {
        closeGroup();
        // who sent it: the user, the parent session (task / send_to_session) or a sub-session notice (wake)
        const ORIGIN = { "tool:spawn_subsession": "Task from parent session", "tool:send_to_session": "Message from parent session", "tool:start_session": "Started by Maestro", wake: "Sub-session notice", handoff: "Handoff brief", "approval-request": "Approval request from sub-session" };
        const origin = ORIGIN[e.trigger];
        const imgs = Array.isArray(p.images) ? p.images.filter((i) => i && /^[0-9a-f]{64}\.(png|jpg|webp|gif)$/.test(i.id)) : [];
        const w = el("div", "msg-user" + (origin ? " from-session" : "") + (imgs.length ? " has-img" : ""));
        if (origin) w.append(el("div", "msg-origin", origin));
        if (imgs.length) {
          // thumbnails come back through the authenticated attachments endpoint (cookie); a click opens the lightbox
          const row = el("div", "msg-imgs");
          for (const i of imgs) {
            const src = `/api/sessions/${e.session_id}/attachments/${i.id}`;
            const b = el("button", "msg-img"); b.type = "button"; b.title = `${i.width}\u00d7${i.height}`; b.setAttribute("aria-label", `Open image ${i.width} by ${i.height}`);
            const im = el("img"); im.src = src; im.alt = "Attached image"; im.loading = "lazy"; im.width = i.width; im.height = i.height; im.decoding = "async";
            b.append(im); b.onclick = () => opts.openImage && opts.openImage(src); row.append(b);
          }
          w.append(row);
        }
        if (p.text) w.append(el("div", "bubble", p.text));
        put(w); break;
      }
      case "assistant_msg": assistant(p.text || ""); break;
      case "subagent": {
        const text = `Subagent: ${p.text || p.subtype || ""} ${p.description || ""}`.trim();
        const box = nested(parent);
        if (box) { box.append(noteRow(text)); break; }
        const g = group(); if (!g.descs.length) g.label = "Subagent activity";
        attach(g); g.body.append(noteRow(text)); refresh(g); break;
      }
      case "tool_use": {
        const box = nested(parent);
        const r = toolRow(p, !!box, live);
        if (box) { box.append(r.row); break; }
        const g = group(); r.group = g; g.descs.push(r.d); if (live) g.pending++;
        attach(g); g.body.append(r.row); refresh(g); break;
      }
      case "tool_result": {
        const r = c.rows.get(p.tool_use_id);
        if (r) { resultInto(r, p); break; }
        const box = nested(parent);
        const pre = el("pre", "io" + (p.is_error ? " bad" : ""), pretty(p.content ?? ""));
        if (box) { box.append(pre); break; }
        const g = group(); attach(g); g.body.append(pre); if (p.is_error) g.errors++; refresh(g); break;
      }
      case "approval_req": closeGroup(); put(p.question ? questionCard(e.session_id, p, live) : approvalCard(e.session_id, p, live)); break;
      case "approval_resp": {
        if (p.auto) { autoNote(p); break; }
        const card = c.cards.get(p.request_id);
        if (p.question) { if (card) resolveQuestion(card, p.behavior === "answered" ? p.answers || [] : null, p.behavior); break; }
        const by = p.decided_by && p.decided_by.type === "parent" ? p.decided_by : null;
        if (card) resolveCard(card, p.behavior === "allow" ? "allow" : "deny", by);
        else loud(`${p.behavior === "allow" ? "Allowed" : "Denied"}${by ? " by parent " + by.name : ""}: ${p.tool_name}`);
        if (by && p.parent_note) { const n = noteRow(`Parent ${by.name}: ${p.parent_note}`); if (card) card.append(n); else { const g = group(); attach(g); g.body.append(n); refresh(g); } }
        break;
      }
      case "usage": {
        const u = p.usage || {};
        const t = p.codex_token_usage
          ? `Turn done (${p.subtype}) · in ${u.input_tokens ?? 0}, out ${u.output_tokens ?? 0}, cached ${u.cache_read_input_tokens ?? 0}`
          : `Turn done (${p.subtype}) · in ${u.input_tokens ?? 0}, out ${u.output_tokens ?? 0}, cache read ${u.cache_read_input_tokens ?? 0}, cache write ${u.cache_creation_input_tokens ?? 0}` +
            (p.permission_denials && p.permission_denials.length ? ` · ${p.permission_denials.length} denied` : "");
        if (c.group) quiet(t);
        closeGroup();
        for (const d of p.permission_denials || []) opts.onDenial(`${d.tool_name} ${JSON.stringify(d.tool_input || {})}`);
        break;
      }
      case "status": {
        if (p.digest && e.trigger === "digest") { digestNote(p.digest); break; }
        const s = statusText(p);
        if (s.l) loud(s.l); else if (s.q) quiet(s.q);
        break;
      }
      case "error": {
        closeGroup();
        const f = !p.stderr && !p.parse_error && globalThis.MaestroErr && globalThis.MaestroErr.format(p);
        const d = el("div", "err-line");
        d.append(icon("info", "err-ic"));
        const body = el("div", "err-body");
        body.append(el("div", null, f ? f.line : (p.stderr || p.parse_error || (p.codex_error && (p.codex_error.message || JSON.stringify(p.codex_error))) || JSON.stringify(p))));
        if (f) { const det = el("details", "err-details"); det.append(el("summary", null, "details"), el("pre", "io", f.details)); body.append(det); }
        d.append(body); put(d); break;
      }
      default: break; // rate_limit: shown in the quota chip only
    }
  }

  function setWorking(on, label) {
    if (!c.working) return;
    c.working.hidden = !on;
    c.working.querySelector(".working-label").textContent = label || "Working…";
    if (on && c.working !== root.lastChild) root.append(c.working);
  }

  /** Drop buttons of cards whose request is no longer pending (answered elsewhere, or process exited). */
  function syncApprovals(sessionId) {
    for (const [id, card] of c.cards) {
      if (card.classList.contains("done")) continue;
      if (card.dataset.q) { if (!opts.isPending(sessionId, id)) resolveQuestion(card, null); continue; }
      if (!opts.isPending(sessionId, id)) resolveCard(card, null);
      else { const rn = card.querySelector(".ap-route"); if (rn) paintRoute(rn, opts.routingOf(sessionId, id)); }
    }
  }
  /** No more live tool output is coming (turn ended): stop row spinners. */
  function settle() {
    for (const r of c.rows.values()) if (r.pending) { r.pending = false; r.spin.hidden = true; if (r.group) { r.group.pending = 0; refresh(r.group); } }
  }

  return { reset, add, delta, setWorking, syncApprovals, settle, pendingCard, closeCard, hasStream: () => !!c.streamEl };
}

// ==== 4. App ====

const state = { sessions: new Map(), agents: {}, approvals: [], quota: {}, current: null, lastSeq: 0, es: null, loading: false, buf: [], view: null,
  inbox: [], inboxCounts: { unread: 0, needs: 0, total: 0 }, inboxKinds: new Set(), focusReq: null };
const AGENT_LABEL = { claude: "Claude", codex: "Codex" };
const STATUS_LABEL = { running: "Running", queued: "Queued", waking: "Waking", idle: "Idle", awaiting_input: "Needs input", dormant: "Dormant", error: "Error", archived: "Archived" };
const store = {
  get(k) { try { return localStorage.getItem(k) || ""; } catch { return ""; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
};

hydrateIcons();
for (const m of document.querySelectorAll(".mark")) m.append(icon("spark"));

async function api(method, path, body) {
  const r = await fetch(path, { method, credentials: "same-origin",
    headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  if (r.status === 401) { showLogin(); throw new Error("unauthorized"); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}

let toastT = 0;
function toast(msg) {
  const t = $("toast"); t.textContent = msg; t.hidden = false;
  clearTimeout(toastT); toastT = setTimeout(() => { t.hidden = true; }, 4500);
}

// ---- image attachments: paste, drop, file picker -> thumbnails above the text box -> uploaded with the message ----
// Pictures are decoded in the browser and, when big, downscaled (longest side 2000 px) and re-encoded (see MaestroLogic.planImage) before the
// upload; the server checks type (magic bytes), size and dimensions again. Pending images are blobs in memory only (blob: thumbnails).
const att = { chat: [], new: [], sending: false, carry: null };
const ATT = { chat: { row: "msg-att", form: "send-form", ta: "msg" }, new: { row: "new-att", form: "new-form", ta: "new-msg" } };
let attSeq = 0;
const canImages = (agent) => !!(state.agents[agent] && state.agents[agent].capabilities && state.agents[agent].capabilities.supportsImages);
const agentOf = (which) => (which === "chat" ? (state.sessions.get(state.current) || {}).agent : $("new-agent").value);

async function prepareImage(file) {
  const L = globalThis.MaestroLogic;
  let bmp;
  try { bmp = await createImageBitmap(file); }
  catch { throw new Error("could not read this image (damaged, or a format this browser cannot decode)"); }
  try {
    const plan = L.planImage({ type: file.type, size: file.size, width: bmp.width, height: bmp.height });
    if (!plan.reencode) return { blob: file, width: bmp.width, height: bmp.height };
    let out = null;
    for (const step of plan.steps) {
      const cv = document.createElement("canvas"); cv.width = plan.width; cv.height = plan.height;
      const ctx = cv.getContext("2d");
      if (step.type === "image/jpeg") { ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, plan.width, plan.height); } // no alpha in JPEG
      ctx.drawImage(bmp, 0, 0, plan.width, plan.height);
      const blob = await new Promise((r) => cv.toBlob(r, step.type, step.quality));
      if (!blob || blob.type !== step.type) continue;
      out = blob;
      if (blob.size <= L.IMG.targetBytes) break;
    }
    if (!out) throw new Error("could not compress this image");
    if (out.size > L.IMG.hardBytes) throw new Error(`still ${L.fmtBytes(out.size)} after compression (limit ${L.fmtBytes(L.IMG.hardBytes)})`);
    return { blob: out, width: plan.width, height: plan.height };
  } finally { if (bmp.close) bmp.close(); }
}

function renderAtt(which) {
  const row = $(ATT[which].row), list = att[which];
  row.textContent = ""; row.hidden = !list.length;
  for (const it of list) {
    const d = el("div", "att" + (it.url ? "" : " busy"));
    if (it.url) { const im = el("img"); im.src = it.url; im.alt = it.name; d.append(im); }
    d.title = it.blob ? `${it.name} · ${it.width}×${it.height} · ${globalThis.MaestroLogic.fmtBytes(it.blob.size)}` : `${it.name} (preparing…)`;
    const x = el("button", "att-x"); x.type = "button"; x.setAttribute("aria-label", `Remove ${it.name}`); x.append(icon("x"));
    x.onclick = () => removeAtt(which, it.key);
    d.append(x); row.append(d);
  }
  if (which === "chat") syncSend(); else newSubmitState();
}
function removeAtt(which, key) {
  const i = att[which].findIndex((x) => x.key === key);
  if (i < 0) return;
  if (att[which][i].url) URL.revokeObjectURL(att[which][i].url);
  att[which].splice(i, 1); renderAtt(which);
}
function clearAtt(which) {
  for (const it of att[which]) if (it.url) URL.revokeObjectURL(it.url);
  att[which] = []; renderAtt(which);
}
const attReady = (which) => { const ok = att[which].every((i) => i.url); if (!ok) toast("Still preparing the images…"); return ok; };

async function addImages(which, files) {
  const L = globalThis.MaestroLogic, agent = agentOf(which);
  const list = Array.from(files || []);
  if (!list.length) return;
  if (!agent || !canImages(agent)) { toast(`${AGENT_LABEL[agent] || "This agent"} sessions cannot take images`); return; }
  if (which === "chat" && (state.sessions.get(state.current) || {}).archived_at) return;
  const notes = [];
  if (L.imageRoom(att[which].length, list.length) < list.length) notes.push(`At most ${L.IMG.maxImages} images per message`);
  for (const f of list) {
    if (!L.imageRoom(att[which].length, 1)) break;
    const name = f.name || "pasted image";
    const cls = L.classifyImage(f);
    if (cls === "svg") { notes.push(`${name}: SVG is not accepted (it can carry scripts); use PNG, JPEG, WebP or GIF`); continue; }
    if (cls === "other") { notes.push(`${name}: not an image`); continue; }
    const it = { key: ++attSeq, name, blob: null, url: null, width: 0, height: 0 };
    att[which].push(it); renderAtt(which);
    try { Object.assign(it, await prepareImage(f)); it.url = URL.createObjectURL(it.blob); }
    catch (e) { const i = att[which].indexOf(it); if (i >= 0) att[which].splice(i, 1); notes.push(`${name}: ${e.message}`); }
    renderAtt(which);
  }
  if (notes.length) toast(notes.join(" · "));
}

async function uploadAll(sessionId, items) {
  const ids = [];
  for (const it of items) {
    const r = await fetch(`/api/sessions/${sessionId}/attachments`, { method: "POST", credentials: "same-origin",
      headers: { "content-type": it.blob.type || "application/octet-stream" }, body: it.blob });
    if (r.status === 401) { showLogin(); throw new Error("unauthorized"); }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`${it.name}: ${j.error || r.statusText}`);
    ids.push(j.id);
  }
  return ids;
}
/** The new-session upload failed after the session was created: text and images move to that session's composer. */
function restoreCarry(id) {
  const c = att.carry;
  if (!c || c.id !== id || !c.failed) return;
  att.carry = null;
  $("msg").value = c.text; autosize($("msg")); att.chat = c.imgs; renderAtt("chat");
}

let fileFor = "chat";
function pickFiles(which) {
  const agent = agentOf(which);
  if (!agent || !canImages(agent)) { toast(`${AGENT_LABEL[agent] || "This agent"} sessions cannot take images`); return; }
  fileFor = which; $("file-in").click();
}
$("file-in").onchange = () => { const f = Array.from($("file-in").files || []); $("file-in").value = ""; addImages(fileFor, f); };
$("plus").onclick = () => pickFiles("chat");
$("new-plus").onclick = () => pickFiles("new");
for (const which of ["chat", "new"]) {
  $(ATT[which].ta).addEventListener("paste", (ev) => {
    const cd = ev.clipboardData; if (!cd) return;
    const files = globalThis.MaestroLogic.imageFiles(cd.items && cd.items.length ? cd.items : cd.files);
    // a copied spreadsheet range or web text also carries a picture of itself: text wins when there is any
    if (!files.length || cd.getData("text/plain").trim()) return;
    ev.preventDefault(); addImages(which, files);
  });
}
// Drop files anywhere in the window: onto the composer of the open view (a dropped file would otherwise navigate away from the app).
const hasFiles = (ev) => !!ev.dataTransfer && Array.from(ev.dataTransfer.types || []).includes("Files");
const dropTarget = () => (state.view === "chat" ? "chat" : state.view === "home" ? "new" : null);
const unmarkDrop = () => { for (const w of ["chat", "new"]) $(ATT[w].form).classList.remove("dragging"); };
document.addEventListener("dragover", (ev) => {
  if (!hasFiles(ev)) return;
  ev.preventDefault();
  const w = dropTarget(); unmarkDrop();
  if (w) { ev.dataTransfer.dropEffect = "copy"; $(ATT[w].form).classList.add("dragging"); }
});
document.addEventListener("dragleave", (ev) => { if (!ev.relatedTarget) unmarkDrop(); });
document.addEventListener("drop", (ev) => {
  if (!hasFiles(ev)) return;
  ev.preventDefault(); unmarkDrop();
  const w = dropTarget();
  if (w) addImages(w, globalThis.MaestroLogic.imageFiles(ev.dataTransfer.files));
});

function openLightbox(src) {
  $("lb-img").src = src; $("lb-open").href = src; $("lb").hidden = false; document.body.classList.add("modal"); $("lb-close").focus();
}
function closeLightbox() { $("lb").hidden = true; $("lb-img").removeAttribute("src"); document.body.classList.remove("modal"); }
$("lb-close").onclick = closeLightbox;
$("lb").addEventListener("click", (ev) => { if (ev.target === $("lb") || ev.target === $("lb-img")) closeLightbox(); });
document.addEventListener("keydown", (ev) => { if (ev.key === "Escape" && !$("lb").hidden) { ev.stopPropagation(); closeLightbox(); } }, true);

// ---- voice input (design §9.1): Web Speech API into the composer's text box. Tap to start, tap to stop; never sends. ----
// One recogniser at a time, bound to the view + session it was started in: anything that leaves them (or submits) calls voiceKill(),
// which detaches the recogniser before aborting it, so late results cannot land anywhere. Recognised text stays in the box.
const Speech = window.SpeechRecognition || window.webkitSpeechRecognition;
const VOICE = { chat: { ta: "msg", btn: "mic", row: "msg-voice" }, new: { ta: "new-msg", btn: "new-mic", row: "new-voice" } };
const voiceCumulative = /android/i.test(navigator.userAgent);
let voice = null; // { which, key, rec, st, guard, startedAt, heard, stopping, composing, pending, ended, timer, notice }
const voiceContext = () => state.view + ":" + (state.current || "");
const voiceLangNow = () => MaestroLogic.voiceLang(store.get("voiceLang"), navigator.language);

/** The line under the text box: listening indicator + language choice, or a short message. */
function voiceRow(which, o) {
  const row = $(VOICE[which].row);
  clearTimeout(row._t);
  row.textContent = ""; row.hidden = !o;
  if (!o) return;
  if (o.live) row.append(el("span", "voice-dot"));
  const text = el("span", "voice-text" + (o.error ? " err" : ""), o.text); text.setAttribute("role", o.error ? "alert" : "status");
  row.append(text);
  if (o.langs) {
    const box = el("span", "voice-langs"); box.setAttribute("role", "group"); box.setAttribute("aria-label", "Voice input language");
    for (const l of MaestroLogic.VOICE_LANGS) {
      const b = el("button", "voice-lang", l.label); b.type = "button"; b.lang = l.id;
      b.setAttribute("aria-pressed", String(l.id === voiceLangNow()));
      b.onmousedown = (e) => e.preventDefault(); // keep the text box focused
      b.onclick = () => voicePickLang(which, l.id);
      box.append(b);
    }
    row.append(box);
  }
  if (o.note) row.append(el("span", "voice-note", o.note));
  if (!o.live) row._t = setTimeout(() => voiceRow(which, null), 9000);
}
function voiceButton(which, on) {
  const b = $(VOICE[which].btn);
  b.setAttribute("aria-pressed", String(on));
  b.setAttribute("aria-label", on ? "Stop voice input" : "Start voice input"); b.title = on ? "Stop voice input" : "Voice input";
}
function voiceShowLive() {
  voiceRow(voice.which, { live: true, text: voice.stopping ? "Finishing\u2026" : "Listening\u2026", langs: !voice.stopping, note: voice.notice });
}

/** Write the recognised pieces into the text box without touching what the user typed. */
function voiceWrite(segments) {
  const v = voice, ta = $(VOICE[v.which].ta);
  if (v.composing) { v.pending = segments; return; } // an IME composition is open: writing now would break it
  if (ta.value !== v.st.value || ta.selectionStart !== v.st.caret || ta.selectionEnd !== v.st.caret) v.st = MaestroLogic.voiceRebase(v.st, ta.value, ta.selectionEnd);
  v.st = MaestroLogic.voiceHear(v.st, segments);
  if (ta.value !== v.st.value) {
    ta.value = v.st.value;
    autosize(ta);
    if (v.which === "chat") syncSend();
  }
  ta.setSelectionRange(v.st.caret, v.st.caret);
  if (v.st.caret === ta.value.length) ta.scrollTop = ta.scrollHeight;
}

/** Start a recogniser for the current dictation (the first one, and again after Chrome ends one on its own). */
function voiceListen() {
  const v = voice, rec = new Speech();
  const live = () => voice === v && v.rec === rec;
  rec.lang = voiceLangNow(); rec.continuous = true; rec.interimResults = true;
  v.rec = rec; v.startedAt = Date.now(); v.heard = false;
  v.st = { ...v.st, heard: [], skip: [], before: v.st.value.slice(0, v.st.caret), after: v.st.value.slice(v.st.caret) };
  rec.onresult = (ev) => {
    if (!live()) return;
    if (voiceContext() !== v.key || $(VOICE[v.which].ta).disabled) return voiceKill();
    v.heard = true;
    store.set("voiceNoticed", "1"); // the privacy hint is for the first use only
    voiceWrite(MaestroLogic.voiceSegments(Array.from(ev.results, (r) => (r[0] ? r[0].transcript : "")), voiceCumulative));
  };
  rec.onerror = (ev) => {
    if (!live() || ev.error === "no-speech") return; // silence: onend follows and decides about a restart
    const msg = MaestroLogic.voiceError(ev.error, rec.lang), which = v.which;
    voiceKill();
    if (msg) voiceRow(which, { error: true, text: msg, langs: ev.error === "language-not-supported" });
  };
  rec.onend = () => {
    if (!live()) return;
    if (v.composing) { v.ended = true; return; } // continue after the composition, so nothing heard is lost
    voiceEnded();
  };
  try { rec.start(); }
  catch { const which = v.which; voiceKill(); voiceRow(which, { error: true, text: "Voice input could not start. Try again." }); }
}
function voiceEnded() {
  const v = voice;
  if (v.stopping || voiceContext() !== v.key) return voiceKill();
  v.guard = MaestroLogic.voiceRestart(v.guard, { heard: v.heard, ms: Date.now() - v.startedAt });
  if (!v.guard.restart) { const which = v.which; voiceKill(); voiceRow(which, { text: "Stopped listening: no speech heard." }); return; }
  v.rec = null;
  v.timer = setTimeout(() => { if (voice === v) voiceListen(); }, 250);
}

function voiceStart(which) {
  const ta = $(VOICE[which].ta);
  if (!window.isSecureContext) return voiceRow(which, { error: true, text: "Voice input needs the HTTPS address of Maestro; this page was opened over plain http." });
  // while a message is being submitted the box is about to be cleared
  if (ta.disabled || (which === "chat" ? att.sending : $("new-send").disabled)) return;
  voiceKill();
  voice = { which, key: voiceContext(), rec: null, st: MaestroLogic.voiceBegin(ta.value, ta.selectionEnd), guard: null,
    notice: store.get("voiceNoticed") ? "" : "Chrome sends the audio to Google for recognition." };
  ta.setSelectionRange(voice.st.caret, voice.st.caret); // a selection is kept, not replaced
  voiceButton(which, true); voiceShowLive(); voiceListen();
}
/** The user's second tap: stop recording but still take the last words. */
function voiceStop() {
  const v = voice;
  if (!v) return;
  if (v.stopping || !v.rec) return voiceKill();
  v.stopping = true; voiceButton(v.which, false); voiceShowLive();
  v.timer = setTimeout(() => { if (voice === v) voiceKill(); }, 3000); // in case onend never comes
  try { v.rec.stop(); } catch { voiceKill(); }
}
/** Stop now; nothing arrives afterwards. */
function voiceKill() {
  const v = voice;
  if (!v) return;
  voice = null;
  clearTimeout(v.timer);
  if (v.rec) { v.rec.onresult = v.rec.onerror = v.rec.onend = null; try { v.rec.abort(); } catch {} }
  voiceButton(v.which, false); voiceRow(v.which, null);
}
function voicePickLang(which, lang) {
  store.set("voiceLang", lang);
  if (voice && voice.which === which) {
    const v = voice;
    clearTimeout(v.timer);
    if (v.rec) { v.rec.onresult = v.rec.onerror = v.rec.onend = null; try { v.rec.abort(); } catch {} }
    v.rec = null; v.guard = null; voiceShowLive();
    v.timer = setTimeout(() => { if (voice === v) voiceListen(); }, 250);
  } else voiceRow(which, null);
}
for (const which of ["chat", "new"]) {
  const b = $(VOICE[which].btn), ta = $(VOICE[which].ta);
  b.hidden = !Speech;
  b.onmousedown = (e) => e.preventDefault(); // do not steal focus (the on-screen keyboard would close)
  b.onclick = () => { if (voice && voice.which === which) voiceStop(); else voiceStart(which); };
  ta.addEventListener("compositionstart", () => {
    if (!voice || voice.which !== which) return;
    voice.st = MaestroLogic.voiceRebase(voice.st, ta.value, ta.selectionEnd); voice.composing = true;
  });
  ta.addEventListener("compositionend", () => {
    const v = voice;
    if (!v || v.which !== which || !v.composing) return;
    setTimeout(() => { // after the composed text is in the box
      if (voice !== v) return;
      v.composing = false;
      v.st = { ...MaestroLogic.voiceRebase(v.st, ta.value, ta.selectionEnd), heard: v.st.heard, skip: v.st.skip };
      if (v.pending) { voiceWrite(v.pending); v.pending = null; }
      if (v.ended) { v.ended = false; voiceEnded(); }
    }, 0);
  });
}
document.addEventListener("visibilitychange", () => { if (document.hidden) voiceKill(); });
window.addEventListener("pagehide", voiceKill);

// ---- layout: views, sidebar drawer / collapse, right panel ----
function show(view) {
  state.view = view;
  if (voice && voice.key !== voiceContext()) voiceKill(); // another view or session
  setTimeout(() => { try { renderQuotaBanner(); } catch {} }, 0);
  for (const v of ["login", "home", "chat", "inbox"]) $(v).hidden = v !== view;
  document.body.classList.toggle("anon", view === "login");
  document.body.classList.toggle("in-chat", view === "chat");
  if (view !== "chat") { $("title").textContent = view === "home" ? "New session" : view === "inbox" ? "Inbox" : "Maestro"; setPanel(false, true); }
  $("panel-toggle").hidden = view !== "chat";
  if (view !== "chat") { $("mode-badge").hidden = true; $("role-tag").hidden = true; }
  $("title-btn").classList.toggle("static", view !== "chat");
}
function showLogin() { show("login"); if (state.es) { state.es.close(); state.es = null; } }

const body = document.body;
function setDrawer(open) { body.classList.toggle("sb-open", open); syncBackdrop(); }
function syncBackdrop() {
  const overlayPanel = body.classList.contains("panel-open") && window.matchMedia("(max-width: 1100px)").matches;
  $("backdrop").hidden = !(body.classList.contains("sb-open") && isNarrow()) && !overlayPanel;
}
$("open-sidebar").onclick = () => {
  if (isNarrow()) setDrawer(!body.classList.contains("sb-open"));
  else { body.classList.remove("sb-collapsed"); store.set("sbCollapsed", ""); }
};
$("sb-collapse").onclick = () => {
  if (isNarrow()) setDrawer(false);
  else { body.classList.add("sb-collapsed"); store.set("sbCollapsed", "1"); }
};
if (store.get("sbCollapsed")) body.classList.add("sb-collapsed");
$("backdrop").onclick = () => { setDrawer(false); setPanel(false, true); };
function setPanel(open, keepPref) {
  body.classList.toggle("panel-open", open);
  $("panel").hidden = !open;
  $("panel-toggle").setAttribute("aria-pressed", String(open));
  if (!keepPref && !window.matchMedia("(max-width: 1100px)").matches) store.set("panelOpen", open ? "1" : "");
  syncBackdrop();
}
$("panel-toggle").onclick = () => setPanel(!body.classList.contains("panel-open"));
$("panel-close").onclick = () => setPanel(false);
window.addEventListener("resize", syncBackdrop);
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!$("dlg").hidden) return closeDlg();
  if (!$("ho").hidden) return closeHandoff();
  if (!$("fsb").hidden) return closeFsb();
  closeMenu(true); closePops(); $("quota-pop").hidden = true; setDrawer(false);
});

// Keep the app exactly as tall as the visual viewport so the composer stays above the on-screen keyboard.
if (window.visualViewport) {
  const vv = window.visualViewport;
  const fit = () => { document.documentElement.style.setProperty("--app-h", vv.height + "px"); if (vv.offsetTop === 0) window.scrollTo(0, 0); };
  vv.addEventListener("resize", fit); fit();
}

// ---- popover menu: one component for the composer chips and the session action menus ----
// items: { title|label, desc?, hint?, checked?, disabled?, danger?, run } | { sep: true } | { header: "text" }.
// o: { onPick(item), title, radio } . Closes on pick, Esc, Tab, outside click, scroll, resize; arrow keys / Home / End / Enter / Space work.
const pmState = { items: [], idx: -1 };
function pmSetIdx(i, scroll) {
  const m = $("menu"), rows = m.querySelectorAll(".pm-item");
  pmState.idx = i;
  for (const r of rows) r.classList.toggle("hi", Number(r.dataset.i) === i);
  const cur = m.querySelector(".pm-item.hi");
  if (cur) { m.setAttribute("aria-activedescendant", cur.id); if (scroll) cur.scrollIntoView({ block: "nearest" }); } else m.removeAttribute("aria-activedescendant");
}
function pmPick(i) {
  const it = pmState.items[i]; if (!it || it.sep || it.header || it.disabled) return;
  const m = $("menu"), pick = m._onPick;
  closeMenu(true);
  if (it.run) it.run(); else if (pick) pick(it);
}
function popMenu(anchor, items, o = {}) {
  const m = $("menu");
  if (!m.hidden && m._anchor === anchor) { closeMenu(true); return; } // second click on the same trigger toggles
  closeMenu();
  items = items.filter(Boolean).map((it) => ({ ...it, title: it.title ?? it.label }));
  pmState.items = items;
  m.textContent = ""; m.className = "menu"; m._onPick = o.onPick || null;
  const radio = !!o.radio || items.some((it) => it.checked);
  m.classList.toggle("has-check", radio);
  m.setAttribute("aria-label", o.title || o.label || "Menu");
  if (o.title) m.append(el("div", "pm-head", o.title));
  items.forEach((it, i) => {
    if (it.sep) { const d = el("div", "pm-sep"); d.setAttribute("role", "separator"); m.append(d); return; }
    if (it.header) { m.append(el("div", "pm-head", it.header)); return; }
    const b = el("button", "pm-item" + (it.danger ? " danger" : "")); b.type = "button"; b.id = "pm-" + i; b.dataset.i = String(i);
    b.setAttribute("role", radio ? "menuitemradio" : "menuitem"); b.tabIndex = -1;
    if (radio) b.setAttribute("aria-checked", String(!!it.checked));
    if (it.disabled) b.setAttribute("aria-disabled", "true");
    const ck = el("span", "pm-ck"); if (it.checked) ck.append(icon("check"));
    const tx = el("span", "pm-tx"); tx.append(el("span", "pm-t", it.title));
    if (it.desc) { tx.append(el("span", "pm-d", it.desc)); b.title = it.desc; }
    b.append(ck, tx);
    if (it.hint || it.num) b.append(el("span", "pm-hint", it.hint ?? String(it.num)));
    b.onclick = (ev) => { ev.stopPropagation(); pmPick(i); };
    b.onmouseenter = () => { if (!it.disabled) pmSetIdx(i); };
    m.append(b);
  });
  m._anchor = anchor; m.hidden = false;
  anchor.setAttribute("aria-expanded", "true");
  placeMenu(m, anchor);
  // initial highlight: the current choice, else the first enabled entry
  const cur = items.findIndex((it) => it.checked && !it.disabled);
  pmSetIdx(cur >= 0 ? cur : MaestroLogic.menuStep(items, -1, 1), true);
  m.focus({ preventScroll: true });
}
function placeMenu(m, anchor) {
  const vv = window.visualViewport, vw = window.innerWidth, vh = vv ? vv.height : window.innerHeight;
  m.style.maxHeight = ""; m.classList.remove("up");
  const r = anchor.getBoundingClientRect(), mw = m.offsetWidth, mh = m.offsetHeight;
  const below = vh - r.bottom - 12, above = r.top - 12;
  const up = mh > below && above > below;           // open upward when it does not fit below (composer at the bottom of the screen)
  const room = Math.max(120, up ? above : below), h = Math.min(mh, room);
  if (h < mh) m.style.maxHeight = h + "px";
  m.classList.toggle("up", up);
  m.style.left = Math.max(8, Math.min(r.left, vw - mw - 8)) + "px";
  m.style.top = Math.max(8, up ? r.top - 6 - h : r.bottom + 6) + "px";
}
function closeMenu(refocus) {
  const m = $("menu");
  if (m.hidden) return;
  m.hidden = true; m.textContent = "";
  const a = m._anchor; m._anchor = null;
  if (a) { a.setAttribute("aria-expanded", "false"); if (refocus && document.contains(a) && !a.disabled && a.offsetParent !== null) a.focus({ preventScroll: true }); }
}
$("menu").addEventListener("keydown", (e) => {
  const L = MaestroLogic, items = pmState.items;
  if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); pmSetIdx(L.menuStep(items, pmState.idx, e.key === "ArrowDown" ? 1 : -1), true); }
  else if (e.key === "Home" || e.key === "End") { e.preventDefault(); pmSetIdx(L.menuStep(items, e.key === "Home" ? items.length : -1, e.key === "Home" ? 1 : -1), true); }
  else if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pmPick(pmState.idx); }
  else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeMenu(true); }
  else if (e.key === "Tab") closeMenu();
  else if (/^[1-9]$/.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey) { // numbered entries (the mode menu): the digit picks the visible entry
    const i = items.findIndex((it) => it.num === Number(e.key));
    if (i >= 0) { e.preventDefault(); pmPick(i); }
  }
});
const openMenu = popMenu;
document.addEventListener("click", (ev) => {
  const m = $("menu");
  if (!m.hidden && !m.contains(ev.target) && !(m._anchor && m._anchor.contains(ev.target))) closeMenu();
  const qp = $("quota-pop");
  if (!qp.hidden && !qp.contains(ev.target) && !ev.target.closest(".quota")) qp.hidden = true;
  for (const id of ["pop-cwd", "pop-name"]) {
    const p = $(id);
    if (!p.hidden && !p.contains(ev.target) && !ev.target.closest("#chip-cwd, #new-more") && $("fsb").hidden) p.hidden = true;
  }
});
window.addEventListener("resize", () => closeMenu());
document.addEventListener("scroll", (ev) => { if (!$("menu").hidden && !$("menu").contains(ev.target)) closeMenu(); }, true);

/** Chip + hidden <select> pair: the select keeps the value (every existing handler reads it), the chip opens the popover and writes the choice back. */
const EFFORT_DESC = { default: "The model's own default effort", minimal: "Almost no reasoning, fastest", low: "Quick answers, little reasoning", medium: "Balanced speed and depth",
  high: "Thorough reasoning for harder tasks", xhigh: "Very deep reasoning, slower and costlier", max: "Deepest reasoning, slowest and costliest" };
function bindChoice(chipId, selId, title, numbered = false) {
  const chip = $(chipId), sel = $(selId);
  chip.onclick = () => {
    if (chip.disabled) return;
    const items = [...sel.options].map((o, i) => ({ ...(numbered ? { num: i + 1 } : {}), value: o.value, title: o.dataset.title || o.dataset.short || o.textContent, desc: o.dataset.desc || "", checked: o.value === sel.value, disabled: o.disabled }));
    popMenu(chip, items, { title, radio: true, onPick: (it) => { if (sel.value !== it.value) { sel.value = it.value; sel.dispatchEvent(new Event("change")); } } });
  };
}

/** Popover with several sections (headers) that each mirror a hidden <select>; a pick writes the select and fires its change event. */
function selSection(items, header, sel) {
  if (items.length) items.push({ sep: true });
  items.push({ header });
  for (const o of sel.options) items.push({ title: o.dataset.title || o.dataset.short || o.textContent, desc: o.dataset.desc || "", checked: o.value === sel.value, disabled: o.disabled,
    run: () => { if (sel.value !== o.value) { sel.value = o.value; sel.dispatchEvent(new Event("change")); } } });
}

// A real process (or a queue slot) behind the session; "idle" alone just means "nothing happening".
const hasProc = (x) => !x.archived_at && (x.status === "queued" || !!(x.runtime && (x.runtime.live || x.runtime.starting)));
function sessionActions(s) {
  const live = tree.desc(s.id).filter(hasProc).length;
  const selfLive = hasProc(s);
  const parent = s.parent_session_id && state.sessions.get(s.parent_session_id);
  const arch = !!s.archived_at;
  const groups = [
    [{ label: "Rename", run: () => renameDialog(s.id) }],
    [{ label: "Continue in new session…", run: () => openHandoff(s.id) },
      parent && { label: `Open parent: ${parent.name}`, run: () => { location.hash = "s=" + parent.id; } },
      s.id === state.current && { label: "Session info", run: () => setPanel(true) },
      { label: "Copy session id", run: () => copyText(s.id).then((ok) => toast(ok ? "Session id copied" : "Copy failed")) }],
    arch ? [] : [s.role === "chat" && s.agent !== "codex" && { label: s.dev_mode ? "Disable dev mode" : "Enable dev mode", run: () => toggleDev(s.id) },
      { label: live ? "Stop process (sub-sessions keep running)" : "Stop process", run: () => stopSession(s.id) },
      live && { label: `Stop with ${live} sub-session${live === 1 ? "" : "s"}`, danger: true, run: () => stopSession(s.id, true) }],
    [{ label: s.notify_muted ? "Unmute Slack notifications" : "Mute Slack notifications", desc: "Slack only: this session still shows up in the Inbox", run: () => muteSession(s.id, !s.notify_muted) }],
    [arch ? { label: "Unarchive", run: () => unarchiveSession(s.id) } : { label: "Archive", run: () => archiveDialog(s.id) },
      { label: "Delete", danger: true, disabled: selfLive || live > 0, desc: selfLive || live > 0 ? "Stop it first (it or a sub-session is running)" : "", run: () => deleteDialog(s.id) }],
  ];
  const out = [];
  for (const g of groups) { const items = g.filter(Boolean); if (!items.length) continue; if (out.length) out.push({ sep: true }); out.push(...items); }
  return out;
}

async function muteSession(id, muted) {
  try {
    const r = await api("POST", `/api/sessions/${id}/notify-mute`, { muted });
    state.sessions.set(id, { ...state.sessions.get(id), ...r });
    toast(muted ? "Slack notifications muted for this session" : "Slack notifications on for this session");
  } catch (e) { toast(e.message); }
}

// ---- Inbox (in-app notifications, design §8.6): approvals, questions, reports, errors, usage limits; Slack is an optional extra ----
const IB = MaestroLogic;
async function loadInbox() {
  try {
    const r = await api("GET", "/api/inbox?limit=200");
    state.inbox = r.items; state.inboxCounts = r.counts;
    renderInboxAll();
  } catch {}
}
function onInboxMessage(msg) {
  state.inbox = IB.inboxApply(state.inbox, msg);
  if (msg.counts) state.inboxCounts = msg.counts;
  if (msg.type === "new") for (const it of msg.items || []) browserPopup(it);
  renderInboxAll();
}
function renderInboxAll() {
  renderInboxBadge(); renderAwaiting();
  if (state.view === "inbox") renderInbox();
  if (state.view === "home") renderHomeNeeds();
}
function renderInboxBadge() {
  const b = $("inbox-badge"), n = state.inboxCounts.unread;
  b.textContent = ""; b.hidden = n <= 0;
  if (n > 0) { b.append(el("span", "ib-nbadge", n > 99 ? "99+" : String(n))); }
  $("nav-notify").title = n > 0 ? `Inbox: ${n} unread` : "Inbox: approvals, questions and results that need you";
  if (state.view === "inbox") $("nav-notify").setAttribute("aria-current", "page"); else $("nav-notify").removeAttribute("aria-current");
}
async function inboxMarkRead(ids) {
  const fresh = state.inbox.filter((x) => ids.includes(x.id) && !x.read_at);
  if (!fresh.length) return;
  const now = new Date().toISOString(), set = new Set(fresh.map((x) => x.id));
  state.inboxCounts = { ...state.inboxCounts, unread: Math.max(0, state.inboxCounts.unread - fresh.filter(IB.inboxUnread).length) };
  state.inbox = state.inbox.map((x) => (set.has(x.id) ? { ...x, read_at: now } : x));
  renderInboxAll();
  try { const r = await api("POST", "/api/inbox/read", { ids: [...set] }); state.inboxCounts = r.counts; renderInboxAll(); } catch (e) { toast(e.message); loadInbox(); }
}
/** Open the session of an item; for an open approval/question the card is scrolled into view once the session is shown. */
function openInboxItem(it) {
  inboxMarkRead([it.id]);
  if (!it.session_id) return;
  if (!state.sessions.has(it.session_id)) { toast("That session no longer exists"); return; }
  // an open request of a sub-session is answered in its parent's dock (nearest ancestor); everything else opens the item's own session
  const t = IB.inboxPage([...state.sessions.values()], it);
  state.focusReq = it.status === "open" && it.request_id ? { sid: t.page, owner: t.owner, req: it.request_id, tries: 0 } : null;
  if (t.inDock) state.expandDock = t.page;
  if (isNarrow()) setDrawer(false);
  if (location.hash === "#s=" + t.page && state.view === "chat") { renderDock(); focusRequest(); }
  else location.hash = "s=" + t.page;
}
function focusRequest() {
  const f = state.focusReq;
  if (!f || state.current !== f.sid || state.view !== "chat") return;
  const inDock = f.owner && f.owner !== f.sid;
  if (inDock && f.tries === 0) { dock.open = true; renderDock(); }
  const card = [...document.querySelectorAll(".approval")].find((c) => c.dataset.req === f.req && (c.dataset.sid || f.sid) === (f.owner || f.sid));
  if (!card && inDock && f.tries === 2 && !dock.expanded) { dock.expanded = true; renderDock(); } // beyond the first few: show them all
  if (card) { state.focusReq = null; card.scrollIntoView({ block: "center", behavior: "smooth" }); card.classList.add("ib-flash"); setTimeout(() => card.classList.remove("ib-flash"), 2200); return; }
  if (++f.tries < 12) setTimeout(focusRequest, 150); else state.focusReq = null;
}

function inboxRow(it) {
  const k = IB.inboxKind(it.kind), resolved = it.status === "resolved";
  const row = el("button", "ib-row" + (resolved ? " resolved" : "") + (IB.inboxUnread(it) ? " unread" : "") + (IB.inboxNeedsYou(it) ? " needs" : "")); row.type = "button";
  row.dataset.id = String(it.id); row.dataset.kind = it.kind;
  const ic = el("span", "ib-ic k-" + it.kind); ic.append(icon(k.icon));
  const main = el("span", "ib-main");
  const top = el("span", "ib-top");
  top.append(el("span", "ib-sess", it.session_name || (it.kind === "quota" ? "Usage limits" : "Maestro")));
  if (it.project) top.append(el("span", "ib-proj", it.project));
  if (it.agent) top.append(el("span", "ib-agent", AGENT_LABEL[it.agent] || it.agent));
  if (it.risk && it.kind === "approvals") top.append(el("span", "risk-badge " + it.risk, ({ low: "Low risk", medium: "Medium risk", high: "High risk" })[it.risk] || it.risk));
  main.append(top, el("span", "ib-sum", it.summary));
  const meta = el("span", "ib-meta");
  meta.append(el("span", "ib-time", IB.relTime(it.created_at)));
  if (resolved) meta.append(el("span", "ib-state", "Resolved"));
  else if (IB.inboxUnread(it)) meta.append(el("span", "ib-dot"));
  row.append(ic, main, meta);
  row.title = new Date(it.created_at).toLocaleString() + (resolved && it.resolved_at ? ` (resolved ${new Date(it.resolved_at).toLocaleString()})` : "");
  row.onclick = () => openInboxItem(it);
  return row;
}
function renderInbox() {
  const chips = $("ib-chips"); chips.textContent = "";
  const all = el("button", "ib-chip" + (state.inboxKinds.size ? "" : " on"), "All"); all.type = "button"; all.setAttribute("aria-pressed", String(!state.inboxKinds.size));
  all.onclick = () => { state.inboxKinds.clear(); renderInbox(); };
  chips.append(all);
  for (const k of IB.INBOX_KINDS) {
    const on = state.inboxKinds.has(k.id), b = el("button", "ib-chip" + (on ? " on" : ""), k.label); b.type = "button"; b.setAttribute("aria-pressed", String(on));
    b.onclick = () => { if (on) state.inboxKinds.delete(k.id); else state.inboxKinds.add(k.id); renderInbox(); };
    chips.append(b);
  }
  const g = IB.inboxGroups(state.inbox, state.inboxKinds), list = $("ib-list"); list.textContent = "";
  const section = (title, items, cls) => {
    const h = el("h2", "ib-gh " + cls); h.append(el("span", null, title), el("span", "ib-gn", String(items.length))); list.append(h);
    const box = el("div", "ib-group"); for (const it of items) box.append(inboxRow(it)); list.append(box);
  };
  if (g.needs.length) section("Needs you", g.needs, "needs");
  if (g.recent.length) section(g.needs.length ? "Recent activity" : "Recent activity", g.recent, "recent");
  if (!g.needs.length && !g.recent.length) list.append(el("p", "ib-empty", state.inbox.length ? "Nothing matches this filter." : "Nothing needs you right now. Approval requests, questions and results from your sessions show up here."));
  $("ib-readall").disabled = !state.inboxCounts.unread;
  $("ib-clear").disabled = !state.inbox.some((i) => i.status === "resolved" || (i.status === "info" && i.read_at));
}
function showInbox() {
  state.current = null; closeMenu(); show("inbox"); renderSessions(); renderInboxBadge(); renderInbox(); renderInboxSettings();
  loadInbox();
}
$("ib-readall").onclick = async () => {
  try { const r = await api("POST", "/api/inbox/read", { all: true }); state.inboxCounts = r.counts; const now = new Date().toISOString(); state.inbox = state.inbox.map((x) => (x.read_at ? x : { ...x, read_at: now })); renderInboxAll(); }
  catch (e) { toast(e.message); }
};
$("ib-clear").onclick = async () => {
  try { await api("POST", "/api/inbox/clear", {}); await loadInbox(); toast("Cleared resolved and read items"); }
  catch (e) { toast(e.message); }
};
setInterval(() => { if (state.view === "inbox" && !document.hidden) renderInbox(); }, 60_000); // relative times

// Home page overview: the open approvals/questions (max 5) under the new-session form.
function renderHomeNeeds() {
  const box = $("home-needs"), items = IB.inboxOverview(state.inbox, 5);
  box.hidden = !items.length; box.textContent = "";
  if (!items.length) return;
  const h = el("h2", "ib-gh needs"); h.append(el("span", null, "Needs you"), el("span", "ib-gn", String(state.inboxCounts.needs)));
  box.append(h);
  for (const it of items) box.append(inboxRow(it));
  if (state.inboxCounts.needs > items.length) { const more = el("button", "ib-more", `Show all in the Inbox (${state.inboxCounts.needs})`); more.type = "button"; more.onclick = () => { location.hash = "inbox"; }; box.append(more); }
}

// Browser notifications (Web Notification API): opt-in, only in a secure context, only while the page is hidden.
const browserNotifyOn = () => store.get("browserNotify") === "1" && window.isSecureContext && "Notification" in window && Notification.permission === "granted";
function browserPopup(it) {
  try {
    if (!document.hidden || !browserNotifyOn() || !IB.inboxWantsPopup(it)) return;
    const n = new Notification(`${it.session_name || "Maestro"} · ${IB.inboxKind(it.kind).label}`, { body: it.summary, tag: "maestro-inbox-" + it.id });
    n.onclick = () => { window.focus(); openInboxItem(it); n.close(); };
  } catch {}
}
function renderInboxSettings() {
  const box = $("ib-browser"); box.textContent = "";
  box.append(el("h3", null, "Browser notifications"));
  if (!window.isSecureContext) {
    box.append(para("Not available on this address. Browsers only allow notifications on a secure context: https, or localhost. Plain http over Tailscale (http://100.x.x.x:7777) is not one. Open Maestro on localhost, or turn on HTTPS (docs/https.md), and the toggle appears here.", "note"));
  } else if (!("Notification" in window)) {
    box.append(para("This browser does not support notifications.", "note"));
  } else {
    const lab = el("label", "ib-toggle"); const cb = el("input"); cb.type = "checkbox"; cb.checked = browserNotifyOn();
    const msg = el("span", "note");
    cb.onchange = async () => {
      if (!cb.checked) { store.set("browserNotify", ""); msg.textContent = "Off."; return; }
      let perm = Notification.permission;
      if (perm === "default") { try { perm = await Notification.requestPermission(); } catch { perm = "denied"; } } // asked only now, on your click
      if (perm === "granted") { store.set("browserNotify", "1"); msg.textContent = "On: approvals, questions and failures pop up while this tab is hidden and open."; }
      else { cb.checked = false; store.set("browserNotify", ""); msg.textContent = "The browser did not allow notifications; change it in the site settings."; }
    };
    lab.append(cb, document.createTextNode(" Show a browser notification for approvals, questions and failures while this tab is in the background"));
    box.append(lab, msg);
    box.append(para("Works while the page is open (also hidden). Closed tabs get nothing: there is no push service.", "note"));
  }
  box.append(para("Per-session mute (session menu: Mute Slack notifications) silences Slack only; the Inbox always lists every session.", "note"));
}

// Slack (optional, default off): status, event kinds, test message. Loaded when the section is opened.
async function renderSlackSettings() {
  const body = $("ib-slack-body"); body.textContent = "";
  let info;
  try { info = await api("GET", "/api/notify"); } catch (e) { body.append(para(e.message, "err")); return; }
  const on = info.configured;
  $("ib-slack-sum").textContent = `Slack (optional, ${on ? "on" : "off"})`;
  body.append(para(on ? `Slack is on: ${info.mode === "webhook" ? "incoming webhook (one post per event, no threads)" : `channel ${info.channel}, one thread per session`}. ${info.link ? "Messages link back to the session." : "No links (set MAESTRO_PUBLIC_URL)."} ${info.detail ? "Command/path detail is ON." : "Summaries only, no commands or file content."}` : `Slack is off (${info.status}). It is optional and not needed for the Inbox. See docs/slack-setup.md.`, "note"));
  if (info.problem) body.append(para(info.problem, "warn"));
  if (!on) return;
  const boxes = {};
  for (const k of Object.keys(info.labels || {})) {
    const lab = el("label", "ib-toggle"); const cb = el("input"); cb.type = "checkbox"; cb.checked = !!info.kinds[k]; boxes[k] = cb; lab.append(cb, document.createTextNode(" " + info.labels[k])); body.append(lab);
  }
  const st = info.stats || {};
  body.append(para(`Sent ${st.sent || 0}, failed ${st.failed || 0}, suppressed by rate limit ${st.suppressed || 0}${st.lastError ? `, last error: ${st.lastError}` : ""}.`, "note"));
  const save = el("button", "btn", "Save"), test = el("button", "btn", "Send test message"), res = el("span", "muted");
  save.type = test.type = "button";
  save.onclick = async () => { try { await api("POST", "/api/notify/settings", { kinds: Object.fromEntries(Object.entries(boxes).map(([k, cb]) => [k, cb.checked])) }); toast("Slack settings saved"); } catch (e) { toast(e.message); } };
  test.onclick = async () => {
    test.disabled = true; res.textContent = "Sending…";
    try { await api("POST", "/api/notify/test", {}); res.textContent = "Sent."; } catch (e) { res.textContent = "Failed: " + e.message; }
    test.disabled = false;
  };
  const row = el("div", "ib-actions"); row.append(save, test, res); body.append(row);
}
$("ib-slack").addEventListener("toggle", () => { if ($("ib-slack").open) renderSlackSettings(); });

// ---- modal dialog (rename, archive and delete confirmations) ----
let dlgState = null;
function openDlg(o) {
  // o: { title, body(node), ok, danger, focusCancel, onOk(): Promise, okDisabled }
  dlgState = o;
  $("dlg-title").textContent = o.title;
  const b = $("dlg-body"); b.textContent = ""; b.append(o.body);
  $("dlg-err").textContent = "";
  const ok = $("dlg-ok"); ok.textContent = o.ok || "OK"; ok.className = "btn " + (o.danger ? "danger" : "primary"); ok.disabled = !!o.okDisabled;
  $("dlg").hidden = false; document.body.classList.add("modal");
  setTimeout(() => { const f = o.focus || (o.focusCancel ? $("dlg-cancel") : ok); if (f && !f.disabled) f.focus(); }, 0);
}
function closeDlg() { $("dlg").hidden = true; dlgState = null; document.body.classList.remove("modal"); }
$("dlg-x").onclick = closeDlg; $("dlg-cancel").onclick = closeDlg;
$("dlg").addEventListener("click", (e) => { if (e.target === $("dlg")) closeDlg(); });
$("dlg-ok").onclick = async () => {
  const o = dlgState; if (!o) return;
  $("dlg-ok").disabled = true; $("dlg-err").textContent = "";
  try { await o.onOk(); if (dlgState === o) closeDlg(); }
  catch (e) { $("dlg-err").textContent = e.message; $("dlg-ok").disabled = false; }
};
const plural1 = (n, one, many) => `${n} ${n === 1 ? one : many}`;
function para(text, cls) { return el("p", cls, text); }

function renameDialog(id) {
  const s = state.sessions.get(id); if (!s) return;
  const body = el("div"); const inp = el("input"); inp.type = "text"; inp.value = s.name; inp.maxLength = 100; inp.setAttribute("aria-label", "Session name");
  inp.autocapitalize = "off"; body.append(inp);
  inp.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); $("dlg-ok").click(); } });
  openDlg({ title: "Rename session", body, ok: "Rename", focus: inp,
    onOk: async () => { const n = inp.value.trim(); if (!n) throw new Error("Enter a name"); if (n === s.name) return; const r = await api("PATCH", `/api/sessions/${id}`, { name: n }); state.sessions.set(id, { ...state.sessions.get(id), ...r }); renderSessions(); if (state.current === id) renderHead(); } });
  setTimeout(() => inp.select(), 0);
}

function archiveDialog(id) {
  const s = state.sessions.get(id); if (!s) return;
  const kids = tree.desc(id).filter((x) => !x.archived_at);
  const running = [s, ...kids].filter(hasProc);
  const body = el("div");
  body.append(para(`Archive "${s.name}"${kids.length ? ` and its ${plural1(kids.length, "sub-session", "sub-sessions")}` : ""}?`));
  const ul = el("ul");
  ul.append(el("li", null, "They leave the project list, Recents and Needs input and move to the Archived section at the bottom of the sidebar."));
  ul.append(el("li", null, "Nothing is deleted: the history stays searchable and you can unarchive at any time."));
  ul.append(el("li", null, "An archived session never wakes up and cannot receive messages."));
  body.append(ul);
  if (running.length) body.append(para(`${plural1(running.length, "session is", "sessions are")} still running or idle with a live process (${running.slice(0, 4).map((x) => x.name).join(", ")}${running.length > 4 ? ", …" : ""}); ${running.length === 1 ? "it" : "they"} will be stopped first.`, "warn"));
  openDlg({ title: "Archive session", body, ok: "Archive",
    onOk: async () => { await api("POST", `/api/sessions/${id}/archive`, { stop: true }); await refreshSessions(); toast(`Archived ${plural1(kids.length + 1, "session", "sessions")}`); } });
}
async function unarchiveSession(id) {
  try { await api("POST", `/api/sessions/${id}/unarchive`, {}); await refreshSessions(); toast("Unarchived"); }
  catch (e) { toast(e.message); }
}

async function deleteDialog(id) {
  const s = state.sessions.get(id); if (!s) return;
  const body = el("div"); body.append(el("p", "muted", "Checking what will be deleted…"));
  let pv = null;
  openDlg({ title: "Delete session permanently", body, ok: "Delete permanently", danger: true, okDisabled: true, focusCancel: true,
    onOk: async () => {
      const rm = !!(pv && pv.can_remove_worktrees && body.querySelector("#dlg-rmwt") && body.querySelector("#dlg-rmwt").checked);
      const r = await api("DELETE", `/api/sessions/${id}${rm ? "?remove_worktree=1" : ""}`);
      dropSessions(r.deleted || [id]);
      toast(`Deleted ${plural1((r.deleted || [id]).length, "session", "sessions")}` + (rm ? `, ${r.worktrees_removed} worktree removed` : "") + (r.worktree_errors && r.worktree_errors.length ? `. Worktree problem: ${r.worktree_errors[0]}` : ""));
    } });
  try { pv = await api("GET", `/api/sessions/${id}/delete-preview`); }
  catch (e) { body.textContent = ""; body.append(para(e.message, "warn")); return; }
  if (!dlgState) return;
  body.textContent = "";
  body.append(para(`This permanently deletes, and cannot be undone:`));
  const ul = el("ul");
  ul.append(el("li", null, `the session "${pv.name}"`));
  ul.append(el("li", null, `its event log and approvals: ${pv.events} stored event${pv.events === 1 ? "" : "s"} (messages, tool calls, approval requests and answers) of it${pv.sub_sessions ? " and its sub-sessions" : ""}`));
  if (pv.sub_sessions) ul.append(el("li", null, `${plural1(pv.sub_sessions, "sub-session", "sub-sessions")} with it${pv.sub_session_names.length ? ": " + pv.sub_session_names.join(", ") + (pv.sub_sessions > pv.sub_session_names.length ? ", …" : "") : ""}`));
  body.append(ul);
  body.append(para("Not deleted: your project files" + (pv.worktrees.length ? ", and by default the worktree and branch" : "") + ".", "keep"));
  if (pv.continued_by) body.append(para(`${plural1(pv.continued_by, "session was", "sessions were")} continued from this one; ${pv.continued_by === 1 ? "it keeps" : "they keep"} working but lose the "continued from" link.`, "keep"));
  if (pv.worktrees.length) {
    if (pv.can_remove_worktrees) {
      const lab = el("label", "opt"); const cb = el("input"); cb.type = "checkbox"; cb.id = "dlg-rmwt";
      const tx = el("span"); tx.append("Also remove the worktree and branch");
      for (const w of pv.worktrees) tx.append(el("small", null, `${w.path} · ${w.branch}: clean, fully merged`));
      lab.append(cb, tx); body.append(lab);
    } else {
      body.append(para("The worktree and branch will be kept: " + pv.worktrees.filter((w) => !w.removable).map((w) => `${w.session} (${w.branch}): ${w.reason}`).join("; ") + ".", "warn"));
    }
  }
  body.append(para("A copy of the database is saved first (once per daemon run).", "keep"));
  if (pv.running.length) { body.append(para(`Stop ${pv.running.join(", ")} first: ${pv.running.length === 1 ? "it is" : "they are"} still running.`, "warn")); $("dlg-ok").disabled = true; }
  else $("dlg-ok").disabled = false;
}
/** Remove deleted sessions from the client state; leave a deleted session that is open. */
function dropSessions(ids) {
  for (const i of ids) state.sessions.delete(i);
  state.approvals = state.approvals.filter((a) => !ids.includes(a.sessionId));
  renderAwaiting(); renderSessions();
  if (ids.includes(state.current)) { state.current = null; location.hash = "new"; route(); }
}

async function toggleDev(id) {
  const s = state.sessions.get(id);
  if (!confirm(`${s.dev_mode ? "Disable" : "Enable"} dev mode? The process restarts and resumes on the next message.`)) return;
  try { const n = await api("POST", `/api/sessions/${id}/dev-mode`, { enabled: !s.dev_mode }); state.sessions.set(id, { ...s, ...n }); renderHead(); renderSessions(); }
  catch (e) { toast(e.message); }
}
function stopSession(id, cascade) { api("POST", `/api/sessions/${id}/stop`, cascade ? { cascade: true } : undefined).catch((e) => toast(e.message)); }
$("title-btn").onclick = () => { const s = state.sessions.get(state.current); if (s && state.view === "chat") openMenu($("title-btn"), sessionActions(s)); };
$("dev-toggle").onclick = () => toggleDev(state.current);
$("stop").onclick = () => stopSession(state.current);

// ---- login (token may arrive once in the URL fragment, which is never sent to the server) ----
$("login-form").onsubmit = async (ev) => { ev.preventDefault(); await login($("token").value); };
async function login(token) {
  try { await api("POST", "/api/login", { token }); $("login-err").textContent = ""; await boot(); }
  catch (e) { $("login-err").textContent = e.message; }
}

// ---- quota chip + awaiting count ----
function pct(x) { return x == null ? "--" : Math.round(x * 100) + "%"; }
function renderQuota() {
  renderQuotaBanner();
  const agents = Object.keys(state.quota || {}).filter((a) => state.quota[a] && state.quota[a].windows && state.quota[a].windows.length);
  let top = null;
  for (const a of agents) for (const w of state.quota[a].windows) if (!top || w.used > top.used) top = { agent: a, used: w.used };
  for (const b of [$("quota"), $("quota-top")]) {
    b.textContent = top ? `${AGENT_LABEL[top.agent] || top.agent} ${pct(top.used)}` : "--";
    b.className = b.className.replace(/\s*\b(red|yellow)\b/g, "") + (top && top.used >= 0.95 ? " red" : top && top.used >= 0.8 ? " yellow" : "");
  }
  const pop = $("quota-pop"); pop.textContent = "";
  pop.append(el("div", "pop-title", "Usage limits"));
  if (!agents.length) { pop.append(el("div", "note", "No usage-limit data received yet.")); return; }
  for (const a of agents) {
    const q = state.quota[a];
    pop.append(el("div", "pop-agent", AGENT_LABEL[a] || a));
    for (const w of q.windows) {
      const reset = w.resetsAt ? `resets ${new Date((typeof w.resetsAt === "number" && w.resetsAt < 1e12 ? w.resetsAt * 1000 : w.resetsAt)).toLocaleString()}` : "";
      const row = el("div", "qrow");
      const bar = el("div", "qbar"); const fill = el("span", w.used >= 0.95 ? "red" : w.used >= 0.8 ? "yellow" : "");
      fill.style.width = Math.min(100, Math.max(0, (w.used || 0) * 100)) + "%"; bar.append(fill);
      row.append(el("span", "qname", w.name), el("span", "qpct", pct(w.used)), bar);
      if (reset) row.append(el("div", "note", reset));
      pop.append(row);
    }
    if (q.status || q.reached) pop.append(el("div", "note", `status: ${q.reached || q.status}`));
  }
}
for (const id of ["quota", "quota-top"]) $(id).onclick = (ev) => {
  const pop = $("quota-pop"); pop.hidden = !pop.hidden;
  if (pop.hidden) return;
  const r = ev.currentTarget.getBoundingClientRect();
  const w = pop.offsetWidth, h = pop.offsetHeight;
  pop.style.left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8)) + "px";
  pop.style.top = (r.top - h - 8 > 8 && r.top > window.innerHeight / 2 ? r.top - h - 8 : r.bottom + 8) + "px";
};
function dismissedQuota() { try { return JSON.parse(store.get("quotaDismissed") || "{}"); } catch { return {}; } }
/** Banner at >= 80% / >= 95% of a usage window the CLI really reported (§7.4); suggests handing off, never switches by itself. */
function renderQuotaBanner() {
  const b = $("quota-banner"), a = MaestroLogic.quotaAlert(state.quota, dismissedQuota());
  b.textContent = "";
  if (!a) { b.hidden = true; return; }
  b.hidden = false; b.className = "quota-banner " + a.level;
  const reset = a.resetsAt ? ` (resets ${new Date(typeof a.resetsAt === "number" && a.resetsAt < 1e12 ? a.resetsAt * 1000 : a.resetsAt).toLocaleString()})` : "";
  b.append(el("span", "qb-text", `${AGENT_LABEL[a.agent] || a.agent} ${a.window.replace("_", " ")} usage is at ${pct(a.used)}${reset}. ${a.level === "red" ? "Limit almost reached." : ""}${a.alt ? ` ${AGENT_LABEL[a.alt] || a.alt} has room: you can continue the work there.` : ""}`));
  const cur = state.sessions.get(state.current);
  if (cur && state.view === "chat") {
    const go = el("button", "btn", "Continue in new session…"); go.type = "button"; go.onclick = () => openHandoff(cur.id); b.append(go);
  }
  const x = el("button", "ibtn", ""); x.type = "button"; x.setAttribute("aria-label", "Dismiss"); x.append(icon("x"));
  x.onclick = () => { const d = dismissedQuota(); d[a.key] = 1; store.set("quotaDismissed", JSON.stringify(d)); renderQuotaBanner(); };
  b.append(x);
}
// Sessions waiting for the user vs. only for their parent session (a medium-risk request routed to the parent, step 2b).
function waitSets() {
  const waiting = new Set(), pwaiting = new Set();
  for (const a of state.approvals) if (!(a.routing && a.routing.state === "waiting")) waiting.add(a.sessionId);
  for (const a of state.approvals) if (a.routing && a.routing.state === "waiting" && !waiting.has(a.sessionId)) pwaiting.add(a.sessionId);
  return { waiting, pwaiting };
}
function renderAwaiting() {
  const n = MaestroLogic.needsCount(state.approvals); // each pending request once, wherever it is shown (own transcript, a parent's dock, the inbox)
  $("awaiting").hidden = n === 0; $("awaiting").textContent = String(n);
  const tn = MaestroLogic.inboxTitleCount(n, state.inbox);
  document.title = (tn ? `(${tn}) ` : "") + "Maestro";
}

// ---- sidebar: session list ----
function statusLabel(s) {
  const r = s.runtime || {};
  if (s.status === "awaiting_input" && waitSets().pwaiting.has(s.id)) return "Waiting for parent";
  if (s.status === "queued" && r.queue_position) return `Queued #${r.queue_position}`;
  return STATUS_LABEL[s.status] || s.status;
}
function statusIcon(status, waiting, pw) {
  const st = waiting ? "awaiting_input" : pw ? "awaiting_parent" : status;
  const i = el("span", "st st-" + st); i.title = pw && !waiting ? "Waiting for parent session" : STATUS_LABEL[st] || st;
  return i;
}
// Session tree (design §9): sub-sessions nested under their parent (parent_session_id), collapsible; a collapsed
// parent shows a "needs input" rollup when any descendant waits for an approval.
const tree = {
  kids(id) { return [...state.sessions.values()].filter((x) => x.parent_session_id === id).sort((a, b) => (a.created_at > b.created_at ? 1 : -1)); },
  desc(id) { const out = []; const walk = (p) => { for (const k of tree.kids(p)) { out.push(k); walk(k.id); } }; walk(id); return out; },
  collapsed(id) { return store.get("tree:c:" + id) === "1"; },
  toggle(id) { store.set("tree:c:" + id, tree.collapsed(id) ? "" : "1"); renderSessions(); },
  pcollapsed(id) { return store.get("tree:p:" + id) === "1"; },
  ptoggle(id) { store.set("tree:p:" + id, tree.pcollapsed(id) ? "" : "1"); renderSessions(); },
};
const isWaiting = (s, waiting, pw) => waiting.has(s.id) || (s.status === "awaiting_input" && !(pw && pw.has(s.id)));
const LIVE_ST = ["running", "waking", "queued", "awaiting_input", "idle"];
function sessionRow(s, waiting, o = {}) {
  const li = el("li", "sb-row" + (s.archived_at ? " archived" : "") + (s.id === state.current ? " active" : "") + (waiting ? " awaiting" : "") + (o.depth ? " child" : ""));
  if (o.depth) li.style.setProperty("--depth", String(o.depth));
  if (o.kids && o.kids.length) {
    const tw = el("button", "sb-twist" + (o.collapsed ? "" : " open")); tw.type = "button";
    tw.setAttribute("aria-label", (o.collapsed ? "Expand" : "Collapse") + ` ${o.kids.length} sub-session${o.kids.length === 1 ? "" : "s"}`);
    tw.setAttribute("aria-expanded", String(!o.collapsed));
    tw.append(icon("chevRight"));
    tw.onclick = (ev) => { ev.stopPropagation(); tree.toggle(s.id); };
    li.append(tw);
  } else if (o.inProj) li.append(el("span", "sb-twist-pad"));
  const b = el("button", "sb-open"); b.type = "button";
  b.title = `${s.name}\n${s.cwd}\n${AGENT_LABEL[s.agent] || s.agent} · ${globalThis.MaestroLogic.sessionModelText(s).replace(/^default$/, "default model")} · ${roleLabel(s)} · ${statusLabel(s)}`;
  const t = el("span", "sb-title", s.name);
  b.append(t);
  b.append(el("span", "sb-tag sb-agent", s.agent === "codex" ? "codex" : "claude"));
  // role tags only when they carry information: the default "worker" is noise
  const info = [];
  if (s.role === "maestro") info.push("maestro");
  if (o.depth && s.role === "worker") { const wr = workerRole(s); if (wr !== "worker") info.push(wr); if (s.interactive) info.push("interactive"); if (s.branch) info.push(s.branch.replace(/^maestro\//, "")); if (wr !== "worker") b.append(el("span", "sb-tag role-" + wr + " sb-role", info.join(" \u00b7 "))); else if (info.length) b.append(el("span", "sb-tag sb-role", info.join(" \u00b7 "))); }
  else if (info.length) b.append(el("span", "sb-tag sb-role", info.join(" \u00b7 ")));
  if (o.collapsed && o.kids && o.kids.length) {
    const parts = [];
    if (o.rollup > 0) parts.push(`${o.rollup} need input`);
    else if (o.pwaitN > 0) parts.push(`${o.pwaitN} waiting for parent`);
    else if (o.busyN > 0) parts.push(`${o.busyN} running`);
    else parts.push(String(o.descCount));
    const chip = el("span", "sb-roll" + (o.rollup > 0 ? " wait" : o.pwaitN > 0 || o.busyN > 0 ? " busy" : ""), parts[0]);
    chip.title = o.rollup > 0 ? "A sub-session needs input" : o.pwaitN > 0 ? "A sub-session's request is waiting for its parent session to decide" : o.busyN > 0 ? "A sub-session is running" : `${o.descCount} sub-session${o.descCount === 1 ? "" : "s"}`;
    b.append(chip);
  }
  b.append(statusIcon(s.status, waiting, o.pw));
  b.onclick = () => {
    if (o.rollup > 0 || o.pwaitN > 0) { state.expandDock = s.id; if (state.current === s.id && state.view === "chat") renderDock(); } // a badge about sub-sessions' requests: land on the dock
    location.hash = "s=" + s.id; if (isNarrow()) setDrawer(false);
  };
  const more = el("button", "sb-more"); more.type = "button"; more.setAttribute("aria-label", "Session actions"); more.append(icon("more"));
  more.onclick = (ev) => { ev.stopPropagation(); openMenu(more, sessionActions(s)); };
  li.append(b, more);
  return li;
}
function workerRole(s) { return s.worker_role || (s.toolset && s.toolset.worker_role) || "worker"; }
function roleLabel(s) { return s.role === "worker" ? workerRole(s) + (s.interactive ? " · interactive" : "") : s.role === "maestro" ? "maestro" : s.dev_mode ? "chat · dev" : "chat"; }
function renderTree(host, groups, waiting, pwaiting, pfx) {
  for (const g of groups) {
    const pk = pfx + g.id, pc = tree.pcollapsed(pk);
    const sec = el("section", "sb-proj");
    const h = el("button", "sb-ph" + (pc ? "" : " open")); h.type = "button"; h.setAttribute("aria-expanded", String(!pc));
    h.title = g.name;
    h.append(icon("chevRight", "ph-chev"), icon("folder", "ph-ic"), el("span", "ph-name", g.name));
    if (pc && g.wait) h.append(el("span", "sb-roll wait", `${g.wait} need input`));
    else if (pc && g.pwait) h.append(el("span", "sb-roll busy", `${g.pwait} waiting for parent`));
    else if (pc && g.busy) h.append(el("span", "sb-roll busy", `${g.busy} running`));
    h.append(el("span", "ph-count", String(g.count)));
    h.onclick = () => tree.ptoggle(pk);
    sec.append(h);
    if (!pc) {
      const list = el("ul", "sb-list in-proj");
      // one fixed indent step for every session of the project; sub-sessions (any depth) get exactly one more step
      const put = (n, depth) => {
        const collapsed = tree.collapsed(n.s.id);
        list.append(sessionRow(n.s, isWaiting(n.s, waiting, pwaiting), { inProj: true, depth: Math.min(depth, 1), kids: n.kids, collapsed, descCount: n.desc, rollup: n.wait, pwaitN: n.pwait, busyN: n.busy, pw: pwaiting.has(n.s.id) }));
        if (!collapsed) for (const k of n.kids) put(k, depth + 1);
      };
      for (const r of g.roots) put(r, 0);
      sec.append(list);
    }
    host.append(sec);
  }
}
function renderSessions() {
  const { waiting, pwaiting } = waitSets();
  const all = [...state.sessions.values()];
  const part = MaestroLogic.partition(all);
  const active = part.active.filter((x) => !MaestroLogic.isMaestro(x)), archived = part.archived.filter((x) => !MaestroLogic.isMaestro(x)); // the Maestro lives behind its nav item, not in a project group
  renderMaestroNav(waiting, pwaiting);
  const byRecent = (a, b) => (b.updated_at > a.updated_at ? 1 : -1);
  const aw = active.filter((s) => isWaiting(s, waiting, pwaiting)).sort(byRecent);
  const ulA = $("sessions-await");
  ulA.textContent = ""; $("sessions").textContent = "";
  for (const s of aw) ulA.append(sessionRow(s, true));
  $("grp-await").hidden = aw.length === 0; $("await-n").textContent = String(aw.length);
  renderTree($("sessions"), MaestroLogic.activeTree(all, waiting, pwaiting), waiting, pwaiting, "");
  if (!active.length) $("sessions").append(el("div", "sb-empty", archived.length ? "No active sessions." : "No sessions yet."));
  $("grp-archived").hidden = archived.length === 0; $("arch-n").textContent = String(archived.length);
  const ah = $("sessions-archived"); ah.textContent = "";
  if (archived.length) renderTree(ah, MaestroLogic.archivedTree(all), new Set(), new Set(), "a:");
  renderDock();
}
// Status of the Maestro session on its nav item (it has no tree row): dot, needs-input badge, highlighted while it is open.
function renderMaestroNav(waiting, pwaiting) {
  const b = $("nav-maestro"), m = [...state.sessions.values()].find((x) => x.role === "maestro" && !x.archived_at);
  let st = b.querySelector(".nav-st");
  if (!m) { if (st) st.remove(); b.removeAttribute("aria-current"); return; }
  if (!st) { st = el("span", "nav-st"); b.append(st); }
  st.textContent = "";
  const w = isWaiting(m, waiting, pwaiting), own = state.approvals.filter((a) => a.sessionId === m.id && !(a.routing && a.routing.state === "waiting")).length;
  const sub = MaestroLogic.dockCounts(MaestroLogic.subRequests([...state.sessions.values()], state.approvals, m.id)).needs; // requests of the sessions it started and their descendants
  const n = (w ? own || 1 : 0) + sub;
  if (n) st.append(el("span", "sb-count nav-badge", String(n)));
  st.append(statusIcon(m.status, w, pwaiting.has(m.id)));
  b.title = `Maestro: ${STATUS_LABEL[w ? "awaiting_input" : m.status] || m.status}. The cross-project coordinator session (one per daemon): lists projects and sessions, starts sessions`;
  if (state.current === m.id && state.view === "chat") b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current");
}
for (const gh of document.querySelectorAll(".sb-gh")) gh.onclick = () => {
  const open = gh.getAttribute("aria-expanded") !== "true";
  gh.setAttribute("aria-expanded", String(open)); gh.nextElementSibling.hidden = !open;
};

// ---- history search (FTS) ----
$("nav-notify").onclick = () => { if (isNarrow()) setDrawer(false); if (location.hash === "#inbox") route(); else location.hash = "inbox"; };
$("nav-search").onclick = () => {
  const f = $("search-form"), open = f.hidden;
  f.hidden = !open; $("nav-search").setAttribute("aria-expanded", String(open));
  if (open) $("search-q").focus(); else { $("search-q").value = ""; runSearch(); }
};
let searchT = 0, searchN = 0;
$("search-q").addEventListener("input", () => { clearTimeout(searchT); searchT = setTimeout(runSearch, 250); });
$("search-form").onsubmit = (ev) => { ev.preventDefault(); clearTimeout(searchT); runSearch(); };
async function runSearch() {
  const q = $("search-q").value.trim(), ul = $("search-results"), mine = ++searchN;
  $("sb-groups").hidden = !!q; ul.hidden = !q;
  if (!q) return;
  try {
    const rows = await api("GET", "/api/search?q=" + encodeURIComponent(q) + "&limit=20");
    if (mine !== searchN) return;
    ul.textContent = "";
    if (!rows.length) ul.append(el("li", "sb-empty", "No matches."));
    for (const r of rows) {
      const li = el("li"), b = el("button", "res"); b.type = "button";
      b.append(el("span", "res-meta", `${r.session_name} · ${AGENT_LABEL[r.agent] || r.agent} · ${r.kind} · ${new Date(r.ts).toLocaleString()}`), el("span", "res-snip", r.snippet));
      b.onclick = () => { if (state.sessions.has(r.session_id)) { location.hash = "s=" + r.session_id; if (isNarrow()) setDrawer(false); } };
      li.append(b); ul.append(li);
    }
  } catch (e) { if (mine === searchN) { ul.textContent = ""; ul.append(el("li", "sb-empty err", e.message)); } }
}

// ---- new session ----
$("nav-new").onclick = () => { location.hash = "new"; if (isNarrow()) setDrawer(false); };
// The Maestro role session (one per daemon): opens the existing one, or creates it with the agent chosen in the new-session form.
$("nav-maestro").onclick = async () => {
  try {
    let m = [...state.sessions.values()].find((s) => s.role === "maestro");
    if (!m) {
      const agent = $("new-agent").value;
      m = await api("POST", "/api/maestro", { agent, model: modelValue() || undefined });
      state.sessions.set(m.id, m);
    }
    if (MaestroLogic.subRequests([...state.sessions.values()], state.approvals, m.id).length) { state.expandDock = m.id; if (state.current === m.id && state.view === "chat") renderDock(); }
    location.hash = "s=" + m.id; if (isNarrow()) setDrawer(false);
  } catch (e) { toast(e.message); }
};
$("brand").onclick = (ev) => { ev.preventDefault(); $("nav-new").onclick(); };
const OTHER = "__other__";
let modelsReq = 0;
function selText(sel) { const o = sel.options[sel.selectedIndex]; return o ? (o.dataset.short || o.textContent) : ""; }
// Small coloured agent tag (green-tinted Codex, terracotta Claude). Not a control.
function agentTag(id, label) { const a = document.createElement("span"); a.className = "ag-tag ag-" + (id === "codex" ? "codex" : "claude"); a.textContent = label; return a; }
// "model" bright, "effort" muted inside one chip (textContent stays the same combined label).
function setMeLabel(el, parts) {
  const L = globalThis.MaestroLogic;
  el.textContent = "";
  if (parts.agent) { el.append(agentTag(parts.agentId, parts.agent), " "); } // new-session form: the agent part is the same coloured tag as in the session composer
  const m = document.createElement("span"); m.className = "me-m"; m.textContent = L.modelEffortLabel({ model: parts.model });
  el.append(m);
  if (parts.effort) { const e = document.createElement("span"); e.className = "me-e"; e.textContent = " " + L.capFirst(parts.effort); el.append(e); }
}
function syncChips() {
  const L2 = globalThis.MaestroLogic;
  const mdl = $("new-model").value === OTHER ? ($("new-model-other").value.trim() || "Custom model") : selText($("new-model"));
  setMeLabel($("model-val"), { model: mdl, effort: $("new-effort").value });
  const ag = $("new-agent").value, tag = $("new-agent-tag");
  tag.textContent = selText($("new-agent")); tag.className = "ag-tag ag-btn ag-" + (ag === "codex" ? "codex" : "claude");
  tag.title = "Agent: " + tag.textContent + " (fixed after creation)";
  const hm = $("hero-mark"), want = L2.heroMark(ag);
  if (hm.dataset.mark !== want) { hm.dataset.mark = want; hm.textContent = ""; hm.append(icon(want)); }
  const cwd = $("new-cwd").value.trim();
  $("chip-cwd-val").textContent = cwd ? (cwd.split("/").filter(Boolean).pop() || "/") : "Choose folder";
  $("chip-cwd").title = cwd || "Project directory";
  $("chip-cwd").classList.toggle("need", !cwd);
  const nm = $("new-name").value.trim(), dev = $("new-dev").checked;
  $("new-more").classList.toggle("set", !!nm || dev);
  $("new-more").title = "More options" + (dev || nm ? " (" + [dev ? "dev mode on" : "", nm ? "name: " + nm : ""].filter(Boolean).join(", ") + ")" : ": dev mode, name");
  $("new-mode-val").textContent = selText($("new-mode"));
}
// New sessions are always chat sessions (workers are started by a chat session via spawn_subsession).
// Codex chat runs isolated (S5c) and has no dev mode.
function syncNewForm() {
  const codex = $("new-agent").value === "codex";
  $("new-plus").disabled = !canImages($("new-agent").value);
  if (codex) $("new-dev").checked = false;
  loadNewEffort();
  syncChips();
  loadModels($("new-agent").value);
}
// New-session mode / effort chips. Effort choices follow the agent (and, for Codex, the chosen model).
function initNewModes() {
  const sel = $("new-mode"); if (sel.options.length) return;
  for (const m of globalThis.MaestroLogic.MODES.filter((x) => !x.needsParent)) { const o = new Option(m.label, m.id); o.dataset.short = m.label; o.dataset.desc = m.desc; sel.append(o); }
  sel.value = "accept_edits";
}
function effortOption(value, title) {
  const o = new Option("Effort: " + (value || "default"), value);
  o.dataset.title = title.charAt(0).toUpperCase() + title.slice(1); o.dataset.desc = EFFORT_DESC[value || "default"] || "";
  return o;
}
let newEffortReq = 0;
async function loadNewEffort() {
  const mine = ++newEffortReq, agent = $("new-agent").value;
  const list = await modelsFor(agent);
  if (mine !== newEffortReq) return;
  const choices = globalThis.MaestroLogic.effortChoices(list, modelValue());
  const es = $("new-effort"), keep = es.value;
  es.textContent = ""; es.append(effortOption("", "Default"));
  for (const e of choices) es.append(effortOption(e, e));
  es.value = choices.includes(keep) ? keep : "";
  syncChips();
}
function modelValue() { const v = $("new-model").value; return v === OTHER ? $("new-model-other").value.trim() : v; }
function syncOther() { $("new-model-other-row").hidden = $("new-model").value !== OTHER; syncChips(); loadNewEffort(); }
async function loadModels(agent) {
  const sel = $("new-model"), note = $("new-model-note"), mine = ++modelsReq;
  const saved = store.get("model:" + agent);
  let list = { models: [] };
  try { list = await api("GET", "/api/models?agent=" + agent); } catch (e) { list = { models: [], error: e.message }; }
  if (mine !== modelsReq) return; // agent changed meanwhile
  sel.textContent = "";
  const opt = (text, value, short, desc) => { const o = new Option(text, value); o.dataset.short = short; o.dataset.title = text; if (desc) o.dataset.desc = desc; return o; };
  const def = list.models.find((m) => m.isDefault), dm = list.default_model;
  const dmName = dm ? globalThis.MaestroLogic.prettyModel(dm.id) : "";
  // "Default" shows the model it would run when that is known (Codex: the list's default; Claude: config / settings / last session); else the word Default
  if (!list.models.some((m) => m.id === "")) sel.append(opt("Default", "", dmName || "Default", dm ? `Currently ${dm.id} (from ${dm.source})` : def ? `The agent's default model (${def.label})` : "The agent's default model"));
  for (const m of list.models) {
    if (m.id === "" && dm) sel.append(opt(m.label, "", dmName || m.label, `Currently ${dm.id} (from ${dm.source})`)); // Claude's own Default entry
    else sel.append(opt(m.label + (m.isDefault ? " (default)" : ""), m.id, m.label, m.id && m.id !== m.label ? m.id : ""));
  }
  sel.append(opt("Other…", OTHER, "Other…", "Type an exact model id"));
  note.hidden = !list.error; note.textContent = list.error ? list.error + " Use Default or Other…." : "";
  const known = [...sel.options].some((o) => o.value === saved);
  sel.value = known ? saved : "";
  if (saved && !known && saved !== OTHER) { sel.value = OTHER; $("new-model-other").value = saved; }
  syncOther();
}
$("new-model").onchange = syncOther;
$("new-model-other").addEventListener("input", syncChips);
$("new-agent").onchange = syncNewForm;
$("new-dev").onchange = syncChips;
$("new-mode").onchange = syncChips; $("new-effort").onchange = syncChips;
initNewModes();
$("new-model-chip").onclick = () => {
  const items = [];
  selSection(items, "Model (fixed after creation)", $("new-model"));
  if ($("new-effort").options.length > 1) selSection(items, "Reasoning effort", $("new-effort"));
  popMenu($("new-model-chip"), items, { label: "Model and reasoning effort", radio: true });
};
bindChoice("new-agent-tag", "new-agent", "Agent (fixed after creation)");
bindChoice("new-mode-chip", "new-mode", "Permission mode", true);
$("new-more").onclick = () => {
  const codex = $("new-agent").value === "codex", nm = $("new-name").value.trim();
  popMenu($("new-more"), [
    codex ? null : { title: "Dev mode", desc: "Read/Edit/Write/Bash; writes inside the project and read-only commands run, risky ones need your approval", hint: $("new-dev").checked ? "On" : "Off",
      run: () => { $("new-dev").checked = !$("new-dev").checked; syncChips(); } },
    { title: "Name\u2026", desc: "Session name (default: the directory name)", hint: nm ? nm.slice(0, 18) : "", run: () => togglePop("pop-name", "new-name") },
  ], { label: "More options" });
};
$("new-name").addEventListener("input", syncChips);
$("new-cwd").addEventListener("input", syncChips);
function closePops() { $("pop-cwd").hidden = true; $("pop-name").hidden = true; }
function togglePop(id, focus) {
  const p = $(id), open = p.hidden; closePops(); p.hidden = !open;
  if (open && focus && !isTouch()) $(focus).focus();
  if (open && id === "pop-cwd") renderRecentDirs();
}
$("chip-cwd").onclick = () => togglePop("pop-cwd", "new-cwd");
$("cwd-done").onclick = closePops; $("name-done").onclick = closePops;
for (const id of ["new-cwd", "new-name"]) $(id).addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); closePops(); } });
function renderRecentDirs() {
  const seen = new Set(), dirs = [];
  const last = store.get("lastCwd"); if (last) { seen.add(last); dirs.push(last); }
  for (const s of [...state.sessions.values()].sort((a, b) => (b.updated_at > a.updated_at ? 1 : -1))) {
    if (!seen.has(s.cwd)) { seen.add(s.cwd); dirs.push(s.cwd); }
    if (dirs.length >= 6) break;
  }
  const ul = $("recent-dirs"); ul.textContent = "";
  $("recent-h").hidden = !dirs.length;
  for (const d of dirs) {
    const b = el("button", "recent-dir"); b.type = "button"; b.title = d;
    b.append(icon("folder"), el("span", "rd-name", d.split("/").filter(Boolean).pop() || "/"), el("span", "rd-path", "\u200e" + d));
    b.onclick = () => { $("new-cwd").value = d; syncChips(); closePops(); };
    const li = el("li"); li.append(b); ul.append(li);
  }
}
function newSubmitState() { $("new-send").classList.toggle("ready", !!$("new-cwd").value.trim()); }
$("new-cwd").addEventListener("input", newSubmitState);
$("new-msg").addEventListener("input", () => autosize($("new-msg")));
$("new-msg").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing && !isTouch()) { e.preventDefault(); $("new-form").requestSubmit(); } });
$("new-form").onsubmit = async (ev) => {
  ev.preventDefault();
  voiceKill();
  const cwd = $("new-cwd").value.trim();
  if (!cwd) { $("new-err").textContent = "Choose a project directory first."; togglePop("pop-cwd", "new-cwd"); return; }
  if (!attReady("new")) return;
  const btn = $("new-send"); btn.disabled = true;
  try {
    const agent = $("new-agent").value;
    const s = await api("POST", "/api/sessions", { cwd, name: $("new-name").value.trim() || undefined,
      model: modelValue() || undefined, agent, devMode: agent !== "codex" && $("new-dev").checked,
      permission_mode: $("new-mode").value || undefined, effort: $("new-effort").value || undefined });
    store.set("lastCwd", cwd); store.set("model:" + agent, modelValue());
    state.sessions.set(s.id, s); $("new-err").textContent = "";
    const text = $("new-msg").value, imgs = att.new;
    $("new-msg").value = ""; $("new-name").value = ""; syncChips(); autosize($("new-msg"));
    if (imgs.length) {
      // upload first: when it fails the session exists already, so the text and the images move to its composer for another try
      att.carry = { id: s.id, text, imgs, failed: false }; att.new = []; renderAtt("new");
    }
    location.hash = "s=" + s.id;
    if (imgs.length) {
      try {
        const ids = await uploadAll(s.id, imgs);
        await api("POST", `/api/sessions/${s.id}/messages`, { text, attachments: ids });
        att.carry = null; for (const i of imgs) URL.revokeObjectURL(i.url);
        if (state.current === s.id) { $("msg").value = ""; clearAtt("chat"); syncSend(); }
      } catch (e) { toast(e.message); if (att.carry) att.carry.failed = true; if (state.current === s.id) restoreCarry(s.id); }
    } else if (text.trim()) await api("POST", `/api/sessions/${s.id}/messages`, { text }).catch((e) => toast(e.message));
  } catch (e) { $("new-err").textContent = e.message; }
  finally { btn.disabled = false; }
};

// ---- handoff: "Continue in new session" (design §7.3) ----
const ho = { from: null, mine: 0 };
async function hoModels() {
  const agent = $("ho-agent").value, sel = $("ho-model"), mine = ++ho.mine;
  let list = { models: [] };
  try { list = await api("GET", "/api/models?agent=" + agent); } catch { list = { models: [] }; }
  if (mine !== ho.mine) return;
  sel.textContent = "";
  sel.append(new Option("Default", ""));
  for (const m of list.models) sel.append(new Option(m.label + (m.isDefault ? " (default)" : ""), m.id));
}
async function openHandoff(id) {
  const s = state.sessions.get(id); if (!s) return;
  ho.from = id; $("ho-err").textContent = ""; $("ho-text").value = "Building brief…"; $("ho-text").disabled = true; $("ho-go").disabled = true; $("ho-meta").textContent = "";
  $("ho").hidden = false; document.body.classList.add("modal");
  $("ho-agent").value = s.agent === "codex" ? "claude" : "codex"; // the usual reason: continue on the other agent (change freely)
  const ps = await api("GET", "/api/projects").catch(() => []);
  const sel = $("ho-project"); sel.textContent = "";
  for (const p of ps) sel.append(new Option(`${p.name} — ${p.path}`, p.id));
  sel.value = s.project_id; if (sel.value !== s.project_id && ps.length) sel.selectedIndex = 0;
  hoModels();
  try {
    const b = await api("GET", `/api/sessions/${id}/handoff`);
    if (ho.from !== id) return;
    $("ho-text").value = b.text; $("ho-text").disabled = false; $("ho-go").disabled = false;
    $("ho-meta").textContent = `${b.text.length} / ${b.budget} characters${b.truncated ? " · older messages were left out to fit" : ""}${b.git ? "" : " · no live git state"}${b.has_plan ? " · includes the last checklist" : ""}. Permissions are not carried over: the new session is a normal chat session.`;
  } catch (e) { $("ho-err").textContent = e.message; }
}
function closeHandoff() { $("ho").hidden = true; ho.from = null; document.body.classList.remove("modal"); }
$("ho-close").onclick = closeHandoff; $("ho-cancel").onclick = closeHandoff;
$("ho").addEventListener("click", (e) => { if (e.target === $("ho")) closeHandoff(); });
$("ho-agent").onchange = hoModels;
$("ho-go").onclick = async () => {
  const id = ho.from; if (!id) return;
  $("ho-go").disabled = true; $("ho-err").textContent = "";
  try {
    const n = await api("POST", `/api/sessions/${id}/continue`, { brief: $("ho-text").value, agent: $("ho-agent").value, model: $("ho-model").value || undefined, project: $("ho-project").value });
    state.sessions.set(n.id, n); closeHandoff(); location.hash = "s=" + n.id;
  } catch (e) { $("ho-err").textContent = e.message; $("ho-go").disabled = false; }
};

// ---- directory browser ----
const fsb = { cur: null };
function fsbLoad(p) {
  const q = new URLSearchParams(); if (p) q.set("path", p); if ($("fsb-hidden").checked) q.set("hidden", "1");
  return api("GET", "/api/fs/dirs?" + q).then((d) => {
    fsb.cur = d; $("fsb-err").textContent = ""; $("fsb-path").textContent = "\u200e" + d.path;
    const crumbs = $("fsb-crumbs"); crumbs.textContent = "";
    const rel = d.path.slice(d.root.length).split("/").filter(Boolean);
    const crumbTo = (label, target, last) => {
      if (crumbs.children.length) crumbs.append(el("span", "crumb-sep", "/"));
      const b = el("button", "crumb" + (last ? " cur" : ""), label); b.type = "button";
      b.onclick = () => fsbGo(target); crumbs.append(b);
    };
    let acc = d.root;
    crumbTo(d.root === "/" ? "/" : d.root.split("/").pop(), d.root, rel.length === 0);
    rel.forEach((seg, i) => { acc = (acc === "/" ? "" : acc) + "/" + seg; crumbTo(seg, acc, i === rel.length - 1); });
    crumbs.scrollLeft = crumbs.scrollWidth;
    const ul = $("fsb-list"); ul.textContent = "";
    const item = (cls, label, onclick, extra) => {
      const li = el("li"); const b = el("button", "fsb-item " + cls); b.type = "button";
      b.append(icon(cls === "up" ? "up" : "folder"), el("span", "nm", label)); if (extra) b.append(extra);
      b.onclick = onclick; li.append(b); ul.append(li);
    };
    if (d.parent) item("up", "..", () => fsbGo(d.parent));
    for (const e of d.entries) item("dir", e.name, () => fsbGo(e.path), e.isGitRepo ? el("span", "git", "git") : null);
    if (!d.entries.length) ul.append(el("li", "empty", "No subfolders"));
    if (d.truncated) ul.append(el("li", "empty", "List truncated (first 500)"));
    ul.scrollTop = 0;
  });
}
function fsbGo(p) { fsbLoad(p).catch((e) => { $("fsb-err").textContent = e.message; }); }
$("browse").onclick = () => {
  const start = $("new-cwd").value.trim(), last = store.get("lastBrowse");
  $("fsb").hidden = false; document.body.classList.add("modal");
  fsbLoad(start.startsWith("/") ? start : last).catch(() => fsbLoad("").catch((e) => { $("fsb-err").textContent = e.message; }));
};
function closeFsb() { $("fsb").hidden = true; document.body.classList.remove("modal"); }
$("fsb-close").onclick = closeFsb;
$("fsb").addEventListener("click", (e) => { if (e.target === $("fsb")) closeFsb(); });
$("fsb-hidden").onchange = () => fsbGo(fsb.cur && fsb.cur.path);
$("fsb-pick").onclick = () => {
  if (!fsb.cur) return;
  $("new-cwd").value = fsb.cur.path; store.set("lastBrowse", fsb.cur.path);
  syncChips(); newSubmitState(); closeFsb(); closePops();
};

// ---- chat ----
function isPending(sessionId, requestId) { return state.approvals.some((a) => a.sessionId === sessionId && a.requestId === requestId); }
const conv = createConversation($("log-inner"), {
  isPending,
  routingOf: (sid, rid) => { const a = state.approvals.find((x) => x.sessionId === sid && x.requestId === rid); return a ? a.routing || null : null; },
  cwd: () => (state.sessions.get(state.current) || {}).cwd,
  answer: (sid, rid, allow) => api("POST", `/api/sessions/${sid}/permissions/${encodeURIComponent(rid)}`, { allow }),
  answerQuestion: (sid, rid, answers) => api("POST", `/api/sessions/${sid}/answers/${encodeURIComponent(rid)}`, { answers }),
  addRule: (sid, rule) => {
    const s = state.sessions.get(sid);
    if (!s) return Promise.reject(new Error("unknown session"));
    return api("POST", `/api/projects/${encodeURIComponent(s.project_id)}/rules`, rule).then(() => toast(`Rule saved for this project: ${rule.pattern}`));
  },
  onError: (e) => toast(e.message),
  onDenial: addDenial,
  openImage: (src) => openLightbox(src),
});
const busy = (s) => s && ["running", "waking", "awaiting_input"].includes(s.status);

function kv(dl, k, v, mono) {
  if (v == null || v === "") return;
  dl.append(el("dt", null, k)); const dd = el("dd", mono ? "mono" : null, String(v)); dd.title = String(v); dl.append(dd);
}
function row(ul, k, v, mono) {
  if (v == null || v === "") return;
  const li = el("li", "pn-row"), val = el("span", "pn-v" + (mono ? " mono" : ""), String(v));
  val.title = String(v); li.append(el("span", "pn-k", k), val); ul.append(li);
}
// images the user attached in this session (from its user_msg events) for the Outputs section
const sessImages = new Map(); // session id -> Map(image id -> { id, w, h })
function noteImages(e) {
  if (e.kind !== "user_msg") return;
  let p; try { p = JSON.parse(e.payload); } catch { return; }
  for (const i of Array.isArray(p.images) ? p.images : []) {
    if (!i || !/^[0-9a-f]{64}\.(png|jpg|webp|gif)$/.test(i.id)) continue;
    if (!sessImages.has(e.session_id)) sessImages.set(e.session_id, new Map());
    sessImages.get(e.session_id).set(i.id, { id: i.id, w: i.width, h: i.height });
  }
}
// files changed in a sub-session's own worktree (GET /changes, read-only git); refreshed when the session settles
const changesCache = new Map(); // id -> { key, files, more }
function refreshChanges(s) {
  if (!s.worktree || $("panel").hidden) return;
  const key = s.id + "|" + s.status + "|" + ((s.total_usage && s.total_usage.turns) || 0), have = changesCache.get(s.id);
  if (have && (have.key === key || have.busy)) return;
  changesCache.set(s.id, { ...(have || { files: [], more: 0 }), key, busy: true });
  api("GET", `/api/sessions/${s.id}/changes`).then((r) => { changesCache.set(s.id, { key, files: r.files || [], more: r.more || 0 }); if (state.current === s.id) renderOutputs(s); })
    .catch(() => { changesCache.set(s.id, { key, files: [], more: 0 }); });
}
function renderOutputs(s) {
  const out = $("pn-out"); out.textContent = "";
  const imgs = [...(sessImages.get(s.id) || new Map()).values()], ch = changesCache.get(s.id) || { files: [], more: 0 };
  if (imgs.length) {
    out.append(el("div", "pn-sub", "Images you attached"));
    const g = el("div", "pn-thumbs");
    for (const i of imgs) {
      const src = `/api/sessions/${s.id}/attachments/${i.id}`, b = el("button", "pn-thumb"); b.type = "button"; b.title = `${i.w}\u00d7${i.h}`; b.setAttribute("aria-label", `Open image ${i.w} by ${i.h}`);
      const im = el("img"); im.src = src; im.alt = "Attached image"; im.loading = "lazy"; im.decoding = "async"; b.append(im); b.onclick = () => openLightbox(src); g.append(b);
    }
    out.append(g);
  }
  if (ch.files.length) {
    out.append(el("div", "pn-sub", `Changed in this worktree (${ch.files.length + ch.more})`));
    const ul = el("ul", "pn-files");
    for (const f of ch.files) { const li = el("li"); li.title = f.path; li.append(el("span", "pn-fs fs-" + (f.status === "?" ? "u" : f.status), f.status), el("span", "pn-fp mono", f.path)); ul.append(li); }
    if (ch.more) ul.append(el("li", "muted small", `+${ch.more} more`));
    out.append(ul);
  }
  $("pn-out-box").hidden = !out.childNodes.length;
}
function renderKids(s) {
  const L = globalThis.MaestroLogic, c = L.childSummary([...state.sessions.values()], s.id), host = $("pn-kids"); host.textContent = "";
  $("pn-kids-box").hidden = !c.all.length && !c.archived;
  if (!c.all.length && !c.archived) return;
  const arch = () => {
    if (!c.archived) return;
    const b = el("button", "pn-kid pn-arch", `${c.archived} archived`); b.type = "button"; b.title = "Show the Archived section in the sidebar";
    b.onclick = () => { const g = $("grp-archived"), gh = g.querySelector(".sb-gh"); if (gh.getAttribute("aria-expanded") !== "true") gh.click(); g.scrollIntoView({ block: "nearest" }); };
    host.append(b);
  };
  if (!c.all.length) { $("pn-kids-sum").textContent = `${c.archived} archived`; arch(); return; }
  const sum = [c.running.length && `${c.running.length} running`, c.finished && `${c.finished} finished`, c.failed && `${c.failed} failed`, c.archived && `${c.archived} archived`].filter(Boolean);
  $("pn-kids-sum").textContent = sum.join(" \u00b7 ");
  const kid = (k) => {
    const b = el("button", "pn-kid"); b.type = "button"; b.title = `${k.name}\n${statusLabel(k)}`;
    const dot = el("span", "pn-dot d-" + L.statusDot(k)); b.append(dot, el("span", "pn-kn", k.name), el("span", "sb-tag sb-agent", k.agent === "codex" ? "codex" : "claude"));
    if (k.role === "worker") { const wr = workerRole(k); if (wr !== "worker") b.append(el("span", "sb-tag role-" + wr, wr)); }
    b.onclick = () => { location.hash = "s=" + k.id; if (window.matchMedia("(max-width: 1100px)").matches) setPanel(false, true); };
    const ask = askButton(k, (state.approvals.find((a) => a.sessionId === k.id) || {}).requestId, s.id);
    if (!ask) return b;
    ask.classList.add("pn-ask"); ask.textContent = "Ask"; ask.title = `Put a reference to ${k.name} in the message box of ${s.name}`;
    const row = el("div", "pn-kidrow"); row.append(b, ask);
    return row;
  };
  const bad = c.all.filter((k) => L.statusDot(k) === "bad"), done = c.all.filter((k) => !c.running.includes(k) && !bad.includes(k));
  for (const k of c.running) host.append(kid(k));
  for (const k of bad) host.append(kid(k));
  if (done.length) {
    const d = el("details", "pn-det pn-done"); d.append(el("summary", null, `${done.length} finished`));
    for (const k of done) d.append(kid(k));
    host.append(d);
  }
  arch();
}
function renderContext(s) {
  const L = globalThis.MaestroLogic, ctx = $("pn-ctx"); ctx.textContent = "";
  if (s.context_tokens == null) { ctx.append(el("div", "muted small", "Context size not reported yet")); return; }
  const r = L.ctxRing(s.context_tokens, s.context_window), bd = L.ctxBreakdown(s.context_tokens, s.context_window, s.context_breakdown);
  const head = el("div", "ctx-head"), pct = L.ctxPercentText(s.context_tokens, s.context_window);
  const lead = el("span", "ctx-pct" + (r.level === "warn" || r.level === "bad" ? " " + r.level : ""), pct || `${Number(s.context_tokens).toLocaleString()} tokens`);
  const ratio = el("span", "ctx-ratio", L.ctxRatioText(s.context_tokens, s.context_window)); ratio.title = L.ctxText(s.context_tokens, s.context_window);
  head.append(lead, ratio); ctx.append(head);
  if (bd.window) {
    const bar = el("div", "ctx-bar"); bar.setAttribute("role", "img"); bar.setAttribute("aria-label", L.ctxText(s.context_tokens, s.context_window));
    for (const g of bd.segments) { const i = el("i", g.cls + (bd.detailed ? "" : " " + r.level)); i.style.width = (g.frac * 100) + "%"; i.title = `${g.name}: ${Number(g.tokens).toLocaleString()} tokens`; bar.append(i); }
    ctx.append(bar);
  }
  if (bd.detailed) {
    const ul = el("ul", "ctx-legend");
    for (const g of bd.legend) {
      const li = el("li"); li.title = `${g.name}: ${Number(g.tokens).toLocaleString()} tokens`;
      li.append(el("i", "ctx-sw " + g.cls), el("span", "ctx-n", g.name), el("span", "ctx-t", g.tokensText), el("span", "ctx-p", g.pctText)); ul.append(li);
    }
    ctx.append(ul, el("div", "muted small ctx-note", "Categories as the Claude CLI reports them (get_context_usage), refreshed after each turn."));
  } else if (s.agent === "codex") {
    ctx.append(el("div", "muted small ctx-note", "Codex reports only a total (last call's prompt + output) and the window, no per-category breakdown. A new Codex session already starts near 13K tokens: its built-in instructions and tool definitions (observed)."));
  } else {
    ctx.append(el("div", "muted small ctx-note", "Last call's prompt + output. The category breakdown arrives after the next turn."));
  }
}
function renderHead() {
  const s = state.sessions.get(state.current); if (!s) return;
  $("title").textContent = s.name;
  const t = s.toolset || {};
  // header role tag (the old status row under the composer carried it) and the one-line notice under the composer
  const rt = $("role-tag"); rt.textContent = roleLabel(s); rt.title = "Session role: " + roleLabel(s); rt.hidden = false;
  renderNotice(s);
  renderCtxRing(s);
  // right panel
  const env = $("pn-env"); env.textContent = "";
  row(env, "Project", s.project_name);
  row(env, "Folder", s.cwd, true);
  row(env, "Agent", AGENT_LABEL[s.agent] || s.agent);
  row(env, "Model", globalThis.MaestroLogic.sessionModelText(s));
  row(env, "Role", (t.role || s.role) === "worker" ? `worker \u00b7 ${workerRole(s)}${s.interactive ? " \u00b7 interactive" : ""}` : t.role || s.role);
  row(env, "Mode", globalThis.MaestroLogic.modeLabel(s.permission_mode));
  row(env, "Effort", s.effort || "default");
  const dl = $("pn-env2"); dl.textContent = "";
  kv(dl, "Profile", t.profile);
  if ((t.role || s.role) === "chat") kv(dl, "Dev mode", t.dev_mode ? "on" : "off");
  if (t.sandbox) { kv(dl, "Sandbox", t.sandbox); kv(dl, "Approvals", t.approval_policy || "?"); }
  kv(dl, "Status", statusLabel(s));
  if (s.archived_at) kv(dl, MaestroLogic.archivedByText(s), new Date(s.archived_at).toLocaleString());
  const par = s.parent_session_id && state.sessions.get(s.parent_session_id);
  if (s.continued_from) { const src = state.sessions.get(s.continued_from); kv(dl, "Continued from", src ? src.name : s.continued_from); }
  if (s.parent_session_id) kv(dl, "Parent", par ? par.name : s.parent_session_id);
  if (s.branch) kv(dl, "Branch", s.branch, true);
  if (s.worktree) kv(dl, "Worktree", s.worktree, true);
  if (s.parent_session_id) kv(dl, "Wakes parent", s.wake_when_done ? "yes, when done" : "no (parent polls)");
  if (s.report) kv(dl, "Report", `${s.report.status}: ${s.report.summary}`);
  kv(dl, "Session", s.id, true);
  renderContext(s);
  renderKids(s);
  renderOutputs(s); refreshChanges(s);
  const tools = t.init_tools ? (t.init_tools.length ? t.init_tools.join(", ") : "none") : `${(t.configured_tools || []).join(", ") || "none"}${s.agent === "codex" ? "" : " (configured; not started yet)"}`;
  const pt = $("pn-tools"); pt.textContent = "";
  pt.append(el("div", null, tools), el("div", "muted small", "MCP: " + ((t.mcp_servers || []).join(", ") || "none")));
  if ((t.mcp_tools || []).length) pt.append(el("div", "muted small", "Maestro tools: " + t.mcp_tools.map((x) => x.split(".").pop()).join(", ")));
  renderTreeBar(s);
  renderModeControls(s);
  renderArchBar(s);
  const u = s.total_usage;
  $("usage").textContent = u ? `in ${u.input_tokens} / out ${u.output_tokens} / cache read ${u.cache_read_input_tokens} / cache write ${u.cache_creation_input_tokens} · ${u.turns} turns · list-price est $${(u.est_cost_usd_list || 0).toFixed(4)}` : "No usage yet.";
  $("dev-toggle").textContent = s.dev_mode ? "Disable dev mode" : "Enable dev mode";
  $("dev-toggle").hidden = s.role !== "chat" || s.agent === "codex";
  // working indicator + send/stop button
  const r = s.runtime || {};
  const label = s.status === "waking" ? "Waking…" : s.status === "queued" ? `Queued${r.queue_position ? " #" + r.queue_position : ""}…` : "Working…";
  conv.setWorking(["running", "waking", "queued"].includes(s.status), label);
  if (!busy(s)) conv.settle();
  syncSend();
}
// Permission mode + effort controls (composer chips) and the header badge. Mode changes are user-only (UI token).
const modelsCache = new Map(); // agent -> { at, list }
async function modelsFor(agent) {
  const hit = modelsCache.get(agent);
  if (hit && Date.now() - hit.at < 60_000) return hit.list;
  const list = await api("GET", "/api/models?agent=" + agent).catch(() => ({ models: [] }));
  modelsCache.set(agent, { at: Date.now(), list });
  return list;
}
let modeCtlFor = "";
function renderModeControls(s) {
  const L = globalThis.MaestroLogic;
  const parent = s.parent_session_id ? state.sessions.get(s.parent_session_id) : null;
  const ms = L.modesFor(s, parent), sel = $("mode-sel");
  const key = s.id + "|" + s.role + "|" + s.agent + "|" + ms.map((m) => m.id).join();
  if (modeCtlFor !== key) {
    modeCtlFor = key; sel.textContent = "";
    for (const m of ms) { const o = new Option(m.label, m.id); o.dataset.short = m.label; o.dataset.desc = m.desc; sel.append(o); }
  }
  const cur = s.permission_mode === "default" ? "accept_edits" : s.permission_mode || "accept_edits";
  sel.value = ms.some((m) => m.id === cur) ? cur : "";
  $("mode-val").textContent = L.modeLabel(s.permission_mode);
  $("mode-chip").title = "Permission mode: " + L.modeLabel(s.permission_mode);
  const badge = $("mode-badge");
  badge.hidden = false; badge.textContent = L.modeLabel(s.permission_mode);
  badge.className = "mode-badge m-" + cur;
  badge.title = (L.MODES.find((m) => m.id === cur) || {}).desc || "";
  // effort: Claude one list, Codex per model; hidden for Maestro? no: every agent session may have one
  const es = $("effort-sel");
  const render = (choices) => {
    if (state.current !== s.id) return;
    const cur = (state.sessions.get(s.id) || s).effort || "";
    es.textContent = "";
    es.append(effortOption("", "Default"));
    for (const e of choices) es.append(effortOption(e, e));
    if (cur && !choices.includes(cur)) es.append(effortOption(cur, cur));
    es.value = cur;
    setMeLabel($("effort-val"), { model: L.sessionModelName(s), effort: cur });
    const ag = $("sess-agent"), agName = AGENT_LABEL[s.agent] || s.agent;
    ag.className = "ag-tag ag-" + (s.agent === "codex" ? "codex" : "claude"); ag.dataset.ini = (agName || "?").charAt(0); ag.textContent = agName; ag.title = "Agent: " + agName;
    $("effort-chip").title = (AGENT_LABEL[s.agent] || s.agent) + " \u00b7 model: " + L.sessionModelText(s) + (cur ? " \u00b7 effort: " + cur : "");
  };
  render([]);
  modelsFor(s.agent).then((list) => render(L.effortChoices(list, L.sessionModelId(s))));
}
async function setSessionPatch(patch) {
  const id = state.current; if (!id) return;
  try { const n = await api("PATCH", `/api/sessions/${id}`, patch); state.sessions.set(id, { ...state.sessions.get(id), ...n }); renderHead(); renderSessions(); }
  catch (e) { toast(e.message); renderHead(); }
}
bindChoice("mode-chip", "mode-sel", "Permission mode", true);
$("effort-chip").onclick = () => {
  const s = state.sessions.get(state.current); if (!s || $("effort-chip").disabled) return;
  const items = [{ header: "Model (fixed after creation)" }, { title: globalThis.MaestroLogic.sessionModelName(s) || "Default", desc: (s.resolved_model ? s.resolved_model + " · " : "") + "The model cannot be changed once the session exists", checked: true, disabled: true }];
  if ($("effort-sel").options.length > 1) selSection(items, "Reasoning effort", $("effort-sel"));
  popMenu($("effort-chip"), items, { label: "Model and reasoning effort", radio: true });
};
$("mode-sel").onchange = () => setSessionPatch({ permission_mode: $("mode-sel").value });
$("effort-sel").onchange = () => setSessionPatch({ effort: $("effort-sel").value || null });
// Archived session: read-only banner with Unarchive; composer and chips disabled.
function renderArchBar(s) {
  const bar = $("arch-bar"), arch = !!s.archived_at;
  bar.textContent = ""; bar.hidden = !arch;
  $("msg").disabled = arch; $("mode-chip").disabled = arch; $("effort-chip").disabled = arch; $("plus").disabled = arch || !canImages(s.agent);
  $("msg").placeholder = arch ? "Archived: unarchive to continue" : "Message";
  $("dev-toggle").disabled = arch; $("stop").disabled = arch;
  $("mic").disabled = arch;
  if (arch && voice && voice.which === "chat") voiceKill();
  if (!arch) return;
  const b = el("button", "btn", "Unarchive"); b.type = "button"; b.onclick = () => unarchiveSession(s.id);
  bar.append(el("span", "arch-text", `${MaestroLogic.archivedByText(s)} on ${new Date(s.archived_at).toLocaleDateString()}. This session is read-only and never wakes up until you unarchive it.`), b);
}
// "From sub-sessions" dock above the composer (design §9): the pending approvals and ask_user questions of every descendant of the open
// session, answerable here without opening the child. Same card as in the child's transcript; answers use the child's own endpoints.
const dock = { owner: null, items: new Map(), open: null, expanded: false, more: null, timer: 0 };
const DOCK_MAX = 5;
function dockEl() { return $("dock"); }
function dockOpen() { return dock.open == null ? !isNarrow() : dock.open; }
function dockReset(owner) {
  for (const it of dock.items.values()) clearTimeout(it.timer);
  dock.items.clear(); $("dock-body").textContent = ""; dock.more = null;
  dock.owner = owner; dock.open = null; dock.expanded = false;
}
// "Ask <parent>": puts a reference line into the open (parent) session's composer without sending it, so the user just types the question.
function askButton(child, requestId, pageId) {
  const page = state.sessions.get(pageId); if (!page || !child) return null;
  const b = el("button", "dk-ask", "Ask " + page.name); b.type = "button";
  b.title = `Put a reference to ${child.name} in the message box of ${page.name}`; b.setAttribute("aria-label", `Ask ${page.name} about ${child.name}`);
  b.onclick = () => askParent(pageId, child.name, requestId);
  return b;
}
function askParent(pageId, childName, requestId) {
  if (state.current !== pageId || $("msg").disabled) return;
  const ta = $("msg");
  ta.value = MaestroLogic.withAskRef(ta.value, MaestroLogic.askRef(childName, requestId));
  autosize(ta); syncSend(); ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length);
}
function dockItem(r, pageId) {
  const o = MaestroLogic.requestOrigin(r.session);
  const wrap = el("div", "dk-item"); wrap.dataset.sid = r.sessionId;
  const head = el("div", "dk-head");
  const open = el("a", "dk-open", "Open"); open.href = "#s=" + r.sessionId; open.title = `Open ${o.name}`; open.setAttribute("aria-label", `Open ${o.name}`);
  head.append(el("span", "dk-name", o.name), el("span", "sb-tag sb-agent", o.agent), el("span", "dk-role", o.label));
  if (r.via) head.append(el("span", "dk-via", "via " + r.via));
  const ask = askButton(r.session, r.approval && r.approval.requestId, pageId);
  if (ask) head.append(ask);
  head.append(open);
  const route = el("div", "dk-route"); route.hidden = true;
  const it = { el: wrap, route, outcome: null, card: null, r, closing: false, timer: 0 };
  it.card = conv.pendingCard(r.sessionId, r.approval, { cwd: r.session.cwd, decided: (out) => { it.outcome = out; if (it.closing) conv.closeCard(it.card, out); } });
  it.card.dataset.sid = r.sessionId;
  wrap.append(head, route, it.card);
  return it;
}
function dockTick() {
  const page = dock.owner;
  for (const it of dock.items.values()) {
    const rt = !it.closing && it.r.approval.routing;
    it.route.hidden = !rt; it.route.className = "dk-route" + (rt ? " " + rt.state : "");
    if (rt) it.route.textContent = MaestroLogic.routeLine(rt, page);
    it.el.classList.toggle("waiting", !!rt && rt.state === "waiting");
  }
}
function dockClose(key, it) {
  it.closing = true;
  conv.closeCard(it.card, it.outcome);
  it.el.classList.add("closing"); it.route.hidden = true;
  it.timer = setTimeout(() => { it.el.remove(); dock.items.delete(key); renderDock(); }, it.outcome ? 2600 : 1800);
}
function renderDock() {
  const host = dockEl(), L = MaestroLogic;
  const cur = state.view === "chat" && state.current ? state.sessions.get(state.current) : null;
  const id = cur ? cur.id : null;
  if (dock.owner !== id) dockReset(id);
  if (id && state.expandDock === id) { dock.open = true; state.expandDock = null; }
  const reqs = cur ? L.subRequests([...state.sessions.values()], state.approvals, id) : [];
  const win = L.dockWindow(reqs, DOCK_MAX, dock.expanded), keys = new Set(win.shown.map((r) => r.key)), all = new Set(reqs.map((r) => r.key));
  for (const [k, it] of [...dock.items]) {
    if (it.closing) continue;
    if (!all.has(k)) dockClose(k, it);                       // answered (here or elsewhere), session stopped / archived / deleted
    else if (!keys.has(k)) { clearTimeout(it.timer); it.el.remove(); dock.items.delete(k); } // still pending, just outside the visible window
  }
  const body = $("dock-body");
  let ref = body.firstChild;
  const skip = () => { while (ref && ref.classList && ref.classList.contains("closing")) ref = ref.nextSibling; };
  for (const r of win.shown) {
    let it = dock.items.get(r.key);
    if (!it) { it = dockItem(r, id); dock.items.set(r.key, it); }
    else it.r = r;
    skip();
    if (it.el === ref) ref = ref.nextSibling; else body.insertBefore(it.el, ref && ref === dock.more ? dock.more : ref); // existing cards are never moved (keeps focus and typed answers)
  }
  if (!dock.more) { dock.more = el("button", "dk-more"); dock.more.type = "button"; dock.more.onclick = () => { dock.expanded = !dock.expanded; renderDock(); }; }
  dock.more.hidden = !(win.hidden > 0 || (dock.expanded && reqs.length > DOCK_MAX));
  dock.more.textContent = dock.expanded ? "Show fewer" : `+${win.hidden} more`;
  if (body.lastChild !== dock.more) body.append(dock.more);
  const open = dockOpen(), c = L.dockCounts(reqs), busyClosing = [...dock.items.values()].some((x) => x.closing);
  host.hidden = !(reqs.length || busyClosing);
  host.classList.toggle("calm", !c.needs && !!c.parent);
  host.classList.toggle("open", open);
  const bar = $("dock-bar"); bar.setAttribute("aria-expanded", String(open));
  $("dock-title").textContent = reqs.length ? L.dockSummary(reqs) : "Request handled";
  $("dock-body").hidden = !open;
  dockTick();
  const waiting = [...dock.items.values()].some((x) => !x.closing && x.r.approval.routing && x.r.approval.routing.state === "waiting");
  if (waiting && !dock.timer) dock.timer = setInterval(() => { if (state.view === "chat") dockTick(); }, 1000);
  else if (!waiting && dock.timer) { clearInterval(dock.timer); dock.timer = 0; }
}
$("dock-bar").onclick = () => { dock.open = !dockOpen(); renderDock(); };
// Child view: link back to the parent. Parent view: compact strip of child cards (name, agent, status, last report line).
function renderTreeBar(s) {
  const bar = $("tree-bar"); bar.textContent = "";
  const { waiting, pwaiting } = waitSets();
  const par = s.parent_session_id && state.sessions.get(s.parent_session_id);
  if (s.parent_session_id) {
    const a = el("a", "tb-parent"); a.href = "#s=" + s.parent_session_id;
    a.append(icon("up"), el("span", "muted", "Sub-session of"), el("span", "tb-pname", par ? par.name : "parent (archived)"));
    if (s.branch) { const br = el("span", "tb-branch"); br.append(icon("branch"), el("span", null, s.branch)); a.append(br); }
    bar.append(a);
  }
  const kids = tree.kids(s.id);
  if (kids.length) {
    const strip = el("div", "kids"); strip.setAttribute("role", "list");
    for (const k of kids) {
      const w = isWaiting(k, waiting, pwaiting), pw = pwaiting.has(k.id);
      const c = el("a", "kid" + (w ? " awaiting" : "")); c.href = "#s=" + k.id; c.setAttribute("role", "listitem");
      const top = el("div", "kid-top"); top.append(statusIcon(k.status, w, pw), el("span", "kid-name", k.name), el("span", "kid-agent", AGENT_LABEL[k.agent] || k.agent));
      if (k.role === "worker" && workerRole(k) !== "worker") top.append(el("span", "kid-agent role-" + workerRole(k), workerRole(k)));
      const n = tree.desc(k.id).length;
      if (n) top.append(el("span", "kid-n", `+${n}`));
      const line = w ? "Needs input" : pw ? "Waiting for this session to approve" : k.report ? `${k.report.status}: ${firstLine(k.report.summary)}` : statusLabel(k);
      c.title = `${k.name} · ${statusLabel(k)}${k.report ? "\n" + k.report.summary : ""}`;
      c.append(top, el("div", "kid-line" + (w ? " wait" : k.report && k.report.status !== "done" ? " bad" : ""), line));
      strip.append(c);
    }
    bar.append(strip);
  }
  bar.hidden = !bar.childElementCount;
}
// One muted line under the composer, only while something needs attention (waking, queued, error, awaiting input); empty and 0 height otherwise.
function renderNotice(s) {
  const sr = $("status-row"), n = globalThis.MaestroLogic.sessionNotice(s, { queuePosition: (s.runtime || {}).queue_position, waitingForParent: waitSets().pwaiting.has(s.id) });
  sr.textContent = ""; sr.hidden = !n;
  if (n) sr.append(el("span", "notice n-" + n.level, n.text));
}
// Context ring left of the send button: arc = last prompt tokens / model context window (both as the CLI reported them). No window -> no arc, tooltip only.
const RING_R = 8, RING_C = 2 * Math.PI * RING_R;
function renderCtxRing(s) {
  const L = globalThis.MaestroLogic, c = L.ctxRing(s.context_tokens, s.context_window), b = $("ctx-ring");
  const text = L.ctxText(s.context_tokens, s.context_window);
  b.dataset.level = c.level; b.dataset.tip = text; b.setAttribute("aria-label", "Context: " + text); b.title = text;
  b.classList.toggle("nofill", c.frac == null);
  $("ctx-arc").setAttribute("stroke-dasharray", `${(c.frac || 0) * RING_C} ${RING_C}`);
  if (!$("ctx-pop").hidden) $("ctx-pop").textContent = text;
}
(() => {
  const b = $("ctx-ring"), pop = $("ctx-pop");
  const hide = () => { pop.hidden = true; b.setAttribute("aria-expanded", "false"); };
  const show = () => { pop.textContent = b.dataset.tip || ""; pop.hidden = false; b.setAttribute("aria-expanded", "true"); };
  b.addEventListener("click", (ev) => { ev.stopPropagation(); pop.hidden ? show() : hide(); });
  b.addEventListener("mouseenter", () => { if (window.matchMedia("(hover: hover)").matches) show(); });
  b.addEventListener("mouseleave", () => { if (document.activeElement !== b) hide(); });
  b.addEventListener("blur", hide);
  document.addEventListener("click", (ev) => { if (!pop.hidden && !b.contains(ev.target)) hide(); });
  document.addEventListener("keydown", (ev) => { if (ev.key === "Escape") hide(); });
})();
function syncSend() {
  const s = state.sessions.get(state.current);
  const has = !!$("msg").value.trim() || att.chat.length > 0;
  const stop = !has && busy(s);
  const b = $("send");
  b.classList.toggle("stop", stop); b.classList.toggle("ready", has);
  b.disabled = (!has && !stop) || !!(s && s.archived_at) || att.sending;
  b.setAttribute("aria-label", stop ? "Stop process" : "Send"); b.title = stop ? "Stop process" : "Send";
}

function nearBottom() { const l = $("log"); return l.scrollHeight - l.scrollTop - l.clientHeight < 200; }
function scrollDown(force) { const l = $("log"); if (force || nearBottom()) l.scrollTop = l.scrollHeight; }
function addDenial(text) {
  $("denials-box").hidden = false;
  $("denials").append(el("li", null, text));
  $("denials-n").textContent = String($("denials").children.length);
}

async function openSession(id) {
  closeMenu();
  if (state.current !== id) clearAtt("chat");
  state.current = id; state.lastSeq = 0; state.loading = true; state.buf = [];
  conv.reset();
  $("denials").textContent = ""; $("denials-box").hidden = true; $("denials-n").textContent = "0";
  show("chat"); renderHead(); renderSessions();
  if (store.get("panelOpen") && !window.matchMedia("(max-width: 1100px)").matches) setPanel(true, true);
  try {
    const events = await api("GET", `/api/sessions/${id}/events?after=0`);
    if (state.current !== id) return;
    for (const e of events) { noteImages(e); conv.add(e, false); state.lastSeq = e.seq; }
    for (const e of state.buf) if (e.seq > state.lastSeq) { noteImages(e); conv.add(e, true); state.lastSeq = e.seq; }
  } catch (e) { console.error("openSession", e); toast(e.message); }
  finally { if (state.current === id) { state.loading = false; state.buf = []; renderHead(); } }
  scrollDown(true);
  restoreCarry(id);
  focusRequest();
  if (!isTouch()) $("msg").focus();
}
function goHome() {
  state.current = null; closeMenu(); show("home"); renderSessions(); syncChips(); newSubmitState(); renderHomeNeeds();
  if (!isTouch()) $("new-msg").focus();
}
function route() {
  if (state.view === "login") return;
  if (location.hash === "#inbox") return showInbox();
  const m = /s=([0-9a-f-]{36})/.exec(location.hash);
  if (m && state.sessions.has(m[1])) { if (m[1] !== state.current || state.view !== "chat") openSession(m[1]); }
  else goHome();
}
window.addEventListener("hashchange", route);

$("send-form").onsubmit = async (ev) => {
  ev.preventDefault();
  voiceKill(); // what was recognised is in the box already; nothing may arrive after it is read
  const text = $("msg").value, id = state.current, imgs = att.chat;
  if (!text.trim() && !imgs.length) { if (busy(state.sessions.get(id))) stopSession(id); return; }
  if (att.sending || !attReady("chat")) return;
  if (!imgs.length) {
    $("msg").value = ""; autosize($("msg")); syncSend();
    try { await api("POST", `/api/sessions/${id}/messages`, { text }); scrollDown(true); }
    catch (e) { toast(e.message); $("msg").value = text; autosize($("msg")); syncSend(); }
    return;
  }
  // with images: upload them to this session first (text and thumbnails stay until the message is accepted)
  att.sending = true; renderAtt("chat"); syncSend();
  try {
    const ids = await uploadAll(id, imgs);
    await api("POST", `/api/sessions/${id}/messages`, { text, attachments: ids });
    if (state.current === id) { $("msg").value = ""; autosize($("msg")); clearAtt("chat"); }
    scrollDown(true);
  } catch (e) { toast(e.message); }
  finally { att.sending = false; renderAtt("chat"); syncSend(); }
};
function autosize(t) { t.style.height = "auto"; t.style.height = Math.min(t.scrollHeight, window.innerHeight * 0.4) + "px"; }
$("msg").addEventListener("input", () => { autosize($("msg")); syncSend(); });
// Desktop: Enter sends, Shift+Enter newline. Touch: Enter is a newline; the send button sends.
$("msg").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing && !isTouch()) { e.preventDefault(); $("send-form").requestSubmit(); } });

// ---- live stream ----
function setConn(on) { $("conn").classList.toggle("on", on); $("conn-label").textContent = on ? "Connected" : "Reconnecting…"; }
function showUpdateBar() {
  if ($("upd-bar")) return;
  const b = el("button", "upd-bar", "Maestro was updated. Tap to reload this page."); b.id = "upd-bar"; b.type = "button";
  b.onclick = () => location.reload(); document.body.append(b);
}
async function refreshSessions() {
  try {
    const st = await api("GET", "/api/state");
    state.sessions = new Map([...st.sessions, ...(st.archived || [])].map((s) => [s.id, { ...(state.sessions.get(s.id) || {}), ...s }]));
    state.agents = st.agents || state.agents;
    renderSessions(); renderHead();
    if (state.current && !state.sessions.has(state.current)) { state.current = null; location.hash = "new"; route(); }
  } catch {}
}
function connect() {
  if (state.es) state.es.close();
  const es = new EventSource("/api/stream"); state.es = es;
  es.onopen = () => setConn(true);
  es.onerror = () => setConn(false); // EventSource reconnects itself, sending Last-Event-ID
  es.addEventListener("hello", (m) => {
    const d = JSON.parse(m.data); state.approvals = d.approvals; state.quota = d.quota || {};
    if (d.ui) { if (state.ui && state.ui !== d.ui) showUpdateBar(); state.ui = state.ui || d.ui; }
    if (state.helloSeen) refreshSessions(); // reconnect (daemon restart or a dropped stream): rows may have changed meanwhile
    state.helloSeen = true;
    renderQuota(); renderAwaiting(); renderSessions(); conv.syncApprovals(state.current);
    loadInbox();
  });
  es.addEventListener("inbox", (m) => onInboxMessage(JSON.parse(m.data)));
  es.addEventListener("event", (m) => {
    const e = JSON.parse(m.data);
    if (e.session_id !== state.current) return;
    if (state.loading) { state.buf.push(e); return; }
    if (e.seq > state.lastSeq) { const nb = nearBottom(); noteImages(e); conv.add(e, true); state.lastSeq = e.seq; scrollDown(nb); }
  });
  es.addEventListener("delta", (m) => {
    const d = JSON.parse(m.data);
    if (d.sessionId !== state.current || d.parentToolUseId || state.loading) return;
    const nb = nearBottom(); conv.delta(d.text); scrollDown(nb);
  });
  es.addEventListener("session", (m) => {
    const { session } = JSON.parse(m.data);
    const prev = state.sessions.get(session.id) || {};
    // live session rows are raw DB rows; refresh the full view (toolset, parsed usage) via REST
    api("GET", `/api/sessions/${session.id}`).then((s) => {
      state.sessions.set(s.id, { ...prev, ...s });
      if (state.current === s.id) renderHead();
      else { const cur = state.sessions.get(state.current); if (cur && state.view === "chat" && (cur.id === s.parent_session_id || cur.parent_session_id === s.id)) { renderTreeBar(cur); if (cur.id === s.parent_session_id) renderKids(cur); } }
      renderSessions();
    }).catch(() => {});
  });
  es.addEventListener("session_deleted", (m) => { dropSessions(JSON.parse(m.data).ids || []); });
  es.addEventListener("approvals", (m) => {
    state.approvals = JSON.parse(m.data).approvals; renderAwaiting(); renderSessions();
    conv.syncApprovals(state.current); focusRequest();
    const cur = state.sessions.get(state.current); if (cur && state.view === "chat") renderTreeBar(cur);
  });
  es.addEventListener("rate_limit", (m) => { const d = JSON.parse(m.data); if (d.agent && d.quota) state.quota[d.agent] = d.quota; renderQuota(); });
}

async function boot() {
  const st = await api("GET", "/api/state");
  state.sessions = new Map([...st.sessions, ...(st.archived || [])].map((s) => [s.id, s]));
  state.approvals = st.approvals; state.quota = st.quota || {}; state.agents = st.agents || {};
  const c = store.get("lastCwd"); if (c && !$("new-cwd").value) $("new-cwd").value = c;
  state.view = null;
  syncNewForm(); newSubmitState(); renderQuota(); renderAwaiting(); loadInbox(); connect();
  route();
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
})();
