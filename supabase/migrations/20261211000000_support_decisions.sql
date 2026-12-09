-- A support email held for a person (unsure what it is, or an unknown sender) is announced in Slack,
-- and Slack can't answer. Each held thread gets a page (/support/<token>, mcp/src/support-decide.ts)
-- that shows the email and takes the decision: start the agent on it, or it needs no reply. The link
-- is the secret, as a review link is. Approving the task in the app still works and is the same thing.

create table support_decisions (
  task_id    bigint primary key references tasks(id) on delete cascade,
  token      text not null unique default replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
  decision   text check (decision in ('start', 'no_action')),
  decided_at timestamptz,
  created_at timestamptz not null default now()
);

alter table support_decisions enable row level security;

-- Threads already waiting get a page too.
insert into support_decisions (task_id)
select t.id from tasks t where t.external_ref->>'source' = 'email' and t.status = 'new' and t.labels @> '{support}';

-- The announcement carries the page's token while the task still waits.
drop function claim_slack_notifications(int);
create function claim_slack_notifications(p_limit int default 20)
returns table (id bigint, kind text, body text, task_id bigint, title text, status text, team_key text, team_name text, draft_inbox text, draft_thread text, decide_token text)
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
  select c.id, c.kind, c.body, t.id, t.title, t.status::text, tm.key, tm.name, d.inbox_id, d.thread_id,
         case when t.status = 'new' then s.token end
  from claimed c
  join tasks t on t.id = c.task_id
  left join teams tm on tm.id = t.team_id
  left join email_drafts d on d.task_id = t.id and d.status = 'draft'
  left join support_decisions s on s.task_id = t.id and s.decision is null
  order by c.id
$$;

revoke all on function claim_slack_notifications(int) from public, anon, authenticated;
grant execute on function claim_slack_notifications(int) to service_role;
