// cc-restore-pack against a stand-in toolkit. No database, network or session:
//   node --test runner/restore-pack.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const BIN = join(dirname(fileURLToPath(import.meta.url)), "bin", "cc-restore-pack");

function setup(body, { inMain = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "cc-restore-"));
  const worktree = join(root, "repo", ".claude", "worktrees", "cc-7");
  const dir = join(root, "task");
  const scripts = join(inMain ? join(root, "repo") : worktree, "scripts");
  for (const d of [worktree, dir, scripts]) mkdirSync(d, { recursive: true });
  writeFileSync(join(dir, "prompt.md"), "the job");
  if (body) writeFileSync(join(scripts, "flixr.py"), `import sys, time\nCOMMANDS = ["restore"]\n${body}\n`);
  const go = (id = "7", env = {}, names = []) => execFileSync(BIN, [id, worktree, dir, ...names], { encoding: "utf8", env: { ...process.env, ...env } });
  return { go, dir, prompt: () => readFileSync(join(dir, "prompt.md"), "utf8") };
}

test("a restored pack is named in the prompt", () => {
  const t = setup('assert sys.argv[1:] == ["pack", "restore", "cc7"]\nprint("{}")');
  t.go();
  assert.match(t.prompt(), /^the job\n\nEdit files: .*pack restore cc7/s);
  assert.ok(existsSync(join(t.dir, "pack-restore.json")));
});

test("an older worktree uses the main checkout's command", () => {
  const t = setup('print("{}")', { inMain: true });
  t.go();
  assert.match(t.prompt(), /pack is on this machine/);
});

test("nothing stored, or no toolkit, leaves the prompt alone", () => {
  for (const body of ['sys.exit("{\\"error\\": \\"No pack cc7 on R2\\"}")', null]) {
    const t = setup(body);
    t.go();
    assert.equal(t.prompt(), "the job");
    assert.ok(!existsSync(join(t.dir, "pack-restore.json")));
  }
});

test("a failure is reported and the session still starts", () => {
  const t = setup('sys.exit("no network")');
  t.go();
  assert.match(t.prompt(), /could not bring this job's pack back/);
});

test("a restore that runs too long is stopped and reported", () => {
  const t = setup("time.sleep(60)");
  t.go("7", { CC_RESTORE_MINUTES: "0" });
  assert.match(t.prompt(), /could not bring/);
});

test("an id that is not a number does nothing", () => {
  const t = setup('print("{}")');
  t.go("7; true");
  assert.equal(t.prompt(), "the job");
});

test("a linked pack with another name is restored too", () => {
  const t = setup('sys.exit("No pack cc7 on R2") if sys.argv[3] == "cc7" else print("{}")');
  t.go("7", {}, ["brush-test", "cc7-own"]);
  assert.match(t.prompt(), /pack restore brush-test/);
  assert.doesNotMatch(t.prompt(), /cc7-own/);
});
