"use strict";
// Turns an agent error payload that carries a JSON API error body into one readable line.
// Loaded as a classic script in the browser and imported (side effect) by tests; exposes globalThis.MaestroErr.
(function (root) {
  const HINT = "pick a model from the list";

  function parseEmbedded(str) {
    if (typeof str !== "string") return null;
    const i = str.indexOf("{"), j = str.lastIndexOf("}");
    if (i < 0 || j <= i) return null;
    try { const o = JSON.parse(str.slice(i, j + 1)); return o && typeof o === "object" ? { obj: o, prefix: str.slice(0, i) } : null; } catch { return null; }
  }
  function findNum(o, keys, depth) {
    if (!o || typeof o !== "object" || depth > 4) return null;
    for (const k of keys) if (typeof o[k] === "number" || (typeof o[k] === "string" && /^\d{3}$/.test(o[k]))) return Number(o[k]);
    for (const v of Object.values(o)) { const r = findNum(v, keys, depth + 1); if (r != null) return r; }
    return null;
  }
  // Walk down error.message / message while the message is itself (or wraps) a JSON body.
  function dig(obj, prefix, acc, depth) {
    acc.status = acc.status ?? findNum(obj, ["status", "statusCode", "status_code", "httpStatusCode", "http_status_code"], 0);
    if (acc.status == null) { const m = /\b([45]\d\d)\b/.exec(prefix || ""); if (m) acc.status = Number(m[1]); }
    const e = obj.error && typeof obj.error === "object" ? obj.error : obj;
    acc.code = acc.code ?? (typeof e.code === "string" ? e.code : null) ?? (typeof e.type === "string" ? e.type : null);
    if (typeof e.subreason === "string" || typeof e.reason === "string") acc.sub = acc.sub ?? (e.subreason || e.reason);
    const msg = typeof e.message === "string" ? e.message : typeof obj.message === "string" ? obj.message : typeof obj.error === "string" ? obj.error : null;
    if (msg != null) {
      const inner = depth < 4 ? parseEmbedded(msg) : null;
      if (inner) { dig(inner.obj, inner.prefix, acc, depth + 1); if (!acc.message) acc.message = inner.prefix.replace(/[:\s]+$/, "") || null; }
      else acc.message = acc.message ?? msg;
    }
    return acc;
  }
  function candidates(p) {
    const out = [];
    const add = (v) => { if (typeof v === "string") out.push(v); else if (v && typeof v === "object") out.push(typeof v.message === "string" ? v.message : JSON.stringify(v)); };
    if (!p || typeof p !== "object") return out;
    add(p.codex_error); add(p.error); add(p.result); add(p.send_failed); add(p.start_failed);
    if (Array.isArray(p.errors)) p.errors.forEach(add);
    return out;
  }

  // start_failed / send_failed payloads carry a plain message next to bookkeeping fields ({start_failed, agent, wake}); show a sentence, keep the raw payload under "details".
  function plain(p) {
    const key = typeof p.start_failed === "string" ? "start_failed" : typeof p.send_failed === "string" ? "send_failed" : null;
    if (!key) return null;
    const msg = p[key].replace(/\s+/g, " ").trim();
    const who = p.agent === "codex" ? "Codex" : p.agent === "claude" ? "Claude" : "agent";
    const lead = key === "send_failed" ? "Could not send the message" : p.wake ? "Could not wake this " + who + " session" : "Could not start this " + who + " session";
    const hint = /Continue in new session/i.test(msg) ? "Continue in new session" : null;
    return { line: lead + ": " + msg, hint, details: JSON.stringify(p, null, 2) };
  }

  // -> { line, hint, details } or null when the payload has no JSON error body.
  function format(p) {
    for (const c of candidates(p)) {
      const emb = parseEmbedded(c);
      if (!emb) continue;
      const acc = dig(emb.obj, emb.prefix, {}, 0);
      if (!acc.message) continue;
      const raw = JSON.stringify(emb.obj, null, 2);
      const modelErr = /model_not_found|model_not_in_accessible_catalog/.test(c);
      const tags = [acc.status != null ? "HTTP " + acc.status : null, acc.code, acc.sub && acc.sub !== acc.code ? acc.sub : null].filter(Boolean);
      const line = acc.message.replace(/\s+/g, " ").trim() + (tags.length ? " (" + tags.join(", ") + ")" : "") + (modelErr ? " - " + HINT : "");
      return { line, hint: modelErr ? HINT : null, details: raw };
    }
    return plain(p || {});
  }
  root.MaestroErr = { format };
})(globalThis);
