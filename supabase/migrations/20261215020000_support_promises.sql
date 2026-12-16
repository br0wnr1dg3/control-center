-- Keep outstanding promises through customer acknowledgements. Agents still wait for the
-- latest message to have been triaged and handed back, and for work to land.
alter table email_drafts add column inbox_check text check(inbox_check in ('present','edited','missing','unknown'));
alter table email_drafts add column inbox_checked_at timestamptz;

create or replace view support_threads as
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
    when q.linear_team = 'CGS' and (q.eng_open or exists (
      select 1 from tasks c where c.parent_id=q.task_id and c.status not in ('done','cancelled')
    )) and not (q.answered and q.awaits_reply) then 'With engineering'
    when q.linear_team='CGS' and q.follow_up and not q.awaits_reply and q.status='done' then 'With engineering'
    when q.answered then case when q.awaits_reply then 'Waiting on client' when q.follow_up then 'With engineering' else 'Resolved' end
    when q.eng_open then 'With engineering'
    when q.status = 'done' then 'Resolved'
    when q.status in ('in_progress', 'needs_you') or (q.status = 'ready' and q.kind = 'human') or q.sent_at is not null then 'Investigating'
    else 'New'
  end as desired,
  -- The requester was told something is coming, and nobody has gone back to them yet.
  ((q.answered or (q.linear_team='CGS' and not q.awaits_reply
       and exists (select 1 from email_messages msg where msg.message_id=t2.external_ref->>'message_id'
                   and msg.task_id=q.task_id and msg.trusted)))
    and q.follow_up and q.drafted_at is null and q.status <> 'cancelled') as owed,
  s2.desk, t2.updated_at as task_updated_at, t2.links, t2.external_ref->>'message_id' as message_id
from quiet q join support_tickets s2 on s2.task_id=q.task_id join tasks t2 on t2.id=q.task_id;
