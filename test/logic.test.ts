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
