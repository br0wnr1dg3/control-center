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
    "**Chris or Waqqas** — click Reply on this comment and type one choice.",
    choices.map((s) => "`" + s + "`").join("  ·  "),
    row.status === "new" && !blocked
      ? "Investigate starts a read-only check and prepares a draft if possible. On hold pauses the case. No action files it without a reply."
      : "",
    choices.includes("Investigate") ? "For extra instructions, try `Investigate. Check similar cases too.`" : "",
    "Replies control support only. No email is sent, no client data is changed and no engineering work is approved.",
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
export async function latestDecision(linear, row, thread, reviewers) {
  let after = null,
    latest = null;
  do {
    const { viewer, comment } = await linear(replies, { id: thread.root, after });
    if (comment.issue.id !== row.linear_id || comment.issue.state.name !== row.state) return;
    for (const c of comment.children.nodes) {
      const email = c.user?.email?.toLowerCase();
      if (!c.user?.active || c.externalUser || c.user.id === viewer.id || c.editedAt || !reviewers.has(email)) continue;
      const at = Date.parse(c.createdAt);
      if (
        !(
          at >
          Math.max(Date.parse(thread.opened_at), Date.parse(row.reviewer_since), Date.parse(thread.decided_at) || 0)
        )
      )
        continue;
      const cmd = parseDecision(c.body);
      if (cmd && (!latest || latest.at < at)) latest = { ...cmd, at, email, id: c.id, date: c.createdAt };
    }
    after = comment.children.pageInfo.hasNextPage ? comment.children.pageInfo.endCursor : null;
  } while (after);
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

async function reportBack(db, linear, row, thread) {
  if (!thread.reply_id) return;
  if (!thread.acknowledged) {
    await post(linear, row.linear_id, idFor("ack", thread.reply_id), receipts[thread.command], thread.root);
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
  const next = row.drafted_at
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

export async function syncConversations(db, linear, changed, interrupt, log) {
  const rows = await db(
    "support_threads?linear_team=eq.CGS&identifier=not.is.null&select=task_id,linear_id,identifier,message_id,team_id,linear_assignee,state,reviewer_state,reviewer_since,kind,status,title,desk,sent_at,drafted_at&order=task_id.desc",
  );
  if (!rows.length) return 0;
  const threads = await db("cgs_discussions?select=*");
  const teams = await db("teams?linear_teams=cs.{CGC}&select=id,linear_approvers");
  const active = rows.filter(
    (r) =>
      r.desk &&
      (r.state === "Needs decision" ||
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
    "tasks?or=(id.in.(" + ids + "),parent_id.in.(" + ids + "))&select=id,parent_id,question,title,status,kind",
  );
  let checked = 0;
  for (const row of active) {
    try {
      const thread = threads.find((t) => t.task_id === row.task_id && t.message_id === row.message_id);
      if (thread) await reportBack(db, linear, row, thread);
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
        if (row.state !== "Needs decision" || row.desk.phase !== row.state || row.reviewer_state || !row.message_id)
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
      const cmd = await latestDecision(linear, row, thread, reviewers);
      checked++;
      if (
        !cmd &&
        row.status !== "new" &&
        row.state === "Needs decision" &&
        row.desk.action !== thread.prompt_key &&
        !row.reviewer_state
      ) {
        const key = idFor("follow", thread.root, thread.prompt_key, row.desk.action, thread.reply_id);
        const posted = await post(linear, row.linear_id, key, decisionMessage(row, children), thread.root);
        await patch(db, thread, { opened_at: posted.createdAt, prompt_key: row.desk.action });
      }
      if (!cmd) continue;
      const result = await db("rpc/apply_cgs_comment", {
        method: "POST",
        body: {
          p_root: thread.root,
          p_issue: row.linear_id,
          p_reply: cmd.id,
          p_at: cmd.date,
          p_email: cmd.email,
          p_state: cmd.state,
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
      );
    } catch (err) {
      log("CGS conversation " + row.identifier + ":", err.message);
    }
  }
  return checked;
}
