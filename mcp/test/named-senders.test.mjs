// Run with Node 24. Only the webhook entry point and draft writer are exercised.
// Resolve the Worker's extensionless local imports when loading TypeScript in Node.
import { registerHooks } from "node:module";
import { test } from "node:test";
import assert from "node:assert/strict";

const hooks = registerHooks({
  resolve(specifier, context, next) {
    return next(["./support", "./email"].includes(specifier) ? specifier + ".ts" : specifier, context);
  },
});
const { handleSupportEmail, saveMailDraft } = await import("../src/support.ts");
hooks.deregister();

const env = { SUPABASE_URL: "https://db.example", SUPABASE_SERVICE_ROLE_KEY: "fake" };
const inbox = {
  inbox_id: "help@example.org", named_senders_only: true,
  allowed_domains: ["example.org"], allowed_senders: ["Dana@example.org"],
};
const message = {
  inbox_id: inbox.inbox_id, message_id: "m1", from: "Dana <dana@example.org>",
  timestamp: "2026-12-15T00:00:00Z", authentication_results: { dmarc: "pass" },
};

for (const [name, fields] of Object.entries({
  "same-domain stranger": { from: "other@example.org" },
  "stranger on an existing thread": { from: "other@example.org", thread_id: "existing" },
  "failed verification": { authentication_results: { dmarc: "fail" } },
  "ambiguous From": { from: "Dana <dana@example.org> <other@example.org>" },
})) {
  test(name + " is logged only", async (t) => {
    const calls = [];
    t.mock.method(globalThis, "fetch", async (url, options) => {
      calls.push(new URL(url).pathname);
      if (calls.length === 1) return Response.json(inbox);
      calls.push(JSON.parse(options.body));
      return new Response(null, { status: 201 });
    });
    let work;
    await handleSupportEmail(env, "event", { ...message, ...fields }, { waitUntil(p) { work = p; } });
    await work;
    assert.deepEqual(calls.slice(0, 2), ["/rest/v1/support_inboxes", "/rest/v1/email_messages"]);
    assert.equal(calls.length, 3);
    assert.equal(calls[2].trusted, false);
    assert.equal(calls[2].classification.blocked, true);
    assert.equal(calls[2].task_id, undefined);
  });
}

test("drafting checks the current list even for previously trusted mail", async (t) => {
  let sender = "removed@example.org";
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    const path = new URL(url).pathname;
    calls.push(path);
    if (path.endsWith("/support_inboxes")) return Response.json(inbox);
    if (path.endsWith("/email_messages")) return Response.json({ from_address: sender, trusted: true });
    if (path.endsWith("/drafts")) return Response.json({ draft_id: "draft" });
    return Response.json(message);
  });
  const draft = { inboxId: inbox.inbox_id, inReplyTo: "m1", body: "Hello", previous: null };
  await assert.rejects(saveMailDraft(env, draft), /current list/);
  assert.equal(calls.length, 2);
  sender = "dana@example.org";
  assert.equal((await saveMailDraft(env, draft)).id, "draft");
});
