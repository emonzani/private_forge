-- Add configurable max_tokens (default 8192) to llm_endpoints
alter table llm_endpoints
  add column if not exists max_tokens integer not null default 8192;
