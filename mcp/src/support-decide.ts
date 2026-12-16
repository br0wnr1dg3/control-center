// The page for a support email that waits for a person: Slack announces it and can't take an answer,
// so the announcement links here.
//
//   GET  /support/<token>            the email, why it was held, and the two choices
//   POST /support/<token>/start      go ahead: the task becomes ready and the runner starts an agent on it
//   POST /support/<token>/dismiss    it needs no reply: the task is cancelled
//
// Starting it is the same as approving the task in the app: the agent investigates and saves a draft
// reply for a person to send. Nothing here sends email. The link is the secret, as a review link is.

import { database, escapeHtml, PAGE_HEADERS, type ReviewEnv } from "./review-shared";

type Task = { id: number; title: string; description: string | null; status: string; labels: string[]; requested_by: { name?: string | null; email?: string | null } | null; created_at: string; external_ref: { inbox_id?: string; id?: string } | null };
type Decision = { task_id: number; token: string; decision: "start" | "no_action" | null; decided_at: string | null; task: Task };

const AGENTMAIL_CONSOLE = "https://console.agentmail.to";
export const decidePath = (token: string) => `/support/${token}`;

export async function handleSupportDecide(request: Request, env: ReviewEnv & { AGENTMAIL_CONSOLE_URL?: string }): Promise<Response | null> {
  const url = new URL(request.url);
  const match = url.pathname.match(/^\/support\/([A-Za-z0-9_-]{20,})(?:\/(start|dismiss))?$/);
  if (!match) return null;
  const [, token, action] = match;
  const db = database(env);
  const { data: row } = await db
    .from("support_decisions")
    .select("task_id,token,decision,decided_at,task:tasks!inner(id,title,description,status,labels,requested_by,created_at,external_ref)")
    .eq("token", token)
    .maybeSingle<Decision>();
  if (!row) return new Response("Not found", { status: 404 });

  if (!action && request.method === "GET") return new Response(render(row, env.AGENTMAIL_CONSOLE_URL || AGENTMAIL_CONSOLE), { headers: PAGE_HEADERS });
  const { data: ticket } = await db.from("support_tickets").select("reviewer_state").eq("task_id",row.task_id).maybeSingle();
  if (ticket?.reviewer_state) return new Response(render(row, env.AGENTMAIL_CONSOLE_URL || AGENTMAIL_CONSOLE, ticket.reviewer_state), { headers: PAGE_HEADERS });
  if (action && request.method === "POST") {
    if (action === "start") {
      const {data: policy,error} = await db.from("support_sender_review").select("sender_verified").eq("task_id",row.task_id).maybeSingle();
      if (error || policy?.sender_verified === false) return new Response("An approved sender must send a verified request before work can start.", {status:403});
    }
    const decision = action === "start" ? "start" : "no_action";
    // Only a task still waiting moves: pressed twice, or after someone decided in the app, changes nothing.
    const { data: moved } = await db
      .from("tasks")
      .update({ status: decision === "start" ? "ready" : "cancelled" })
      .eq("id", row.task_id)
      .eq("status", "new")
      .select("id");
    if (moved?.length) {
      await db.from("support_decisions").update({ decision, decided_at: new Date().toISOString() }).eq("task_id", row.task_id);
      await db.from("task_events").insert({
        task_id: row.task_id,
        kind: "note",
        body: decision === "start" ? "go-ahead given from the support page" : "marked as needing no reply from the support page",
        actor: "me",
      });
    }
    return Response.redirect(`${url.origin}${decidePath(token)}`, 303);
  }
  return new Response("Not found", { status: 404 });
}

// The requester's words, as the task keeps them: the quoted block between the two rules.
const emailOf = (description: string | null) => {
  const m = /\n---\n\*\*Email\*\*[^\n]*\n\n([\s\S]*?)\n\n---\n_/.exec(description ?? "");
  return (m?.[1] ?? "").replace(/^> ?/gm, "").trim();
};
const whyOf = (description: string | null) => /Waiting for a person to approve it: (.+?)\.\n/.exec(description ?? "")?.[1] ?? null;

const STATUS: Record<string, string> = {
  ready: "Go-ahead given: an agent will start on it and save a draft reply for you to send.",
  in_progress: "An agent is working on it and will save a draft reply for you to send.",
  needs_you: "The agent working on it has a question for you in Control Center.",
  done: "This one is finished.",
  cancelled: "Marked as needing no reply.",
};

export function render(row: Decision, consoleUrl: string, review?: string) {
  const t = row.task;
  const who = [t.requested_by?.name, t.requested_by?.email && `<${t.requested_by.email}>`].filter(Boolean).join(" ") || "Unknown sender";
  const why = whyOf(t.description);
  const stranger = t.labels.includes("unverified-sender");
  const thread = t.external_ref?.inbox_id && t.external_ref?.id
    ? `${consoleUrl}/dashboard/inboxes/${encodeURIComponent(t.external_ref.inbox_id)}?view=inbox&thread=${encodeURIComponent(t.external_ref.id)}`
    : null;
  const choices = review ? `<p class="decided">Linear · ${escapeHtml(review)}. Manage this case on the CGS board.</p>` : t.status === "new"
    ? `<div class="do">
  <form method="post" action="${decidePath(row.token)}/start"><button>Start it</button></form>
  <form method="post" action="${decidePath(row.token)}/dismiss"><button class="quiet">No reply needed</button></form>
</div>
<p class="muted"><b>Start it</b> has an agent look into it and save a draft reply, which you send from AgentMail. Nothing is sent to the requester by pressing either button.${stranger ? " This sender isn't on the inbox's allowed list: starting it means the agent reads their email." : ""}</p>`
    : `<p class="decided">${escapeHtml(STATUS[t.status] ?? `Status: ${t.status}`)}</p>`;
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>CC-${t.id} · ${escapeHtml(t.title)}</title>
<style>
  :root { color-scheme: light dark; --bg: #fafafa; --panel: #fff; --text: #18181b; --muted: #6b6b76; --line: #e4e4e9; --accent: #5b5bd6; }
  @media (prefers-color-scheme: dark) { :root { --bg: #111113; --panel: #18181b; --text: #ececef; --muted: #9c9ca6; --line: #2b2b31; --accent: #8b8bf0; } }
  * { box-sizing: border-box; }
  body { margin: 0; font: 14.5px/1.5 -apple-system, BlinkMacSystemFont, "Inter", system-ui, sans-serif; background: var(--bg); color: var(--text); }
  main { max-width: 760px; margin: 0 auto; padding: 28px 16px 60px; }
  h1 { font-size: 20px; margin: 0 0 2px; overflow-wrap: anywhere; }
  a { color: inherit; text-underline-offset: 3px; }
  .muted { color: var(--muted); font-size: 13px; }
  .email { white-space: pre-wrap; overflow-wrap: anywhere; background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 14px 16px; margin: 18px 0; }
  .do { display: flex; gap: 10px; flex-wrap: wrap; margin: 18px 0 8px; }
  button { font: inherit; padding: 8px 16px; border-radius: 7px; border: 0; background: var(--accent); color: #fff; cursor: pointer; }
  button.quiet { background: transparent; color: var(--text); border: 1px solid var(--line); }
  button:hover { filter: brightness(1.08); }
  .decided { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 12px 14px; }
</style>
<main>
  <h1>${escapeHtml(t.title)}</h1>
  <div class="muted">CC-${t.id} · from ${escapeHtml(who)} · received <time datetime="${escapeHtml(t.created_at)}">${escapeHtml(t.created_at.slice(0, 10))}</time>${thread ? ` · <a href="${escapeHtml(thread)}">Open the thread in AgentMail</a>` : ""}</div>
  ${why && t.status === "new" ? `<p>Held because: ${escapeHtml(why)}.</p>` : ""}
  <div class="email">${escapeHtml(emailOf(t.description) || "(The email's text isn't on the task; open the thread in AgentMail.)")}</div>
  ${choices}
</main>
<script>
  for (const t of document.querySelectorAll("time")) {
    const d = new Date(t.dateTime);
    if (!isNaN(d)) t.textContent = d.toLocaleString([], { weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
  }
</script>
</html>`;
}
