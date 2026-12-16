-- The runner publishes its evidence and next action here after syncing Linear.
alter table support_tickets add column desk jsonb;
alter table email_messages add column update_due_at timestamptz;

-- A single runner can request a first update, only for the current, authenticated email.
create function queue_support_update(p_task bigint, p_message text, p_note text, p_has_pr boolean)
returns boolean language plpgsql as $$
begin
  perform 1 from tasks t join support_inboxes i on i.inbox_id=t.external_ref->>'inbox_id' and i.team_id=t.team_id
    join email_messages m on m.message_id=p_message and m.inbox_id=i.inbox_id and m.task_id=t.id
    where t.id=p_task and i.linear_team='CGS' and t.status='ready' and t.kind='human'
      and t.external_ref->>'message_id'=p_message and m.trusted
      and (not i.named_senders_only or lower(m.from_address)=any(i.allowed_senders))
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
revoke all on function queue_support_update(bigint,text,text,boolean) from public,anon,authenticated;
grant execute on function queue_support_update(bigint,text,text,boolean) to service_role;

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
    when q.answered then case when q.awaits_reply then 'Waiting on client' when q.follow_up then 'With engineering' else 'Resolved' end
    when q.eng_open then 'With engineering'
    when q.status = 'done' then 'Resolved'
    when q.status in ('in_progress', 'needs_you') or (q.status = 'ready' and q.kind = 'human') or q.sent_at is not null then 'Investigating'
    else 'New'
  end as desired,
  -- The requester was told something is coming, and nobody has gone back to them yet.
  (q.answered and q.follow_up and q.drafted_at is null and q.status <> 'cancelled') as owed,
  s2.desk, t2.updated_at as task_updated_at, t2.links, t2.external_ref->>'message_id' as message_id
from quiet q join support_tickets s2 on s2.task_id=q.task_id join tasks t2 on t2.id=q.task_id;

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
           'desk', v.desk, 'team', v.linear_team, 'inbox', v.inbox_id, 'thread', v.thread_id
         ) order by v.task_id) filter (where v.task_id is not null), '[]'::jsonb)
  from claimed c
  join teams tm on tm.id = c.team_id
  left join support_threads v on v.team_id = c.team_id
    and ((v.linear_team='CGS' and v.desk->>'phase' not in ('Resolved','No action')) or v.desired in ('New', 'Investigating', 'Reply ready', 'Waiting on client', 'With engineering')
         or (v.desired = 'Resolved' and greatest(v.sent_at, v.completed_at) >= p_since))
  group by tm.key, tm.name;
end $$;

drop function claim_slack_notifications(int);
create function claim_slack_notifications(p_limit int default 20)
returns table (id bigint, kind text, body text, task_id bigint, title text, status text, team_key text, team_name text, draft_inbox text, draft_thread text, decide_token text, support_id text, support_url text, support_team text, child boolean)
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
         case when t.status = 'new' then s.token end, st.identifier, st.url, si.linear_team, t.id <> p.id
  from claimed c
  join tasks t on t.id = c.task_id
  left join tasks p on p.id=coalesce(t.parent_id,t.id) and p.external_ref->>'source'='email'
  left join support_inboxes si on si.inbox_id=p.external_ref->>'inbox_id' and si.team_id=p.team_id
  left join support_tickets st on st.task_id=p.id
  left join teams tm on tm.id = t.team_id
  left join email_drafts d on d.task_id = t.id and d.status = 'draft'
  left join support_decisions s on s.task_id = t.id and s.decision is null
  order by c.id
$$;

revoke all on function claim_slack_notifications(int) from public, anon, authenticated;
grant execute on function claim_slack_notifications(int) to service_role;

-- CGS status is reconciled with Linear and GitHub. Still open tickets and sync links immediately.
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
  where p.identifier is null or (p.linear_team <> 'CGS' and p.state is distinct from p.desired) or not p.engineering <@ p.linked
  order by p.task_id;
end $$;


-- Retire a pending acknowledgement when a person or agent has already responded.
create function retire_support_update() returns trigger language plpgsql as $$
begin
  update email_messages set update_due_at=null where task_id=new.task_id and update_due_at is not null;
  return new;
end $$;
create trigger support_update_written after insert on email_drafts
  for each row execute function retire_support_update();

create index pending_support_update on email_messages(task_id) where update_due_at is not null;
