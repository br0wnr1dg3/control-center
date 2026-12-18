import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { decisionMessage, latestDecision, parseDecision, syncConversations } from "./support-conversation.mjs";

test("explicit commands only, keep the investigation scope separate", () => {
  for (const s of [
    "Investigate?",
    "Investigate this",
    "I think no action",
    "> Resolved",
    "No action. Wait",
    "On hold?",
    "Approve",
    "Start coding",
    "Resolved\nNo action",
    "Investigate. " + "x".repeat(2001),
  ])
    assert.equal(parseDecision(s), undefined);
  assert.deepEqual(parseDecision(" investigate. Check similar cases too. "), {
    state: "Investigating",
    detail: "Check similar cases too.",
  });
  for (const s of ["On hold", "No action", "Waiting on client", "Resolved"]) assert.equal(parseDecision(s).state, s);
});

test("the decision is about an investigation, not regenerating the résumé", () => {
  const msg = decisionMessage({
    status: "new",
    sender_verified: true,
    description:
      "probably a other (51%)\n**Email**\n> Hey Tech,\n> Can you regenerate the resume? No job descriptions.\n> private@example.test",
    desk: { action: "Review" },
  });
  assert.match(msg, /missing job descriptions/);
  assert.match(msg, /51%/);
  assert.match(msg, /separate decision/);
  assert.doesNotMatch(msg, /private@/);
  assert.doesNotMatch(
    decisionMessage({ status: "new", title: "Case", sender_verified: false, desk: { action: "Check" } }),
    /`Investigate`/,
  );
});

test("only active, authorised, unedited direct replies newer than the prompt and last decision count", async () => {
  const user = { id: "person", email: "review@test.example", active: true };
  const base = { id: "good", createdAt: "2026-12-10", body: "Investigate", user };
  const invalid = [
    { editedAt: "2026-12-12" },
    { externalUser: { id: 1 } },
    { user: { ...user, active: false } },
    { user: { ...user, id: "app" } },
    { user: { ...user, email: "other@test.example" } },
    { createdAt: "2026-12-01" },
    { user: null },
  ].map((x) => ({ ...base, createdAt: "2026-12-11", id: "bad", ...x }));
  const call = async (nodes, state = "Needs decision") =>
    latestDecision(
      async (q, v) => {
        assert.equal(v.id, "root");
        return {
          viewer: { id: "app" },
          comment: { issue: { id: "case", state: { name: state } }, children: { nodes, pageInfo: {} } },
        };
      },
      { linear_id: "case", state: "Needs decision", reviewer_since: "2026-12-02" },
      { root: "root", opened_at: "2026-12-03" },
      new Set([user.email]),
    );
  assert.equal(await call(invalid), null);
  assert.equal((await call([base, ...invalid])).id, "good");
  assert.equal(await call([base], "On hold"), undefined);
});

const base = process.env.CC_SUPABASE_URL;
test(
  "local CGS thread posts once, enforces reviewer identity, applies one decision and reports back",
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
      const text = await res.text();
      assert.ok(res.ok, path + " " + text);
      return text && JSON.parse(text);
    };
    const insert = async (table, body) => (await db(table, { method: "POST", body }))[0];
    const stamp = "review" + Date.now();
    const reviewer = "review@test.example";
    const team = await insert("teams", {
      key: stamp,
      name: stamp,
      linear_teams: ["CGC"],
      linear_approvers: [reviewer],
    });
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
      linear_assignee: "waqqas@test.example",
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
      desk: { phase: "Needs decision", action: "Review" },
    });
    await insert("email_messages", {
      task_id: task.id,
      message_id: stamp,
      inbox_id,
      thread_id: stamp,
      trusted: true,
      received_at: new Date().toISOString(),
      from_address: "sender@test.example",
    });
    const posts = [],
      nodes = [];
    const linear = async (q, v) => {
      if (q.includes("SupportPost")) {
        assert.equal(v.input.issueId, ticket.linear_id);
        assert.equal(v.input.parentId, posts[0]?.id);
        posts.push(v.input);
        return { commentCreate: { success: true, comment: { id: v.input.id, createdAt: new Date().toISOString() } } };
      }
      assert.equal(v.id, posts[0].id);
      return {
        viewer: { id: "app" },
        comment: {
          issue: { id: ticket.linear_id, state: { name: "Needs decision" } },
          children: { nodes, pageInfo: {} },
        },
      };
    };
    const poll = () => syncConversations(db, linear, new Set(), assert.fail, (...args) => assert.fail(args.join(" ")));
    await poll();
    await poll();
    assert.equal(posts.length, 1);
    // Exercise a single-use approval against the local database.
    const work = await insert("tasks", {
      team_id: team.id,
      title: "Check",
      parent_id: task.id,
      kind: "human",
      status: "ready",
      description: "test",
    });
    const plan = { source: "098f6bcd4621d373cade4e832627b4f6" };
    await db("tasks?id=eq." + task.id, { method: "PATCH", body: { kind: "human", status: "ready" } });
    const root = posts[0].id;
    const prompt = randomUUID();
    const prompted_at = new Date().toISOString();
    await db("cgs_discussions?root=eq." + root, { method: "PATCH", body: { opened_at: prompted_at } });
    await insert("cgs_proposals", {
      root,
      work_id: work.id,
      plan,
      prompt_id: prompt,
      prompted_at,
      request_id: randomUUID(),
    });
    const claim = (fields = {}) =>
      db("rpc/claim_cgs_proposal", {
        method: "POST",
        body: {
          p_root: root,
          p_issue: ticket.linear_id,
          p_prompt: prompt,
          p_reply: randomUUID(),
          p_at: new Date(Date.now() + 1).toISOString(),
          p_email: reviewer,
          p_plan: plan,
          ...fields,
        },
      });
    assert.equal(await claim({ p_email: "waqqas@test.example" }), false);
    assert.equal(await claim({ p_at: prompted_at }), false);
    assert.equal(await claim({ p_plan: {} }), false);
    assert.equal(await claim(), true);
    assert.equal(await claim(), false);
    await db("cgs_proposals?root=eq." + root, { method: "PATCH", body: { reported: true } });
    const at = new Date(Date.now() + 1).toISOString();
    const reply = randomUUID();
    const params = {
      p_root: posts[0].id,
      p_issue: ticket.linear_id,
      p_at: at,
      p_reply: reply,
      p_state: "Investigating",
      p_detail: "Check similar cases too.",
    };
    const rpc = (email) => db("rpc/apply_cgs_comment", { method: "POST", body: { ...params, p_email: email } });
    assert.equal(await rpc("outsider@test.example"), "ignored");
    nodes.push({
      id: reply,
      createdAt: at,
      user: { id: "person", email: reviewer, active: true },
      body: "Investigate. Check similar cases too.",
    });
    await poll();
    await poll();
    assert.equal(posts.length, 2);
    assert.equal((await db("tasks?id=eq." + task.id))[0].status, "ready");
    assert.equal(await rpc(reviewer), "stale");
    const cs = await db("task_comments?task_id=eq." + task.id);
    assert.equal(cs.length, 1);
    assert.match(cs[0].body, /Check similar cases/);
    assert.ok(cs[0].for_agent);
    await insert("task_comments", {
      task_id: task.id,
      author: "agent",
      body: "Support summary: Source has missing fields. Check https://example.test/secure-link",
    });
    await db("tasks?id=eq." + task.id, { method: "PATCH", body: { kind: "human", status: "ready" } });
    await poll();
    await poll();
    assert.equal(posts.length, 3);
    assert.match(posts[2].body, /missing fields/);
    assert.doesNotMatch(posts[2].body, /secure-link/);
    assert.equal((await db("email_drafts?task_id=eq." + task.id)).length, 0);
    const request_at = new Date().toISOString();
    const request_id = randomUUID();
    const request = await db("rpc/request_cgs_mail", {
      method: "POST",
      body: {
        p_root: root,
        p_issue: ticket.linear_id,
        p_reply: request_id,
        p_at: request_at,
        p_email: reviewer,
        p_detail: "Send email confirming the change",
      },
    });
    assert.equal(request, "applied");
    const [m] = await db("cgs_mail?request_id=eq." + request_id);
    const snapshot = { inbox: inbox_id, draft: stamp, recipient: "sender@test.example", body: "Confirmed." };
    const draft = await insert("email_drafts", {
      task_id: task.id,
      inbox_id,
      thread_id: stamp,
      in_reply_to: stamp,
      agentmail_draft_id: stamp,
      body: snapshot.body,
    });
    await db("tasks?id=eq." + task.id, { method: "PATCH", body: { kind: "human", status: "ready" } });
    const time = new Date().toISOString();
    const mid = randomUUID();
    await db("cgs_discussions?root=eq." + root, { method: "PATCH", body: { opened_at: time } });
    const mailTime = new Date().toISOString();
    await db("cgs_mail?id=eq." + m.id, {
      method: "PATCH",
      body: {
        snapshot,
        draft_id: draft.id,
        prompt_id: mid,
        prompted_at: time,
        checked_at: new Date(Date.now() + 10).toISOString(),
        refresh: false,
      },
    });
    const authorize = (fields = {}) =>
      db("rpc/claim_cgs_mail", {
        method: "POST",
        body: {
          p_id: m.id,
          p_issue: ticket.linear_id,
          p_prompt: mid,
          p_at: mailTime,
          p_reply: randomUUID(),
          p_email: reviewer,
          p_snapshot: snapshot,
          ...fields,
        },
      });
    assert.equal(await authorize({ p_email: "waqqas@test.example" }), false);
    assert.equal(await authorize({ p_snapshot: {} }), false);
    assert.equal(await authorize({ p_at: time }), false);
    await insert("email_messages", {
      message_id: stamp + "new",
      task_id: task.id,
      inbox_id,
      thread_id: stamp,
      trusted: true,
      received_at: new Date().toISOString(),
      from_address: "sender@test.example",
    });
    assert.equal(await authorize(), false);
    await db("email_messages?message_id=eq." + stamp + "new", { method: "DELETE" });
    assert.equal(await authorize(), true);
    assert.equal(await authorize(), false);
  },
);

test("a draft check and a separate engineering approval ask different questions", () => {
  const build = (action) =>
    decisionMessage(
      {
        status: "ready",
        sender_verified: true,
        title: "Ticket",
        desk: { action, stage: "Open", communication: "Draft ready" },
      },
      [{ title: "Correct the report", status: "new" }],
    );
  assert.match(build("Check whether the missing draft was sent"), /Check Sent in AgentMail/);
  const approval = build("Review engineering scope in Control Center");
  assert.match(approval, /Correct the report/);
  assert.match(approval, /cannot authorise/);
  assert.doesNotMatch(approval, /`Approve`/);
});

import { interpretReply, respond } from "./support-conversation.mjs";
import { swap, proposalText } from "./support-webinars.mjs";

test("ordinary requests are read-only or get clarification, only a scoped proposal accepts Approve", async () => {
  const body = "Can you update the links in the database?";
  assert.equal(interpretReply(body, true).intent, "request");
  assert.equal(interpretReply(body, false).intent, "clarify");
  for (const s of ["Yes", "Approve!", "Approve if ready", "Please send it", "> Approve"])
    assert.equal(interpretReply(s, true).intent, "clarify");
  assert.equal(interpretReply("Can you check if this is live?").state, "Investigating");
  const user = { id: "u", email: "u", active: true };
  const req = { id: "a", createdAt: "2026-12-02", user, body };
  const approval = { id: "b", createdAt: "2026-12-04", user, body: "Approve" };
  const row = {
    state: "Needs decision",
    sender_verified: true,
    linear_id: "i",
    reviewer_since: "2026-11-30",
    desk: { action: "Review" },
  };
  const thread = { root: "r", opened_at: "2026-12-03" };
  const p = {
    request_id: "a",
    root: "r",
    prompt_id: "prompt",
    prompted_at: thread.opened_at,
    plan: { type: "webinars", rows: [] },
  };
  const read = (nodes) =>
    latestDecision(
      async () => ({
        viewer: { id: "bot" },
        comment: { issue: { id: "i", state: { name: row.state } }, children: { nodes, pageInfo: {} } },
      }),
      row,
      thread,
      new Set(["u"]),
      p,
    );
  assert.equal((await read([approval])).valid, false);
  assert.equal((await read([{ ...req, editedAt: "2026-12-03" }, approval])).valid, false);
  assert.equal(
    (await read([req, { ...req, id: "c", body: "stop", createdAt: "2026-12-03T01:00Z" }, approval])).valid,
    false,
  );
  const cmd = await read([approval, req]);
  assert.equal(cmd.valid, true);
  let calls = 0,
    posts = [];
  const linear = async (q, v) =>
    q.includes("ApprovalPrompt")
      ? { comment: { parent: { id: "r" }, issue: { id: "i" }, body: proposalText(p.plan) } }
      : (posts.push(v.input.body), { commentCreate: { success: true, comment: v.input } });
  await respond(
    async (path) => path.startsWith("rpc/"),
    linear,
    row,
    thread,
    p,
    cmd,
    async () => calls++,
  );
  assert.equal(calls, 1);
  assert.match(posts[0], /Updated and verified/);
});
test("one stale webinar rolls back all five, successful writes get checked", async () => {
  const rows = Array.from({ length: 5 }, (_, id) => ({
    id,
    url: "https://video.pictory.ai/embed/" + id,
    old: "https://central.pictory.ai/" + id,
  }));
  let queries = [],
    stale = true;
  const client = {
    query: async (sql, args) => {
      queries.push(sql);
      return { rowCount: stale && args?.[1] === 4 ? 0 : 1, rows: rows.map((r) => ({ id: r.id, embed_url: r.url })) };
    },
  };
  await assert.rejects(swap(client, rows), /changed/);
  assert.equal(queries.at(-1), "ROLLBACK");
  assert.ok(!queries.includes("COMMIT"));
  stale = false;
  await swap(client, rows);
  assert.equal(queries.at(-2), "COMMIT");
  assert.match(queries.at(-1), /^SELECT/);
});

import { mailPreview } from "./support-conversation.mjs";
import { releaseSupportDraft } from "./send-email.mjs";
test("mail request previews recipients and requires a separate approval", async () => {
  const text = "Send email to confirm they've been added";
  assert.equal(interpretReply(text).mail, true);
  assert.equal(interpretReply("Please draft an email about the change").mail, true);
  assert.equal(interpretReply("Don't send email").mail, undefined);
  const m = { request_at: "2026-12-02", prompted_at: "2026-12-03", prompt_id: "id" };
  const user = { id: "u", active: true, email: "u" };
  const a = { user, id: "a", body: text, createdAt: m.request_at };
  const b = { user, id: "b", body: "Approve", createdAt: "2026-12-04" };
  const check = (nodes) =>
    latestDecision(
      async () => ({
        viewer: { id: "bot" },
        comment: { issue: { id: "i", state: { name: "Reply ready" } }, children: { nodes, pageInfo: {} } },
      }),
      { linear_id: "i", state: "Reply ready", reviewer_since: "2026-12-01" },
      { opened_at: m.prompted_at },
      new Set(["u"]),
      null,
      m,
    );
  assert.equal((await check([a, b])).mailValid, true);
  assert.equal((await check([{ ...a, editedAt: "2026-12-03" }, b])).mailValid, false);
  const s = {
    inbox: "support@example.org",
    recipient: "a@example.org",
    cc: ["b@example.org"],
    subject: "Subject",
    body: "Done.",
  };
  assert.match(mailPreview(s), /Cc: b@example.org/);
  assert.equal(mailPreview({ ...s, body: "password is ..." }), undefined);
});
test("approved draft with a changed version never leaves the inbox, send is claimed once", async () => {
  const snapshot = { inbox: "support@example.org", draft: "draft", version: "v1", body: "Done." };
  let version = "v2",
    count = 0,
    locked = false;
  const db = async (path, opts) =>
    opts?.method === "PATCH" ? (locked ? [] : ((locked = true), [{}])) : [{ claimed_at: "today", snapshot }];
  const send = () =>
    releaseSupportDraft(
      db,
      "id",
      "approval",
      { sendKey: "fake", agentMailUrl: "https://example.test" },
      async (url, opts) => {
        if (opts.method === "POST") {
          count++;
          assert.match(url, /drafts\/draft\/send$/);
          return Response.json({ message_id: "ok" });
        }
        return Response.json({ draft_id: "draft", updated_at: version, text: "Done." });
      },
    );
  assert.equal(await send(), "blocked");
  assert.equal(count, 0);
  version = "v1";
  assert.equal(await send(), "sent");
  await send();
  assert.equal(count, 1);
});
