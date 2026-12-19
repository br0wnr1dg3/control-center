import { randomUUID } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import { changedSupport, readReview } from "./support-review.mjs";
import { reconcileDesk } from "./support-desk.mjs";

test("only a fresh reviewer transition can control the support task", async () => {
  const row = { linear_id: "issue", state: "Needs decision", reviewer_since: "2026-12-01" };
  const issue = { state: { name: "Investigating" } };
  const change = { createdAt: "2026-12-02", toState: issue.state, actor: { id: "support", name: "Reviewer" } };
  let calls = 0;
  const db = async (path) => {
    assert.equal(path, "rpc/apply_cgs_review");
    calls++;
    return "applied";
  };
  const run = async (patch, state = issue.state) =>
    readReview(
      db,
      async () => ({
        viewer: { id: "app" },
        issue: { state, history: { nodes: [{ ...change, ...patch }], pageInfo: {} } },
      }),
      row,
      { state },
    );
  for (const name of ["Reply ready", "In testing", "In development", "Needs decision"]) await run({}, { name });
  await run({ actor: { id: "app" } });
  await run({ actor: null });
  await run({ createdAt: "2026-11-29" });
  assert.equal(await run({ toState: { name: "No action" } }), "retry");
  assert.equal(calls, 0);
  await run({});
  assert.equal(calls, 1);
});

const base = process.env.CC_SUPABASE_URL;
test(
  "CGS controls round trip through the local database, including a second reply and a separate engineering task",
  { skip: !base },
  async (t) => {
    assert.match(base, /^http:\/\/(localhost|127\.0\.0\.1):/);
    const key = process.env.CC_SERVICE_KEY;
    const db = async (path, { method = "GET", body, prefer } = {}) => {
      const res = await fetch(base + "/rest/v1/" + path, {
        method,
        headers: {
          apikey: key,
          Authorization: "Bearer " + key,
          "Content-Type": "application/json",
          Prefer: prefer ?? "return=representation",
        },
        body: JSON.stringify(body),
      });
      const data = await res.text();
      assert.ok(res.ok, path + " " + data);
      return data && JSON.parse(data);
    };
    const insert = async (table, body) => (await db(table, { method: "POST", body }))[0];
    const stamp = "cgstest" + Date.now();
    const team = await insert("teams", { key: stamp, name: stamp });
    const inbox_id = stamp + "@test.example";
    t.after(async () => {
      await db("email_messages?inbox_id=eq." + inbox_id, { method: "DELETE" });
      await db("tasks?team_id=eq." + team.id, { method: "DELETE" });
      await db("teams?id=eq." + team.id, { method: "DELETE" });
    });
    await insert("support_inboxes", {
      team_id: team.id,
      inbox_id,
      allowed_senders: ["sender@test.example"],
      named_senders_only: true,
      linear_team: "CGS",
    });
    const ref = { source: "email", inbox_id, id: stamp, message_id: stamp };
    const task = await insert("tasks", {
      team_id: team.id,
      title: stamp,
      kind: "agent",
      status: "new",
      external_ref: ref,
      labels: ["support"],
    });
    const ticket = await insert("support_tickets", {
      task_id: task.id,
      identifier: "CGS-999",
      state: "Needs decision",
    });
    const child = await insert("tasks", {
      team_id: team.id,
      parent_id: task.id,
      title: "Engineering",
      kind: "agent",
      status: "ready",
    });
    const email = async (message_id, trusted = true) =>
      insert("email_messages", {
        task_id: task.id,
        message_id,
        inbox_id,
        thread_id: stamp,
        trusted,
        received_at: new Date().toISOString(),
        from_address: "sender@test.example",
      });
    await email(stamp);
    const patch = (body) => db("tasks?id=eq." + task.id, { method: "PATCH", body });
    const current = async () => (await db("support_threads?task_id=eq." + task.id))[0];
    const issue = {
      state: { name: ticket.state },
      description: "request",
      labels: { nodes: [] },
      relations: { nodes: [] },
      inverseRelations: { nodes: [] },
    };
    const names = [
      "Investigating",
      "On hold",
      "Waiting on client",
      "Resolved",
      "No action",
      "Needs decision",
      "In testing",
      "Reply ready",
      "In development",
    ];
    const settings = names.map((name) => ({ name, id: name }));
    let when = Date.now() + 1000;
    let interrupted = 0;
    const linear = async (q, v) => {
      if (q.includes("SupportStates"))
        return { issues: { nodes: [{ id: ticket.linear_id, state: issue.state }], pageInfo: {} } };
      if (q.includes("query SupportDesk"))
        return {
          teams: { nodes: [{ id: "CGS", states: { nodes: settings }, labels: { nodes: [] } }] },
          customViews: { nodes: [] },
        };
      if (q.includes("SupportReview"))
        return {
          viewer: { id: "runner" },
          issue: {
            ...issue,
            history: {
              pageInfo: {},
              nodes: [
                {
                  actor: { id: "human", name: "Reviewer" },
                  toState: issue.state,
                  createdAt: new Date(++when).toISOString(),
                },
              ],
            },
          },
        };
      if (q.includes("SupportDetails") || q.includes("SupportCurrent")) return { issue };
      if (q.includes("DeskUpdate")) {
        if (v.input.stateId) issue.state.name = v.input.stateId;
        if (v.input.description) issue.description = v.input.description;
        return { issueUpdate: { success: true } };
      }
      assert.fail(q);
    };
    const move = async (name) => {
      issue.state = { name };
      const changedIds = await changedSupport(db, linear);
      await reconcileDesk(db, linear, assert.fail, (...args) => assert.fail(args.join(" ")), {
        changedIds,
        quick: true,
        interrupt: async (id) => {
          assert.equal(id, task.id);
          interrupted++;
        },
      });
      return current();
    };
    const reply = async (suffix) => {
      ref.message_id = stamp + suffix;
      await email(ref.message_id);
      await patch({ external_ref: ref, kind: "agent", status: "ready" });
    };
    assert.equal((await move("Investigating")).kind, "agent");
    await patch({ status: "in_progress" });
    assert.equal((await move("On hold")).reviewer_state, "On hold");
    assert.equal(interrupted, 1);
    await reply("a");
    assert.equal((await current()).kind, "human");
    assert.equal((await current()).message_id, ref.message_id);
    assert.equal((await move("In testing")).reviewer_state, "Testing");
    assert.equal((await move("Waiting on client")).state, "Waiting on client");
    await reply("b");
    assert.equal((await current()).kind, "agent");
    assert.equal((await current()).reviewer_state, "Investigating");
    await patch({ kind: "human", status: "ready" });
    assert.equal((await current()).reviewer_state, null);
    const done = await move("Resolved");
    assert.equal(done.status, "done");
    assert.deepEqual(done.desk.flags, []);
    assert.equal((await move("Investigating")).status, "ready");
    const filed = await move("No action");
    assert.equal(filed.status, "cancelled");
    assert.equal(filed.owed, false);
    await email(stamp + "c");
    await patch({ external_ref: { ...ref, message_id: stamp + "c" } });
    assert.equal((await current()).kind, "agent");
    const [eng] = await db("tasks?id=eq." + child.id);
    assert.equal(eng.status, "new");
    assert.equal(eng.support_approval_required, true);
    await move("On hold");
    await db("email_messages?message_id=eq." + stamp + "c", { method: "PATCH", body: { trusted: false } });
    assert.equal((await move("Investigating")).kind, "human");
    assert.equal((await current()).reviewer_state, "On hold");
    // A fresh owner instruction can approve one specific unmodified proposal.
    await db("email_messages?message_id=eq." + stamp + "c", { method: "PATCH", body: { trusted: true } });
    await move("Needs decision");
    const [updated] = await db("tasks?id=eq." + child.id, {
      method: "PATCH",
      body: { external_ref: { source: "linear", id: "CGC-123", linear_id: randomUUID() } },
    });
    await db("teams?id=eq." + team.id, { method: "PATCH", body: { linear_approvers: ["owner@test.example"] } });
    const root = randomUUID();
    await insert("cgs_discussions", {
      root,
      task_id: task.id,
      message_id: stamp + "c",
      opened_at: new Date(when).toISOString(),
      prompt_key: "Review",
    });
    const params = {
      p_root: root,
      p_issue: ticket.linear_id,
      p_reply: randomUUID(),
      p_at: new Date(when + 10).toISOString(),
      p_email: "owner@test.example",
      p_work: child.id,
      p_ticket: "CGC-123",
      p_version: updated.updated_at,
      p_decision: "approve",
    };
    const decide = (patch = {}) => db("rpc/decide_cgs_work", { method: "POST", body: { ...params, ...patch } });
    assert.equal(await decide({ p_email: "other@test.example" }), "blocked");
    assert.equal(await decide({ p_ticket: "CGC-125" }), "blocked");
    assert.equal(await decide({ p_version: "2001-01-01" }), "blocked");
    assert.equal(await decide(), "approve");
    assert.equal(await decide({ p_reply: randomUUID() }), "blocked");
    assert.equal((await db("tasks?id=eq." + child.id))[0].status, "ready");
  },
);

test("Linear accepts the first page without a cursor, then uses the server cursor on both queries", async () => {
  const row = { linear_id: "issue", state: "Needs decision", reviewer_since: "2026-12-05" };
  const issue = { id: "issue", state: { name: "On hold" } };
  const seen = [];
  const linear = async (query, { after }) => {
    assert.match(query, /\$after:\s*String\)/);
    seen.push(after);
    const pageInfo = { hasNextPage: after === null, endCursor: after ? null : "second" };
    if (query.includes("SupportStates")) return { issues: { nodes: after ? [issue] : [], pageInfo } };
    const change = { createdAt: "2026-12-06", actor: { id: "reviewer" }, toState: issue.state };
    return { viewer: { id: "app" }, issue: { ...issue, history: { nodes: after ? [change] : [], pageInfo } } };
  };
  assert.deepEqual(await changedSupport(async () => [row], linear), new Set(["issue"]));
  assert.equal(await readReview(async () => "applied", linear, row, issue), "applied");
  assert.deepEqual(seen, [null, "second", null, "second"]);
});
