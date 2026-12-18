-- Only an operator can provision a fixed plan. No payload comes from Linear.
create table cgs_proposals (
  root uuid primary key references cgs_discussions on delete cascade,
  work_id bigint not null references tasks on delete cascade,
  plan jsonb not null,
  request_id uuid,
  prompt_id uuid,
  prompted_at timestamptz,
  approval_id uuid unique,
  approved_by text,
  claimed_at timestamptz,
  outcome text check(outcome in ('verified','uncertain')),
  reported boolean not null default false
);
alter table cgs_proposals enable row level security;
revoke all on cgs_proposals from public,anon,authenticated;
grant select,insert,update on cgs_proposals to service_role;

create function claim_cgs_proposal(p_root uuid,p_issue uuid,p_prompt uuid,p_reply uuid,p_at timestamptz,p_email text,p_plan jsonb)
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
      and t.external_ref->>'message_id'=d.message_id and s.state='Needs decision'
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
revoke all on function claim_cgs_proposal(uuid,uuid,uuid,uuid,timestamptz,text,jsonb) from public,anon,authenticated;
grant execute on function claim_cgs_proposal(uuid,uuid,uuid,uuid,timestamptz,text,jsonb) to service_role;

-- Do not re-interpret old conversational questions as new investigations.
alter table cgs_discussions add column conversational_since timestamptz not null default now();

-- The five URLs and the related work item are fixed at provisioning time.
create function protect_cgs_plan() returns trigger language plpgsql as $$
begin
  if (new.root,new.work_id,new.plan) is distinct from (old.root,old.work_id,old.plan)
    or (old.approval_id is not null and (new.approval_id,new.approved_by,new.claimed_at)
      is distinct from (old.approval_id,old.approved_by,old.claimed_at))
  then raise exception 'A provisioned plan and its approval are immutable'; end if;
  return new;
end $$;
create trigger protect_cgs_plan before update on cgs_proposals
  for each row execute function protect_cgs_plan();
