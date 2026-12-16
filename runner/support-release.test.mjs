import test from "node:test";
import assert from "node:assert/strict";
import { releaseLookup, acknowledgement, resolutionEvidence } from "./support-release.mjs";
import { assessment } from "./support-desk.mjs";

const pr = { repo: "Challenger-Gray-Christmas/career-suite-new" };
const run = { head_sha: "prod", html_url: "deploy", conclusion: "success", updated_at: "2026-12-15T12:00:00Z" };
const pull = { state: "landed", release: "deploy", deployed_at: run.updated_at };
const row = {
  task_id: 1,
  sender_verified: true,
  kind: "human",
  status: "ready",
  labels: ["bug"],
  desired: "Resolved",
  answered: true,
  sent_at: "2026-12-15T14:00:00Z",
  created_at: "2026-12-15",
};
const note = {
  author: "agent",
  body: "Production verified: both pages loaded in the signed-in app",
  created_at: "2026-12-15T13:00:00Z",
};
const thanks = {
  author: "external",
  for_agent: true,
  body: "replied by email:\n\n> Great, thank you! I see it\n> 😊",
  created_at: "2026-12-15T15:00:00Z",
};
const assess = async (patch = {}, comments = [note], tasks = [], pulls = [pull]) => {
  const r = { ...row, ...patch };
  r.resolution = await resolutionEvidence(async (path) => (path.startsWith("task_comments") ? comments : []), r, pulls);
  return assessment(r, tasks, [], pulls, Date.parse("2026-12-15T16:00:00Z"));
};

test("only the production deploy workflow and the included merge count, with one run lookup per pass", async () => {
  let calls = 0;
  const release = releaseLookup(async (path) => {
    if (path.includes("compare")) return path.includes("other") ? "diverged" : "ahead";
    assert.match(path, /deploy-cms.yml.*branch=main&event=push/);
    calls++;
    return run;
  });
  assert.deepEqual(await release({ repo: "a/b" }, "prod"), {});
  assert.deepEqual(await release(pr, "other"), {});
  const first = await release(pr, "commit");
  assert.equal(first.release, "deploy");
  assert.equal(calls, 1);
  const next = releaseLookup(async (path) =>
    path.includes("compare") ? "ahead" : { ...run, updated_at: row.sent_at },
  );
  assert.equal((await next(pr, "commit", first)).deployed_at, run.updated_at);
  for (const conclusion of ["failure", "cancelled", null])
    assert.deepEqual(await releaseLookup(async () => ({ ...run, conclusion }))(pr, "prod"), {});
});

test("CGS-22: a trusted acknowledgement closes a verified final response", async () => {
  assert.equal((await assess()).phase, "Resolved");
  const reply = { answered: false, desired: "Investigating" };
  assert.equal((await assess(reply, [note, thanks])).phase, "Resolved");
  assert.equal((await assess(reply, [thanks])).phase, "Needs decision");
  assert.equal((await assess(reply, [note, thanks, thanks])).phase, "Needs decision");
  for (const c of [
    { for_agent: false },
    { attachments: [{}] },
    { body: thanks.body + "\n> One more thing" },
    { body: thanks.body + "?" },
  ])
    assert.equal(acknowledgement({ ...thanks, ...c }), false);
});

test("CGS-25: a manual task survives a deployment and a final reply", async () => {
  const desk = await assess(
    { status: "done", desired: "With engineering" },
    [note],
    [{ kind: "human", status: "ready" }],
  );
  assert.match(desk.action, /manual work/);
  assert.ok(!desk.flags.includes("Engineering"));
});

test("CGS-8 and CGS-14: customer work remains visible, sender restrictions still apply", async () => {
  const draft = { drafted_at: row.sent_at, inbox_check: "missing", sent_at: null, answered: false };
  const desk = await assess(draft);
  assert.deepEqual(desk.flags, ["Needs action", "Customer updates owed", "Stuck"]);
  assert.match(desk.action, /missing draft/);
  assert.match((await assess({ ...draft, blocked_draft: true })).action, /Hold draft/);
  assert.ok((await assess({ sent_at: null, answered: false })).flags.includes("Customer updates owed"));
});

test("incomplete evidence, open work and new promises prevent closure", async () => {
  for (const patch of [
    { sender_verified: false },
    { awaits_reply: true },
    { owed: true },
    { follow_up: true },
    { drafted_at: row.sent_at },
    { status: "needs_you" },
    { eng_open: true },
    { sent_at: row.created_at },
  ])
    assert.notEqual((await assess(patch)).phase, "Resolved");
  for (const comments of [[], [{ ...note, author: "external" }], [{ ...note, created_at: row.created_at }]])
    assert.notEqual((await assess({}, comments)).phase, "Resolved");
  for (const state of ["open", "unknown", "staging", "landed"])
    assert.notEqual((await assess({}, [note], [], [pull, { state }])).phase, "Resolved");
});

test("a new message, manual task or concurrent edit prevents the runner from closing the case", async () => {
  const { finishSupport } = await import("./support-release.mjs");
  const original = { ...row, task_updated_at: "2026-12-15T12:00:00+00:00", message_id: "a" };
  for (const race of ["message", "manual", "edit", "none"]) {
    const calls = [];
    const db = async (path, options) => {
      if (path.startsWith("support_threads?")) return [{ message_id: race === "message" ? "b" : "a" }];
      if (path.startsWith("tasks?parent_id")) return race === "manual" ? [{ id: 2 }] : [];
      calls.push(options.body);
      if (path.startsWith("tasks?id")) {
        assert.match(path, /kind=eq.human&status=eq.ready&question=is.null&updated_at=eq.*%2B/);
        return race === "edit" ? [] : [{ id: 1 }];
      }
      assert.equal(path, "task_events");
    };
    assert.equal(await finishSupport(db, original, "deploy"), race === "none");
    assert.equal(calls.length, race === "none" ? 2 : race === "edit" ? 1 : 0);
  }
});
