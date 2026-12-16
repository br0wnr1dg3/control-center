-- Old decisions and draft targets can predate a named-sender policy. Check the current
-- message and any outstanding draft independently. Never infer trust from an address alone.
create view support_sender_review as
select t.id as task_id,
  coalesce(m.trusted and lower(m.from_address) = any(a.addresses),false) as sender_verified,
  (d.id is not null and not coalesce(dm.trusted and lower(dm.from_address) = any(a.addresses),false)) as blocked_draft
from support_inboxes i
join tasks t on t.team_id=i.team_id and t.external_ref->>'inbox_id'=i.inbox_id and t.external_ref->>'source'='email'
cross join lateral (select array(select lower(trim(addr)) from unnest(i.allowed_senders) addr) as addresses) a
left join email_messages m on m.message_id=t.external_ref->>'message_id' and m.inbox_id=i.inbox_id and m.task_id=t.id
left join email_drafts d on d.task_id=t.id and d.status='draft'
left join email_messages dm on dm.message_id=d.in_reply_to and dm.inbox_id=i.inbox_id and dm.task_id=t.id
where i.named_senders_only;
revoke all on support_sender_review from public,anon,authenticated;
grant select on support_sender_review to service_role;

-- Keep the latest pass visible even when the Mac can't update Linear.
alter table support_inboxes add column desk_sync jsonb;
