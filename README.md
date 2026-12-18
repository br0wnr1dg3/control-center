# Control Center

A personal, Linear-style task board for everything that isn't engineering, built to be driven by Claude. Capture tasks from any Claude surface (CLI, web, desktop, Slack) or by forwarding an email; agent tasks run themselves in Claude Code sessions on your Mac, and anything that needs a human comes back to your inbox.

```
Claude CLI / web / app / Slack ─┐
Email (AgentMail webhook) ──────┼─► Cloudflare Worker (MCP + OAuth) ─► Supabase Postgres ◄─┬─ Mac app (SwiftUI)
                                │                                                            └─ Runner (launchd) ─► cmux + claude
```

- `supabase/migrations/`: schema (tasks, comments, notifications, teams, projects, repos) and triggers
- `mcp/`: Cloudflare Worker with the MCP tools, passphrase-gated OAuth (single owner) and email capture
- `runner/`: picks up ready agent tasks and runs each in its own `claude` session (cmux workspace, git worktree, Remote Control), then cleans up
- `mac/`: SwiftUI board app: Inbox, Reviews, Today, Upcoming calendar, board, full-page tasks, team settings

Built for one person (single owner, service-role access, macOS paths). To run your own:

- Point it at your Supabase project and Worker URL (`CC_SUPABASE_URL`, `PUBLIC_URL`, `wrangler.jsonc`).
- Set your name for agent and connector prompts: the `OWNER_NAME` Worker secret and `CC_OWNER_NAME=<name> runner/install.sh`. Unset, they say "the owner".
- Personal setup (teams, GitHub orgs, folders, base branches, pinned projects, repo nicknames) is data, not code: set it in the app's team settings, or copy `supabase/seed.example.sql` to the git-ignored `supabase/seed.local.sql` and run it once.

## Task model

`kind`: `human` | `agent` | `either` · `status`: `new → ready → in_progress → needs_you → done` (or `cancelled`)
`scheduled_on` is the day to do it (calendar; agent tasks wait for it), `due` the deadline.
"Today" = `today = true`, or scheduled/due on or before today, not done. Descriptions and comments are Markdown.

**Teams** are companies plus Personal. Each has a Markdown briefing (`context`), repos (`[{name, url, path}]`)
and a working folder; **projects** belong to one team and have their own spec and repos. Tasks keep `project` as
text and inherit the project's team (trigger `sync_task_project`); moving a project moves its tasks. The runner
puts the team briefing, project spec and repo paths at the top of every agent prompt.

### Stages

`task_dependencies` makes one task wait on others (`blocked_by` on `add_task` / `update_task`; `get_task` shows `blocked_by` and `blocks`). Self-references and cycles are rejected. Blockers delay a task, they don't approve it: `ready` still means the owner said go, and no trigger ever moves a task to `ready`.

`waiting_on(task)` is the one definition of waiting: the blockers still open, neither `done` nor `cancelled`. It's a SQL function PostgREST exposes as a computed column (`select=*,waiting_on`, `waiting_on=eq.{}`).

- **While waiting**: the runner doesn't start a `ready` agent task, and it's left out of the `agent_ready` view. A `ready` task for the owner stays off Today, with a "Waiting on CC-x" badge.
- **Last open blocker finishes**: a `ready` agent task starts as usual, once `scheduled_on` arrives. A `ready` task for the owner lands in the inbox. A `new` task stays `new`, since it still needs approving.
- **A blocker is cancelled**: a `new` or `ready` task moves to `needs_you` with a note. Answering makes it `ready`, and it still waits for any other open blockers. It's never cancelled silently.
- **A blocker is removed or deleted while open**: the task stops waiting, and that's logged on it.

Other statuses are left alone: a started task keeps going even if a blocker is added. A live session keeps receiving comments and answers while waiting. Reopening a blocker makes `ready` tasks wait again.

So to chain stages that run themselves, approve them all up front: `add_task(ready=true, blocked_by=[...])`.

## Recurring tasks

A recurring task (`recurring_tasks`, `R-<id>`) is a stored task (title, description, team, project, repo, kind, labels, priority) with a weekly schedule: an ISO weekday, a local time and a time zone (`America/Los_Angeles` by default, the Worker's `TIMEZONE`). Every minute the Worker's cron calls `spawn_recurring_tasks()`, which makes a normal task for each template whose latest occurrence has come round: status `ready`, `scheduled_on` that day, `source = 'recurring'`, so an agent task starts by itself like any other. `{{week_start}}` (that week's Monday) and `{{date}}` (the day it runs) in the title and description become `YYYY-MM-DD`.

- **Once per occurrence.** The occurrence is claimed on the template row before its task is made, and `tasks (recurring_task_id, occurrence)` is unique, so a cron that fires twice, or two at once, makes one task. A run that comes late still makes the latest occurrence (for its own day, not the late one); one more than a week late skips the one before. A task deleted by hand isn't made again.
- **New, paused and resumed.** Occurrences before a template was made, or before it was last resumed (`active_since`), aren't made: a new template starts with its next occurrence, and a paused one doesn't catch up.
- **Tools and app:** `add_recurring_task`, `update_recurring_task`, `list_recurring_tasks`, `pause_recurring_task`, `resume_recurring_task`; the app lists a team's under **Recurring tasks** in its settings, with pause, resume, delete and the email settings below. Only `spawn_recurring_tasks` can link a task to a template (`recurring_task_id`, `occurrence`).

### The email exception: `cc-send-email`

Everywhere else, nothing an agent can call sends email. One exception: a recurring task the owner has let send email (`may_send_email`, with `email_from`, an AgentMail inbox, and `email_to`, the addresses it may send to). Its tasks may each send **one** email, from that inbox, to addresses on that list, with the runner's `cc-send-email`:

```bash
cc-send-email [<task id>] --subject "Weekly deck" --text-file body.txt [--html-file body.html] [--attach deck.pdf]... [--to a@x.com,b@y.com]
```

It refuses (exit 3, with the reason) a task no recurring task made, one whose template doesn't allow email (now, not when the task was made), a done or cancelled task, any other `--from`, any address not on the list, and a second send. The task defaults to `$CC_TASK_ID`, `--to` to the whole list. Each send is recorded in `email_sends` (claimed before sending, so two at once send one; a failed send gives the claim back) and logged on the task with its sender, recipients, subject and AgentMail message id. The session's prompt says the task may send, and from and to where.

- **Only the owner sets it.** The email fields can only be set or changed from the app (requests marked `x-cc-client: app`) or SQL run directly; the database refuses them from the MCP tools, the runner, anything else holding the service key, support email and inbound events. While a template may send, the same goes for what it asks an agent to do (title, description, schedule…); anyone can still pause or resume it. Like the other checks on who's calling with the service key, this is a boundary of code, not of credentials.
- **The send key** is a separate AgentMail API key, with `message_send` on the sending inbox and nothing more if AgentMail allows that scope. It lives only on the runner machine: the Keychain item `control-center agentmail send key` (account `control-center`), or `CC_AGENTMAIL_SEND_KEY` in the environment. The Worker never gets it, and the support inboxes' key keeps no send permission. To install it: `security add-generic-password -a control-center -s "control-center agentmail send key" -w` (it prompts for the key). `cc-send-email` also reads the service key from the Keychain (`control-center service key`), and `CC_SUPABASE_URL` / `CC_AGENTMAIL_API_URL` override where it sends.
- **The only caller.** `runner/send-email.mjs` is the only code that calls an AgentMail endpoint that sends (`/messages/send`, `/reply`, `/reply-all`, `/forward`, `/drafts/<id>/send`), with one older exception: the capture inbox's confirmation to the owner of what their forward became (`reply()` in `mcp/src/email.ts`). No MCP tool, `draft_reply`, support-inbox flow, inbound event or Worker route reaches it. `node --test runner/send-guard.test.mjs` (no database) reads the source and fails on any other caller, on anything but `send-email.mjs` reading the send key, and if `sendEmail` stops checking the flag, sender and recipients before it sends.
- Tests: `CC_SUPABASE_URL=http://127.0.0.1:57721 CC_SERVICE_KEY=<demo key> node --test runner/send-email.test.mjs` (local database, fake AgentMail) and `mcp/test/recurring.test.mjs` (with `wrangler dev --test-scheduled`).

## MCP tools

| Tool | Purpose |
| --- | --- |
| `add_task` | Capture a task (`team`, `project`, `scheduled_on`; `ready: true` skips `new`; agent+ready = runner queue) |
| `list_tasks` | Views: `today`, `upcoming`, `new`, `agent_ready`, `needs_you`, `human`, `open`, `done_recent`; filter by team/project/label/priority |
| `get_task` | Task + subtasks + comments + activity |
| `update_task` | Change fields (incl. `team`), labels, links; append a progress `log` |
| `add_comment` | Comment (`me` reaches a running agent; others land in the inbox) |
| `complete_task` | Mark done with a summary |
| `ask_human` | Block on a question (→ `needs_you`, keeps `session_id` for resume) |
| `answer_task` | Answer from any surface (→ `ready`, runner resumes) |
| `add_human_task` | Agent hands a step to you as a subtask on today's list |
| `draft_reply` | Agent saves a reply to a support email as a draft for a person to send (never sends) |
| `open_ticket` | Agent opens a Linear issue, and a task for the work, for a change a support email asked for |
| `plan_today` | Set today's list |
| `list_inbox` / `mark_inbox_read` | Notifications: questions, comments, hand-offs, finished work |
| `list_teams` / `get_team` | Teams and projects; a team's briefing, repos and project specs |
| `save_team` / `save_project` | Create or update a team (by key) or project (by name) |
| `add_recurring_task` / `update_recurring_task` / `list_recurring_tasks` / `pause_recurring_task` / `resume_recurring_task` | Weekly recurring tasks (see above); none of them can let one send email |
| `add_webhook` / `list_webhooks` / `test_webhook` / `pause_webhook` / `resume_webhook` / `delete_webhook` | Outbound webhooks for a team or project (see below) |

## Local dev

```bash
supabase start                      # ports 577xx (see supabase/config.toml)
cd mcp && cp .dev.vars.example .dev.vars   # fill from `supabase status -o env`
npm run dev                         # http://localhost:8787; GET /__scheduled runs the cron once
node scripts/smoke.mjs              # full OAuth + tool round-trip
```

## Deploy

1. **Supabase**: create a project, then `supabase link --project-ref <ref> && supabase db push`. On an update, push migrations before deploying the Worker: a Worker that knows an inbound event type the database doesn't yet answers it `422`. `db push` applies each migration file as one transaction, which some rely on (the `review.outcome` migration drops `decide_review` and makes it again, and the live Worker must never see it missing), so don't paste such a file into a SQL console statement by statement.
2. **Cloudflare** (from `mcp/`):
   ```bash
   npx wrangler login
   npx wrangler kv namespace create OAUTH_KV        # paste id into wrangler.jsonc
   npx wrangler deploy                              # note the workers.dev URL
   # set PUBLIC_URL in wrangler.jsonc to that URL, then:
   npx wrangler secret put SUPABASE_URL
   npx wrangler secret put SUPABASE_SERVICE_ROLE_KEY
   npx wrangler secret put OWNER_PASSPHRASE         # long, random
   npx wrangler deploy
   node scripts/smoke.mjs https://<url> '<passphrase>'
   ```
3. **Connect**:
   - Claude Code: `claude mcp add --scope user --transport http control-center https://<url>/mcp`, then `/mcp` to sign in
   - claude.ai (each account): Settings → Connectors → Add custom connector → `https://<url>/mcp`
   - Slack: enable the same connector for Claude in Slack

## Email capture (`mcp/src/email.ts`)

Forward an email to **brownridge@agentmail.to** and it becomes task(s). AgentMail posts each message to `/hooks/agentmail` (Svix signature checked with `AGENTMAIL_WEBHOOK_SECRET`). Only `ALLOWED_SENDERS` count, and only when DKIM/DMARC pass for that domain. With `ANTHROPIC_API_KEY` set, Claude (structured output) writes proper tickets: team, project, kind, dates, split into several if needed; without it the subject and email become one plain ticket. Tickets land as **New**; "@agent" in your own note (not the forwarded text) makes agent tickets Ready. The inbox replies with the CC keys.

## Support inboxes (`mcp/src/support.ts`)

A client emails an AgentMail inbox of its own (say `support@client.example`) and each thread becomes one task that an agent works and answers **as a draft**. Nothing here sends email: `draft_reply` saves a reply draft in that inbox (and a row in `email_drafts`), and a person reads, edits and sends it from AgentMail.

People work the inbox in AgentMail, so the decisions show there. Each message is labelled with its kind (`bug`, `question`, `other`, `no-action`), plus `urgent`, `needs-triage` or `unverified-sender` as the table below says; a later message on a thread is `follow-up`. The draft carries `needs-review` and its message gains `drafted`, then `replied` once AgentMail's `message.sent` event says a reply went, which also finishes a question or request that was waiting for that review (a bug stays open for its pull request). Subscribe the webhook to `message.sent` as well as `message.received`. The Worker's AgentMail key needs `message_read`, `message_update`, `draft_create`, `draft_read`, `draft_update` and `draft_delete`, and should be given none of `message_send`, `message_reply` or `draft_send`.

The same webhook as email capture delivers the message; any inbox listed in `support_inboxes` is a support inbox. Jev ([TypeSafe](https://docs.typesafe.ai), `TYPESAFE_API_KEY`) answers four questions about the email in one request: what kind it is (bug / question / other / no action), whether it's urgent, whether it holds several issues, and which of the team's repos it is about. Code decides what follows:

| The email is | Task |
| --- | --- |
| from an allowed sender (DKIM/DMARC passing), judged a bug, question or other at ≥ 60% | **Ready** agent task, labelled `support` + the kind (`urgent` and priority 1 if so), repo set when Jev is ≥ 60% sure of it; screenshots and files attached |
| judged "no action" (thanks, auto-replies) at ≥ 85% | **Done**, labelled `no-action`, for the record |
| from anyone else, or failing DKIM/DMARC | **New**, labelled `unverified-sender`: a person decides |
| not judged confidently, or Jev is unreachable or has no key | **New**, labelled `needs-triage` |

**CGS support desk.** For CGS, a bug investigation is read-only. Link existing CGC work or use `open_ticket` for a separate engineering task. Every CGS engineering task waits in New regardless of sender, urgency or the inbox approvers setting. Review the CGC issue and change the engineering task from New to Ready in the Control Center app. The investigation, approval of held email, Linear delegation and bulk planning do not grant approval. For a non-urgent bug without a reply or draft, the first update is requested when the runner sees the first linked child PR or 30 minutes after approval. The handoff returns to a human while waiting. Urgent reports and requests awaiting approval can be acknowledged immediately. Only a person sends. Staging alone never establishes that testing started or production changed.

**Decision comments.** On a CGS issue that needs a decision, click Reply under the latest Tech Support decision comment. Use `Investigate`, `On hold`, `Waiting on client`, `No action` or `Resolved`. For investigation instructions, write `Investigate. Check similar cases too.` An investigation is read-only. The runner acknowledges the command in that thread and posts a short finding after handoff. Reply “Draft an email” or “Send email to confirm …” to request a fresh draft. The reviewer sees the subject, recipients and text before a team approver can reply `Approve` within 24 hours. Any other reviewer reply cancels the request. If the runner cannot verify the draft, review and send manually in AgentMail. The runner needs draft read and send access on that inbox. Check Sent before retrying any unconfirmed send. The separate approval for a data change never authorizes email. Only the configured inbox reviewer and team approvers can issue commands. Top-level comments, edits, quotes and replies on older email decisions do not start work. Use the status menu to reopen a closed case. Engineering approvals remain in Control Center.

**Reviewer decisions in Linear.** The Mac Studio checks the CGS board for changes about once a minute. The latest human workflow change controls the parent support task only. Wait for the support summary to reflect the new decision. A separate engineering approval is always required.

| Select in CGS | Effect |
| --- | --- |
| Investigating | Start or resume read-only support work on the latest verified message. A removed sender cannot be started. |
| On hold | Pause work and scheduled replies. New messages stay on the thread. Move to Investigating to resume. |
| Waiting on client | Pause until an approved, authenticated reply arrives or a reviewer chooses Investigating. |
| No action | File without a reply and cancel support processing. |
| Resolved | Mark the support task complete after checking what was delivered and communicated. |

Closing a case preserves existing drafts and never sends email. A verified follow-up reopens the same support task. To reopen it manually, select Investigating. Changes to Needs decision, Reply ready, In development and In testing are corrected from task and release evidence. A change to a linked CGC engineering issue is separate from a CGS review. The last reviewer decision and time live on `support_tickets`, with the actor and decision in `task_events`. The runner checks Linear history and ignores its own changes. Historical transitions before rollout do not trigger work.

The Linear-enabled runner reconciles CGS every 15 minutes, including linked engineering issues, task PRs and GitHub PRs attached to CGC issues. It manages the status, four queue labels and the summary above **Original request**. Put human notes below that heading or in comments. Use **Needs action**, **Engineering**, **Customer updates owed** and **Stuck** in Linear. Board configuration is a one-time admin step. With a Linear personal API key for a CGS team admin available as `CGS_LINEAR_API_KEY` in the current shell, run `node runner/setup-support-board.mjs` to inspect, then `node runner/setup-support-board.mjs --apply` to create missing states, team labels and shared views. Clear the variable afterward. The runner uses its existing app permissions and picks up the new settings on its next pass. Inspect `support_tickets.desk.setup_pending` for permission gaps. A missing custom state falls back to Investigating or With engineering. The Worker checks the oldest 15 live CGS draft records against AgentMail every quarter hour. Missing drafts require review and edited drafts are protected against automatic replacement. A customer acknowledgement preserves a promised update. A draft older than 24 hours or predating linked activity is flagged for review. At 6 PM Pacific the CGS Slack digest includes the engineering tickets created since the last reporting window, including work already finished, and carries outstanding approvals forward until decided. Weekends only include this engineering section when there is something to report. Weekdays also highlight decisions and the oldest drafts. Routine handoffs without drafts stay out of Slack.

**CareerSuite production checks.** For CGS, the desk links to the latest successful `deploy-cms.yml` push on main when every linked PR merge is included in that release. If the latest run is pending or failed, the runner leaves deployment unconfirmed. After deployment, outstanding communication appears in **Customer updates owed**. Before sending the final reply, record the actual outcome on the support task in a Control Center comment beginning with `Production verified: ` and describe the checks. The follow-up agent is prompted to do this. A final send after verification can resolve the case when no work, draft, question, sender hold or promise remains. A single short trusted acknowledgement can also qualify. Extra text or attachments require review. Manual tasks stay open until a person confirms them.

Other inboxes use the original playbook. A bug: triage read-only, post findings, draft the reply, then fix it in a pull request if the cause is clear and the change is small and safe (never migrations, sign-in, billing or client data). A question: answer from the code and data. A request for a change to an app: work out what it involves, then open a ticket (below). Any other request: do the read-only part, hand changes to a person. The agent then hands the task back (`kind: human`, Ready) for someone to review the draft; commenting on the task sends it back to the agent, and a new `draft_reply` replaces the old draft.

The thread is the task's `external_ref` (`{source: "email", id: <thread id>, inbox_id, message_id}`), so the runner tells the agent the email is someone else's words, and a later message on the thread joins the same task as a comment. From an allowed sender that comment is typed into the agent's session (`task_comments.for_agent`), and wakes a task the agent had finished; from anyone else it only shows on the board. `email_messages` records every message once with what Jev said.

**Named senders only.** Apply the named support senders migration and deploy the Worker before enabling this mode. Set `named_senders_only = true`, replace `allowed_senders` with the verified addresses and clear `allowed_domains` in one update to the intended inbox. This mode ignores domains even if configured. An unlisted or unauthenticated sender leaves only an `email_messages` record with `classification.blocked = true`, including on replies. No task, draft, approval request or classification follows. Drafting also checks the current list for older tasks. Review existing tasks and unsent drafts separately before switching over. The setting controls requesters only. It leaves reply-all recipients and engineering approvers unchanged. Edit `allowed_senders` to change membership without redeploying.

**Tickets.** A change to an app isn't made in the email's own session. The agent calls `open_ticket`, which makes a sub-task for the work with `external_ref` `{source: "linear", linear_id, pending: true, team, start}`, and the runner (which holds the Linear credentials) opens an issue under that id in the team's first Linear team, delegated to the app. From then on it is a delegated issue like any other: the work runs in its own session and worktree, and its comments, questions and pull request are reported on the issue (see [Linear](#linear-runnerlinearmjs)). The task is held as New until the issue exists. Outside CGS it then becomes Ready by itself only if a proven message on that thread came from someone in the inbox's `approvers`; anyone else's ticket, or one asked for without the work (`start: false`), has its issue and waits in New with a note in the inbox. A ready agent task runs with permissions skipped, so `approvers` is the list of people whose email can start code work: keep it short. A team with no Linear team set gets no ticket, and the agent hands the change to a person instead.

**Hearing about it.** A thread that waits in New for approval puts a note in the inbox, as a hand-back for review does, and both are announced in Slack if that's set up (see [Slack](#slack-mcpsrcslackts)).

Setting one up:

1. Add the inbox: `insert into support_inboxes (inbox_id, team_id, project, allowed_domains) select 'support@client.example', id, 'Support', '{client.example}' from teams where key = 'acme';` (`allowed_senders` for single addresses; `auto_start = false` makes every thread wait in New; `approvers` are the addresses whose request for a change starts the work, empty by default).
2. Point an AgentMail webhook for that inbox (`message.received`) at `/hooks/agentmail`. If it isn't the capture inbox's webhook, put its secret in `SUPPORT_WEBHOOK_SECRET`, and if the inbox is in another AgentMail account, its key in `SUPPORT_AGENTMAIL_API_KEY`. A key that can read messages is enough: give it no send permission.
3. `wrangler secret put TYPESAFE_API_KEY`.

Tests: `node --test mcp/test/support.test.mjs` (local database, `wrangler dev` with the support lines of `.dev.vars.example`; the test runs a fake AgentMail and Jev).

## Inbound events (`mcp/src/inbound.ts`)

A trusted app sends events to `POST /hooks/inbound`. Each team has its own secret, the Worker secret `INBOUND_SECRET_<TEAM KEY>` (uppercase, `-` as `_`, e.g. `npx wrangler secret put INBOUND_SECRET_ACME`); a team without one accepts nothing. Every request is signed:

| Header | Value |
| --- | --- |
| `X-CC-Team` | Team key |
| `X-CC-Timestamp` | Unix seconds, within 5 minutes |
| `X-CC-Signature` | `v1=` + hex HMAC-SHA256 of `<timestamp>.<raw body>` |

Every event has `id` (unique per team and source), `source` (lowercase name of the sending app) and `type`:

```jsonc
{ "id": "evt_1", "source": "myapp", "type": "job.create", "job": {
    "id": "job_42", "url": "https://myapp.example/jobs/42", "title": "Make the launch video",
    "description": "Markdown", "kind": "human", "project": "Video", "labels": ["launch"], "priority": 2,
    "scheduled_on": "2026-12-01", "due": "2026-12-05", "ready": false,
    "requested_by": { "name": "Sam", "email": "sam@example.com" },
    "stages": [
      { "id": "job_42/uploads", "title": "Wait for uploads", "kind": "human" },
      { "id": "job_42/cut", "url": "https://myapp.example/jobs/42/cut", "title": "Cut the video", "kind": "agent", "ready": true, "blocked_by": ["job_42/uploads"] }
    ] } }
{ "id": "evt_2", "source": "myapp", "type": "stage.ready", "task": "job_42/uploads", "note": "uploads complete" }
{ "id": "evt_3", "source": "myapp", "type": "comment", "task": "job_42", "body": "Client added a note", "author": "Sam" }
{ "id": "evt_4", "source": "myapp", "type": "stage.add", "job": "job_42", "stage":
    { "id": "job_42/finish", "title": "Finish the other sizes", "kind": "agent", "ready": true, "blocked_by": ["job_42/cut"] } }
{ "id": "evt_5", "source": "myapp", "type": "review.outcome", "task": "job_42/cut", "outcome": "approved",
  "review": 7, "reviewer": "Sam (myapp QA)", "note": "Optional, one line" }
```

- **`job.create`** makes the parent task and its stages as sub-tasks, all or nothing, and responds with `{ "tasks": { "<your id>": <CC id> } }`. Each task's `external_ref` is `{source, id, url}`; `requested_by` goes on all of them, and stages inherit the job's labels and priority unless they set their own. `blocked_by` names stages of the same job. A project must be new or already in the sender's team.
- **`stage.add`** adds one stage to a job the same source made earlier in this team, e.g. after a review decision. `job` is your id of that job (the top-level task, not one of its stages); `stage` takes the same fields as a stage of `job.create` and is made the same way: a sub-task of the job with its own `external_ref`, the job's project and `requested_by`, and the job's labels and priority as they are now unless it sets its own. `blocked_by` names stages already in that job. It responds with `{ "tasks": { "<your stage id>": <CC id> } }`. A cancelled job answers `409` and takes no stage; a done job still takes one.
- **`stage.ready`** moves a `new` task to `ready`. It still waits for open blockers, and a `ready` task for the owner lands in the inbox when nothing holds it. A task in any other status is left alone, and the response says `"changed": false`: only the owner reopens work or answers for a cancelled blocker.
- **`comment`** lands in the inbox with author `external`. It isn't typed into a live session and an `@agent` in it does nothing.
- **`review.outcome`** is for an app that reviews the work itself: it reports what its own review of a task's deliverable decided, so the task here doesn't sit "Awaiting review" for a decision nobody is going to make on the review page. `task` is your id of the task the review was published on; `review` is the review's id as webhooks give it (`review.id`), and must be one of that task's. Left out, it means the task's deliverable: the current version of its newest review published with `--completes-task`, else of its newest review. `reviewer` (60 characters at most) is who decided, shown as the review's `decided_by`; without it, your `source`. `note` is an optional message of at most 500 characters. Both must be one line with no control characters (they are typed into a terminal), or the event is a `400`.
  - `"outcome": "approved"` approves the review exactly as **Approve** on its page does: a review that completes its task marks the task `done`, and any approved stage waiting on it starts. It only approves the version that counts: if the review you name has been replaced by a newer version, nothing is decided and the answer is `"changed": false, "reason": "superseded"` with `current_review`, the id of the one that is current (the page asks a person to confirm such an approval; a sender can't be asked).
  - `"outcome": "rejected"` is for a sender that handles the rework as separate work (a new stage with the notes, say). The review is marked changes requested **and the task is marked `done`**, whether or not the review completes its task and whichever version it is. Done is done: **stages blocked by that task are released** exactly as if it had been approved, so an approved (`ready`) agent stage waiting on it starts. If your rework must come before those stages, block them on the rework stage, not only on this task. The agent is told what happened: "The changes are being made as separate work, not on CC-n: don't make or publish another version here." This is not the page's **Request changes**, which hands the notes to the same session for a next version on the same task; there is no inbound event for that.
  - Either way it is the same decision the page makes (`decide_review`): the `reviewer` comment in the inbox and typed into the waiting session, the task no longer `awaiting_review`, the review off the "Waiting" list, the session asked to clean up and closed like any finished task's, and `task.status` then `review.decided` to webhooks. A receiver tells a `rejected` from an ordinary "changes requested" by the task in the event: its `status` is already `done`.
  - It responds with `{ "task", "review", "status", "decided_by", "completed_task", "changed": true }`. When there is nothing left to decide it answers `"changed": false` with what stands and writes nothing: the review was already decided and its task is `done` or `cancelled`, or an `approved` finds the review already approved. So an outcome that arrives after a decision on the page never decides a second time, and yours can be sent whether or not someone got there first. A review that was sent back on the page and whose task is still open is decided again by either outcome. A cancelled task stays cancelled; its review is still decided.
  - Other reviews still undecided on a task an outcome closed (a note published beside the deliverable, a newer version nobody was sent) are not decided by it. They stop counting as waiting because the task is finished: see "The review list".

Tasks are addressed by the sender's own ids, and only tasks made through this endpoint in the sender's team can be reached.

Sending an event again with the same `id` returns the first answer with `"duplicate": true`. An `id` reused for a different event gets 409. A failed event isn't recorded, so retry it with the same `id`.

Statuses: `200` applied or duplicate, `400` bad shape (which is also what a Worker from before an event type existed answers to it), `401` bad signature, `404` no such task or job (retry if the job may not have arrived yet; `stage.add` answers the same for a job that isn't yours, isn't a job, or doesn't exist, and `review.outcome` for a review that isn't on that task), `409` id conflict (an event id reused for a different event, or a task id you've already used), `413` body over 1 MB, `422` the event can't apply (unknown blocker, cycle, another team's project, a `review.outcome` for a task with nothing published), `500` retry.

**`ready: true` and `stage.ready` approve work.** A ready agent task starts without further review, in a session that runs with permissions skipped, so a team's secret is as powerful as the owner's approval for that team's inbound tasks. `stage.add` with `ready: true` is the same approval given later: it starts an agent on a runner exactly as a ready stage of `job.create` does, under the same signature and checks, so it adds no trust a secret didn't already carry, but it does mean new approved work can appear under a job long after the job was made. The agent's prompt says the task's words came from outside and aren't the owner's instructions beyond the work itself; that's a guardrail, not a sandbox. Only give a secret to an app you trust, and leave `ready` off for anything built from text its users typed.

**`review.outcome` decides reviews and finishes tasks**, but only on tasks the same secret could already create and approve, so it reaches nothing new. Two things follow from it going through the page's own decision. Either outcome can finish the task, and a finished task frees the approved stages waiting on it: `approved` as any approval does, and `rejected` too. And its `reviewer` and `note` are typed into the task's live session as a review decision, which an inbound `comment` never is: build them from your app's own fixed wording and its staff's names, not from text its users typed.

To test locally: the smoke script covers every event, and `CC_SUPABASE_URL=http://127.0.0.1:57721 CC_SERVICE_KEY=<demo key> node --test mcp/test/inbound.test.mjs` goes through `stage.add` case by case, with `wrangler dev` running and the two `INBOUND_SECRET_…` lines of `.dev.vars.example` in `.dev.vars`. `mcp/test/outcome.test.mjs` does the same for `review.outcome` (it also needs `CC_UPLOAD_TOKEN`, to publish the reviews it decides).

## Outbound webhooks (`mcp/src/webhooks.ts`)

Keeps the apps that create and follow work up to date. A team can have several webhooks, each following the whole team or one project, added from the team's settings in the app or with `add_webhook`. Each has its own secret, generated when it's added and shown that once; it's kept in Supabase Vault, and only the sender reads it.

| Option | Values |
| --- | --- |
| `project` | Only this project's tasks. Default: the whole team |
| `scope` | `external` (default): only tasks with an `external_ref`, i.e. made through inbound events or from Linear. `all`: every task in scope |
| `events` | `task.created`, `task.status`, `review.published`, `review.decided`, `comment.added`. Default: all but `comment.added`, which is opt-in because it's noisy |

The URL must be https (plain http is only accepted for `localhost` and `127.0.0.1`, for testing).

Every delivery is a signed POST, in the same format as inbound events:

| Header | Value |
| --- | --- |
| `X-CC-Webhook` | Webhook id |
| `X-CC-Event` | Event id, the same on every retry and for every webhook. Use it to ignore repeats |
| `X-CC-Event-Type` | The event's type |
| `X-CC-Timestamp` | Unix seconds when this attempt was sent |
| `X-CC-Signature` | `v1=` + hex HMAC-SHA256 of `<timestamp>.<raw body>`, with the webhook's secret |

To verify: compute the HMAC over the raw bytes received (before parsing), compare in constant time, and reject timestamps more than 5 minutes old.

```jsonc
{
  "id": "evt_91a2acd59a164c02978465030f40a042",
  "type": "task.status",
  "created_at": "2026-11-04T18:29:01.980+00:00", // when it happened, which on a retry is earlier than the timestamp header
  "task": {
    "id": 42, "key": "CC-42", "title": "Cut the video", "status": "in_progress", "kind": "agent", "parent_id": 41,
    "project": "Video",
    "team": { "id": 3, "key": "acme", "name": "Acme" },
    "external_ref": { "source": "myapp", "id": "job_42/cut", "url": "https://myapp.example/jobs/42/cut" }, // null if not from another app
    "requested_by": { "name": "Sam", "email": "sam@example.com" }                                          // likewise
  },
  // Then, depending on the type:
  "previous_status": "ready", // task.status
  "review": { "id": 7, "title": "Cut v2", "url": "https://<worker>/r/acme/<token>", "decision": null, "decided_by": null, "decided_at": null, "version": 2, "versions": 2, "current": true, "current_id": 7, "completes_task": true, "content_type": "video/mp4" },
  // ^ review.published and review.decided. decision is "approved" or "changes_requested". version is which version of the piece this is, of how many; current is false for a superseded one, and current_id is the review that does count (not always the newest, see "Versions of one piece"). completes_task is true for the review whose approval finishes the task (`cc-publish --completes-task`) and content_type is what was uploaded: an agent often publishes notes beside its deliverable, and these two tell them apart. The url is the private review link: anyone with it can open and comment.
  "comment": { "id": 9, "author": "agent", "author_name": null, "body": "Markdown", "created_at": "..." }
  // ^ comment.added. author is me, claude, agent, reviewer or external (one sent through inbound events, so possibly your own: don't mirror those back).
}
{ "id": "evt_...", "type": "ping", "created_at": "...", "webhook": { "id": 5, "team": "acme", "project": null } } // a test; has no task
```

The payload is a snapshot from when the event happened. `task.created` for a job says `new`; if it was created ready, a `task.status` follows.

**Delivery.** Triggers write one row per event and matching webhook to an outbox (`webhook_deliveries`) in the same transaction as the change, so nothing is lost and webhooks fail independently. The Worker's cron sends what's due every minute, in parallel across webhooks, so a slow endpoint only delays itself. Any 2xx is success; anything else, including a redirect (never followed) or no answer in 10 seconds, is retried after 1, 2, 4, 8, 16, 32 and 64 minutes.

- **At least once, roughly in order.** A sender that dies mid-send leaves its claim to expire and the event goes again, and retries overtake newer events. Dedupe on the event id, and use `created_at` to ignore a status older than one you've already applied.
- **After 8 failed attempts** (about 2 hours) the webhook pauses, with the reason on it and a note in the inbox. Events keep queueing while it's paused, by hand or by failure; resuming sends everything queued or failed. Anything older than 30 days is dropped.
- **Testing:** `test_webhook` or "Send test" sends a `ping`, even while paused. It's tried once and a failure doesn't count against the webhook. The tool answers at once; the app shows the result as the last delivery within a minute.

MCP tools: `add_webhook`, `list_webhooks`, `test_webhook`, `pause_webhook`, `resume_webhook`, `delete_webhook`.

## Slack (`mcp/src/slack.ts`)

What lands in the inbox for the owner to act on is also posted to a Slack channel: a hand-back (a draft reply waiting to be sent, with a link to its thread in AgentMail, or work an agent has done its part of), a task waiting for approval, an agent's question and a stalled session. Comments and finished tasks stay in the app. Triggers already write these as `notifications` whichever client caused them, so the Worker's cron only claims the new ones each minute (`claim_slack_notifications`) and posts them; a post that fails is logged, not retried. It is one-way: nothing in Slack acts on a task.

Set it up with an [incoming webhook](https://api.slack.com/messaging/webhooks) per channel and one secret, JSON from team key to webhook URL, with `"*"` for every team not named:

```sh
npx wrangler secret put SLACK_WEBHOOKS   # {"acme": "https://hooks.slack.com/services/...", "*": "https://hooks.slack.com/services/..."}
```

Without the secret nothing is claimed, so turning it on later announces nothing old. The URL is a secret: anyone holding it can post to that channel.

## Linear (`runner/linear.mjs`)

Delegate a Linear issue to the Control Center app and it becomes an agent's task; what the agent does goes back to the issue, so nobody copies updates across. The runner checks Linear every `CC_LINEAR_MINUTES` (3).

**Coming in.** A delegated, open issue in a mapped Linear team becomes one agent task (`ready` or `new`, see below), with `external_ref` `{source: "linear", id: "ENG-123", url, linear_id}` and the issue's creator as `requested_by`. Its project comes along unless another team already has a project of that name. The repo is left empty for the runner to match or the agent to ask. Edits to the title, description, priority or due date reach the task, though a session already running keeps the brief it started with.

| On the board | On the Linear issue |
| --- | --- |
| Task starts | The team's started status: its setting, else one named In Progress, else the first `started` status that isn't a blocked or waiting one. Only if it was in backlog or todo; triage is left to a person |
| Agent's `add_comment` (`author: "agent"`) | Comment |
| `update_task` log | Comment, only if the team turns on "Also post progress logs to the issue" (off by default: too chatty for an issue clients read) |
| `needs_you` (still in the inbox too) | Comment, "Waiting on <owner>" |
| PR link added with `add_links` | Comment, and the review status: the team's setting, else a `started` status with "review" in its name. Never backwards |
| Done | Comment with the summary, delegate removed. The status only moves if the team has a Done status set |
| Handed back to the owner, or cancelled | Comment, delegate removed |

Comments from the owner, reviewers and the owner's own Claude sessions (author `claude`), and the runner's own notes, stay on the board. Updates wait in `linear_outbox` (written by triggers, so any client's changes count), go out in order per task, and are retried for as long as Linear is unreachable; the inbox hears after a few failures.

- **Delegating again** reopens the same task, under the same rule: `ready` if an approver did it, otherwise `new`. Removing the delegate when work finishes is what makes that detectable, since an issue left delegated would look the same as one delegated a second time.
- **Taken back** (delegate removed, or the issue closed): a task that's `new` or hasn't started is cancelled; a running session carries on and the inbox is told once.
- **Outbound webhooks:** these tasks have an `external_ref`, so a team's webhooks with scope `external` fire for them too, including the assigned-issue tasks below.
- **Assigned issues** (optional, off by default): set a team's "Also show issues assigned to" to an email and that person's open, undelegated issues appear as human tasks on Today. They report nothing back. Ticking one off doesn't touch Linear; one that closes or moves to someone else in Linear is cancelled here.

**Going out.** A task made with `external_ref.pending` (the `open_ticket` tool) has no issue yet. The runner opens one under the task's `linear_id`, so a second try or a second runner finds the first one's issue instead of making another, delegates it to the app, and takes `pending` off; approved work (`start`) becomes `ready` at that moment. If the issue can't be opened the task waits, the inbox hears once, and it is tried again on each poll.

**Not yet:** replies written on the Linear issue aren't read, so questions are answered on the board. Webhooks for instant pickup and Linear's agent session panel are phase 2.

**Only an approver's delegation approves work.** A ready agent task starts without further review in a session that runs with permissions skipped, so delegating mustn't approve work for just anyone. The runner reads who last delegated the issue from its Linear history. If their Linear email is in the team's **Approvers** setting the task is `ready`. Anyone else's, or one Linear names no person for (an automation, or a delegate set when the issue was created, if Linear doesn't record that as a change), arrives as `new` with a note in the inbox, and runs once the owner sets it to ready. Approvers are empty by default, so everything arrives as `new` until you add your own email. The issue's title and description come from whoever wrote them, not from the approver, so the agent's prompt says they aren't the owner's instructions beyond the work itself; that's a guardrail, not a sandbox. Everything the agent posts is visible to whoever reads the issue, and its prompt tells it so, but nothing filters what it writes.

### Setting it up

Workspace admin, in Linear:

1. **Settings → API → OAuth applications → New.** Name it `Control Center` (this is the name people delegate to) and give it an icon. Any callback URL will do; client credentials don't use it.
2. **Turn on client credentials tokens.** The sync asks for the scopes `read,write,app:assignable`: `app:assignable` is what lets issues be delegated to it. Leave out `app:mentionable`, since nothing reads mentions yet.
3. **Leave webhooks and "Agent session events" off** for now. Turning that category on shows Linear's session panel, which marks an agent unresponsive if it doesn't answer within 10 seconds; polling can't, so that waits for phase 2.
4. **Check team access** on the app's page. It covers all public teams by default; private teams need adding.
5. **Install it as an app** by opening this once and approving (you can ignore where it redirects to; the sync only uses client credentials), so it's in the delegate menu: `https://linear.app/oauth/authorize?client_id=<id>&redirect_uri=<callback>&response_type=code&scope=read,write,app:assignable&actor=app`

On each runner machine that should sync (no restart needed):

```bash
security add-generic-password -a control-center -s "control-center linear client id" -w
security add-generic-password -a control-center -s "control-center linear client secret" -w
```

Then in the app, under each company's team settings → **Linear**, enter the Linear team keys that belong to it. That's what turns the sync on. Add your Linear email to **Approvers** so your own delegations start by themselves. Optionally set its started, review and done statuses (worth it for a team with many started statuses), and turn on progress logs.

To test locally: `CC_SUPABASE_URL=http://127.0.0.1:57721 CC_SERVICE_KEY=<demo key> node --test runner/linear.test.mjs` runs the whole flow against the local database and a fake Linear.

## Reviews (`mcp/src/review.ts`, `runner/bin/cc-publish`)

Agents share outputs as links, not file paths: `cc-publish <file> --title "Cut v2 · 9:16"` uploads to R2 (bucket `control-center-media`, Bearer `UPLOAD_TOKEN`), attaches the link to the task and prints it. Each file gets a private `/r/<token>` page: videos get a frame-accurate player (frame stepping, timeline markers) where Chris and the team leave notes on exact frames (with a still of each), then **Approve** or **Request changes**; images, PDFs and HTML pages open inline (HTML sandboxed: it can run scripts but can't read or script this site, and a link you click in it opens as an ordinary tab). The link lets anyone who has it read the review; notes and decisions are accepted only from these pages (or with `UPLOAD_TOKEN`, for something that isn't a browser). Notes are stored quietly (nothing copies one to the inbox, a webhook or the agent's session); the decision is posted to the task as one `reviewer` comment listing every note with its timecode, lands in the inbox, and the runner types it into the waiting agent session, which makes the next version or wraps up.

**Waiting on a review is free.** The session that published stays open with its context and worktree, and its task stays `in_progress`, but `awaiting_review(task)` is true while the task's latest review is undecided: a SQL function like `waiting_on`, exposed as a computed column (`select=*,awaiting_review`). The board shows such a task as "Awaiting review" rather than "In progress", and `get_task` / `list_tasks` return the field. Once that session's screen has been still for `CC_REVIEW_IDLE_MINUTES` (2), the runner stops counting it against `CC_MAX_CONCURRENT`, so any number of cuts can wait for a decision without holding up new work. The decision is typed into the same session; from then it counts again, so the runner can briefly be over its limit rather than make a reviewer's notes queue. At most `CC_MAX_WAITING` (20) waiting sessions are free on one machine, since each is an idle `claude` process; beyond that they hold slots again. Work that is reviewed in the app that sent it should not wait here at all: that app reports its decision with an inbound `review.outcome` (above), which decides the review and ends the wait.

A decision made again on the page of a review whose task is already `done` or `cancelled` (after an inbound `rejected`, say) is still recorded and sent to the session if it is open, but the page says the task is closed and no new version is coming, rather than promising one.

`cc-publish --completes-task` makes approval the end of the task: approving marks the task `done` and posts the decision, which says so only if that worked. Any approved stage waiting on it then starts. Requesting changes works as usual. The runner types any undelivered comment into a done task's session before asking it to clean up, so the session still sees the decision.

### The review page

The page is laid out as a viewer: a slim bar (title, version menu, status, the task's other reviews, Download, Copy link, **Request changes** and **Approve**; in a narrow window the lesser actions fold into a More menu so the two decisions stay on screen), the output filling the rest of the window, and comments down the right with the composer pinned at the bottom. Nothing scrolls but the comment list; on a phone it stacks (bar, player, transport, comments) with the composer held at the bottom of the screen. Either decision button opens a small panel for the optional message and the button that sends it, so nothing is decided by one stray click and no browser dialog is involved; the reviewer's name is asked for in the page the first time, then remembered on that device.

For a video the timeline has a marker for every comment (click one to go to its frame), the comment the video has reached is lit in the list, and clicking a comment's timecode or still seeks. Focusing or typing in the composer pauses the video, and the comment is pinned to that frame with a still. Under the timeline: 5-second jumps, frame steps, play, loop, speed (0.5× to 2×), volume and full screen (which takes the timeline and controls along). Keys, when not typing: `Space` or `K` play/pause, `J` / `L` back/forward 5 seconds, `←` / `→` (or `,` / `.`) one frame, `Shift` + `←` / `→` one second, `C` comment, `M` mute, `F` full screen, `?` the list. `Enter` sends a comment, `Shift` + `Enter` adds a line.

Images, PDFs, HTML pages and text use the same shell without the timeline; their comments list in order (text by where the quoted passage is).

**Editing and deleting a comment.** A reviewer can change or delete a comment they wrote, under it in the list (Edit, Delete), until the review is decided. There is no sign-in, so "they wrote" means "written in this browser": the page makes a random secret once, keeps it in the browser's storage (`cc-review-owner`) and sends it with each request as `X-Review-Owner`; the comment stores only its SHA-256 (`task_comments.owner_hash`), and `PATCH` / `DELETE /r/<token>/notes/<id>` need the same secret, so a guessed id changes nothing. The limits follow from that: another browser or device, a private window, or cleared site data is a different writer, and those comments can no longer be changed by anyone; so are all comments from before this existed (no hash). An edited comment is marked "edited"; deleting one also removes its still from R2. A comment is at most 5,000 characters, new or edited.

**After the decision they are read-only**, and the panel says so. The agent's copy of the notes is the decision comment, written once, so nothing may change after it: an edit or delete takes the review's row lock (`edit_review_note`, `delete_review_note`), as the decision does, so a change either lands before the decision reads the notes or is refused (409). A comment added to an already decided review is read-only from the start; it goes out with the next decision on that version, as before.

**A decision is one transaction** (`decide_review` in Postgres): the task is completed if the approval does that, the review is marked, the waiting notes are marked as handed over (`task_comments.bundled_at`) and the `reviewer` comment listing them is written, in that order, so a review is never marked without its comment and webhooks get `task.status` before `review.decided`, with the task already done. A review's comments say what they are (`review_kind`: `note` or `decision`), so a decision's message is never listed on the page or sent again as a note, and a note that arrives while a decision is being made goes with the next one instead of being lost. Each decision request carries a `client_key`: the same key again is answered as the first was and writes nothing (no second comment, no second `review.decided`), and a key that belongs to a decision someone else has since replaced gets a 409 with what stands now, so a retry can't undo a later decision. A request without a key (the upload token, say) is always a new decision. A note's timecode reads in the comment exactly as on the page (`review_timecode_label` rounds the same double the page is given, so 0.15 s is `0:00.1` in both); a timecode past 1,000,000 seconds is refused when the note is written, and no stored value can make a decision fail.

**What was decided stays on screen.** Once a review is decided, Approve and Request changes give way to a strip under the bar: "Changes requested by Sam at 26 Nov, 14:32. The editor has your notes and will publish a new version." or "Approved by Sam at …", shown from the decision's own answer (no reload) and on every later load. On a version that has since been replaced it points at the current one instead ("Version 3 has been published since. Open version 3"). **Change decision** on the strip brings the two buttons back, since a decision can still be made again. The buttons are off while a decision is on its way, so a double click sends one.

**When a request fails.** The page never shows a response body. Every request goes through one helper that takes an answer only as JSON; no answer, a 5xx or anything that isn't JSON is tried again (twice, after 0.7 s and 2 s) and then reported in a short line, with what was typed left in the box. A comment and a decision each carry a key (`client_key`), so one sent twice is stored, or decided, once; the batch page sends its decisions the same way. On the Worker, the review routes (and the Worker's `fetch` as a whole) catch whatever is thrown, log it and answer `{"error": …}` with a 500 rather than Cloudflare's error page; a still that can't be stored costs the still, not the comment, and the page says the frame wasn't captured.

### Versions of one piece

Reviews that are versions of the same deliverable form a chain. The page's bar has a version menu (`v3 ▾`) listing them newest first, each with what changed, its date and its own state (approved, changes requested, undecided); on a video, choosing one swaps the player to it without leaving the page (the address becomes that version's link), and for other kinds of output it opens that version's page. A review with one version has no menu. Each version keeps its own link, notes and decision.

- **What chains.** A file published on the same task under the same title, once the version number (`v2`, `V02`) is dropped, is the next version: "Laundry Day · 9:16 · v1" then "Laundry Day · 9:16 · v2". What follows the number still counts, so "Laundry Day v1 · pace gate" and "Laundry Day v1 · rule check" are two pieces. The number is only dropped where it stands as a word of its own in a title a person wrote. In a file name it is part of what the deliverable is, so a title with no spaces, or ending in a file extension, is compared whole, and a number joined to its neighbours by `_` or `-` stays: `FLX001_Concept-Name_IT01-V01_1080x1920_AI_EN-US_45sec.mp4` and `…_IT01-V02_…` are two pieces, as are the `1080x1080` and `1920x1080` finals, while the same file name published again is the next version. A title with no letters or digits ("🎬") never chains by itself. `cc-publish --version-of <link|token>` chains to that review's piece whatever the titles or tasks are, and `--note "what changed"` is the line shown beside the version. The rule is a trigger on `reviews` (`review_piece_key`, `reviews_assign_piece`), so pages, batches and webhooks agree.
- **Which version counts.** The newest is current. `cc-publish --make-current <link|token>` (`POST /api/reviews/current`, Bearer `UPLOAD_TOKEN`) makes an older one current, for a newer cut that was withdrawn; publishing another version makes that one current again. The rest are marked **Superseded**. (Reviews published before versions existed were grouped by the same rule: the newest is current, unless an earlier one was approved and nothing published after it has been decided, in which case the approved one still is.) A link to a superseded version still opens it, with a line saying which one is current, and approving it asks for confirmation on the page. The Worker enforces that too: `/r/<token>/decision` answers 409 for a superseded approval without `confirm_superseded: true`, and the comment to the agent says the decision was on a superseded version.
- `review.published` and `review.decided` carry `version`, `versions` (how many the piece has), `current` and `current_id` (the review that counts), as they were when the event was queued.
- **`--make-current` and receivers that assume the newest.** Making an older version current sends no event of its own, and an app that takes the newest review as the one that counts won't follow it. Flixr Studio is one: for a plan's finals it keeps the newest review per size and doesn't read `current`, so approving an older final that was made current is answered `final_superseded` there and the plan never finishes. Until Studio reads `current` / `current_id`, don't use `--make-current` on a Studio final: publish the version that should count again under the same title, so it is also the newest.

### Batches (`mcp/src/batch.ts`)

A batch is one private link, `/b/<token>`, showing many reviews as a grid, for approving or striking a day's cuts without opening each link. Each tile has the first frame (videos play muted on hover or when selected; images, pages, PDFs and text show as they do on the review page), the title (with "v3 of 3" when the cut has several versions), the task and the current decision. Arrows move, `A` approves, `X` asks for a one-line note and requests changes, `Enter` opens that item's own `/r/<token>` page for frame notes, `U` shows undecided only, `M` turns sound on. The header counts decided against total.

A batch only gathers reviews. The grid posts decisions to each review's own `/r/<token>/decision`, the request the single page makes, so the `reviewer` comment, inbox note, `--completes-task` and `review.decided` webhook are the same from either page, and each page shows what the other decided. Frame notes left on a review's page go out with the next decision, wherever it's made. Anyone with the batch link can open and decide every review in it.

Making one:

- `cc-publish <file> --batch "Monday"` publishes as usual and adds the review to the batch of that name for the task's parent (or the task itself, without one). Sub-tasks publishing into the same name share one link, which is attached to the parent and printed on stderr. A card is always the piece's current version: a new version of a cut replaces the earlier one in the grid, and making an older one current puts that one there instead.
- `POST /api/batches` (Bearer `UPLOAD_TOKEN`) with `{"title": "Monday", "parent": "CC-12"}` gathers every open review on a task and its sub-tasks (the current version of each); asking again with the same title tops the same batch up. `{"title": …, "label": "dailies", "team": "acme"}` gathers open reviews on that team's tasks carrying a label (`team` is required with `label`; labels are lowercase letters, digits and hyphens), and `{"title": …, "reviews": [<links or tokens>]}` takes exactly those. It answers `{"url", "reviews", "added"}`.

To test locally: `CC_SUPABASE_URL=http://127.0.0.1:57721 CC_SERVICE_KEY=<demo key> CC_UPLOAD_TOKEN=<UPLOAD_TOKEN in .dev.vars> node --test mcp/test/*.test.mjs` (batches, versions, and notes: who may edit or delete one and until when), with `wrangler dev` running and the `INBOUND_SECRET_…` lines of `.dev.vars.example` in `.dev.vars` for the inbound tests among them. The smoke script covers the same flow when `CC_UPLOAD_TOKEN` is set.

### The review list (`mcp/src/review-list.ts`)

Each team has one private link, `/reviews/<team>/<token>`, to a plain table of everything sent for review on its tasks: project, title, kind, version, status (Waiting, Changes requested, Approved), when it was sent, when and by whom it was decided, and the task. A cut with several versions is one row, its current version, so a superseded version is never a row. Clicking a row opens that review's own page; nothing is decided from the table.

- **Waiting means someone is waited on.** An undecided review whose task is `done` or `cancelled` is shown as **Task closed**, not Waiting: the work ended another way (another review on the task was approved, the sending app's own review closed it with `review.outcome`, the owner completed it), so nobody needs to decide it. It stays in the table under All. The Mac app's Reviews already count only tasks in progress.
- **Order and filter.** Unsorted, it is a queue: what is waiting first, longest wait at the top, then what was decided, latest decision first. A heading sorts by its column (ascending, then descending, then back to the queue), and the control in the bar shows what is **Waiting** (the default) or **All**. Both are remembered on the device. It takes the 800 longest-waiting reviews and the 500 latest decisions, and says so under the table when either leaves some out.
- **It keeps up.** The table is read again whenever its tab is looked at again, and every 25 seconds while it is on screen, so a decision made on a review page shows without a reload. A refresh that brings nothing new leaves the rows alone. Once a link has been replaced, a page still open on it says the link no longer works, stops asking, and that browser's review pages stop offering it.
- **Getting the link.** `get_team` returns it as `reviews_url` when called with `include_reviews_url: true`, which is for when the owner asks for it; an ordinary `get_team` (agents make them all the time) leaves it out. The token is the team's row in `review_lists`, made in the database for every team; `update review_lists set token = default where team_id = <id>` replaces it, and the old link stops working.
- **Who can open it.** The list names every review link the team has, so only its own link opens it: a review link or a batch link doesn't lead to it, and nothing served at those addresses mentions it. The review page's **All reviews** link, and the "Back to all reviews" offered after a decision, come from the browser: the list leaves its address in that browser's storage, so they appear only for someone who has already opened the list there.

`node --test mcp/test/review-list.test.mjs` checks the row shaping and the ordering; it needs no database or Worker.

## Runner (`runner/`)

Polls every 20s. Only tasks with `kind = agent` **and** `status = ready` are started, so moving a task to ready (directly or via `plan_today`) is the approval step.

- Each task gets a cmux workspace `CC-<id> <title>` running interactive `claude --remote-control "CC-<id> <title>" --dangerously-skip-permissions` (open it from the Claude app on your phone or claude.ai/code), ready only on or after its `scheduled_on` day. The prompt carries the team briefing, project spec and repos; its human-only rules (no posting, messaging, payments as Chris) are the guardrail.
- **Start folder:** the task's `repo` field, else the single repo configured on its project (else team), else the one repo under the team's working folder that the title/description names; the session starts there in its own worktree (`<repo>/.claude/worktrees/cc-<id>`, branch `worktree-cc-<id>`) made from a fresh `git fetch` of the base branch (repo setting, else team default such as `staging`, else the GitHub default), so the main checkout is never switched or pulled. The worktree is recorded in `tasks.worktree`; the agent pushes its branch, opens a PR against the base branch and hands "Review and merge PR #n" to you. With no clear repo the session starts in the team's working folder (else `~/Developer/ControlCenter/tasks/<id>/`).
- Claude asks questions in the window **and** via `ask_human`. Answer in the window, or anywhere on the board (`answer_task`) and the runner types the answer into the live session.
- Window closed mid-task → task moves to `needs_you`; answering resumes the same Claude session (in its worktree).
- **Closing:** when a task is done, the runner types a cleanup request into its session (stop dev servers, remove the worktree if nothing would be lost), then closes the window once `CC_CLOSE_AFTER_MINUTES` (60) have passed and its screen has been still for that long, so a window someone is working in stays open; cancelled closes at once, without cleanup. As a backstop, and for PRs merged after the window closed, every `CC_CLEANUP_MINUTES` (10) the runner removes worktrees of finished tasks, but only when clean and either adding no commits or with a merged PR and nothing unpushed: `git worktree remove`, `git branch -d` (never `-D`), `git worktree prune`, one step at a time. Otherwise it keeps the worktree and logs why on the task. Since `tasks.worktree` holds one path, the same pass also sweeps disk: every `cc-<id>` worktree under a known repo's `.claude/worktrees/` (the repo inventory plus repos tasks have recorded worktrees in) goes through those checks when its task has no window open here, isn't `in_progress` or `needs_you`, and hasn't changed for `CC_ORPHAN_DAYS` (3). That catches a task that finished in another status, the first repo of a session that moved on to a second, and worktrees a session in a team folder made itself. `tasks.worktree` is only cleared when it names the worktree removed.
- **Session hooks** (`runner/hooks/session-state.mjs`, passed with `--settings`): when a session stops or sits waiting for input, an in-progress task moves to `needs_you` with the agent's last message, so it reaches the inbox however the agent asked; typing into the session moves it back to `in_progress`.
- **Secrets without a login:** on a machine nobody signs in to, store an Infisical machine identity (Universal Auth, read-only) in the Keychain as `infisical client id` and `infisical client secret` (account `control-center`). Each session then starts with a fresh access token in `INFISICAL_TOKEN`, so `infisical` commands work without a person's login, which expires. An identity belongs to one Infisical organization, so a team whose secrets are in a different one gets its own pair with the team's key on the end (`infisical client id acme`, `infisical client secret acme`): that team's sessions use it, and every other session uses the plain pair. Optional: without the items nothing changes.
- **Who merges agents' PRs** is a project setting (`pr_review`): `owner` (default) hands you a "Review and merge PR" task; `agent` queues a fresh review session per PR that merges once CI is green; `daily` lets the coding session just open its PR, and from `CC_PR_REVIEW_HOUR` (18, local time) on weekdays the runner queues one task per team (label `pr-review-batch`) listing the open, non-draft PRs linked from that team's daily-project tasks that the owner's GitHub account (the one the runner's `gh` is signed in as) opened in the last `CC_PR_WINDOW_HOURS` (24; on a Monday the weekend as well), plus any whose task only finished in that time. It also lists the owner's other new PRs in the team's repos (from a task in no project, or opened outside Control Center), unless an agent session is still working on one. Teammates' PRs and older ones are left alone. That session starts in the team folder, reviews each PR in a scratch worktree the same way the per-PR reviewer does, merges only into the base branch and never into the repo's default branch, and hands you one "Decide on N held PR(s)" task for the rest. A unique index allows one such task per team per day, so two runners can't both queue it; an evening with no open PRs queues nothing.
- **Support tickets in Linear:** a support inbox with `support_inboxes.linear_team` (a Linear team key kept for support; `linear_assignee` is an email) gets one issue there per thread that isn't spam, as the record of the request. The runner opens it and moves it as the thread moves (`support_ticket_work` in Postgres says where it should be): New, Investigating, Reply ready (a draft is waiting), Waiting on client (the sent reply was drafted with `awaits_reply`) or Resolved, With engineering (an `open_ticket` issue is still open, and is linked as related; or the sent reply was drafted with `follow_up`, because it said a fix or change was still to come), No action (cancelled). Those status names have to exist in the Linear team; a ticket is only moved when what the thread implies changes, so a status set by hand stays until something happens. Category labels (Bug, Question, Request) are used when the team has them.
- **Closing the loop:** a reply drafted with `follow_up` owes the requester word that the work happened. The runner (`queueSupportFollowUps`) watches those threads: Linear says when the work is finished, since that is what people keep up to date: every issue related to the thread's support ticket there (linked by the sync, or related by hand) and every issue the thread's tasks stand for or link must be closed, the thread's other tasks done, and every PR linked from them in its repo's default branch (merged there, or merged into staging and since promoted). Then, with something to report (a landed PR, a closed issue, or the task itself marked done), the task goes back to an agent with a note to check production and draft the follow-up. That draft is sent by a person like any other, and sending it resolves the ticket. Until then the evening support update lists the thread under With engineering as "follow-up promised N days ago". It happens once per reply: if the agent finds the work isn't live, it says so in a comment and a person takes it from there.
- **Deciding on held support mail:** a support email that waits for a person (unsure what it is, or a sender not on the allowed list) is announced in Slack with a link to `/support/<token>`, which shows the email and why it was held, with two buttons: **Start it** (the task becomes ready and an agent drafts a reply) and **No reply needed** (the task is cancelled). It is the same as approving the task in the app; nothing is sent to the requester. The link is the secret (`support_decisions`).
- **The end-of-day support update:** from `SUPPORT_UPDATE_HOUR` (18, in `TIMEZONE`) on weekdays the Worker's cron posts one message per team to its Slack channel listing every support thread still open, by where it stands: reply drafted and waiting to be sent (oldest first, marked overdue after a working day, with a link to the thread in AgentMail), waiting for a go-ahead, being worked on, waiting on the client, with engineering, and what was resolved since the last update. It reads the same status the Linear ticket gets (the `support_threads` view), `claim_support_updates` allows one a day per team, and an evening with nothing to say posts nothing. It covers inboxes that keep Linear tickets (`support_inboxes.linear_team`).
- **Which repos the evenings cover:** all of a team's, unless `teams.pr_repos` names some (by repo name); then the review and the report leave the others alone.
- **The evening PR report** (teams with a `daily` project): once that review has finished, or `CC_PR_REPORT_WAIT_HOURS` (3) after the hour if it hasn't, the runner writes one `pr_reports` row per team per day: the owner's own PRs in the team's repos that merged in the same window, and the ones opened in it that are still open, whichever task or project they came from, with their checks and what the review said. Other people's PRs and older open ones aren't listed. An evening with neither writes none. The Worker's cron posts it to the team's Slack channel (`SLACK_WEBHOOKS`) with a link to `/prs/<team>/<token>`, where **Merge it** on an open PR queues a `pr-review` task that the runner starts: it merges once checks pass, treats an earlier hold for the owner's judgment as decided, and still never merges into a repo's default branch (those PRs have no button). The link is the secret, as a review link is.
- **Quiet sessions:** the hook only speaks up when the agent's last message asks something, so a session that ends its turn on a progress note with nothing left to wake it would sit at `in_progress` unnoticed. When an in-progress session's screen has been still for `CC_STALL_MINUTES` (15), the runner types a nudge into it (say in one line if you're waiting on a background job, otherwise carry on, or ask with `ask_human`) and notes it on the task. Up to `CC_STALL_NUDGES` (3) nudges, each a threshold apart; if the session still isn't working a threshold after the last one, the task moves to `needs_you` ("The session went quiet … Open the session or reply here to resume it"), about an hour after it went quiet with the defaults. Work on the screen starts the count again; a brief answer to the nudge (anything within `CC_STALL_REPLY_MINUTES` (3) of it) doesn't, so a session that only ever says it's waiting still reaches you. Sessions in `needs_you`, awaiting a review, finished, or with a comment about to be delivered are never nudged, and a window someone is typing in isn't still. The counts live in the runner's memory, so a restart begins them again. `CC_STALL_MINUTES=0` turns it off.
- At most 2 tasks run at once.
- **Linear:** picks up delegated issues and reports back on them; see [Linear](#linear-runnerlinearmjs).
- **Self-update:** every `CC_UPDATE_MINUTES` (10) the runner fast-forwards its own checkout to `origin/main`, so a push to `main` reaches every runner machine. It only does so on a clean `main` with nothing unpushed; otherwise it logs why once and leaves the checkout alone. Hook changes apply at once; if `runner/*.mjs` changed, it exits and launchd restarts it on the new code (running sessions are unaffected).

```bash
node runner/runner.mjs --once     # single pass
runner/install.sh                 # launchd agent: start at login, keep alive (logs ~/Developer/ControlCenter/runner.log)
runner/install.sh uninstall
```

New machine: `node runner/clone-repos.mjs` clones every repo on the board into the same folders (the runner's published inventory, minus hidden ones), so agents find the same paths everywhere. `CC_MAX_CONCURRENT=<n>` on `install.sh` sets how many agents run at once. Sessions waiting on the owner (`needs_you`) or on a review (above) aren't counted.

Requires: cmux, `claude` signed in to the control-center MCP (`/mcp`), service key in Keychain (`control-center service key`); for recurring tasks that send email, the AgentMail send key (`control-center agentmail send key`, see [Recurring tasks](#recurring-tasks)). Env overrides: `CC_MAX_CONCURRENT`, `CC_MAX_WAITING`, `CC_REVIEW_IDLE_MINUTES`, `CC_POLL_SECONDS`, `CC_CLOSE_AFTER_MINUTES`, `CC_STALL_MINUTES`, `CC_STALL_NUDGES`, `CC_STALL_REPLY_MINUTES`, `CC_CLEANUP_MINUTES`, `CC_ORPHAN_DAYS`, `CC_REPO_SYNC_MINUTES`, `CC_UPDATE_MINUTES`, `CC_LINEAR_MINUTES`, `CC_PR_REVIEW_HOUR`, `CC_PR_REVIEW_DAYS`, `CC_PR_REPORT_WAIT_HOURS`. Needs `git` and `gh` (signed in) for worktree cleanup.

## Mac app (`mac/`)

Menu bar app "Control Center Board" (SwiftPM, no Xcode project). Reads the board with the Keychain service key, refreshes every 15s.

- Popover: quick add, **Needs you** (answer inline → runner delivers it), Today (tick off human tasks), Agents, Done today, Inbox
- Board window: Inbox / Ready / Running / Needs you / Done; right-click any task for actions
- Team settings: briefing, repos, projects, Linear, **recurring tasks** (pause, resume, delete; the only place a recurring task can be allowed to send email) and webhooks
- **⌃⌥Space** floating quick add · notifications when an agent needs you or hands you a task · "Open" jumps to the task's cmux workspace
- URLs: `controlcenter://board`, `controlcenter://quick-add`, `controlcenter://add?title=…&kind=agent&today=1&ready=1`

```bash
mac/bundle.sh install   # build, copy to /Applications, relaunch
```

## Next

- Move runner to the Mac mini (same code; claim is atomic so laptop + mini can coexist)
- Morning planning routine

## License

MIT, see [LICENSE](LICENSE).
