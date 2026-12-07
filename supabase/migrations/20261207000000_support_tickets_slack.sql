-- Two things a support inbox was missing.
--
-- 1. A request for a change to an app gets a Linear issue and its own task for the work (the
--    open_ticket tool). The task is made with external_ref {source: 'linear', linear_id, pending: true,
--    team, start}; the runner, which holds the Linear credentials, opens the issue under that id and
--    takes `pending` off (runner/linear.mjs). Work that nobody approved must not start by itself, so an
--    inbox names who can ask for it.
--
-- 2. What lands in the inbox for the owner to review is also announced in Slack. The Worker's cron
--    claims those notifications here and posts them (mcp/src/slack.ts).

-- Senders whose request for a change starts the work without a further go-ahead. Anyone else's
-- ticket waits as New.
alter table support_inboxes add column approvers text[] not null default '{}';

alter table notifications add column slack_at timestamptz;  -- when the Worker took it to announce
-- Nothing from before this existed is announced.
update notifications set slack_at = now();
create index notifications_slack_idx on notifications (id)
  where slack_at is null and kind in ('handoff', 'question', 'stalled');

-- The kinds that ask the owner for something: a hand-back or a task waiting for approval, a question,
-- a stalled session. Comments and finished tasks stay in the app. Claimed before sending, so two runs
-- of the cron can't both post one; a post that then fails is logged and not retried.
create function claim_slack_notifications(p_limit int default 20)
returns table (id bigint, kind text, body text, task_id bigint, title text, status text, team_key text, team_name text, draft_inbox text, draft_thread text)
language sql as $$
  with claimed as (
    update notifications n set slack_at = now()
    where n.id in (
      select c.id from notifications c
      where c.slack_at is null and c.kind in ('handoff', 'question', 'stalled')
      order by c.id
      limit p_limit
      for update skip locked
    )
    returning n.id, n.kind, n.body, n.task_id
  )
  select c.id, c.kind, c.body, t.id, t.title, t.status::text, tm.key, tm.name, d.inbox_id, d.thread_id
  from claimed c
  join tasks t on t.id = c.task_id
  left join teams tm on tm.id = t.team_id
  left join email_drafts d on d.task_id = t.id and d.status = 'draft'
  order by c.id
$$;

revoke all on function claim_slack_notifications(int) from public, anon, authenticated;
grant execute on function claim_slack_notifications(int) to service_role;
