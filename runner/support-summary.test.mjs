import { test } from "node:test";
import assert from "node:assert/strict";
import { sharedDesk, caseDescription } from "./support-summary.mjs";
import { interpretReply, decisionMessage } from "./support-conversation.mjs";
import { reviewerDesk, readReview } from "./support-review.mjs";
const base = {
  phase: "Needs decision",
  action: "Check",
  issues: [],
  prs: [],
  flags: ["Needs action"],
  owner: "Support",
  communication: "Reply sent",
};
const row = { title: "Survey #123456", task_id: 1, answered: true, sent_at: "2026-12-01" };
test("human testing remains visible even on blocked mail and a direct open PR", async () => {
  const r = { ...row, reviewer_state: "Testing", sender_verified: false, sourceEmail: "name@test.example" };
  const d = sharedDesk(
    r,
    reviewerDesk(r, { ...base, prs: [{ number: "32", state: "open", url: "https://github.com/org/repo/pull/32" }] }),
    [],
    {},
    [{ task_id: 2, title: row.title, identifier: "CGS-2", url: "https://linear.app/team/issue/CGS-2" }],
  );
  assert.equal(d.phase, "Testing");
  assert.match(d.action, /Test PR #32/);
  assert.match(d.restriction, /not verified/);
  assert.match(caseDescription(d, "request"), /CGS-2/);
  const issue = { state: { name: "Needs decision" } };
  const history = [
    { actor: { id: "bot" }, toState: issue.state, createdAt: "2026-12-13" },
    { actor: { id: "user" }, toState: { name: "In testing" }, createdAt: "2026-12-12" },
  ];
  const result = await readReview(
    async (path, { body }) => {
      assert.equal(body.p_state, "Testing");
      return "applied";
    },
    async () => ({ viewer: { id: "bot" }, issue: { ...issue, history: { nodes: history, pageInfo: {} } } }),
    { state: "Needs decision", desk: { summary_version: 3 }, reviewer_since: "2026-12-10" },
    issue,
    assert.fail,
  );
  assert.equal(result, "applied");
});
test("suggestions are separate and do not become promises", () => {
  const d = sharedDesk(
    row,
    base,
    [],
    {
      facts: {
        request: "Investigate cancellation",
        suggestion: "Exclude more accounts",
        action: "Confirm cancellation",
      },
    },
    [],
  );
  assert.equal(d.promise, "");
  assert.equal(d.action, "Confirm cancellation");
  assert.match(caseDescription(d, "source"), /Optional improvement/);
});
test("only a specific decision selects engineering", () => {
  const d = sharedDesk(
    row,
    base,
    [
      {
        kind: "agent",
        status: "new",
        title: "Repair",
        support_approval_required: true,
        external_ref: { id: "CGC-999" },
      },
    ],
    {},
    [],
  );
  assert.equal(d.owner, "Chris");
  assert.match(decisionMessage({ desk: d }), /Approve CGC-999/);
  assert.equal(interpretReply("Approve CGC-999").intent, "engineering");
  for (const text of ["Approve", "I approve CGC-999", "> Approve CGC-999", "Approve CGC-999 if safe"])
    assert.notEqual(interpretReply(text).intent, "engineering");
});
