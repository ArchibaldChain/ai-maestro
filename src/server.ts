import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { COOKIE_NAME, MCP_PATH } from "./config.ts";
import { createMcpHandler } from "./mcp.ts";
import { tokenEquals } from "./net.ts";
import { FsError, listDirs, resolveRoots } from "./fs-browse.ts";
import { ModelCatalog } from "./models.ts";
import { buildBrief } from "./handoff.ts";
import { gitQuery, gitToplevel } from "./worktree.ts";
import { canonicalRulePattern, parsePermissionMode, PERMISSION_MODES } from "./policy.ts";
import type { Store } from "./db.ts";
import { StateError, type LiveMessage, type SessionManager } from "./session-manager.ts";
import { NOTIFY_KINDS, type Notifier } from "./notify.ts";
import type { Inbox, InboxChange } from "./inbox.ts";
import { ATTACHMENT_ID, ATTACH_LIMITS, AttachmentError, EXT_MIME } from "./attachments.ts";

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
const STATIC: Record<string, [string, string]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/errfmt.js": ["errfmt.js", "text/javascript; charset=utf-8"],
  "/logic.js": ["logic.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
  "/favicon.ico": ["brand/favicon.ico", "image/x-icon"],
  "/brand/logo.png": ["brand/logo.png", "image/png"],
  "/brand/logo-192.png": ["brand/logo-192.png", "image/png"],
  "/brand/logo-32.png": ["brand/logo-32.png", "image/png"],
};

/** Cheap fingerprint of the served front end (mtime+size), so an open page can notice it is stale after an update. */
function uiVersion() {
  try {
    return Object.values(STATIC).map(([f]) => { const st = fs.statSync(path.join(PUBLIC_DIR, f)); return `${st.size}:${Math.floor(st.mtimeMs)}`; }).join("|");
  } catch { return ""; }
}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

function parseCookies(h: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (h ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

/** TLS on our own listener, or a reverse proxy that terminates it (it can only make the cookie stricter, so it is not verified). */
const isHttps = (req: http.IncomingMessage) => (req.socket as { encrypted?: boolean }).encrypted === true
  || String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim().toLowerCase() === "https";

function send(res: http.ServerResponse, status: number, body: unknown) {
  const s = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(s);
}

async function readJson(req: http.IncomingMessage): Promise<any> {
  // Requiring a JSON content type blocks simple cross-site form posts (plus SameSite=Strict cookie).
  if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) throw new HttpError(415, "expected application/json");
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 1_000_000) throw new HttpError(413, "body too large");
    chunks.push(c as Buffer);
  }
  try { return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}; }
  catch { throw new HttpError(400, "invalid JSON"); }
}

/**
 * Raw request body up to `max` bytes. Over the limit the rest is read and discarded (so the client gets the 413 instead of a reset),
 * up to a hard cap after which the socket is cut.
 */
async function readBody(req: http.IncomingMessage, max: number): Promise<Buffer> {
  const hard = max + 64 * 1024 * 1024;
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size <= max) chunks.push(c as Buffer);
    else if (size > hard) { req.destroy(); throw new HttpError(413, "upload too large"); }
  }
  if (size > max) throw new HttpError(413, `the upload is ${(size / 1048576).toFixed(1)} MB; the limit is ${max / 1048576} MB per image`);
  return Buffer.concat(chunks);
}

export function createHandler(deps: { store: Store; manager: SessionManager; token: string; fsRoots?: string[]; models?: ModelCatalog; notifier?: Notifier; inbox?: Inbox }) {
  const { store, manager, token } = deps;
  const models = deps.models ?? new ModelCatalog({ adapters: manager.adapters, lastDefaultModel: (a) => store.latestDefaultModel(a as any) });
  const fsRoots = deps.fsRoots ?? resolveRoots(process.env.MAESTRO_FS_ROOTS);
  const mcp = createMcpHandler({ store, manager });

  const authed = (req: http.IncomingMessage) => {
    const h = req.headers.authorization;
    if (h?.startsWith("Bearer ") && tokenEquals(h.slice(7).trim(), token)) return true;
    const c = parseCookies(req.headers.cookie)[COOKIE_NAME];
    return !!c && tokenEquals(c, token);
  };

  let lastNotifyTest = 0;
  const noInit = new Set<string>(); // sessions without any recorded init model (avoid re-querying their events on every list)
  const sessionView = (id: string) => {
    const s = store.getSession(id);
    if (!s) throw new HttpError(404, "no such session");
    if (!s.resolved_model && !noInit.has(id)) { // sessions from before schema v9: the init event already recorded the model; persist it once
      const m = store.lastInitModel(id);
      if (m) { store.setResolvedModel(id, m); s.resolved_model = m; } else noInit.add(id);
    }
    return { ...s, project_name: store.getProject(s.project_id)?.name ?? null, total_usage: s.total_usage ? JSON.parse(s.total_usage) : null, tools: undefined,
      report: s.report ? JSON.parse(s.report) : null, context_breakdown: s.context_breakdown ? JSON.parse(s.context_breakdown) : null,
      toolset: manager.toolInfo(s), runtime: manager.runtimeInfo(s.id), archived_by: s.archived_at ? store.archivedBy(s.id) : null };
  };

  const sse = (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive",
      "x-accel-buffering": "no" });
    const write = (event: string, data: unknown, id?: number) => {
      res.write(`${id != null ? `id: ${id}\n` : ""}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const lastId = Number(req.headers["last-event-id"] ?? url.searchParams.get("after") ?? NaN);
    write("hello", { ui: uiVersion(), approvals: manager.listApprovals(), rateLimit: manager.rateLimit, quota: manager.quota,
      maxSeq: (store.db.prepare("SELECT COALESCE(MAX(seq),0) AS m FROM event").get() as any).m });
    if (Number.isFinite(lastId)) for (const e of store.eventsAfter(lastId)) write("event", e, e.seq);
    const onLive = (m: LiveMessage) => {
      if (m.kind === "event") write("event", m.event, m.event.seq);
      else write(m.kind, m);
    };
    manager.on("live", onLive);
    const onInbox = (c: InboxChange) => write("inbox", c);
    deps.inbox?.on("change", onInbox);
    const hb = setInterval(() => res.write(": hb\n\n"), 25_000);
    req.on("close", () => { clearInterval(hb); manager.off("live", onLive); deps.inbox?.off("change", onInbox); });
  };

  return async (req: http.IncomingMessage, res: http.ServerResponse) => {
    try {
      const url = new URL(req.url ?? "/", "http://x");
      const p = url.pathname;
      res.setHeader("x-content-type-options", "nosniff");
      res.setHeader("referrer-policy", "no-referrer");

      if (req.method === "GET" && STATIC[p]) {
        const [file, type] = STATIC[p];
        res.writeHead(200, { "content-type": type, "cache-control": "no-cache",
          // img-src blob: = the composer's thumbnails of images that have not been uploaded yet
          "content-security-policy": "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' blob:" });
        fs.createReadStream(path.join(PUBLIC_DIR, file)).pipe(res);
        return;
      }

      if (req.method === "POST" && p === "/api/login") {
        const body = await readJson(req);
        if (typeof body.token !== "string" || !tokenEquals(body.token.trim(), token)) throw new HttpError(401, "bad token");
        res.setHeader("set-cookie", `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000${isHttps(req) ? "; Secure" : ""}`);
        return send(res, 200, { ok: true });
      }

      // MCP endpoint: per-session bearer tokens only (the UI token and cookie mean nothing here).
      if (p === MCP_PATH) return await mcp(req, res);

      if (!p.startsWith("/api/")) throw new HttpError(404, "not found");
      if (!authed(req)) throw new HttpError(401, "unauthorized");

      if (req.method === "GET" && p === "/api/stream") return sse(req, res, url);

      if (req.method === "GET" && p === "/api/state") {
        return send(res, 200, {
          sessions: store.listSessions().map((s) => ({ ...sessionView(s.id), project_name: s.project_name })),
          archived: store.listSessions({ archived: true }).map((s) => ({ ...sessionView(s.id), project_name: s.project_name })),
          approvals: manager.listApprovals(), rateLimit: manager.rateLimit, quota: manager.quota,
          agents: Object.fromEntries([...manager.adapters].map(([k, a]) => [k, { capabilities: a.capabilities }])),
          limits: { max_running: manager.maxRunning, idle_minutes: manager.idleMs / 60_000 },
        });
      }

      // In-app inbox (design §8.6): UI token only (MCP session tokens never reach /api).
      if (p === "/api/inbox" && req.method === "GET") {
        const lim = Number(url.searchParams.get("limit") ?? 100);
        const unread = ["1", "true"].includes(url.searchParams.get("unread") ?? "");
        return send(res, 200, { items: deps.inbox?.list({ unread, limit: Number.isFinite(lim) ? lim : 100 }) ?? [], counts: deps.inbox?.counts() ?? { unread: 0, needs: 0, total: 0 } });
      }
      if (p === "/api/inbox/read" && req.method === "POST") {
        if (!deps.inbox) throw new HttpError(409, "the inbox is not available");
        const b = await readJson(req);
        if (b.all === true) deps.inbox.markRead();
        else if (Array.isArray(b.ids) && b.ids.length <= 1000 && b.ids.every((x: unknown) => Number.isInteger(x))) deps.inbox.markRead(b.ids);
        else throw new HttpError(400, "ids (integers) or all:true required");
        return send(res, 200, { counts: deps.inbox.counts() });
      }
      if (p === "/api/inbox/clear" && req.method === "POST") {
        if (!deps.inbox) throw new HttpError(409, "the inbox is not available");
        const n = deps.inbox.clear();
        return send(res, 200, { removed: n, counts: deps.inbox.counts() });
      }

      // Slack notifications (design §8.6): status never contains a credential. UI token only (MCP session tokens never reach /api).
      if (p === "/api/notify" && req.method === "GET") {
        return send(res, 200, deps.notifier?.info() ?? { configured: false, mode: null, channel: null, threads: false, detail: false, link: false, status: "off", problem: null, kinds: {}, labels: {}, stats: {} });
      }
      if (p === "/api/notify/settings" && req.method === "POST") {
        if (!deps.notifier) throw new HttpError(409, "notifications are not available");
        const b = await readJson(req);
        if (!b.kinds || typeof b.kinds !== "object" || Object.entries(b.kinds).some(([k, v]) => !(NOTIFY_KINDS as readonly string[]).includes(k) || typeof v !== "boolean")) throw new HttpError(400, `kinds must map ${NOTIFY_KINDS.join(", ")} to booleans`);
        deps.notifier.setKinds(b.kinds);
        return send(res, 200, deps.notifier.info());
      }
      if (p === "/api/notify/test" && req.method === "POST") {
        if (!deps.notifier?.enabled) throw new HttpError(409, "Slack is not configured (see docs/slack-setup.md)");
        if (Date.now() - lastNotifyTest < 3000) throw new HttpError(429, "wait a few seconds between test messages");
        lastNotifyTest = Date.now();
        const r = await deps.notifier.sendTest();
        return send(res, r.ok ? 200 : 502, r.ok ? { ok: true } : { ok: false, error: r.error ?? "failed" });
      }

      if (req.method === "GET" && p === "/api/search") {
        const q = url.searchParams.get("q") ?? "";
        if (!q.trim()) throw new HttpError(400, "q required");
        return send(res, 200, store.search(q, { sessionId: url.searchParams.get("session") ?? undefined,
          limit: Number(url.searchParams.get("limit") ?? 10) }));
      }

      if (req.method === "GET" && p === "/api/fs/dirs") {
        try {
          return send(res, 200, listDirs(url.searchParams.get("path") ?? undefined, fsRoots, url.searchParams.get("hidden") === "1"));
        } catch (e: any) {
          if (e instanceof FsError) throw new HttpError(e.status, e.message);
          throw e;
        }
      }

      if (req.method === "GET" && p === "/api/models") {
        const agent = url.searchParams.get("agent") ?? "";
        if (agent !== "claude" && agent !== "codex") throw new HttpError(400, "agent must be claude or codex");
        return send(res, 200, await models.get(agent));
      }

      if (req.method === "POST" && p === "/api/sessions") {
        const b = await readJson(req);
        if (typeof b.cwd !== "string" || !b.cwd) throw new HttpError(400, "cwd required");
        // Product rule (M3): people create chat sessions only; workers are created by a chat session via spawn_subsession.
        if (b.role !== undefined && b.role !== null && b.role !== "chat") {
          throw new HttpError(400, `role '${b.role}' cannot be created here: manually created sessions are chat sessions; worker sessions are started by a chat session with the spawn_subsession tool`);
        }
        const model = typeof b.model === "string" ? b.model.trim() : undefined;
        const bad = await models.validate(b.agent ?? "claude", model);
        if (bad) throw new HttpError(400, bad);
        const effort = typeof b.effort === "string" && b.effort.trim() ? b.effort.trim() : undefined;
        const badEffort = await models.validateEffort(b.agent ?? "claude", model, effort);
        if (badEffort) throw new HttpError(400, badEffort);
        if (b.permission_mode != null && !parsePermissionMode(b.permission_mode)) throw new HttpError(400, `invalid permission_mode (use ${PERMISSION_MODES.join(", ")}; "default" is accepted as accept_edits)`);
        if (b.permission_mode === "auto") throw new HttpError(400, "Auto needs a parent session: a new top-level session cannot start in auto mode");
        let s;
        try { s = manager.createSession({ cwd: b.cwd, name: b.name, model: model || undefined, devMode: !!b.devMode, agent: b.agent, role: "chat", effort, permissionMode: b.permission_mode != null ? parsePermissionMode(b.permission_mode)! : undefined }); }
        catch (e: any) { throw new HttpError(400, e.message); }
        return send(res, 201, sessionView(s.id));
      }

      // The Maestro role session (M4b): created on first use (agent/model optional), afterwards the same one is returned.
      if (req.method === "POST" && p === "/api/maestro") {
        const b = await readJson(req);
        const have = store.maestroSession();
        if (have) return send(res, 200, sessionView(have.id));
        const model = typeof b.model === "string" ? b.model.trim() : undefined;
        const bad = await models.validate(b.agent ?? "claude", model);
        if (bad) throw new HttpError(400, bad);
        let s;
        try { s = manager.createMaestro({ agent: b.agent, model: model || undefined }); }
        catch (e: any) { throw new HttpError(400, e.message); }
        return send(res, 201, sessionView(s.id));
      }

      if (req.method === "GET" && p === "/api/projects") {
        return send(res, 200, store.listProjects().filter((x) => x.name !== "_maestro").map((x) => ({ id: x.id, name: x.name, path: x.path, rules: store.listRules(x.id).length })));
      }

      // Per-project allow rules (design §6.5; schema v4). UI token only; JSON POST (CSRF guard in readJson).
      const pr = /^\/api\/projects\/([^/]+)\/rules(?:\/([0-9a-f-]{36}))?$/.exec(p);
      if (pr) {
        const project = store.projectByKey(decodeURIComponent(pr[1]));
        if (!project) throw new HttpError(404, "no such project");
        if (req.method === "GET" && !pr[2]) return send(res, 200, store.listRules(project.id));
        if (req.method === "POST" && !pr[2]) {
          const b = await readJson(req);
          if (b.note != null && (typeof b.note !== "string" || b.note.length > 200)) throw new HttpError(400, "note must be a string (max 200 chars)");
          let pattern: string;
          try {
            pattern = canonicalRulePattern(b.kind, b.pattern, { role: "worker", profile: "worker", agent: "claude", cwd: project.path, projectDir: project.path,
              home: manager.policyHome, dataDir: manager.policyDataDir, rules: [] });
          } catch (e: any) { throw new HttpError(400, e.message); }
          const dup = store.listRules(project.id).find((r) => r.kind === b.kind && r.pattern === pattern);
          if (dup) return send(res, 200, dup);
          return send(res, 201, store.addRule({ project: project.id, kind: b.kind, pattern, createdBy: "user", note: b.note ?? null }));
        }
        if (req.method === "DELETE" && pr[2]) {
          if (!store.deleteRule(project.id, pr[2])) throw new HttpError(404, "no such rule");
          return send(res, 200, { ok: true });
        }
        throw new HttpError(405, "method not allowed");
      }

      const m = /^\/api\/sessions\/([0-9a-f-]{36})(\/.*)?$/.exec(p);
      if (m) {
        const id = m[1], sub = m[2] ?? "";
        if (req.method === "GET" && sub === "") return send(res, 200, sessionView(id));
        sessionView(id); // 404 check
        // Permission mode / effort: UI token only (MCP session tokens are rejected by the /api auth above), user decisions.
        if ((req.method === "PATCH" && sub === "") || (req.method === "POST" && (sub === "/mode" || sub === "/effort"))) {
          const b = await readJson(req);
          const wantMode = sub === "/mode" ? b.mode : b.permission_mode;
          const wantEffort = sub === "/effort" ? b.effort : b.effort;
          if (req.method === "PATCH" && b.name !== undefined) {
            try { manager.renameSession(id, b.name); } catch (e: any) { throw new HttpError(e instanceof StateError ? 409 : 400, e.message); }
          }
          if (wantMode === undefined && wantEffort === undefined && b.name === undefined) throw new HttpError(400, "permission_mode, effort or name required");
          if (wantMode !== undefined) {
            try { await manager.setPermissionMode(id, wantMode); } catch (e: any) { throw new HttpError(400, e.message); }
          }
          if (wantEffort !== undefined) {
            if (wantEffort !== null && typeof wantEffort !== "string") throw new HttpError(400, "effort must be a string or null");
            const s0 = store.getSession(id)!;
            const bad = await models.validateEffort(s0.agent, s0.model ?? undefined, wantEffort || undefined);
            if (bad) throw new HttpError(400, bad);
            try { await manager.setEffort(id, wantEffort ? String(wantEffort).trim() : null); } catch (e: any) { throw new HttpError(400, e.message); }
          }
          return send(res, 200, sessionView(id));
        }
        if (req.method === "GET" && sub === "/events") {
          return send(res, 200, store.eventsAfter(Number(url.searchParams.get("after") ?? 0), id));
        }
        if (req.method === "POST" && sub === "/messages") {
          const b = await readJson(req);
          if (b.text != null && typeof b.text !== "string") throw new HttpError(400, "text must be a string");
          const text: string = b.text ?? "";
          let images;
          try { images = manager.resolveImages(id, b.attachments); }
          catch (e: any) { throw new HttpError(e instanceof AttachmentError ? e.status : 400, e.message); }
          if (!text.trim() && !images.length) throw new HttpError(400, "text or an image required");
          try { manager.sendMessage(id, text, "user", images); }
          catch (e: any) { throw new HttpError(409, e.message); }
          return send(res, 202, { ok: true });
        }
        // Image upload: raw bytes, one image per request. The type is decided from the magic bytes, never from the declared one.
        // UI token only (MCP session tokens never reach /api). Returns the reference to put in the message's `attachments`.
        if (req.method === "POST" && sub === "/attachments") {
          const declared = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
          const bytes = await readBody(req, ATTACH_LIMITS.maxImageBytes);
          if (declared !== "application/octet-stream" && !declared.startsWith("image/")) throw new HttpError(415, "send the image as its own request body (Content-Type image/* or application/octet-stream)");
          if (declared === "image/svg+xml") throw new HttpError(415, "SVG images are not accepted (they can carry scripts); use PNG, JPEG, WebP or GIF");
          try { return send(res, 201, manager.addAttachment(id, bytes)); }
          catch (e: any) { throw new HttpError(e instanceof AttachmentError ? e.status : e instanceof StateError ? 409 : 400, e.message); }
        }
        // Serving an image back to the UI: UI token / cookie only, never sniffed (type from our own extension), never rendered as a document.
        const am = /^\/attachments\/([^/]+)$/.exec(sub);
        if (req.method === "GET" && am) {
          if (!ATTACHMENT_ID.test(am[1])) throw new HttpError(404, "no such attachment");
          let st: fs.Stats;
          const file = manager.attachmentFile(id, am[1]);
          try { st = fs.statSync(file); } catch { throw new HttpError(404, "no such attachment"); }
          res.writeHead(200, { "content-type": EXT_MIME[am[1].split(".")[1]], "content-length": st.size, "content-disposition": "inline",
            "content-security-policy": "sandbox", "x-content-type-options": "nosniff", "cache-control": "private, max-age=86400, immutable" });
          fs.createReadStream(file).pipe(res);
          return;
        }
        const pm = /^\/permissions\/([^/]+)$/.exec(sub);
        if (req.method === "POST" && pm) {
          const b = await readJson(req);
          if (typeof b.allow !== "boolean") throw new HttpError(400, "allow (boolean) required");
          try { manager.respondApproval(id, decodeURIComponent(pm[1]), b.allow, b.message); }
          catch (e: any) { throw new HttpError(409, e.message); }
          return send(res, 200, { ok: true });
        }
        // Files changed in this session's own worktree (sub-sessions only; a chat session's cwd is the user's tree, not listed). Read-only git.
        if (req.method === "GET" && sub === "/changes") {
          const s = store.getSession(id)!;
          if (!s.worktree || !fs.existsSync(s.worktree) || !gitToplevel(s.worktree)) return send(res, 200, { files: [], more: 0, worktree: !!s.worktree });
          const files: { status: string; path: string }[] = [];
          try { for (const l of gitQuery(s.worktree, ["diff", "--name-status", "HEAD"]).split("\n")) { const t = l.split("\t"); if (t.length >= 2) files.push({ status: t[0].slice(0, 1), path: t[t.length - 1] }); } } catch {}
          try { for (const l of gitQuery(s.worktree, ["ls-files", "--others", "--exclude-standard"]).split("\n")) if (l) files.push({ status: "?", path: l }); } catch {}
          return send(res, 200, { files: files.slice(0, 50), more: Math.max(0, files.length - 50), worktree: true });
        }
        if (req.method === "GET" && sub === "/handoff") {
          const s = store.getSession(id)!;
          const b = buildBrief(store, id, { pending: manager.listApprovals().filter((a) => a.sessionId === id) });
          return send(res, 200, { ...b, source: { id: s.id, name: s.name, agent: s.agent, model: s.model, project_id: s.project_id, project_name: store.getProject(s.project_id)?.name ?? null } });
        }
        if (req.method === "POST" && sub === "/continue") {
          const b = await readJson(req);
          if (typeof b.brief !== "string") throw new HttpError(400, "brief (string) required");
          const agent = b.agent ?? store.getSession(id)!.agent;
          const model = typeof b.model === "string" ? b.model.trim() : undefined;
          const bad = await models.validate(agent, model);
          if (bad) throw new HttpError(400, bad);
          let s;
          try { s = manager.continueSession(id, { agent, model, projectKey: typeof b.project === "string" ? b.project : undefined, name: b.name, brief: b.brief }); }
          catch (e: any) { throw new HttpError(400, e.message); }
          return send(res, 201, sessionView(s.id));
        }
        const qm = /^\/answers\/([^/]+)$/.exec(sub);
        if (req.method === "POST" && qm) {
          const b = await readJson(req);
          try { manager.answerQuestion(id, decodeURIComponent(qm[1]), b.answers ?? (typeof b.answer === "string" ? [b.answer] : undefined)); }
          catch (e: any) { throw new HttpError(409, e.message); }
          return send(res, 200, { ok: true });
        }
        if (req.method === "POST" && sub === "/notify-mute") {
          const b = await readJson(req);
          if (typeof b.muted !== "boolean") throw new HttpError(400, "muted (boolean) required");
          store.setNotifyMuted(id, b.muted);
          manager.emit("live", { kind: "session", session: store.getSession(id)! } satisfies LiveMessage);
          return send(res, 200, sessionView(id));
        }
        if (req.method === "POST" && sub === "/dev-mode") {
          const b = await readJson(req);
          await manager.setDevMode(id, !!b.enabled);
          return send(res, 200, sessionView(id));
        }
        // Archive / unarchive / delete: user decisions, UI token only (an MCP session token is rejected by the /api auth above).
        if (req.method === "POST" && (sub === "/archive" || sub === "/unarchive")) {
          const b = String(req.headers["content-type"] ?? "").startsWith("application/json") ? await readJson(req) : {};
          try { return send(res, 200, { ok: true, ...(sub === "/archive" ? await manager.archiveSession(id, { stop: b.stop === true }) : manager.unarchiveSession(id)) }); }
          catch (e: any) { throw new HttpError(e instanceof StateError ? 409 : 400, e.message); }
        }
        if (req.method === "GET" && sub === "/delete-preview") return send(res, 200, manager.deletePreview(id));
        if (req.method === "DELETE" && sub === "") {
          try { return send(res, 200, { ok: true, ...manager.deleteSession(id, { removeWorktrees: url.searchParams.get("remove_worktree") === "1" }) }); }
          catch (e: any) { throw new HttpError(e instanceof StateError ? 409 : 500, e.message); }
        }
        if (req.method === "POST" && sub === "/stop") {
          // {cascade:true}: also stop every descendant. Default: this session only (its children keep running, §4).
          const b = String(req.headers["content-type"] ?? "").startsWith("application/json") ? await readJson(req) : {};
          if (b.cascade) return send(res, 200, { ok: true, stopped: (await manager.stopTree(id, "user")).map((x) => x.id) });
          await manager.stopProcess(id);
          return send(res, 200, { ok: true });
        }
      }
      throw new HttpError(404, "not found");
    } catch (e: any) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      if (!res.headersSent) send(res, status, { error: e.message });
      else res.end();
    }
  };
}
