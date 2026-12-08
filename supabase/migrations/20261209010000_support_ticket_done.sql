-- A thread a person closed is resolved even if a draft was left unsent in the inbox (they answered some
-- other way, or it needed no answer): the draft only makes the ticket Reply ready while the task is open.
create or replace function support_ticket_work()
returns table (
  task_id bigint, linear_id uuid, identifier text, state text, desired text, team text, assignee text,
  title text, description text, labels text[], requested_by jsonb, received timestamptz,
  inbox_id text, thread_id text, engineering uuid[], linked uuid[]
)
language plpgsql as $$
#variable_conflict use_column
begin
  insert into support_tickets (task_id)
  select t.id
  from tasks t
  join support_inboxes i on i.inbox_id = t.external_ref->>'inbox_id' and i.team_id = t.team_id
  where t.external_ref->>'source' = 'email' and i.linear_team is not null and not t.labels @> '{no-action}'
  on conflict do nothing;

  return query
  with threads as (
    select s.task_id, s.linear_id, s.identifier, s.state, s.linked, t.status, t.kind, t.title, t.description, t.labels, t.requested_by, t.created_at,
           i.linear_team, i.linear_assignee, i.inbox_id, t.external_ref->>'id' as thread_id,
           exists (select 1 from email_drafts d where d.task_id = t.id and d.status = 'draft') as live,
           sent.sent_at, sent.awaits_reply,
           coalesce(eng.ids, '{}') as engineering, coalesce(eng.open, false) as eng_open
    from support_tickets s
    join tasks t on t.id = s.task_id
    join support_inboxes i on i.inbox_id = t.external_ref->>'inbox_id' and i.team_id = t.team_id
    left join lateral (
      select d.sent_at, d.awaits_reply from email_drafts d where d.task_id = t.id and d.status = 'sent' order by d.sent_at desc limit 1
    ) sent on true
    left join lateral (
      select array_agg((c.external_ref->>'linear_id')::uuid order by c.id) as ids, bool_or(c.status not in ('done', 'cancelled')) as open
      from tasks c
      where c.parent_id = t.id and c.external_ref->>'source' = 'linear' and c.external_ref->>'pending' is null and c.external_ref->>'mirror' is null
    ) eng on true
    where i.linear_team is not null
  ), planned as (
    select th.*,
      case
        when th.status = 'cancelled' then 'No action'
        when th.live and th.status <> 'done' then 'Reply ready'
        when th.sent_at is not null and not exists (select 1 from email_messages m where m.task_id = th.task_id and m.received_at > th.sent_at)
          then case when th.awaits_reply then 'Waiting on client' else 'Resolved' end
        when th.eng_open then 'With engineering'
        when th.status = 'done' then 'Resolved'
        when th.status in ('in_progress', 'needs_you') or (th.status = 'ready' and th.kind = 'human') or th.sent_at is not null then 'Investigating'
        else 'New'
      end as desired
    from threads th
  )
  select p.task_id, p.linear_id, p.identifier, p.state, p.desired, p.linear_team, p.linear_assignee,
         p.title, p.description, p.labels, p.requested_by, p.created_at, p.inbox_id, p.thread_id, p.engineering, p.linked
  from planned p
  where p.identifier is null or p.state is distinct from p.desired or not p.engineering <@ p.linked
  order by p.task_id;
end $$;

