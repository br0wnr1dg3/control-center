// The end-of-day support update for teams outside the CGS email digest.
// On weekday evenings, one Slack post per team listing every support
// thread still open and where it stands, and what was resolved since the last one. A reply drafted and
// not sent is the step that waits on a person, so those come first, and one left more than a working
// day is marked overdue. It only reads: sending stays a person's action in AgentMail.
//
// The cron runs every minute; claim_support_digest lets one run a day per team through. An evening
// with nothing open and nothing resolved posts nothing.

import { postToSlack, slackWebhooks, type SlackEnv } from "./slack";
import { serviceClient } from "./webhooks";

export type UpdateEnv = SlackEnv & { SUPPORT_UPDATE_HOUR?: string; SUPPORT_UPDATE_DAYS?: string };

type Item = {
  task: number;
  team?: string;
  desk?: { phase: string; flags: string[]; action: string; stale: boolean; assignee: string | null };
  identifier: string | null;
  url: string | null;
  title: string;
  status: "New" | "Investigating" | "Reply ready" | "Waiting on client" | "With engineering" | "Resolved";
  from: string | null;
  unverified: boolean;
  held: boolean; // waiting for a person's go-ahead before anything starts
  drafted_at: string | null;
  resolved_at: string | null;
  owed: boolean; // the last reply promised something and nobody has gone back to them
  promised_at: string | null;
  inbox: string;
  thread: string;
};
type Claimed = { team_key: string; team_name: string; items: Item[] };

const AGENTMAIL_CONSOLE = "https://console.agentmail.to";
const LISTED = 15;
const HOUR = 3600000;
const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The owner's day and whether the evening has come: weekdays (SUPPORT_UPDATE_DAYS, 1 = Monday) from SUPPORT_UPDATE_HOUR (18). */
export function updateDue(now: Date, env: Pick<UpdateEnv, "TIMEZONE" | "SUPPORT_UPDATE_HOUR" | "SUPPORT_UPDATE_DAYS">) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: env.TIMEZONE, weekday: "short", hour: "numeric", hourCycle: "h23" }).formatToParts(now).map((p) => [p.type, p.value]),
  );
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts.weekday);
  const days = env.SUPPORT_UPDATE_DAYS || "12345";
  const hour = Number(env.SUPPORT_UPDATE_HOUR || 18);
  return {
    due: days.includes(String(weekday)) && Number(parts.hour) >= hour,
    day: now.toLocaleDateString("en-CA", { timeZone: env.TIMEZONE }),
    // Since the last update: a day back, and on a Monday over the weekend too.
    since: new Date(now.getTime() - (weekday === 1 ? 72 : 24) * HOUR),
  };
}

const ago = (iso: string, now: Date) => {
  const hours = (now.getTime() - Date.parse(iso)) / HOUR;
  if (hours < 1) return "just now";
  if (hours < 24) return `${Math.floor(hours)}h ago`;
  const days = Math.floor(hours / 24);
  return days === 1 ? "yesterday" : `${days} days ago`;
};

export function updateMessage(u: Claimed, now: Date, since: Date, env: Pick<UpdateEnv, "AGENTMAIL_CONSOLE_URL"> = {}) {
  const name = (i: Item) => (i.url ? `<${i.url}|${escape(i.identifier ?? `CC-${i.task}`)}>` : `CC-${i.task}`);
  const base = (i: Item) => `• ${name(i)} ${escape(i.title)}${i.from ? ` · from ${escape(i.from)}` : ""}`;
  const thread = (i: Item) => `<${env.AGENTMAIL_CONSOLE_URL || AGENTMAIL_CONSOLE}/dashboard/inboxes/${encodeURIComponent(i.inbox)}?view=inbox&thread=${encodeURIComponent(i.thread)}|Open in AgentMail>`;
  // A thread nobody has started is either waiting for a go-ahead or queued for an agent, which isn't a decision.
  const group = (i: Item) => (i.status === "New" ? (i.held ? "New" : "Investigating") : i.status);
  const oldestDraft = (a: Item, b: Item) => Date.parse(a.drafted_at ?? "") - Date.parse(b.drafted_at ?? "");
  const sections: [Item["status"], string, (i: Item) => string][] = [
    [
      "Reply ready",
      "Reply drafted, waiting to be sent",
      (i) => `${base(i)}${i.drafted_at ? ` · drafted ${ago(i.drafted_at, now)}${Date.parse(i.drafted_at) < since.getTime() ? " · *overdue*" : ""}` : ""} · ${thread(i)}`,
    ],
    ["New", "Needs a decision", (i) => `${base(i)}${i.unverified ? " · sender not verified" : ""}`],
    ["Investigating", "Being worked on", base],
    ["Waiting on client", "Waiting on client", base],
    ["With engineering", "With engineering", (i) => `${base(i)}${i.owed && i.promised_at ? ` · follow-up promised ${ago(i.promised_at, now)}` : ""}`],
    ["Resolved", "Resolved since the last update", base],
  ];
  const lines = [`*Support update* · ${escape(u.team_name)}`];
  for (const [status, heading, line] of sections) {
    const items = u.items.filter((i) => group(i) === status);
    if (!items.length) continue;
    if (status === "Reply ready") items.sort(oldestDraft); // the longest wait first
    lines.push(`*${heading} (${items.length})*`, ...items.slice(0, LISTED).map(line));
    if (items.length > LISTED) lines.push(`…and ${items.length - LISTED} more`);
  }
  return { text: lines.join("\n"), unfurl_links: false };
}

export async function announceSupportUpdates(env: UpdateEnv, urls: Record<string, string>, now: Date) {
  if (!Object.keys(urls).length) return 0;
  const { due, day, since } = updateDue(now, env);
  if (!due) return 0;
  const { data, error } = await serviceClient(env).rpc("claim_support_digest", {
    p_day: day, p_since: since.toISOString(), p_cgs_only: false,
  });
  if (error) throw error;
  let sent = 0;
  for (const u of (data ?? []) as Claimed[]) {
    const url = urls[u.team_key.toLowerCase()] ?? urls["*"];
    u.items = u.items.filter(i => i.team !== "CGS");
    if (!url || !u.items.length) continue;
    if (await postToSlack(url, updateMessage(u, now, since, env), `support update for ${u.team_key}`)) sent++;
  }
  return sent;
}

export function reviewSlot(now:Date){
 const zone="America/Los_Angeles";
 const parts=Object.fromEntries(new Intl.DateTimeFormat("en-US",{timeZone:zone,weekday:"short",hourCycle:"h23",hour:"numeric",minute:"numeric"}).formatToParts(now).map(p=>[p.type,p.value]));
 const slot=Number(parts.hour);
 if(["Sat","Sun"].includes(parts.weekday))return;
 if(![8,11,17].includes(slot)||Number(parts.minute)>14)return;
 return {slot,day:now.toLocaleDateString("en-CA",{timeZone:zone})};
}
type CaseRow = {
  identifier: string | null; url: string | null; title: string; state: string | null;
  status: string; labels: string[]; drafted_at: string | null; reviewer_state: string | null;
  inbox_id: string; thread_id: string;
  desk: { phase: string; request?: string; restriction?: string; stale?: boolean } | null;
};

export function briefingText(rows: CaseRow[], slot: number, consoleUrl = AGENTMAIL_CONSOLE) {
  const drafts: string[] = [], questions: string[] = [];
  for (const r of rows) {
    const phase = r.reviewer_state ?? r.desk?.phase ?? r.state ?? "";
    if (["done", "cancelled"].includes(r.status) ||
        ["Resolved", "No action", "On hold", "Waiting on client", "Waiting on customer"].includes(phase)) continue;
    const issue = r.identifier && r.url?.startsWith("https://linear.app/") ? `<${r.url}|${r.identifier}> ` : "";
    const subject = escape((r.desk?.request || r.title).replace(/\s+/g, " ").slice(0, 95));
    const thread = consoleUrl + "/dashboard/inboxes/" + encodeURIComponent(r.inbox_id) + "?view=inbox&thread=" + encodeURIComponent(r.thread_id);
    const line = (action: string, target = thread) => `• ${issue}${subject} · <${target}|${action}>`;
    const decision = issue ? r.url! : thread;
    if (r.status === "needs_you") questions.push(line("Agent has a question", decision));
    else if (r.status === "new" && r.labels.includes("needs-triage")) questions.push(line("Check what’s needed", decision));
    else if (r.drafted_at && !r.desk?.restriction && !r.labels.includes("unverified-sender"))
      drafts.push(line(r.desk?.stale ? "Recheck draft" : "Review draft"));
  }
  if (!drafts.length && !questions.length) return "";
  const lines = [`*CGC Tech Support · ${slot === 8 ? "Morning" : slot === 11 ? "Midday" : "Evening"}*`];
  if (drafts.length) lines.push(`*Review and send (${drafts.length})*`, ...drafts);
  if (questions.length) lines.push(`*Needs your input (${questions.length})*`, ...questions);
  return lines.join("\n");
}

export async function briefCGS(env:UpdateEnv,now:Date){
 const window=reviewSlot(now);
 if(!window)return 0;
 const db=serviceClient(env), urls=slackWebhooks(env);
 const {data}=await db.from("support_inboxes").select("team_id,teams(key)").eq("linear_team","CGS");
 let sent=0;
 for(const entry of data??[]){
   const team=Array.isArray(entry.teams)?entry.teams[0]:entry.teams;
   const url=urls[team?.key?.toLowerCase()]??urls["*"];
   if(!url)continue;
   const key={team_id:entry.team_id,...window};
   if((await db.from("cgs_briefings").select("day").match(key).maybeSingle()).data)continue;
   const rows=await db.from("support_threads").select("identifier,url,title,state,status,labels,drafted_at,reviewer_state,inbox_id,thread_id,desk").eq("team_id",entry.team_id).eq("linear_team","CGS").order("task_id");
   if(rows.error)continue;
   const text = briefingText(rows.data, window.slot, env.AGENTMAIL_CONSOLE_URL);
   if ((await db.from("cgs_briefings").insert(key)).error || !text) continue;
   if(await postToSlack(url,{text},"CGS review")){
     sent++;
     await db.from("cgs_briefings").update({sent_at:now.toISOString()}).match(key);
   }
 }
 return sent;
}
