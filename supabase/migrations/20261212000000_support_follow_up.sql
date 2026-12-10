-- Closing the loop: a reply that says a fix is in progress, or that the team will do something, leaves
-- the requester waiting for word that it happened. Such a reply is drafted with follow_up; once sent,
-- its ticket stays With engineering instead of resolving, and when the work has landed the runner
-- hands the task back to an agent to draft the follow-up (runner.mjs queueSupportFollowUps). That is a
-- draft like any other: a person sends it.

alter table email_drafts
  add column follow_up boolean not null default false,  -- the reply promises something still to come
  add column follow_up_queued_at timestamptz;            -- when the task was handed back for the follow-up

drop view support_threads;

create view support_threads as
with threads as (
  select s.task_id, s.linear_id, s.identifier, s.url, s.state, s.linked, t.team_id, t.status, t.kind, t.title, t.description, t.labels,
         t.requested_by, t.created_at, t.completed_at,
         i.linear_team, i.linear_assignee, i.inbox_id, t.external_ref->>'id' as thread_id,
         live.created_at as drafted_at, sent.sent_at, sent.awaits_reply,
         coalesce(eng.ids, '{}') as engineering, coalesce(eng.open, false) as eng_open,
         sent.id as sent_draft, coalesce(sent.follow_up, false) as follow_up, sent.follow_up_queued_at
  from support_tickets s
  join tasks t on t.id = s.task_id
  join support_inboxes i on i.inbox_id = t.external_ref->>'inbox_id' and i.team_id = t.team_id
  left join lateral (
    select d.created_at from email_drafts d where d.task_id = t.id and d.status = 'draft' limit 1
  ) live on true
  left join lateral (
    select d.id, d.sent_at, d.awaits_reply, d.follow_up, d.follow_up_queued_at
    from email_drafts d where d.task_id = t.id and d.status = 'sent' order by d.sent_at desc limit 1
  ) sent on true
  left join lateral (
    select array_agg((c.external_ref->>'linear_id')::uuid order by c.id) as ids, bool_or(c.status not in ('done', 'cancelled')) as open
    from tasks c
    where c.parent_id = t.id and c.external_ref->>'source' = 'linear' and c.external_ref->>'pending' is null and c.external_ref->>'mirror' is null
  ) eng on true
  where i.linear_team is not null
), quiet as (
  -- The last reply went and the requester hasn't written since.
  select th.*, (th.sent_at is not null and not exists (select 1 from email_messages m where m.task_id = th.task_id and m.received_at > th.sent_at)) as answered
  from threads th
)
select q.*,
  case
    when q.status = 'cancelled' then 'No action'
    when q.drafted_at is not null and q.status <> 'done' then 'Reply ready'
    when q.answered then case when q.awaits_reply then 'Waiting on client' when q.follow_up then 'With engineering' else 'Resolved' end
    when q.eng_open then 'With engineering'
    when q.status = 'done' then 'Resolved'
    when q.status in ('in_progress', 'needs_you') or (q.status = 'ready' and q.kind = 'human') or q.sent_at is not null then 'Investigating'
    else 'New'
  end as desired,
  -- The requester was told something is coming, and nobody has gone back to them yet.
  (q.answered and q.follow_up and q.drafted_at is null and q.status <> 'cancelled') as owed
from quiet q;

revoke all on support_threads from public, anon, authenticated;

-- The update says which of the threads with engineering are waiting on a follow-up to the requester.
create or replace function claim_support_updates(p_day date, p_since timestamptz)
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
           'owed', v.owed, 'promised_at', case when v.owed then v.sent_at end,
           'inbox', v.inbox_id, 'thread', v.thread_id
         ) order by v.task_id) filter (where v.task_id is not null), '[]'::jsonb)
  from claimed c
  join teams tm on tm.id = c.team_id
  left join support_threads v on v.team_id = c.team_id
    and (v.desired in ('New', 'Investigating', 'Reply ready', 'Waiting on client', 'With engineering')
         or (v.desired = 'Resolved' and greatest(v.sent_at, v.completed_at) >= p_since))
  group by tm.key, tm.name;
end $$;
