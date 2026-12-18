-- One review per request. The Worker can inspect drafts but never send them.
create table cgs_mail (
 id uuid primary key default gen_random_uuid(),
 root uuid not null references cgs_discussions on delete cascade,
 request_at timestamptz not null,
 request_id uuid unique,
 draft_id bigint references email_drafts on delete cascade,
 replacement text,
 snapshot jsonb,
 checked_at timestamptz,
 refresh boolean not null default true,
 problem text,
 prompt_id uuid unique,
 prompted_at timestamptz,
 approval_id uuid unique,
 approved_by text,
 claimed_at timestamptz,
 result text,
 reported boolean not null default false,
 unique(root,request_at)
);
create unique index cgs_mail_once on cgs_mail(draft_id) where claimed_at is not null;
alter table cgs_mail enable row level security;
revoke all on cgs_mail from public,anon,authenticated;
grant select,insert,update on cgs_mail to service_role;

create function request_cgs_mail(p_root uuid,p_issue uuid,p_reply uuid,p_at timestamptz,p_email text,p_detail text)
returns text language plpgsql as $$
declare outcome text;
begin
 outcome:=apply_cgs_comment(p_root,p_issue,p_reply,p_at,p_email,'Investigating',
  'Prepare a NEW draft_reply for human approval. Check the conversation, sent mail and completed work first. Never send. If already answered or unverified explain why instead. '||case when exists(select from cgs_proposals p where p.root=p_root and p.outcome='verified')
    then 'The five webinar links were updated and read back in production. Playback remains a separate check. ' else '' end
  ||'Reviewer request: '||left(p_detail,1500));
 if outcome='applied' then
   insert into cgs_mail(root,request_at,request_id) values(p_root,p_at,p_reply);
 end if;
 return outcome;
end $$;
revoke all on function request_cgs_mail(uuid,uuid,uuid,timestamptz,text,text) from public,anon,authenticated;
grant execute on function request_cgs_mail(uuid,uuid,uuid,timestamptz,text,text) to service_role;

create function claim_cgs_mail(p_id uuid,p_issue uuid,p_prompt uuid,p_reply uuid,p_at timestamptz,p_email text,p_snapshot jsonb)
returns boolean language plpgsql as $$
declare d cgs_discussions%rowtype; m cgs_mail%rowtype;
begin
 select * into d from cgs_discussions where root=(select root from cgs_mail where id=p_id) for update;
 if not found or p_reply is null or p_at is null or p_at>now() then return false; end if;
 select * into m from cgs_mail where id=p_id and prompt_id=p_prompt and snapshot=p_snapshot
   and not reported and not refresh and problem is null and claimed_at is null
   and prompted_at=d.opened_at and prompted_at>now()-interval '24 hours'
   and p_at>prompted_at and checked_at>p_at and checked_at>now()-interval '3 minutes'
   and coalesce(d.decided_at,'-infinity')<=request_at for update;
 if not found then return false; end if;
 perform 1 from tasks t join support_tickets s on s.task_id=t.id
   join support_inboxes i on i.inbox_id=t.external_ref->>'inbox_id' and i.team_id=t.team_id
   join teams tm on tm.id=t.team_id
   join email_drafts e on e.task_id=t.id and e.id=m.draft_id
   join email_messages a on a.task_id=t.id and a.message_id=d.message_id and a.inbox_id=i.inbox_id
   where t.id=d.task_id and s.linear_id=p_issue and i.linear_team='CGS' and i.named_senders_only
   and exists(select from unnest(tm.linear_approvers) x where lower(trim(x))=lower(trim(p_email)))
   and s.reviewer_state is null and s.reviewer_since<=m.request_at
   and s.state not in ('On hold','Waiting on client','Resolved','No action','Investigating')
   and t.kind='human' and t.status='ready' and t.external_ref->>'message_id'=d.message_id
   and e.status='draft' and e.in_reply_to=d.message_id and e.thread_id=t.external_ref->>'id'
   and e.inbox_id=i.inbox_id and e.inbox_id=p_snapshot->>'inbox' and e.body=p_snapshot->>'body'
   and e.agentmail_draft_id=p_snapshot->>'draft' and a.trusted
   and lower(a.from_address)=any(i.allowed_senders) and lower(a.from_address)=p_snapshot->>'recipient'
   and not exists(select from email_messages n where n.thread_id=e.thread_id and n.inbox_id=e.inbox_id and n.created_at>a.created_at)
   and not exists(select from email_drafts x where x.task_id=t.id and x.status='sent' and x.sent_at>m.request_at)
   and not exists(select from cgs_mail x where x.root=d.root and x.request_at>m.request_at)
   for update of t,s,e;
 if not found then return false; end if;
 update cgs_mail set approval_id=p_reply,approved_by=p_email,claimed_at=now() where id=p_id;
 update cgs_discussions set opened_at=p_at where root=d.root;
 return true;
exception when unique_violation then return false;
end $$;
revoke all on function claim_cgs_mail(uuid,uuid,uuid,uuid,timestamptz,text,jsonb) from public,anon,authenticated;
grant execute on function claim_cgs_mail(uuid,uuid,uuid,uuid,timestamptz,text,jsonb) to service_role;
