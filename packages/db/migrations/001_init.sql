-- Private Forge initial schema

create table users (
  id text primary key,
  username text not null unique,
  display_name text not null,
  password_hash text not null,
  role text not null check (role in ('admin', 'member')) default 'member',
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table sessions (
  id text primary key,
  user_id text not null references users(id) on delete cascade,
  csrf_token text not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index idx_sessions_user on sessions(user_id);

create table api_keys (
  id text primary key,
  user_id text not null references users(id) on delete cascade,
  name text not null,
  key_hash text not null unique,
  scopes text[] not null default '{}',
  last_used_at timestamptz,
  created_at timestamptz not null default now()
);

create table llm_endpoints (
  id text primary key,
  name text not null,
  kind text not null check (kind in ('llamacpp', 'strata', 'ninfer', 'ollama', 'openai')) default 'llamacpp',
  base_url text not null,
  api_key_enc text,
  model_id text,
  max_concurrency integer,
  detected_slots integer not null default 1,
  detected_ctx integer not null default 32768,
  supports_tools boolean not null default true,
  supports_reasoning boolean not null default false,
  is_default boolean not null default false,
  enabled boolean not null default true,
  last_status text not null default 'unknown',
  last_checked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table projects (
  id text primary key,
  code_prefix text not null unique,
  next_seq integer not null default 1,
  name text not null,
  description text not null default '',
  working_dir text not null,
  remote_url text,
  main_branch text not null default 'main',
  feature_prefix text not null default 'feature-',
  merge_policy jsonb not null default '{"target":"local","strategy":"merge","approval":"human","deleteBranch":true}'::jsonb,
  doc_source_type text not null check (doc_source_type in ('folder', 'hive')),
  docs_folder text,
  hive_config jsonb,
  hive_key_enc text,
  llm_endpoint_id text references llm_endpoints(id) on delete set null,
  archived boolean not null default false,
  created_by text references users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint chk_project_doc_xor check (
    (doc_source_type = 'folder' and docs_folder is not null and length(trim(docs_folder)) > 0 and hive_config is null)
    or
    (doc_source_type = 'hive' and hive_config is not null and docs_folder is null)
  )
);

create table project_members (
  project_id text not null references projects(id) on delete cascade,
  user_id text not null references users(id) on delete cascade,
  role text not null check (role in ('owner', 'maintainer', 'contributor', 'viewer')),
  created_at timestamptz not null default now(),
  primary key (project_id, user_id)
);
create index idx_project_members_user on project_members(user_id);

-- Global glossary has project_id IS NULL; project glossary has project_id set
create table glossary_terms (
  id text primary key,
  project_id text references projects(id) on delete cascade,
  term text not null,
  definition text not null,
  aliases text[] not null default '{}',
  updated_by text references users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index idx_glossary_project on glossary_terms(project_id);

create table adrs (
  id text primary key,
  project_id text not null references projects(id) on delete cascade,
  number integer not null,
  title text not null,
  status text not null check (status in ('proposed', 'accepted', 'deprecated', 'superseded')) default 'proposed',
  context_md text not null default '',
  decision_md text not null default '',
  consequences_md text not null default '',
  superseded_by text references adrs(id) on delete set null,
  created_by text references users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (project_id, number)
);
create index idx_adrs_project on adrs(project_id);

create table tasks (
  id text primary key,
  project_id text not null references projects(id) on delete cascade,
  parent_id text references tasks(id) on delete cascade,
  code text not null,
  title text not null,
  status text not null check (status in ('new', 'todo', 'in_progress', 'review', 'completed', 'retro', 'done', 'cancelled')) default 'new',
  paused boolean not null default false,
  priority text not null check (priority in ('urgent', 'high', 'medium', 'low')) default 'medium',
  labels text[] not null default '{}',
  base_branch text,
  feature_branch text,
  worktree_path text,
  extra_files text[] not null default '{}',
  todo_md text not null default '',
  spec_md text not null default '',
  acceptance_criteria jsonb not null default '[]'::jsonb,
  blocked_by text[] not null default '{}',
  wizard_step integer not null default 1,
  review_feedback text,
  merge_status text not null default 'pending',
  merge_result jsonb,
  board_order integer not null default 0,
  attempt integer not null default 0,
  created_by text references users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (project_id, code)
);
create index idx_tasks_project on tasks(project_id);
create index idx_tasks_parent on tasks(parent_id);
create index idx_tasks_status on tasks(status);

create table task_chats (
  id text primary key,
  task_id text not null references tasks(id) on delete cascade,
  phase text not null default 'grill',
  role text not null check (role in ('system', 'user', 'assistant')),
  content text not null,
  reasoning text,
  created_at timestamptz not null default now()
);
create index idx_task_chats_task on task_chats(task_id, created_at);

create table task_events (
  id text primary key,
  task_id text not null references tasks(id) on delete cascade,
  project_id text not null references projects(id) on delete cascade,
  event_type text not null,
  from_status text,
  to_status text,
  actor text not null default 'system',
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index idx_task_events_task on task_events(task_id, created_at);

create table retrospectives (
  id text primary key,
  project_id text not null references projects(id) on delete cascade,
  task_id text references tasks(id) on delete set null,
  title text not null,
  summary text not null default '',
  findings jsonb not null default '[]'::jsonb,
  markdown text not null default '',
  created_by text references users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index idx_retros_project on retrospectives(project_id, created_at desc);

create table runs (
  id text primary key,
  project_id text not null references projects(id) on delete cascade,
  task_id text not null references tasks(id) on delete cascade,
  subtask_id text references tasks(id) on delete set null,
  stage text not null,
  status text not null check (status in ('running', 'paused', 'completed', 'failed', 'cancelled')) default 'running',
  step_index integer not null default 0,
  transcript_path text,
  error text,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  updated_at timestamptz not null default now()
);
create index idx_runs_task on runs(task_id, started_at desc);
create index idx_runs_status on runs(status);

create table run_checkpoints (
  id text primary key,
  run_id text not null references runs(id) on delete cascade,
  step_index integer not null,
  kind text not null,
  tool_name text,
  replay_safe boolean not null default false,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index idx_run_checkpoints_run on run_checkpoints(run_id, step_index);

create table llm_calls (
  id text primary key,
  endpoint_id text references llm_endpoints(id) on delete set null,
  project_id text references projects(id) on delete set null,
  task_id text references tasks(id) on delete set null,
  run_id text references runs(id) on delete set null,
  purpose text not null,
  model text not null,
  priority integer not null default 1,
  wait_ms integer not null default 0,
  duration_ms integer not null default 0,
  prompt_tokens integer not null default 0,
  completion_tokens integer not null default 0,
  tokens_per_sec real not null default 0,
  status text not null default 'ok',
  error text,
  created_at timestamptz not null default now()
);
create index idx_llm_calls_created on llm_calls(created_at desc);

create table metric_samples (
  id text primary key,
  ts timestamptz not null default now(),
  category text not null,
  data jsonb not null
);
create index idx_metric_samples_cat_ts on metric_samples(category, ts desc);
