// A workflow edit on a CGS support issue is a reviewer instruction. A PR's
// status, a label, an issue comment or an edit by this app never grants approval.
const controls = {
  Investigating: ["Runner", "Investigate the latest request. Engineering work requires separate approval."],
  "On hold": ["Support", "Paused. Move to Investigating to resume, even if a new reply arrives."],
  "Waiting on client": ["Customer", "Resume on a verified reply or move to Investigating."],
  "No action": ["Support", "Filed without further action."],
  Resolved: ["Support", "Closed by a reviewer."],
};
const canonical = (name) => Object.keys(controls).find((s) => s.toLowerCase() === name?.toLowerCase());

export function reviewerDesk(row, desk) {
  const mode = row.reviewer_state;
  if (!canonical(mode)) return desk;
  const [owner, action] = controls[mode];
  const investigating = mode === "Investigating";
  const active = investigating && row.status === "in_progress";
  const stale = investigating && desk.flags.includes("Stuck");
  return {
    ...desk,
    manual: mode,
    phase: mode,
    owner: stale ? "Support" : owner,
    action: stale ? "Check runner progress" : active ? "Read-only investigation in progress" : action,
    flags: stale ? ["Needs action", "Stuck"] : [],
    communication: row.drafted_at
      ? "Existing draft retained for review"
      : row.answered
        ? "Reply sent"
        : row.sent_at
          ? "Customer replied"
          : "No reply recorded",
  };
}

// Fetch one small page per 100 issues, including closed tickets which can be
// reopened. The more expensive PR and release checks remain on a 15-minute cycle.
export async function changedSupport(db, linear) {
  const tracked = await db(
    "support_threads?linear_team=eq.CGS&identifier=not.is.null&select=linear_id,state,reviewer_state,desk->>manual",
  );
  const byId = new Map(tracked.map((t) => [t.linear_id, t]));
  const changed = new Set();
  let after = null;
  if (!tracked.length) return changed;
  do {
    const { issues } = await linear(
      `query SupportStates($after:String!){
      issues(first:100,after:$after,filter:{team:{key:{eq:"CGS"}}}){
        nodes{id state{name}} pageInfo{hasNextPage endCursor}
      }
    }`,
      { after },
    );
    for (const issue of issues.nodes) {
      const t = byId.get(issue.id);
      if (t && (issue.state.name.toLowerCase() !== t.state?.toLowerCase() || t.manual !== t.reviewer_state))
        changed.add(issue.id);
    }
    after = issues.pageInfo.hasNextPage ? issues.pageInfo.endCursor : null;
  } while (after);
  return changed;
}

export const reviewQuery = `query SupportReview($id:String!,$after:String!){
      viewer{id}
      issue(id:$id){ state{name} history(first:50,after:$after){
        nodes{createdAt toState{name} actor{id name}} pageInfo{hasNextPage endCursor}
      }}
    }`;

// Linear doesn't guarantee history order. Only the latest actual change of
// state matters. A failed lookup must leave the reviewer's selection untouched.
export async function readReview(db, linear, row, issue, interrupt) {
  const state = canonical(issue.state.name);
  if (!state || issue.state.name.toLowerCase() === row.state?.toLowerCase()) return;
  let latest,
    after = null;
  do {
    const data = await linear(reviewQuery, { id: row.linear_id, after });
    if (data.issue.state.name !== issue.state.name) return "retry";
    const history = data.issue.history;
    for (const change of history.nodes) {
      if (change.toState && (!latest || Date.parse(change.createdAt) > Date.parse(latest.createdAt)))
        latest = { ...change, own: change.actor?.id === data.viewer.id };
    }
    after = history.pageInfo.hasNextPage ? history.pageInfo.endCursor : null;
  } while (after);
  if (!latest || latest.toState.name !== issue.state.name) return "retry";
  if (latest.own || !latest.actor?.id || Date.parse(latest.createdAt) <= Date.parse(row.reviewer_since)) return;
  const result = await db("rpc/apply_cgs_review", {
    method: "POST",
    body: {
      p_task: row.task_id,
      p_issue: row.linear_id,
      p_state: state,
      p_at: latest.createdAt,
      p_message: row.message_id,
      p_actor: latest.actor.name || latest.actor.id,
    },
  });
  if (result === "changed") return "retry";
  if (result === "unverified" || result === "stale") return result;
  if (result !== "applied") throw new Error("Could not apply CGS status");
  if (state !== "Investigating" && row.kind === "agent" && row.status === "in_progress") await interrupt(row.task_id);
  return "applied";
}
