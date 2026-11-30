-- Task type: drives which skill chain the wizard and pipeline run (bug -> diagnosing-bugs)
alter table tasks
  add column if not exists type text not null default 'feature'
  check (type in ('feature', 'bug', 'refactor', 'chore'));
