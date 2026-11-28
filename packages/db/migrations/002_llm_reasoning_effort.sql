-- Add configurable reasoning_effort (default 'medium') to llm_endpoints
alter table llm_endpoints
  add column if not exists reasoning_effort text not null default 'medium'
  check (reasoning_effort in ('low', 'medium', 'xhigh'));
