import { EventEmitter } from "node:events";
import type { InboxRow, Store } from "./db.ts";
import type { Attention, AttentionFeed, NotifySource, Resolution } from "./attention.ts";
import type { LiveMessage } from "./session-manager.ts";

/**
 * The in-app notification inbox (design §8.6): a subscriber of the AttentionFeed that persists items (table inbox_item, schema v13)
 * for the web UI. Approval/question items stay 'open' until the request is answered (any path: user, parent, timeout, session
 * stopped / archived) and then become 'resolved'; everything else is 'info'. The Slack mute does not apply here. Summaries are the
 * safe one-liners of the feed (no raw tool input, command, diff or file content). Emits "change" for the SSE stream.
 */

export const INBOX_MAX_ITEMS = 500;
export const INBOX_MAX_AGE_MS = 30 * 24 * 3600_000;
const ACTIONABLE = new Set(["approvals", "questions"]);

export interface InboxChange {
  type: "new" | "updated" | "resolved" | "read" | "removed";
  items?: InboxRow[];
  removed?: number[];
  /** Items of these (deleted) sessions are gone. */
  sessions?: string[];
  counts: { unread: number; needs: number; total: number };
}

export interface InboxOpts {
  store: Store;
  feed: AttentionFeed;
  source: Pick<NotifySource, "on" | "off" | "listApprovals">;
  /** Informational items of one session and kind within this time become one row with a count (default 1500 ms). */
  coalesceMs?: number;
  maxItems?: number;
  maxAgeMs?: number;
  log?: (s: string) => void;
}

export class Inbox extends EventEmitter {
  private readonly o: InboxOpts;
  private readonly store: Store;
  private timer: NodeJS.Timeout | null = null;
  private readonly onAttention = (a: Attention) => { try { this.add(a); } catch (e: any) { this.o.log?.(`inbox: internal error ${String(e?.message ?? e).slice(0, 120)}`); } };
  private readonly onResolved = (r: Resolution) => { try { this.resolve(r.sessionId, r.requestId); } catch (e: any) { this.o.log?.(`inbox: internal error ${String(e?.message ?? e).slice(0, 120)}`); } };
  private readonly onLive = (m: LiveMessage) => { if (m.kind === "session_deleted" && m.ids.length) this.removeIds(m.ids); };

  constructor(o: InboxOpts) {
    super();
    this.o = o; this.store = o.store;
    // open items whose request is not pending any more (the daemon restarted, or it was answered while we were not listening)
    const pending = new Set(o.source.listApprovals().map((a) => `${a.sessionId}/${a.requestId}`));
    for (const r of this.store.inboxOpen()) if (!pending.has(`${r.session_id}/${r.request_id}`)) this.store.inboxResolve(r.session_id ?? "", r.request_id ?? undefined);
    this.prune();
    o.feed.on("attention", this.onAttention);
    o.feed.on("resolved", this.onResolved);
    o.source.on("live", this.onLive);
    this.timer = setInterval(() => this.prune(), 24 * 3600_000);
    this.timer.unref();
  }

  dispose() {
    this.o.feed.off("attention", this.onAttention);
    this.o.feed.off("resolved", this.onResolved);
    this.o.source.off("live", this.onLive);
    if (this.timer) clearInterval(this.timer);
    this.removeAllListeners();
  }

  counts() { return this.store.inboxCounts(); }
  list(o: { unread?: boolean; limit?: number } = {}) { return this.store.inboxList(o); }

  private change(c: Omit<InboxChange, "counts">) { this.emit("change", { ...c, counts: this.store.inboxCounts() } satisfies InboxChange); }

  private add(a: Attention) {
    const s = a.sessionId ? this.store.getSession(a.sessionId) : null;
    if (a.sessionId && !s) return;
    const actionable = ACTIONABLE.has(a.kind);
    const summary = `${a.title} · ${a.detail.replace(/\n/g, " · ")}`.slice(0, 200);
    if (!actionable && a.sessionId) {
      const since = new Date(Date.now() - (this.o.coalesceMs ?? 1500)).toISOString();
      const prev = this.store.inboxCoalesceTarget(a.sessionId, a.kind, since);
      if (prev) {
        const n = prev.count + 1;
        this.store.inboxBump(prev.id, `${n} updates · ${a.title} · ${a.detail.replace(/\n/g, " · ")}`.slice(0, 200));
        return this.change({ type: "updated", items: this.store.inboxByIds([prev.id]) });
      }
    }
    const project = s ? this.store.getProject(s.project_id)?.name ?? null : null;
    const row = this.store.inboxInsert({ kind: a.kind, session_id: a.sessionId, session_name: s?.name ?? null, project, agent: s?.agent ?? null, summary,
      risk: a.risk, category: a.category, request_id: a.requestId, dedupe_key: a.key.startsWith("err:") ? null : a.key, status: actionable ? "open" : "info" });
    if (row) this.change({ type: "new", items: [row] });
  }

  private resolve(sessionId: string, requestId?: string) {
    const ids = this.store.inboxResolve(sessionId, requestId);
    if (ids.length) this.change({ type: "resolved", items: this.store.inboxByIds(ids) });
  }

  markRead(ids?: number[]) {
    const changed = this.store.inboxMarkRead(ids);
    if (changed.length) this.change({ type: "read", items: this.store.inboxByIds(changed) });
    return changed.length;
  }

  /** Removes resolved and read items. */
  clear() {
    const removed = this.store.inboxClear();
    if (removed.length) this.change({ type: "removed", removed });
    return removed.length;
  }

  private removeIds(sessionIds: string[]) {
    // rows of deleted sessions are removed by Store.deleteSessions; tell the clients
    this.emit("change", { type: "removed", sessions: sessionIds, counts: this.store.inboxCounts() } satisfies InboxChange);
  }

  prune() {
    const removed = this.store.inboxPrune(this.o.maxItems ?? INBOX_MAX_ITEMS, this.o.maxAgeMs ?? INBOX_MAX_AGE_MS);
    if (removed.length) this.change({ type: "removed", removed });
    return removed.length;
  }
}
