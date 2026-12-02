// Worktree cleanup's sweep for cc-<id> worktrees that tasks.worktree doesn't account for, against the
// local database and throwaway git repos (a bare origin each), so no real checkout is touched and no
// session is started. Never production:
//   CC_SUPABASE_URL=http://127.0.0.1:57721 CC_SERVICE_KEY=<demo key> node --test runner/worktrees.test.mjs

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";

const URL_ = process.env.CC_SUPABASE_URL ?? "";
const KEY = process.env.CC_SERVICE_KEY;
if (!/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(URL_) || !KEY) throw new Error("Set CC_SUPABASE_URL to the local database, and CC_SERVICE_KEY");

// Real paths: git reports them, and macOS's tmpdir is behind a symlink.
const root = realpathSync(mkdtempSync(join(tmpdir(), "cc-worktree-test-")));
// The owner's git config (signing, hooks) stays out of it; the runner's git calls inherit this too.
writeFileSync(join(root, "gitconfig"), "[init]\n\tdefaultBranch = main\n");
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
});
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

async function db(path, { method = "GET", body } = {}) {
  const res = await fetch(`${URL_}/rest/v1/${path}`, {
    method,
    headers: { apikey: KEY, Authorization: `Bearer ${KEY}`, "Content-Type": "application/json", Prefer: "return=representation" },
    body: body && JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
  const text = await res.text();
  return text ? JSON.parse(text) : [];
}

let runner, team;
const stamp = Date.now();
let counter = 0;

// A checkout with an origin to fetch and push to, its main branch pushed.
function repo(name) {
  const path = join(root, `${name}-${++counter}`);
  git(root, "init", "--quiet", "--bare", `${path}.git`);
  git(root, "clone", "--quiet", `${path}.git`, path);
  writeFileSync(join(path, "README.md"), "hello\n");
  git(path, "add", ".");
  git(path, "commit", "--quiet", "-m", "first");
  git(path, "push", "--quiet", "origin", "main");
  return path;
}
// As the runner (or a session) makes them: <repo>/.claude/worktrees/cc-<id> on worktree-cc-<id>.
function worktree(repoPath, id, at = join(repoPath, ".claude", "worktrees", `cc-${id}`)) {
  git(repoPath, "worktree", "add", "--quiet", "--no-track", "-b", `worktree-cc-${id}`, at, "origin/main");
  return at;
}
const branchExists = (repoPath, id) => git(repoPath, "branch", "--list", `worktree-cc-${id}`) !== "";

const task = async (fields = {}) =>
  (await db("tasks", { method: "POST", body: { title: `Worktree test ${++counter}`, kind: "agent", status: "done", team_id: team.id, source: "test", ...fields } }))[0];
const notes = async (t) => (await db(`task_events?task_id=eq.${t.id}&kind=eq.note&select=body&order=id`)).map((e) => e.body);
const recorded = async (t) => (await db(`tasks?id=eq.${t.id}&select=worktree`))[0].worktree;

// Tasks are all touched just now; the sweep looks from CC_ORPHAN_DAYS (3) later unless a test says not.
const LATER = Date.now() + 4 * 86400000;
const sweep = (repos, { workspaces = new Map(), ...options } = {}) => runner.sweepOrphanWorktrees(workspaces, { repos, now: LATER, ...options });

before(async () => {
  runner = await import("./runner.mjs");
  runner.useServiceKey(KEY);
  [team] = await db("teams", { method: "POST", body: { key: `worktree-test-${stamp}`, name: `Worktree test ${stamp}` } });
});

after(async () => {
  await db(`tasks?team_id=eq.${team.id}`, { method: "DELETE" });
  await db(`teams?id=eq.${team.id}`, { method: "DELETE" });
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => db(`tasks?team_id=eq.${team.id}`, { method: "DELETE" }));

test("the porcelain listing is read entry by entry, main checkout first", () => {
  const list = "worktree /r\nHEAD abc\nbranch refs/heads/main\n\nworktree /r/.claude/worktrees/cc-1\nHEAD def\nbranch refs/heads/worktree-cc-1\nlocked\n\nworktree /r/.claude/worktrees/cc-2\nHEAD 123\ndetached\nprunable gitdir file points to non-existent location\n";
  assert.deepEqual(runner.parseWorktrees(list), [
    { path: "/r", locked: false, prunable: false },
    { path: "/r/.claude/worktrees/cc-1", locked: true, prunable: false },
    { path: "/r/.claude/worktrees/cc-2", locked: false, prunable: true },
  ]);
});

test("a finished task's worktree in a second repo is removed, though it was never recorded", async () => {
  const a = repo("career-suite");
  const b = repo("tools");
  // A "Review and merge PR" task the agent worked to the end, left ready.
  const t = await task({ kind: "human", status: "ready" });
  const wt = worktree(b, t.id);

  await sweep([a, b]);
  assert.equal(existsSync(wt), false);
  assert.equal(branchExists(b, t.id), false, "its branch added nothing, so branch -d took it");
  assert.doesNotMatch(git(b, "worktree", "list"), /worktrees\/cc-/);
  assert.deepEqual(await notes(t), [`runner removed worktree ${wt} and branch worktree-cc-${t.id}`]);
  assert.ok(existsSync(join(b, "README.md")), "the main checkout stays");
});

test("removing an unrecorded worktree leaves the recorded one in tasks.worktree", async () => {
  const a = repo("career-suite");
  const b = repo("tools");
  const t = await task();
  const first = worktree(a, t.id);
  const second = worktree(b, t.id);
  await db(`tasks?id=eq.${t.id}`, { method: "PATCH", body: { worktree: second } });
  writeFileSync(join(second, "draft.txt"), "unsaved\n"); // the recorded one has work in it

  await sweep([a, b]);
  assert.equal(existsSync(first), false);
  assert.ok(existsSync(second));
  assert.equal(await recorded(t), second, "a different path stays recorded");

  // And when the recorded one goes, it's cleared.
  rmSync(join(second, "draft.txt"));
  await sweep([a, b]);
  assert.equal(existsSync(second), false);
  assert.equal(await recorded(t), null);
});

test("a worktree with uncommitted or unpushed work is kept, and said so once", async () => {
  const a = repo("career-suite");
  const dirty = await task({ status: "cancelled" });
  const dirtyWt = worktree(a, dirty.id);
  writeFileSync(join(dirtyWt, "notes.md"), "half done\n");
  const local = await task();
  const localWt = worktree(a, local.id);
  writeFileSync(join(localWt, "feature.txt"), "done\n");
  git(localWt, "add", ".");
  git(localWt, "commit", "--quiet", "-m", "feature");

  await sweep([a]);
  await sweep([a]);
  assert.ok(existsSync(dirtyWt) && existsSync(localWt));
  assert.ok(branchExists(a, dirty.id) && branchExists(a, local.id));
  assert.deepEqual(await notes(dirty), [`worktree kept: uncommitted changes (${dirtyWt})`]);
  assert.deepEqual(await notes(local), [`worktree kept: 1 commit(s) on worktree-cc-${local.id} were never pushed (${localWt})`]);
});

test("a task with a window open, being worked on or touched lately is left alone", async () => {
  const a = repo("career-suite");
  const open = await task();
  const working = await task({ status: "in_progress" });
  const asking = await task({ status: "needs_you" });
  const recent = await task();
  const paths = [open, working, asking, recent].map((t) => worktree(a, t.id));

  // Now: every task was updated moments ago, inside CC_ORPHAN_DAYS.
  await runner.sweepOrphanWorktrees(new Map(), { repos: [a] });
  await sweep([a], { orphanDays: 30 });
  assert.ok(paths.every((p) => existsSync(p)), "updated within the window");
  assert.deepEqual(await notes(recent), []);

  // Days later: still not while its window is open or the task is live.
  await sweep([a], { workspaces: new Map([[open.id, "workspace:1"]]) });
  assert.ok(paths.slice(0, 3).every((p) => existsSync(p)), "window open, in progress, needs you");
  for (const t of [open, working, asking]) assert.deepEqual(await notes(t), []);
  assert.equal(existsSync(paths[3]), false, "the quiet one goes");
});

test("only cc-<id> worktrees under the repo's own .claude/worktrees are candidates", async () => {
  const a = repo("career-suite");
  const t = await task();
  const elsewhere = worktree(a, t.id, join(root, `scratch-${counter}`, ".claude", "worktrees", `cc-${t.id}`));
  mkdirSync(join(a, "wt"), { recursive: true });
  git(a, "worktree", "add", "--quiet", "-b", "other", join(a, "wt", `cc-${t.id}`), "origin/main");

  await sweep([a]);
  assert.ok(existsSync(elsewhere));
  assert.ok(existsSync(join(a, "wt", `cc-${t.id}`)));
  assert.ok(existsSync(join(a, "README.md")));
  assert.deepEqual(await notes(t), []);
});
