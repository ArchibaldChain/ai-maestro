import test from "node:test";
import assert from "node:assert/strict";
import "../public/logic.js";

const L = (globalThis as any).MaestroLogic;
const S = (id: string, o: any = {}) => ({ id, name: id, project_id: "p1", project_name: "proj", status: "idle", parent_session_id: null,
  created_at: "2026-01-01T00:00:0" + id.length, updated_at: "2026-01-01T00:00:00", ...o });

test("buildTree nests children under parents, per project", () => {
  const g = L.buildTree([S("a"), S("b", { parent_session_id: "a" }), S("c", { parent_session_id: "b" }), S("d", { project_id: "p2", project_name: "other" })], new Set());
  assert.equal(g.length, 2);
  const p1 = g.find((x: any) => x.id === "p1");
  assert.equal(p1.count, 3);
  assert.equal(p1.roots.length, 1);
  assert.equal(p1.roots[0].kids[0].kids[0].s.id, "c");
  assert.equal(p1.roots[0].desc, 2);
});

test("buildTree rollups: waiting and running descendants", () => {
  const g = L.buildTree([S("a"), S("b", { parent_session_id: "a", status: "running" }), S("c", { parent_session_id: "a" })], new Set(["c"]));
  assert.equal(g[0].roots[0].wait, 1);
  assert.equal(g[0].roots[0].busy, 1);
  assert.equal(g[0].wait, 1);
});

test("buildTree: missing parent, cross-project parent and cycles become roots", () => {
  const g = L.buildTree([S("a", { parent_session_id: "gone" }), S("x", { project_id: "p2", parent_session_id: "a" }),
    S("m", { parent_session_id: "n" }), S("n", { parent_session_id: "m" })], new Set());
  const n = g.reduce((t: number, p: any) => t + p.count, 0);
  assert.equal(n, 4);
  assert.ok(g.find((p: any) => p.id === "p2").roots.some((r: any) => r.s.id === "x"));
});

test("TodoWrite: items, unknown shapes do not throw", () => {
  const st = L.newTasks();
  const r = L.apply(st, "TodoWrite", { todos: [{ content: "a", status: "completed", activeForm: "doing a" }, { content: "b", status: "weird" }, "c"] });
  assert.deepEqual(r.items.map((t: any) => t.status), ["completed", "pending", "pending"]);
  assert.doesNotThrow(() => L.apply(st, "TodoWrite", null));
  assert.doesNotThrow(() => L.apply(st, "TaskUpdate", "x"));
  assert.doesNotThrow(() => L.describeTask("TaskCreate", undefined));
  assert.equal(L.describeTask("Bash", {}), null);
  assert.equal(L.describeTask("TodoWrite", { todos: [{ content: "a", status: "completed" }, { content: "b" }] }).desc, "1/2 done");
});

test("TaskCreate/TaskUpdate/TaskList fold into one list", () => {
  const st = L.newTasks();
  const c1 = L.apply(st, "TaskCreate", { subject: "Write tests", activeForm: "Writing tests" });
  L.applyResult(st, "TaskCreate", c1.created, "Task #1 created successfully: Write tests");
  const c2 = L.apply(st, "TaskCreate", { subject: "Ship" });
  L.applyResult(st, "TaskCreate", c2.created, "Task #2 created successfully: Ship");
  const u = L.apply(st, "TaskUpdate", { taskId: "1", status: "in_progress" });
  assert.equal(u.items[0].status, "in_progress");
  assert.equal(u.changed.id, "1");
  L.apply(st, "TaskUpdate", { taskId: "2", status: "deleted" });
  assert.equal(st.items.length, 1);
  const l = L.applyResult(st, "TaskList", null, "#1 [completed] Write tests\n#3 [pending] New thing\nnoise");
  assert.deepEqual(l.map((t: any) => [t.id, t.status]), [["1", "completed"], ["3", "pending"]]);
});

test("parseList variants", () => {
  assert.equal(L.parseList("- 4. [in_progress] Do it").length, 1);
  assert.equal(L.parseList("#2 Fix thing [completed]")[0].status, "completed");
  assert.deepEqual(L.parseList(undefined), []);
});

test("buildTree: requests waiting only for the parent session are not 'need input' and roll up separately", () => {
  const sessions = [S("a"), S("b", { parent_session_id: "a", status: "awaiting_input" }), S("c", { parent_session_id: "a", status: "awaiting_input" })];
  const g = L.buildTree(sessions, new Set(["c"]), new Set(["b"]));
  assert.equal(g[0].roots[0].wait, 1); // c: the user decides
  assert.equal(g[0].roots[0].pwait, 1); // b: the parent decides first
  assert.equal(g[0].wait, 1); assert.equal(g[0].pwait, 1);
  // old two-argument call keeps its meaning: awaiting_input = needs input
  assert.equal(L.buildTree(sessions, new Set())[0].wait, 2);
  // escalated: the same session is in `waiting`, never in pwaiting
  assert.equal(L.buildTree(sessions, new Set(["b", "c"]), new Set())[0].pwait, 0);
});

test("quotaAlert: only real windows at >= 80% / >= 95%, dismissal per level, other-agent hint only with its own data", () => {
  const q = (c: number | null, x: number | null) => ({ ...(c == null ? {} : { claude: { windows: [{ name: "five_hour", used: c }, { name: "seven_day", used: 0.1 }] } }),
    ...(x == null ? {} : { codex: { windows: [{ name: "weekly", used: x }] } }) });
  assert.equal(L.quotaAlert({}, {}), null);
  assert.equal(L.quotaAlert(q(0.79, 0.2), {}), null);
  assert.equal(L.quotaAlert({ claude: { windows: [] } }, {}), null); // no data: no banner
  const y = L.quotaAlert(q(0.85, 0.2), {});
  assert.equal(y.level, "yellow"); assert.equal(y.agent, "claude"); assert.equal(y.window, "five_hour"); assert.equal(y.alt, "codex");
  assert.equal(L.quotaAlert(q(0.85, null), {}).alt, null); // codex never reported
  assert.equal(L.quotaAlert(q(0.85, 0.9), {}).alt, null);
  assert.equal(L.quotaAlert(q(0.8, 0.2), {}).level, "yellow");
  const r = L.quotaAlert(q(0.96, 0.2), {});
  assert.equal(r.level, "red");
  assert.equal(L.quotaAlert(q(0.85, 0.2), { [y.key]: 1 }), null); // dismissed yellow stays hidden
  assert.equal(L.quotaAlert(q(0.96, 0.2), { [y.key]: 1 }).level, "red"); // but red shows again
});

test("permission modes UI logic: auto only for workers, no bypass-like mode exists, effort choices per agent / model", () => {
  const L = (globalThis as any).MaestroLogic;
  const ids = (x: any[]) => x.map((m) => m.id);
  const boss = { id: "b", role: "chat" };
  assert.deepEqual(ids(L.modesFor({ role: "chat" })), ["manual", "accept_edits", "plan"]); // top level: no Auto
  assert.deepEqual(ids(L.modesFor({ role: "worker" })), ["manual", "accept_edits", "plan"]); // no parent given
  assert.deepEqual(ids(L.modesFor({ role: "worker", parent_session_id: "b" }, boss)), ["auto", "manual", "accept_edits", "plan"]);
  assert.deepEqual(ids(L.modesFor({ role: "chat", parent_session_id: "m" }, { id: "m", role: "maestro" })), ["auto", "manual", "accept_edits", "plan"]); // started by Maestro
  assert.deepEqual(ids(L.modesFor({ role: "worker", parent_session_id: "b" }, { ...boss, archived_at: "x" })), ["manual", "accept_edits", "plan"]); // parent archived
  assert.equal(L.modeLabel("default"), "Accept edits"); // retired name
  assert.equal(L.MODES.find((m: any) => m.id === "auto").desc, "Sub-session requests are reviewed by the parent session; system-level commands still ask you");
  assert.ok(!L.MODES.some((m: any) => /bypass|full|yolo|dangerous/i.test(m.id + m.label)));
  assert.equal(L.modeLabel("accept_edits"), "Accept edits");
  assert.deepEqual(L.effortChoices({ efforts: ["low", "high"], models: [] }, ""), ["low", "high"]);
  const codex = { models: [{ id: "a", isDefault: true, efforts: ["low", "medium"] }, { id: "b", efforts: ["low", "max"] }] };
  assert.deepEqual(L.effortChoices(codex, ""), ["low", "medium"]);
  assert.deepEqual(L.effortChoices(codex, "b"), ["low", "max"]);
  assert.deepEqual(L.effortChoices({ models: [] }, ""), []);
});

test("archived sessions: partition, activeTree / archivedTree, counts and unarchived-child-of-archived-parent", () => {
  const all = [S("a"), S("b", { parent_session_id: "a" }), S("c", { parent_session_id: "b", archived_at: "2026-02-01" }),
    S("d", { archived_at: "2026-02-01" }), S("e", { parent_session_id: "d" }), S("f", { project_id: "p2", project_name: "other", archived_at: "x" })];
  const { active, archived } = L.partition(all);
  assert.deepEqual(active.map((s: any) => s.id), ["a", "b", "e"]);
  assert.deepEqual(archived.map((s: any) => s.id), ["c", "d", "f"]);
  const t = L.activeTree(all, new Set());
  assert.equal(t.reduce((n: number, g: any) => n + g.count, 0), 3);
  assert.deepEqual(t.length, 1);
  const a = t[0].roots.find((r: any) => r.s.id === "a");
  assert.equal(a.desc, 1); // c is archived, not counted under b
  assert.ok(t[0].roots.some((r: any) => r.s.id === "e")); // its parent d is archived: e is a root
  const at = L.archivedTree(all);
  assert.equal(at.reduce((n: number, g: any) => n + g.count, 0), 3);
  assert.ok(!JSON.stringify(at).includes('"id":"a"'));
  // archived sessions never feed Needs input rollups of the active tree
  const w = L.activeTree([S("p"), S("q", { parent_session_id: "p", archived_at: "x", status: "awaiting_input" })], new Set(["q"]));
  assert.equal(w[0].wait, 0);
  assert.deepEqual(L.partition(null), { active: [], archived: [] });
});

test("menuStep: arrow keys skip separators and disabled items and wrap", () => {
  const items = [{ id: "a" }, { sep: true }, { id: "b", disabled: true }, { id: "c" }, { header: true }, { id: "d" }];
  assert.equal(L.menuStep(items, -1, 1), 0);
  assert.equal(L.menuStep(items, -1, -1), 5);
  assert.equal(L.menuStep(items, 0, 1), 3);
  assert.equal(L.menuStep(items, 3, 1), 5);
  assert.equal(L.menuStep(items, 5, 1), 0);
  assert.equal(L.menuStep(items, 0, -1), 5);
  assert.equal(L.menuStep([{ sep: true }, { disabled: true }], -1, 1), -1);
  assert.equal(L.menuStep([], 0, 1), -1);
});

test("images: classify, pick files out of clipboard items, room, and the downscale / re-encode plan", () => {
  assert.equal(L.classifyImage({ type: "image/png", name: "a.png" }), "ok");
  assert.equal(L.classifyImage({ type: "image/svg+xml", name: "a.svg" }), "svg");
  assert.equal(L.classifyImage({ type: "", name: "ICON.SVG" }), "svg");
  assert.equal(L.classifyImage({ type: "image/heic", name: "a.heic" }), "ok"); // the decoder decides; the plan converts it
  assert.equal(L.classifyImage({ type: "", name: "photo" }), "ok");
  assert.equal(L.classifyImage({ type: "application/pdf", name: "a.pdf" }), "other");
  const png = { type: "image/png", name: "x" };
  const items = [{ kind: "string", type: "text/plain", getAsFile: () => null }, { kind: "file", type: "image/png", getAsFile: () => png },
    { kind: "file", type: "application/pdf", getAsFile: () => ({ type: "application/pdf", name: "p" }) }];
  assert.deepEqual(L.imageFiles(items), [png]);
  assert.deepEqual(L.imageFiles([png, { type: "text/plain", name: "t" }]), [png]); // a FileList / File[]
  assert.deepEqual(L.imageFiles(null), []);
  assert.deepEqual([L.imageRoom(0, 3), L.imageRoom(3, 4), L.imageRoom(5, 1), L.imageRoom(2, 0)], [3, 2, 0, 0]);
  const MB = 1048576;
  // small allowed image: untouched
  assert.deepEqual(L.planImage({ type: "image/png", size: 200000, width: 1200, height: 800 }), { reencode: false, width: 1200, height: 800, steps: [] });
  // 4000x3000 screenshot PNG: scaled so the longest side is 2000, PNG first, then JPEG fallbacks
  const big = L.planImage({ type: "image/png", size: 5 * MB, width: 4000, height: 3000 });
  assert.deepEqual([big.reencode, big.width, big.height], [true, 2000, 1500]);
  assert.deepEqual(big.steps.map((s: any) => s.type), ["image/png", "image/jpeg", "image/jpeg", "image/jpeg", "image/jpeg"]);
  // a phone photo: JPEG stays JPEG, only quality steps
  const photo = L.planImage({ type: "image/jpeg", size: 6 * MB, width: 4032, height: 3024 });
  assert.deepEqual([photo.width, photo.height], [2000, 1500]);
  assert.ok(photo.steps.every((s: any) => s.type === "image/jpeg") && photo.steps[0].quality > photo.steps.at(-1).quality);
  // heavy PNG without scaling: JPEG directly (a PNG re-encode would not get smaller)
  assert.equal(L.planImage({ type: "image/png", size: 4 * MB, width: 1800, height: 1000 }).steps[0].type, "image/jpeg");
  // a type the server refuses (HEIC) is converted even when small
  const heic = L.planImage({ type: "image/heic", size: 100000, width: 800, height: 600 });
  assert.deepEqual([heic.reencode, heic.steps[0].type], [true, "image/png"]);
  assert.equal(L.planImage({ type: "image/gif", size: 1000, width: 10, height: 10 }).reencode, false);
  assert.deepEqual([L.fmtBytes(512), L.fmtBytes(2048), L.fmtBytes(3 * MB)], ["512 B", "2 KB", "3.0 MB"]);
});

test("modelEffortLabel: combined composer chip text", () => {
  const f = L.modelEffortLabel;
  assert.equal(f({ model: "haiku", effort: "medium" }), "haiku · Medium");
  assert.equal(f({ model: "", effort: "" }), "Default");
  assert.equal(f({ agent: "Claude", model: "Default", effort: "xhigh" }), "Claude · Default · Xhigh");
  assert.equal(f({ agent: "Codex", model: "gpt-5", effort: "" }), "Codex · gpt-5");
});

test("prettyModel / session model helpers: mechanical rewrite of Claude ids only, exact ids otherwise", () => {
  const p = L.prettyModel;
  assert.equal(p("claude-haiku-5-5"), "Haiku 5.5");
  assert.equal(p("claude-sonnet-5-5"), "Sonnet 5.5");
  assert.equal(p("claude-opus-4"), "Opus 4");
  assert.equal(p("claude-sonnet-4-20250514"), "Sonnet 4");
  assert.equal(p("claude-opus-4-7[1m]"), "Opus 4.7 [1m]");
  assert.equal(p("claude-3-5-sonnet-20241022"), "Sonnet 3.5");
  assert.equal(p("gpt-6-astra"), "gpt-6-astra");
  assert.equal(p("haiku"), "haiku");
  assert.equal(p("claude-mystery-9"), "claude-mystery-9");
  assert.equal(p(""), ""); assert.equal(p(null), "");
  assert.equal(L.sessionModelName({ model: "haiku", resolved_model: "claude-haiku-5-5" }), "Haiku 5.5");
  assert.equal(L.sessionModelName({ model: "haiku", resolved_model: null }), "haiku");
  assert.equal(L.sessionModelName({ model: null, resolved_model: null }), "");
  assert.equal(L.sessionModelId({ model: null, resolved_model: "gpt-6-astra" }), "gpt-6-astra");
  assert.equal(L.sessionModelText({ model: null, resolved_model: null }), "default");
  assert.equal(L.sessionModelText({ model: "haiku", resolved_model: null }), "haiku");
  assert.equal(L.sessionModelText({ model: null, resolved_model: "claude-sonnet-5-5" }), "claude-sonnet-5-5");
  assert.equal(L.sessionModelText({ model: "haiku", resolved_model: "claude-haiku-5-5" }), "claude-haiku-5-5 (requested: haiku)");
  assert.equal(L.modelEffortLabel({ agent: "Claude", model: L.sessionModelName({ resolved_model: "claude-sonnet-5-5" }), effort: "medium" }), "Claude \u00b7 Sonnet 5.5 \u00b7 Medium");
});

test("ctxRing / ctxText: fraction, levels, tooltip, never invents a window", () => {
  const r = L.ctxRing(15532, 200000);
  assert.equal(r.pct, 8); assert.equal(r.level, "ok"); assert.ok(Math.abs(r.frac! - 0.07766) < 1e-4);
  assert.equal(L.ctxRing(160000, 200000).level, "warn");
  assert.equal(L.ctxRing(159999, 200000).level, "ok");
  assert.equal(L.ctxRing(190000, 200000).level, "bad");
  assert.equal(L.ctxRing(189999, 200000).level, "warn");
  const over = L.ctxRing(250000, 200000); assert.equal(over.frac, 1); assert.equal(over.pct, 125); assert.equal(over.level, "bad");
  for (const w of [null, undefined, 0, -5, NaN, "200000"]) { const x = L.ctxRing(1000, w as any); assert.equal(x.frac, null); assert.equal(x.pct, null); assert.equal(x.level, "none"); assert.equal(x.tokens, 1000); }
  assert.equal(L.ctxRing(null, 200000).tokens, null); assert.equal(L.ctxRing(null, 200000).frac, null);
  assert.equal(L.ctxText(15532, 200000, "en-US"), "15,532 / 200,000 tokens (8%)");
  assert.equal(L.ctxText(15532, 1000000, "en-US"), "15,532 / 1,000,000 tokens (2%)");
  assert.equal(L.ctxText(3, 1000000, "en-US"), "3 / 1,000,000 tokens (<1%)");
  assert.equal(L.ctxText(0, 1000000, "en-US"), "0 / 1,000,000 tokens (0%)");
  assert.equal(L.ctxText(15274, null, "en-US"), "15,274 tokens in context (context window size not reported)");
  assert.equal(L.ctxText(null, 200000, "en-US"), "Context size not reported yet");
  assert.equal(L.ctxText(1234567, 2000000, "de-DE"), "1.234.567 / 2.000.000 tokens (62%)");
});

test("sessionNotice: only waking / queued / error / awaiting input produce a row", () => {
  const n = (status: string, o?: any) => L.sessionNotice({ status }, o);
  for (const st of ["idle", "dormant", "running", "archived", "", "nonsense"]) assert.equal(n(st), null, st);
  assert.equal(L.sessionNotice(null), null);
  assert.deepEqual(n("waking"), { text: "Waking…", level: "info" });
  assert.deepEqual(n("queued"), { text: "Queued", level: "info" });
  assert.deepEqual(n("queued", { queuePosition: 3 }), { text: "Queued #3", level: "info" });
  assert.deepEqual(n("error"), { text: "Error", level: "bad" });
  assert.deepEqual(n("awaiting_input"), { text: "Needs input", level: "warn" });
  assert.deepEqual(n("awaiting_input", { waitingForParent: true }), { text: "Waiting for parent", level: "info" });
});

test("heroMark: Codex gets its own mark, anything else the asterisk", () => {
  assert.equal(L.heroMark("codex"), "codex");
  assert.equal(L.heroMark("claude"), "spark");
  assert.equal(L.heroMark(undefined), "spark");
});

test("fmtTok / ctxPercentText / ctxRatioText: compact numbers, no percent without a window", () => {
  assert.equal(L.fmtTok(39), "39"); assert.equal(L.fmtTok(999), "999"); assert.equal(L.fmtTok(15282), "15.3K"); assert.equal(L.fmtTok(278400), "278.4K");
  assert.equal(L.fmtTok(1000000), "1M"); assert.equal(L.fmtTok(1500000), "1.5M"); assert.equal(L.fmtTok(null), "-"); assert.equal(L.fmtTok(-1), "-");
  assert.equal(L.ctxPercentText(15282, 258400), "6% used"); assert.equal(L.ctxPercentText(278400, 1000000), "28% used");
  assert.equal(L.ctxPercentText(3900, 1000000), "<1% used"); assert.equal(L.ctxPercentText(0, 1000000), "0% used");
  assert.equal(L.ctxPercentText(15282, null), null); assert.equal(L.ctxPercentText(null, 100), null);
  assert.equal(L.ctxRatioText(278400, 1000000), "278.4K / 1M"); assert.equal(L.ctxRatioText(15282, null), "15.3K"); assert.equal(L.ctxRatioText(null, 1000), "-");
});

test("ctxBreakdown: one segment without a CLI breakdown, categories + legend with one; never invented", () => {
  const none = L.ctxBreakdown(15282, 258400, null);
  assert.equal(none.detailed, false); assert.deepEqual(none.legend, []); assert.equal(none.segments.length, 1);
  assert.ok(Math.abs(none.segments[0].frac - 15282 / 258400) < 1e-9);
  assert.deepEqual(L.ctxBreakdown(15282, null, null).segments, []); // unknown window: no bar
  assert.deepEqual(L.ctxBreakdown(null, 1000, null).segments, []);
  const bd = { max: 1000000, categories: [{ id: "system_prompt", name: "System prompt", tokens: 3285, kind: "used" }, { id: "messages", name: "Messages", tokens: 605, kind: "used" },
    { id: "zero", name: "Zero", tokens: 0, kind: "used" }, { id: "autocompact_buffer", name: "Autocompact buffer", tokens: 33000, kind: "buffer" }, { id: "free_space", name: "Free space", tokens: 963110, kind: "free" }, { id: "x", tokens: "bad" }, null] };
  const r = L.ctxBreakdown(3890, 1000000, bd);
  assert.equal(r.detailed, true);
  assert.deepEqual(r.legend.map((x: any) => x.id), ["system_prompt", "messages", "autocompact_buffer", "free_space"]); // zero / malformed rows dropped
  assert.deepEqual(r.segments.map((x: any) => x.id), ["system_prompt", "messages", "autocompact_buffer"]); // free space is the track, not a segment
  assert.equal(r.legend[0].tokensText, "3.3K"); assert.equal(r.legend[0].pctText, "0.3%"); assert.equal(r.legend[3].pctText, "96.3%"); assert.equal(r.legend[2].cls, "c-buf");
  assert.equal(r.legend[0].cls, "c-sys"); assert.equal(r.legend[1].cls, "c-msg");
  assert.equal(L.ctxBreakdown(1, 5, { categories: [] }).detailed, false);
});

test("childSummary / statusDot: running, finished, failed; archived children ignored; oldest first", () => {
  const k = (id: string, o: any = {}) => S(id, { parent_session_id: "p", ...o });
  const list = [S("p"), k("a", { status: "running" }), k("b", { status: "idle" }), k("c", { status: "error" }), k("d", { status: "idle", report: { status: "failed", summary: "x" } }),
    k("e", { status: "awaiting_input" }), k("f", { status: "dormant", archived_at: "2026-01-02" }), S("z", { parent_session_id: "other" })];
  const c = L.childSummary(list, "p");
  assert.deepEqual(c.running.map((s: any) => s.id), ["a", "e"]); assert.equal(c.failed, 2); assert.equal(c.finished, 1); assert.equal(c.all.length, 5); assert.equal(c.archived, 1);
  assert.deepEqual(L.childSummary(list, "none").all, []); assert.deepEqual(L.childSummary(null, "p").all, []);
  assert.deepEqual(["running", "awaiting_input", "error", "idle", "dormant"].map((st) => L.statusDot({ status: st })), ["run", "wait", "bad", "ok", "ok"]);
});

test("archivedByText: you, a session, unknown", () => {
  assert.equal(L.archivedByText({ archived_by: "user" }), "Archived by you"); assert.equal(L.archivedByText({ archived_by: "boss" }), "Archived by boss");
  assert.equal(L.archivedByText({}), "Archived"); assert.equal(L.archivedByText(null), "Archived");
});

test("Maestro session is not a project group; its children stay roots in their own projects", () => {
  const m = S("m", { role: "maestro", project_id: "pm", project_name: "_maestro" });
  const c1 = S("c1", { parent_session_id: "m", project_id: "p1", project_name: "real" }), c2 = S("c2", { parent_session_id: "c1", project_id: "p1", project_name: "real" });
  const list = [m, c1, c2, S("x", { project_id: "p2", project_name: "other" })];
  assert.equal(L.isMaestro(m), true); assert.equal(L.isMaestro(c1), false); assert.equal(L.isMaestro(S("h", { project_name: "_maestro" })), true);
  const g = L.activeTree(list, new Set(), new Set());
  assert.deepEqual(g.map((x: any) => x.name).sort(), ["other", "real"]);
  const real = g.find((x: any) => x.name === "real");
  assert.equal(real.roots.length, 1); assert.equal(real.roots[0].s.id, "c1"); assert.equal(real.roots[0].kids[0].s.id, "c2"); assert.equal(real.count, 2);
  assert.deepEqual(L.archivedTree([{ ...m, archived_at: "2026-01-02" }, { ...c1, archived_at: "2026-01-02" }]).map((x: any) => x.name), ["real"]);
  assert.equal(L.buildTree(list, new Set(), new Set()).some((x: any) => x.name === "_maestro"), true); // buildTree itself is unfiltered
});

// ---- in-app inbox helpers ----
const IT = (id: number, o: any = {}) => ({ id, created_at: "2026-12-01T10:00:00Z", kind: "approvals", session_id: "s" + id, status: "open", read_at: null, ...o });

test("inbox: unread badge counts unread open + unread informational, never resolved or read items", () => {
  const items = [IT(1), IT(2, { kind: "questions" }), IT(3, { kind: "finished", status: "info" }), IT(4, { status: "resolved" }), IT(5, { kind: "finished", status: "info", read_at: "x" }), IT(6, { read_at: "x" })];
  assert.equal(L.inboxBadge(items), 3);
  assert.equal(L.inboxBadge(null), 0);
});

test("inbox: groups put open approvals/questions under 'Needs you', the rest as recent activity, newest first; kind filter", () => {
  const items = [IT(1), IT(5, { kind: "finished", status: "info" }), IT(3, { kind: "questions" }), IT(4, { status: "resolved" }), IT(2, { kind: "failed", status: "info" })];
  const g = L.inboxGroups(items);
  assert.deepEqual(g.needs.map((i: any) => i.id), [3, 1]);
  assert.deepEqual(g.recent.map((i: any) => i.id), [5, 4, 2]);
  const f = L.inboxGroups(items, new Set(["failed", "questions"]));
  assert.deepEqual(f.needs.map((i: any) => i.id), [3]);
  assert.deepEqual(f.recent.map((i: any) => i.id), [2]);
  assert.deepEqual(L.inboxGroups(items, []).needs.length, 2);
  assert.deepEqual(L.inboxOverview([IT(1), IT(2), IT(3), IT(4), IT(5), IT(6), IT(7, { status: "resolved" })], 5).map((i: any) => i.id), [6, 5, 4, 3, 2]);
});

test("inbox: tab title count = waiting approvals + unread failed items", () => {
  const items = [IT(1, { kind: "failed", status: "info" }), IT(2, { kind: "failed", status: "info", read_at: "x" }), IT(3, { kind: "finished", status: "info" }), IT(4)];
  assert.equal(L.inboxTitleCount(2, items), 3);
  assert.equal(L.inboxTitleCount(0, []), 0);
});

test("inbox: SSE messages upsert, resolve, remove by id and by deleted session", () => {
  let items = [IT(1), IT(2)];
  items = L.inboxApply(items, { type: "new", items: [IT(3)] });
  assert.deepEqual(items.map((i: any) => i.id), [3, 2, 1]);
  items = L.inboxApply(items, { type: "resolved", items: [IT(1, { status: "resolved" })] });
  assert.equal(items.find((i: any) => i.id === 1).status, "resolved");
  items = L.inboxApply(items, { type: "removed", removed: [2] });
  assert.deepEqual(items.map((i: any) => i.id), [3, 1]);
  items = L.inboxApply(items, { type: "removed", sessions: ["s3"] });
  assert.deepEqual(items.map((i: any) => i.id), [1]);
});

test("inbox: browser popups only for things that need the user; relative time", () => {
  assert.ok(L.inboxWantsPopup(IT(1)) && L.inboxWantsPopup(IT(1, { kind: "questions" })) && L.inboxWantsPopup(IT(1, { kind: "failed" })));
  assert.ok(!L.inboxWantsPopup(IT(1, { kind: "finished" })) && !L.inboxWantsPopup(IT(1, { kind: "quota" })));
  const now = Date.parse("2026-12-01T12:00:00Z");
  assert.equal(L.relTime("2026-12-01T11:59:50Z", now), "now");
  assert.equal(L.relTime("2026-12-01T11:55:00Z", now), "5m");
  assert.equal(L.relTime("2026-12-01T09:00:00Z", now), "3h");
  assert.equal(L.relTime("2026-11-29T12:00:00Z", now), "2d");
  assert.equal(L.relTime("2026-10-01T12:00:00Z", now), "2026-10-01");
  assert.equal(L.relTime("garbage", now), "");
});

// ---- requests from sub-sessions (dock) ----
const AP = (sessionId: string, requestId: string, ts: string, o: any = {}) => ({ sessionId, requestId, toolName: "Bash", input: {}, ts, ...o });
const FAM = [S("root", { created_at: "1" }), S("a", { parent_session_id: "root", created_at: "2" }), S("b", { parent_session_id: "root", created_at: "3" }),
  S("a1", { parent_session_id: "a", created_at: "4" }), S("other", { created_at: "5" }), S("gone", { parent_session_id: "root", created_at: "6", archived_at: "x" }),
  S("gone1", { parent_session_id: "gone", created_at: "7" })];

test("descendantsOf: any depth, archived subtrees and cycles excluded", () => {
  const d = L.descendantsOf(FAM, "root");
  assert.deepEqual(d.map((x: any) => x.s.id), ["a", "b", "a1"]);
  assert.equal(d.find((x: any) => x.s.id === "a1").depth, 2);
  assert.equal(d.find((x: any) => x.s.id === "a1").via, "a");
  assert.equal(d.find((x: any) => x.s.id === "a").via, null);
  const cyc = [S("x", { parent_session_id: "y" }), S("y", { parent_session_id: "x" })];
  assert.deepEqual(L.descendantsOf(cyc, "x").map((q: any) => q.s.id), ["y"]);
  assert.deepEqual(L.descendantsOf(null, "x"), []);
});

test("subRequests: descendants only, oldest first, own and archived requests skipped", () => {
  const ap = [AP("a1", "r3", "2026-01-01T00:00:03Z"), AP("root", "own", "2026-01-01T00:00:00Z"), AP("b", "r1", "2026-01-01T00:00:01Z", { policy: { risk: "high" } }),
    AP("other", "x", "2026-01-01T00:00:00Z"), AP("gone1", "g", "2026-01-01T00:00:00Z"), AP("a", "r2", "2026-01-01T00:00:02Z", { question: { items: [] }, routing: { state: "waiting" } }),
    AP("unknown", "u", "2026-01-01T00:00:00Z")];
  const r = L.subRequests(FAM, ap, "root");
  assert.deepEqual(r.map((x: any) => x.key), ["b/r1", "a/r2", "a1/r3"]);
  assert.equal(r[0].risk, "high");
  assert.equal(r[1].question, true);
  assert.equal(r[1].waitingParent, true);
  assert.equal(r[2].depth, 2);
  assert.deepEqual(L.subRequests(FAM, ap, "a").map((x: any) => x.key), ["a1/r3"]);
  assert.deepEqual(L.subRequests(FAM, ap, "b"), []);
  assert.deepEqual(L.subRequests(FAM, null, "root"), []);
});

test("subRequests: same timestamp falls back to a stable id order", () => {
  const ap = [AP("b", "z", "t"), AP("a", "y", "t"), AP("a", "x", "t")];
  assert.deepEqual(L.subRequests(FAM, ap, "root").map((x: any) => x.key), ["a/x", "a/y", "b/z"]);
});

test("dockWindow shows the oldest N and counts the rest", () => {
  const reqs = Array.from({ length: 8 }, (_, i) => ({ key: "k" + i }));
  assert.equal(L.dockWindow(reqs, 5, false).shown.length, 5);
  assert.equal(L.dockWindow(reqs, 5, false).hidden, 3);
  assert.equal(L.dockWindow(reqs, 5, false).shown[0].key, "k0");
  assert.equal(L.dockWindow(reqs, 5, true).hidden, 0);
  assert.equal(L.dockWindow(reqs.slice(0, 5), 5, false).hidden, 0);
  assert.equal(L.dockWindow(undefined).total, 0);
});

test("dockCounts and dockSummary separate user decisions from waiting-for-parent", () => {
  const r = [{ waitingParent: false, risk: "high" }, { waitingParent: true, risk: "medium" }, { waitingParent: false, risk: null }];
  assert.deepEqual(L.dockCounts(r), { total: 3, needs: 2, parent: 1, high: 1 });
  assert.equal(L.dockSummary(r), "3 requests from sub-sessions · 1 waiting for parent");
  assert.equal(L.dockSummary([r[0]]), "1 request from sub-sessions");
});

test("routeLeft / routeLine", () => {
  const rt = { parentId: "p", parentName: "Boss", state: "waiting", deadline: new Date(10_000).toISOString() };
  assert.equal(L.routeLeft(rt, 2500), 8);
  assert.equal(L.routeLeft(rt, 20_000), 0);
  assert.equal(L.routeLeft(null), 0);
  assert.equal(L.routeLine(rt, "other", 2500), "Waiting for Boss’s decision (8s left) – you can decide now");
  assert.match(L.routeLine(rt, "p", 2500), /^Waiting for this session’s decision/);
  assert.equal(L.routeLine({ ...rt, state: "escalated", reason: "timed out" }, "x"), "Boss did not answer (timed out): your decision is needed");
  assert.equal(L.routeLine(null, "x"), "");
});

test("requestOrigin: name, agent tag and role / branch", () => {
  assert.deepEqual(L.requestOrigin(S("w", { role: "worker", agent: "codex", worker_role: "reviewer", branch: "maestro/fix-x", interactive: 1 })), { name: "w", agent: "codex", label: "reviewer · interactive · fix-x" });
  assert.equal(L.requestOrigin(S("w", { role: "worker", toolset: { worker_role: "tester" } })).label, "tester");
  assert.equal(L.requestOrigin(S("c", { role: "chat" })).label, "chat");
  assert.equal(L.requestOrigin(null).agent, "claude");
});

test("nearestAncestor skips archived ancestors; roots have none", () => {
  assert.equal(L.nearestAncestor(FAM, "a1").id, "a");
  assert.equal(L.nearestAncestor(FAM, "a").id, "root");
  assert.equal(L.nearestAncestor(FAM, "root"), null);
  assert.equal(L.nearestAncestor(FAM, "gone1").id, "root");
  assert.equal(L.nearestAncestor([S("x", { parent_session_id: "y" }), S("y", { parent_session_id: "x" })], "x").id, "y");
});

test("inboxPage: open request of a sub-session goes to the parent, everything else to its own session", () => {
  const it = { kind: "approvals", status: "open", request_id: "r", session_id: "a1" };
  assert.deepEqual(L.inboxPage(FAM, it), { page: "a", owner: "a1", inDock: true });
  assert.deepEqual(L.inboxPage(FAM, { ...it, kind: "questions" }), { page: "a", owner: "a1", inDock: true });
  assert.equal(L.inboxPage(FAM, { ...it, session_id: "root" }).inDock, false);
  assert.equal(L.inboxPage(FAM, { ...it, status: "resolved" }).page, "a1");
  assert.equal(L.inboxPage(FAM, { ...it, kind: "finished" }).page, "a1");
  assert.equal(L.inboxPage(FAM, { ...it, request_id: null }).page, "a1");
  assert.equal(L.inboxPage(FAM, {}), null);
});

test("needsCount counts every pending request once and ignores those only waiting for the parent (no dock double count)", () => {
  const ap = [AP("a", "1", "t"), AP("a", "1", "t"), AP("a1", "2", "t"), AP("b", "3", "t", { routing: { state: "waiting" } }), AP("b", "4", "t", { routing: { state: "escalated" } })];
  assert.equal(L.needsCount(ap), 3);
  // the same requests show in the dock of every ancestor, but the tab title stays based on needsCount
  assert.equal(L.subRequests(FAM, ap, "root").length + L.subRequests(FAM, ap, "a").length > L.needsCount(ap), true);
  assert.equal(L.inboxTitleCount(L.needsCount(ap), []), 3);
  assert.equal(L.needsCount(null), 0);
});

test("askRef / withAskRef: reference line for the parent's composer", () => {
  assert.equal(L.askRef("worker-1", "5f3a9c2e-1111-2222"), "Re: worker-1 request 5f3a9c2e \u2014 ");
  assert.equal(L.askRef("w", "q-ab12cd34ef"), "Re: w request ab12cd34 \u2014 ");
  assert.equal(L.askRef("w\n[x]", ""), "Re: w [x] \u2014 ");
  assert.equal(L.withAskRef("", "Re: w \u2014 "), "Re: w \u2014 ");
  assert.equal(L.withAskRef("draft  \n", "Re: w \u2014 "), "draft\nRe: w \u2014 ");
  assert.equal(L.withAskRef("Re: w \u2014 why?", "Re: w \u2014 "), "Re: w \u2014 why?");
});

test("voice: language default and remembered choice", () => {
  assert.equal(L.voiceLang("en-US", "zh-CN"), "en-US");
  assert.equal(L.voiceLang("zh-CN", "en-US"), "zh-CN");
  assert.equal(L.voiceLang(null, "en-GB"), "en-US");
  assert.equal(L.voiceLang("", "zh-TW"), "zh-CN");
  assert.equal(L.voiceLang("fr-FR", "de"), "zh-CN");
  assert.equal(L.voiceLang(null, undefined), "zh-CN");
});

test("voice: joining Chinese and English", () => {
  assert.equal(L.voiceJoin("hello", "world"), "hello world");
  assert.equal(L.voiceJoin("Done.", "Next"), "Done. Next");
  assert.equal(L.voiceJoin("hello ", "world"), "hello world");
  assert.equal(L.voiceJoin("hello\n", "world"), "hello\nworld");
  assert.equal(L.voiceJoin("帮我看", "一下"), "帮我看一下");
  assert.equal(L.voiceJoin("帮我看一下", "server"), "帮我看一下server");
  assert.equal(L.voiceJoin("好的，", "OK"), "好的，OK");
  assert.equal(L.voiceJoin("hello", ", world"), "hello, world");
  assert.equal(L.voiceJoin("", "a"), "a");
  assert.equal(L.voiceJoin("a", ""), "a");
});

test("voice: Android's repeated and cumulative finals collapse, desktop results are kept as they are", () => {
  const android = ["open", "open the", "open the file", "open the file", "then run", "Then run tests."];
  assert.deepEqual(L.voiceSegments(android, true), ["open the file", "Then run tests."]);
  assert.deepEqual(L.voiceSegments(["打开", "打开这个文件", "打开这个文件。"], true), ["打开这个文件。"]);
  assert.deepEqual(L.voiceSegments(["好", "好的我们开始"], false), ["好", "好的我们开始"]);
  assert.deepEqual(L.voiceSegments([" yes ", "", " yes"], false), ["yes", "yes"]);
  assert.deepEqual(L.voiceSegments(null, true), []);
});

test("voice: inserted at the cursor, interim text replaced, typed text kept", () => {
  let st = L.voiceBegin("please  now", 7);
  st = L.voiceHear(st, ["rest"]);
  assert.equal(st.value, "please rest now");
  st = L.voiceHear(st, ["restart", "the daemon"]);
  assert.equal(st.value, "please restart the daemon now");
  assert.equal(st.caret, "please restart the daemon".length);
  assert.equal(L.voiceHear(L.voiceBegin("abc", 99), ["def"]).value, "abc def");
  assert.equal(L.voiceHear(L.voiceBegin("看看", 2), []).value, "看看");
});

test("voice: after a user edit nothing is written twice and their edit stays", () => {
  let st = L.voiceHear(L.voiceBegin("", 0), ["fix the bug"]);
  st = L.voiceRebase(st, "fix that bug", 12);
  // the same utterance goes on, then a new one starts
  st = L.voiceHear(st, ["fix the bug in login", "and test"]);
  assert.equal(st.value, "fix that bug in login and test");
  // a mere revision of words the user already has is dropped, later utterances still arrive
  let r = L.voiceRebase(L.voiceHear(L.voiceBegin("", 0), ["their"]), "there", 5);
  r = L.voiceHear(r, ["there", "ok"]);
  assert.equal(r.value, "there ok");
  // the user cleared the box: the old words do not come back
  let c = L.voiceRebase(L.voiceHear(L.voiceBegin("", 0), ["secret"]), "", 0);
  assert.equal(L.voiceHear(c, ["secret"]).value, "");
});

test("voice: restart after silence, but never in a loop", () => {
  let g: any = null;
  for (let i = 0; i < 2; i++) { g = L.voiceRestart(g, { heard: false, ms: 100 }); assert.equal(g.restart, true); }
  assert.equal(L.voiceRestart(g, { heard: false, ms: 100 }).restart, false);
  g = null;
  for (let i = 0; i < 5; i++) { g = L.voiceRestart(g, { heard: false, ms: 8000 }); assert.equal(g.restart, true); }
  assert.equal(L.voiceRestart(g, { heard: false, ms: 8000 }).restart, false);
  assert.deepEqual(L.voiceRestart(g, { heard: true, ms: 100 }), { empty: 0, quick: 0, restart: true });
});

test("voice: readable errors", () => {
  assert.match(L.voiceError("not-allowed"), /permission denied/);
  assert.match(L.voiceError("audio-capture"), /No microphone/);
  assert.match(L.voiceError("network"), /Network/);
  assert.match(L.voiceError("language-not-supported", "zh-CN"), /^中文 is not supported/);
  assert.equal(L.voiceError("no-speech"), "");
  assert.match(L.voiceError("weird"), /weird/);
});
