import { EventEmitter } from "node:events";
import type { AgentKind, EventRow, SessionRow, Store } from "./db.ts";
import type { Quota } from "./agents/types.ts";
import type { LiveMessage, PendingApproval } from "./session-manager.ts";
import { safeText } from "./slack.ts";

/**
 * The daemon's "attention events" (design §8.6): a normalized stream derived from the manager's live messages (never from stored
 * history, so a restart replays nothing), filtered (no archived sessions, nothing of the Maestro's own reports/errors),
 * deduplicated per request / report / cooldown. Transport independent: the Slack notifier and the in-app inbox are subscribers.
 * Every text here comes from fixed templates plus short escaped excerpts (safeText); no raw tool input, command, diff or file content.
 */

export const NOTIFY_KINDS = ["approvals", "questions", "finished", "failed", "quota"] as const;
export type NotifyKind = (typeof NOTIFY_KINDS)[number];
export const NOTIFY_KIND_LABEL: Record<NotifyKind, string> = {
  approvals: "Approval requests", questions: "Questions (ask_user)", finished: "Finished (reported done)", failed: "Failed, blocked or errored", quota: "Usage limit 80% / 95%",
};

/** The slice of the SessionManager the feed needs (tests pass an EventEmitter). */
export interface NotifySource {
  on(ev: "live", fn: (m: LiveMessage) => void): unknown;
  off(ev: "live", fn: (m: LiveMessage) => void): unknown;
  listApprovals(): PendingApproval[];
  quota: Partial<Record<AgentKind, Quota>>;
}

export interface Attention {
  kind: NotifyKind;
  sessionId: string | null;
  title: string;
  /** One safe line (Slack detail / inbox summary body). */
  detail: string;
  /** Extra line with a truncated command/path; only shown when MAESTRO_SLACK_DETAIL=1 and never stored in the inbox. */
  extra?: string;
  broadcast: boolean;
  key: string;
  requestId?: string;
  risk?: string;
  category?: string;
}
/** An approval/question request went away (answered, timed out, session stopped/archived/deleted). requestId undefined = all of the session. */
export interface Resolution { sessionId: string; requestId?: string }

export function categoryOf(a: PendingApproval): string {
  const p = a.policy;
  const kind = p?.kind === "command" ? "shell command" : p?.kind === "file_write" || p?.kind === "file_change" ? "file change" : p?.kind === "file_read" ? "file read"
    : /^mcp/i.test(a.toolName) ? "MCP tool" : /fetch|search|web/i.test(a.toolName) ? "network" : "tool request";
  const zones = new Set((p?.paths ?? []).map((x) => x.zone));
  const where = zones.has("deny") ? "credential/data path" : zones.has("protected") ? "protected file" : zones.has("outside") ? "outside the project" : "";
  return where ? `${kind}, ${where}` : kind;
}

function detailText(a: PendingApproval): string {
  const p = a.policy;
  const cmd = typeof p?.command === "string" ? p.command : typeof (a.input as any)?.command === "string" ? (a.input as any).command : "";
  if (cmd) return `Command: ${safeText(cmd, 160)}`;
  const path = p?.paths?.[0]?.path ?? (a.input as any)?.file_path ?? (a.input as any)?.path ?? "";
  return path ? `Path: ${safeText(path, 160)}` : "";
}

const DEDUPE_MAX = 2000;

export class AttentionFeed extends EventEmitter {
  private readonly store: Store;
  private readonly source: NotifySource;
  private readonly log?: (s: string) => void;
  private readonly handler = (m: LiveMessage) => { try { this.onLive(m); } catch (e: any) { this.log?.(`notify: internal error ${String(e?.message ?? e).slice(0, 120)}`); } };
  private seenApprovals = new Set<string>();
  private routed = new Set<string>();
  private statusOf = new Map<string, string>();
  private quotaState = new Map<string, { reset: string; level: number }>();
  private dedupe = new Set<string>();
  private lastByKey = new Map<string, number>();
  private stopped = false;

  constructor(o: { store: Store; source: NotifySource; log?: (s: string) => void }) {
    super();
    this.store = o.store; this.source = o.source; this.log = o.log;
    // seeded from "now": whatever is already pending / errored / over quota at startup is not announced again
    for (const a of o.source.listApprovals()) { const k = `${a.sessionId}/${a.requestId}`; this.seenApprovals.add(k); if (a.routing?.state === "waiting") this.routed.add(k); }
    for (const s of o.store.listSessions()) this.statusOf.set(s.id, s.status);
    for (const [agent, q] of Object.entries(o.source.quota)) for (const w of q?.windows ?? []) this.quotaState.set(`${agent}/${w.name}`, { reset: String(w.resetsAt ?? ""), level: levelOf(w.used) });
    o.source.on("live", this.handler);
  }

  dispose() { this.stopped = true; this.source.off("live", this.handler); this.removeAllListeners(); }

  private onLive(m: LiveMessage) {
    switch (m.kind) {
      case "approvals": return this.onApprovals(m.approvals);
      case "event": return this.onEvent(m.event);
      case "session": return this.onSession(m.session);
      case "rate_limit": return this.onQuota(m.agent, m.quota);
      case "session_deleted": for (const id of m.ids) this.statusOf.delete(id); return;
    }
  }

  private onApprovals(list: PendingApproval[]) {
    const now = new Set<string>();
    for (const a of list) {
      const key = `${a.sessionId}/${a.requestId}`;
      now.add(key);
      const waitingForParent = a.routing?.state === "waiting";
      if (!this.seenApprovals.has(key)) {
        this.seenApprovals.add(key);
        if (waitingForParent) { this.routed.add(key); continue; } // the parent decides first; only an escalation reaches the user
        this.approvalItem(a, false);
      } else if (this.routed.has(key) && !waitingForParent) {
        this.routed.delete(key);
        this.approvalItem(a, true);
      }
    }
    for (const k of [...this.seenApprovals]) if (!now.has(k)) {
      this.seenApprovals.delete(k); this.routed.delete(k);
      const i = k.indexOf("/");
      this.emit("resolved", { sessionId: k.slice(0, i), requestId: k.slice(i + 1) } satisfies Resolution);
    }
  }

  private approvalItem(a: PendingApproval, escalated: boolean) {
    const key = `req:${a.sessionId}/${a.requestId}`;
    if (a.question) {
      const q = a.question.items[0]?.text ?? "";
      const more = a.question.items.length > 1 ? ` (+${a.question.items.length - 1} more)` : "";
      return this.add({ kind: "questions", sessionId: a.sessionId, title: "Question for you", detail: `${safeText(q, 200)}${more}`, broadcast: true, key, requestId: a.requestId });
    }
    const risk = a.policy?.risk ?? "unknown";
    const category = categoryOf(a);
    this.add({ kind: "approvals", sessionId: a.sessionId, title: "Approval needed", detail: `Risk: ${risk} · ${category}${escalated ? " · escalated from the parent session" : ""}`,
      extra: detailText(a) || undefined, broadcast: true, key, requestId: a.requestId, risk, category });
  }

  private onEvent(e: EventRow) {
    if (e.kind !== "status" || e.trigger !== "tool:report_result") return;
    let r: any;
    try { r = JSON.parse(e.payload)?.report; } catch { return; }
    if (!r || !["done", "failed", "blocked"].includes(r.status)) return;
    const done = r.status === "done";
    this.add({ kind: done ? "finished" : "failed", sessionId: e.session_id, title: done ? "Finished" : r.status === "blocked" ? "Blocked" : "Failed", detail: `Report: ${safeText(r.summary, 200)}`, broadcast: false, key: `report:${e.seq}` });
  }

  private onSession(s: SessionRow) {
    const prev = this.statusOf.get(s.id);
    this.statusOf.set(s.id, s.status);
    if (prev === undefined || prev === "error" || s.status !== "error") return;
    const err = this.store.lastEventOf(s.id, ["error"]);
    let cat = "the process died or the turn failed";
    if (err && Date.now() - Date.parse(err.ts) < 15_000) {
      try { const p = JSON.parse(err.payload) ?? {}; cat = "start_failed" in p ? "the session could not start" : "send_failed" in p ? "a message could not be sent" : "the turn ended with an error"; } catch { /* keep */ }
    }
    // a session that errors repeatedly (restart loops) is one message per 5 minutes
    this.add({ kind: "failed", sessionId: s.id, title: "Session error", detail: `Error: ${cat}`, broadcast: false, key: `err:${s.id}` }, 5 * 60_000);
  }

  private onQuota(agent: AgentKind, q: Quota) {
    for (const w of q?.windows ?? []) {
      const key = `${agent}/${w.name}`;
      const reset = String(w.resetsAt ?? "");
      let st = this.quotaState.get(key);
      if (!st || st.reset !== reset) { st = { reset, level: 0 }; this.quotaState.set(key, st); }
      const level = levelOf(w.used);
      if (level > st.level) {
        st.level = level;
        this.add({ kind: "quota", sessionId: null, title: `Usage limit ${level}%`, detail: `${agent}: ${safeText(w.name, 40)} window at ${Math.round(w.used * 100)}%`, broadcast: false, key: `quota:${key}:${reset}:${level}` });
      } else if (level < st.level) st.level = level;
    }
  }

  /** Never for archived sessions; never for the Maestro's own reports/errors (its questions and approvals still need the user). */
  private allowed(it: Attention): boolean {
    if (!it.sessionId) return true;
    const s = this.store.getSession(it.sessionId);
    if (!s || s.archived_at) return false;
    if (s.role === "maestro" && it.kind !== "questions" && it.kind !== "approvals") return false;
    return true;
  }

  private add(it: Attention, cooldownMs = 0) {
    if (this.stopped) return;
    if (cooldownMs) { const last = this.lastByKey.get(it.key); if (last && Date.now() - last < cooldownMs) return; }
    else if (this.dedupe.has(it.key)) return;
    if (!this.allowed(it)) return;
    if (cooldownMs) this.lastByKey.set(it.key, Date.now());
    else { this.dedupe.add(it.key); if (this.dedupe.size > DEDUPE_MAX) this.dedupe.delete(this.dedupe.values().next().value as string); }
    this.emit("attention", it);
  }

  /** For the Slack notifier's late re-check (archived while it coalesces). */
  stillAllowed(it: Attention) { return this.allowed(it); }
}

function levelOf(used: number) { return used >= 0.95 ? 95 : used >= 0.8 ? 80 : 0; }
