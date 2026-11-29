-- Support inboxes: a client emails an AgentMail inbox and each thread becomes one agent task. The
-- message is classified (bug / question / other), an agent investigates and writes a reply as a
-- draft, and a person reviews and sends it from the inbox in AgentMail. Nothing here sends email:
-- email_drafts records what was drafted and whether it went.
--
-- A thread is a task with external_ref {source: 'email', id: <thread id>, inbox_id, message_id},
-- so the existing unique index keeps it to one task per thread and the runner already tells the
-- agent the words are someone else's. message_id is the latest message from the requester: the one
-- a reply answers.

create table support_inboxes (
  inbox_id        text primary key,            -- AgentMail inbox id (its address)
  team_id         bigint not null references teams(id) on delete cascade,
  project         text,                        -- project new threads go in
  -- Who may start an agent by writing in. Anyone else's mail is kept as a New task for a person.
  allowed_domains text[] not null default '{}',
  allowed_senders text[] not null default '{}',
  auto_start      boolean not null default true,  -- false: every thread waits in New for approval
  created_at      timestamptz not null default now()
);

-- Every message received, once: what it was judged to be and which task it joined.
create table email_messages (
  message_id     text primary key,
  inbox_id       text not null,
  thread_id      text not null,
  task_id        bigint references tasks(id) on delete set null,
  from_address   text not null,
  from_name      text,
  subject        text,
  trusted        boolean not null,
  classification jsonb,                        -- {category, probabilities, urgent, needs_reply, repo, ...} or null
  received_at    timestamptz not null,
  created_at     timestamptz not null default now()
);

create index email_messages_thread_idx on email_messages (inbox_id, thread_id, received_at);

-- A reply written by an agent, waiting for a person. One live draft per task: a new one supersedes it.
create table email_drafts (
  id              bigint generated always as identity primary key,
  task_id         bigint not null references tasks(id) on delete cascade,
  inbox_id        text not null,
  thread_id       text not null,
  in_reply_to     text not null,               -- the message this answers
  agentmail_draft_id text,                     -- the same draft in the inbox, where a person sends it
  body            text not null check (length(body) between 1 and 50000),
  status          text not null default 'draft' check (status in ('draft', 'superseded', 'sent', 'discarded')),
  created_at      timestamptz not null default now(),
  sent_at         timestamptz,
  sent_by         text,
  sent_message_id text
);

create unique index email_drafts_live_idx on email_drafts (task_id) where status = 'draft';

-- A requester's follow-up email is an external comment the agent has to see, unlike the notes other
-- apps leave (a Linear status line, say), which are for people. for_agent marks the ones the runner
-- types into the session.
alter table task_comments add column for_agent boolean not null default false;

alter table support_inboxes enable row level security;
alter table email_messages enable row level security;
alter table email_drafts enable row level security;
alter publication supabase_realtime add table email_drafts;
