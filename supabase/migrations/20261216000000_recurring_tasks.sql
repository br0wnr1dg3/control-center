-- Recurring tasks: a stored task with a weekly schedule. The Worker's cron calls spawn_recurring_tasks()
-- every minute, which makes a normal ready task for each occurrence that has come round, once.
--
-- One narrow exception to "nothing an agent can call sends email": a template the owner flags in the
-- app (may_send_email, with an inbox and recipients) lets the tasks made from it send through AgentMail,
-- from that inbox to those recipients only, with the runner's cc-send-email. Only the app may set those
-- fields, and a task only counts as made from a template if spawn_recurring_tasks made it.

create table recurring_tasks (
  id            bigint generated always as identity primary key,
  title         text not null check (length(title) between 1 and 500),
  description   text,
  team_id       bigint references teams(id) on delete cascade,
  project       text,
  repo          text,
  kind          task_kind not null default 'agent',
  labels        text[] not null default '{}',
  priority      smallint not null default 0 check (priority between 0 and 4),
  -- Weekly: ISO weekday (1 Monday … 7 Sunday) at a local time in time_zone.
  weekday       smallint not null check (weekday between 1 and 7),
  at_time       time not null,
  time_zone     text not null default 'America/Los_Angeles',
  active        boolean not null default true,
  -- Occurrences before this aren't made: a new template doesn't make last week's task, and a resumed one
  -- doesn't catch up on what it missed while paused.
  active_since  timestamptz not null default now(),
  last_occurrence date,          -- the latest occurrence claimed (its task may since have been deleted)
  last_task_id  bigint references tasks(id) on delete set null,
  -- The email exception. Set only from the app (guard_recurring_email).
  may_send_email boolean not null default false,
  email_from    text,            -- the AgentMail inbox it may send from
  email_to      text[] not null default '{}',  -- the only addresses it may send to
  source        text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  check (not may_send_email or (email_from is not null and cardinality(email_to) > 0))
);
create index recurring_tasks_team_idx on recurring_tasks (team_id);
create trigger recurring_tasks_touch before update on recurring_tasks for each row execute function touch_updated_at();
alter table recurring_tasks enable row level security;

alter table tasks add column recurring_task_id bigint references recurring_tasks(id) on delete set null;
alter table tasks add column occurrence date;
-- One task per template per occurrence, whatever runs the cron and however often.
create unique index tasks_recurring_occurrence_idx on tasks (recurring_task_id, occurrence) where recurring_task_id is not null;

-- The Mac app marks its requests x-cc-client: app. SQL run directly (not through PostgREST) is the owner
-- at a console. Everything else (the MCP tools, the runner, an agent's own requests) is not the owner.
-- Like every check of the service key's caller, this is a boundary of code, not of credentials.
create function owner_request() returns boolean language sql stable as $$
  select coalesce(current_setting('request.method', true), '') = ''
      or coalesce(nullif(current_setting('request.headers', true), '')::jsonb->>'x-cc-client', '') = 'app';
$$;

create function guard_recurring_task() returns trigger language plpgsql as $$
begin
  perform now() at time zone new.time_zone;  -- an unknown zone raises here
  new.email_from := nullif(lower(trim(new.email_from)), '');
  new.email_to := coalesce((select array_agg(distinct lower(trim(a)) order by lower(trim(a))) from unnest(new.email_to) a where trim(a) <> ''), '{}');
  if tg_op = 'INSERT' then
    if (new.may_send_email or new.email_from is not null or new.email_to <> '{}') and not owner_request() then
      raise exception 'Only the owner can let a recurring task send email: set it in the Control Center app.';
    end if;
    return new;
  end if;
  if (new.may_send_email, new.email_from, new.email_to) is distinct from (old.may_send_email, old.email_from, old.email_to)
     and not owner_request() then
    raise exception 'Only the owner can change a recurring task''s email settings: use the Control Center app.';
  end if;
  -- A template that may send email is the owner's to change, apart from pausing and resuming: what it asks
  -- an agent to do is what gets sent.
  if old.may_send_email and not owner_request()
     and (new.title, new.description, new.team_id, new.project, new.repo, new.kind, new.labels, new.priority,
          new.weekday, new.at_time, new.time_zone)
         is distinct from
         (old.title, old.description, old.team_id, old.project, old.repo, old.kind, old.labels, old.priority,
          old.weekday, old.at_time, old.time_zone) then
    raise exception 'This recurring task may send email, so only the owner can change it: use the Control Center app.';
  end if;
  if new.active and not old.active then new.active_since := now(); end if;
  return new;
end $$;
create trigger guard_recurring_task before insert or update on recurring_tasks
  for each row execute function guard_recurring_task();

-- Only spawn_recurring_tasks links a task to a template, so a task can't borrow a template's permission
-- to send email. Clearing the link (a deleted template) is fine.
create function guard_task_recurrence() returns trigger language plpgsql as $$
begin
  if new.recurring_task_id is not null
     and (tg_op = 'INSERT' or (new.recurring_task_id, new.occurrence) is distinct from (old.recurring_task_id, old.occurrence))
     and coalesce(current_setting('cc.spawning_recurring', true), '') <> 'on' then
    raise exception 'Only the recurring schedule links a task to a recurring task.';
  end if;
  return new;
end $$;
create trigger guard_task_recurrence before insert or update of recurring_task_id, occurrence on tasks
  for each row execute function guard_task_recurrence();

-- The latest occurrence at or before p_now, as the local date it falls on.
create function recurring_occurrence(r recurring_tasks, p_now timestamptz) returns date language sql stable as $$
  with l as (select (p_now at time zone r.time_zone) as t)
  select d - case when d = l.t::date and l.t::time < r.at_time then 7 else 0 end
  from l, lateral (select l.t::date - ((extract(isodow from l.t)::int - r.weekday + 7) % 7) as d) x;
$$;

-- The next occurrence after p_now, for showing.
create function recurring_next(r recurring_tasks, p_now timestamptz default now()) returns timestamptz language sql stable as $$
  select ((recurring_occurrence(r, p_now) + 7) + r.at_time) at time zone r.time_zone;
$$;

create function recurring_fill(text_in text, p_day date) returns text language sql immutable as $$
  select replace(replace(text_in, '{{week_start}}', (p_day - (extract(isodow from p_day)::int - 1))::text), '{{date}}', p_day::text);
$$;

-- Make the task for every active template whose latest occurrence has come round and isn't made yet.
-- Claiming the occurrence on the template row first means two runs at once make one task: the second
-- waits on the row lock and then finds it claimed. A run that comes late still makes the latest one.
create function spawn_recurring_tasks(p_now timestamptz default now())
returns table (recurring_task_id bigint, task_id bigint, occurrence date)
language plpgsql as $$
#variable_conflict use_column
declare
  r recurring_tasks;
  d date;
  t bigint;
begin
  perform set_config('cc.spawning_recurring', 'on', true);
  for r in select * from recurring_tasks where active order by id loop
    d := recurring_occurrence(r, p_now);
    continue when (d + r.at_time) at time zone r.time_zone < r.active_since;
    continue when r.last_occurrence >= d;
    update recurring_tasks set last_occurrence = d
      where id = r.id and active and (last_occurrence is null or last_occurrence < d);
    continue when not found;
    insert into tasks (title, description, kind, status, team_id, project, repo, labels, priority,
                       scheduled_on, source, recurring_task_id, occurrence)
    values (left(recurring_fill(r.title, d), 500), recurring_fill(r.description, d), r.kind, 'ready', r.team_id,
            r.project, r.repo, r.labels, r.priority, d, 'recurring', r.id, d)
    on conflict (recurring_task_id, occurrence) where recurring_task_id is not null do nothing
    returning id into t;
    continue when t is null;
    update recurring_tasks set last_task_id = t where id = r.id;
    insert into task_events (task_id, kind, body, actor)
    values (t, 'status', format('Made by recurring task R-%s for %s', r.id, d), 'schedule');
    recurring_task_id := r.id; task_id := t; occurrence := d;
    return next;
  end loop;
  perform set_config('cc.spawning_recurring', 'off', true);
end $$;
revoke all on function spawn_recurring_tasks(timestamptz) from public, anon, authenticated;
grant execute on function spawn_recurring_tasks(timestamptz) to service_role;

-- What the tools and the app list.
create view recurring_overview with (security_invoker = true) as
  select r.id, r.title, r.description, r.team_id, tm.key as team_key, tm.name as team, r.project, r.repo, r.kind,
         r.labels, r.priority, r.weekday, to_char(r.at_time, 'HH24:MI') as at_time, r.time_zone, r.active,
         r.last_occurrence, r.last_task_id, case when r.active then recurring_next(r) end as next_at,
         r.may_send_email, r.email_from, r.email_to, r.created_at, r.updated_at
  from recurring_tasks r left join teams tm on tm.id = r.team_id;

-- Every email a recurring task sent, one per task. cc-send-email claims the row before it sends and fills
-- in the message id after, so two sends at once can't both go; a send that fails removes its claim.
create table email_sends (
  id            bigint generated always as identity primary key,
  task_id       bigint not null unique references tasks(id) on delete cascade,
  recurring_task_id bigint references recurring_tasks(id) on delete set null,
  inbox_id      text not null,
  recipients    text[] not null,
  subject       text not null,
  message_id    text,
  created_at    timestamptz not null default now(),
  sent_at       timestamptz
);
alter table email_sends enable row level security;

create function log_email_send() returns trigger language plpgsql as $$
begin
  if new.message_id is not null and old.message_id is null then
    insert into task_events (task_id, kind, body, actor)
    values (new.task_id, 'note',
            format('Email sent from %s to %s, subject "%s" (AgentMail message %s)',
                   new.inbox_id, array_to_string(new.recipients, ', '), new.subject, new.message_id),
            'cc-send-email');
  end if;
  return new;
end $$;
create trigger email_sends_log after update on email_sends for each row execute function log_email_send();
