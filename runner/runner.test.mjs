// How the runner counts its slots (CC_MAX_CONCURRENT), against the local database and a fake cmux, so
// no Claude session is ever started. Never production:
//   CC_SUPABASE_URL=http://127.0.0.1:57721 CC_SERVICE_KEY=<demo key> node --test runner/runner.test.mjs

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";

const URL_ = process.env.CC_SUPABASE_URL ?? "";
const KEY = process.env.CC_SERVICE_KEY;
if (!/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(URL_) || !KEY) throw new Error("Set CC_SUPABASE_URL to the local database, and CC_SERVICE_KEY");

// ---------- A fake cmux: lists the windows and screens the test wrote, records what it's asked ----------

const home = mkdtempSync(join(tmpdir(), "cc-runner-test-"));
const fake = join(home, "cmux");
writeFileSync(
  fake,
  `#!/usr/bin/env node
const { appendFileSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const [cmd, ...args] = process.argv.slice(2);
const dir = ${JSON.stringify(home)};
appendFileSync(join(dir, "calls.log"), JSON.stringify([cmd, ...args]) + "\\n");
const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
if (cmd === "list-workspaces") console.log(state.windows.map((w) => \`  \${w.ref}  CC-\${w.task} \${w.title} \`).join("\\n"));
if (cmd === "read-screen") console.log(state.windows.find((w) => w.ref === args[args.indexOf("--workspace") + 1])?.screen ?? "");
if (cmd === "new-workspace") console.log("OK workspace:900");
if (cmd === "tree") console.log(JSON.stringify({ windows: [{ workspaces: state.windows.map((w) => ({ ref: w.ref, title: \`CC-\${w.task} \${w.title}\`, panes: [{ surfaces: w.tabs ?? [{ ref: "surface:" + w.ref.split(":")[1], type: "terminal", title: "CC-" + w.task }] }] })) }] }));
`,
);
chmodSync(fake, 0o755);

let windows;
let nextRef = 1;
const show = () => writeFileSync(join(home, "state.json"), JSON.stringify({ windows }));
// A session window for a task, showing a screen that stays as it is until the test changes it.
function open(task, screen = "> ") {
  const w = { ref: `workspace:${nextRef++}`, task: task.id, title: task.title, screen };
  windows.push(w);
  show();
  return w;
}
const workspacesOf = () => new Map(windows.map((w) => [w.task, w.ref]));
const started = () =>
  readFileSync(join(home, "calls.log"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter(([cmd]) => cmd === "new-workspace").length;

// ---------- Local database ----------

async function db(path, { method = "GET", body, prefer } = {}) {
  const res = await fetch(`${URL_}/rest/v1/${path}`, {
    method,
    headers: { apikey: KEY, Authorization: `Bearer ${KEY}`, "Content-Type": "application/json", Prefer: prefer ?? "return=representation" },
    body: body && JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
  const text = await res.text();
  return text ? JSON.parse(text) : [];
}

let runner, team;
const stamp = Date.now();
let counter = 0;

// Well over the time the fake cmux takes to answer (a node start per call), or a screen drawn a moment
// ago already counts as still.
const IDLE_MS = 500;
const idle = () => new Promise((r) => setTimeout(r, IDLE_MS * 2));

const task = async (fields = {}) =>
  (await db("tasks", { method: "POST", body: { title: `Runner test ${++counter}`, kind: "agent", status: "ready", team_id: team.id, source: "test", ...fields } }))[0];
// A session the runner started earlier: in progress, with a window.
async function session(fields = {}) {
  const t = await task({ status: "in_progress", session_id: crypto.randomUUID(), ...fields });
  return { ...t, window: open(t) };
}
const publish = async (t, fields = {}) =>
  (await db("reviews", { method: "POST", body: { token: `test-${stamp}-${++counter}`, task_id: t.id, title: "Cut v1", object_key: `test/${stamp}/${counter}`, ...fields } }))[0];
const decide = (review, status) => db(`reviews?id=eq.${review.id}`, { method: "PATCH", body: { status, decided_by: "Pat", decided_at: new Date().toISOString() } });
// As tick reads them.
const tasks = () => db(`tasks?team_id=eq.${team.id}&kind=eq.agent&status=in.(ready,in_progress,needs_you)&select=*,waiting_on,awaiting_review&order=sort_order,id`);
const statusOf = async (t) => (await db(`tasks?id=eq.${t.id}&select=status`))[0].status;
const awaiting = async (t) => (await db(`tasks?id=eq.${t.id}&select=awaiting_review`))[0].awaiting_review;
const dispatch = async (free = 500) => runner.dispatch(await tasks(), workspacesOf(), free);

before(async () => {
  process.env.CC_CMUX = fake;
  process.env.CC_HOME = home;
  process.env.CC_MAX_CONCURRENT = "1";
  process.env.CC_REVIEW_IDLE_MINUTES = String(IDLE_MS / 60000);
  runner = await import("./runner.mjs");
  runner.useServiceKey(KEY);
  [team] = await db("teams", { method: "POST", body: { key: `runner-test-${stamp}`, name: `Runner test ${stamp}` } });
});

after(async () => {
  await db(`tasks?team_id=eq.${team.id}`, { method: "DELETE" });
  await db(`projects?team_id=eq.${team.id}`, { method: "DELETE" });
  await db(`teams?id=eq.${team.id}`, { method: "DELETE" });
  rmSync(home, { recursive: true, force: true });
});

beforeEach(async () => {
  windows = [];
  show();
  writeFileSync(join(home, "calls.log"), "");
  await db(`tasks?team_id=eq.${team.id}`, { method: "DELETE" });
});

// ---------- The count ----------

const row = (id, status, awaiting_review = false) => ({ id, status, awaiting_review });

test("a slot is an in-progress task with a window on this machine", () => {
  const all = [row(1, "in_progress"), row(2, "in_progress"), row(3, "needs_you"), row(4, "ready"), row(5, "in_progress")];
  const here = new Map([[1, "workspace:1"], [3, "workspace:3"], [4, "workspace:4"], [5, "workspace:5"]]);
  // 2 has no window here (another machine's, or closed); 3 waits on the owner; 4 hasn't started.
  assert.equal(runner.slotsInUse(all, here, new Set()), 2);
});

test("sessions waiting on a review hold no slot, up to the cap", () => {
  const all = [1, 2, 3, 4, 5].map((id) => row(id, "in_progress", id > 1));
  const here = new Map(all.map((t) => [t.id, `workspace:${t.id}`]));
  assert.equal(runner.slotsInUse(all, here, new Set([2, 3, 4, 5])), 1);
  assert.equal(runner.slotsInUse(all, here, new Set([2, 3, 4, 5]), 3), 2, "the fifth waits past a cap of 3, so it counts again");
  assert.equal(runner.slotsInUse(all, here, new Set([2, 3, 4, 5]), 0), 5, "a cap of 0 is the old behaviour");
  // Waiting somewhere else doesn't free a slot here.
  assert.equal(runner.slotsInUse(all, new Map([[1, "workspace:1"]]), new Set([2, 3])), 1);
});

// ---------- Which sessions are waiting ----------

test("awaiting_review follows the task's latest review", async () => {
  const t = await task({ status: "in_progress" });
  assert.equal(await awaiting(t), false, "nothing published");
  const v1 = await publish(t);
  assert.equal(await awaiting(t), true, "published, undecided");
  await decide(v1, "changes_requested");
  assert.equal(await awaiting(t), false, "changes requested: the agent has work to do");
  const v2 = await publish(t, { title: "Cut v2" });
  assert.equal(await awaiting(t), true, "the next version waits again");
  await decide(v2, "approved");
  assert.equal(await awaiting(t), false, "approved");

  // An earlier output nobody decided doesn't count once a later one has been.
  const other = await task({ status: "in_progress" });
  await publish(other, { created_at: new Date(Date.now() - 60000).toISOString() });
  await decide(await publish(other, { title: "Cut v2" }), "approved");
  assert.equal(await awaiting(other), false);
});

test("a session is waiting once it has published and its screen has gone still", async () => {
  const published = await session();
  const working = await session();
  const unpublished = await session();
  await publish(published);
  await publish(working);
  const ids = async () => [...(await runner.waitingOnReview(await tasks(), workspacesOf()))];

  assert.deepEqual(await ids(), [], "first look: nothing is known to be still yet");
  await idle();
  working.window.screen = "✻ Rendering… (12s)";
  show();
  assert.deepEqual(await ids(), [published.id], "published and still; one still drawing isn't, and one that never published isn't");

  // The decision is typed in and the session starts on the next version.
  published.window.screen = "Review from Pat: Changes requested ...";
  show();
  assert.deepEqual(await ids(), []);
});

// ---------- What that does to starting work ----------

test("a session waiting on a review doesn't keep ready work from starting", async () => {
  const cut = await session();
  const next = await task();

  await dispatch();
  await idle();
  await dispatch();
  assert.equal(await statusOf(next), "ready", "the one slot is taken by a session that hasn't published");
  assert.equal(started(), 0);

  await publish(cut);
  cut.window.screen = "Published Cut v1 for review.";
  show();
  await dispatch();
  await idle();
  await dispatch();
  assert.equal(await statusOf(next), "in_progress", "published and idle: the slot is free");
  assert.equal(started(), 1);
  assert.equal(await statusOf(cut), "in_progress", "the waiting task keeps its status and its session");
  assert.ok(windows.some((w) => w.task === cut.id));

  // The session just started holds the slot like any other.
  open(next);
  const third = await task();
  await dispatch();
  assert.equal(await statusOf(third), "ready");
  assert.equal(started(), 1);
});

test("a session back at work after the decision takes its slot again", async () => {
  const cut = await session();
  const review = await publish(cut);
  await dispatch();
  await idle();

  await decide(review, "changes_requested");
  await db("task_comments", { method: "POST", body: { task_id: cut.id, author: "reviewer", author_name: "Pat", body: "Changes requested: tighten the intro" } });
  const next = await task();
  await dispatch();
  assert.equal(await statusOf(next), "ready", "the review is decided, so the session counts whatever its screen shows");
  assert.equal(started(), 0);
  const typed = readFileSync(join(home, "calls.log"), "utf8");
  assert.match(typed, /Review from Pat: Changes requested: tighten the intro/, "and the decision was typed into the same session");
});

// ---------- Sessions that went quiet ----------

const MIN = 60000;
const NOW = Date.UTC(2026, 0, 1, 12);
const STALL = { stallMinutes: 15, stallNudges: 3, stallReplyMinutes: 3 };
// One poll's decision: a session in progress, not awaiting a review, unless the test says otherwise.
const decideStall = (fields = {}, config = STALL) => runner.stallAction({ task: row(7, "in_progress"), now: NOW, ...fields }, config);
// A stretch that began 15 minutes before its first nudge.
const nudged = (count, minutesAgo) => ({ count, lastAt: NOW - minutesAgo * MIN, since: NOW - (minutesAgo + 15 * count) * MIN });

test("a session is left alone until its screen has been still for the threshold", () => {
  assert.deepEqual(decideStall({ quiet: 0 }), { action: "none", nudges: null });
  assert.deepEqual(decideStall({ quiet: 14.9 }), { action: "none", nudges: null }, "a long tool call, or a short wait");
  const first = decideStall({ quiet: 15 });
  assert.equal(first.action, "nudge");
  assert.equal(first.minutes, 15);
  assert.deepEqual(first.nudges, { count: 1, lastAt: NOW, since: NOW - 15 * MIN });
});

test("only an in-progress session with a window, no review pending and nothing to deliver is nudged", () => {
  const quiet = 60;
  const state = nudged(1, 20);
  const left = { action: "none", nudges: null };
  assert.deepEqual(decideStall({ quiet, nudges: state, task: row(7, "needs_you") }), left, "waiting on the owner");
  assert.deepEqual(decideStall({ quiet, nudges: state, task: row(7, "done") }), left, "finished, being cleaned up");
  assert.deepEqual(decideStall({ quiet, nudges: state, task: row(7, "ready") }), left);
  assert.deepEqual(decideStall({ quiet, nudges: state, task: row(7, "in_progress", true) }), left, "waiting on a review");
  assert.deepEqual(decideStall({ quiet, nudges: state, task: { id: 7, status: "in_progress" } }), left, "a database without awaiting_review: unknown, so no");
  assert.deepEqual(decideStall({ quiet, nudges: state, hasWindow: false }), left, "no window on this machine");
  assert.deepEqual(decideStall({ quiet, nudges: state, pending: 1 }), left, "a comment is about to wake it");
  assert.deepEqual(decideStall({ quiet, nudges: state }, { ...STALL, stallMinutes: 0 }), left, "turned off");
  assert.deepEqual(decideStall({ quiet: Infinity, nudges: state }), { action: "none", nudges: state }, "a screen that can't be read: no typing, count kept");
});

test("nudges are spaced by the threshold and stop at the limit", () => {
  // Nudged 10 minutes ago, and the screen hasn't moved since before the stretch began.
  let state = nudged(1, 10);
  assert.deepEqual(decideStall({ quiet: 25, nudges: state }), { action: "none", nudges: state }, "too soon after the last one");

  state = nudged(1, 15);
  const second = decideStall({ quiet: 30, nudges: state });
  assert.equal(second.action, "nudge");
  assert.equal(second.minutes, 30, "counted from when the screen first went still");
  assert.deepEqual(second.nudges, { count: 2, lastAt: NOW, since: state.since });

  state = nudged(2, 15);
  assert.equal(decideStall({ quiet: 45, nudges: state }).nudges.count, 3);

  state = nudged(3, 14);
  assert.equal(decideStall({ quiet: 59, nudges: state }).action, "none", "the last nudge gets a full threshold too");
  state = nudged(3, 15);
  assert.deepEqual(decideStall({ quiet: 60, nudges: state }), { action: "escalate", minutes: 60, count: 3, nudges: null });

  assert.equal(decideStall({ quiet: 30, nudges: nudged(1, 15) }, { ...STALL, stallNudges: 1 }).action, "escalate", "the limit is configurable");
  assert.equal(decideStall({ quiet: 15 }, { ...STALL, stallNudges: 0 }).action, "escalate", "no nudges: straight to the owner");
});

test("an answer to the nudge doesn't end the quiet stretch, but real activity does", () => {
  // The nudge was typed 15 minutes ago; the session said one line a minute later and went still again.
  let state = nudged(1, 15);
  const answered = decideStall({ quiet: 14, nudges: state });
  assert.deepEqual(answered, { action: "none", nudges: state }, "not still for a threshold yet, and the count is kept");
  state = nudged(1, 16);
  assert.equal(decideStall({ quiet: 15, nudges: state }).nudges.count, 2, "a threshold after its answer, it's nudged again");
  state = nudged(3, 16);
  assert.equal(decideStall({ quiet: 15, nudges: state }).action, "escalate", "three answers and no work reach the owner");

  // The session went back to work: its screen was still changing well after the nudge.
  state = nudged(2, 20);
  assert.deepEqual(decideStall({ quiet: 0, nudges: state }), { action: "none", nudges: null }, "working now");
  assert.deepEqual(decideStall({ quiet: 10, nudges: state }), { action: "none", nudges: null }, "worked for 10 minutes, then stopped");
  const again = decideStall({ quiet: 15, nudges: nudged(3, 30) });
  assert.equal(again.action, "nudge", "a new stretch starts at the first nudge, not at the owner");
  assert.equal(again.nudges.count, 1);
  assert.equal(again.minutes, 15);
});

test("the messages say how long and how many", () => {
  assert.match(runner.stallNudge({ id: 7 }, 15.4), /^Runner check: this session has been quiet for 15 minutes and CC-7 isn't finished\..*ask_human/);
  assert.match(runner.stallQuestion(60.2, 3), /^The session went quiet 60 minutes ago and 3 nudges didn't/);
  assert.match(runner.stallQuestion(15, 1), /and 1 nudge didn't/);
});

const typedInto = (w) =>
  readFileSync(join(home, "calls.log"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
    .filter(([cmd, , ref]) => cmd === "send" && ref === w.ref).map((args) => args.at(-1));
const events = (t, kind) => db(`task_events?task_id=eq.${t.id}&kind=eq.${kind}&select=body&order=id`);
// A threshold of a second: longer than a nudge takes to type and record, so the next look is too soon.
const STALL_MS = 1000;
const QUICK = { stallMinutes: STALL_MS / MIN, stallNudges: 2, stallReplyMinutes: STALL_MS / 5 / MIN };
const stalled = () => new Promise((r) => setTimeout(r, STALL_MS * 1.2));

test("a quiet session is nudged, then handed to the owner", async () => {
  const s = await session();
  const [t] = await tasks();
  const check = () => runner.checkStalled(t, s.window.ref, 0, QUICK);

  assert.equal(await check(), "none", "first look");
  await stalled();
  assert.equal(await check(), "nudge");
  assert.equal(await check(), "none", "not again straight away");
  assert.equal(typedInto(s.window).length, 1);
  assert.match(typedInto(s.window)[0], new RegExp(`^Runner check: .* CC-${s.id} isn't finished`));
  assert.equal(await statusOf(s), "in_progress");

  await stalled();
  assert.equal(await check(), "nudge");
  await stalled();
  assert.equal(await check(), "escalate");
  assert.equal(typedInto(s.window).length, 2, "nothing is typed when it goes to the owner");
  const [now] = await db(`tasks?id=eq.${s.id}&select=status,question`);
  assert.equal(now.status, "needs_you");
  assert.match(now.question, /^The session went quiet \d+ minutes ago and 2 nudges didn't/);
  assert.deepEqual((await events(s, "note")).map((e) => e.body.slice(0, 37)), ["runner nudged the session (1 of 2): i", "runner nudged the session (2 of 2): i"]);
  assert.equal((await events(s, "question")).at(-1).body, now.question);
});

test("a session that goes back to work starts a new count", async () => {
  const s = await session();
  const [t] = await tasks();
  const check = () => runner.checkStalled(t, s.window.ref, 0, QUICK);

  await check();
  await stalled();
  assert.equal(await check(), "nudge");
  await stalled();
  assert.equal(await check(), "nudge");
  await stalled();
  s.window.screen = "✻ Generating the voiceover… (3s)";
  show();
  assert.equal(await check(), "none", "working");
  await stalled();
  assert.equal(await check(), "nudge", "quiet again: a nudge, not the owner");
  assert.equal(await statusOf(s), "in_progress");
});

test("a task that has just asked something isn't nudged out of needs_you", async () => {
  const s = await session();
  const [stale] = await tasks();
  await runner.checkStalled(stale, s.window.ref, 0, QUICK);
  await stalled();
  // The session's hook moved it after this poll read the tasks.
  await db(`tasks?id=eq.${s.id}`, { method: "PATCH", body: { status: "needs_you", question: "Which cut?" } });
  assert.equal(await runner.checkStalled(stale, s.window.ref, 0, QUICK), "none");
  assert.deepEqual(typedInto(s.window), []);
  assert.equal((await db(`tasks?id=eq.${s.id}&select=question`))[0].question, "Which cut?");
});

test("the poll leaves working, waiting and review sessions alone at the default threshold", async () => {
  const working = await session();
  const asked = await session({ status: "needs_you", question: "Which cut?" });
  const published = await session();
  await publish(published);
  await dispatch();
  await idle();
  await dispatch();
  for (const s of [working, asked, published]) assert.deepEqual(typedInto(s.window), []);
});

test("a requester's email reply is typed in as theirs and doesn't answer the owner's question", () => {
  const reply = { author: "external", author_name: "Dana Client", body: "replied by email: > still broken" };
  const typed = runner.formatComments([reply, { author: "me", body: "go ahead" }]);
  assert.match(typed, /^Dana Client \(the requester, not .+\) replied by email: > still broken \| .+ on the board: go ahead$/);
  assert.equal(runner.answersQuestion([reply]), false);
  assert.equal(runner.answersQuestion([reply, { author: "reviewer", body: "Approved" }]), true);
});

// Runs the sign-in lines a session's script starts with, against a fake Keychain and a fake infisical
// whose token names the client id it was given.
function signIn(teamKey, keychain) {
  const bin = mkdtempSync(join(tmpdir(), "cc-secrets-test-"));
  writeFileSync(
    join(bin, "security"),
    `#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = "-s" ] && name="$2"; shift; done\ncase "$name" in\n${Object.entries(keychain)
      .map(([name, value]) => `  ${JSON.stringify(name)}) echo ${JSON.stringify(value)};;\n`)
      .join("")}  *) exit 44;;\nesac\n`,
  );
  writeFileSync(join(bin, "infisical"), `#!/bin/sh\necho "a.$INFISICAL_UNIVERSAL_AUTH_CLIENT_ID.z"\n`);
  for (const f of ["security", "infisical"]) chmodSync(join(bin, f), 0o755);
  try {
    return execFileSync("/bin/zsh", ["-c", `${runner.machineSecretsLogin(teamKey)}\nprint -n -- "$INFISICAL_TOKEN"`], {
      env: { PATH: `${bin}:/usr/bin:/bin` },
      encoding: "utf8",
    });
  } finally {
    rmSync(bin, { recursive: true });
  }
}

test("a session signs in with its team's Infisical identity, else the machine's", () => {
  const plain = { "infisical client id": "shared", "infisical client secret": "s" };
  const both = { ...plain, "infisical client id acme": "acme-id", "infisical client secret acme": "s" };
  assert.equal(signIn("acme", both), "a.acme-id.z");
  assert.equal(signIn("other", both), "a.shared.z");
  assert.equal(signIn(undefined, both), "a.shared.z");
  assert.equal(signIn("acme", plain), "a.shared.z");
  assert.equal(signIn("acme", {}), "");
  // A team's pair that is only half there isn't used.
  assert.equal(signIn("acme", { ...plain, "infisical client id acme": "acme-id" }), "a.shared.z");
  // A key that isn't a plain slug never reaches the script.
  assert.doesNotMatch(runner.machineSecretsLogin('x"; touch /tmp/pwned; "'), /pwned/);
});

// ---------- Tabs ----------

const calls = () => readFileSync(join(home, "calls.log"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
const tabs = (t, ...titles) => {
  t.window.tabs = titles.map((title, i) => ({ ref: `surface:${t.id}${i}`, type: "terminal", title }));
  show();
};
const say = (t) => db("task_comments", { method: "POST", body: { task_id: t.id, author: "me", body: "Make it louder" } });

test("a message goes to the session's own tab, not whichever is showing", async () => {
  const t = await session();
  tabs(t, "My own chat", `* CC-${t.id} Cut`);
  await say(t);
  await dispatch();
  const sent = calls().filter(([c]) => c === "send" || c === "send-key");
  assert.ok(sent.length >= 2);
  for (const c of sent) assert.equal(c[c.indexOf("--surface") + 1], `surface:${t.id}1`);
});

test("when the tab can't be told, nothing is typed and the message waits", async () => {
  const t = await session();
  tabs(t, "My own chat", "Another chat");
  await say(t);
  await dispatch();
  assert.equal(calls().filter(([c]) => c === "send").length, 0);
  const [c] = await db(`task_comments?task_id=eq.${t.id}&select=delivered_at`);
  assert.equal(c.delivered_at, null);
});

test("closing a task's shared window closes only its tab", async () => {
  const t = await session();
  tabs(t, "My own chat", `CC-${t.id} Cut`);
  await db(`tasks?id=eq.${t.id}`, { method: "PATCH", body: { status: "cancelled" } });
  await runner.closeFinished(workspacesOf(), new Set());
  const closed = calls().filter(([c]) => c.startsWith("close-"));
  assert.deepEqual(closed, [["close-surface", "--workspace", t.window.ref, "--surface", `surface:${t.id}1`]]);
});

test("taskTab: CC-36 is not CC-362, and a lone tab needs no name", () => {
  const tree = (...titles) => ({ windows: [{ workspaces: [{ ref: "workspace:1", title: "CC-36 x", panes: [{ surfaces: titles.map((title, i) => ({ ref: `surface:${i}`, type: "terminal", title })) }] }] }] });
  assert.deepEqual(runner.taskTab(tree("CC-362 x", "chat"), "workspace:1"), { surface: null, shared: true });
  assert.deepEqual(runner.taskTab(tree("zsh"), "workspace:1"), { surface: "surface:0", shared: false });
});

// ---------- Capacity ----------

const flow = (round = 1) => ({ external_ref: { source: "flow", id: `flow-${stamp}-${++counter}/r${round}` } });
const starts = async (t) => (await statusOf(t)) === "in_progress";

test("low disk holds new edits but not fixes; lower still holds everything", async () => {
  const fresh = await task(flow()), fix = await task(flow(2));
  await dispatch(50);
  assert.deepEqual([await starts(fresh), await starts(fix)], [false, false]);
  await dispatch(80);
  assert.deepEqual([await starts(fresh), await starts(fix)], [false, true]);
});

test("holdReason: twenty unreviewed cuts hold new edits only", () => {
  const room = { free: 500, unreviewed: 20 };
  assert.match(runner.holdReason(flow(), room), /waiting for review/);
  for (const t of [flow(2), { ...flow(), session_id: "x" }, {}]) assert.equal(runner.holdReason(t, room), null);
  assert.equal(runner.holdReason(flow(), { free: 500, unreviewed: 19 }), null);
});

test("a parked cut stays in progress, and its decision queues it", async () => {
  const t = await session(flow());
  await publish(t);
  await runner.parkWaiting(await tasks(), workspacesOf(), 0.0001); // first look: starts the clock
  await idle();
  await runner.parkWaiting(await tasks(), workspacesOf(), 0.0001);
  assert.ok(calls().some(([c]) => c === "close-workspace"));
  windows = []; show();
  await dispatch();
  assert.equal(await statusOf(t), "in_progress");
  await say(t);
  await dispatch();
  assert.equal(await statusOf(t), "ready");
  await dispatch();
  assert.equal(await statusOf(t), "in_progress");
  assert.equal(calls().filter(([c, ...a]) => c === "new-workspace" && a.includes("--command")).length, 1); // not the spare "Runner home"
});

test("parking leaves other work, and cuts with an unread comment, alone", async () => {
  const plain = await session();
  const edit = await session(flow());
  await publish(plain); await publish(edit); await say(edit);
  for (let i = 0; i < 2; i++) { await runner.parkWaiting(await tasks(), workspacesOf(), 0.0001); await idle(); }
  assert.ok(!calls().some(([c]) => c.startsWith("close-")));
});

test("packNames takes only plain folder names", () => {
  const links = [{ url: "file:///U/a/flixr-packs/zyg/brush-test-45s/deliver" }, { url: "file:///x/flixr-packs/zyg/a;b" }, { url: "https://x.y" }];
  assert.deepEqual(runner.packNames({ links }), ["brush-test-45s"]);
});

// ---------- The evening PR review (pr_review = 'daily') ----------

const pr = (n, repo = "acme/app") => ({ title: `PR #${n}`, url: `https://github.com/${repo}/pull/${n}` });
// Thursday and Saturday, local time.
const at = (day, hour) => new Date(2030, 0, day, hour, 30);
const THU = 3;
const SAT = 5;
let reviewDay = 10; // each test takes its own Thursday, since a team is looked at once a day per machine
const nextThursday = () => (reviewDay += 7);

async function dailyProject() {
  const name = `Daily ${stamp}`;
  const [existing] = await db(`projects?name=eq.${encodeURIComponent(name)}&select=name`);
  if (!existing) await db("projects", { method: "POST", body: { name, team_id: team.id, pr_review: "daily" } });
  return name;
}
const batches = () => db(`tasks?team_id=eq.${team.id}&labels=cs.{pr-review-batch}&select=*`);
// What gh would say, without asking it.
const fakeGh = (states = {}, more = {}) => async (p) => ({ state: states[p.number] ?? "OPEN", isDraft: p.number === 99, title: `Change ${p.number}`, baseRefName: "staging", author: { login: "Owner" }, createdAt: "2030-01-01T00:00:00Z", ...more[p.number] });
const me = async () => "owner";
const noPrs = async () => ({ defaultBranch: "main", merged: [], open: [] });
const fakeBase = async () => "staging";
// The test evenings are years ahead, so look back far enough to see the tasks made today.
// Most tests aren't about how new a PR is, so their window is wide open.
const config = { dailyReviewHour: 18, dailyReviewDays: 10000, prWindowHours: 1e6 };

test("linkedPrs: each PR once, oldest task first, none from agents still at work", () => {
  const prs = runner.linkedPrs([
    { id: 3, kind: "agent", status: "done", links: [pr(12), { url: "file:///x" }] },
    { id: 1, kind: "agent", status: "done", links: [pr(10), pr(12)] },
    { id: 2, kind: "agent", status: "in_progress", links: [pr(11)] },
    { id: 4, kind: "human", status: "ready", links: [pr(13, "acme/api")] },
    { id: 5, kind: "agent", status: "cancelled", links: [pr(14)] },
  ]);
  assert.deepEqual(prs.map((p) => `${p.repo}#${p.number} CC-${p.task}`), ["acme/app#10 CC-1", "acme/app#12 CC-1", "acme/api#13 CC-4"]);
});

test("the evening review is queued once, on weekday evenings, with the open PRs only", async () => {
  const project = await dailyProject();
  await task({ project, status: "done", links: [pr(1)] });
  await task({ project, status: "done", links: [pr(2), pr(99)] });
  await task({ project, status: "in_progress", links: [pr(3)] });
  await task({ status: "done", links: [pr(4)] }); // not in a daily project
  const opts = { me, repoPrs: noPrs, prInfo: fakeGh({ 2: "MERGED" }), repoBase: fakeBase, config };
  const day = nextThursday();

  assert.equal((await runner.queueDailyReviews({ ...opts, now: at(day, 17) })).length, 0, "before 6pm");
  assert.equal((await runner.queueDailyReviews({ ...opts, now: at(day + SAT - THU, 19) })).length, 0, "Saturday");
  const [queued] = await runner.queueDailyReviews({ ...opts, now: at(day, 18) });
  assert.ok(queued);
  assert.equal(queued.status, "ready");
  assert.deepEqual(queued.labels, ["pr-review-batch"]);
  assert.match(queued.description, /pull\/1: Change 1/);
  assert.doesNotMatch(queued.description, /pull\/(2|3|4|99)\b/);
  assert.equal((await runner.queueDailyReviews({ ...opts, now: at(day, 20) })).length, 0, "already queued");
  assert.equal((await batches()).length, 1);
});

test("a second runner can't queue the same evening's review", async () => {
  const project = await dailyProject();
  await task({ project, status: "done", links: [pr(1)] });
  const day = new Date(2030, 0, nextThursday()).toLocaleDateString("en-CA");
  const batch = { title: "Review", kind: "agent", status: "ready", team_id: team.id, labels: ["pr-review-batch"], scheduled_on: day, source: "test" };
  await db("tasks", { method: "POST", body: batch });
  await assert.rejects(db("tasks", { method: "POST", body: batch }), /23505|duplicate key/);
});

test("an evening with no open PRs queues nothing", async () => {
  const project = await dailyProject();
  await task({ project, status: "done", links: [pr(5)] });
  const queued = await runner.queueDailyReviews({ me, repoPrs: noPrs, prInfo: fakeGh({ 5: "CLOSED" }), repoBase: fakeBase, config, now: at(nextThursday(), 18) });
  assert.equal(queued.length, 0);
  assert.equal((await batches()).length, 0);
});

// ---------- The evening PR report ----------

const reports = () => db(`pr_reports?team_id=eq.${team.id}&order=id&select=*`);
// What gh would say about a repo.
const fakeRepoPrs = (calls = []) => async (slug, since) => {
  calls.push({ slug, since });
  return {
    defaultBranch: "main",
    merged: [{ number: 20, title: "Merged change", url: `https://github.com/${slug}/pull/20`, baseRefName: "staging", author: { login: "owner" }, mergedAt: "2030-01-10T02:00:00Z" }],
    open: [
      { number: 21, title: "Waiting change", url: `https://github.com/${slug}/pull/21`, baseRefName: "staging", author: { login: "owner" }, isDraft: false, createdAt: "2030-01-09T00:00:00Z", statusCheckRollup: [{ conclusion: "SUCCESS" }] },
      { number: 22, title: "Promotion", url: `https://github.com/${slug}/pull/22`, baseRefName: "main", author: { login: "owner" }, isDraft: false, createdAt: "2030-01-09T00:00:00Z", statusCheckRollup: [] },
      { number: 23, title: "Half done", url: `https://github.com/${slug}/pull/23`, baseRefName: "staging", author: { login: "owner" }, isDraft: true, createdAt: "2030-01-09T00:00:00Z", statusCheckRollup: [{ status: "IN_PROGRESS", conclusion: "" }] },
    ],
  };
};

test("checksOf reads gh's rollup as one word", () => {
  assert.equal(runner.checksOf([]), "none");
  assert.equal(runner.checksOf([{ conclusion: "SUCCESS" }, { state: "SUCCESS" }, { conclusion: "SKIPPED" }]), "passing");
  assert.equal(runner.checksOf([{ conclusion: "SUCCESS" }, { status: "IN_PROGRESS", conclusion: "" }]), "running");
  assert.equal(runner.checksOf([{ conclusion: "FAILURE" }, { status: "IN_PROGRESS", conclusion: "" }]), "failing");
});

test("the evening report lists what merged and what's open, once, after the review has finished", async () => {
  await dailyProject();
  const slug = `acme/report-${stamp}`;
  await db("repos", { method: "POST", body: { team_id: team.id, name: `report-${stamp}`, path: `/tmp/report-${stamp}`, github_url: `https://github.com/${slug}.git` } });
  await task({ status: "done", links: [pr(21, slug)] }); // in no project: still named as where the PR came from
  const day = nextThursday();
  const [batch] = await db("tasks", {
    method: "POST",
    body: { title: "Review", kind: "agent", status: "in_progress", team_id: team.id, labels: ["pr-review-batch"], scheduled_on: new Date(2030, 0, day).toLocaleDateString("en-CA"), source: "test" },
  });
  const calls = [];
  const opts = { me, repoPrs: fakeRepoPrs(calls), config: { ...config, reportWaitHours: 3 } };

  assert.equal((await runner.writeDailyReports({ ...opts, now: at(day, 17) })).length, 0, "before 6pm");
  assert.equal((await runner.writeDailyReports({ ...opts, now: at(day, 19) })).length, 0, "the review is still running");
  await db(`tasks?id=eq.${batch.id}`, { method: "PATCH", body: { status: "done" } });
  await db("task_events", { method: "POST", body: { task_id: batch.id, kind: "status", body: "done: **Merged:** #20. **Held:** none.", actor: "claude" } });
  const [report] = await runner.writeDailyReports({ ...opts, now: at(day, 19) });
  assert.ok(report);
  assert.equal(report.notes, "**Merged:** #20. **Held:** none.");
  assert.match(calls.at(-1).since, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);

  const by = Object.fromEntries(report.items.map((i) => [i.number, i]));
  assert.equal(by[20].state, "merged");
  assert.deepEqual([by[21].state, by[21].checks, by[21].mergeable, by[21].local], ["open", "passing", true, `/tmp/report-${stamp}`]);
  assert.equal(typeof by[21].task, "number");
  assert.equal(by[22].mergeable, false, "into the default branch: the owner's to merge");
  assert.deepEqual([by[23].draft, by[23].checks, by[23].mergeable], [true, "running", false]);

  assert.equal((await runner.writeDailyReports({ ...opts, now: at(day, 20) })).length, 0, "already written");
  assert.equal((await reports()).length, 1);
});

test("a review that runs late doesn't hold the report up all night, and a quiet evening writes none", async () => {
  await dailyProject();
  const day = nextThursday();
  await db("tasks", {
    method: "POST",
    body: { title: "Review", kind: "agent", status: "in_progress", team_id: team.id, labels: ["pr-review-batch"], scheduled_on: new Date(2030, 0, day).toLocaleDateString("en-CA"), source: "test" },
  });
  const before = (await reports()).length;
  const [late] = await runner.writeDailyReports({ me, repoPrs: fakeRepoPrs(), config: { ...config, reportWaitHours: 3 }, now: at(day, 21) });
  assert.match(late.notes, /still running/);
  assert.equal((await reports()).length, before + 1);

  const quiet = async () => ({ defaultBranch: "main", merged: [], open: [] });
  assert.equal((await runner.writeDailyReports({ me, repoPrs: quiet, config: { ...config, reportWaitHours: 3 }, now: at(nextThursday(), 18) })).length, 0);
  assert.equal((await reports()).length, before + 1);
});

test("a team can name the repos its evenings cover", async () => {
  const repos = [{ name: "App" }, { name: "site" }];
  assert.deepEqual(runner.prRepos({ pr_repos: [] }, repos), repos);
  assert.deepEqual(runner.prRepos({ pr_repos: [" app "] }, repos), [{ name: "App" }]);

  const project = await dailyProject();
  const [kept, other] = [`acme/kept-${stamp}`, `acme/other-${stamp}`];
  for (const slug of [kept, other]) {
    await db("repos", { method: "POST", body: { team_id: team.id, name: slug.split("/")[1], path: `/tmp/${slug.split("/")[1]}`, github_url: `https://github.com/${slug}` } });
  }
  await task({ project, status: "done", links: [pr(31, kept), pr(32, other)] });
  await db(`teams?id=eq.${team.id}`, { method: "PATCH", body: { pr_repos: [`kept-${stamp}`] } });
  try {
    const day = nextThursday();
    const [queued] = await runner.queueDailyReviews({ me, repoPrs: noPrs, prInfo: fakeGh(), repoBase: fakeBase, config, now: at(day, 18) });
    assert.match(queued.description, /pull\/31:/);
    assert.doesNotMatch(queued.description, /pull\/32:/);
    await db(`tasks?id=eq.${queued.id}`, { method: "PATCH", body: { status: "done" } });
    const calls = [];
    await runner.writeDailyReports({ me, repoPrs: fakeRepoPrs(calls), config: { ...config, reportWaitHours: 3 }, now: at(day, 19) });
    assert.deepEqual(calls.map((c) => c.slug), [kept]);
  } finally {
    await db(`teams?id=eq.${team.id}`, { method: "PATCH", body: { pr_repos: [] } });
  }
});

test("the evenings are about the owner's own PRs, and only the new ones", async () => {
  const thu = new Date(2030, 0, nextThursday(), 18);
  assert.equal(thu.getTime() - runner.prWindowStart(thu, { prWindowHours: 24 }), 24 * 3600000);
  const mon = new Date(thu.getTime() + 4 * 86400000);
  assert.equal(mon.getTime() - runner.prWindowStart(mon, { prWindowHours: 24 }), 72 * 3600000, "Monday reaches back over the weekend");

  const project = await dailyProject();
  const ago = (h) => new Date(thu.getTime() - h * 3600000).toISOString();
  await task({ project, status: "done", links: [pr(41), pr(42), pr(43)] });
  const late = await task({ project, status: "done", links: [pr(44)] }); // still at work last night, finished since
  await db(`tasks?id=eq.${late.id}`, { method: "PATCH", body: { completed_at: ago(20) } });
  const narrow = { ...config, prWindowHours: 24 };
  const gh = fakeGh({}, {
    41: { createdAt: ago(2) },
    42: { createdAt: ago(2), author: { login: "teammate" } },
    43: { createdAt: ago(30) },
    44: { createdAt: ago(25) },
  });
  const [queued] = await runner.queueDailyReviews({ me, prInfo: gh, repoBase: fakeBase, config: narrow, now: thu });
  assert.match(queued.description, /pull\/41:/);
  assert.match(queued.description, /pull\/44:/, `CC-${late.id} finished inside the window`);
  assert.doesNotMatch(queued.description, /pull\/(42|43):/);
  await db(`tasks?id=eq.${queued.id}`, { method: "PATCH", body: { status: "done" } });

  const slug = `acme/mine-${stamp}`;
  await db("repos", { method: "POST", body: { team_id: team.id, name: `mine-${stamp}`, path: `/tmp/mine-${stamp}`, github_url: `https://github.com/${slug}` } });
  const one = (number, login, more) => ({ number, title: `PR ${number}`, url: `https://github.com/${slug}/pull/${number}`, baseRefName: "staging", author: { login }, ...more });
  const repoPrs = async (s) =>
    s === slug
      ? {
          defaultBranch: "main",
          merged: [one(51, "owner", { mergedAt: ago(1) }), one(52, "teammate", { mergedAt: ago(1) })],
          open: [one(53, "Owner", { createdAt: ago(3), statusCheckRollup: [] }), one(54, "owner", { createdAt: ago(200), statusCheckRollup: [] }), one(55, "teammate", { createdAt: ago(3), statusCheckRollup: [] })],
        }
      : { defaultBranch: "main", merged: [], open: [] };
  // The review also takes the owner's new PRs that no daily-project task links, unless a session is still on one.
  await task({ status: "in_progress", links: [pr(56, slug)] });
  const listing = async (s) => {
    const r = await repoPrs(s);
    return s === slug ? { ...r, open: [...r.open, one(56, "owner", { createdAt: ago(1), statusCheckRollup: [] }), one(57, "owner", { createdAt: ago(1), isDraft: true })] } : r;
  };
  const fri = new Date(thu.getTime() + 86400000);
  const [second] = await runner.queueDailyReviews({ me, prInfo: gh, repoPrs: listing, repoBase: fakeBase, config: { ...narrow, prWindowHours: 48 }, now: fri });
  assert.match(second.description, new RegExp(`${slug}/pull/53: PR 53 · local repo /tmp/mine-${stamp}`));
  assert.doesNotMatch(second.description, /pull\/(54|55|56|57):/);
  await db(`tasks?id=eq.${second.id}`, { method: "PATCH", body: { status: "done" } });

  const [report] = await runner.writeDailyReports({ me, repoPrs, config: { ...narrow, reportWaitHours: 3 }, now: thu });
  assert.deepEqual(report.items.map((i) => i.number).sort(), [51, 53]);
});

test("daily projects' sessions open the PR and leave the merging to the evening", () => {
  const text = runner.codeChanges({ id: 7, labels: [] }, { base: "staging" }, { name: "Eng", pr_review: "daily" });
  assert.match(text, /--base staging/);
  assert.match(text, /Don't merge it and don't queue a review/);
  const batch = runner.batchReview({ id: 8, labels: ["pr-review-batch"] });
  assert.match(batch, /not the repo's default branch/);
  assert.match(batch, /Decide on <N> held PR/);
  assert.ok(runner.isBatchReview({ labels: ["pr-review-batch"] }));
});

// ---------- Support: the follow-up once promised work has landed ----------

const SUPPORT_INBOX = `follow-${stamp}@support.example`;
let supportThreads = 0;
async function supportThread(fields = {}, draft = { follow_up: true }) {
  if (!supportThreads) await db("support_inboxes", { method: "POST", body: { inbox_id: SUPPORT_INBOX, team_id: team.id, linear_team: "SUP" } });
  const id = `follow-${stamp}-${++supportThreads}`;
  const [t] = await db("tasks", { method: "POST", body: {
    title: "Bug: Surveys missing", kind: "human", status: "ready", team_id: team.id, source: "email", labels: ["support", "bug"],
    external_ref: { source: "email", id, inbox_id: SUPPORT_INBOX, message_id: `<${id}@mail>` }, ...fields,
  } });
  await db("support_tickets", { method: "POST", body: { task_id: t.id } });
  if (draft) await db("email_drafts", { method: "POST", body: { task_id: t.id, inbox_id: SUPPORT_INBOX, thread_id: id, in_reply_to: `<${id}@mail>`, body: "Hi,\n\nA fix is in progress.", status: "sent", sent_at: new Date().toISOString(), ...draft } });
  return t;
}
const threadOf = async (t) => (await db(`support_threads?task_id=eq.${t.id}&select=desired,owed,follow_up_queued_at`))[0];
const taskOf = async (t) => (await db(`tasks?id=eq.${t.id}&select=kind,status`))[0];
const landedWhen = (states) => async (p) => states[p.number] ?? "open";
const noLinear = async () => null; // no credentials: the board's statuses decide

test("a reply that promised a fix keeps the thread open until the fix lands, then an agent drafts the follow-up", async () => {
  const promised = await supportThread({ links: [pr(71)] });
  const answered = await supportThread({ links: [pr(72)] }, { follow_up: false });
  assert.deepEqual([(await threadOf(promised)).desired, (await threadOf(promised)).owed], ["With engineering", true]);
  assert.deepEqual([(await threadOf(answered)).desired, (await threadOf(answered)).owed], ["Resolved", false]);

  // Merged into staging only, or still open: nothing yet.
  assert.deepEqual(await runner.queueSupportFollowUps({ issues: noLinear, landed: landedWhen({}) }), []);
  assert.deepEqual(await taskOf(promised), { kind: "human", status: "ready" });

  assert.deepEqual(await runner.queueSupportFollowUps({ issues: noLinear, landed: landedWhen({ 71: "landed", 72: "landed" }) }), [promised.id]);
  assert.deepEqual(await taskOf(promised), { kind: "agent", status: "ready" });
  assert.deepEqual(await taskOf(answered), { kind: "human", status: "ready" });
  const [note] = await db(`task_comments?task_id=eq.${promised.id}&select=author,for_agent,body`);
  assert.deepEqual([note.author, note.for_agent], ["claude", true]);
  assert.match(note.body, /PR #71.*draft_reply/s);
  assert.match(runner.formatComments([note]), /^Control Center: The work for this thread/);
  assert.equal(runner.answersQuestion([note]), false);

  // Once per reply, even when the agent hands it back without a draft.
  await db(`tasks?id=eq.${promised.id}`, { method: "PATCH", body: { kind: "human", status: "ready" } });
  assert.deepEqual(await runner.queueSupportFollowUps({ issues: noLinear, landed: landedWhen({ 71: "landed" }) }), []);

  // The follow-up it drafts is a draft like any other, and sending it resolves the thread.
  await db("email_drafts", { method: "POST", body: { task_id: promised.id, inbox_id: SUPPORT_INBOX, thread_id: promised.external_ref.id, in_reply_to: "<x@mail>", body: "Hi,\n\nThis is fixed." } });
  assert.equal((await threadOf(promised)).desired, "Reply ready");
  await db(`email_drafts?task_id=eq.${promised.id}&status=eq.draft`, { method: "PATCH", body: { status: "sent", sent_at: new Date(Date.now() + 1000).toISOString() } });
  assert.deepEqual([(await threadOf(promised)).desired, (await threadOf(promised)).owed], ["Resolved", false]);
});

test("the follow-up waits for every PR and ticket, and marking the task done is enough without one", async () => {
  const two = await supportThread({ links: [pr(81), pr(82)] });
  const ticketed = await supportThread();
  const [work] = await db("tasks", { method: "POST", body: { title: "Send late surveys", kind: "agent", status: "in_progress", team_id: team.id, parent_id: ticketed.id, links: [pr(83)] } });
  const byHand = await supportThread();
  const abandoned = await supportThread({ links: [pr(84)] });
  // Marked done while its ticket's work is still going: not yet.
  const early = await supportThread({ status: "done" });
  const [later] = await db("tasks", { method: "POST", body: { title: "Change the message", kind: "agent", status: "in_progress", team_id: team.id, parent_id: early.id } });
  const gh = landedWhen({ 81: "landed", 83: "landed", 84: "closed" });

  assert.deepEqual(await runner.queueSupportFollowUps({ issues: noLinear, landed: gh }), []);

  await db(`tasks?id=eq.${work.id}`, { method: "PATCH", body: { status: "done" } });
  await db(`tasks?id=eq.${byHand.id}`, { method: "PATCH", body: { status: "done" } });
  assert.deepEqual((await runner.queueSupportFollowUps({ issues: noLinear, landed: gh })).sort(), [ticketed.id, byHand.id].sort());
  assert.match((await db(`task_comments?task_id=eq.${byHand.id}&select=body`))[0].body, /^This task was marked done\./);
  assert.deepEqual(await taskOf(two), { kind: "human", status: "ready" });
  assert.deepEqual(await taskOf(abandoned), { kind: "human", status: "ready" });
  assert.deepEqual(await taskOf(early), { kind: "human", status: "done" });
  await db(`tasks?id=eq.${later.id}`, { method: "PATCH", body: { status: "done" } });
  assert.deepEqual(await runner.queueSupportFollowUps({ issues: noLinear, landed: gh }), [early.id]);
});

test("closing the work's Linear issue is what sends the follow-up, whatever the board says", async () => {
  const linearUrl = (id) => ({ title: id, url: `https://linear.app/acme/issue/${id}/send-the-surveys` });
  // A person's job, tracked as an issue related to the support ticket, with a task on the board nobody ticks.
  const byHand = await supportThread({ links: [pr(91)] });
  await db(`support_tickets?task_id=eq.${byHand.id}`, { method: "PATCH", body: { identifier: "SUP-91" } });
  const [chore] = await db("tasks", { method: "POST", body: { title: "Send the surveys", kind: "human", status: "ready", team_id: team.id, parent_id: byHand.id, links: [linearUrl("ENG-5")] } });
  // An issue someone related to the ticket by hand in Linear, with no task at all.
  const related = await supportThread();
  await db(`support_tickets?task_id=eq.${related.id}`, { method: "PATCH", body: { identifier: "SUP-92" } });
  const ticket = async (t) => (await db(`support_tickets?task_id=eq.${t.id}&select=linear_id`))[0].linear_id;
  const tickets = { [await ticket(byHand)]: ["ENG-5"], [await ticket(related)]: ["ENG-6", "ENG-7"] };
  const linearSays = (states) => async (ticketId, refs) =>
    [...new Set([...(tickets[ticketId] ?? []), ...refs])].map((identifier) => ({ id: `id-${identifier}`, identifier, state: states[identifier] ?? "started" }));
  const gh = landedWhen({ 91: "landed" });

  // The PR has landed, but the issues are open.
  assert.deepEqual(await runner.queueSupportFollowUps({ landed: gh, issues: linearSays({ "ENG-6": "completed" }) }), []);

  const queued = await runner.queueSupportFollowUps({ landed: gh, issues: linearSays({ "ENG-5": "completed", "ENG-6": "completed", "ENG-7": "canceled" }) });
  assert.deepEqual(queued.sort(), [byHand.id, related.id].sort());
  assert.deepEqual(await taskOf(chore), { kind: "human", status: "done" });
  assert.match((await db(`task_comments?task_id=eq.${byHand.id}&select=body`))[0].body, /^The work for this thread has been merged into production's branch \(PR #91\)\. ENG-5 was closed in Linear\./);
  assert.match((await db(`task_comments?task_id=eq.${related.id}&select=body`))[0].body, /^ENG-6 was closed in Linear\./);
});

test("support report includes older staging blockers, even after a quiet weekday", async () => {
  await dailyProject();
  const name = `digest-${stamp}`;
  await db("repos", { method: "POST", body: { team_id: team.id, name, github_url: `https://github.com/acme/${name}`, path: "/tmp/example" } });
  await db("support_inboxes", { method: "POST", body: { team_id: team.id, inbox_id: name+"@example.test", linear_team: "CGS" } });
  const day = nextThursday();
  const quiet = { me, config, repoPrs: async () => ({ defaultBranch:"main", merged:[], open:[] }) };
  const [empty] = await runner.writeDailyReports({ ...quiet, now: at(day, 18) });
  assert.deepEqual(empty.items, []);
  assert.deepEqual(await runner.writeDailyReports({ ...quiet, now: at(day, 19) }), []);
  assert.deepEqual(await runner.writeDailyReports({ ...quiet, now: at(day+2, 18) }), []);
  const repoPrs = async slug => {
    if (slug !== "acme/"+name) return quiet.repoPrs();
    const pr = {number:7,url:`https://github.com/${slug}/pull/7`,title:"Conflict",author:{login:"owner"},
      createdAt:"2020-01-01T00:00:00Z", baseRefName:"staging",mergeable:"CONFLICTING",reviewDecision:"CHANGES_REQUESTED"};
    return {defaultBranch:"main",merged:[],open:[pr,{...pr,number:8,author:{login:"peer"}},{...pr,number:9,baseRefName:"main"}]};
  };
  const [fri] = await runner.writeDailyReports({ ...quiet, repoPrs, now: at(day+1,18) });
  assert.deepEqual(fri.items.map(i=>[i.number,i.conflict,i.review]),[[7,true,"CHANGES_REQUESTED"]]);
});
