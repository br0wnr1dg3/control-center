import { reviewPhase, waitingPhase } from "./support-summary.mjs";
import { releaseSupportDraft, canReviewSupportDraft } from "./send-email.mjs";
import { executePlan, proposalText } from "./support-webinars.mjs";
import { createHash } from "node:crypto";

// Use the same Linear identifier on retries, including a crash after a successful POST.
function idFor(...keys) {
  const hex = createHash("sha256").update(JSON.stringify(keys)).digest("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), "4" + hex.slice(13, 16), "8" + hex.slice(17, 20), hex.slice(20, 32)].join(
    "-",
  );
}

const commands = new Map([
  ["investigate", "Investigating"],
  ["on hold", "On hold"],
  ["no action", "No action"],
  ["waiting on client", "Waiting on client"],
  ["resolved", "Resolved"],
]);
export function parseDecision(body) {
  const match = /^(investigate|no action|on hold|waiting on client|resolved)(?:[.!]?|[.:]\s+([\s\S]+))$/i.exec(
    body.trim(),
  );
  if (!match) return;
  const state = commands.get(match[1].toLowerCase());
  const detail = match[2]?.trim() || "";
  if (detail && (state !== "Investigating" || detail.length > 2000)) return;
  return { state, detail };
}

// Keep quoted text inert in Markdown. Never forward a full agent log, draft,
// attachment, link, token or email signature into a decision thread.
function plain(text, limit = 260) {
  const clean = (text ?? "")
    .replace(/(?:https?:\/\/|www\.)\S+|\S+@\S+|\S{45,}/gi, "…")
    .replace(/[*_`<>@#\[\]\\]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > limit ? clean.slice(0, limit - 1) + "…" : clean;
}

function request(row) {
  const text = (row.description ?? "").split("**Email**")[1]?.split("\n---")[0] || "";
  const lines = text
    .split("\n")
    .filter((l) => l.startsWith(">"))
    .map((l) => l.slice(1).trim())
    .filter((l) => l.length > 14 && !/^(hi |hello |hey |from:|sent:|subject:|\[|https?:)/i.test(l));
  const ask = lines.find((l) => /\?|please|could you|can you/i.test(l)) ?? lines[0];
  if (/regenerat/i.test(ask) && /resum[eé]|résumé/i.test(ask) && /job descriptions?/i.test(ask)) {
    return [
      "Should I investigate why the generated résumé is missing job descriptions?",
      "The requester says the original résumé includes them and asks for a new copy.",
      "Compare the original and generated résumés, check whether a LinkedIn import affected the result, and report whether regeneration would help. Regeneration requires a separate decision.",
    ];
  }
  return [
    "Should I investigate this request?",
    ask ? "The requester wrote “" + plain(ask) + "”" : plain(row.title),
    "Check the request against the available records, report what I find and prepare a reply for review if possible.",
  ];
}

export function decisionMessage(row, tasks = []) {
  const desk = row.desk;
  const action = desk.action;
  if (desk.summary_version >= 4) {
    const choices =
      desk.engineering?.length && !desk.restriction
        ? desk.engineering
            .map(
              (e) =>
                "Chris can reply `Approve " +
                e.ticket +
                "` to queue this work or `Decline " +
                e.ticket +
                "` to cancel the proposed task.",
            )
            .join("\n")
        : desk.restriction
          ? desk.restriction
          : "Ask a question, tell me what changed, or reply `Draft an email` with the details. I’ll show the recipients and text before sending.";
    return [
      "**Tech Support · " + desk.owner + "**",
      action,
      choices,
      "Reply in this thread. Status changes alone never approve work or email.",
    ]
      .filter((x, i, a) => a.indexOf(x) === i)
      .join("\n\n");
  }
  let question = "What should happen next?",
    context = plain(row.title),
    recommendation = action;
  let choices = ["Investigate", "On hold", "No action"];
  const blocked = !row.sender_verified || row.blocked_draft;
  if (blocked) {
    question = row.blocked_draft
      ? "Is the draft addressed to an approved requester?"
      : "Can the requester send a verified email?";
    recommendation =
      "Check the sender and recipients in AgentMail. Keep this on hold until an approved sender writes in, or file it if another ticket covers it.";
    choices = ["On hold", "No action"];
  } else if (row.status === "new") {
    [question, context, recommendation] = request(row);
    const score = row.description?.split("**Email**")[0].match(/probably a \w+ \((\d+%)\)/)?.[1];
    context += score
      ? " The inbox classifier was only " + score + " confident about the request type."
      : " The inbox flagged it for human review.";
  } else if (action.startsWith("Review engineering")) {
    question = "Should Chris approve the proposed app change?";
    const child = tasks.find((t) => t.status === "new");
    context = child ? plain(child.title) : context;
    recommendation =
      "Chris should review the engineering task in Control Center and move it to Ready only if approved. A Linear reply cannot authorise this change.";
    choices = ["On hold", "Investigate"];
  } else if (/missing draft|Verify draft/.test(action)) {
    question = "Did the customer already receive a reply?";
    recommendation =
      "Check Sent in AgentMail first. If the final answer went out and all work is complete, choose Resolved. Otherwise investigate before drafting again.";
    choices = ["Resolved", "Investigate", "On hold"];
  } else if (/manual work/.test(action)) {
    question = "Has the remaining manual work been completed?";
    const pending = tasks.filter((t) => t.kind === "human" && !["done", "cancelled"].includes(t.status));
    if (pending.length) context = pending.map((t) => plain(t.title, 145)).join(" · ");
    recommendation =
      "Confirm the work with its owner and check Sent for any promised reply. Mark the separate task complete in Control Center before resolving this case.";
    choices = ["Resolved", "Investigate", "On hold"];
  } else if (row.question) {
    question = plain(row.question);
    recommendation =
      "Reply with Investigate followed by a period and the details needed to continue the read-only check.";
  } else if (desk.prs?.length || row.sent_at) {
    question = "Is the customer’s issue resolved?";
    recommendation = action + ". Confirm the outcome and check the latest email before closing.";
    choices = ["Investigate", "Waiting on client", "Resolved", "On hold"];
  }
  const progress =
    row.status === "new" && !row.sent_at && !row.drafted_at
      ? "No investigation has started. No email has been sent."
      : [desk.stage, desk.communication].join(" · ");
  return [
    "**Tech Support · Decision needed**",
    "**" + question + "**",
    context,
    "**So far**  " + progress,
    "**Recommended next step**  " + recommendation,
    "**Chris or Waqqas** — click Reply on this comment with a choice or ask a question in your own words.",
    choices.map((s) => "`" + s + "`").join("  ·  "),
    row.status === "new" && !blocked
      ? "Investigate starts a read-only check and prepares a draft if possible. On hold pauses the case. No action files it without a reply."
      : "",
    choices.includes("Investigate") ? "For extra instructions, try `Investigate. Check similar cases too.`" : "",
    !blocked ? "To prepare an email for approval, reply ‘Draft an email’ with the details." : "",
    "These choices never send email, change client data or approve engineering. Live changes require a separate, specific approval request.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

const create = `mutation SupportPost($input:CommentCreateInput!){
  commentCreate(input:$input){success comment{id createdAt}}
}`;
async function post(linear, issueId, id, body, parentId) {
  try {
    const { commentCreate: r } = await linear(create, {
      input: { id, issueId, body, ...(parentId ? { parentId } : {}) },
    });
    if (!r.success || r.comment?.id !== id) throw Error("Comment not confirmed");
    return r.comment;
  } catch (err) {
    const existing = await linear(
      "query ExistingPost($id:String!){comment(id:$id){id createdAt issue{id} parent{id}}}",
      { id },
    ).catch(() => null);
    if (existing?.comment?.issue?.id !== issueId || existing.comment.parent?.id !== parentId) throw err;
    return existing.comment;
  }
}

const replies = `query SupportReplies($id:String!,$after:String){
  viewer{id}
  comment(id:$id){issue{id state{name}} children(first:25,after:$after){
    nodes{id body createdAt editedAt user{id email active} externalUser{id}}
    pageInfo{hasNextPage endCursor}
  }}
}`;

export function interpretReply(body, offered) {
  const text = body.trim();
  const explicit = parseDecision(text);
  if (explicit) return explicit;
  const work = /^(approve|decline) (CGC-\d+)$/i.exec(text);
  if (work) return { intent: "engineering", ticket: work[2].toUpperCase(), decision: work[1].toLowerCase() };
  if (/^approve$/i.test(text)) return { intent: "approve" };
  const ask = text.replace(/^(?:(?:can|could|would|will) you |please )+/i, "");
  if (
    text.length <= 1500 &&
    /^(?:(?:send|draft|write|prepare|compose) (?:an? |the |them |another |a new )?(?:confirmation |follow[- ]?up )?(?:e-?mail|reply|response|draft|confirmation|update)\b|email (?:them|the customer|to confirm)\b|reply (?:to|with|and)\b)/i.test(
      ask,
    )
  )
    return { state: "Investigating", detail: text, mail: true };
  if (
    offered &&
    /^(update|replace|swap|change) (?:the |these )?(?:five |5 )?(?:webinar )?(?:links|urls)(?: in (?:the )?(?:database|db))?[?.!]?$/i.test(
      ask,
    )
  )
    return { intent: "request" };
  if (
    text.length <= 2000 &&
    /^(?:check|investigate|verify|look into|find out|confirm whether|why|what|when|how|where|is there|did we)\b/i.test(
      ask,
    )
  )
    return { state: "Investigating", detail: text };
  return { intent: "clarify" };
}
export async function latestDecision(linear, row, thread, reviewers, proposal, mail) {
  const history = [];

  let after = null,
    latest = null;
  do {
    const { viewer, comment } = await linear(replies, { id: thread.root, after });
    if (comment.issue.id !== row.linear_id || comment.issue.state.name !== row.state) return;
    for (const c of comment.children.nodes) {
      const email = c.user?.email?.toLowerCase();
      if (!c.user?.active || c.externalUser || c.user.id === viewer.id || c.editedAt || !reviewers.has(email)) continue;
      history.push(c);
      const at = Date.parse(c.createdAt);
      if (
        !(
          at >
          Math.max(Date.parse(thread.opened_at), Date.parse(row.reviewer_since), Date.parse(thread.decided_at) || 0)
        )
      )
        continue;
      const cmd = interpretReply(c.body, proposal && !proposal.approval_id);
      if (cmd.state === "Investigating" && !parseDecision(c.body) && waitingPhase(row.state)) {
        delete cmd.state;
        cmd.intent = "clarify";
      }
      if (at <= Date.parse(thread.conversational_since) && !parseDecision(c.body) && cmd.intent !== "request") continue;
      if (cmd && (!latest || latest.at < at)) latest = { ...cmd, at, email, id: c.id, date: c.createdAt };
    }
    after = comment.children.pageInfo.hasNextPage ? comment.children.pageInfo.endCursor : null;
  } while (after);
  if (latest?.intent === "approve" && proposal?.prompt_id) {
    const previous = history
      .filter((c) => c.id !== latest.id)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
    latest.valid =
      !!previous &&
      previous.id === proposal.request_id &&
      interpretReply(previous.body, true).intent === "request" &&
      Date.parse(previous.createdAt) < Date.parse(proposal.prompted_at) &&
      latest.at > Date.parse(proposal.prompted_at);
  }
  if (latest?.intent === "approve" && mail?.prompt_id) {
    const prior = history
      .filter((c) => c.id !== latest.id)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
    latest.mailValid =
      !!prior &&
      (mail.request_id ? prior.id === mail.request_id : Date.parse(prior.createdAt) === Date.parse(mail.request_at)) &&
      interpretReply(prior.body, false).mail === true &&
      Date.parse(prior.createdAt) < Date.parse(mail.prompted_at) &&
      latest.at > Date.parse(mail.prompted_at);
  }
  if (latest && row.desk?.summary_version >= 4) {
    const raw = history.find((c) => c.id === latest.id).body.trim();
    if (!parseDecision(raw) && !["approve", "request", "engineering"].includes(latest.intent) && !latest.mail) {
      latest.question = raw.slice(0, 2000);
      latest.history = history
        .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
        .slice(-10)
        .map((c) => plain(c.body, 450));
    }
  }
  return latest;
}

const receipts = {
  Investigating:
    "**Investigation queued** · I’ll check the request read-only and report back here. Any draft needs human review.",
  "On hold": "**On hold** · New replies will be recorded. Reply `Investigate` to resume.",
  "Waiting on client": "**Waiting on client** · A verified reply will resume the investigation.",
  Resolved: "**Resolved** · Support case closed. Linked work and drafts are unchanged.",
  "No action": "**Filed** · No further support action. No email sent.",
};

async function patch(db, thread, fields) {
  await db("cgs_discussions?root=eq." + thread.root + (thread.reply_id ? "&reply_id=eq." + thread.reply_id : ""), {
    method: "PATCH",
    body: fields,
    prefer: "return=minimal",
  });
  Object.assign(thread, fields);
}

async function reportBack(db, linear, row, thread, mail = false) {
  if (!thread.reply_id) return;
  if (!thread.acknowledged) {
    await post(
      linear,
      row.linear_id,
      idFor("ack", thread.reply_id),
      mail
        ? "**Email requested** · I’ll check the latest work and prepare a draft for approval here. Nothing has been sent."
        : receipts[thread.command],
      thread.root,
    );
    await patch(db, thread, { acknowledged: true });
  }
  if (
    thread.reported ||
    thread.command !== "Investigating" ||
    row.reviewer_state === "Investigating" ||
    Date.parse(row.reviewer_since) > Date.parse(thread.decided_at)
  )
    return;
  const [note] = await db(
    "task_comments?task_id=eq." +
      row.task_id +
      "&author=in.(claude,agent)&for_agent=is.false&created_at=gte." +
      encodeURIComponent(thread.decided_at) +
      "&body=ilike.Support%20summary%3A*&select=body&order=created_at.desc&limit=1",
  );
  const summary = note?.body?.replace(/^Support summary:\s*/i, "").split(/\n\s*\n/)[0];
  const finding = summary && !/password|secret|token|credential|api key/i.test(summary) ? plain(summary, 500) : "";
  const next = mail
    ? "Wait for the email preview here before approving."
    : row.drafted_at
      ? "Review the draft and recipients in AgentMail."
      : row.question
        ? plain(row.question)
        : row.desk?.manual
          ? "Review the findings in Control Center."
          : row.desk.action;
  await post(
    linear,
    row.linear_id,
    idFor("result", thread.reply_id),
    [
      "**Investigation update**",
      finding ||
        "The investigation was handed back without a shareable summary. Check CC-" + row.task_id + " for details.",
      "**Next step**  " + next,
    ].join("\n\n"),
    thread.root,
  );
  await patch(db, thread, { reported: true });
}

async function reportChange(db, linear, row, p) {
  if (!p?.approval_id || p.reported) return;
  if (!p.outcome && Date.now() - Date.parse(p.claimed_at) < 120000) return;
  const message =
    p.outcome === "verified"
      ? "**Updated and verified** · All five replacement links are saved in production. After a minute, play all five on the client Webinars page, complete the manual check in Control Center and review the draft. No email sent."
      : "**Manual check needed** · I couldn’t confirm the database update. Check all five links in CareerSuite before retrying or replying. I won’t retry automatically.";
  await post(linear, row.linear_id, idFor("change", p.approval_id), message, p.root);
  await db("cgs_proposals?root=eq." + p.root, { method: "PATCH", body: { reported: true } });
}

export async function respond(db, linear, row, thread, p, cmd, execute = executePlan) {
  const eligible =
    p?.plan.type === "webinars" &&
    !p.approval_id &&
    reviewPhase(row.state) &&
    !row.reviewer_state &&
    row.sender_verified &&
    !row.blocked_draft;
  if (eligible && cmd.intent === "request") {
    const prompt = await post(linear, row.linear_id, idFor("proposal", cmd.id), proposalText(p.plan), thread.root);
    await db("cgs_proposals?root=eq." + thread.root + "&approval_id=is.null", {
      method: "PATCH",
      body: { request_id: cmd.id, prompt_id: prompt.id, prompted_at: prompt.createdAt },
    });
    await patch(db, thread, { opened_at: prompt.createdAt });
    return;
  }
  if (eligible && cmd.intent === "approve" && cmd.valid) {
    const { comment } = await linear(
      "query ApprovalPrompt($id:String!){comment(id:$id){body editedAt parent{id} issue{id}}}",
      { id: p.prompt_id },
    );
    if (
      comment?.parent?.id === thread.root &&
      comment.issue.id === row.linear_id &&
      !comment.editedAt &&
      comment.body.replace(/\s+/g, " ").trim() === proposalText(p.plan).replace(/\s+/g, " ") &&
      (await db("rpc/claim_cgs_proposal", {
        method: "POST",
        body: {
          p_root: thread.root,
          p_issue: row.linear_id,
          p_reply: cmd.id,
          p_prompt: p.prompt_id,
          p_at: cmd.date,
          p_email: cmd.email,
          p_plan: p.plan,
        },
      }))
    ) {
      let outcome = "uncertain";
      try {
        await execute(p.plan);
        outcome = "verified";
      } catch {
        /* Never log Fly arguments or database errors. */
      }
      await db("cgs_proposals?root=eq." + thread.root, { method: "PATCH", body: { outcome } });
      await reportChange(db, linear, row, { ...p, outcome, approval_id: cmd.id });
      return;
    }
  }
  const hint = waitingPhase(row.state)
    ? "This case is paused. Reply `Investigate` to resume."
    : eligible
      ? "Ask me to ‘update the links’ for a new approval request."
      : row.desk.action.startsWith("Review engineering")
        ? "Chris must approve engineering in Control Center."
        : "Live changes need a separately reviewed plan. Use Control Center for manual work.";
  const message =
    (cmd.intent === "approve"
      ? "**Approval didn’t apply.** Only Chris can approve a current, specific proposal."
      : "**I need more detail.**") +
    " I haven’t started anything from this reply. " +
    hint +
    " For a read-only check, tell me what to investigate, for example ‘Can you check whether this is live?’ Or reply `On hold` or `No action`.";
  await post(linear, row.linear_id, idFor("clarify", cmd.id), message, thread.root);
  await patch(db, thread, { opened_at: cmd.date });
}

export function mailPreview(s) {
  const addresses = [s.recipient, ...s.cc];
  if (
    !addresses.every((a) => /^[a-z0-9._+-]+@[a-z0-9.-]+$/i.test(a)) ||
    !s.subject ||
    s.body.length > 3500 ||
    /[`\u0000-\u0008\u202a-\u202e\u2066-\u2069]|password|secret key|access token|private key/i.test(
      s.body + s.subject + s.inbox,
    )
  )
    return;
  return [
    "**Send this email?**",
    "```\nFrom: " +
      s.inbox +
      "\nTo: " +
      s.recipient +
      (s.cc.length ? "\nCc: " + s.cc.join(", ") : "") +
      "\nSubject: " +
      s.subject +
      "\n\n" +
      s.body +
      "\n```",
    "Chris, reply **Approve** within 24 hours to send this exact draft. To change it, reply ‘Draft an email’ with your instructions. No email has been sent.",
  ].join("\n\n");
}

async function emailReview(db, linear, row, thread, m, cmd) {
  const save = (fields) => db("cgs_mail?id=eq." + m.id, { method: "PATCH", body: fields });
  const say = (key, text) => post(linear, row.linear_id, idFor(key, m.id), text, thread.root);
  const finish = async (text) => {
    await say("mail-result", text);
    await save({ reported: true });
  };
  if (m.claimed_at) {
    if ((!m.result || m.result === "sending") && Date.now() - Date.parse(m.claimed_at) < 120000) return true;
    await finish(
      m.result === "sent"
        ? "**Email sent** · AgentMail confirmed the send. Check any remaining manual work, including playback for webinar changes. Choose Resolved once those checks are complete."
        : m.result === "blocked"
          ? "**Email not sent** · I couldn’t verify the live draft with the runner’s AgentMail key. Review the draft in AgentMail."
          : "**Send unconfirmed** · Check Sent in AgentMail before taking any further action. I won’t retry automatically.",
    );
    return true;
  }
  if (cmd && (cmd.intent !== "approve" || !m.prompt_id)) {
    await save({ reported: true, problem: "Superseded by another reply" });
    return false;
  }
  const invalid =
    m.problem ||
    !row.sender_verified ||
    row.blocked_draft ||
    Date.parse(row.reviewer_since) > Date.parse(m.request_at) ||
    Date.parse(thread.decided_at) > Date.parse(m.request_at) ||
    (m.prompt_id &&
      (Date.parse(m.prompted_at) !== Date.parse(thread.opened_at) ||
        Date.now() - Date.parse(m.prompted_at) > 86400000));
  const stop = async () => {
    await finish(
      "**Email not sent** · I couldn’t verify a current draft and approval. Check Sent and the draft in AgentMail. Reply ‘Draft an email’ with instructions for a new review.",
    );
    if (cmd) await patch(db, thread, { opened_at: cmd.date });
    return true;
  };
  if (invalid) return stop();
  if (m.refresh) {
    if (Date.now() - Date.parse(cmd?.date ?? m.request_at) > 3600000) return stop();
    return true;
  }
  const preview = m.snapshot && mailPreview(m.snapshot);
  if (!preview) return stop();
  if (!m.prompt_id) {
    if (!(await canReviewSupportDraft(m.snapshot).catch(() => false))) {
      await finish(
        preview.split("Chris, reply **Approve**")[0] +
          "**Manual send required** · The runner can’t verify this draft using its AgentMail key. Check the recipients and send from AgentMail. No email has been sent.",
      );
      await save({ problem: "Runner could not read draft" });
      return true;
    }
    const prompt = await say("mail-preview", preview);
    await patch(db, thread, { opened_at: prompt.createdAt, prompt_key: row.desk.action });
    await save({ prompt_id: prompt.id, prompted_at: prompt.createdAt });
    return true;
  }
  if (!cmd) return true;
  if (!cmd.mailValid) return stop();
  if (Date.parse(m.checked_at) <= cmd.at) {
    await save({ refresh: true });
    return true;
  }
  const { comment } = await linear(
    "query MailPrompt($id:String!){comment(id:$id){body editedAt parent{id} issue{id}}}",
    { id: m.prompt_id },
  );
  if (
    comment?.parent?.id !== thread.root ||
    comment.issue.id !== row.linear_id ||
    comment.editedAt ||
    comment.body.trim() !== preview.trim()
  )
    return stop();
  const claimed = await db("rpc/claim_cgs_mail", {
    method: "POST",
    body: {
      p_id: m.id,
      p_issue: row.linear_id,
      p_prompt: m.prompt_id,
      p_reply: cmd.id,
      p_at: cmd.date,
      p_email: cmd.email,
      p_snapshot: m.snapshot,
    },
  });
  if (!claimed) return stop();
  const result = await releaseSupportDraft(db, m.id, cmd.id).catch(() => "uncertain");
  await save({ result });
  return emailReview(db, linear, row, thread, { ...m, claimed_at: new Date().toISOString(), result }, null);
}

export async function syncConversations(db, linear, changed, interrupt, log) {
  const rows = await db(
    "support_threads?linear_team=eq.CGS&identifier=not.is.null&select=task_id,linear_id,identifier,message_id,team_id,linear_assignee,state,reviewer_state,reviewer_since,kind,status,title,desk,sent_at,drafted_at&order=task_id.desc",
  );
  if (!rows.length) return 0;
  const threads = await db("cgs_discussions?select=*");
  const proposals = await db("cgs_proposals?reported=is.false");
  const reviews = await db("cgs_mail?reported=is.false&order=request_at.desc");
  const teams = await db("teams?linear_teams=cs.{CGC}&select=id,linear_approvers");
  // A new message or closed ticket must not hide the result of a prior approval.
  for (const p of proposals.filter((p) => p.approval_id)) {
    const thread = threads.find((t) => t.root === p.root);
    const row = rows.find((r) => r.task_id === thread?.task_id);
    if (row)
      await reportChange(db, linear, row, p).catch((e) =>
        log("CGS approval report " + row.identifier + ":", e.message),
      );
  }
  for (const m of reviews.filter((m) => m.claimed_at)) {
    const t = threads.find((t) => t.root === m.root);
    const r = rows.find((r) => r.task_id === t?.task_id);
    if (r) await emailReview(db, linear, r, t, m, null).catch(() => log("CGS mail receipt failed"));
  }
  const active = rows.filter(
    (r) =>
      r.desk &&
      (reviewPhase(r.state) ||
        threads.some(
          (t) =>
            t.task_id === r.task_id &&
            t.message_id === r.message_id &&
            (!["Resolved", "No action"].includes(r.state) || (t.reply_id && (!t.acknowledged || !t.reported))),
        )),
  );
  if (!active.length) return 0;
  const ids = active.map((r) => r.task_id).join(",");
  const checks = await db("support_sender_review?task_id=in.(" + ids + ")");
  const tasks = await db(
    "tasks?or=(id.in.(" +
      ids +
      "),parent_id.in.(" +
      ids +
      "))&select=id,parent_id,question,title,status,kind,external_ref,updated_at",
  );
  let checked = 0;
  for (const row of active) {
    try {
      const thread = threads.find((t) => t.task_id === row.task_id && t.message_id === row.message_id);
      const proposal = proposals.find((p) => p.root === thread?.root);

      if (thread)
        await reportBack(
          db,
          linear,
          row,
          thread,
          reviews.some((m) => m.root === thread.root && m.request_id === thread.reply_id),
        );
      if (changed.has(row.linear_id) || ["Resolved", "No action"].includes(row.state)) continue;
      Object.assign(
        row,
        checks.find((c) => c.task_id === row.task_id),
      );
      row.question = tasks.find((t) => t.id === row.task_id)?.question;
      if (!thread && row.status === "new" && row.sender_verified) {
        const [source] = await db("tasks?id=eq." + row.task_id + "&select=description");
        row.description = source?.description;
      }
      const children = tasks.filter((t) => t.parent_id === row.task_id);
      if (!thread) {
        if (
          (!reviewPhase(row.state) && row.desk.summary_version !== 4) ||
          (row.desk.summary_version !== 4 && (row.desk.phase !== row.state || row.reviewer_state)) ||
          !row.message_id
        )
          continue;
        const root = idFor("decision", row.linear_id, row.message_id);
        const posted = await post(linear, row.linear_id, root, decisionMessage(row, children));
        await db("cgs_discussions?on_conflict=root", {
          method: "POST",
          prefer: "resolution=ignore-duplicates,return=minimal",
          body: {
            root,
            task_id: row.task_id,
            message_id: row.message_id,
            opened_at: posted.createdAt,
            prompt_key: row.desk.action,
          },
        });
        changed.add(row.linear_id);
        continue;
      }
      const reviewers = new Set(
        [row.linear_assignee, ...(teams.find((t) => t.id === row.team_id)?.linear_approvers ?? [])]
          .filter(Boolean)
          .map((s) => s.toLowerCase().trim()),
      );
      const mail = reviews.find((m) => m.root === thread.root && !m.claimed_at);
      const cmd = await latestDecision(linear, row, thread, reviewers, proposal, mail);
      if (cmd === undefined) continue;
      if (mail && (await emailReview(db, linear, row, thread, mail, cmd))) {
        if (cmd || (!mail.prompt_id && !mail.refresh)) changed.add(row.linear_id);
        checked++;
        continue;
      }
      checked++;
      if (
        !cmd &&
        (row.status !== "new" || row.desk.summary_version === 4) &&
        reviewPhase(row.state) &&
        row.desk.action !== thread.prompt_key &&
        (!row.reviewer_state || row.reviewer_state === "Needs review")
      ) {
        const key = idFor("follow", thread.root, thread.prompt_key, row.desk.action, thread.reply_id);
        const posted = await post(linear, row.linear_id, key, decisionMessage(row, children), thread.root);
        await patch(db, thread, { opened_at: posted.createdAt, prompt_key: row.desk.action });
      }
      if (!cmd) continue;
      if (cmd.intent === "engineering") {
        const offer = row.desk.engineering?.find((e) => e.ticket === cmd.ticket);
        const work = children.find((t) => t.external_ref?.id === cmd.ticket);
        let outcome = "blocked";
        if (offer && work && offer.version === work.updated_at && thread.prompt_key === row.desk.action) {
          const { issue } = await linear("query WorkState($id:String!){issue(id:$id){identifier state{type}}}", {
            id: work.external_ref.linear_id,
          });
          if (issue?.identifier === cmd.ticket && ["backlog", "unstarted", "triage"].includes(issue.state.type)) {
            outcome = await db("rpc/decide_cgs_work", {
              method: "POST",
              body: {
                p_root: thread.root,
                p_issue: row.linear_id,
                p_reply: cmd.id,
                p_at: cmd.date,
                p_email: cmd.email,
                p_work: work.id,
                p_ticket: cmd.ticket,
                p_version: offer.version,
                p_decision: cmd.decision,
              },
            });
          }
        }
        const reply =
          outcome === "approve"
            ? "Approved and queued. I’ll track the engineering ticket here."
            : outcome === "decline"
              ? "Proposed task cancelled. Check the draft before replying."
              : "No change. Chris must approve the current proposal by ticket number. Check for newer work or a paused case.";
        await post(linear, row.linear_id, idFor("eng", cmd.id), "**" + cmd.ticket + "** · " + reply, thread.root);
        await patch(db, thread, { opened_at: cmd.date });
        changed.add(row.linear_id);
        continue;
      }
      if (cmd.question) {
        const [job] = await db("cgs_questions?reply=eq." + cmd.id + "&select=answer,created_at");
        if (!job) {
          await db("cgs_questions?on_conflict=reply", {
            method: "POST",
            prefer: "resolution=ignore-duplicates,return=minimal",
            body: { reply: cmd.id, root: thread.root, question: cmd.question, history: cmd.history },
          });
          continue;
        }
        if (!job.answer && Date.now() - Date.parse(job.created_at) < 180000) continue;
        const route = job.answer?.route;
        const allowed = !waitingPhase(row.state) && row.sender_verified && !row.blocked_draft;
        if (
          allowed &&
          (route === "draft" || route === "check") &&
          !["Testing", "In progress"].includes(row.reviewer_state)
        ) {
          cmd.intent = undefined;
          cmd.state = "Investigating";
          cmd.mail = route === "draft";
          cmd.detail = cmd.question;
        } else {
          const message = job.answer?.response || "I couldn’t verify that. Reply `Investigate` for a fresh check.";
          const note = ["check", "draft"].includes(route)
            ? " I haven’t started work. " + (row.desk.restriction || "Check the current status first.")
            : "";
          await post(linear, row.linear_id, idFor("answer", cmd.id), message + note, thread.root);
          await patch(db, thread, { opened_at: cmd.date });
          changed.add(row.linear_id);
          continue;
        }
      }
      if (cmd.intent) {
        await respond(db, linear, row, thread, proposal, cmd);
        continue;
      }
      const result = await db(cmd.mail ? "rpc/request_cgs_mail" : "rpc/apply_cgs_comment", {
        method: "POST",
        body: {
          p_root: thread.root,
          p_issue: row.linear_id,
          p_reply: cmd.id,
          p_at: cmd.date,
          p_email: cmd.email,
          p_state: cmd.mail ? undefined : cmd.state,
          p_detail: cmd.detail,
        },
      });
      if (result === "unverified") {
        await post(
          linear,
          row.linear_id,
          idFor("blocked", cmd.id),
          "**Still paused** · A verified email from an approved sender is required before investigation.",
          thread.root,
        );
        await patch(db, thread, { opened_at: cmd.date });
      }
      if (result !== "applied") continue;
      changed.add(row.linear_id);
      if (cmd.state !== "Investigating" && row.kind === "agent" && row.status === "in_progress")
        await interrupt(row.task_id);
      await reportBack(
        db,
        linear,
        { ...row, reviewer_state: cmd.state },
        {
          ...thread,
          command: cmd.state,
          reply_id: cmd.id,
          decided_at: cmd.date,
          reported: cmd.state !== "Investigating",
          acknowledged: false,
        },
        cmd.mail,
      );
    } catch (err) {
      log("CGS conversation " + row.identifier + ":", err.message);
    }
  }
  return checked;
}
