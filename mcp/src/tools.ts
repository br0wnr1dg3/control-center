import { McpServer } from "@modelcontextprotocol/server";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { WEEKDAYS } from "./recurring";
import { reviewListUrl } from "./review-list";
import type { EmailEnv } from "./email";
import { labelMessage, saveMailDraft } from "./support";
import { deliverWebhooks } from "./webhooks";

const kind = z.enum(["human", "agent", "either"]);
const status = z.enum(["new", "ready", "in_progress", "needs_you", "done", "cancelled"]);
const author = z.enum(["me", "claude", "agent"]);
const priority = z
  .number()
  .int()
  .min(0)
  .max(4)
  .describe("0 none, 1 urgent, 2 high, 3 medium, 4 low");
const link = z.object({ title: z.string(), url: z.string() });
const repo = z.object({
  name: z.string(),
  url: z.string().optional().describe("e.g. https://github.com/org/repo"),
  path: z.string().optional().describe("Local checkout, e.g. ~/Developer/projects/repo"),
});
const teamRef = z.string().describe("Team key or name, e.g. 'personal' or 'flixr'");
const webhookEvent = z.enum(["task.created", "task.status", "review.published", "review.decided", "comment.added"]);
const webhookId = z.number().int().positive();
const views = ["today", "upcoming", "new", "agent_ready", "needs_you", "human", "open", "done_recent"] as const;

const OPEN = "(done,cancelled)";
const LIST_FIELDS =
  "id,title,kind,status,priority,team:teams(key,name),project,labels,scheduled_on,due,today,parent_id,question,updated_at,waiting_on,awaiting_review,external_ref,requested_by";

// Accept 12, "12" or "CC-12".
const taskId = z.preprocess(
  (v) => (typeof v === "string" ? Number(v.replace(/^cc-/i, "")) : v),
  z.number().int().positive(),
);

function ok(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function fail(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

// Board lives in one timezone; keep "today" consistent across Slack, web and the runner.
function todayISO(timeZone: string) {
  return new Date().toLocaleDateString("en-CA", { timeZone });
}

const withKey = <T extends { id: number }>(t: T) => ({ key: `CC-${t.id}`, ...t });

const linkedTasks = (rows: unknown[] | null) =>
  ((rows ?? []) as unknown as { task: { id: number; title: string; kind: string; status: string } }[]).map((r) => withKey(r.task));

const blockedBy = z.array(taskId).optional();

// Make a task's blockers exactly this list. New ones go in before old ones come out: removing first could
// leave a ready task briefly with nothing open, long enough for the runner to start it. Returns an error
// message, if any. The triggers own what this does to the task's status.
async function setBlockers(db: SupabaseClient, id: number, blockers: number[]): Promise<string | null> {
  const wanted = [...new Set(blockers)];
  if (wanted.includes(id)) return `CC-${id} can't be blocked by itself.`;
  if (wanted.length) {
    const { error } = await db
      .from("task_dependencies")
      .upsert(wanted.map((blocked_by_id) => ({ task_id: id, blocked_by_id })), { ignoreDuplicates: true });
    if (error) return error.code === "23503" ? `One of ${wanted.map((b) => `CC-${b}`).join(", ")} doesn't exist.` : error.message;
  }
  let removal = db.from("task_dependencies").delete().eq("task_id", id);
  if (wanted.length) removal = removal.not("blocked_by_id", "in", `(${wanted.join(",")})`);
  const { error } = await removal;
  return error?.message ?? null;
}

// Team by key or (case-insensitive) name.
async function resolveTeam(db: SupabaseClient, ref: string): Promise<number> {
  const { data } = await db.from("teams").select("id,key,name");
  const needle = ref.trim().toLowerCase();
  const team = (data ?? []).find((t) => t.key === needle || t.name.toLowerCase() === needle);
  if (!team) {
    const known = (data ?? []).map((t) => t.key).join(", ");
    throw new Error(`Unknown team "${ref}". Known teams: ${known || "none"}. Create one with save_team.`);
  }
  return team.id;
}

async function logEvent(db: SupabaseClient, taskId: number, kind: string, body: string, actor: string) {
  await db.from("task_events").insert({ task_id: taskId, kind, body, actor });
}

// Sent to every client at connect time. Claude in Slack or on the web knows nothing else about the
// board, so this is the house style for tickets.
const instructions = (o: string) => `Control Center is ${o}'s task board for everything outside engineering (Linear covers engineering).

Referring to things
- Tasks are CC-<id> (CC-12 is id 12); tools accept 12, "12" or "CC-12". Write "CC-12" in text and it becomes a link in the app.
- Teams are companies plus Personal. Each project belongs to one team and tasks inherit it. Call list_teams before using a team or project you haven't seen this conversation; reuse existing names exactly, and only invent a new project when nothing fits (then pass team).
- For code or app work (changing, deploying or administering one of the team's apps), set repo: call get_team and pick from local_repos by name, alias or description. Leave it empty if unsure; the runner matches or the agent asks.
- Before adding, check for duplicates with list_tasks(query=...). Update or comment on an existing task instead of adding a near-copy.

Writing a task
- Title: a short imperative with the outcome, e.g. "Draft LinkedIn post on menopause study", not "LinkedIn".
- Description (Markdown): what and why in 1-2 lines, then the context someone starting cold needs (links, file paths, names), then a "Done when" checklist (- [ ] ...). For agent tasks also list constraints and where outputs go. Keep team-wide rules in the team briefing (save_team context), not in every task.
- kind: 'agent' only if Claude can finish it alone with a computer; posting publicly, sending messages as ${o}, calls, payments, logins and errands are 'human'. Mixed work = an agent task whose agent hands the human step back with add_human_task, or separate sub-tasks.
- Split work longer than a session into sub-tasks (parent_id) under one parent that holds the shared brief.
- For stages that must run in order, pass blocked_by. It delays a task, it doesn't approve it: a ready task waits until its blockers finish, then an agent task starts by itself, while a new task still needs ${o}'s go-ahead. If a blocker is cancelled the task moves to needs_you for ${o} to decide.
- Dates: scheduled_on = the day to do it (puts it on the calendar; agent tasks wait for it). due = a real deadline only. Use YYYY-MM-DD in ${o}'s timezone. today=true pins to today's list.
- Work that repeats every week: add_recurring_task (R-<id>), not a task per week. Each occurrence becomes a ready task scheduled for its day.
- Status: new by default. Set ready=true only when ${o} says to go ahead: ready agent tasks are executed by the runner without further review.
- Priority only when stated or obvious (1 urgent ... 4 low). Labels are lowercase tags for cross-cutting themes (linkedin, research), not a substitute for project.
- Always pass source: 'cli', 'slack', 'web:<account>' or 'app'.

Comments and answers
- Relaying ${o}'s own words: author='me' (a running agent receives them). Your own notes: author='claude'. Runner sessions: author='agent'.
- Answer a waiting question with answer_task, which hands the task back to its agent.
- To hand any task to an agent (e.g. "get the agent to merge CC-46"), add_comment with author='me' and a body starting "@agent " followed by ${o}'s instruction; it becomes a ready agent task and the runner starts it.

After creating or changing tasks, reply with each task's CC key and title.`;

export function buildServer(env: Env) {
  // Whose board this is, as the instructions name them (OWNER_NAME secret; neutral when unset).
  const o = (env as Env & { OWNER_NAME?: string }).OWNER_NAME || "the owner";
  const timeZone = env.TIMEZONE;
  const db = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false },
    global: { headers: { "x-cc-client": "mcp" } },
  });

  const server = new McpServer(
    { name: "control-center", version: "0.4.0" },
    {
      instructions: instructions(o),
    },
  );

  server.registerTool(
    "add_task",
    {
      description: "Create a task.",
      inputSchema: z.object({
        title: z.string().min(1).max(500),
        description: z
          .string()
          .optional()
          .describe("Markdown: what and why, context someone starting cold needs, then a 'Done when' checklist"),
        kind: kind.optional().describe("human, agent, or either (default)"),
        priority: priority.optional(),
        team: teamRef.optional().describe("Team key or name; inherited from the project when omitted"),
        repo: z
          .string()
          .optional()
          .describe("For code work: the repo the agent session starts in. Use a local_repos name from get_team (match by name, alias or description)."),
        project: z.string().optional().describe("e.g. Content, Finance, Health, Admin"),
        labels: z.array(z.string()).optional(),
        links: z.array(link).optional(),
        scheduled_on: z.string().date().optional().describe("YYYY-MM-DD: the day to do it (calendar). Agent tasks won't run before it"),
        due: z.string().date().optional().describe("YYYY-MM-DD deadline"),
        today: z.boolean().optional().describe("Put it on today's list"),
        ready: z.boolean().optional().describe("Skip 'new'; agent tasks marked ready get picked up by the runner"),
        parent_id: taskId.optional(),
        blocked_by: blockedBy.describe(
          "Tasks this one waits on. This delays it, it doesn't approve it: with ready=true it starts once they're done, without it stays new. If one is cancelled it moves to needs_you",
        ),
        source: z.string().optional(),
      }),
    },
    async ({ ready, team, blocked_by, ...fields }) => {
      let team_id: number | undefined;
      try {
        if (team) team_id = await resolveTeam(db, team);
      } catch (e) {
        return fail((e as Error).message);
      }
      const { data, error } = await db
        .from("tasks")
        // Ready only once the blockers are in, or the runner could start it in between.
        .insert({ ...fields, team_id, status: ready && !blocked_by?.length ? "ready" : "new" })
        .select()
        .single();
      if (error) return fail(error.message);
      if (!blocked_by?.length) return ok(withKey(data));
      const problem = await setBlockers(db, data.id, blocked_by);
      if (problem) {
        await db.from("tasks").delete().eq("id", data.id); // don't leave a half-made task to be retried beside
        return fail(problem);
      }
      if (ready) await db.from("tasks").update({ status: "ready" }).eq("id", data.id).eq("status", "new");
      // Re-read: a blocker that's already cancelled moves it to needs_you.
      const { data: settled } = await db.from("tasks").select("*,waiting_on").eq("id", data.id).single();
      return ok({ ...withKey(settled), blocked_by: [...new Set(blocked_by)] });
    },
  );

  server.registerTool(
    "list_tasks",
    {
      description:
        "List tasks. Views: today (flagged, scheduled or due today/earlier), upcoming (calendar by scheduled_on, " +
        "optional from/to), new (untriaged), agent_ready (runner queue), " +
        `needs_you (waiting on ${o}), human (open tasks for ${o}), open, done_recent. Filter by query (text search), ` +
        "team, project, label, priority. Use view='open' with query to look for an existing task before adding one.",
      inputSchema: z.object({
        view: z.enum(views).default("today"),
        query: z.string().optional().describe("Words to find in the title or description (any status unless the view narrows it)"),
        team: teamRef.optional(),
        project: z.string().optional(),
        label: z.string().optional(),
        priority: priority.optional().describe("Only this priority"),
        from: z.string().date().optional().describe("upcoming view: start date (default today)"),
        to: z.string().date().optional().describe("upcoming view: end date"),
        limit: z.number().int().min(1).max(200).default(50),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ view, query, team, project, label, priority, from, to, limit }) => {
      let q = db.from("tasks").select(LIST_FIELDS).limit(limit);

      switch (view) {
        case "today": {
          const today = todayISO(timeZone);
          q = q.not("status", "in", OPEN).or(`today.eq.true,scheduled_on.lte.${today},due.lte.${today}`);
          // Ready work for the owner that can't be done yet isn't for today.
          q = q.or('kind.eq.agent,status.neq.ready,waiting_on.eq."{}"');
          break;
        }
        case "upcoming":
          q = q.not("status", "in", OPEN).gte("scheduled_on", from ?? todayISO(timeZone));
          if (to) q = q.lte("scheduled_on", to);
          q = q.order("scheduled_on");
          break;
        case "new":
          q = q.eq("status", "new");
          break;
        case "agent_ready":
          q = q.eq("status", "ready").eq("kind", "agent").eq("waiting_on", "{}")
            .or(`scheduled_on.is.null,scheduled_on.lte.${todayISO(timeZone)}`);
          break;
        case "needs_you":
          q = q.eq("status", "needs_you");
          break;
        case "human":
          q = q.neq("kind", "agent").not("status", "in", OPEN);
          break;
        case "open":
          q = q.not("status", "in", OPEN);
          break;
        case "done_recent":
          q = q.eq("status", "done").order("completed_at", { ascending: false });
          break;
      }
      if (team) {
        try {
          q = q.eq("team_id", await resolveTeam(db, team));
        } catch (e) {
          return fail((e as Error).message);
        }
      }
      if (query) {
        // Every word must appear in the title or description.
        for (const word of query.split(/\s+/).filter(Boolean)) {
          const term = `%${word.replace(/[%_,()*\\]/g, "")}%`;
          q = q.or(`title.ilike.${term},description.ilike.${term}`);
        }
      }
      if (project) q = q.ilike("project", project);
      if (label) q = q.contains("labels", [label]);
      if (priority !== undefined) q = q.eq("priority", priority);
      q = q.order("sort_order").order("id");

      const { data, error } = await q;
      return error ? fail(error.message) : ok(data.map(withKey));
    },
  );

  server.registerTool(
    "get_task",
    {
      description: "Get one task with sub-tasks, blockers (blocked_by), what it blocks, comments and activity.",
      inputSchema: z.object({ id: taskId }),
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      const [task, children, blockers, blocking, comments, events] = await Promise.all([
        db.from("tasks").select("*,waiting_on,awaiting_review,team:teams(key,name)").eq("id", id).single(),
        db.from("tasks").select("id,title,kind,status").eq("parent_id", id).order("id"),
        db.from("task_dependencies").select("task:tasks!blocked_by_id(id,title,kind,status)").eq("task_id", id).order("blocked_by_id"),
        db.from("task_dependencies").select("task:tasks!task_id(id,title,kind,status)").eq("blocked_by_id", id).order("task_id"),
        db.from("task_comments").select("author,body,attachments,created_at").eq("task_id", id).order("created_at"),
        db.from("task_events").select("kind,body,actor,created_at").eq("task_id", id).order("created_at"),
      ]);
      if (task.error) return fail(task.error.message);
      // Pasted screenshots and attached files live in a private bucket: hand out short-lived links to them.
      const signed = async (attachments: unknown) => {
        const files = (attachments ?? []) as { path: string; name: string; type: string }[];
        if (!files.length) return [];
        const { data } = await db.storage.from("comment-attachments").createSignedUrls(files.map((f) => f.path), 3600);
        return files.flatMap((f, i) => (data?.[i]?.signedUrl ? [{ name: f.name, type: f.type, url: data[i].signedUrl }] : []));
      };
      const withImages = await Promise.all(
        (comments.data ?? []).map(async ({ attachments, ...c }) => {
          const files = await signed(attachments);
          return files.length ? { ...c, images: files.map((f) => f.url), files } : c;
        }),
      );
      const { attachments, ...rest } = task.data;
      return ok({
        ...withKey(rest),
        attachments: await signed(attachments),
        subtasks: (children.data ?? []).map(withKey),
        blocked_by: linkedTasks(blockers.data),
        blocks: linkedTasks(blocking.data),
        comments: withImages,
        activity: events.data ?? [],
      });
    },
  );

  server.registerTool(
    "update_task",
    {
      description:
        "Change fields on a task. labels replaces the whole list (use add_labels/remove_labels to edit). " +
        `Use complete_task to finish, ask_human to block on ${o}, add_comment for discussion. An agent that has done ` +
        `its part of a task whose remaining steps are ${o}'s hands it back with kind='human', status='ready' and a log ` +
        "of what's left; never set status 'new' (that means untriaged).",
      inputSchema: z.object({
        id: taskId,
        title: z.string().min(1).max(500).optional(),
        description: z.string().optional(),
        kind: kind.optional(),
        status: status.optional(),
        priority: priority.optional(),
        team: teamRef.nullable().optional().describe("Move to a team (null to clear)"),
        repo: z.string().nullable().optional().describe("Repo the agent session starts in (name or path; null to clear)"),
        worktree: z.string().nullable().optional().describe("Full path of a git worktree an agent made for this task, so the runner cleans it up"),
        project: z.string().nullable().optional(),
        labels: z.array(z.string()).optional(),
        add_labels: z.array(z.string()).optional(),
        remove_labels: z.array(z.string()).optional(),
        add_links: z.array(link).optional().describe("Append links, e.g. output files or URLs"),
        scheduled_on: z.string().date().nullable().optional().describe("Reschedule (YYYY-MM-DD) or null to unschedule"),
        due: z.string().date().nullable().optional(),
        today: z.boolean().optional(),
        parent_id: taskId.nullable().optional(),
        blocked_by: blockedBy.describe(
          "Replaces the tasks this one waits on ([] clears them). This delays the task, it doesn't approve it or change its status",
        ),
        sort_order: z.number().optional(),
        session_id: z.string().optional(),
        log: z.string().optional().describe("Progress note for the activity log"),
        actor: z.string().optional(),
      }),
    },
    async ({ id, log, actor, add_labels, remove_labels, add_links, team, blocked_by, ...fields }) => {
      if (team !== undefined) {
        try {
          (fields as Record<string, unknown>).team_id = team === null ? null : await resolveTeam(db, team);
        } catch (e) {
          return fail((e as Error).message);
        }
      }
      if (add_labels || remove_labels || add_links) {
        const cur = await db.from("tasks").select("labels,links").eq("id", id).single();
        if (cur.error) return fail(cur.error.message);
        if (add_labels || remove_labels) {
          const set = new Set([...(fields.labels ?? cur.data.labels), ...(add_labels ?? [])]);
          remove_labels?.forEach((l) => set.delete(l));
          fields.labels = [...set];
        }
        if (add_links) (fields as Record<string, unknown>).links = [...cur.data.links, ...add_links];
      }
      // First, so a rejected cycle leaves the rest of the update unapplied.
      if (blocked_by) {
        const problem = await setBlockers(db, id, blocked_by);
        if (problem) return fail(problem);
      }
      if (Object.keys(fields).length) {
        const { error } = await db.from("tasks").update(fields).eq("id", id);
        if (error) return fail(error.message);
      }
      if (log) await logEvent(db, id, "agent_log", log, actor ?? "claude");
      if (fields.status) await logEvent(db, id, "status", fields.status, actor ?? "claude");
      const { data } = await db.from("tasks").select("*,waiting_on").eq("id", id).single();
      return ok(blocked_by ? { ...withKey(data), blocked_by: [...new Set(blocked_by)] } : withKey(data));
    },
  );

  server.registerTool(
    "add_comment",
    {
      description:
        `Comment on a task. author='me' when relaying ${o}'s words (reaches a running agent session); ` +
        `'claude' for your own notes; 'agent' from a runner session. Non-'me' comments land in ${o}'s inbox.`,
      inputSchema: z.object({ id: taskId, body: z.string().min(1), author: author.default("claude") }),
    },
    async ({ id, body, author }) => {
      const { data, error } = await db
        .from("task_comments")
        .insert({ task_id: id, body, author })
        .select()
        .single();
      return error ? fail(error.message) : ok(data);
    },
  );

  server.registerTool(
    "draft_reply",
    {
      description:
        "Save a reply to the person who emailed a support inbox, on the task their email became. It is a draft only: " +
        `it is saved in that inbox's drafts, where ${o} or the team read it, edit it and send it; nothing is sent by this tool. A new draft replaces the task's earlier one.`,
      inputSchema: z.object({
        id: taskId,
        body: z.string().min(1).max(50000).describe("The whole reply as a plain-text email, from the greeting (always just \"Hi,\", no name) to the sign-off. Brief: the answer first, then short \"- \" lines when there are several points, usually under 120 words. No Markdown beyond those list lines."),
        awaits_reply: z.boolean().optional().describe("true when the reply asks the requester for something you need before their request can be finished (a screenshot, which client, a choice). Their support ticket then waits on them once the reply is sent, instead of being resolved."),
        follow_up: z.boolean().optional().describe("true when the reply tells the requester that something is still to come: a fix in progress, a change with the team, something you'll look at or do. Their ticket then stays open once the reply is sent, and when that work has landed this task comes back for a short follow-up telling them it is done. Leave it out when the reply is the whole answer, including a follow-up that reports the work finished."),
      }),
    },
    async ({ id, body, awaits_reply, follow_up }) => {
      const { data: task, error } = await db.from("tasks").select("id,external_ref,requested_by").eq("id", id).maybeSingle();
      if (error) return fail(error.message);
      const ref = task?.external_ref as { source?: string; id?: string; inbox_id?: string; message_id?: string } | null;
      if (!task) return fail(`CC-${id} not found.`);
      if (ref?.source !== "email" || !ref.id || !ref.inbox_id || !ref.message_id) return fail(`CC-${id} didn't come from a support email, so there is nobody to reply to.`);

      const { data: review, error: reviewError } = await db.from("support_tickets").select("reviewer_state").eq("task_id", id).maybeSingle();
      if (reviewError) return fail(reviewError.message);
      if (review?.reviewer_state && review.reviewer_state !== "Investigating")
        return fail("Support processing paused or closed in Linear. A reviewer must resume it before continuing.");
      const { data: pending, error: lookupError } = await db.from("email_messages").select("update_due_at")
        .eq("message_id", ref.message_id).eq("task_id", id).maybeSingle();
      if (lookupError) return fail(lookupError.message);
      if (pending?.update_due_at) return fail("An update is scheduled. Hand back to a person as ready without a draft. The runner will request the update.");
      const { data: live } = await db.from("email_drafts").select("agentmail_draft_id,in_reply_to,body").eq("task_id", id).eq("status", "draft").maybeSingle();
      // The draft people review is the one in the inbox, so without it there is nothing to hand over.
      let mailDraft: string;
      let recipients: { to: string[]; cc: string[] };
      try {
        ({ id: mailDraft, ...recipients } = await saveMailDraft(env as unknown as EmailEnv, {
          inboxId: ref.inbox_id,
          inReplyTo: ref.message_id,
          body,
          previous: live?.agentmail_draft_id ? { id: live.agentmail_draft_id, inReplyTo: live.in_reply_to, body: live.body } : null,
        }));
      } catch (err) {
        return fail(`The draft couldn't be saved in the inbox, so nothing was recorded: ${(err as Error).message}`);
      }
      await labelMessage(env as unknown as EmailEnv, ref.inbox_id, ref.message_id, ["drafted"]);

      // The unique index allows one live draft per task: retire the old one first.
      await db.from("email_drafts").update({ status: "superseded" }).eq("task_id", id).eq("status", "draft");
      const { data: draft, error: saveError } = await db
        .from("email_drafts")
        .insert({ task_id: id, inbox_id: ref.inbox_id, thread_id: ref.id, in_reply_to: ref.message_id, body, agentmail_draft_id: mailDraft, awaits_reply: awaits_reply ?? false, follow_up: follow_up ?? false })
        .select("id,created_at")
        .single();
      if (saveError) return fail(saveError.message);

      const to = (task.requested_by as { name?: string; email?: string } | null) ?? {};
      const quoted = body.split("\n").map((line) => `> ${line}`).join("\n");
      await db.from("task_comments").insert({
        task_id: id,
        author: "agent",
        body: `**Draft reply to ${to.name ?? to.email ?? "the requester"}** (not sent: it is in the inbox's drafts to review and send)${
          recipients.cc.length ? `\nCopied in: ${recipients.cc.join(", ")}` : ""
        }\n\n${quoted}`,
      });
      // Everyone the draft is addressed to, not only who wrote in: an agent told one name warns the
      // reviewer that the others are missing.
      return ok({
        draft: draft.id,
        task: `CC-${id}`,
        status: "saved as a draft in the inbox, not sent",
        to: recipients.to.length ? recipients.to : to.email ?? null,
        cc: recipients.cc,
      });
    },
  );

  server.registerTool(
    "complete_task",
    {
      description: "Mark a task done, with a short summary of what was done.",
      inputSchema: z.object({ id: taskId, summary: z.string().optional(), actor: z.string().optional() }),
    },
    async ({ id, summary, actor }) => {
      const { data, error } = await db
        .from("tasks")
        .update({ status: "done", question: null })
        .eq("id", id)
        .select()
        .single();
      if (error) return fail(error.message);
      await logEvent(db, id, "status", summary ? `done: ${summary}` : "done", actor ?? "claude");
      return ok(withKey(data));
    },
  );

  server.registerTool(
    "ask_human",
    {
      description:
        `Block a task on a question for ${o}: posts it as a comment, sets needs_you and puts it in their inbox. ` +
        "The runner resumes the session once they answer. For a choice, pass options: they show as buttons on the board.",
      inputSchema: z.object({
        id: taskId,
        question: z.string().min(1).describe("The full question with the context needed to answer it (Markdown)"),
        options: z
          .array(z.object({ label: z.string(), description: z.string().optional() }))
          .optional()
          .describe("Choices to pick from, e.g. [{label: 'Ship v1', description: 'as is'}]. They can still type something else."),
        multi_select: z.boolean().optional().describe("Allow picking several options"),
        session_id: z.string().optional().describe("Claude session id so the runner can resume"),
      }),
    },
    async ({ id, question, options, multi_select, session_id }) => {
      const patch: Record<string, unknown> = { status: "needs_you", question };
      patch.question_options = options?.length
        ? [{ question, header: null, multiSelect: Boolean(multi_select), options: options.map((o) => ({ label: o.label, description: o.description ?? null })) }]
        : null;
      if (session_id) patch.session_id = session_id;
      // Status first so the inbox gets one "question" entry; the comment trigger skips the duplicate.
      const { data, error } = await db.from("tasks").update(patch).eq("id", id).select().single();
      if (error) return fail(error.message);
      await db.from("task_comments").insert({ task_id: id, author: "agent", body: question });
      return ok(withKey(data));
    },
  );

  server.registerTool(
    "answer_task",
    {
      description: `Answer the open question on a needs_you task (as ${o}). Hands it back to the runner.`,
      inputSchema: z.object({ id: taskId, answer: z.string().min(1) }),
    },
    async ({ id, answer }) => {
      const { data, error } = await db
        .from("tasks")
        .update({ status: "ready", question: null })
        .eq("id", id)
        .eq("status", "needs_you")
        .select()
        .maybeSingle();
      if (error) return fail(error.message);
      if (!data) return fail(`CC-${id} isn't waiting on an answer.`);
      await db.from("task_comments").insert({ task_id: id, author: "me", body: answer });
      return ok(withKey(data));
    },
  );

  server.registerTool(
    "add_human_task",
    {
      description:
        `Hand a step to ${o}, e.g. 'Post this on LinkedIn' with the draft in instructions. ` +
        "Created as a ready human sub-task on today's list and flagged in his inbox.",
      inputSchema: z.object({
        parent_id: taskId,
        title: z.string().min(1).max(500),
        instructions: z.string().describe(`Everything ${o} needs: drafts, links, exact steps`),
        priority: priority.optional(),
      }),
    },
    async ({ parent_id, title, instructions, priority }) => {
      const parent = await db.from("tasks").select("team_id,project,labels,priority").eq("id", parent_id).single();
      if (parent.error) return fail(parent.error.message);
      const { data, error } = await db
        .from("tasks")
        .insert({
          title,
          description: instructions,
          parent_id,
          kind: "human",
          status: "ready",
          today: true,
          team_id: parent.data.team_id,
          project: parent.data.project,
          labels: parent.data.labels,
          priority: priority ?? parent.data.priority,
          source: "agent",
        })
        .select()
        .single();
      return error ? fail(error.message) : ok(withKey(data));
    },
  );

  server.registerTool(
    "open_ticket",
    {
      description:
        "Open a Linear issue for a change to one of the team's apps, with a task for the work under the task the request came in on. " +
        "For a support email that needs a bug fix, feature or change; not for looking something up, and not for work you are doing yourself in this session. " +
        `CGS engineering tickets always require a separate human approval in Control Center. Other inboxes may allow automatic approval from named requesters. Unapproved work waits for ${o}'s go-ahead, which this asks for. ` +
        "The issue appears in Linear within a minute, and what the working agent does is reported there.",
      inputSchema: z.object({
        id: taskId.describe("The task the request came in on"),
        title: z.string().min(1).max(250).describe("The change as a short imperative, e.g. 'Show training date on the client overview'"),
        description: z
          .string()
          .min(1)
          .max(20000)
          .describe("Markdown, read by the client's team in Linear and by the agent who does the work: what is wanted and why (who asked), where in the app, what you found about how to do it, and a 'Done when' checklist. No secrets, local paths or other clients' data."),
        repo: z.string().optional().describe("The team repo the change is in; the request's own repo when omitted"),
        priority: priority.optional(),
        start: z.boolean().optional().describe("false when they asked only for a ticket, not for the work to begin"),
      }),
    },
    async ({ id, title, description, repo, priority, start }) => {
      const { data: parent, error } = await db
        .from("tasks")
        .select("id,team_id,project,labels,priority,repo,external_ref,requested_by,team:teams(key,linear_teams)")
        .eq("id", id)
        .maybeSingle();
      if (error) return fail(error.message);
      if (!parent) return fail(`CC-${id} not found.`);
      const { data: review, error: reviewError } = await db.from("support_tickets").select("reviewer_state").eq("task_id", id).maybeSingle();
      if (reviewError) return fail(reviewError.message);
      if (review?.reviewer_state && review.reviewer_state !== "Investigating")
        return fail("Support processing paused or closed in Linear. A reviewer must resume it before continuing.");
      const team = parent.team as unknown as { key: string; linear_teams: string[] } | null;
      const linearTeam = team?.linear_teams?.[0];
      if (!linearTeam) return fail(`CC-${id}'s team has no Linear team in its settings, so there is nowhere to open a ticket. Hand the change to ${o} with add_human_task instead.`);

      // An agent that calls twice gets the ticket it already opened.
      const { data: existing } = await db
        .from("tasks")
        .select("id,status,external_ref")
        .eq("parent_id", id)
        .eq("title", title)
        .eq("external_ref->>source", "linear")
        .not("status", "in", OPEN)
        .limit(1);
      if (existing?.length) return ok({ task: `CC-${existing[0].id}`, status: existing[0].status, note: "This ticket was already opened." });

      // Approved only by a proven message, on this thread, from someone the inbox trusts with that.
      const ref = parent.external_ref as { source?: string; inbox_id?: string; message_id?: string } | null;
      let requiresDecision = false;
      let approvedBy: string | null = null;
      if (start !== false && ref?.source === "email" && ref.inbox_id) {
        const [{ data: inbox }, { data: messages }] = await Promise.all([
          db.from("support_inboxes").select("*").eq("inbox_id", ref.inbox_id).maybeSingle(),
          db.from("email_messages").select("from_address").eq("task_id", id).eq("trusted", true),
        ]);
        requiresDecision = inbox?.linear_team === "CGS";
        const approvers = ((requiresDecision ? [] : inbox?.approvers ?? []) as string[]).map((a) => a.trim().toLowerCase());
        approvedBy = (messages ?? []).map((m) => m.from_address as string).find((a) => approvers.includes(a.toLowerCase())) ?? null;
      }

      // New until the runner has opened the issue (runner/linear.mjs); it makes approved work ready then.
      const { data: task, error: insertError } = await db
        .from("tasks")
        .insert({
          title,
          description,
          parent_id: id,
          kind: "agent",
          status: "new",
          team_id: parent.team_id,
          project: parent.project,
          labels: ((parent.labels ?? []) as string[]).filter((l) => l === "support" || l === "urgent"),
          priority: priority ?? parent.priority,
          repo: repo ?? parent.repo,
          source: "agent",
          external_ref: { source: "linear", linear_id: crypto.randomUUID(), pending: true, team: linearTeam, start: Boolean(approvedBy) },
          requested_by: parent.requested_by,
        })
        .select("id")
        .single();
      if (insertError) return fail(insertError.message);
      await db.from("task_events").insert([
        { task_id: id, kind: "note", body: `opened a ticket for the work: CC-${task.id}`, actor: "claude" },
        { task_id: task.id, kind: "note", body: approvedBy ? `ticket from CC-${id}; ${approvedBy} asked for the work on the thread` : `ticket from CC-${id}; waiting for approval`, actor: "claude" },
      ]);
      if (!approvedBy) {
        const why = requiresDecision ? "CGS requires a human decision on every change" :
          start === false ? "Only a ticket was asked for" : "Nobody who can approve work asked for it on the thread";
        await db.from("notifications").insert({ task_id: task.id, kind: "handoff", body: `A ticket is being opened in Linear for this change. ${why}. Review the scope and set the engineering task to Ready to approve it.` });
      }
      return ok({
        update_scheduled: false,
        task: `CC-${task.id}`,
        linear: "the issue is opened within a minute",
        work: approvedBy ? "starts by itself in its own session once the issue is open" : `waits for ${o}'s go-ahead, which has been asked for`,
      });
    },
  );

  server.registerTool(
    "plan_today",
    {
      description:
        "Set today's list: flags the given task ids as today (and marks new ones ready, which starts agent tasks). " +
        "With replace=true, un-flags everything else first.",
      inputSchema: z.object({ ids: z.array(taskId).min(1), replace: z.boolean().default(false) }),
    },
    async ({ ids, replace }) => {
      if (replace) {
        const { error } = await db
          .from("tasks")
          .update({ today: false })
          .eq("today", true)
          .not("id", "in", `(${ids.join(",")})`);
        if (error) return fail(error.message);
      }
      const flagged = await db.from("tasks").update({ today: true }).in("id", ids);
      if (flagged.error) return fail(flagged.error.message);
      await db.from("tasks").update({ status: "ready" }).in("id", ids).eq("status", "new").eq("support_approval_required", false);
      const { data } = await db.from("tasks").select("id,title,kind,status").in("id", ids).order("sort_order");
      return ok((data ?? []).map(withKey));
    },
  );

  server.registerTool(
    "list_inbox",
    {
      description:
        `${o}'s inbox: agent questions, comments from Claude/agents, handed-off tasks, finished agent work. Unread first.`,
      inputSchema: z.object({
        unread_only: z.boolean().default(true),
        limit: z.number().int().min(1).max(100).default(30),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ unread_only, limit }) => {
      let q = db
        .from("notifications")
        .select("id,kind,body,read_at,created_at,task:tasks(id,title,status)")
        .order("created_at", { ascending: false })
        .limit(limit);
      if (unread_only) q = q.is("read_at", null);
      const { data, error } = await q;
      return error ? fail(error.message) : ok(data);
    },
  );

  server.registerTool(
    "mark_inbox_read",
    {
      description: "Mark inbox items read, by notification ids or everything for a task.",
      inputSchema: z.object({ ids: z.array(z.number().int()).optional(), task_id: taskId.optional() }),
    },
    async ({ ids, task_id }) => {
      if (!ids && !task_id) return fail("Pass ids or task_id.");
      let q = db.from("notifications").update({ read_at: new Date().toISOString() }).is("read_at", null);
      q = ids ? q.in("id", ids) : q.eq("task_id", task_id!);
      const { error } = await q;
      return error ? fail(error.message) : ok({ ok: true });
    },
  );

  server.registerTool(
    "list_teams",
    {
      description: "Teams (companies and Personal) with their projects. Use get_team for a team's briefing and repos.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async () => {
      const { data, error } = await db
        .from("teams")
        .select("key,name,kind,projects(name)")
        .order("sort_order")
        .order("id");
      if (error) return fail(error.message);
      const loose = await db.from("projects").select("name").is("team_id", null).order("name");
      return ok({
        teams: data.map((t) => ({ ...t, projects: t.projects.map((p: { name: string }) => p.name) })),
        projects_without_team: (loose.data ?? []).map((p) => p.name),
      });
    },
  );

  server.registerTool(
    "get_team",
    {
      description:
        "A team's briefing (context), GitHub org, working folder, projects with their specs, and local_repos: every repo " +
        `checked out on ${o}'s Mac (name, GitHub, description, aliases). Use a local_repos name as a task's repo. ` +
        `Pass include_reviews_url only when ${o} asks for the reviews list link.`,
      inputSchema: z.object({
        team: teamRef,
        include_reviews_url: z
          .boolean()
          .optional()
          .describe(`Only when ${o} asks for the reviews list link: also return reviews_url, the team's private table of everything sent for review. It opens every review the team has, so it isn't returned otherwise; don't put it in tasks, comments or outputs`),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ team, include_reviews_url }) => {
      let id: number;
      try {
        id = await resolveTeam(db, team);
      } catch (e) {
        return fail((e as Error).message);
      }
      const { data, error } = await db
        .from("teams")
        .select("key,name,kind,color,github,base_branch,context,repos,workdir,projects(name,description,repos),local_repos:repos(name,github_url,description,aliases,base_branch)")
        .eq("id", id)
        .eq("local_repos.hidden", false)
        .single();
      if (error) return fail(error.message);
      if (!include_reviews_url) return ok(data);
      return ok({ ...data, reviews_url: await reviewListUrl(db, env.PUBLIC_URL, { id, key: data.key }) });
    },
  );

  server.registerTool(
    "save_team",
    {
      description:
        "Create or update a team by key. context is a Markdown briefing every agent working on this team's tasks " +
        "reads first (what the company does, rules, tone, people). repos replaces the whole list.",
      inputSchema: z.object({
        key: z.string().regex(/^[a-z0-9][a-z0-9-]*$/).describe("Slug, e.g. 'flixr'"),
        name: z.string().min(1).max(80).optional().describe("Required when creating"),
        kind: z.enum(["company", "personal"]).optional(),
        color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
        context: z.string().optional(),
        repos: z.array(repo).optional(),
        workdir: z.string().optional().describe("Local folder for this team's work"),
        github: z.string().url().optional().describe("GitHub org or user URL, e.g. https://github.com/acme"),
      }),
    },
    async ({ key, ...fields }) => {
      const existing = await db.from("teams").select("id").eq("key", key).maybeSingle();
      if (existing.error) return fail(existing.error.message);
      const result = existing.data
        ? await db.from("teams").update(fields).eq("id", existing.data.id).select().single()
        : fields.name
          ? await db.from("teams").insert({ key, ...fields }).select().single()
          : null;
      if (!result) return fail(`No team "${key}" yet; pass name to create it.`);
      return result.error ? fail(result.error.message) : ok(result.data);
    },
  );

  server.registerTool(
    "save_project",
    {
      description:
        "Create or update a project by name: its team, a Markdown spec agents read, and repos. " +
        "Moving a project to another team moves its tasks.",
      inputSchema: z.object({
        name: z.string().min(1).max(120),
        team: teamRef.nullable().optional(),
        description: z.string().optional(),
        repos: z.array(repo).optional(),
        pr_review: z
          .enum(["owner", "agent", "daily"])
          .optional()
          .describe(
            `Who takes agents' PRs to merged: 'owner' (${o} gets a review-and-merge task; default), 'agent' ` +
              "(a fresh agent session waits for the repo's AI review pipeline, or runs /code-review where there is none, fixes what's left, and merges once CI is green) " +
              `or 'daily' (the same review, for all the team's open agent PRs at once, in one session each weekday evening; it merges only into the base branch, never the default branch, and hands ${o} what it held back)`,
          ),
      }),
    },
    async ({ name, team, ...fields }) => {
      const patch: Record<string, unknown> = { ...fields };
      if (team !== undefined) {
        try {
          patch.team_id = team === null ? null : await resolveTeam(db, team);
        } catch (e) {
          return fail((e as Error).message);
        }
      }
      const existing = await db.from("projects").select("id").ilike("name", name).maybeSingle();
      if (existing.error) return fail(existing.error.message);
      const result = existing.data
        ? await db.from("projects").update(patch).eq("id", existing.data.id).select().single()
        : await db.from("projects").insert({ name, ...patch }).select().single();
      return result.error ? fail(result.error.message) : ok(result.data);
    },
  );

  // ---------- Recurring tasks ----------

  const recurringId = z.preprocess(
    (v) => (typeof v === "string" ? Number(v.replace(/^r-/i, "")) : v),
    z.number().int().positive(),
  );
  const weekday = z.enum(WEEKDAYS);
  const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "HH:MM, 24-hour");
  const showRecurring = (r: { id: number; weekday: number }) => ({
    key: `R-${r.id}`,
    ...r,
    weekday: WEEKDAYS[r.weekday - 1],
  });
  const readRecurring = async (id: number) => {
    const { data, error } = await db.from("recurring_overview").select("*").eq("id", id).maybeSingle();
    if (error) return fail(error.message);
    return data ? ok(showRecurring(data)) : fail(`No recurring task R-${id}.`);
  };
  const recurringFields = {
    title: z
      .string()
      .min(1)
      .max(500)
      .describe("Title of each task it makes. {{week_start}} (that week's Monday) and {{date}} (the day it runs) become YYYY-MM-DD"),
    description: z.string().optional().describe("Markdown, as for add_task; {{week_start}} and {{date}} are filled in the same way"),
    kind: kind.optional().describe("Default agent"),
    priority: priority.optional(),
    team: teamRef.optional().describe("Team key or name; inherited from the project when omitted"),
    project: z.string().optional(),
    repo: z.string().optional().describe("For code work: a local_repos name from get_team"),
    labels: z.array(z.string()).optional(),
    weekday: weekday.describe("The day of the week it runs"),
    time: clock.describe("Local time it runs, HH:MM (24-hour)"),
    time_zone: z.string().optional().describe(`IANA time zone of time; default ${timeZone}`),
  };
  const recurringRow = async (fields: Record<string, unknown>) => {
    const { team, weekday: day, time, ...rest } = fields as {
      team?: string;
      weekday?: (typeof WEEKDAYS)[number];
      time?: string;
    } & Record<string, unknown>;
    const row: Record<string, unknown> = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined));
    if (team) row.team_id = await resolveTeam(db, team);
    if (day) row.weekday = WEEKDAYS.indexOf(day) + 1;
    if (time) row.at_time = time;
    return row;
  };

  server.registerTool(
    "add_recurring_task",
    {
      description:
        "Make a recurring task: every week, on the weekday at the time given, a normal task is made from it, ready and scheduled " +
        "for that day (agent tasks then start by themselves). Only occurrences after now are made. Only " +
        `${o} can let one send email, in the app; this tool can't.`,
      inputSchema: z.object({ ...recurringFields, source: z.string().optional() }),
    },
    async ({ kind: k, time_zone, ...fields }) => {
      let row: Record<string, unknown>;
      try {
        row = await recurringRow({ ...fields, kind: k ?? "agent", time_zone: time_zone ?? timeZone });
      } catch (e) {
        return fail((e as Error).message);
      }
      const { data, error } = await db.from("recurring_tasks").insert(row).select("id").single();
      if (error) return fail(error.code === "22023" ? `Unknown time zone "${time_zone}".` : error.message);
      return readRecurring(data.id);
    },
  );

  server.registerTool(
    "update_recurring_task",
    {
      description:
        "Change a recurring task (R-<id>). Tasks it already made keep what they had. One that may send email can only be paused or resumed here; " +
        `${o} changes the rest in the app.`,
      inputSchema: z.object({ id: recurringId, ...recurringFields, weekday: weekday.optional(), time: clock.optional(), title: recurringFields.title.optional() }),
    },
    async ({ id, ...fields }) => {
      let row: Record<string, unknown>;
      try {
        row = await recurringRow(fields);
      } catch (e) {
        return fail((e as Error).message);
      }
      if (!Object.keys(row).length) return readRecurring(id);
      const { data, error } = await db.from("recurring_tasks").update(row).eq("id", id).select("id");
      if (error) return fail(error.code === "22023" ? `Unknown time zone "${fields.time_zone}".` : error.message);
      return data.length ? readRecurring(id) : fail(`No recurring task R-${id}.`);
    },
  );

  server.registerTool(
    "list_recurring_tasks",
    {
      description: "List recurring tasks: schedule, whether each is paused, when it next runs, the task it last made and whether it may send email.",
      inputSchema: z.object({ team: teamRef.optional(), include_paused: z.boolean().default(true) }),
    },
    async ({ team, include_paused }) => {
      let query = db.from("recurring_overview").select("*").order("id");
      if (!include_paused) query = query.eq("active", true);
      if (team) {
        try {
          query = query.eq("team_id", await resolveTeam(db, team));
        } catch (e) {
          return fail((e as Error).message);
        }
      }
      const { data, error } = await query;
      return error ? fail(error.message) : ok((data ?? []).map(showRecurring));
    },
  );

  const setRecurringActive = async (id: number, active: boolean) => {
    const { data, error } = await db.from("recurring_tasks").update({ active }).eq("id", id).select("id");
    if (error) return fail(error.message);
    return data.length ? readRecurring(id) : fail(`No recurring task R-${id}.`);
  };

  server.registerTool(
    "pause_recurring_task",
    {
      description: "Pause a recurring task: it makes no tasks until resumed. Tasks it already made are left alone.",
      inputSchema: z.object({ id: recurringId }),
    },
    async ({ id }) => setRecurringActive(id, false),
  );

  server.registerTool(
    "resume_recurring_task",
    {
      description: "Resume a paused recurring task from its next occurrence; ones missed while it was paused aren't made.",
      inputSchema: z.object({ id: recurringId }),
    },
    async ({ id }) => setRecurringActive(id, true),
  );

  // ---------- Outbound webhooks ----------

  server.registerTool(
    "add_webhook",
    {
      description:
        "Subscribe a URL to a team's events, or one project's. A team can have several. Returns the signing secret, " +
        "once: hand it straight to the receiving system, and don't put it in tasks, comments or files.",
      inputSchema: z.object({
        team: teamRef,
        url: z.string().url().describe("https; the receiver verifies each request as described in the README"),
        project: z.string().optional().describe("Only this project's tasks. Omit for the whole team"),
        events: z
          .array(webhookEvent)
          .min(1)
          .optional()
          .describe("Default: everything except comment.added, which is opt-in because it's noisy"),
        scope: z
          .enum(["external", "all"])
          .default("external")
          .describe("external: only tasks that came from another app (with an external_ref). all: every task in scope"),
      }),
    },
    async ({ team, url, project, events, scope }) => {
      let teamId: number;
      try {
        teamId = await resolveTeam(db, team);
      } catch (e) {
        return fail((e as Error).message);
      }
      let projectId: number | null = null;
      if (project) {
        const found = await db.from("projects").select("id").ilike("name", project).maybeSingle();
        if (found.error) return fail(found.error.message);
        if (!found.data) return fail(`No project "${project}".`);
        projectId = found.data.id;
      }
      const { data, error } = await db.rpc("create_webhook", {
        p_team: teamId,
        p_url: url,
        p_project: projectId,
        p_events: events ?? null,
        p_scope: scope,
      });
      if (error) return fail(error.code === "23514" ? "The URL must be https, with no credentials in it." : error.message);
      return ok(data);
    },
  );

  server.registerTool(
    "list_webhooks",
    {
      description: "List webhooks with whether each is active or paused (and why), how its last delivery went and how many events are waiting.",
      inputSchema: z.object({ team: teamRef.optional() }),
    },
    async ({ team }) => {
      let query = db.from("webhook_overview").select("*").order("id");
      if (team) {
        try {
          query = query.eq("team_id", await resolveTeam(db, team));
        } catch (e) {
          return fail((e as Error).message);
        }
      }
      const { data, error } = await query;
      return error ? fail(error.message) : ok(data);
    },
  );

  server.registerTool(
    "test_webhook",
    {
      description:
        "Send a signed ping now and report the answer. Works on a paused webhook, to check it before resuming; a failed ping isn't retried and doesn't count against the webhook.",
      inputSchema: z.object({ id: webhookId }),
    },
    async ({ id }) => {
      const { data: delivery, error } = await db.rpc("test_webhook", { p_webhook: id });
      if (error) return fail(error.message);
      await deliverWebhooks(env, delivery);
      const result = await db
        .from("webhook_deliveries")
        .select("status,last_http,last_error,event_id")
        .eq("id", delivery)
        .single();
      if (result.error) return fail(result.error.message);
      // A cron run can claim it first, in which case it's on its way and the last delivery will show how it went.
      return ok({ delivered: result.data.status === "delivered", ...result.data });
    },
  );

  const setActive = async (id: number, active: boolean, reason?: string) => {
    const { error } = await db.rpc("set_webhook_active", { p_webhook: id, p_active: active, p_reason: reason ?? null });
    if (error) return fail(error.message);
    const { data, error: readError } = await db.from("webhook_overview").select("*").eq("id", id).single();
    return readError ? fail(readError.message) : ok(data);
  };

  server.registerTool(
    "pause_webhook",
    {
      description: "Stop sending to a webhook. Its events keep queueing, and go out if it's resumed (events older than 30 days are dropped).",
      inputSchema: z.object({ id: webhookId, reason: z.string().max(500).optional() }),
    },
    async ({ id, reason }) => setActive(id, false, reason),
  );

  server.registerTool(
    "resume_webhook",
    {
      description: "Start sending to a paused webhook again, including everything that queued or failed while it was paused.",
      inputSchema: z.object({ id: webhookId }),
    },
    async ({ id }) => setActive(id, true),
  );

  server.registerTool(
    "delete_webhook",
    {
      description: "Delete a webhook, its secret and anything still waiting to be sent to it.",
      inputSchema: z.object({ id: webhookId }),
    },
    async ({ id }) => {
      const { data, error } = await db.from("webhooks").delete().eq("id", id).select("id");
      if (error) return fail(error.message);
      return data.length ? ok({ deleted: id }) : fail(`No webhook ${id}.`);
    },
  );

  return server;
}
