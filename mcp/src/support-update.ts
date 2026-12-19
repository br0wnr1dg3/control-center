// The end-of-day support update. CGS adds new engineering work and outstanding approvals daily.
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
type Engineering = {
  task: number; title: string; created: string; status: string; fresh: boolean; pending: boolean;
  id: string | null; url: string | null; support: string | null; support_url: string | null;
};
type Claimed = { team_key: string; team_name: string; items: Item[]; engineering?: Engineering[] };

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
    daily: Number(parts.hour) >= hour,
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

function engineeringLines(tickets: Engineering[], now: Date) {
  const fresh = tickets.filter(t => t.fresh);
  const waiting = tickets.filter(t => t.status === "new");
  const older = waiting.filter(t => !t.fresh);
  const link = (id: string | null, url: string | null) =>
    id && url?.startsWith("https://linear.app/") ? `<${url}|${escape(id)}>` : escape(id ?? "Sync pending");
  const line = (t: Engineering) => {
    const status = t.pending ? "waiting for Linear" : t.status === "new" ? "needs approval" :
      t.status === "ready" ? "approved" : t.status.replace(/_/g, " ");
    const source = t.support ? " · " + link(t.support, t.support_url) : "";
    return `• ${link(t.id,t.url)} ${escape(t.title.replace(/\s+/g," ").slice(0,110))}${source} · ${status}${t.fresh ? "" : " · opened " + ago(t.created, now)}`;
  };
  const lines = [`*Engineering* · ${fresh.length} new · ${waiting.length} awaiting approval`];
  if (fresh.length) lines.push("*Created since the last report*", ...fresh.map(line));
  if (older.length) lines.push("*Still awaiting approval*", ...older.map(line));
  if (waiting.length) lines.push("Review each change in Control Center. Move New to Ready to approve it.");
  return lines;
}

export function updateMessage(u: Claimed, now: Date, since: Date, env: Pick<UpdateEnv, "AGENTMAIL_CONSOLE_URL"> = {}) {
  const name = (i: Item) => (i.url ? `<${i.url}|${escape(i.identifier ?? `CC-${i.task}`)}>` : `CC-${i.task}`);
  const base = (i: Item) => `• ${name(i)} ${escape(i.title)}${i.from ? ` · from ${escape(i.from)}` : ""}`;
  const thread = (i: Item) => `<${env.AGENTMAIL_CONSOLE_URL || AGENTMAIL_CONSOLE}/dashboard/inboxes/${encodeURIComponent(i.inbox)}?view=inbox&thread=${encodeURIComponent(i.thread)}|Open in AgentMail>`;
  // A thread nobody has started is either waiting for a go-ahead or queued for an agent, which isn't a decision.
  const group = (i: Item) => (i.status === "New" ? (i.held ? "New" : "Investigating") : i.status);
  const oldestDraft = (a: Item, b: Item) => Date.parse(a.drafted_at ?? "") - Date.parse(b.drafted_at ?? "");
  if (u.items.every(i => i.team === "CGS")) {
    const phase = (i: Item) => i.desk?.phase ?? group(i);
    const open = u.items.filter(i => !["Resolved", "No action"].includes(phase(i)));
    const drafts = open.filter(i => i.drafted_at && !["Needs decision", "On hold", "Waiting on client"].includes(phase(i))).sort(oldestDraft);
    const approvals = new Set(u.engineering?.filter(t => t.status === "new" && t.support).map(t => t.support));
    const decisions = open.filter(i => !drafts.includes(i) && !(approvals.has(i.identifier) && i.desk?.action.startsWith("Review engineering")) && (i.held || i.desk?.flags.includes("Needs action") || (!i.desk && i.owed)))
      .sort((a,b) => Number(b.desk?.flags.includes("Stuck") ?? false) - Number(a.desk?.flags.includes("Stuck") ?? false));
    const label = (i: Item) => i.identifier ? name(i) : "New request";
    const title = (i: Item) => escape(i.title.replace(/^(Bug|Question|Request|Support): /, "").slice(0, 70));
    const lines = ["*CGC Tech Support* · " + open.length + " open", ...engineeringLines(u.engineering ?? [],now)];
    if (decisions.length) {
      lines.push("*Needs attention (" + decisions.length + ")*");
      for (const i of decisions.slice(0, 4)) {
        const action = i.desk?.action ?? (i.held ? i.unverified ? "Verify sender" : "Decide whether to start" : "Check promised update");
        lines.push(`• ${label(i)} ${title(i)} — ${escape(action)}`);
      }
      if (decisions.length > 4) lines.push(`+ ${decisions.length - 4} more in Linear`);
    }
    if (drafts.length) {
      lines.push(`*${drafts.length} ${drafts.length === 1 ? "reply" : "replies"} to review* · oldest drafted ${ago(drafts[0].drafted_at!,now)}`);
      for (const i of drafts.slice(0,3)) lines.push(`• ${label(i)} ${title(i)} · ${thread(i).replace("|Open in AgentMail>", i.desk?.stale || Date.parse(i.drafted_at!) < since.getTime() ? "|Recheck draft>" : "|Review draft>")}`);
    }
    const count = (...names: string[]) => open.filter(i => names.includes(phase(i))).length;
    lines.push(`${count("With engineering","In development","In testing")} with engineering · ${count("Waiting on client")} waiting on customer · ${count("On hold")} on hold · ${u.items.filter(i => phase(i) === "Resolved").length} resolved`);
    const workspace = u.items.find(i=>i.url)?.url?.match(/^https:\/\/linear\.app\/[\w-]+/)?.[0];
    if (workspace) lines.push(`<${workspace}/team/CGS/all|Open support board>`);
    return { text: lines.join("\n"), unfurl_links: false };
  }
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

export async function announceSupportUpdates(env: UpdateEnv, now = new Date()) {
  const urls = slackWebhooks(env);
  if (!Object.keys(urls).length) return 0;
  const { due, daily, day, since } = updateDue(now, env);
  const briefed=await briefCGS(env,now).catch(()=>{console.error("CGS briefing unavailable");return 0});
  if (!daily) return briefed;
  const { data, error } = await serviceClient(env).rpc("claim_support_digest", { p_day: day, p_since: since.toISOString(), p_cgs_only: !due });
  if (error) {
    console.error("slack: claiming support updates failed:", error.message);
    return 0;
  }
  let sent = briefed;
  for (const u of (data ?? []) as Claimed[]) {
    if(u.items.every(i=>i.team==="CGS"))continue;
    u.items=u.items.filter(i=>i.team!=="CGS");
    u.engineering=[];
    const url = urls[u.team_key.toLowerCase()] ?? urls["*"];
    const engineering = u.engineering ?? [];
    if (!url || (!engineering.length && (!due || !u.items.length))) continue;
    const message = !due || !u.items.length
      ? { text: ["*CGC Tech Support*", ...engineeringLines(engineering, now)].join("\n"), unfurl_links: false }
      : updateMessage(u, now, since, env);
    if (await postToSlack(url, message, `support update for ${u.team_key}`)) sent++;
  }
  return sent;
}

// The same action and owner as the shared board, once per Pacific review window.
export function reviewSlot(now:Date){
 const zone="America/Los_Angeles";
 const parts=Object.fromEntries(new Intl.DateTimeFormat("en-US",{timeZone:zone,hourCycle:"h23",hour:"numeric",minute:"numeric"}).formatToParts(now).map(p=>[p.type,p.value]));
 const slot=Number(parts.hour);
 if(![8,11,17].includes(slot)||Number(parts.minute)>14)return;
 return {slot,day:now.toLocaleDateString("en-CA",{timeZone:zone})};
}
type CaseRow={desired?:string;identifier:string|null;url:string|null;title:string;state:string;desk:{phase:string;owner:string;action:string;request?:string;flags:string[]}|null};
export function briefingText(rows:CaseRow[],tickets:Engineering[],slot:number){
 const open=rows.filter(r=>!["Resolved","No action"].includes(r.desk?.phase??r.state??r.desired));
 const sections=new Map<string,string[]>();
 for(const r of open){
  const d=r.desk;
  const phase=d?.phase??r.state??r.desired??"New";
  const group=phase==="On hold"?"On hold":/^Waiting on/.test(phase)?"Waiting on customer":d?.owner==="Chris"?"Chris":!d||d.flags.includes("Needs action")||phase==="Testing"?"Waqqas":"In progress";
  const link=r.url?.startsWith("https://linear.app/")?`<${r.url}|${r.identifier}>`:"Sync pending";
  const detail=d?.action??"Check the new request in Linear";
  const line="• "+link+" "+escape((d?.request||r.title).replace(/\s+/g," ").slice(0,85))+" — "+escape(detail.slice(0,170));
  sections.set(group,[...(sections.get(group)??[]),line]);
 }
 const count=(sections.get("Chris")?.length??0)+(sections.get("Waqqas")?.length??0);
 const lines=[`*CGC Tech Support · ${slot===8?"Morning":slot===11?"Midday":"Evening"}* · ${open.length} open · ${count} need attention`];
 for(const group of ["Chris","Waqqas","In progress","Waiting on customer","On hold"]){
  const items=sections.get(group);
  if(items)lines.push("*"+group+"*",...items);
 }
 if(slot===17&&tickets.length){
   lines.push("*Engineering · "+tickets.filter(t=>t.fresh).length+" new in 24h · "+tickets.filter(t=>t.status==="new").length+" awaiting approval*");
   for(const t of tickets)lines.push("• "+(t.url&&t.id?`<${t.url}|${t.id}>`:"Sync pending")+" "+escape(t.title.slice(0,100))+" · "+(t.status==="new"?"needs approval":t.status==="ready"?"approved":t.status.replaceAll("_"," ")));
 }
 const workspace=rows.find(r=>r.url)?.url?.match(/^https:\/\/linear\.app\/[\w-]+/)?.[0];
 if(workspace)lines.push("<"+workspace+"/team/CGS/all|Open the board>");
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
   const rows=await db.from("support_threads").select("identifier,url,title,state,desired,desk").eq("team_id",entry.team_id).eq("linear_team","CGS").order("task_id");
   if(rows.error)continue;
   const tickets=window.slot===17?await db.rpc("support_engineering_report",{p_team:entry.team_id,p_from:new Date(now.getTime()-24*HOUR).toISOString(),p_until:now.toISOString()}):null;
   if(tickets?.error)continue;
   if((await db.from("cgs_briefings").insert(key)).error)continue;
   const text=briefingText(rows.data,tickets?.data??[],window.slot);
   if(await postToSlack(url,{text},"CGS review")){
     sent++;
     await db.from("cgs_briefings").update({sent_at:now.toISOString()}).match(key);
   }
 }
 return sent;
}
