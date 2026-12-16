// cc-send-email against the local database and a fake AgentMail. Never production:
//   CC_SUPABASE_URL=http://127.0.0.1:57721 CC_SERVICE_KEY=<demo key> node --test runner/send-email.test.mjs

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { after, before, beforeEach, test } from "node:test";
import { Refused, readAttachment, sendEmail } from "./send-email.mjs";

const URL_ = process.env.CC_SUPABASE_URL ?? "";
const KEY = process.env.CC_SERVICE_KEY;
if (!/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(URL_) || !KEY) throw new Error("Set CC_SUPABASE_URL to the local database, and CC_SERVICE_KEY");

const run = Date.now().toString(36);
const INBOX = `reports-${run}@example.test`;
const BOSS = "boss@client.test";
const TEAM_LEAD = "lead@client.test";

// ---------- The database, as the app (x-cc-client: app) or anyone else ----------

async function db(path, { method = "GET", body, as } = {}) {
  const res = await fetch(`${URL_}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: KEY, Authorization: `Bearer ${KEY}`, "Content-Type": "application/json", Prefer: "return=representation",
      ...(as ? { "x-cc-client": as } : {}),
    },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return text ? JSON.parse(text) : [];
}

// ---------- A fake AgentMail that records what it was asked to send ----------

let sends, failNext, fake, config;
before(async () => {
  fake = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      sends.push({ path: req.url, auth: req.headers.authorization, body: JSON.parse(raw || "{}") });
      if (failNext) {
        failNext = false;
        res.writeHead(500).end("boom");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ message_id: `<msg-${sends.length}@agentmail>`, thread_id: "thread-1" }));
    });
  });
  await new Promise((r) => fake.listen(0, "127.0.0.1", r));
  config = { supabaseUrl: URL_, serviceKey: KEY, sendKey: "send-key", agentMailUrl: `http://127.0.0.1:${fake.address().port}/v0` };
  [team] = await db("teams", { method: "POST", body: { key: `send-test-${run}`, name: `Send Test ${run}` } });
});
beforeEach(() => {
  sends = [];
  failNext = false;
});

let team;
after(async () => {
  fake?.close();
  if (!team) return;
  await db(`tasks?team_id=eq.${team.id}`, { method: "DELETE" });
  await db(`teams?id=eq.${team.id}`, { method: "DELETE" });
});

// A task as the schedule makes it, from a template the owner has (or hasn't) let send email.
let week = 0;
async function scheduledTask({ flagged = true } = {}) {
  const [r] = await db("recurring_tasks", {
    method: "POST",
    as: "app",
    body: {
      title: `Deck {{week_start}} ${run}`, team_id: team.id, weekday: 1, at_time: "06:00",
      ...(flagged ? { may_send_email: true, email_from: INBOX.toUpperCase(), email_to: [BOSS, TEAM_LEAD] } : {}),
    },
  });
  await db(`recurring_tasks?id=eq.${r.id}`, { method: "PATCH", body: { active_since: "2020-01-01T00:00:00Z" } });
  // A Monday at 06:00 in Los Angeles, a different one per task so each template makes its own.
  const at = new Date(Date.UTC(2026, 0, 5, 14) + 7 * 86400000 * week++).toISOString();
  await db("rpc/spawn_recurring_tasks", { method: "POST", body: { p_now: at } });
  const [task] = await db(`tasks?recurring_task_id=eq.${r.id}&select=*`);
  assert.ok(task, "the schedule made a task");
  return { template: r, task };
}

const message = (taskId, fields = {}) => ({ taskId, subject: "Weekly deck", text: "Here is this week's deck.", ...fields });

async function refusedWith(promise, pattern) {
  await assert.rejects(promise, (err) => err instanceof Refused && pattern.test(err.message));
  assert.equal(sends.length, 0, "nothing reached AgentMail");
}

// ---------- Refusals ----------

test("refuses a task no recurring task made", async () => {
  const [task] = await db("tasks", { method: "POST", body: { title: `Agent's own ${run}`, team_id: team.id, kind: "agent", status: "ready" } });
  await refusedWith(sendEmail(message(task.id), config), /wasn't made by a recurring task/);
});

test("refuses a task whose recurring task may not send email", async () => {
  const { task } = await scheduledTask({ flagged: false });
  await refusedWith(sendEmail(message(task.id), config), /isn't allowed to send email/);
});

test("refuses once the owner turns sending off", async () => {
  const { template, task } = await scheduledTask();
  await db(`recurring_tasks?id=eq.${template.id}`, { method: "PATCH", as: "app", body: { may_send_email: false } });
  await refusedWith(sendEmail(message(task.id), config), /isn't allowed to send email/);
});

test("refuses another sender", async () => {
  const { task } = await scheduledTask();
  await refusedWith(sendEmail(message(task.id, { from: "someone-else@example.test" }), config), /may only send from/);
});

test("refuses unlisted recipients, even alongside listed ones", async () => {
  const { task } = await scheduledTask();
  await refusedWith(sendEmail(message(task.id, { to: [BOSS, "stranger@elsewhere.test"] }), config), /Not on R-\d+'s recipient list: stranger@elsewhere.test/);
});

test("refuses a finished task", async () => {
  const { task } = await scheduledTask();
  await db(`tasks?id=eq.${task.id}`, { method: "PATCH", body: { status: "done" } });
  await refusedWith(sendEmail(message(task.id), config), /is done/);
});

test("refuses without the send key", async () => {
  const { task } = await scheduledTask();
  await refusedWith(sendEmail(message(task.id), { ...config, sendKey: undefined }), /No AgentMail send key/);
});

test("refuses an agent's change to the template's list", async () => {
  const { template } = await scheduledTask();
  await assert.rejects(
    db(`recurring_tasks?id=eq.${template.id}`, { method: "PATCH", body: { email_to: [BOSS, "stranger@elsewhere.test"] } }),
    /Only the owner/,
  );
  await assert.rejects(
    db(`recurring_tasks?id=eq.${template.id}`, { method: "PATCH", as: "mcp", body: { email_from: "other@example.test" } }),
    /Only the owner/,
  );
});

// ---------- Sending ----------

test("sends from the template's inbox to its list, once, and logs it on the task", async () => {
  const { task } = await scheduledTask();
  const dir = mkdtempSync(join(tmpdir(), "send-test-"));
  writeFileSync(join(dir, "deck.pdf"), "%PDF-1.4 fake");
  const sent = await sendEmail(message(task.id, { to: ["Boss@Client.test"], attachments: [readAttachment(join(dir, "deck.pdf"))] }), config);
  assert.equal(sends.length, 1);
  assert.equal(sends[0].path, `/v0/inboxes/${encodeURIComponent(INBOX)}/messages/send`);
  assert.equal(sends[0].auth, "Bearer send-key");
  assert.deepEqual(sends[0].body.to, [BOSS]);
  assert.equal(sends[0].body.subject, "Weekly deck");
  assert.equal(sends[0].body.text, "Here is this week's deck.");
  assert.deepEqual(sends[0].body.attachments, [{ filename: "deck.pdf", content_type: "application/pdf", content: Buffer.from("%PDF-1.4 fake").toString("base64") }]);
  assert.equal(sent.message_id, "<msg-1@agentmail>");

  const [row] = await db(`email_sends?task_id=eq.${task.id}`);
  assert.deepEqual(row.recipients, [BOSS]);
  assert.equal(row.inbox_id, INBOX);
  assert.equal(row.message_id, "<msg-1@agentmail>");
  assert.ok(row.sent_at);
  const events = await db(`task_events?task_id=eq.${task.id}&actor=eq.cc-send-email`);
  assert.equal(events.length, 1);
  assert.match(events[0].body, new RegExp(`from ${INBOX} to ${BOSS}, subject "Weekly deck" \\(AgentMail message <msg-1@agentmail>\\)`));

  sends = [];
  await refusedWith(sendEmail(message(task.id), config), /already sent/);
});

test("with no --to, sends to the whole list", async () => {
  const { task } = await scheduledTask();
  await sendEmail(message(task.id, { from: INBOX }), config);
  assert.deepEqual(sends[0].body.to, [BOSS, TEAM_LEAD]);
});

test("a send AgentMail refuses can be tried again", async () => {
  const { task } = await scheduledTask();
  failNext = true;
  await assert.rejects(sendEmail(message(task.id), config), /AgentMail answered 500/);
  assert.deepEqual(await db(`email_sends?task_id=eq.${task.id}`), []);
  assert.equal((await db(`task_events?task_id=eq.${task.id}&actor=eq.cc-send-email`)).length, 0);
  await sendEmail(message(task.id), config);
  assert.equal(sends.length, 2);
});

test("two sends at once send one email", async () => {
  const { task } = await scheduledTask();
  const results = await Promise.allSettled([sendEmail(message(task.id), config), sendEmail(message(task.id), config)]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(sends.length, 1);
});

test("the command line refuses an unflagged task with exit code 3", async () => {
  const { task } = await scheduledTask({ flagged: false });
  const bin = join(import.meta.dirname, "bin", "cc-send-email");
  const err = await promisify(execFile)(bin, [String(task.id), "--subject", "Hi", "--text", "Body"], {
    env: { ...process.env, CC_SUPABASE_URL: URL_, CC_SERVICE_KEY: KEY, CC_AGENTMAIL_SEND_KEY: "send-key", CC_AGENTMAIL_API_URL: config.agentMailUrl },
  }).catch((e) => e);
  assert.equal(err.code, 3);
  assert.match(err.stderr, /Refused: R-\d+, which made CC-\d+, isn't allowed to send email/);
  assert.equal(sends.length, 0);
});

test("only a task from a template that may send is told it can", async () => {
  const { sendEmailNote } = await import("./runner.mjs");
  const template = { id: 7, may_send_email: true, email_from: INBOX, email_to: [BOSS, TEAM_LEAD] };
  const note = sendEmailNote({ id: 1, recurring_task_id: 7 }, template);
  assert.match(note, /may send ONE email with `cc-send-email/);
  assert.ok(note.includes(`from ${INBOX} to ${BOSS}, ${TEAM_LEAD}`));
  assert.equal(sendEmailNote({ id: 1, recurring_task_id: null }, template), null);
  assert.equal(sendEmailNote({ id: 1, recurring_task_id: 7 }, { ...template, may_send_email: false }), null);
  assert.equal(sendEmailNote({ id: 1, recurring_task_id: 7 }, undefined), null);
});
