-- Sender trust allows investigation only. Require a separate board decision for every CGS job.
update support_inboxes set approvers='{}' where linear_team='CGS';
alter table tasks add column support_approval_required boolean not null default false;

create function guard_support_engineering() returns trigger language plpgsql as $$
begin
  if tg_op='INSERT' then
    if new.parent_id is null or new.kind<>'agent' or not exists (
      select 1 from tasks p join support_inboxes i on i.inbox_id=p.external_ref->>'inbox_id' and i.team_id=p.team_id
      where p.id=new.parent_id and p.external_ref->>'source'='email' and i.linear_team='CGS'
    ) then return new; end if;
    new.support_approval_required := true;
    new.status := 'new';
    if new.external_ref->>'pending'='true' then
      new.external_ref := new.external_ref || '{"start":false}'::jsonb;
    end if;
  elsif old.support_approval_required then
    new.support_approval_required := true;
    if new.status not in ('new','cancelled','done') then
      -- The Mac app explicitly PATCHes Ready. Polls, delegation, comments and MCP
      -- bulk planning must never count as that decision.
      if new.status <> 'ready' or old.status <> 'new'
        or coalesce(current_setting('request.method',true),'') <> 'PATCH'
        or coalesce(nullif(current_setting('request.headers',true),'')::jsonb->>'x-cc-client','')='mcp'
        or pg_trigger_depth()>1 or old.external_ref->>'pending'='true' then
        raise exception 'This support change needs a separate approval in Control Center after the Linear ticket opens.';
      end if;
      new.support_approval_required := false;
    end if;
  end if;
  return new;
end $$;
create trigger guard_support_engineering before insert or update of status,support_approval_required on tasks
  for each row execute function guard_support_engineering();

-- Report the creation of the work once, even if the parent has already been resolved.
-- Continue showing previous requests until the owner makes a decision.
create function support_engineering_report(p_team bigint, p_from timestamptz, p_until timestamptz)
returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'task',c.id, 'title',c.title,'status',c.status,'created',c.created_at,
    'fresh',c.created_at>=p_from, 'pending',coalesce(c.external_ref->>'pending'='true',false),
    'id',c.external_ref->>'id','url',c.external_ref->>'url',
    'support',s.identifier,'support_url',s.url
  ) order by (c.status='new') desc,c.created_at,c.id),'[]'::jsonb)
  from tasks c join tasks p on p.id=c.parent_id
  join support_inboxes i on i.inbox_id=p.external_ref->>'inbox_id' and i.team_id=p.team_id
  left join support_tickets s on s.task_id=p.id
  where p.team_id=p_team and p.external_ref->>'source'='email' and i.linear_team='CGS'
    and c.external_ref->>'source'='linear' and c.external_ref->>'mirror' is null
    and c.created_at<p_until and (c.created_at>=p_from or c.status='new');
$$;
revoke all on function support_engineering_report(bigint,timestamptz,timestamptz) from public,anon,authenticated;
grant execute on function support_engineering_report(bigint,timestamptz,timestamptz) to service_role;

create function claim_support_digest(p_day date, p_since timestamptz, p_cgs_only boolean)
returns table (team_key text, team_name text, items jsonb, engineering jsonb)
language plpgsql as $$
begin
  perform ensure_support_tickets();
  return query
  with claimed as (
    insert into support_updates (team_id, day)
    select distinct i.team_id, p_day from support_inboxes i where i.linear_team is not null and (not p_cgs_only or i.linear_team='CGS')
    on conflict do nothing
    returning support_updates.team_id, support_updates.created_at
  )
  select tm.key, tm.name,
         coalesce(jsonb_agg(jsonb_build_object(
           'task', v.task_id, 'identifier', v.identifier, 'url', v.url, 'title', v.title, 'status', v.desired,
           'from', coalesce(nullif(v.requested_by->>'name', ''), v.requested_by->>'email'),
           'unverified', v.labels @> '{unverified-sender}', 'held', v.status = 'new',
           'drafted_at', v.drafted_at, 'resolved_at', greatest(v.sent_at, v.completed_at),
           'owed', v.owed, 'promised_at', case when v.owed then v.sent_at end,
           'desk', v.desk, 'team', v.linear_team, 'inbox', v.inbox_id, 'thread', v.thread_id
         ) order by v.task_id) filter (where v.task_id is not null), '[]'::jsonb),
         public.support_engineering_report(tm.id, coalesce(
           (select max(u.created_at) from support_updates u where u.team_id=tm.id and u.day<p_day),
           c.created_at - interval '24 hours'), c.created_at)
  from claimed c
  join teams tm on tm.id = c.team_id
  left join support_threads v on v.team_id = c.team_id
    and ((v.linear_team='CGS' and v.desk->>'phase' not in ('Resolved','No action')) or v.desired in ('New', 'Investigating', 'Reply ready', 'Waiting on client', 'With engineering')
         or (v.desired = 'Resolved' and greatest(v.sent_at, v.completed_at) >= p_since))
  group by tm.id, tm.key, tm.name, c.created_at;
end $$;
revoke all on function claim_support_digest(date,timestamptz,boolean) from public,anon,authenticated;
grant execute on function claim_support_digest(date,timestamptz,boolean) to service_role;

-- Only start the bug update clock after a human approval, and only if the initial
-- investigation hasn't already produced a draft or an answer for this message.
create function schedule_approved_bug_update() returns trigger language plpgsql as $$
begin
  update email_messages m set update_due_at=now()+interval '30 minutes'
  from tasks p
  where p.id=new.parent_id and p.labels @> '{bug}' and p.priority<>1
    and p.status not in ('done','cancelled')
    and m.task_id=p.id and m.message_id=p.external_ref->>'message_id' and m.trusted
    and m.update_due_at is null
    and not exists (select from email_drafts d where d.task_id=p.id
      and (d.status='draft' or (d.in_reply_to=m.message_id and d.status='sent')));
  return new;
end $$;
create trigger schedule_approved_bug_update after update of status on tasks
  for each row when (old.support_approval_required and not new.support_approval_required and new.status='ready')
  execute function schedule_approved_bug_update();
