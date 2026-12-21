import { reviewCases } from "./cgs";
import OAuthProvider, { type ConsentDescription, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { handleBatch } from "./batch";
import { handleAgentMail, type EmailEnv } from "./email";
import { handleInbound } from "./inbound";
import { handleReview, type ReviewEnv } from "./review";
import { handleReviewList } from "./review-list";
import { announceReports, handlePrReport } from "./pr-report";
import { guarded, logThrown } from "./review-shared";
import { announce, slackDestinations } from "./slack";
import { spawnRecurringTasks } from "./recurring";
import { checkMailReviews, checkSupportDrafts } from "./support";
import { handleSupportDecide } from "./support-decide";
import { announceSupportUpdates, briefCGS } from "./support-update";
import { buildServer } from "./tools";
import { runWebhookCron } from "./webhooks";

type AuthEnv = Env & { OAUTH_PROVIDER: OAuthHelpers };

const OWNER = "owner";

const escape = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

async function passphraseMatches(given: string, expected: string) {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(given)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

function consentPage(details: ConsentDescription, handle: string, error?: string) {
  const name = escape(details.clientName);
  return `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Control Center · Connect</title>
<style>
  body { font: 15px/1.5 -apple-system, system-ui, sans-serif; max-width: 420px; margin: 12vh auto; padding: 0 16px; color: #1d1d1f; background: #fafafa; }
  @media (prefers-color-scheme: dark) { body { color: #f5f5f7; background: #111; } input { background: #222; color: inherit; border-color: #444; } }
  input { width: 100%; padding: 10px; font: inherit; border: 1px solid #ccc; border-radius: 8px; box-sizing: border-box; }
  button { padding: 8px 16px; font: inherit; border-radius: 8px; border: 0; margin-right: 8px; cursor: pointer; }
  .allow { background: #0a66ff; color: #fff; }
  .err { color: #d70015; }
  .muted { opacity: .7; font-size: 13px; }
</style>
<h1>Connect ${name}?</h1>
<p>${name} wants full access to your Control Center tasks.</p>
<p class="muted">Access will be sent to <strong>${escape(details.redirectHost)}</strong>.
${details.clientDomain ? `Published by <strong>${escape(details.clientDomain)}</strong>.` : "The app's name is self-reported."}</p>
${details.redirectIsLoopback ? "<p><strong>This sends access to an app on your computer.</strong> Continue only if you just started connecting from it.</p>" : ""}
<form method="post">
  <input type="hidden" name="handle" value="${escape(handle)}">
  <p><input type="password" name="passphrase" placeholder="Passphrase" autofocus autocomplete="current-password"></p>
  ${error ? `<p class="err">${escape(error)}</p>` : ""}
  <p><button class="allow" name="decision" value="approve">Allow</button><button name="decision" value="deny">Deny</button></p>
</form>`;
}

function html(body: string, headers = new Headers()) {
  headers.set("Content-Type", "text/html; charset=utf-8");
  return new Response(body, { headers });
}

const authHandler = {
  async fetch(request: Request, env: AuthEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/hooks/agentmail") return handleAgentMail(request, env as unknown as EmailEnv, ctx);
    if (url.pathname === "/hooks/inbound") return handleInbound(request, env);
    const review = await guarded(request, async () =>
      (await handleReview(request, env as unknown as ReviewEnv)) ??
      (await handleBatch(request, env as unknown as ReviewEnv)) ??
      (await handleReviewList(request, env as unknown as ReviewEnv)) ??
      (await handlePrReport(request, env as unknown as ReviewEnv)) ??
      (await handleSupportDecide(request, env as unknown as ReviewEnv)));
    if (review) return review;
    if (url.pathname !== "/authorize") return new Response("Not found", { status: 404 });

    const oauth = env.OAUTH_PROVIDER;
    const authRequest = await oauth.parseAuthRequest(request);
    const details = await oauth.describeConsent(authRequest);

    if (request.method === "GET") {
      const consent = await oauth.beginConsent(authRequest);
      return html(consentPage(details, consent.handle), consent.headers);
    }

    const form = await request.formData();
    const handle = String(form.get("handle") ?? "");

    if (form.get("decision") !== "approve") {
      const denied = await oauth.denyConsent(request, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }

    if (!(await passphraseMatches(String(form.get("passphrase") ?? ""), env.OWNER_PASSPHRASE))) {
      await new Promise((r) => setTimeout(r, 1500)); // slow down guessing
      return html(consentPage(details, handle, "Wrong passphrase."));
    }

    const approved = await oauth.approveConsent(request, handle, { scope: authRequest.scope });
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: OWNER,
      metadata: { client: details.clientName },
      scope: approved.request.scope,
      props: { userId: OWNER },
    });
    approved.headers.set("Location", redirectTo);
    return new Response(null, { status: 302, headers: approved.headers });
  },
};

const mcpHandler = {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return createMcpHandler(() => buildServer(env), { route: "/mcp" })(request, env, ctx);
  },
};

const provider = new OAuthProvider<AuthEnv>({
  apiRoute: "/mcp",
  apiHandler: mcpHandler,
  defaultHandler: authHandler,
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/oauth/token",
  clientRegistrationEndpoint: "/oauth/register",
  clientIdMetadataDocumentEnabled: true,
  resourceMetadata: {
    resource: `${env.PUBLIC_URL}/mcp`,
    authorization_servers: [env.PUBLIC_URL],
    resource_name: "Control Center",
  },
  // Long-lived access so Slack/web connectors don't need re-auth every hour.
  accessTokenTTL: 60 * 60 * 24,
});

export default {
  // The last resort: whatever a route lets slip is logged and answered as JSON, not as Cloudflare's error page.
  fetch: async (request, env, ctx) => {
    try {
      return await provider.fetch(request, env as AuthEnv, ctx);
    } catch (err) {
      logThrown("worker threw", request, err);
      return new Response(JSON.stringify({ error: "Something went wrong on our side. Try again." }), { status: 500, headers: { "Content-Type": "application/json" } });
    }
  },
  // Awaited rather than waitUntil, so a failed run shows as failed in the cron's event log.
  scheduled: async (event, env, ctx) => {
    // Slack's failures are its own: they mustn't make the webhook run look failed, or hold it up.
    ctx.waitUntil(reviewCases(env as EmailEnv).catch(()=>console.error("CGS review queue unavailable")));
    await checkMailReviews(env as EmailEnv).catch(() => console.error("CGS mail review check failed"));
    if (new Date(event.scheduledTime).getUTCMinutes() % 15 === 0) {
      await checkSupportDrafts(env as EmailEnv).catch(err => console.error("support draft check:",err.message));
    }
    // Recurring tasks first: the webhooks then tell other apps about the tasks they made in the same run.
    await spawnRecurringTasks(env, event.scheduledTime).catch((err) => console.error("recurring:", err.message));
    const now = new Date(event.scheduledTime);
    const regular = slackDestinations(env).then(({ urls, staging }) => Promise.allSettled([
      announce(env, urls), announceReports(env, urls, staging, now), announceSupportUpdates(env, urls, now),
    ])).then(results => {
      if (results.some(r => r.status === "rejected")) console.error("Slack announcement failed");
    }).catch(() => console.error("Slack routing unavailable"));
    await Promise.all([
      runWebhookCron(env, event.scheduledTime), regular,
      briefCGS(env, now).catch(() => console.error("CGS briefing unavailable")),
    ]);
  },
} satisfies ExportedHandler<Env>;
