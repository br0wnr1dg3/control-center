// Keep old workflow names readable during rollout and on historical tickets.
const phases = {
  "Needs decision": "Needs review",
  "Reply ready": "Needs review",
  "In testing": "Testing",
  "Waiting on client": "Waiting on customer",
  "In development": "In progress",
  "With engineering": "In progress",
  Investigating: "In progress",
};
export const phaseName = (s) => phases[s] ?? s;
export const reviewPhase = (s) => phaseName(s) === "Needs review";
export const waitingPhase = (s) => ["On hold", "Waiting on customer"].includes(phaseName(s));
const tidy = (s) =>
  String(s ?? "")
    .replace(/[\n\r\t*#<>@\[\]`]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 235);
const safeLink = (u) => /^https:\/\/linear\.app\/[\w-]+\/issue\/[A-Z]+-\d+/.test(u ?? "");

export function sharedDesk(row, desk, tasks, context, peers, mail) {
  const fact = context?.facts ?? {},
    brief = context?.brief ?? {};
  const pending = tasks.filter((t) => !["done", "cancelled"].includes(t.status));
  const manual = pending.filter((t) => t.kind === "human");
  const proposed = pending.filter(
    (t) =>
      t.kind === "agent" && t.status === "new" && t.support_approval_required && /^CGC-\d+$/.test(t.external_ref?.id),
  );
  const pr = desk.prs.find((p) => p.state === "open");
  const active = !["Resolved", "No action", "On hold", "Waiting on customer"].includes(phaseName(desk.phase));
  const testing = phaseName(desk.phase) === "Testing";
  const hold = row.blocked_draft || row.sender_verified === false;
  const sender = String(row.sourceEmail ?? "").replace(/[^a-z0-9._+@-]/gi, "");
  const title = tidy(row.title?.replace(/^(Bug|Request|Question): /i, ""));
  const ref = title.match(/\b\d{6}\b/)?.[0];
  const related = peers
    .filter(
      (p) =>
        p.task_id !== row.task_id &&
        safeLink(p.url) &&
        ((ref && p.title?.match(/\b\d{6}\b/)?.[0] === ref) || (title.length > 20 && row.title === p.title)),
    )
    .slice(0, 4);
  const summary = {
    ...desk,
    phase: phaseName(desk.phase),
    summary_version: 4,
    request: tidy(fact.request || brief.request || title),
    progress: tidy(fact.progress || brief.progress),
    promise: tidy(brief.commitment),
    suggestion: tidy(fact.suggestion || brief.suggestion),
    outstanding: manual.map((t) => tidy(t.title)),
    related: related.map((p) => ({ identifier: p.identifier, url: p.url })),
    engineering: proposed.map((t) => ({ ticket: t.external_ref.id, title: tidy(t.title), version: t.updated_at })),
    restriction: hold
      ? "Email paused. " +
        (sender || "The sender") +
        (row.trusted ? " is outside the approved list." : " was not verified on this message.")
      : "",
    owner: desk.owner === "Support" ? "Waqqas" : desk.owner,
  };
  if (!active) return summary;
  const review = (action, owner = "Waqqas") => {
    summary.owner = owner;
    summary.action = action;
    if (!desk.manual) summary.phase = "Needs review";
    summary.flags = [...new Set(["Needs action", ...summary.flags])];
  };
  if (mail?.prompt_id && !mail.claimed_at) review("Review the email preview below. Reply Approve to send it.", "Chris");
  else if (proposed.length && !hold)
    review(
      "Review " +
        proposed[0].external_ref.id +
        " — " +
        tidy(proposed[0].title) +
        ". Reply Approve " +
        proposed[0].external_ref.id +
        " to start work.",
      "Chris",
    );
  else if (testing)
    review(
      pr
        ? "Test PR #" + pr.number + " on its branch or preview. It is still open. Record the result here."
        : "Check the fix in the test environment and report the result here.",
    );
  else if (pr) review("Review PR #" + pr.number + " and confirm the test plan before merging.");
  else if (desk.manual && ["In progress", "New"].includes(desk.manual)) summary.action = desk.action;
  else if (fact.action && !row.drafted_at && (!fact.sent_at || Date.parse(fact.sent_at) === Date.parse(row.sent_at)))
    review(fact.action, fact.owner || "Waqqas");
  else if (hold) review(summary.restriction + " Request a verified email before replying.");
  else if (manual.length) review("Confirm completion of " + tidy(manual[0].title) + ".");
  else if (row.drafted_at)
    review(
      desk.stale
        ? "Recheck the draft against recent changes before sending."
        : "Review the draft in AgentMail or request an email preview below.",
    );
  else if (row.kind === "agent" && row.status === "ready" && !desk.manual && !desk.stale) {
    summary.phase = "New";
    summary.action = "Awaiting runner pickup.";
    summary.owner = "Runner";
  } else if (
    desk.phase === "Needs decision" ||
    desk.flags.includes("Needs action") ||
    (row.kind === "human" && desk.phase === "Investigating")
  )
    review(tidy(brief.next) || desk.action);
  if (summary.phase === "Testing") summary.owner = "Waqqas";
  return summary;
}
export function caseDescription(d, original) {
  const list = (items) => items.map((s) => "- " + s).join("\n");
  const engineering = d.issues.map((i) => "[" + i.identifier + "](" + i.url + ") · " + i.name);
  const pulls = d.prs.map(
    (p) =>
      "[PR #" +
      p.number +
      "](" +
      p.url +
      ") · " +
      (p.release ? "[Deployed](" + p.release + ")" : p.state === "staging" ? "Merged to staging" : p.state),
  );
  const evidence = [d.progress, ...engineering, ...pulls, d.communication].filter(Boolean);
  return [
    "## Support status",
    "**" + d.phase + " · " + d.owner + "**",
    "**Next step**  " + d.action,
    "**Customer request**  " + d.request,
    "**Progress**\n\n" + list(evidence),
    d.promise && "**Customer commitment**  " + d.promise,
    d.outstanding.length && "**Manual checks**\n\n" + list(d.outstanding),
    d.restriction && !d.action.includes(d.restriction) && d.restriction,
    d.suggestion && "**Optional improvement**  " + d.suggestion,
    d.related.length &&
      "**Possibly related**  " + d.related.map((r) => "[" + r.identifier + "](" + r.url + ")").join(" · "),
    !["Resolved", "No action"].includes(d.phase) &&
      "Reply in the Tech Support thread below to ask a question, correct scope or request a draft.",
    "## Original request",
    original,
  ]
    .filter(Boolean)
    .join("\n\n");
}
