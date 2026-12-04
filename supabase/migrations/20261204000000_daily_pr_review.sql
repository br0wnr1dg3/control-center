-- pr_review = 'daily': an agent opens its PR and finishes; nobody reviews it straight away. On weekday
-- evenings the runner queues one agent task per team (label pr-review-batch) that reviews every open PR
-- the team's agents opened and merges those that pass into the base branch, holding the rest for the owner.
alter table projects drop constraint projects_pr_review_check;
alter table projects add constraint projects_pr_review_check check (pr_review in ('owner', 'agent', 'daily'));

-- One batch per team per day, however many runners see 6pm: the second insert fails and is ignored.
create unique index tasks_pr_review_batch_idx on tasks (team_id, scheduled_on)
  where labels @> '{pr-review-batch}';
