// The evening PR report's page, against `wrangler dev` and the local database. Never production:
//   CC_SUPABASE_URL=http://127.0.0.1:57721 CC_SERVICE_KEY=<demo key> node --test mcp/test/pr-report.test.mjs
// The Worker is expected at http://localhost:8787 (CC_WORKER_URL to change it). The runner writes
// reports; here a row stands in for one. (Its Slack announcement is checked in support.test.mjs,
// which has the fake Slack.)

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createClient } from "@supabase/supabase-js";

const local = /^http:\/\/(127\.0\.0\.1|localhost)[:/]/;
const DB_URL = process.env.CC_SUPABASE_URL ?? "";
const KEY = process.env.CC_SERVICE_KEY;
const BASE = process.env.CC_WORKER_URL ?? "http://localhost:8787";
if (!local.test(DB_URL) || !local.test(`${BASE}/`) || !KEY) {
  throw new Error("Set CC_SUPABASE_URL to the local database and CC_SERVICE_KEY, with wrangler dev running");
}

const db = createClient(DB_URL, KEY, { auth: { persistSession: false } });
const run = Date.now().toString(36);
const ok = ({ data, error }) => {
  if (error) throw new Error(error.message);
  return data;
};
const repo = `acme/app-${run}`;
const pr = (number, extra) => ({ repo, number, url: `https://github.com/${repo}/pull/${number}`, title: `Change <${number}>`, base: "staging", task: null, ...extra });
let team, report, source;

before(async () => {
  [team] = ok(await db.from("teams").insert({ key: `prs-${run}`, name: "PR & Test" }).select());
  [source] = ok(await db.from("tasks").insert({ title: "Made the change", kind: "agent", status: "done", team_id: team.id, source: "test" }).select());
  [report] = ok(
    await db
      .from("pr_reports")
      .insert({
        team_id: team.id,
        day: "2030-01-10",
        slack_at: new Date().toISOString(), // not this test's to announce
        notes: "**Held:** #2, a finding on `x`.\n<script>alert(1)</script>",
        items: [
          pr(1, { state: "merged", merged_at: "2030-01-10T02:00:00Z" }),
          pr(2, { state: "open", checks: "passing", opened_at: "2030-01-09T00:00:00Z", local: "/tmp/app", mergeable: true, task: source.id }),
          pr(3, { state: "open", checks: "failing", opened_at: "2030-01-09T00:00:00Z", local: "/tmp/app", mergeable: false, base: "main" }),
        ],
      })
      .select(),
  );
});

after(async () => {
  if (team) await db.from("teams").delete().eq("id", team.id);
});

const page = () => fetch(`${BASE}/prs/${team.key}/${report.token}`).then((r) => r.text());
const merge = (fields, token = report.token) =>
  fetch(`${BASE}/prs/${token}/merge`, { method: "POST", body: new URLSearchParams(fields), redirect: "manual" });
const mergeTasks = async () => ok(await db.from("tasks").select("*").eq("team_id", team.id).contains("labels", ["pr-review"]));

test("the page lists merged and open PRs, with a button only where a merge is allowed", async () => {
  const html = await page();
  assert.match(html, /PR &#38; Test: pull requests/);
  assert.match(html, /Still open \(2\)/);
  assert.match(html, /Merged since the last report \(1\)/);
  assert.equal(html.match(/<button>Merge it<\/button>/g)?.length, 1);
  assert.match(html, /name="number" value="2"/);
  assert.match(html, /yours to merge/);
  assert.match(html, /class="bad">checks failing/);
  assert.match(html, /<strong>Held:<\/strong> #2, a finding on <code>x<\/code>/);
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, new RegExp(`from CC-${source.id}`));
});

test("a wrong link is not found, and the short link goes to the team's", async () => {
  assert.equal((await fetch(`${BASE}/prs/${team.key}/${"x".repeat(40)}`)).status, 404);
  const res = await fetch(`${BASE}/prs/${report.token}`, { redirect: "manual" });
  assert.equal(res.status, 302);
  assert.ok(res.headers.get("location").endsWith(`/prs/${team.key}/${report.token}`));
});

test("\"Merge it\" queues one review-and-merge task for that PR, however often it's pressed", async () => {
  assert.equal((await merge({ repo, number: "3" })).status, 400, "into the default branch");
  assert.equal((await merge({ repo, number: "1" })).status, 400, "already merged");
  assert.equal((await merge({ repo: "someone/else", number: "2" })).status, 400);
  assert.equal((await mergeTasks()).length, 0);

  const res = await merge({ repo, number: "2" });
  assert.equal(res.status, 303);
  assert.ok(res.headers.get("location").endsWith(`/prs/${team.key}/${report.token}`));
  await merge({ repo, number: "2" });
  const tasks = await mergeTasks();
  assert.equal(tasks.length, 1);
  const [task] = tasks;
  assert.equal(task.title, "Review and merge PR #2: Change <2>");
  assert.deepEqual([task.kind, task.status, task.repo, task.parent_id, task.source], ["agent", "ready", "/tmp/app", source.id, "pr-report"]);
  assert.equal(task.links[0].url, pr(2).url);
  assert.match(task.description, /said to merge this into `staging`/);
  assert.match(task.description, /not the repo's default branch/);

  const html = await page();
  assert.doesNotMatch(html, /<button>Merge it<\/button>/);
  assert.match(html, new RegExp(`CC-${task.id}: queued`));
});
