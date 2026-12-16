import test from "node:test";
import assert from "node:assert/strict";
import { assessment, descriptionFor, reconcileDesk, prepareBoard } from "./support-desk.mjs";

const row = {
  task_id: 1,
  identifier: "CGS-1",
  status: "ready",
  kind: "human",
  labels: ["bug"],
  created_at: "2026-12-01",
  desired: "Investigating",
  links: [],
};
const now = Date.parse("2026-12-15");
const read = (fields, children = [], issues = [], prs = []) => assessment({ ...row, ...fields }, children, issues, prs, now);

test("staging and testing are distinct, draft age and PR activity flag stale replies", () => {
  const pr = { state: "staging", updated_at: "2026-12-14T21:00Z" };
  const desk = read({ drafted_at: "2026-12-14T20:00Z" }, [], [], [pr]);
  assert.equal(desk.phase, "Reply ready");
  assert.equal(desk.stale, true);
  assert.match(desk.stage, /testing unconfirmed/);
  assert.ok(desk.flags.includes("Engineering"));
  assert.equal(read({}, [], [{ name: "In testing", state: "started" }], [pr]).phase, "In testing");
});
test("a sent draft never closes unfinished work and waiting can also owe a reply", () => {
  const sent = { answered: true, desired: "Resolved" };
  assert.equal(read(sent, [], [{ state: "started" }]).phase, "In development");
  assert.equal(read(sent, [{ status: "new" }]).phase, "Needs decision");
  const wait = read({ ...sent, awaits_reply: true, owed: true });
  assert.equal(wait.phase, "Waiting on client");
  assert.ok(wait.flags.includes("Customer updates owed"));
  assert.equal(read(sent).phase, "Resolved");
  assert.equal(read({ ...sent, owed: true }, [], [], [{ state: "landed" }]).phase, "Needs decision");
});
test("untracked promises and stalled queues surface with an action", () => {
  assert.ok(read({ owed: true }).flags.includes("Stuck"));
  assert.ok(read({}, [{ kind: "agent", status: "ready" }]).flags.includes("Stuck"));
});
test("reconciliation preserves the request, avoids duplicate views and does not repeat writes", async () => {
  let r = { ...row, status: "new", state: "New", linear_id: "uuid" };
  const issue = {
    state: { name: "New" },
    description: "Team note\n\n> original",
    labels: { nodes: [] },
    relations: { nodes: [] },
    inverseRelations: { nodes: [] },
  };
  const states = ["New"].map((name) => ({ name, id: name }));
  const labels = [],
    views = [];
  const db = async (path, opt) => {
    if (path.startsWith("support_threads")) return [r];
    if (path.startsWith("tasks") || path.startsWith("support_sender_review")) return [];
    if (path.startsWith("support_tickets")) {
      r = { ...r, ...opt.body };
      return;
    }
    assert.fail(path);
  };
  let writes = 0;
  const linear = async (q, v) => {
    if (q.includes("query SupportDesk"))
      return {
        teams: { nodes: [{ id: "team", states: { nodes: states }, labels: { nodes: labels } }] },
        customViews: { nodes: views },
      };
    if (q.includes("DeskState")) {
      const state = { name: v.input.name, id: v.input.name };
      states.push(state);
      return { workflowStateCreate: { workflowState: state } };
    }
    if (q.includes("DeskLabel")) {
      const label = { name: v.input.name, id: v.input.name };
      labels.push(label);
      return { issueLabelCreate: { issueLabel: label } };
    }
    if (q.includes("DeskView")) {
      views.push(v.input);
      return { customViewCreate: { success: true } };
    }
    if (q.includes("SupportDetails") || q.includes("SupportCurrent")) return { issue };
    if (q.includes("DeskUpdate")) {
      writes++;
      issue.state.name = v.input.stateId;
      issue.description = v.input.description;
      issue.labels.nodes = v.input.addedLabelIds.map((id) => ({ id }));
      return { issueUpdate: { success: true } };
    }
    assert.fail(q);
  };
  const run = () =>
    reconcileDesk(
      db,
      linear,
      () => {},
      (...args) => assert.fail(args.join(" ")),
    );
  const before = await prepareBoard(linear, assert.fail);
  assert.equal(before.errors.length, 8);
  assert.equal(views.length, 0);
  await prepareBoard(linear, assert.fail, true);
  await prepareBoard(linear, assert.fail, true);
  await run();
  await run();
  assert.equal(writes, 1);
  assert.equal(views.length, 4);
  assert.equal(states.length, 5);
  assert.equal(issue.state.name, "Needs decision");
  assert.equal(descriptionFor(r.desk, issue.description), issue.description);
  assert.match(issue.description, /Team note\n\n> original$/);
});

test("missing drafts are checked before assuming delivery", () => {
  const desk = read({ drafted_at: "2026-12-14T23:00Z", inbox_check: "missing" });
  assert.equal(desk.phase, "Needs decision");
  assert.match(desk.action, /missing draft/);
  assert.ok(desk.flags.includes("Stuck"));
});

test("an old draft alone does not reopen an explicitly closed case", () => {
  const desk = read({ status: "done", desired: "Resolved", drafted_at: "2026-12-03" });
  assert.equal(desk.phase, "Resolved");
  assert.deepEqual(desk.flags, []);
});

test("a prior draft for a removed sender is held even if a PR landed", () => {
  const desk = read({ blocked_draft: true, drafted_at: "2026-12-10" }, [], [], [{ state: "landed" }]);
  assert.equal(desk.phase, "Needs decision");
  assert.match(desk.action, /Hold draft/);
});

test("an engineering approval takes priority over a draft or an apparently started issue", () => {
  const desk = read({ drafted_at: "2026-12-14T22:00Z" }, [{ status: "new", kind: "agent" }], [{ state: "started" }]);
  assert.equal(desk.phase, "Needs decision");
  assert.equal(desk.stage, "Awaiting human approval");
  assert.match(desk.action, /Control Center/);
  assert.ok(desk.flags.includes("Needs action"));
});
