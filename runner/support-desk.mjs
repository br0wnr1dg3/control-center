import { sharedDesk, caseDescription, phaseName } from "./support-summary.mjs";
import { reviewerDesk, readReview, reviewQuery } from "./support-review.mjs";
import { resolutionEvidence, finishSupport } from "./support-release.mjs";
import { isDeepStrictEqual } from "node:util";
// CGS is the shared support queue. Only the summary, desk labels and workflow state
// are managed here. Keep human notes, original requests and unrelated labels intact.
const views = {
  "Needs action": "#D97706",
  Engineering: "#2563EB",
  "Customer updates owed": "#9333EA",
  Stuck: "#DC2626",
};
const phases = {
  "On hold": "#64748B",
  "Needs decision": "#D97706",
  "In development": "#2563EB",
  "In testing": "#9333EA",
};
const day = 86400000;
const done = (state) => ["completed", "canceled"].includes(state);
const closed = (phase) => ["Resolved", "No action"].includes(phase);
const nameMap = (nodes) => new Map(nodes.map((n) => [n.name, n.id]));

export function assessment(row, children, issues, prs, now = Date.now()) {
  const active = children.filter((c) => !["done", "cancelled"].includes(c.status));
  const approval = active.some((c) => c.status === "new" && !c.external_ref?.pending);
  const human = active.some((c) => c.kind === "human" || c.status === "needs_you");
  const queued = active.some((c) => c.kind === "agent" && ["new", "ready"].includes(c.status));
  const coding = active.some((c) => c.kind === "agent" && c.status === "in_progress");
  const open = issues.filter((i) => !done(i.state));
  const missing = prs.some((p) => p.state === "unknown");
  const review = prs.some((p) => p.state === "open");
  const staged = prs.some((p) => p.state === "staging");
  const landed = prs.some((p) => p.state === "landed");
  const deployed = landed && prs.every((p) => p.state === "landed" && p.release && p.deployed_at);
  const abandoned = prs.some((p) => p.state === "closed") && !landed && !review && !staged;
  const testing = open.some((i) => /^(in testing|testing|qa in progress)$/i.test(i.name));
  const engineering = Boolean(issues.length || prs.length || row.eng_open || queued || coding);
  const work = missing || review || staged || open.length || active.length || row.eng_open;
  // A person may have explicitly closed the case with an obsolete draft still in AgentMail.
  const draft = Boolean(row.drafted_at) && row.status !== "done";
  const waiting = row.answered && row.awaits_reply && !draft;
  const shipped = deployed && !open.length && !queued && !coding && !row.eng_open && !approval;
  const proof = row.resolution ?? {};
  const resolved =
    shipped &&
    !work &&
    !row.drafted_at &&
    !row.awaits_reply &&
    !row.follow_up &&
    !row.owed &&
    row.sender_verified &&
    !row.blocked_draft &&
    proof.final &&
    proof.verified &&
    (row.answered || proof.ack);
  // A human can finish a ticket after reviewing the latest inbound reply.
  // The sent webhook alone can also mark a task done, so still check for proof.
  const reviewed =
    row.status === "done" &&
    row.desired === "Resolved" &&
    !work &&
    !row.follow_up &&
    !row.owed &&
    !row.awaits_reply &&
    !row.answered;
  const updateDue = shipped && !waiting && !proof.final && row.status !== "done";
  const owed = updateDue || row.owed || (row.answered && row.follow_up) || (work && row.answered && !waiting);
  const progress = Math.max(
    ...[
      row.task_updated_at,
      row.created_at,
      row.sent_at,
      row.drafted_at,
      ...children.map((c) => c.updated_at),
      ...issues.map((i) => i.updated_at),
      ...prs.map((p) => p.updated_at),
    ].map((d) => Date.parse(d) || 0),
  );
  const unavailable = draft && ["missing", "unknown"].includes(row.inbox_check);
  const stale =
    draft &&
    (unavailable ||
      now - Date.parse(row.drafted_at) > day ||
      [...prs, ...issues].some((x) => Date.parse(x.updated_at) > Date.parse(row.drafted_at)));
  const untracked =
    !engineering && !human && (row.owed || (draft && row.labels.includes("bug") && !row.draft_question));
  function engineeringStage() {
    if (approval) return "Awaiting human approval";
    if (missing) return "PR status unavailable";
    if (review) return "PR open";
    if (testing) return "Testing underway";
    if (staged) return "Merged to staging, testing unconfirmed";
    if (abandoned) return "PR closed without merge";
    if (deployed) return "Deployed to production";
    if (landed) return "Merged to production branch, deployment unconfirmed";
    if (coding || open.some((i) => i.state === "started")) return "Work started";
    if (queued || open.length) return "Queued";
    return issues.length ? "Linked work closed" : "No linked engineering work";
  }
  const stage = engineeringStage();
  let phase = "Investigating",
    action = "Review investigation findings",
    owner = "Support",
    attention = true;
  if (row.status === "cancelled") {
    phase = "No action";
    action = "No reply required";
    attention = false;
  } else if (row.blocked_draft || row.sender_verified === false) {
    phase = "Needs decision";
    action = row.blocked_draft
      ? "Hold draft. Check recipient against approved senders"
      : "Hold request. Ask for a verified email from an approved sender";
  } else if (row.status === "new" || row.status === "needs_you" || approval || human || missing || abandoned) {
    phase = "Needs decision";
    action =
      row.status === "new"
        ? row.labels.includes("unverified-sender")
          ? "Verify sender before starting"
          : "Should I investigate and prepare a draft? Reply Investigate, On hold or No action under the decision comment."
        : approval
          ? "Review engineering scope in Control Center. Set to Ready only if approved"
          : missing
            ? "Check PR access"
            : abandoned
              ? "Check why the PR closed"
              : human
                ? "Review outstanding manual work"
                : "Answer the investigation question";
  } else if (unavailable) {
    phase = "Needs decision";
    action = row.inbox_check === "missing" ? "Check whether the missing draft was sent" : "Verify draft in AgentMail";
  } else if (draft) {
    phase = "Reply ready";
    action = stale ? "Recheck draft against latest progress before sending" : "Review and send reply";
  } else if (waiting) {
    phase = "Waiting on client";
    owner = "Customer";
    attention = false;
    action = "Await requested information";
  } else if (row.kind === "agent" && ["ready", "in_progress"].includes(row.status)) {
    owner = "Runner";
    attention = false;
    action = row.status === "ready" ? "Await runner pickup" : "Investigate and prepare response";
  } else if (review || staged || testing || open.length || coding || queued || row.eng_open) {
    phase = testing && !review ? "In testing" : "In development";
    owner = "Engineering";
    attention = review || staged || testing;
    action = review
      ? "Review pull request"
      : testing
        ? "Confirm test outcome"
        : staged
          ? "Verify on staging before release"
          : queued
            ? "Await engineering pickup"
            : "Track linked engineering work";
  } else if (resolved || reviewed) {
    phase = "Resolved";
    attention = false;
    action = "No action required";
  } else if (deployed) {
    phase = "Needs decision";
    action = updateDue
      ? "Verify the outcome and send the customer update"
      : !row.answered && !proof.ack
        ? "Review the latest customer reply"
        : "Verify the production outcome before closing";
  } else if (row.owed || landed) {
    phase = "Needs decision";
    action = untracked ? "Locate work behind promised update" : "Verify production and prepare customer update";
  } else if (row.desired === "Resolved" && !work) {
    phase = "Resolved";
    attention = false;
    action = "No action required";
  }
  const stuck =
    !closed(phase) &&
    (missing ||
      abandoned ||
      untracked ||
      stale ||
      (!waiting && now - progress > 2 * day) ||
      (queued && now - progress > 30 * 60000));
  if (stuck && !attention) {
    owner = "Support";
    action = queued || (row.status === "ready" && row.kind === "agent") ? "Check runner pickup" : "Check stalled work";
  }
  if (untracked && draft && phase === "Reply ready") action = "Check for a linked fix before sending";
  const flags = [
    (attention || stuck) && "Needs action",
    engineering && !shipped && "Engineering",
    (owed || draft) && "Customer updates owed",
    stuck && "Stuck",
  ].filter((f) => f && !closed(phase));
  const communication =
    resolved && proof.ack
      ? "Customer acknowledged the update"
      : reviewed && row.sent_at
        ? "Customer reply reviewed"
        : draft
          ? stale
            ? "Draft needs rechecking"
            : "Draft ready"
          : waiting
            ? "Waiting for customer"
            : row.answered
              ? "Reply sent"
              : row.sent_at
                ? "Customer replied"
                : "No reply recorded";
  return {
    phase,
    action,
    owner,
    stage,
    flags,
    stale,
    communication:
      (row.blocked_draft
        ? "Draft on hold"
        : unavailable
          ? "Draft unconfirmed"
          : row.inbox_check === "edited"
            ? "Edited in AgentMail"
            : communication) + (owed ? " · update owed" : ""),
    activity: new Date(progress).toISOString(),
    issues,
    prs,
  };
}

const heading = "## Support status";
const divider = "## Original request";
export function descriptionFor(desk, description, assignee) {
  const original =
    description?.startsWith(heading) && description.includes(divider)
      ? description.slice(description.indexOf(divider) + divider.length).trimStart()
      : (description ?? "");
  if (desk.summary_version >= 4) return caseDescription(desk, original);
  const links = [
    ...desk.issues.map((i) => "[" + i.identifier + "](" + i.url + ") · " + i.name),
    ...desk.prs.map(
      (p) => "[PR #" + p.number + "](" + p.url + ") · " + (p.release ? "[Deployed](" + p.release + ")" : p.state),
    ),
  ];
  return [
    heading,
    "**Status**  " + desk.phase,
    "**Next action**  " + desk.action,
    ...(desk.phase === "Needs decision" && !desk.action.includes("decision comment")
      ? [
          "**Where to decide**  Reply under Tech Support’s decision comment below. Engineering approval stays in Control Center.",
        ]
      : []),
    ...(desk.flags.length ? ["**Queues**  " + desk.flags.join(" · ")] : []),
    "**Owner**  " + (desk.owner === "Support" ? assignee || "Support" : desk.owner),
    "**Engineering**  " + desk.stage,
    "**Customer**  " + desk.communication,
    ...links,
    "**Last activity**  " + desk.activity.slice(0, 16).replace("T", " ") + " UTC",
    divider,
    original,
  ].join("\n\n");
}

const renamed = new Set();
export async function prepareBoard(linear, log, apply = false, rollout = false) {
  const data = await linear(`query SupportDesk {
    teams(filter:{key:{eq:"CGS"}}){nodes{id states{nodes{id name}} labels(first:100){nodes{id name}}}}
    customViews(first:100,filter:{team:{key:{eq:"CGS"}},shared:{eq:true}}){nodes{name}}
  }`);
  const team = data.teams.nodes[0];
  if (!team) throw new Error("No CGS team visible");
  // Preserve issue history and shared filters by renaming existing states in place.
  if (rollout) {
    for (const state of team.states.nodes) {
      if (!["Needs decision", "In development", "In testing", "Waiting on client"].includes(state.name)) continue;
      const name = phaseName(state.name);
      if (team.states.nodes.some((n) => n.name.toLowerCase() === name.toLowerCase()) || renamed.has(state.id)) continue;
      renamed.add(state.id);
      try {
        const r = await linear(
          "mutation RenameSupportState($id:String!,$input:WorkflowStateUpdateInput!){workflowStateUpdate(id:$id,input:$input){success}}",
          { id: state.id, input: { name } },
        );
        if (r.workflowStateUpdate.success) state.name = name;
      } catch (e) {
        log("CGS workflow rename " + state.name + ":", e.message);
      }
    }
  }
  const states = nameMap(team.states.nodes),
    labels = nameMap(team.labels.nodes);
  for (const name of ["On hold", "Investigating", "Waiting on client", "No action", "Resolved"]) {
    const actual = team.states.nodes.find((s) => s.name.toLowerCase() === name.toLowerCase());
    if (actual) states.set(name, actual.id);
  }
  const names = team.states.nodes.map((s) => s.name);
  for (const name of ["New", "Needs review", "In progress", "Testing", "Waiting on customer"]) {
    const actual = team.states.nodes.find((s) => s.name.toLowerCase() === name.toLowerCase());
    if (actual) states.set(name, actual.id);
  }
  for (const name of ["Needs decision", "In development", "In testing", "Waiting on client"]) {
    if (!states.has(phaseName(name)) && states.has(name)) states.set(phaseName(name), states.get(name));
  }
  for (const [name, id] of [...states]) {
    if (!states.has(phaseName(name))) states.set(phaseName(name), id);
  }
  for (const name of Object.keys(phases))
    if (!states.has(name) && states.has(phaseName(name))) states.set(name, states.get(phaseName(name)));
  const errors = [];
  for (const [name, color] of Object.entries(phases)) {
    if (states.has(name)) continue;
    if (!apply) {
      errors.push(name);
      continue;
    }
    try {
      const r = await linear(
        "mutation DeskState($input:WorkflowStateCreateInput!){workflowStateCreate(input:$input){workflowState{id}}}",
        { input: { teamId: team.id, name, color, type: "started" } },
      );
      states.set(name, r.workflowStateCreate.workflowState.id);
    } catch (e) {
      errors.push(name);
      log("CGS state:", e.message);
    }
  }
  for (const [name, color] of Object.entries(views)) {
    if (!apply) {
      if (!labels.has(name) || !data.customViews.nodes.some((v) => v.name === name)) errors.push(name);
      continue;
    }
    try {
      if (!labels.has(name)) {
        const r = await linear(
          "mutation DeskLabel($input:IssueLabelCreateInput!){issueLabelCreate(input:$input){issueLabel{id}}}",
          { input: { teamId: team.id, name, color } },
        );
        labels.set(name, r.issueLabelCreate.issueLabel.id);
      }
      if (!data.customViews.nodes.some((v) => v.name === name)) {
        const r = await linear(
          "mutation DeskView($input:CustomViewCreateInput!){customViewCreate(input:$input){success}}",
          {
            input: {
              teamId: team.id,
              name,
              shared: true,
              filterData: { team: { id: { eq: team.id } }, labels: { some: { id: { eq: labels.get(name) } } } },
            },
          },
        );
        if (!r.customViewCreate.success) throw new Error("Could not create " + name);
      }
    } catch (e) {
      errors.push(name);
      log("CGS view:", e.message);
    }
  }
  return { states, labels, errors, names };
}

const fields = "id identifier url updatedAt state {type name} attachments(first:20){nodes{url}}";
export const deskQuery = `query SupportDetails($id:String!){
  issue(id:$id){attachments(first:50){nodes{url}} description assignee{name} state{name} labels(first:100){nodes{id}}
    relations(first:50){nodes{type relatedIssue{${fields}}}}
    inverseRelations(first:50){nodes{type issue{${fields}}}}
  }
}`;
const prPattern = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)\b/;
const refPattern = /^https:\/\/linear\.app\/[^/]+\/issue\/(CGC-\d+)\b/;

export async function reconcileDesk(
  db,
  linear,
  lookup,
  log = console.log,
  { changedIds, quick, health, interrupt = async () => {} } = {},
) {
  const columns =
    "reviewer_state,reviewer_since,task_id,linear_id,identifier,task_updated_at,labels,created_at,desired,kind,status,eng_open,drafted_at,sent_at,answered,awaits_reply,owed,follow_up,links,message_id,desk,state,title,url";
  const query = "support_threads?linear_team=eq.CGS&identifier=not.is.null&select=" + columns;
  const peers = await db(query);
  const rows = peers.filter((r) => !quick || changedIds.has(r.linear_id));
  if (!rows.length) return;
  const board = await prepareBoard(linear, log, false, !!health);
  if (health) health.workflow = board.names;
  if (health) {
    health.missing = board.errors;
    if (!quick) {
      // Check the runner app can read state transitions without changing any ticket.
      const sample = await linear(reviewQuery, { id: rows[0].linear_id, after: null }).catch((err) =>
        log("CGS history:", err.message),
      );
      health.history = !!(sample?.viewer?.id && sample.issue?.history?.nodes);
    }
  }
  const children = await db(
    "tasks?parent_id=in.(" +
      rows.map((r) => r.task_id) +
      ")&select=id,parent_id,kind,status,external_ref,links,updated_at,title,support_approval_required",
  );
  const checks = await db("support_sender_review?task_id=in.(" + rows.map((r) => r.task_id) + ")");
  const policy = new Map(checks.map((c) => [c.task_id, c]));
  const real = rows.some((r) => r.title && r.message_id);
  const cases = real ? await db("cgs_cases?select=*") : [];
  const mail = real
    ? await db("cgs_mail?reported=is.false&select=root,prompt_id,claimed_at,cgs_discussions!inner(task_id,message_id)")
    : [];
  const senders = real
    ? await db(
        "email_messages?task_id=in.(" + rows.map((r) => r.task_id) + ")&select=task_id,message_id,from_address,trusted",
      )
    : [];
  const prs = new Map();
  for (const row of rows) {
    try {
      const tasks = children.filter((c) => c.parent_id === row.task_id && c.status !== "cancelled");
      if (
        !changedIds?.has(row.linear_id) &&
        closed(row.desired) &&
        closed(row.state) &&
        !row.eng_open &&
        (!row.drafted_at || row.status === "done") &&
        !tasks.some((t) => t.status !== "done") &&
        (!row.desk || closed(row.desk.phase))
      )
        continue;
      const { issue } = await linear(deskQuery, { id: row.linear_id });
      const decision = await readReview(db, linear, row, issue, interrupt);
      if (decision === "retry") continue;
      if (decision === "applied" || decision === "stale") {
        const [fresh] = await db(query + "&task_id=eq." + row.task_id);
        if (!fresh) continue;
        Object.assign(row, fresh);
      }
      const related = [...issue.relations.nodes, ...issue.inverseRelations.nodes]
        .filter((r) => ["related", "blocks"].includes(r.type))
        .map((r) => r.relatedIssue ?? r.issue)
        .filter((i) => i?.identifier.startsWith("CGC-"));
      const links = [row, ...tasks].flatMap((t) => t.links ?? []).map((l) => l.url ?? "");
      const refs = new Set(
        [
          ...tasks.map(
            (c) => c.external_ref?.source === "linear" && !c.external_ref.pending && c.external_ref.linear_id,
          ),
          ...links.map((u) => refPattern.exec(u)?.[1]),
        ].filter(Boolean),
      );
      for (const id of refs) {
        if (related.some((i) => i.id === id || i.identifier === id)) continue;
        const result = await linear("query DeskWork($id:String!){issue(id:$id){" + fields + "}}", { id });
        if (result.issue?.identifier.startsWith("CGC-")) related.push(result.issue);
      }
      const unique = [...new Map(related.map((i) => [i.id, i])).values()];
      const issues = unique.map((i) => ({
        identifier: i.identifier,
        url: i.url,
        state: i.state.type,
        name: i.state.name,
        updated_at: i.updatedAt,
      }));
      const matches = [
        ...links,
        ...(cases.find((c) => c.task_id === row.task_id && c.message_id === row.message_id)?.facts?.prs ?? []),
        ...(issue.attachments?.nodes ?? []).map((a) => a.url),
        ...unique.flatMap((i) => i.attachments.nodes.map((a) => a.url)),
      ]
        .map((u) => prPattern.exec(u))
        .filter(Boolean);
      const pulls = [];
      for (const [url, repo, number] of matches) {
        if (pulls.some((p) => p.url === url)) continue;
        if (!prs.has(url))
          prs.set(
            url,
            await lookup(
              { url, repo, number },
              row.desk?.prs?.find((p) => p.url === url),
            ).catch(() => ({ state: "unknown" })),
          );
        pulls.push({ url, number, ...prs.get(url) });
      }
      if (row.drafted_at) {
        const [draft] = await db(
          "email_drafts?task_id=eq." + row.task_id + "&status=eq.draft&select=awaits_reply,inbox_check",
        );
        row.draft_question = draft?.awaits_reply;
        row.inbox_check = draft?.inbox_check;
      }
      Object.assign(row, policy.get(row.task_id));
      row.resolution = await resolutionEvidence(db, row, pulls);
      let desk = reviewerDesk(row, assessment(row, tasks, issues, pulls));
      if (decision === "unverified" && !row.reviewer_state) {
        desk.phase = "Needs decision";
        desk.action = "Cannot investigate until an approved sender emails a verified request";
        desk.flags = ["Needs action"];
      }
      if (desk.phase === "Resolved" && row.status === "ready" && row.kind === "human" && row.resolution.verified) {
        if (!(await finishSupport(db, row, pulls[0].release))) continue;
      }
      const originalPhase = desk.phase;
      if (row.title && row.message_id) {
        const context = cases.find((c) => c.task_id === row.task_id && c.message_id === row.message_id);
        const source = senders.find((m) => m.task_id === row.task_id && m.message_id === row.message_id);
        row.sourceEmail = source?.from_address;
        row.trusted = source?.trusted;
        if (!context)
          await db("cgs_cases?on_conflict=task_id", {
            method: "POST",
            prefer: "resolution=merge-duplicates,return=minimal",
            body: {
              task_id: row.task_id,
              message_id: row.message_id,
              facts: {},
              brief: null,
              checked_at: null,
              request_at: new Date().toISOString(),
            },
          });
        else if (
          !context.request_at &&
          context.checked_at &&
          Date.parse(context.checked_at) < Date.parse(desk.activity)
        )
          await db("cgs_cases?task_id=eq." + row.task_id, {
            method: "PATCH",
            body: { request_at: new Date().toISOString() },
          });
        desk = sharedDesk(
          row,
          desk,
          tasks,
          context,
          peers,
          mail.find(
            (m) => m.cgs_discussions.task_id === row.task_id && m.cgs_discussions.message_id === row.message_id,
          ),
        );
      }
      const target = board.states.get(desk.phase) ?? board.states.get(originalPhase);
      const state = [...board.states].find(([, id]) => id === target)?.[0] ?? issue.state.name;
      desk.setup_pending = board.errors;
      desk.summary_version ??= 3;
      desk.assignee = issue.assignee?.name ?? null;
      const current = new Set(issue.labels.nodes.map((l) => l.id));
      const input = {};
      for (const name of Object.keys(views)) {
        const id = board.labels.get(name);
        if (!id || current.has(id) === desk.flags.includes(name)) continue;
        (input[current.has(id) ? "removedLabelIds" : "addedLabelIds"] ??= []).push(id);
      }
      if (issue.state.name.toLowerCase() !== state.toLowerCase() && board.states.has(state)) {
        // GitHub checks may have taken a while. Never overwrite a newer selection.
        const check = await linear("query SupportCurrent($id:String!){issue(id:$id){state{name}}}", {
          id: row.linear_id,
        });
        if (check.issue.state.name !== issue.state.name) continue;
        input.stateId = board.states.get(state);
      }
      const changed = !isDeepStrictEqual(desk, row.desk);
      const description = descriptionFor(desk, issue.description, desk.assignee);
      if ((changed || !issue.description?.startsWith("## Support status")) && description !== issue.description)
        input.description = description;
      if (Object.keys(input).length) {
        const r = await linear(
          "mutation DeskUpdate($id:String!,$input:IssueUpdateInput!){issueUpdate(id:$id,input:$input){success}}",
          { id: row.linear_id, input },
        );
        if (!r.issueUpdate.success) throw new Error("Issue update declined");
      }
      if (changed || row.state !== state || Object.keys(input).length) {
        await db("support_tickets?task_id=eq." + row.task_id, {
          method: "PATCH",
          body: { desk, state, synced_at: new Date().toISOString() },
        });
        const alert =
          desk.phase === "Testing" ||
          desk.stage.startsWith("Merged to staging") ||
          desk.flags.includes("Stuck") ||
          (desk.phase === "Needs decision" && desk.action.startsWith("Verify production"));
        if (
          alert &&
          row.desk &&
          (desk.action !== row.desk.action ||
            desk.phase !== row.desk.phase ||
            (!row.desk.flags.includes("Stuck") && desk.flags.includes("Stuck")))
        ) {
          await db("notifications", {
            method: "POST",
            body: { task_id: row.task_id, kind: "handoff", body: "Support action · " + desk.action },
          });
        }
      }
    } catch (e) {
      log("CGS reconciliation " + row.identifier + ":", e.message);
    }
  }
}
