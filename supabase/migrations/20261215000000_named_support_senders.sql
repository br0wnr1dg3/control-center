-- Opt in per inbox after the named addresses are verified.
alter table support_inboxes add column named_senders_only boolean not null default false;
