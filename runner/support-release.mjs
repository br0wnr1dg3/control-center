// Only this workflow deploys CareerSuite production. Never infer a release from a
// branch name, staging job, or a different repository's successful CI.
const repo = "Challenger-Gray-Christmas/career-suite-new";
export function releaseLookup(api) {
  let latest;
  return async (pr, merge, previous) => {
    if (pr.repo.toLowerCase() !== repo.toLowerCase() || !merge) return {};
    latest ??= api(
      `repos/${repo}/actions/workflows/deploy-cms.yml/runs?branch=main&event=push&per_page=1`,
      ".workflow_runs[0] | {head_sha,html_url,conclusion,updated_at}",
    );
    const run = await latest;
    if (run?.conclusion !== "success" || !run.head_sha || !run.html_url || !Date.parse(run.updated_at)) return {};
    const included =
      run.head_sha === merge ||
      ["ahead", "identical"].includes(await api(`repos/${repo}/compare/${merge}...${run.head_sha}`, ".status"));
    if (!included) return {};
    // Retain first observed delivery across later releases containing the same change.
    const old = previous?.merge === merge && Date.parse(previous.deployed_at) <= Date.parse(run.updated_at);
    return { merge, release: run.html_url, deployed_at: old ? previous.deployed_at : run.updated_at };
  };
}

export function acknowledgement(comment) {
  if (comment.author !== "external" || !comment.for_agent || comment.attachments?.length) return false;
  if (!comment.body.startsWith("replied by email:\n\n> ")) return false;
  // Match the entire reply. Never discard a second paragraph, question or attachment.
  const text = comment.body
    .slice("replied by email:\n\n".length)
    .replace(/^> ?/gm, "")
    .replace(/[.,!\s😊👍]+/gu, " ")
    .trim();
  return /^(?:(?:great|perfect|awesome) )?(?:thanks|thank you)(?: so much)?(?: (?:i see it|it works now|that worked))?$/i.test(
    text,
  );
}

// Production verification belongs to the specific release and final outbound message.
// A webhook says someone sent mail on the thread, not what an edited email said.
export async function resolutionEvidence(db, row, prs) {
  if (!prs.length || !prs.every((p) => p.state === "landed" && p.release && p.deployed_at)) return {};
  const since = Math.max(...prs.map((p) => Date.parse(p.deployed_at)));
  const sent = Date.parse(row.sent_at);
  const final = sent >= since && !row.follow_up && !row.awaits_reply && !row.owed;
  if (!final || !row.sender_verified || row.blocked_draft || row.drafted_at) return { final: false };
  const comments = await db(
    `task_comments?task_id=eq.${row.task_id}&created_at=gte.${new Date(since).toISOString()}&select=author,body,for_agent,attachments,created_at&order=created_at.desc&limit=101`,
  );
  if (comments.length > 100) return { final };
  // A previous promise or a new request invalidates an older verification.
  const [previous] = await db(
    `email_drafts?task_id=eq.${row.task_id}&status=eq.sent&sent_at=lt.${encodeURIComponent(row.sent_at)}&select=sent_at&order=sent_at.desc&limit=1`,
  );
  const boundary = Math.max(
    since,
    Date.parse(previous?.sent_at) || 0,
    ...comments
      .filter((c) => c.author === "external" && Date.parse(c.created_at) <= sent)
      .map((c) => Date.parse(c.created_at)),
  );
  const verification = comments.find(
    (c) =>
      Date.parse(c.created_at) >= boundary &&
      ["me", "claude", "agent"].includes(c.author) &&
      /^Production verified: \S.{10,}/i.test(c.body) &&
      Date.parse(c.created_at) <= sent,
  );
  const after = comments.filter((c) => Date.parse(c.created_at) > sent && c.author === "external");
  const ack = !row.answered && after.length === 1 && acknowledgement(after[0]);
  return { final, verified: !!verification, ack };
}

export async function finishSupport(db, row, release) {
  // A reply or handoff during GitHub/Linear checks must win over this pass.
  const [current] = await db(
    "support_threads?task_id=eq." +
      row.task_id +
      "&select=task_updated_at,message_id,sent_at,drafted_at,eng_open,desired,answered",
  );
  if (!current || Object.keys(current).some((k) => current[k] !== row[k])) return false;
  const remaining = await db("tasks?parent_id=eq." + row.task_id + "&status=not.in.(done,cancelled)&select=id&limit=1");
  if (remaining.length) return false;
  const updated = await db(
    "tasks?id=eq." +
      row.task_id +
      "&kind=eq.human&status=eq.ready&question=is.null&updated_at=eq." +
      encodeURIComponent(row.task_updated_at),
    {
      method: "PATCH",
      body: { status: "done", completed_at: new Date().toISOString() },
      prefer: "return=representation",
    },
  );
  if (!updated.length) return false;
  await db("task_events", {
    method: "POST",
    body: {
      task_id: row.task_id,
      actor: "runner",
      kind: "status",
      body: "Resolved after production verification and final customer update. " + release,
    },
  });
  return true;
}
