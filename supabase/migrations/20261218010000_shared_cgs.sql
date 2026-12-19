-- Display choices persist independently of code and email approvals.
alter table support_tickets drop constraint support_tickets_reviewer_state_check;
alter table support_tickets add constraint support_tickets_reviewer_state_check check
 (reviewer_state in ('New','Needs review','In progress','Testing','Investigating','On hold','Waiting on client','Resolved','No action'));

create or replace function apply_cgs_review(p_task bigint, p_issue uuid, p_state text, p_at timestamptz,
                                 p_actor text, p_message text) returns text language plpgsql as $$
declare
  t tasks%rowtype;
  s support_tickets%rowtype;
begin
  if p_state is null or p_state not in ('New','Needs review','In progress','Testing','Investigating','On hold','Waiting on client','Resolved','No action')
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


-- Private review notes and AI input. AI output is advisory only.
create table cgs_cases (
 task_id bigint primary key references support_tickets(task_id) on delete cascade,
 message_id text not null, facts jsonb not null default '{}', brief jsonb,
 checked_at timestamptz, request_at timestamptz default now()
);
create table cgs_questions (
 reply uuid primary key, root uuid not null references cgs_discussions on delete cascade,
 question text not null, history jsonb, answer jsonb, created_at timestamptz default now()
);
create table cgs_engineering_reviews (
 reply uuid primary key, root uuid not null references cgs_discussions on delete cascade,
 work bigint not null references tasks on delete cascade, approver text not null,
 decision text not null, created_at timestamptz default now()
);
create table cgs_briefings (
 team_id bigint references teams on delete cascade, day date, slot integer, sent_at timestamptz,
 primary key(team_id,day,slot)
);
alter table cgs_cases enable row level security;
revoke all on cgs_cases from public,anon,authenticated;
grant select,insert,update on cgs_cases to service_role;
alter table cgs_questions enable row level security;
revoke all on cgs_questions from public,anon,authenticated;
grant select,insert,update on cgs_questions to service_role;
alter table cgs_engineering_reviews enable row level security;
revoke all on cgs_engineering_reviews from public,anon,authenticated;
grant select,insert,update on cgs_engineering_reviews to service_role;
alter table cgs_briefings enable row level security;
revoke all on cgs_briefings from public,anon,authenticated;
grant select,insert,update on cgs_briefings to service_role;

-- No general CLI or agent override. The guard checks the audit record in the same transaction.
create or replace function guard_support_engineering() returns trigger language plpgsql as $$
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
        or (coalesce(current_setting('request.method',true),'') <> 'PATCH' and not exists (
          select from cgs_engineering_reviews a where a.work=old.id and a.decision='approve'
          and a.reply::text=current_setting('cgs.review_reply',true) and a.created_at=now()))
        or coalesce(nullif(current_setting('request.headers',true),'')::jsonb->>'x-cc-client','')='mcp'
        or pg_trigger_depth()>1 or old.external_ref->>'pending'='true' then
        raise exception 'This support change needs a separate approval in Control Center after the Linear ticket opens.';
      end if;
      new.support_approval_required := false;
    end if;
  end if;
  return new;
end $$;

create function decide_cgs_work(p_root uuid,p_issue uuid,p_reply uuid,p_at timestamptz,p_email text,
 p_work bigint,p_ticket text,p_version timestamptz,p_decision text)
returns text language plpgsql as $$
declare d cgs_discussions%rowtype; previous text;
begin
 select * into d from cgs_discussions where root=p_root for update;
 select decision into previous from cgs_engineering_reviews where reply=p_reply and root=p_root and work=p_work;
 if found then return previous; end if;
 if d.root is null or p_at is null or p_at<=greatest(d.opened_at,d.decided_at,now()-interval '24 hours')
 or p_at>now()+interval '1 minute' or p_decision not in ('approve','decline') then return 'stale'; end if;
 perform 1 from support_tickets s join tasks t on t.id=s.task_id
 join teams tm on tm.id=t.team_id join support_inboxes i on i.team_id=t.team_id and i.inbox_id=t.external_ref->>'inbox_id'
 join tasks w on w.parent_id=t.id and w.team_id=t.team_id
 join support_sender_review v on v.task_id=t.id
 where s.task_id=d.task_id and s.linear_id=p_issue and i.linear_team='CGS'
 and s.reviewer_since<p_at and s.state not in ('Resolved','No action','On hold','Waiting on client','Waiting on customer')
 and coalesce(s.reviewer_state,'') not in ('Resolved','No action','On hold','Waiting on client')
 and t.external_ref->>'message_id'=d.message_id and t.status='ready' and t.kind='human'
 and v.sender_verified and not v.blocked_draft
 and exists(select from unnest(tm.linear_approvers) x where lower(trim(x))=lower(trim(p_email)))
 and w.id=p_work and w.kind='agent' and w.status='new' and w.support_approval_required
 and w.updated_at=p_version and w.updated_at<p_at and w.external_ref->>'id'=p_ticket and p_ticket ~ '^CGC-[0-9]+$'
 and w.external_ref->>'source'='linear' and w.external_ref->>'pending' is null
 and not exists(select from email_messages n where n.thread_id=t.external_ref->>'id'
  and n.inbox_id=i.inbox_id and n.message_id<>d.message_id and n.created_at>d.opened_at)
 for update of t,s,w;
 if not found then return 'blocked'; end if;
 insert into cgs_engineering_reviews(reply,root,work,approver,decision) values(p_reply,p_root,p_work,p_email,p_decision);
 perform set_config('cgs.review_reply',p_reply::text,true);
 update tasks set status=case when p_decision='approve' then 'ready'::task_status else 'cancelled'::task_status end where id=p_work;
 insert into task_events(task_id,kind,actor,body) values(p_work,'status','runner','Linear review for '||p_ticket||' · '||p_decision||' · '||p_email);
 return p_decision;
end $$;
revoke all on function decide_cgs_work(uuid,uuid,uuid,timestamptz,text,bigint,text,timestamptz,text) from public,anon,authenticated;
grant execute on function decide_cgs_work(uuid,uuid,uuid,timestamptz,text,bigint,text,timestamptz,text) to service_role;
create or replace function claim_cgs_proposal(p_root uuid,p_issue uuid,p_prompt uuid,p_reply uuid,p_at timestamptz,p_email text,p_plan jsonb)
returns boolean language plpgsql as $$
declare
  d cgs_discussions%rowtype;
begin
  select * into d from cgs_discussions where root=p_root for update;
  if not found or p_reply is null or p_at is null or p_at>now()+interval '1 minute' then return false; end if;
  perform 1 from support_tickets s join tasks t on t.id=s.task_id
    join support_inboxes i on i.inbox_id=t.external_ref->>'inbox_id' and i.team_id=t.team_id
    join teams tm on tm.id=i.team_id
    join support_sender_review v on v.task_id=t.id
    where s.task_id=d.task_id and s.linear_id=p_issue and i.linear_team='CGS'
      and exists(select from unnest(tm.linear_approvers) x where lower(trim(x))=lower(trim(p_email)))
      and t.external_ref->>'message_id'=d.message_id and s.state in ('Needs decision','Needs review')
      and s.reviewer_state is null and t.kind='human' and t.status='ready'
      and v.sender_verified and not v.blocked_draft
      and not exists(select from email_messages em where em.inbox_id=i.inbox_id and em.thread_id=t.external_ref->>'id'
        and em.trusted and em.created_at>d.opened_at and em.message_id<>d.message_id)
      and s.reviewer_since < d.opened_at
    for update of t,s;
  if not found then return false; end if;
  update cgs_proposals p set approval_id=p_reply,approved_by=p_email,claimed_at=now()
    where root=p_root and prompt_id=p_prompt and approval_id is null and plan=p_plan
      and prompted_at=d.opened_at and prompted_at>now()-interval '24 hours'
      and p_at>prompted_at and (d.decided_at is null or d.decided_at<prompted_at)
      and exists(select from tasks w where w.id=p.work_id and w.parent_id=d.task_id and w.kind='human'
        and w.status='ready' and md5(w.description)=p.plan->>'source');
  if not found then return false; end if;
  update cgs_discussions set opened_at=p_at where root=p_root;
  return true;
end $$;
