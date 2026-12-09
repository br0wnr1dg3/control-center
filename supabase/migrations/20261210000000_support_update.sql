-- The end-of-day support update: one Slack post per team on weekday evenings listing every support
-- thread still open (a reply drafted and not yet sent, mail waiting for a decision, work under way,
-- waiting on the client or on engineering) and what was resolved since the last one. The Worker's cron
-- claims it (mcp/src/support-update.ts); nothing here or there sends email.
--
-- It reports the same status the Linear ticket is given, so that logic moves out of
-- support_ticket_work() into a view both read.

create view support_threads as
with threads as (
  select s.task_id, s.linear_id, s.identifier, s.url, s.state, s.linked, t.team_id, t.status, t.kind, t.title, t.description, t.labels,
         t.requested_by, t.created_at, t.completed_at,
         i.linear_team, i.linear_assignee, i.inbox_id, t.external_ref->>'id' as thread_id,
         live.created_at as drafted_at, sent.sent_at, sent.awaits_reply,
         coalesce(eng.ids, '{}') as engineering, coalesce(eng.open, false) as eng_open
  from support_tickets s
  join tasks t on t.id = s.task_id
  join support_inboxes i on i.inbox_id = t.external_ref->>'inbox_id' and i.team_id = t.team_id
  left join lateral (
    select d.created_at from email_drafts d where d.task_id = t.id and d.status = 'draft' limit 1
  ) live on true
  left join lateral (
    select d.sent_at, d.awaits_reply from email_drafts d where d.task_id = t.id and d.status = 'sent' order by d.sent_at desc limit 1
  ) sent on true
  left join lateral (
    select array_agg((c.external_ref->>'linear_id')::uuid order by c.id) as ids, bool_or(c.status not in ('done', 'cancelled')) as open
    from tasks c
    where c.parent_id = t.id and c.external_ref->>'source' = 'linear' and c.external_ref->>'pending' is null and c.external_ref->>'mirror' is null
  ) eng on true
  where i.linear_team is not null
)
select th.*,
  case
    when th.status = 'cancelled' then 'No action'
    when th.drafted_at is not null and th.status <> 'done' then 'Reply ready'
    when th.sent_at is not null and not exists (select 1 from email_messages m where m.task_id = th.task_id and m.received_at > th.sent_at)
      then case when th.awaits_reply then 'Waiting on client' else 'Resolved' end
    when th.eng_open then 'With engineering'
    when th.status = 'done' then 'Resolved'
    when th.status in ('in_progress', 'needs_you') or (th.status = 'ready' and th.kind = 'human') or th.sent_at is not null then 'Investigating'
    else 'New'
  end as desired
from threads th;

revoke all on support_threads from public, anon, authenticated;

-- Threads that should have a ticket and don't yet.
create function ensure_support_tickets() returns void language sql as $$
  insert into support_tickets (task_id)
  select t.id
  from tasks t
  join support_inboxes i on i.inbox_id = t.external_ref->>'inbox_id' and i.team_id = t.team_id
  where t.external_ref->>'source' = 'email' and i.linear_team is not null and not t.labels @> '{no-action}'
  on conflict do nothing;
$$;

revoke all on function ensure_support_tickets() from public, anon, authenticated;
grant execute on function ensure_support_tickets() to service_role;

create or replace function support_ticket_work()
returns table (
  task_id bigint, linear_id uuid, identifier text, state text, desired text, team text, assignee text,
  title text, description text, labels text[], requested_by jsonb, received timestamptz,
  inbox_id text, thread_id text, engineering uuid[], linked uuid[]
)
language plpgsql as $$
#variable_conflict use_column
begin
  perform ensure_support_tickets();
  return query
  select p.task_id, p.linear_id, p.identifier, p.state, p.desired, p.linear_team, p.linear_assignee,
         p.title, p.description, p.labels, p.requested_by, p.created_at, p.inbox_id, p.thread_id, p.engineering, p.linked
  from support_threads p
  where p.identifier is null or p.state is distinct from p.desired or not p.engineering <@ p.linked
  order by p.task_id;
end $$;

create table support_updates (
  team_id    bigint not null references teams(id) on delete cascade,
  day        date not null,
  created_at timestamptz not null default now(),
  primary key (team_id, day)   -- one a day, however many runs of the cron see the evening
);

alter table support_updates enable row level security;

-- Claims the day's update for each team with a support inbox that keeps tickets, and returns what to
-- say: the threads still open, and those resolved since p_since. A team already claimed returns nothing.
create function claim_support_updates(p_day date, p_since timestamptz)
returns table (team_key text, team_name text, items jsonb)
language plpgsql as $$
begin
  perform ensure_support_tickets();
  return query
  with claimed as (
    insert into support_updates (team_id, day)
    select distinct i.team_id, p_day from support_inboxes i where i.linear_team is not null
    on conflict do nothing
    returning support_updates.team_id
  )
  select tm.key, tm.name,
         coalesce(jsonb_agg(jsonb_build_object(
           'task', v.task_id, 'identifier', v.identifier, 'url', v.url, 'title', v.title, 'status', v.desired,
           'from', coalesce(nullif(v.requested_by->>'name', ''), v.requested_by->>'email'),
           'unverified', v.labels @> '{unverified-sender}', 'held', v.status = 'new',
           'drafted_at', v.drafted_at, 'resolved_at', greatest(v.sent_at, v.completed_at),
           'inbox', v.inbox_id, 'thread', v.thread_id
         ) order by v.task_id) filter (where v.task_id is not null), '[]'::jsonb)
  from claimed c
  join teams tm on tm.id = c.team_id
  left join support_threads v on v.team_id = c.team_id
    and (v.desired in ('New', 'Investigating', 'Reply ready', 'Waiting on client', 'With engineering')
         or (v.desired = 'Resolved' and greatest(v.sent_at, v.completed_at) >= p_since))
  group by tm.key, tm.name;
end $$;

revoke all on function claim_support_updates(date, timestamptz) from public, anon, authenticated;
grant execute on function claim_support_updates(date, timestamptz) to service_role;
