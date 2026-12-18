// Guards the email exception (CLAUDE.md, "Email is never sent…"): fails if any code but the flagged-template
// path (runner/send-email.mjs, run by bin/cc-send-email) calls an AgentMail endpoint that sends, or touches
// the send key. No database needed:  node --test runner/send-guard.test.mjs
//
// It reads the source, so it catches the ordinary ways of writing a call (a URL with /messages/send,
// /reply, /reply-all, /forward or /drafts/<id>/send, or AgentMail's SDK), not a URL assembled to hide.

import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

const ROOT = join(import.meta.dirname, "..");
const SCANNED = ["mcp/src", "mcp/scripts", "runner", "mac/Sources", "supabase/migrations"];
const CODE = /\.(ts|mjs|js|swift|sql|sh)$/;

// Every AgentMail call that makes mail leave an inbox.
const SEND_ENDPOINT = /\/messages\/send\b|\/messages\/[^\s"'`]*\/(reply|reply-all|reply_all|forward)\b|\/drafts\/[^\s"'`]*\/send\b/;
const SDK = /from\s+["']agentmail["']|require\(\s*["']agentmail["']\s*\)/;
const SEND_KEY = /CC_AGENTMAIL_SEND_KEY|agentmail send key/;

// The only allowed callers, each with how many calls it may make.
const ALLOWED_SENDS = {
  // The exception: a task from a flagged recurring task, from its inbox to its list, once.
  "runner/send-email.mjs": 2,
  // Not an agent's send: the capture inbox confirming to the owner what their own forward became.
  "mcp/src/email.ts": 1,
};

function files(dir) {
  const full = join(ROOT, dir);
  return readdirSync(full).flatMap((name) => {
    if (name === "node_modules" || name.startsWith(".")) return [];
    const path = join(full, name);
    if (statSync(path).isDirectory()) return files(relative(ROOT, path));
    const rel = relative(ROOT, path);
    // bin/ scripts have no extension; tests are allowed to name endpoints (fakes, this file).
    if (rel.endsWith(".test.mjs")) return [];
    return CODE.test(name) || rel.startsWith("runner/bin/") ? [rel] : [];
  });
}

const sources = SCANNED.flatMap(files).map((path) => ({ path, text: readFileSync(join(ROOT, path), "utf8") }));
const count = (text, pattern) => text.split("\n").filter((line) => pattern.test(line)).length;

test("the patterns catch the ways of sending", () => {
  for (const line of [
    "`${API}/inboxes/${inbox}/messages/send`",
    "`${API}/inboxes/${inbox}/messages/${id}/reply`",
    "`${API}/inboxes/${inbox}/messages/${id}/reply-all`",
    "`${API}/inboxes/${inbox}/messages/${id}/forward`",
    "`${API}/inboxes/${inbox}/drafts/${draft}/send`",
  ]) assert.ok(SEND_ENDPOINT.test(line), line);
  assert.ok(SDK.test('import { AgentMailClient } from "agentmail";'));
  for (const line of ["`${API}/inboxes/${inbox}/drafts`", "`${API}/inboxes/${inbox}/messages/${id}`", "/drafts/${id}"]) {
    assert.ok(!SEND_ENDPOINT.test(line), line);
  }
  assert.ok(sources.some((s) => s.path === "mcp/src/support.ts") && sources.some((s) => s.path === "runner/bin/cc-send-email"), "scans the Worker and the runner's commands");
});

test("only the controlled sender calls an AgentMail send endpoint", () => {
  const callers = Object.fromEntries(
    sources.map((s) => [s.path, count(s.text, SEND_ENDPOINT) + count(s.text, SDK)]).filter(([, n]) => n > 0),
  );
  assert.deepEqual(callers, ALLOWED_SENDS, "a new caller of an AgentMail send endpoint: only runner/send-email.mjs may send (see CLAUDE.md)");
  // The one Worker call is the capture inbox's reply to the owner, and it stays inside reply().
  const email = sources.find((s) => s.path === "mcp/src/email.ts").text;
  assert.match(email, /async function reply\(env: EmailEnv, message: ReceivedMessage, text: string\) \{\n\s+const url = `\$\{AGENTMAIL_API\}\/inboxes\/\$\{encodeURIComponent\(message\.inbox_id\)\}\/messages\/\$\{encodeURIComponent\(message\.message_id\)\}\/reply`;/);
  assert.equal(count(email, /\breply\(env, /), 1, "the capture reply is only used to confirm a forward");
});

test("only the controlled sender reads the send key, and only the CLI and human review import it", () => {
  assert.deepEqual(sources.filter((s) => SEND_KEY.test(s.text)).map((s) => s.path), ["runner/send-email.mjs"]);
  assert.deepEqual(sources.filter((s) => /send-email\.mjs/.test(s.text)).map((s) => s.path), ["runner/bin/cc-send-email", "runner/support-conversation.mjs"]);
  for (const s of sources.filter((s) => s.path.startsWith("mcp/"))) {
    assert.ok(!/send-email|sendEmail|AGENTMAIL_SEND/.test(s.text), `${s.path} must not reach the send path`);
  }
});

test("the send path checks the flag, sender and recipients before it calls AgentMail", () => {
  const text = sources.find((s) => s.path === "runner/send-email.mjs").text;
  const body = text.slice(text.indexOf("export async function sendEmail"));
  const order = ["sendPermit(db, message.taskId)", "checkMessage(permit, message)", 'db("email_sends"', "/messages/send"].map((needle) => body.indexOf(needle));
  assert.ok(order.every((i) => i >= 0), "sendEmail calls sendPermit, checkMessage, claims email_sends, then sends");
  assert.deepEqual([...order].sort((a, b) => a - b), order);
});
