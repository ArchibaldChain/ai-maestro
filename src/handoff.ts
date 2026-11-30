import fs from "node:fs";
import "../public/logic.js";
import type { EventRow, SessionRow, Store } from "./db.ts";
import { gitQuery, gitToplevel } from "./worktree.ts";

/**
 * Handoff brief (design §7.3): built by the daemon from the session row, the live git state of its worktree, the event log,
 * the latest plan / checklist and pending questions. No model writes it, so it also works when quota is exhausted.
 * Budget 6000 characters; when over, the recent messages shrink first (fewer, then shorter), then the git / plan blocks.
 */
export const BRIEF_BUDGET = 6000;
export const BRIEF_LAST_N = 6;
const MSG_CHARS = 400;

const L = () => (globalThis as any).MaestroLogic;
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, Math.max(0, n - 1)) + "…" : s);
const flat = (s: unknown) => String(s ?? "").replace(/\s+/g, " ").trim();

export interface PendingItem { toolName: string; input?: unknown; question?: { items: { text: string; choices?: string[] }[] }; policy?: { summary?: string } }

/** Checklist reconstructed from Claude's TodoWrite / TaskCreate / TaskUpdate / TaskList tool calls (no normalized plan events exist yet, §6.9). */
export function planSnapshot(store: Store, sessionId: string): { text: string; items: number } | null {
  const logic = L();
  if (!logic) return null;
  const st = logic.newTasks();
  const created = new Map<string, any>();
  const names = new Map<string, string>();
  let any = false;
  const rows = store.db.prepare("SELECT kind, payload FROM event WHERE session_id = ? AND kind IN ('tool_use','tool_result') ORDER BY seq LIMIT 50000").all(sessionId) as unknown as Pick<EventRow, "kind" | "payload">[];
  for (const r of rows) {
    let p: any; try { p = JSON.parse(r.payload); } catch { continue; }
    if (r.kind === "tool_use" && /^(TodoWrite|TaskCreate|TaskUpdate)$/.test(p?.name)) {
      const a = logic.apply(st, p.name, p.input);
      any = true; names.set(p.id, p.name); if (a.created) created.set(p.id, a.created);
    } else if (r.kind === "tool_use" && p?.name === "TaskList") names.set(p.id, "TaskList");
    else if (r.kind === "tool_result" && names.has(p?.tool_use_id) && !p.is_error) {
      logic.applyResult(st, names.get(p.tool_use_id), created.get(p.tool_use_id), typeof p.content === "string" ? p.content : JSON.stringify(p.content ?? ""));
    }
  }
  if (!any || !st.items.length) return null;
  const mark: Record<string, string> = { completed: "[x]", in_progress: "[~]", pending: "[ ]" };
  return { items: st.items.length, text: st.items.map((t: any) => `${mark[t.status] ?? "[ ]"} ${flat(t.text)}`).join("\n") };
}

function gitBlock(s: SessionRow): { stat: string; log: string } {
  const dir = s.worktree ?? s.cwd;
  if (s.worktree && !fs.existsSync(s.worktree)) return { stat: `(worktree ${s.worktree} no longer exists: no live git state)`, log: "" };
  if (!fs.existsSync(dir) || !gitToplevel(dir)) return { stat: `(${dir} is not a git repository: no git state)`, log: "" };
  let stat = "", log = "";
  try { stat = gitQuery(dir, ["diff", "--stat", "HEAD"]); } catch (e: any) { stat = `(git diff failed: ${flat(e.stderr || e.message).slice(0, 120)})`; }
  try { log = gitQuery(dir, ["log", "--oneline", "-5"]); } catch (e: any) { log = `(no commits or git log failed: ${flat(e.stderr || e.message).slice(0, 120)})`; }
  return { stat: stat || "(no uncommitted changes)", log };
}

export interface Brief { text: string; budget: number; truncated: boolean; messages: number; has_plan: boolean; git: boolean }

export function buildBrief(store: Store, sessionId: string, o: { pending?: PendingItem[]; budget?: number; lastN?: number } = {}): Brief {
  const s = store.getSession(sessionId);
  if (!s) throw new Error("no such session");
  const budget = o.budget ?? BRIEF_BUDGET;
  const project = store.getProject(s.project_id);
  const head = [`# Handoff from session ${s.id} (${s.agent}/${s.model ?? "default model"})`,
    `Session "${s.name}" · role ${s.role}${s.worker_role && s.worker_role !== "worker" ? ` (${s.worker_role})` : ""} · status ${s.status}`,
    `Project: ${project?.name ?? "?"}  cwd: ${s.cwd}${s.worktree ? `  worktree: ${s.worktree}` : ""}${s.branch ? `  branch: ${s.branch}` : ""}`].join("\n");
  const g = gitBlock(s);
  const gitText = `## Files changed (git diff --stat HEAD, live)\n${clip(g.stat, 1500)}${g.log ? `\n## Recent git log (live)\n${clip(g.log, 700)}` : ""}`;
  const plan = planSnapshot(store, s.id);
  const planText = plan ? `## Current plan / todo (last checklist the session kept; [x] done, [~] in progress)\n${clip(plan.text, 1500)}` : "";
  const msgs = (store.db.prepare("SELECT kind, trigger, payload, text FROM event WHERE session_id = ? AND kind IN ('user_msg','assistant_msg') ORDER BY seq DESC LIMIT ?")
    .all(s.id, o.lastN ?? BRIEF_LAST_N) as any[]).reverse().map((e) => {
    let t = e.text, imgs = 0;
    try { const pl = JSON.parse(e.payload); if (t == null) t = pl.text; if (Array.isArray(pl.images)) imgs = pl.images.length; } catch {}
    // images are never embedded in a brief: only a note that they existed (the new session cannot see them)
    const note = imgs ? `[${imgs} image${imgs === 1 ? "" : "s"} omitted]` : "";
    return { who: e.kind === "user_msg" ? (e.trigger && e.trigger !== "user" ? `user (${e.trigger})` : "user") : "assistant", text: [note, flat(t)].filter(Boolean).join(" ") };
  });
  const lines: string[] = [];
  for (const p of o.pending ?? []) {
    if (p.question) for (const q of p.question.items) lines.push(`- question waiting for the user: ${clip(flat(q.text), 300)}${q.choices?.length ? ` [${q.choices.join(" | ")}]` : ""}`);
    else lines.push(`- approval waiting: ${p.toolName} ${clip(flat(p.policy?.summary ?? JSON.stringify(p.input ?? {})), 240)}`);
  }
  let rep: any = null; try { rep = s.report ? JSON.parse(s.report) : null; } catch {}
  if (rep) lines.push(`- last report (${rep.status}): ${clip(flat(rep.summary), 400)}`);
  const pendingText = lines.length ? `## Pending question / awaiting input\n${lines.join("\n")}` : "";
  const foot = `Details: use search_history (session_id="${s.id}") to look up anything older; the full history of this session is searchable from your session.`;
  const render = (n: number, len: number, trimPlanGit = 1) => {
    const shown = msgs.slice(msgs.length - n);
    const m = n ? `## Last ${shown.length} messages (from the event log)\n${shown.map((x) => `${x.who}: ${clip(x.text, len)}`).join("\n")}` : "";
    const gt = trimPlanGit < 1 ? clip(gitText, Math.floor(gitText.length * trimPlanGit)) : gitText;
    const pt = trimPlanGit < 1 ? clip(planText, Math.floor(planText.length * trimPlanGit)) : planText;
    return [head, gt, pt, m, pendingText, foot].filter(Boolean).join("\n\n");
  };
  let text = "", used = 0;
  const attempt = (n: number, len: number, f = 1) => { text = render(n, len, f); used = n; return text.length <= budget; };
  let ok = false;
  for (let n = msgs.length; n >= 1 && !ok; n--) ok = attempt(n, MSG_CHARS); // fewer messages first
  for (const len of [300, 200, 120, 60]) { if (ok) break; ok = attempt(Math.min(1, msgs.length), len); } // then shorter ones
  if (!ok) ok = attempt(0, 0);
  for (const f of [0.75, 0.5, 0.3]) { if (ok) break; ok = attempt(0, 0, f); } // last resort: git / plan blocks shrink
  let truncated = used < msgs.length || (!ok);
  if (text.length > budget) text = text.slice(0, budget - 1) + "…";
  if (used < msgs.length) truncated = true;
  return { text, budget, truncated, messages: used, has_plan: !!plan, git: !g.stat.startsWith("(") };
}
