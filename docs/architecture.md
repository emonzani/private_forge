# Architecture

This document describes how Private Forge is built, for contributors and for operators who want to understand what runs on their server. For day-to-day use, read the [user guide](guides/user.md).

## 1. Overview

Private Forge is a single Node.js process (TypeScript, run with `tsx`) that serves a REST API, a server-sent events stream, and a Svelte 5 web UI. It stores its state in PGlite (embedded PostgreSQL) or PostgreSQL, drives a local OpenAI-compatible LLM server, and works on git repositories on the same machine.

```
browser ──HTTP/SSE──▶ Fastify server ──▶ services (auth, projects, tasks, wizard, pipeline, knowledge)
                                           │            │                │
                                           ▼            ▼                ▼
                                    PGlite/Postgres   LLM queue ──▶ LLM server     git worktrees + OS sandbox
```

## 2. Packages

| Package | Role |
|---|---|
| `packages/shared` | Configuration (`.env`), logger, IDs, errors, crypto (`SecretBox` AES-256-GCM, scrypt password hashes), priority semaphore and mutex, Prometheus registry |
| `packages/db` | Driver for PGlite and PostgreSQL with one query interface, transactions, SQL migrations (`packages/db/migrations`) |
| `packages/llm` | Streaming chat client (OpenAI format, tool calls, `<think>` reasoning split), endpoint probing (`/props`, `/slots`), per-endpoint priority queue, call logging |
| `packages/core` | Domain services: auth and project roles, projects, tasks, wizard, pipeline, agent loop, git, sandbox, knowledge base, skills registry, HiveVault client |
| `packages/metrics` | Host and pipeline sampling for the dashboards |
| `packages/server` | Fastify app: routes, authentication and CSRF, rate limits, SSE, static web UI; process entry point |
| `packages/web` | Svelte 5 single-page app: Kanban, wizard, inspector, Trajectory, Dashboards, Knowledge, Settings; EN/IT i18n; design tokens |
| `skills/` | `SKILL.md` workflow prompts (installed separately, see the [installation guide](guides/installation.md), §5) |

## 3. Task pipeline

The pipeline is a scheduler that polls every 4 seconds for root tasks that are not paused and are in `todo`, `in_progress`, `review`, `completed`, or `retro`, and drives each one in its own async loop. Every transition is stored in the database, so the loop can stop at any point and resume after a restart.

```
new ─(user)─▶ todo ─▶ in_progress ─▶ review ─▶ completed ─▶ retro ─▶ done
                         ▲    │         │          │
                         └────┴── KO ───┘          └─ send back (human) ─▶ in_progress
```

| State | Work |
|---|---|
| `todo` | Create branch `<featurePrefix><code>` and a worktree under `DATA_DIR/worktrees/<project>` |
| `in_progress` | Pick the next subtask whose blockers are done. Run the implement agent (skill `implement` + `tdd`; `diagnosing-bugs` for bug tasks), then the two-axis review. Up to 3 implement/review rounds per subtask, then pause. A bug agent that cannot build a feedback loop pauses the task |
| `review` | Two-axis review of the whole branch. Failures become new subtasks and the task returns to `in_progress`; after 3 failed rounds since the last resume, the task pauses for a human |
| `completed` | Merge policy: human approval, or an LLM release gate that approves only on an explicit `"approved": true` |
| `retro` | Retrospective only after a hard run (failed runs, repeated reviews, system pauses, human send-back) or for bug tasks; otherwise straight to `done` |

Users can only move tasks to `new` or `todo`, and only the pipeline sets branch, worktree, and merge fields.

### Two-axis review

Following the `code-review` skill, each review runs two independent read-only agents in parallel:

| Axis | Question | Fails only on |
|---|---|---|
| Standards | Does the diff follow this repository's documented standards? Also reports Fowler code smells as judgement calls | A hard violation that cites a documented rule |
| Spec | Does the diff implement what the spec asked, without scope creep? | A finding that quotes a spec line |

The verdict is "pass" only if both pass. Findings are reported under `## Standards` and `## Spec`.

## 4. Agent loop

An agent run (`runAgent`) is a loop of LLM calls with tools, persisted step by step:

| Aspect | Behaviour |
|---|---|
| Tools (read) | `list_files`, `read_file`, `grep`, `git_status`, `git_diff`, `docs_read`, `bash` |
| Tools (write stages only) | `write_file`, `edit_file` (unique match required), `delete_file`, `git_commit`, `glossary_upsert` (project scope), `adr_create` |
| End | The `finish` tool returns `ok`, `summary`, `details`, and optional corrective subtasks |
| Limits | 20 steps by default (40 for bug diagnosis, 14/16 for reviews); a tool call repeated 4 times in a row aborts the run; tool output is truncated at 16,000 characters |
| Paths | Every file path is resolved inside the worktree; paths that escape it or touch `.git` are refused |
| Commits | Temporary and debug files (`tmp-*`, `debug-*`, `probe-*`, `*.tmp`, `*.bak`) are refused by `git_commit` and removed before auto-commits |
| Persistence | Each assistant message and tool call is written to `run_checkpoints` and to `DATA_DIR/transcripts/<run>.jsonl` |

Shell commands from the `bash` tool run in the OS sandbox ([installation guide](guides/installation.md), §7). Review agents get a read-only worktree and no network.

## 5. Wizard

The wizard runs in the browser session and calls the LLM with the `INTERACTIVE` priority. The grill step (`grill-with-docs`) can use read-only repository tools plus `glossary_upsert` and `adr_create` for up to 8 tool rounds per answer; the other steps get the project context (file tree, glossary, ADRs, documentation) in the prompt and no tools. Tokens stream to the browser over SSE.

## 6. LLM service

| Aspect | Behaviour |
|---|---|
| Queue | One priority semaphore per endpoint, sized to the detected slots or the configured override |
| Priorities | `INTERACTIVE` 100 (wizard), `TASK` 50 (agents, merge gate), `BACKGROUND` 10 (retrospectives); waiting calls gain one priority level per minute |
| Probing | Every 30 seconds: health, slots, context size, tool and reasoning support |
| Streaming | Content, reasoning (`reasoning_content` or `<think>` tags, even when split across chunks), and tool-call deltas |
| Timeouts | 120 s without tokens or 15 minutes in total abort a call |
| Logging | Every call is recorded in `llm_calls` (purpose, tokens, latency, throughput) for the dashboards |

## 7. Data model

| Table | Content |
|---|---|
| `users`, `sessions`, `api_keys` | Accounts, 7-day sessions with CSRF tokens, hashed API keys |
| `projects`, `project_members` | Project settings (encrypted HiveVault key), project roles |
| `tasks`, `task_chats`, `task_events` | Tasks and subtasks (type, status, spec, acceptance criteria, blocked-by), wizard conversation, state changes |
| `runs`, `run_checkpoints` | Agent runs and their steps |
| `glossary_terms`, `adrs`, `retrospectives` | Knowledge base |
| `llm_endpoints`, `llm_calls` | LLM servers (encrypted API key) and call log |
| `metric_samples` | Time series for the dashboards |

## 8. Documentation sources

Each project has exactly one documentation source, read into prompts and by the `docs_read` tool:

| Source | Behaviour |
|---|---|
| Docs folder | `AGENTS.md`, `README.md`, `index.md`, `GLOSSARY.md` first, then other `.md`/`.txt` files up to three levels deep, within a character budget |
| Company Brain HiveVault | The sections of a project cell (`/api/projects/<slug>`), read with an optional API key |

## 9. Development

```bash
npm ci
npm run dev        # API with reload on http://localhost:3900
npm run web:dev    # UI with hot reload on http://localhost:5320 (proxies /api)
npm run check      # typecheck + Svelte check + tests
```

Tests (`vitest`) run against in-memory PGlite and stub skills, so they need neither an LLM nor installed skills.
