// The claim excludes questions and ordinary handoffs already routed to Linear.
// Slack: what lands in the owner's inbox to review is also announced in a channel. A hand-back (a draft
// reply waiting to be sent, or work an agent finished its part of), a task waiting for approval, an
// agent's question and a stalled session; comments and finished tasks stay in the app.
//
// Triggers already write those as notifications, whichever client caused them, so this only reads
// them: every minute the Worker's cron claims the new ones and posts each to its team's incoming
// webhook. SLACK_WEBHOOKS (a secret: anyone holding a webhook URL can post with it) is JSON from team
// key to URL, with "*" for every team not named: {"acme": "https://hooks.slack.com/services/...", "*": "..."}.
// Without it nothing is claimed. A message is one-way: nothing in Slack acts on the task.

import { serviceClient } from "./webhooks";

export type SlackEnv = Env & { SLACK_WEBHOOKS?: string; AGENTMAIL_CONSOLE_URL?: string };

type Claimed = {
  id: number;
  support_id?: string;
  support_url?: string;
  support_team?: string;
  child?: boolean;
  kind: "handoff" | "question" | "stalled";
  body: string;
  task_id: number;
  title: string;
  status: string;
  team_key: string | null;
  team_name: string | null;
  draft_inbox: string | null;
  draft_thread: string | null;
  decide_token: string | null; // a support email still waiting for a go-ahead: its page takes the decision
};

const BODY_MAX = 600;
const AGENTMAIL_CONSOLE = "https://console.agentmail.to";

// http only to this machine, for the tests' fake.
const allowed = (url: unknown): url is string => typeof url === "string" && /^(https:\/\/hooks\.slack\.com\/|http:\/\/(localhost|127\.0\.0\.1)[:/])/.test(url);

export function slackWebhooks(env: SlackEnv): Record<string, string> {
  if (!env.SLACK_WEBHOOKS) return {};
  try {
    const parsed = JSON.parse(env.SLACK_WEBHOOKS) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(parsed).filter((e): e is [string, string] => allowed(e[1])).map(([k, v]) => [k.toLowerCase(), v]));
  } catch {
    console.error("slack: SLACK_WEBHOOKS isn't JSON");
    return {};
  }
}

// Slack's own escaping, then the two bits of Markdown the board's text mostly uses.
const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const mrkdwn = (text: string) => escape(text).replace(/\*\*(.+?)\*\*/g, "*$1*").replace(/^&gt; ?/gm, "> ");

export function slackMessage(n: Claimed, env: Partial<Pick<SlackEnv, "AGENTMAIL_CONSOLE_URL" | "PUBLIC_URL">> = {}) {
  const draft = n.kind === "handoff" && n.draft_inbox && n.draft_thread;
  if (n.support_team === "CGS") {
    const label = n.support_url && n.support_id ? `<${n.support_url}|${escape(n.support_id)}>` : "CGC Support";
    const action = n.body.startsWith("Support action · ") ? escape(n.body.slice(17)) :
      n.kind === "stalled" ? "Check stalled work" : n.kind === "question" ? "Answer needed" :
      n.status === "new" ? n.child ? "Review engineering approval" : "Decide whether to start" :
      draft ? "Review customer reply" : "Review next step";
    const lines = [`*${action}* · ${label}`, escape(n.title.slice(0, 110))];
    if (n.kind === "question") lines.push(escape(n.body.slice(0, 240)));
    if (draft) lines.push(`<${env.AGENTMAIL_CONSOLE_URL || AGENTMAIL_CONSOLE}/dashboard/inboxes/${encodeURIComponent(n.draft_inbox!)}?view=inbox&thread=${encodeURIComponent(n.draft_thread!)}|Review draft>`);
    if (n.decide_token && env.PUBLIC_URL) lines.push(`<${env.PUBLIC_URL}/support/${n.decide_token}|Review request>`);
    return { text: lines.join("\n"), unfurl_links: false };
  }
  const what =
    n.kind === "question" ? "An agent needs your answer"
    : n.kind === "stalled" ? "A session stalled"
    : draft ? "Draft reply ready to review and send"
    : n.status === "new" ? "Waiting for your go-ahead"
    : "Handed to you";
  const body = n.body.trim() === n.title.trim() ? "" : n.body.trim();
  const lines = [
    `*${what}*${n.team_name ? ` · ${escape(n.team_name)}` : ""}`,
    `CC-${n.task_id} ${escape(n.title)}`,
    ...(body ? [mrkdwn(body.length > BODY_MAX ? `${body.slice(0, BODY_MAX)}…` : body)] : []),
    ...(draft
      ? [`<${env.AGENTMAIL_CONSOLE_URL || AGENTMAIL_CONSOLE}/dashboard/inboxes/${encodeURIComponent(n.draft_inbox!)}?view=inbox&thread=${encodeURIComponent(n.draft_thread!)}|Open the thread in AgentMail>`]
      : []),
    ...(n.decide_token && env.PUBLIC_URL ? [`<${env.PUBLIC_URL}/support/${n.decide_token}|Read it and decide: start it, or no reply needed>`] : []),
  ];
  return { text: lines.join("\n"), unfurl_links: false };
}

// A post that fails is logged and not retried: what it announced is still in the app.
export async function postToSlack(url: string, message: { text: string }, what: string) {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify(message),
    });
    await res.body?.cancel();
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return true;
  } catch (err) {
    console.error(`slack: ${what} not posted:`, (err as Error).message);
    return false;
  }
}

// Reserve support webhooks for the scheduled email and staging digests, including any wildcard
// or alias that points at the same webhook. Keep claiming muted events as usual.
export async function slackDestinations(env: SlackEnv) {
  const urls = slackWebhooks(env);
  const staging = new Map<string, string>();
  if (!Object.keys(urls).length) return { urls, staging };
  const { data, error } = await serviceClient(env).from("support_inboxes").select("teams(key)").eq("linear_team", "CGS");
  if (error) throw error;
  for (const { teams } of data) {
    const team = Array.isArray(teams) ? teams[0] : teams;
    const key = team?.key?.toLowerCase();
    if (key && (urls[key] || urls["*"])) staging.set(key, urls[key] ?? urls["*"]);
  }
  const reserved = new Set(staging.values());
  for (const [key, url] of Object.entries(urls)) {
    if (reserved.has(url)) urls[key] = ""; // Prevent fallback to another channel.
  }
  return { urls, staging };
}

export async function announce(env: SlackEnv, urls: Record<string, string>) {
  if (!Object.keys(urls).length) return 0;
  const { data, error } = await serviceClient(env).rpc("claim_slack_notifications", { p_limit: 20 });
  if (error) {
    console.error("slack: claim failed:", error.message);
    return 0;
  }
  let sent = 0;
  for (const n of (data ?? []) as Claimed[]) {
    const url = urls[(n.team_key ?? "").toLowerCase()] ?? urls["*"];
    if (!url) continue;
    if (n.support_team === "CGS" && !n.body.startsWith("Support action · Urgent")) continue;
    if (await postToSlack(url, slackMessage(n, env), `CC-${n.task_id} notification ${n.id}`)) sent++;
  }
  return sent;
}
