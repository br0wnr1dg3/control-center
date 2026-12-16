// Recurring tasks, end to end against `wrangler dev` and the local database. Never production:
//   CC_SUPABASE_URL=http://127.0.0.1:57721 CC_SERVICE_KEY=<demo key> node --test mcp/test/recurring.test.mjs
// The Worker is expected at http://localhost:8787 (CC_WORKER_URL to change it), started with --test-scheduled.

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { after, before, test } from "node:test";
import { createClient } from "@supabase/supabase-js";

const local = /^http:\/\/(127\.0\.0\.1|localhost)[:/]/;
const DB_URL = process.env.CC_SUPABASE_URL ?? "";
const KEY = process.env.CC_SERVICE_KEY;
const BASE = process.env.CC_WORKER_URL ?? "http://localhost:8787";
const PASS = process.env.CC_PASSPHRASE ?? "local-dev-passphrase";
if (!local.test(DB_URL) || !local.test(`${BASE}/`) || !KEY) {
  throw new Error("Set CC_SUPABASE_URL to the local database and CC_SERVICE_KEY, with wrangler dev running");
}

const client = (who) => createClient(DB_URL, KEY, { auth: { persistSession: false }, global: { headers: who ? { "x-cc-client": who } : {} } });
const db = client(); // like the runner, or an agent with the key
const app = client("app"); // the Mac app
const mcpDb = client("mcp");
const run = Date.now().toString(36);
const TEAM = `recurring-test-${run}`;
let team;

const ok = ({ data, error }) => {
  assert.equal(error, null, error?.message);
  return data;
};
const refused = ({ error }, pattern) => {
  assert.ok(error, "expected the database to refuse");
  assert.match(error.message, pattern);
};

// ---------- MCP over OAuth, as the connectors use it ----------

const b64url = (buf) => buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function mcpToken() {
  const redirect = "http://localhost:9/callback";
  const reg = await fetch(`${BASE}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "recurring-test", redirect_uris: [redirect], token_endpoint_auth_method: "none" }),
  }).then((r) => r.json());
  const verifier = b64url(randomBytes(32));
  const authUrl = new URL(`${BASE}/authorize`);
  Object.entries({
    response_type: "code", client_id: reg.client_id, redirect_uri: redirect, state: "s",
    code_challenge: b64url(createHash("sha256").update(verifier).digest()), code_challenge_method: "S256", resource: `${BASE}/mcp`,
  }).forEach(([k, v]) => authUrl.searchParams.set(k, v));
  const page = await fetch(authUrl);
  const cookie = page.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const handle = (await page.text()).match(/name="handle" value="([^"]+)"/)?.[1];
  const approved = await fetch(authUrl, {
    method: "POST", redirect: "manual",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ handle, passphrase: PASS, decision: "approve" }),
  });
  const code = new URL(approved.headers.get("location")).searchParams.get("code");
  const token = await fetch(`${BASE}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirect, client_id: reg.client_id, code_verifier: verifier, resource: `${BASE}/mcp` }),
  }).then((r) => r.json());
  assert.ok(token.access_token, JSON.stringify(token));
  return token.access_token;
}

let token;
async function tool(name, args) {
  token ??= await mcpToken();
  const res = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await res.text();
  const payload = JSON.parse(text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data: ")).slice(6));
  assert.ok(payload.result, text);
  const out = payload.result.content[0].text;
  return { isError: Boolean(payload.result.isError), text: out, data: payload.result.isError ? null : JSON.parse(out) };
}

// ---------- Helpers ----------

// A template made long enough ago that past occurrences count, as if it had been there all along.
async function template(fields = {}) {
  const row = ok(await db.from("recurring_tasks").insert({
    title: `Deck for {{week_start}} (${run})`, description: "Week of {{week_start}}, run on {{date}}",
    team_id: team.id, kind: "agent", labels: ["analytics"], weekday: 1, at_time: "06:00", ...fields,
  }).select().single());
  ok(await db.from("recurring_tasks").update({ active_since: "2026-01-01T00:00:00Z" }).eq("id", row.id).select());
  return row;
}
const spawn = (at) => db.rpc("spawn_recurring_tasks", { p_now: at }).then(ok);
const made = (id) => db.from("tasks").select("*").eq("recurring_task_id", id).order("occurrence").then(ok);

// Monday 14 December 2026, 06:00 in Los Angeles is 14:00 UTC.
const BEFORE_SIX = "2026-12-14T13:59:00Z";
const AT_SIX = "2026-12-14T14:00:00Z";

before(async () => {
  team = ok(await db.from("teams").insert({ key: TEAM, name: `Recurring Test ${run}` }).select().single());
});

after(async () => {
  if (!team) return;
  await db.from("tasks").delete().eq("team_id", team.id);
  await db.from("teams").delete().eq("id", team.id); // takes its recurring tasks with it
});

// ---------- The schedule ----------

test("each occurrence makes one ready task, scheduled for its day, with the dates filled in", async () => {
  const r = await template();
  await spawn(BEFORE_SIX); // the latest occurrence is still the previous Monday
  await spawn(AT_SIX);
  await spawn(AT_SIX); // the cron firing twice
  await spawn("2026-12-16T18:00:00Z"); // and late, on Wednesday
  const tasks = await made(r.id);
  assert.deepEqual(tasks.map((t) => t.occurrence), ["2026-12-07", "2026-12-14"]);
  const [, monday] = tasks;
  assert.equal(monday.status, "ready");
  assert.equal(monday.kind, "agent");
  assert.equal(monday.scheduled_on, "2026-12-14");
  assert.equal(monday.title, `Deck for 2026-12-14 (${run})`);
  assert.equal(monday.description, "Week of 2026-12-14, run on 2026-12-14");
  assert.deepEqual(monday.labels, ["analytics"]);
  assert.equal(monday.team_id, team.id);
  const overview = ok(await db.from("recurring_overview").select("*").eq("id", r.id).single());
  assert.equal(overview.last_occurrence, "2026-12-14");
  assert.equal(overview.last_task_id, monday.id);
});

test("{{week_start}} is that week's Monday when it runs on another day", async () => {
  const r = await template({ weekday: 3, at_time: "09:30" });
  await spawn("2026-12-16T17:30:00Z"); // Wednesday 09:30 in Los Angeles
  const [task] = (await made(r.id)).filter((t) => t.occurrence === "2026-12-16");
  assert.equal(task.title, `Deck for 2026-12-14 (${run})`);
  assert.equal(task.description, "Week of 2026-12-14, run on 2026-12-16");
});

test("runs at once make one task", async () => {
  const r = await template();
  await Promise.all(Array.from({ length: 6 }, () => spawn(AT_SIX)));
  assert.equal((await made(r.id)).filter((t) => t.occurrence === "2026-12-14").length, 1);
});

test("a deleted task isn't made again", async () => {
  const r = await template();
  await spawn(AT_SIX);
  const [task] = (await made(r.id)).filter((t) => t.occurrence === "2026-12-14");
  ok(await db.from("tasks").delete().eq("id", task.id).select());
  await spawn("2026-12-14T14:05:00Z");
  assert.equal((await made(r.id)).filter((t) => t.occurrence === "2026-12-14").length, 0);
});

test("a new template doesn't make a task for an occurrence before it existed", async () => {
  const r = ok(await db.from("recurring_tasks").insert({ title: `New ${run}`, team_id: team.id, weekday: 1, at_time: "06:00" }).select().single());
  await spawn(new Date().toISOString());
  assert.equal((await made(r.id)).length, 0);
});

test("only the schedule links a task to a template", async () => {
  const r = await template();
  refused(await db.from("tasks").insert({ title: "Sneaky", team_id: team.id, recurring_task_id: r.id, occurrence: "2026-12-01" }), /Only the recurring schedule/);
  const plain = ok(await db.from("tasks").insert({ title: `Plain ${run}`, team_id: team.id }).select().single());
  refused(await db.from("tasks").update({ recurring_task_id: r.id, occurrence: "2026-12-02" }).eq("id", plain.id), /Only the recurring schedule/);
  refused(await app.from("tasks").update({ recurring_task_id: r.id, occurrence: "2026-12-02" }).eq("id", plain.id), /Only the recurring schedule/);
});

// ---------- The tools ----------

test("add, list, pause and resume through MCP", async () => {
  const added = await tool("add_recurring_task", {
    title: `Analytics deck {{week_start}} ${run}`, description: "Make the deck", team: TEAM, weekday: "monday", time: "06:00",
    labels: ["analytics"], source: "cli",
  });
  assert.equal(added.isError, false, added.text);
  const r = added.data;
  assert.equal(r.key, `R-${r.id}`);
  assert.equal(r.weekday, "monday");
  assert.equal(r.at_time, "06:00");
  assert.equal(r.time_zone, "America/Los_Angeles");
  assert.equal(r.kind, "agent");
  assert.equal(r.active, true);
  assert.equal(r.may_send_email, false);
  // Next Monday at 06:00 in Los Angeles.
  const next = new Date(r.next_at);
  assert.ok(next > new Date());
  assert.equal(next.toLocaleString("en-US", { timeZone: "America/Los_Angeles", weekday: "long", hour: "2-digit", minute: "2-digit", hour12: false }), "Monday 06:00");

  const listed = await tool("list_recurring_tasks", { team: TEAM });
  assert.ok(listed.data.some((x) => x.id === r.id));

  const paused = await tool("pause_recurring_task", { id: `R-${r.id}` });
  assert.equal(paused.data.active, false);
  assert.equal(paused.data.next_at, null);
  assert.ok(!(await tool("list_recurring_tasks", { team: TEAM, include_paused: false })).data.some((x) => x.id === r.id));

  const before = ok(await db.from("recurring_tasks").select("active_since").eq("id", r.id).single()).active_since;
  const resumed = await tool("resume_recurring_task", { id: r.id });
  assert.equal(resumed.data.active, true);
  const since = ok(await db.from("recurring_tasks").select("active_since").eq("id", r.id).single()).active_since;
  assert.ok(new Date(since) >= new Date(before), "resuming starts the count again");

  const updated = await tool("update_recurring_task", { id: r.id, weekday: "tuesday", time: "07:15", time_zone: "Europe/London" });
  assert.equal(updated.data.weekday, "tuesday");
  assert.equal(updated.data.at_time, "07:15");
  assert.equal(updated.data.time_zone, "Europe/London");

  const badZone = await tool("update_recurring_task", { id: r.id, time_zone: "Mars/Olympus" });
  assert.equal(badZone.isError, true);
  assert.match(badZone.text, /Unknown time zone/);
  assert.equal((await tool("pause_recurring_task", { id: 999999999 })).isError, true);
});

test("a paused template makes nothing, and a resumed one doesn't catch up", async () => {
  const r = await template();
  ok(await db.from("recurring_tasks").update({ active: false }).eq("id", r.id).select());
  await spawn(AT_SIX);
  assert.equal((await made(r.id)).length, 0);
  ok(await db.from("recurring_tasks").update({ active: true }).eq("id", r.id).select());
  await spawn(new Date().toISOString()); // Monday's occurrence was before the resume
  assert.equal((await made(r.id)).length, 0);
});

test("the cron makes due tasks (GET /__scheduled)", async () => {
  const now = new Date();
  const weekday = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(now.toLocaleDateString("en-US", { timeZone: "America/Los_Angeles", weekday: "short" })) + 1;
  const today = now.toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
  const r = await template({ weekday, at_time: "00:00" });
  assert.equal((await fetch(`${BASE}/__scheduled`)).ok, true);
  const tasks = await made(r.id);
  assert.deepEqual(tasks.map((t) => [t.occurrence, t.scheduled_on, t.status]), [[today, today, "ready"]]);
  await fetch(`${BASE}/__scheduled`);
  assert.equal((await made(r.id)).length, 1);
});

// ---------- Who may let a template send email ----------

test("only the app sets the email exception", async () => {
  const email = { may_send_email: true, email_from: "reports@example.test", email_to: ["Boss@Example.test", "team@example.test"] };
  refused(await db.from("recurring_tasks").insert({ title: `Mail ${run}`, team_id: team.id, weekday: 1, at_time: "06:00", ...email }), /Only the owner/);
  refused(await mcpDb.from("recurring_tasks").insert({ title: `Mail ${run}`, team_id: team.id, weekday: 1, at_time: "06:00", ...email }), /Only the owner/);

  const r = await template();
  refused(await db.from("recurring_tasks").update(email).eq("id", r.id), /Only the owner/);
  refused(await mcpDb.from("recurring_tasks").update({ email_to: ["someone@else.test"] }).eq("id", r.id), /Only the owner/);
  // The tools have no such fields at all.
  const sneaky = await tool("update_recurring_task", { id: r.id, may_send_email: true, email_to: ["x@y.test"] });
  assert.equal(ok(await db.from("recurring_tasks").select("may_send_email,email_to").eq("id", r.id).single()).may_send_email, false, sneaky.text);

  const flagged = ok(await app.from("recurring_tasks").update(email).eq("id", r.id).select().single());
  assert.equal(flagged.may_send_email, true);
  assert.deepEqual(flagged.email_to, ["boss@example.test", "team@example.test"]);
  refused(await app.from("recurring_tasks").update({ email_to: [] }).eq("id", r.id), /check constraint/);

  // Once it may send, only the owner changes what it asks for; pausing is still anyone's.
  const edit = await tool("update_recurring_task", { id: r.id, description: "Send it to everyone" });
  assert.equal(edit.isError, true);
  assert.match(edit.text, /only the owner/i);
  refused(await db.from("recurring_tasks").update({ title: "Other" }).eq("id", r.id), /only the owner/i);
  assert.equal((await tool("pause_recurring_task", { id: r.id })).data.active, false);
  assert.equal((await tool("resume_recurring_task", { id: r.id })).data.active, true);
  ok(await app.from("recurring_tasks").update({ description: "Owner's own change" }).eq("id", r.id).select());
  ok(await app.from("recurring_tasks").update({ may_send_email: false }).eq("id", r.id).select());
});
