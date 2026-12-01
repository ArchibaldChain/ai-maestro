import fs from "node:fs";

/**
 * Slack transport (design §8.6): outbound only. Web API chat.postMessage with a bot token (xoxb-...), or an incoming-webhook URL
 * (cannot thread). The credential is read from a file once, kept only in this closure, and never logged, returned or put in a
 * message; errors are reduced to a Slack error code.
 */

export type SlackSendResult =
  | { ok: true; ts?: string }
  | { ok: false; error: string; retryable: boolean; retryAfterMs?: number };

export interface SlackMessage { text: string; threadTs?: string; broadcast?: boolean }

export interface SlackTransport {
  readonly mode: "api" | "webhook";
  /** Channel id for api mode (shown in the UI and the startup log, never secret). */
  readonly channel: string | null;
  readonly canThread: boolean;
  send(m: SlackMessage): Promise<SlackSendResult>;
}

export interface SlackCredentials {
  transport: SlackTransport | null;
  /** One line for the startup log / UI: why Slack is off, or what is on. Never contains a credential. */
  status: string;
  /** Set when a credential file exists but was refused (permissions, shape): the UI shows it. */
  problem: string | null;
}

const DEFAULT_API = "https://slack.com/api";
const isLoopback = (h: string) => h === "127.0.0.1" || h === "localhost" || h === "[::1]" || h === "::1";

/** https only, except plain http to a loopback host (tests, the fake server). Returns the normalized URL or null. */
export function safeBaseUrl(raw: string): string | null {
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol === "https:" || (u.protocol === "http:" && isLoopback(u.hostname))) return u.toString().replace(/\/+$/, "");
  return null;
}

/** Slack error codes are short snake_case words; anything else is not echoed (it could contain arbitrary server text). */
export function cleanCode(c: unknown): string {
  return typeof c === "string" && /^[a-z0-9_]{1,40}$/.test(c) ? c : "unknown_error";
}

/** Errors that will not get better by retrying: drop the message. Everything else (rate limit, 5xx, network) is retried. */
const PERMANENT = new Set(["invalid_auth", "not_authed", "account_inactive", "token_revoked", "token_expired", "no_permission", "missing_scope", "channel_not_found",
  "not_in_channel", "is_archived", "msg_too_long", "no_text", "invalid_arguments", "invalid_arg_name", "invalid_charset", "invalid_form_data", "invalid_post_type",
  "missing_post_type", "restricted_action", "team_access_not_granted", "access_denied", "org_login_required", "invalid_blocks", "invalid_payload", "no_service", "no_service_id", "action_prohibited"]);

function parseRetryAfter(h: string | null): number | undefined {
  const n = Number(h);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 120) * 1000 : undefined;
}

export interface TransportOpts { timeoutMs?: number; fetchImpl?: typeof fetch }

function apiTransport(token: string, channel: string, base: string, o: TransportOpts): SlackTransport {
  const f = o.fetchImpl ?? fetch;
  return {
    mode: "api", channel, canThread: true,
    async send(m) {
      let res: Response;
      try {
        res = await f(`${base}/chat.postMessage`, { method: "POST", redirect: "error", signal: AbortSignal.timeout(o.timeoutMs ?? 10_000),
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
          body: JSON.stringify({ channel, text: m.text, mrkdwn: true, unfurl_links: false, unfurl_media: false, link_names: false,
            ...(m.threadTs ? { thread_ts: m.threadTs, ...(m.broadcast ? { reply_broadcast: true } : {}) } : {}) }) });
      } catch { return { ok: false, error: "network_error", retryable: true }; }
      const retryAfterMs = parseRetryAfter(res.headers.get("retry-after"));
      if (res.status === 429) return { ok: false, error: "ratelimited", retryable: true, retryAfterMs: retryAfterMs ?? 5000 };
      let j: any = null;
      try { j = await res.json(); } catch { /* not JSON */ }
      if (j && j.ok === true) return { ok: true, ts: typeof j.ts === "string" ? j.ts : undefined };
      if (j && j.ok === false) {
        const error = cleanCode(j.error);
        return { ok: false, error, retryable: !PERMANENT.has(error) && error !== "thread_not_found" && error !== "message_not_found", ...(retryAfterMs ? { retryAfterMs } : {}) };
      }
      return { ok: false, error: `http_${res.status}`, retryable: res.status >= 500 || res.status === 408, ...(retryAfterMs ? { retryAfterMs } : {}) };
    },
  };
}

function webhookTransport(url: string, o: TransportOpts): SlackTransport {
  const f = o.fetchImpl ?? fetch;
  return {
    mode: "webhook", channel: null, canThread: false,
    async send(m) {
      let res: Response;
      try {
        res = await f(url, { method: "POST", redirect: "error", signal: AbortSignal.timeout(o.timeoutMs ?? 10_000),
          headers: { "content-type": "application/json; charset=utf-8" }, body: JSON.stringify({ text: m.text, mrkdwn: true, unfurl_links: false, unfurl_media: false }) });
      } catch { return { ok: false, error: "network_error", retryable: true }; }
      if (res.ok) return { ok: true };
      const retryAfterMs = parseRetryAfter(res.headers.get("retry-after"));
      if (res.status === 429) return { ok: false, error: "ratelimited", retryable: true, retryAfterMs: retryAfterMs ?? 5000 };
      return { ok: false, error: `http_${res.status}`, retryable: res.status >= 500 || res.status === 408, ...(retryAfterMs ? { retryAfterMs } : {}) };
    },
  };
}

/** Read a credential file: refuse (return a problem, never the content) when it is group/world accessible or not a regular file. */
function readSecretFile(file: string): { value: string } | { missing: true } | { problem: string } {
  let st: fs.Stats;
  try { st = fs.statSync(file); } catch (e: any) { return e?.code === "ENOENT" ? { missing: true } : { problem: `${file}: cannot be read (${e?.code ?? "error"})` }; }
  if (!st.isFile()) return { problem: `${file}: not a regular file` };
  if (st.mode & 0o077) return { problem: `${file}: permissions are ${(st.mode & 0o777).toString(8).padStart(3, "0")}, group/world accessible; refusing to use it. Run: chmod 600 ${file}` };
  try { return { value: fs.readFileSync(file, "utf8").trim() }; } catch (e: any) { return { problem: `${file}: cannot be read (${e?.code ?? "error"})` }; }
}

export interface SlackSetup { channel?: string; tokenFile: string; webhookFile: string; apiBase?: string }

/**
 * Pick the transport: bot token + channel (threads) first, else the webhook file. Returns the reason in `status` when off.
 * Files that exist but are group/world readable are refused (`problem`), which is a clear, loggable message without any content.
 */
export function loadSlack(c: SlackSetup, o: TransportOpts = {}): SlackCredentials {
  const problems: string[] = [];
  const tok = readSecretFile(c.tokenFile);
  if ("problem" in tok) problems.push(tok.problem);
  else if ("value" in tok) {
    if (!/^xoxb-[A-Za-z0-9-]{8,}$/.test(tok.value)) problems.push(`${c.tokenFile}: does not look like a bot token (expected xoxb-...); not used`);
    else if (!c.channel || !/^[A-Za-z0-9#_.-]{1,80}$/.test(c.channel)) problems.push("a bot token file exists but MAESTRO_SLACK_CHANNEL is missing or invalid; not used");
    else {
      const base = safeBaseUrl(c.apiBase || DEFAULT_API);
      if (!base) problems.push("MAESTRO_SLACK_API_BASE must be https (plain http only for loopback); not used");
      else return { transport: apiTransport(tok.value, c.channel, base, o), status: `Web API chat.postMessage, channel ${c.channel}, threads per session`, problem: null };
    }
  }
  const wh = readSecretFile(c.webhookFile);
  if ("problem" in wh) problems.push(wh.problem);
  else if ("value" in wh) {
    const u = safeBaseUrl(wh.value);
    if (!u) problems.push(`${c.webhookFile}: not an https URL; not used`);
    else return { transport: webhookTransport(u, o), status: "incoming webhook (no threads: every message is a separate post)", problem: problems[0] ?? null };
  }
  return { transport: null, status: problems.length ? "refused: " + problems.join("; ") : `no credentials (bot token file ${c.tokenFile} or webhook file ${c.webhookFile})`, problem: problems[0] ?? null };
}

// ---------------------------------------------------------------- text policy: model-produced text must not ping, link or format

const ZW = "\u200b";

/**
 * One line of model-produced text made safe for Slack mrkdwn: URLs and Slack link syntax removed, `<`, `>` and `&` escaped (so
 * `<!channel>`, `<!here>`, `<@U123>`, `<#C123>` become inert literal text), control characters and formatting markers neutralized,
 * clipped to `max` characters. Our own links are added separately by the notifier, never from this text.
 */
export function safeText(input: unknown, max = 200): string {
  let s = String(input ?? "");
  s = s.replace(/<[!@#][^>\n]{0,80}>/g, "[mention removed]"); // <!channel> <!here> <!subteam^..> <@U..> <#C..>
  s = s.replace(/<[^<>\n]{0,300}\|([^<>\n]{0,100})>/g, "$1");  // <url|label> -> label (label may itself be a url: stripped below)
  s = s.replace(/<(?:https?|ftp|mailto|tel|slack):[^>\s]*>/gi, "[link removed]");
  s = s.replace(/\b(?:https?|ftp|ftps|file|ssh|slack):\/\/\S+/gi, "[link removed]");
  s = s.replace(/\bwww\.[^\s<>]+/gi, "[link removed]");
  s = s.replace(/\bmailto:\S+/gi, "[link removed]");
  s = s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]+/g, " ");
  s = s.replace(/\s+/g, " ").trim();
  s = s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  s = s.replace(/([*_~`])/g, `$1${ZW}`).replace(/:(?=[a-z0-9_+-]+:)/gi, `:${ZW}`); // markers and :emoji: codes lose their effect
  s = s.replace(/(^|\s)([@#])/g, `$1$2${ZW}`);                                      // bare @here / @channel / #channel stay literal
  // clip on the visible text (the escapes above are at most 5 chars per char; keep a hard cap on the result too)
  const vis = (t: string) => t.replace(/&(?:amp|lt|gt);/g, "x").replace(new RegExp(ZW, "g"), "").length;
  if (vis(s) > max) {
    let out = "", n = 0;
    for (const m of s.matchAll(/&(?:amp|lt|gt);|[\s\S]/g)) { if (m[0] !== ZW) n++; if (n > max - 1) break; out += m[0]; }
    s = out.replace(/&[a-z]*$/, "") + "…";
  }
  return s.slice(0, max * 6);
}
