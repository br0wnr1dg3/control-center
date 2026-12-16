-- The last explicit reviewer decision is separate from the state published by the runner.
-- Existing tickets start at rollout time, so historical state changes are never commands.
alter table support_tickets
  add column reviewer_state text check (reviewer_state in ('Investigating','On hold','Waiting on client','Resolved','No action')),
  add column reviewer_since timestamptz not null default now();

-- A support command cannot target a child engineering task. Lock in task -> ticket
-- order and reject stale decisions and replays from concurrent runners.
create function apply_cgs_review(p_task bigint, p_issue uuid, p_state text, p_at timestamptz,
                                 p_actor text, p_message text) returns text language plpgsql as $$
declare
  t tasks%rowtype;
  s support_tickets%rowtype;
begin
  if p_state is null or p_state not in ('Investigating','On hold','Waiting on client','Resolved','No action')
    or p_at is null or p_at>now()+interval '1 minute' or nullif(p_actor,'') is null then return 'invalid'; end if;
  select q.* into t from tasks q join support_inboxes i on i.team_id=q.team_id and i.inbox_id=q.external_ref->>'inbox_id'
    where q.id=p_task and q.parent_id is null and q.external_ref->>'source'='email' and i.linear_team='CGS'
    for update of q;
  if not found or t.external_ref->>'message_id' is distinct from p_message then return 'changed'; end if;
  select * into s from support_tickets where task_id=p_task and linear_id=p_issue and identifier is not null for update;
  if not found or s.reviewer_since>=p_at then return 'stale'; end if;
  if p_state<>'On hold' and exists(select from email_messages m where m.message_id=p_message and m.created_at>p_at)
    then return 'stale'; end if;
  if p_state='Investigating' and not exists(select from support_sender_review where task_id=p_task and sender_verified)
    then return 'unverified'; end if;

  update support_tickets set reviewer_state=p_state, reviewer_since=p_at, state=p_state where task_id=p_task;
  update tasks set
    status=case p_state when 'No action' then 'cancelled'::task_status when 'Resolved' then 'done'::task_status
           when 'Investigating' then case when t.kind='agent' and t.status='in_progress' then t.status else 'ready'::task_status end
           else 'ready'::task_status end,
    kind=case when p_state='Investigating' then 'agent'::task_kind else 'human'::task_kind end,
    question=null, completed_at=case when p_state in ('Resolved','No action') then now() end
    where id=p_task;
  if p_state in ('Resolved','No action','Investigating') then
    update email_messages set update_due_at=null where task_id=p_task and update_due_at is not null;
    update support_decisions set decision=case when p_state='Investigating' then 'start' else 'no_action' end,
      decided_at=now() where task_id=p_task and decision is null;
  end if;
  insert into task_events(task_id,kind,actor,body)
    values(p_task,'status','runner',format('Linear %s · %s selected %s',s.identifier,left(p_actor,120),p_state));
  return 'applied';
end $$;
revoke all on function apply_cgs_review(bigint,uuid,text,timestamptz,text,text) from public,anon,authenticated;
grant execute on function apply_cgs_review(bigint,uuid,text,timestamptz,text,text) to service_role;

-- The email webhook inserts the message before linking it to the parent. Check
-- the thread, sender and inbox here as well as the normal webhook checks.
create function respect_cgs_review() returns trigger language plpgsql as $$
declare mode text;
begin
  if old.external_ref->>'source' is distinct from 'email' then return new; end if;
  select reviewer_state into mode from support_tickets where task_id=old.id and reviewer_state is not null for update;
  if not found then return new; end if;
  if mode='Investigating' then
    if new.kind<>'agent' or new.status not in ('ready','in_progress') then
      update support_tickets set reviewer_state=null where task_id=old.id;
    end if;
    return new;
  end if;
  if mode<>'On hold' and new.external_ref->>'message_id' is distinct from old.external_ref->>'message_id'
    and exists(select from email_messages m join support_inboxes i on i.inbox_id=m.inbox_id
      where m.message_id=new.external_ref->>'message_id' and m.trusted and i.linear_team='CGS' and i.auto_start
      and i.team_id=old.team_id and i.inbox_id=old.external_ref->>'inbox_id' and m.thread_id=old.external_ref->>'id'
      and lower(m.from_address)=any(i.allowed_senders)) then
    update support_tickets set reviewer_state='Investigating' where task_id=old.id;
    new.status:='ready'; new.kind:='agent'; new.completed_at:=null; new.question:=null;
    return new;
  end if;
  -- Keep the new message on a held thread, but never dispatch work on it.
  new.kind:='human';
  new.status:=case mode when 'No action' then 'cancelled'::task_status when 'Resolved' then 'done'::task_status else 'ready'::task_status end;
  new.completed_at:=case when mode in ('Resolved','No action') then coalesce(new.completed_at,old.completed_at,now()) end;
  new.question:=null;
  return new;
end $$;
create trigger respect_cgs_review before update of external_ref,status,kind on tasks
  for each row execute function respect_cgs_review();

-- Pausing a case isn't an agent handing the owner a new assignment.
create or replace function notify_on_handback() returns trigger language plpgsql as $$
declare
  note text;
begin
  if not exists(select from support_tickets where task_id=new.id and reviewer_state is not null) and old.kind = 'agent' and new.kind = 'human' and new.status not in ('done', 'cancelled') then
    select body into note from task_events
      where task_id = new.id and kind = 'agent_log' order by created_at desc limit 1;
    insert into notifications (task_id, kind, body)
      values (new.id, 'handoff', coalesce(note, new.title));
  end if;
  return new;
end $$;

-- Keep draft and sent history intact while suppressing automatic follow-ups.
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
    when s2.reviewer_state is not null then s2.reviewer_state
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
    and s2.reviewer_state is null and q.follow_up and q.drafted_at is null and q.status <> 'cancelled') as owed,
  s2.desk, t2.updated_at as task_updated_at, t2.links, t2.external_ref->>'message_id' as message_id,
  s2.reviewer_state, s2.reviewer_since
from quiet q join support_tickets s2 on s2.task_id=q.task_id join tasks t2 on t2.id=q.task_id;

create or replace function queue_support_update(p_task bigint, p_message text, p_note text, p_has_pr boolean)
returns boolean language plpgsql as $$
begin
  perform 1 from tasks t join support_inboxes i on i.inbox_id=t.external_ref->>'inbox_id' and i.team_id=t.team_id
    join email_messages m on m.message_id=p_message and m.inbox_id=i.inbox_id and m.task_id=t.id
    where t.id=p_task and i.linear_team='CGS' and t.status='ready' and t.kind='human'
      and t.external_ref->>'message_id'=p_message and m.trusted
      and (not i.named_senders_only or lower(m.from_address)=any(i.allowed_senders))
      and not exists(select from support_tickets where task_id=t.id and reviewer_state is not null)
      and m.update_due_at is not null and (p_has_pr or m.update_due_at<=now())
      and not exists (select 1 from email_drafts d where d.task_id=t.id and
        (d.status='draft' or (d.in_reply_to=p_message and d.status='sent')))
    for update of t,m;
  if not found then return false; end if;
  update email_messages set update_due_at=null where message_id=p_message;
  insert into task_comments(task_id,author,for_agent,body) values(p_task,'claude',true,p_note);
  update tasks set kind='agent',status='ready',question=null where id=p_task;
  return true;
end $$;
