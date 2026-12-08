-- The evening PR review and report look at every repo a team has. A team can narrow that to the repos
-- it names here (as repos.name); empty means all of them.
alter table teams add column pr_repos text[] not null default '{}';
