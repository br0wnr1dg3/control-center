# Control Center

A personal task board driven by Claude. Four parts share one Supabase Postgres database; see README.md for what each does.

- `supabase/migrations/`: schema and triggers. Inbox notifications, @agent hand-offs, project/team sync, hand-back and answered-question behaviour all live in triggers, so every client agrees.
- `mcp/`: Cloudflare Worker. MCP tools (`src/tools.ts`, behind passphrase OAuth), email capture (`src/email.ts`, AgentMail + Claude Haiku triage), support inboxes (`src/support.ts`: a client's email becomes an agent task classified by Jev, labelled in AgentMail and answered only as a draft a person sends from there; a change it asks for becomes a ticket with `open_ticket`, whose Linear issue the runner opens), Slack announcements of what's waiting on the owner (`src/slack.ts`, read from `notifications` on the cron), the page where a held support email is started or dropped (`src/support-decide.ts`, linked from its Slack announcement), the end-of-day support update (`src/support-update.ts`: where each open support thread stands, once a weekday evening, from the `support_threads` view), the evening PR report (`src/pr-report.ts`: the runner's `pr_reports` row posted to Slack and served at `/prs/<team>/<token>`, where "Merge it" queues a `pr-review` task), review links (`src/review.ts`, R2; versions of one cut chain into a piece), batches of them (`src/batch.ts`) and each team's table of them (`src/review-list.ts`), signed inbound events from other apps (`src/inbound.ts`, applied by `apply_inbound_event` in Postgres; `review.outcome` decides a review through `decide_review`, as its page does), outbound webhooks sent on a cron from an outbox that triggers fill (`src/webhooks.ts`).
- `runner/`: launchd agent that starts each ready agent task as an interactive `claude` session in a cmux workspace (worktree, Remote Control, session hooks), delivers comments, closes finished sessions, cleans merged worktrees and publishes the repo inventory. `linear.mjs` turns delegated Linear issues into tasks (`ready` only if a team's approver delegated them, else `new`) and posts their progress back from `linear_outbox`. It also opens the issue for a task made with `external_ref.pending`. `syncSupportTickets` keeps one issue per support thread in the inbox's Linear support team, with the status the thread implies (`support_ticket_work`). `queueSupportFollowUps` (in `runner.mjs`) hands a support task back to an agent to draft the follow-up once the work a sent reply promised (`email_drafts.follow_up`) has landed. `hooks/session-state.mjs` keeps the board in step with the terminal; `bin/cc-publish` uploads outputs for review. Edits from Flow have capacity rules (`CC_START_FREE_GB`, `CC_RESUME_FREE_GB`, `CC_PARK_MINUTES`, `CC_MAX_UNREVIEWED`): new ones wait for disk space and for reviews, fixes go first, and a cut waiting for review has its session closed until the decision. `bin/cc-restore-pack` runs before each session: if the repo has `flixr.py pack restore`, it downloads the job's stored edit files and notes it in the prompt.
- `mac/`: SwiftUI app (SwiftPM, no Xcode project): Inbox, Reviews (everything awaiting a decision), Today, Upcoming, Board, task pages, team settings, menu bar, ⌃⌥Space composer.

## Working on it

Production is deployed from this machine, not from GitHub, and the runner executes this checkout's `runner/` directly. So:

1. Work on a branch or in a worktree. Test locally (below), never against production.
2. Merge to `main`, then deploy from `main`.
3. Push `main`: every runner fast-forwards its own checkout to `origin/main` within 10 minutes and restarts itself if runner code changed. So anything pushed to `main` is live on the runner machines; merge only what you'd deploy. A runner checkout that isn't a clean `main` is left alone (the log says why).

### Local testing

- Database: `supabase start` (ports 577xx; other projects use 543xx/553xx/564xx). `supabase db reset --local` rebuilds from migrations; load the owner's teams with `docker exec -i supabase_db_control-center psql -U postgres < supabase/seed.local.sql` (psql isn't installed on the host).
- Worker: `cd mcp && npx wrangler dev --port 8787 --test-scheduled` (reads `.dev.vars`: local Supabase URL and demo service key). Crons don't fire by themselves locally; `GET /__scheduled` runs one. Smoke test: `node scripts/smoke.mjs` (local) or `node scripts/smoke.mjs <prod url> <passphrase>`; it leaves `source=smoke` rows to delete afterwards. Team-writing and webhook checks only run locally (webhooks need `--test-scheduled` and `WEBHOOK_RETRY_BASE_SECONDS=0`, and are skipped without them); set `CC_UPLOAD_TOKEN` (`UPLOAD_TOKEN` in `.dev.vars`) to also check reviews that complete their task, and review batches and versions. The Worker's own tests, which include inbound `stage.add` and `review.outcome`: `CC_SUPABASE_URL=http://127.0.0.1:57721 CC_SERVICE_KEY=<demo key> node --test mcp/test/*.test.mjs` (see README).
- App: `cd mac && swift build`, then `CC_SUPABASE_URL=http://127.0.0.1:57721 CC_SERVICE_KEY=<demo key> .build/debug/ControlCenterBoard`. `CC_SECTION=inbox|reviews|upcoming|board|team:<id>`, `CC_SELECT=<task id>` and `CC_COMPOSE=1` open a specific view for screenshots. Capture only the app window (`screencapture -l <window id>`), never the whole screen.
- Runner pieces: `runner.mjs` only starts its loop when run directly, so tests can `import { workRepo, cleanupWorktree, syncRepos, ... }`. Don't run the real runner against local data with ready agent tasks in it: it opens real Claude sessions. Linear sync: `CC_SUPABASE_URL=http://127.0.0.1:57721 CC_SERVICE_KEY=<demo key> node --test runner/linear.test.mjs` uses a fake Linear and refuses any non-local database. Slot counting and the quiet-session watchdog: the same with `runner/runner.test.mjs`, which uses a fake cmux, so nothing is launched. Worktree cleanup (including the sweep for unrecorded `cc-<id>` worktrees): the same with `runner/worktrees.test.mjs`, which uses throwaway git repos.

### Deploying (from `main`)

- Migrations: `SUPABASE_DB_PASSWORD=$(security find-generic-password -s "supabase-db control-center" -w) supabase db push`
- Worker: `cd mcp && npx wrangler deploy`. Secrets via `wrangler secret put` (a var and a secret can't share a name).
- Runner: updates itself from `origin/main` (above); to restart it now, `launchctl kickstart -k gui/$(id -u)/com.brownridge.control-center.runner` (reinstall with `CC_OWNER_NAME=… CC_MAX_CONCURRENT=… runner/install.sh` if its env changes). Log: `~/Developer/ControlCenter/runner.log`.
- App: `cd mac && ./bundle.sh install` (rebuilds, installs to /Applications, relaunches).

## Conventions

- Secrets live in the macOS Keychain (account `control-center`) and Worker secrets; never in files, commits or chat. Read them with `security find-generic-password -w` piped straight to where they're needed.
- The repo is public. Personal data (teams, GitHub orgs, folders, branches, email addresses) stays out of it: use `supabase/seed.local.sql` (git-ignored) or the app's settings. The owner's name comes from `OWNER_NAME` / `CC_OWNER_NAME`.
- Agents run with `--dangerously-skip-permissions` (the owner's explicit choice). Guardrails are in the runner prompt: human-only actions become `add_human_task`, PRs are never merged unless asked, outputs are shared with `cc-publish`.
- Email is never sent by an agent or by anything an agent can call. `draft_reply` saves a draft in the AgentMail inbox and a row in `email_drafts`; sending is a person's action, in AgentMail, and the Worker's key for support inboxes shouldn't be allowed to send. Keep it that way when adding tools.
- Statuses: `new` = untriaged, `ready` = approved (agent tasks run on their `scheduled_on` day), `needs_you` = an agent is blocked on the owner, `done`/`cancelled`. A finished agent hands remaining human steps back with kind `human`, status `ready`.
- Slots: `CC_MAX_CONCURRENT` counts `in_progress` agent tasks with a window on that machine, afresh each poll (`slotsInUse`). `needs_you` sessions aren't counted, nor are idle ones whose latest review is undecided (`awaiting_review`, up to `CC_MAX_WAITING`); a task waiting on a review stays `in_progress` and the board calls it "Awaiting review".
- Stages: `blocked_by` delays a task, it doesn't approve it. No trigger moves a task to `ready`; the runner skips `ready` tasks with open blockers (`waiting_on`, see README), and a cancelled blocker moves a `new` or `ready` task to `needs_you`.
- Worktrees are created by the runner from a fresh `origin/<base branch>` (repo setting → team default → GitHub default) at `<repo>/.claude/worktrees/cc-<id>`; cleanup only removes them when merged and nothing would be lost (`branch -d`, never `-D`).
- Code style: match the file you're in; comments explain why, not what. Swift uses `@Observable` `BoardStore.shared`; API calls go through `BoardAPI` (PostgREST). The Worker uses `@supabase/supabase-js` and zod schemas for tools.

## Gotchas we've hit

- cmux must be in socket **Password** mode or launchd can't open workspaces ("Failed to write to socket").
- cmux refuses `close-workspace` while a process is running, and an idle `claude` counts, so the runner passes `--force` and first waits for the screen to go still.
- Closing cmux's last workspace leaves it with no window, and every CLI call then fails with `TabManager not available`. The runner opens a `Runner home` workspace before closing the last one, and a new window if it finds none.
- Claude's folder-trust prompt swallows the first prompt: task folders live under `~/Developer`, which is trusted once.
- `claude --allowedTools` is variadic and eats a following positional prompt; the prompt goes first in `run.sh`.
- Session hooks read the hook script from this checkout each time, so hook edits apply to running sessions immediately; prompt and settings changes only apply to new sessions.
- AgentMail's `extracted_text` includes Gmail forwards; `email.ts` cuts the owner's own note itself before honouring `@agent`.
- Task titles can come from outside apps (inbound events), so anything written into a shell script goes through `shellQuote`; `JSON.stringify` still expands `$(...)`.
- PostgREST: duplicate `or=` params AND together; embedded filters use `table.column` (e.g. `local_repos.hidden`).
- `/__scheduled` only waits for a handler that returns its promise; with `ctx.waitUntil` it answers at once, while the run is still going.
- Webhook secrets: the `vault` schema isn't exposed through PostgREST, so they only leave Postgres through `create_webhook` (once, to a person) and `claim_webhook_deliveries` (to the sender). Both need the service key, which the app and tools also hold: that's a boundary of code, not of credentials.
- Supabase local DB clock is UTC; day-based views use the owner's timezone, so "today" can differ in local tests.
