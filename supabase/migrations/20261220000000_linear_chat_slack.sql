create or replace function claim_slack_notifications(p_limit int default 20)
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
  -- Consume chat notifications even when muted so they cannot block later alerts.
  -- The Linear outbox and the owner's unread inbox are independent of Slack.
  where not (
    linear_reported(t)
    and (c.kind = 'question' or (c.kind = 'handoff' and t.status <> 'new'
         and d.task_id is null and s.token is null))
    and c.body not like 'Support action · Urgent%'
  )
  order by c.id
$$;
