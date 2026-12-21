// The evening PR report: what was merged in a team's repos since the last report and what is still
// open, as the runner found it (runner.mjs writeDailyReports; it's the one that can ask GitHub).
//
//   GET  /prs/<team>/<token>       the report (/prs/<token> redirects here)
//   POST /prs/<token>/merge        "Merge it" for one open PR (form fields: repo, number)
//
// The cron announces each new report in the team's Slack channel with its link. "Merge it" doesn't
// merge anything here: it queues a pr-review task for that PR, which the runner starts like any other,
// so checks and the never-into-the-default-branch rule still apply. The link is the secret, as a
// review link is: whoever holds it can ask for a merge.

import type { SupabaseClient } from "@supabase/supabase-js";
import { database, escapeHtml, PAGE_HEADERS, type ReviewEnv } from "./review-shared";
import { postToSlack, type SlackEnv } from "./slack";

type Item = {
  repo: string;
  number: number;
  url: string;
  title: string;
  base: string;
  task: number | null;
  state: "merged" | "open";
  merged_at?: string;
  draft?: boolean;
  conflict?: boolean;
  review?: string | null;
  checks?: "passing" | "failing" | "running" | "none";
  opened_at?: string;
  local?: string | null;
  mergeable?: boolean;
};

type Report = { id: number; team_id: number; day: string; token: string; items: Item[]; notes: string | null; created_at: string; team: { key: string; name: string } };
type MergeTask = { id: number; status: string; links: { url?: string }[] | null };

type ReportEnv = ReviewEnv & { OWNER_NAME?: string };

export const reportPath = (team: string, token: string) => `/prs/${team}/${token}`;

const OPEN = ["new", "ready", "in_progress", "needs_you"];
const short = (repo: string) => repo.split("/").pop() ?? repo;
const sameUrl = (a: string | undefined, b: string) => (a ?? "").toLowerCase() === b.toLowerCase();

export async function handlePrReport(request: Request, env: ReportEnv): Promise<Response | null> {
  const url = new URL(request.url);
  const match = url.pathname.match(/^\/prs\/(?:([a-z0-9][a-z0-9-]*)\/)?([A-Za-z0-9_-]{20,})(\/merge)?$/);
  if (!match) return null;
  const [, teamInPath, token, action] = match;
  const db = database(env);
  const { data: report } = await db.from("pr_reports").select("id,team_id,day,token,items,notes,created_at,team:teams!inner(key,name)").eq("token", token).maybeSingle<Report>();
  if (!report) return new Response("Not found", { status: 404 });
  const page = `${url.origin}${reportPath(report.team.key, token)}`;

  if (!action && request.method === "GET") {
    if (report.team.key !== teamInPath) return Response.redirect(page, 302);
    return new Response(renderReport(report, await mergeTasks(db, report)), { headers: PAGE_HEADERS });
  }
  if (action && request.method === "POST") {
    const form = await request.formData().catch(() => null);
    const repo = String(form?.get("repo") ?? "");
    const number = Number(form?.get("number"));
    // Only what the report lists as open and mergeable: the form's fields pick one, they don't describe it.
    const item = report.items.find((i) => i.state === "open" && i.mergeable && i.repo === repo && i.number === number);
    if (!item) return new Response("That pull request isn't one this report can merge.", { status: 400 });
    await requestMerge(db, env, report, item);
    return Response.redirect(page, 303);
  }
  return new Response("Not found", { status: 404 });
}

// The merge tasks asked for from this report's PRs, latest first, by PR.
async function mergeTasks(db: SupabaseClient, report: Report) {
  const { data } = await db
    .from("tasks")
    .select("id,status,links")
    .eq("team_id", report.team_id)
    .contains("labels", ["pr-review"])
    .gte("created_at", report.created_at)
    .order("id", { ascending: false })
    .returns<MergeTask[]>();
  return (item: Item) => (data ?? []).find((t) => (t.links ?? []).some((l) => sameUrl(l.url, item.url))) ?? null;
}

export async function requestMerge(db: SupabaseClient, env: ReportEnv, report: Report, item: Item) {
  // Pressed twice, or from two tabs: one task.
  const { data: open } = await db.from("tasks").select("id,status,links").eq("team_id", report.team_id).contains("labels", ["pr-review"]).in("status", OPEN).returns<MergeTask[]>();
  const already = (open ?? []).find((t) => (t.links ?? []).some((l) => sameUrl(l.url, item.url)));
  if (already) return already.id;

  const owner = env.OWNER_NAME || "the owner";
  const { data, error } = await db
    .from("tasks")
    .insert({
      title: `Review and merge PR #${item.number}: ${item.title}`.slice(0, 500),
      description: [
        item.url,
        "",
        `${owner} read the evening PR report for ${report.day} and said to merge this into \`${item.base}\`.`,
        `If an earlier review held it for a finding that needed ${owner}'s judgment, that is now decided: merge it as it is. Don't hold it again for that, and don't ask.`,
        "Still required: its checks pass, it merges cleanly, and its base is not the repo's default branch. If one of those fails and the fix isn't clear, hold it and say why.",
      ].join("\n"),
      kind: "agent",
      status: "ready",
      team_id: report.team_id,
      parent_id: item.task,
      repo: item.local ?? null,
      labels: ["pr-review"],
      links: [{ title: `PR #${item.number}: ${item.title}`, url: item.url }],
      source: "pr-report",
    })
    .select("id")
    .single();
  if (error) throw new Error(`pr report: couldn't queue the merge of ${item.url}: ${error.message}`);
  await db.from("task_events").insert({ task_id: data.id, kind: "note", body: `"Merge it" pressed on the evening PR report for ${report.day}`, actor: "owner" });
  return data.id;
}

// ---------- The page ----------

const STATUS: Record<string, string> = { new: "waiting to start", ready: "queued", in_progress: "merging now", needs_you: "needs your answer", done: "done", cancelled: "cancelled" };
const CHECKS: Record<string, string> = { passing: "checks passing", failing: "checks failing", running: "checks running", none: "no checks" };

const time = (iso: string | undefined) => (iso ? `<time datetime="${escapeHtml(iso)}">${escapeHtml(iso.slice(0, 10))}</time>` : "");

// The review's summary is Markdown from an agent: escaped, then only bold, code and line breaks.
const notesHtml = (notes: string) =>
  escapeHtml(notes).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>").replace(/`([^`\n]+)`/g, "<code>$1</code>");

function row(item: Item, right: string, meta: string[]) {
  return `<li>
    <div class="what"><a href="${escapeHtml(item.url)}" target="_blank" rel="noopener">${escapeHtml(item.title)}</a>
      <div class="meta">${[`${escapeHtml(short(item.repo))} #${item.number}`, `into ${escapeHtml(item.base)}`, ...meta].join(" · ")}</div></div>
    <div class="do">${right}</div>
  </li>`;
}

export function renderReport(report: Report, taskFor: (item: Item) => MergeTask | null) {
  const merged = report.items.filter((i) => i.state === "merged");
  const open = report.items.filter((i) => i.state === "open");
  const from = (i: Item) => (i.task ? [`from CC-${i.task}`] : []);

  const mergedRows = merged.map((i) => row(i, `<span class="pill ok">merged</span>`, [`merged ${time(i.merged_at)}`, ...from(i)]));
  const openRows = open.map((i) => {
    const task = taskFor(i);
    const right = task
      ? `<span class="pill">CC-${task.id}: ${escapeHtml(STATUS[task.status] ?? task.status)}</span>`
      : i.mergeable
        ? `<form method="post" action="/prs/${report.token}/merge"><input type="hidden" name="repo" value="${escapeHtml(i.repo)}"><input type="hidden" name="number" value="${i.number}"><button>Merge it</button></form>`
        : `<span class="muted">${i.draft ? "draft" : i.local ? "yours to merge" : "not on the runner"}</span>`;
    const checks = `<span class="${i.checks === "failing" ? "bad" : ""}">${CHECKS[i.checks ?? "none"]}</span>`;
    return row(i, right, [checks, `opened ${time(i.opened_at)}`, ...from(i)]);
  });

  const title = `${escapeHtml(report.team.name)} · Pull requests · ${escapeHtml(report.day)}`;
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${title}</title>
<style>
  :root { color-scheme: light dark; --bg: #fafafa; --panel: #fff; --text: #18181b; --muted: #6b6b76; --line: #e4e4e9; --accent: #5b5bd6; --ok: #1f9d55; --bad: #c2410c; }
  @media (prefers-color-scheme: dark) { :root { --bg: #111113; --panel: #18181b; --text: #ececef; --muted: #9c9ca6; --line: #2b2b31; --accent: #8b8bf0; --ok: #3fbf76; --bad: #f08a4b; } }
  * { box-sizing: border-box; }
  body { margin: 0; font: 14.5px/1.5 -apple-system, BlinkMacSystemFont, "Inter", system-ui, sans-serif; background: var(--bg); color: var(--text); }
  main { max-width: 820px; margin: 0 auto; padding: 28px 16px 60px; }
  h1 { font-size: 20px; margin: 0 0 2px; }
  h2 { font-size: 14px; margin: 28px 0 8px; }
  a { color: inherit; text-decoration-color: var(--line); text-underline-offset: 3px; }
  a:hover { text-decoration-color: currentColor; }
  .muted, .meta { color: var(--muted); font-size: 13px; }
  ul { list-style: none; margin: 0; padding: 0; background: var(--panel); border: 1px solid var(--line); border-radius: 10px; }
  li { display: flex; gap: 12px; align-items: center; padding: 11px 14px; border-top: 1px solid var(--line); }
  li:first-child { border-top: 0; }
  .what { flex: 1; min-width: 0; overflow-wrap: anywhere; }
  .do { flex: none; }
  .pill { font-size: 12.5px; padding: 2px 9px; border-radius: 99px; border: 1px solid var(--line); white-space: nowrap; }
  .pill.ok { color: var(--ok); border-color: color-mix(in srgb, var(--ok) 40%, transparent); }
  .bad { color: var(--bad); }
  button { font: inherit; font-size: 13.5px; padding: 6px 12px; border-radius: 7px; border: 0; background: var(--accent); color: #fff; cursor: pointer; white-space: nowrap; }
  button:hover { filter: brightness(1.08); }
  .notes { white-space: pre-wrap; background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 12px 14px; font-size: 13.5px; }
  code { font: 12.5px ui-monospace, SFMono-Regular, Menlo, monospace; }
  @media (max-width: 520px) { li { flex-direction: column; align-items: flex-start; } }
</style>
<main>
  <h1>${escapeHtml(report.team.name)}: pull requests</h1>
  <div class="muted">As the runner found them ${time(report.created_at)}. "Merge it" queues a session that merges the PR once its checks pass.</div>

  <h2>Still open (${open.length})</h2>
  ${open.length ? `<ul>${openRows.join("")}</ul>` : `<div class="muted">Nothing is waiting.</div>`}

  <h2>Merged since the last report (${merged.length})</h2>
  ${merged.length ? `<ul>${mergedRows.join("")}</ul>` : `<div class="muted">Nothing was merged.</div>`}

  ${report.notes ? `<h2>From the evening review</h2><div class="notes">${notesHtml(report.notes)}</div>` : ""}
</main>
<script>
  // Times in the reader's own zone; the page says the date without this.
  for (const t of document.querySelectorAll("time")) {
    const d = new Date(t.dateTime);
    if (!isNaN(d)) t.textContent = d.toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  }
</script>
</html>`;
}

// ---------- Slack ----------

type Claimed = { id: number; day: string; token: string; items: Item[]; team_key: string; team_name: string };

const LISTED = 15;
const slackEscape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const line = (i: Item, extra: string[] = []) =>
  `• <${i.url}|${slackEscape(short(i.repo))} #${i.number}> ${slackEscape(i.title)}${extra.length ? ` (${extra.join(", ")})` : ""}`;
const listed = (lines: string[]) => (lines.length > LISTED ? [...lines.slice(0, LISTED), `…and ${lines.length - LISTED} more`] : lines);

export function reportMessage(r: Claimed, publicUrl: string) {
  const merged = r.items.filter((i) => i.state === "merged");
  const open = r.items.filter((i) => i.state === "open");
  const lines = [
    `*Evening PR report* · ${slackEscape(r.team_name)}`,
    merged.length ? `*Merged (${merged.length})*` : "Nothing merged since the last report.",
    ...listed(merged.map((i) => line(i))),
    open.length ? `*Still open (${open.length})*` : "Nothing is still open.",
    ...listed(open.map((i) => line(i, [i.draft ? "draft" : CHECKS[i.checks ?? "none"], `into ${slackEscape(i.base)}`]))),
    `<${publicUrl}${reportPath(r.team_key, r.token)}|Open the report${open.some((i) => i.mergeable) ? " to merge any of them" : ""}>`,
  ];
  return { text: lines.join("\n"), unfurl_links: false };
}

// A GitHub link is enough here. The report page's token grants merge access.
export function stagingMessage(r: Claimed, notes: string | null) {
  const staging = r.items.filter(i => i.base === "staging");
  const merged = staging.filter(i => i.state === "merged");
  const action: string[] = [], waiting: string[] = [];
  for (const i of staging) {
    if (i.state !== "open" || i.draft) continue;
    const reasons = [];
    if (i.conflict) reasons.push("resolve merge conflicts");
    if (i.review === "CHANGES_REQUESTED") reasons.push("address requested changes");
    if (i.review === "REVIEW_REQUIRED") reasons.push("get approval");
    if (i.checks === "failing") reasons.push("fix failing checks");
    if (reasons.length) action.push(line(i, reasons));
    else if (i.checks === "running") waiting.push(line(i, ["checks running"]));
    else action.push(line(i, [CHECKS[i.checks ?? "none"], "review before merging"]));
  }
  const lines = [`*Staging PRs* · ${slackEscape(r.team_name)} · ${r.day}`];
  if (notes?.startsWith("Could not check ")) lines.push("*Incomplete report* · " + slackEscape(notes.split("\n")[0]));
  if (notes?.includes("The evening review was still running")) lines.push("Review still running at cutoff.");
  lines.push(`*Needs intervention (${action.length})*`, ...action);
  if (waiting.length) lines.push(`*Checks in progress (${waiting.length})*`, ...waiting);
  lines.push(`*Merged (${merged.length})*`, ...merged.map(i => line(i)));
  return { text: lines.join("\n"), unfurl_links: false };
}

export async function announceReports(env: SlackEnv & { PUBLIC_URL: string }, urls: Record<string, string>,
  staging: Map<string, string>, now: Date) {
  if (!Object.keys(urls).length) return 0;
  const db = database(env as unknown as ReviewEnv);
  const { data, error } = await db.rpc("claim_pr_reports", { p_limit: 5 });
  if (error) {
    console.error("slack: claiming PR reports failed:", error.message);
    return 0;
  }
  let sent = 0;
  for (const r of (data ?? []) as Claimed[]) {
    const key = r.team_key.toLowerCase();
    const channel = staging.get(key);
    if (channel) {
      const today = now.toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
      if (r.day !== today || [0, 6].includes(new Date(today + "T12:00Z").getUTCDay())) continue;
      const notes = await db.from("pr_reports").select("notes").eq("id", r.id).single();
      const message = stagingMessage(r, notes.error ? "Could not check review status" : notes.data.notes);
      if (await postToSlack(channel, message, `staging report ${r.id}`)) sent++;
      continue;
    }
    const url = urls[key] ?? urls["*"];
    if (!url) continue;
    if (await postToSlack(url, reportMessage(r, env.PUBLIC_URL), `PR report ${r.id}`)) sent++;
  }
  return sent;
}
