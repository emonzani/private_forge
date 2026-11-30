# Administrator Guide

This guide is for Private Forge administrators: users, LLM servers, projects, project roles, and the shared knowledge base. To install the server, read the [installation guide](installation.md).

## 1. Concepts

| Concept | Meaning |
|---|---|
| User | A person with a username and password. Global role `admin` or `member` |
| Project | A git repository on the server (working directory) plus its settings: main branch, merge policy, documentation source, LLM server |
| Project role | What a member may do in one project: `viewer`, `contributor`, `maintainer`, `owner` |
| Task | A unit of work on the Kanban board. Created with the wizard, then run by the pipeline |
| Subtask | A vertical slice of a task. The pipeline implements and reviews one subtask at a time |
| Knowledge base | Glossary terms, ADRs (architecture decision records), and retrospectives, stored in the database and injected into agent prompts |
| LLM server | An OpenAI-compatible endpoint the agents call |

## 2. Users

**Settings → Users** (visible to administrators only).

| Action | Notes |
|---|---|
| Create a user | Username 3–32 characters (`a-z`, `0-9`, `.`, `_`, `-`), password at least 8 characters, role `admin` or `member` |
| Change role or display name | Demoting or disabling the last active administrator is refused |
| Reset a password | Signs the user out of all sessions |
| Disable a user | Signs the user out immediately; open live streams stop within 15 seconds |
| Delete a user | You cannot delete your own account or the last active administrator |

Sessions last 7 days. Sign-in and first-setup requests are limited to 10 per minute per IP address; five wrong passwords in a row lock that username for one minute.

### API keys

Scripts and other agents can call the REST API with an API key instead of a session. A signed-in user creates a key for their own account:

```bash
curl -X POST http://<host>:3900/api/v1/auth/api-keys \
  -H "cookie: pforge_session=<session>" -H "x-csrf-token: <csrf>" \
  -H "content-type: application/json" -d '{"name":"ci"}'
```

The response contains the key (`pforge_…`) once; only its hash is stored. Use it as `Authorization: Bearer <key>`. A key acts with the permissions of its user and is disabled together with the user.

## 3. LLM servers

**Settings → LLM Servers.** Only administrators can add, edit, probe, or delete servers.

| Field | Meaning |
|---|---|
| Kind | `llamacpp`, `ollama`, `strata`, `ninfer`, `openai` |
| Base URL | The server address as the Private Forge host reaches it |
| Model ID | Optional; detected from the server when blank |
| Max concurrency | Optional override; by default the slot count detected from the server (`/props`) |
| Reasoning effort | `low`, `medium` (default), `xhigh`; sent only to servers that support reasoning |
| Max tokens | Completion limit per call, default 8192 |
| API key | Optional; stored encrypted with `MASTER_KEY` |
| Default / Enabled | The default server is used by projects without their own server |

**Probe** reads health, slots, context size, tool support, and reasoning support. The server also probes every endpoint every 30 seconds.

All LLM calls go through one priority queue per server: the interactive wizard first, then task agents, then retrospectives. Waiting calls gain priority over time, so background work is never starved.

## 4. Projects

**Settings → Projects & ACL.** Only administrators create projects, because a project points the server at a directory on its disk.

| Field | Meaning |
|---|---|
| Name, code prefix | The prefix forms task codes (`DEMO-1`, subtask `DEMO-1.1`) and must be unique |
| Working directory | A git repository on the server. An empty folder is initialized with git and a first commit |
| Remote git URL | Optional; needed for the `remote-*` merge policies |
| Main branch | Default base branch for tasks (`main`) |
| Feature branch prefix | Task branches are named `<prefix><task code>` (`feature-demo-1`) |
| Documentation source | Exactly one: a **docs folder** on the server, or a **Company Brain HiveVault** project (URL, slug, optional API key) |
| LLM server | Optional; otherwise the default server |
| Merge policy | See below |

Only administrators may set or change the working directory, docs folder, git remote, or HiveVault URL. Maintainers can change the other settings.

### Merge policy

| Setting | Values |
|---|---|
| Target | `local` (merge into the main branch in the working directory), `remote-direct` (merge, then push the main branch), `remote-pr` (push the branch and open a GitHub pull request with `gh`), `remote-mr` (same for GitLab with `glab`) |
| Strategy | `merge` (`--no-ff`) or `squash` |
| Approval | `human` (a maintainer clicks **Approve & Merge**) or `llm` (a release-gate prompt approves; anything but an explicit approval goes to a human) |
| Delete branch | Delete the feature branch after a local merge |

Local merges refuse to run while the working directory has uncommitted changes to tracked files, and they restore the branch that was checked out. Commit or stash your own work in that directory first.

## 5. Project roles

Assign roles in **Settings → Projects & ACL → Project ACL**. Administrators act as `owner` in every project.

| Action | viewer | contributor | maintainer | owner |
|---|:-:|:-:|:-:|:-:|
| See the board, tasks, runs, knowledge base | ✓ | ✓ | ✓ | ✓ |
| Create and edit tasks, run the wizard, move a draft to Todo | | ✓ | ✓ | ✓ |
| Pause, resume, cancel tasks; send a completed task back | | ✓ | ✓ | ✓ |
| Edit project glossary terms, ADRs, retrospectives | | ✓ | ✓ | ✓ |
| Approve a merge | | | ✓ | ✓ |
| Edit project settings (except host paths and URLs) | | | ✓ | ✓ |
| Manage members, delete the project | | | | ✓ |

## 6. Knowledge base

**Glossary**, **ADRs**, and **Retrospectives** in the sidebar.

| Item | Scope | Who writes it |
|---|---|---|
| Project glossary terms | One project | Contributors, the wizard's grill step, and implement agents (`glossary_upsert`) |
| Global glossary terms | Every project's prompts | Administrators only |
| ADRs | One project | Contributors and agents (`adr_create`) |
| Retrospectives | One task | The pipeline, after a task that was harder than it should have been |

Term names are unique per scope, case-insensitively. Agents read untrusted repository content, so they can only write to their own project's glossary, never the global one. Review global terms carefully: they reach every agent.

## 7. Observability

**Dashboards** shows host load, LLM throughput and queue, pipeline activity, and project statistics. `GET /metrics` exposes Prometheus metrics (`pforge_llm_*`, `pforge_host_*`) without authentication; restrict it at the network level if needed (operator guide, §4).
