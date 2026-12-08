-- The evening PR report: once the evening review (pr_review = 'daily') has had its turn, the runner
-- writes down what was merged since the last report and what is still open in the team's repos. The
-- Worker announces it in Slack and serves it as a page (/prs/<team>/<token>) where the owner can say
-- "merge it" for an open PR; that queues a pr-review task, which the runner starts (mcp/src/pr-report.ts).
--
-- The runner is the one that can ask GitHub, so the report is its snapshot; the Worker only reads it.
-- items: [{repo, number, url, title, base, state: 'merged' | 'open', draft, checks, opened_at, merged_at,
--          task (the CC task that linked it, or null), local (the repo's folder on the runner, or null),
--          mergeable (it may be merged from the page: not into the default branch, and checked out)}]

create table pr_reports (
  id         bigint generated always as identity primary key,
  team_id    bigint not null references teams(id) on delete cascade,
  day        date not null,
  token      text not null unique default replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),  -- the secret in the link
  items      jsonb not null default '[]',
  notes      text,          -- what the evening review said when it finished, if it ran
  slack_at   timestamptz,   -- when the Worker took it to announce
  created_at timestamptz not null default now(),
  unique (team_id, day)     -- one a day, however many runners see the evening
);

alter table pr_reports enable row level security;

-- Claimed before sending, as notifications are: two runs of the cron can't both post one.
create function claim_pr_reports(p_limit int default 5)
returns table (id bigint, day date, token text, items jsonb, team_key text, team_name text)
language sql as $$
  with claimed as (
    update pr_reports r set slack_at = now()
    where r.id in (
      select c.id from pr_reports c where c.slack_at is null order by c.id limit p_limit for update skip locked
    )
    returning r.id, r.day, r.token, r.items, r.team_id
  )
  select c.id, c.day, c.token, c.items, tm.key, tm.name
  from claimed c join teams tm on tm.id = c.team_id
  order by c.id
$$;

revoke all on function claim_pr_reports(int) from public, anon, authenticated;
grant execute on function claim_pr_reports(int) to service_role;
