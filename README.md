# Private Forge

**Your private, open-source engineering workbench for local LLMs.**  
*Stop prompting in the dark. Turn ideas into tested, reviewed, merged code — 100% on your own hardware.*

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](#license)
[![Node.js >= 22.19](https://img.shields.io/badge/Node.js-%3E%3D22.19-brightgreen.svg)](#prerequisites)
[![Local-First](https://img.shields.io/badge/Local--First-Zero%20Cloud%20Lock--in-orange.svg)](#why-private-forge)

> [!WARNING]
> **Early Access — Not Yet Production Ready.**
> This is MIT-licensed open-source software under active development. While it already passes automated tests, **it still requires extensive real-world testing before production deployment**. Spin it up locally, try it with your AI agents, push its limits, and help us harden it.

---

## Why Private Forge?

If you have tried coding with AI agents, you already know the two traps:

1. **Cloud agents** ask you to ship your proprietary codebase to someone else's servers, burn unpredictable per-token bills, and lock your workflow inside a black box.
2. **Ad-hoc local chats** keep your code private — but leave you copy-pasting diffs, repeating project conventions every session, and babysitting an agent that edits your `main` branch without a spec, without tests, and without a review.

**Private Forge gives you the best of both worlds — with none of the compromises.**

It is an **open-source, self-hosted agentic workbench** that connects directly to your local LLM server (`llama.cpp`, `ollama`, `strata`, `ninfer`, or any OpenAI-compatible endpoint) and wraps it in a disciplined software engineering lifecycle:

- **Think before coding:** An interactive **9-step Task Wizard** grills your requirements against your actual docs, glossary, and ADRs, produces a crisp specification, and slices it into vertical tracer-bullet subtasks.
- **Diagnose bugs, don't guess:** Tasks of type **Bug** follow the `diagnosing-bugs` skill: the wizard collects a reproducible bug report, and the agent must reproduce the symptom, fix it with a regression test, and clean up its debug instrumentation.
- **Execute safely, never on `main`:** Every task runs in its own **isolated Git worktree**, and agent shell commands run in an **OS-level sandbox** when one is available (set `SANDBOX_MODE=strict` to refuse running without it), with pre-linked dependencies so tests actually run.
- **Review like a senior team:** Each subtask passes through an automated **implement → code-review** loop, followed by a whole-task review, and your chosen **human or LLM merge gate**. Every review runs two independent reviewers, **Standards** and **Spec**, reported separately; only findings that cite a documented rule or quote the spec fail it. Reviews are capped at 3 rounds per subtask and 3 whole-task rounds before a human decides.
- **Learn from hard tasks:** After merge, Private Forge runs a **Retrospective** when the task was harder than it should have been (failed runs, repeated reviews, pauses, human send-backs, or any bug fix) and skips it after a smooth run. It also maintains a live **Knowledge Base** (Glossary + ADRs) that agents read *and* update automatically — so your 10th task is smarter than your 1st.
- **See everything in real time:** Watch every checkpoint, tool call, diff, token/s throughput, LLM slot occupancy, and host CPU/RAM/GPU metric from a calm, Grafana-inspired UI.

> **100% yours. 100% local. 100% open-source (MIT).**  
> Zero external SaaS required. Zero per-seat fees. Runs out of the box with embedded PGlite — or scales to PostgreSQL when your team grows.

---

## How It Works (From Idea to Merged PR)

```
  1. New Task Wizard (Interactive)
     Feature:  Metadata ─▶ Todo ─▶ Grill Chat ─▶ Spec ─▶ Vertical Subtasks ─▶ Draft (New)
               (small change: skip Spec and Subtasks; the pipeline runs a single subtask)
     Bug:      Metadata ─▶ Bug Description ─▶ Bug Intake ─▶ Bug Report ─▶ 1 Fix Ticket ─▶ Draft (New)
                                                                       │
  2. Automated Durable Pipeline (when you move the card to Todo)       ▼
     Todo ─▶ In Progress (worktree + sandbox: implement ↔ code-review per subtask;
                          bugs run diagnosing-bugs and pause if the bug cannot be reproduced)
          ─▶ Review (full-task Standards + Spec review)
          ─▶ Completed (local / remote-direct / GitHub PR / GitLab MR — human or LLM approval)
          ─▶ Retro (only after a hard run) ─▶ Done
```

You stay in complete control: **pause, resume, cancel, inspect trajectories, or send a completed task back with new instructions** at any point. Every agent step is persisted in the database and a JSONL transcript for inspection. After a server restart, interrupted runs are marked paused and each task resumes from the start of the stage it was in (for example, the current subtask's implement or review run), not from the last step.

Task types are `feature`, `bug`, `refactor` and `chore`. Only `bug` changes the flow; the others are labels.

---

## What Makes It Different

| What you usually struggle with | How Private Forge solves it |
| :--- | :--- |
| **"My local LLM gets overwhelmed or stalls"** | Auto-detects server parallelism (`GET /props` → `total_slots` & `/slots`), queues calls with **priority + aging** (`Interactive Wizard` > `Task Agents` > `Retrospectives`), and lets you tune `reasoning_effort` & `max_tokens` per endpoint. |
| **"Agents forget our domain terms & architecture"** | Built-in **Global & Project Glossary**, **ADRs**, and **Retrospectives** stored in the app database — injected into every prompt and directly writable by agents via built-in `glossary_upsert` & `adr_create` tools. |
| **"I don't trust an AI running shell commands"** | Isolated **Git worktrees** per task + **OS sandbox** (`win-restricted` / `bwrap` / `seatbelt`; with the default `SANDBOX_MODE=auto` commands run unsandboxed, with a logged warning, when no backend works) + temporary-file commit guardrails + configurable **Human Approval** before anything merges. Local merges refuse to run over uncommitted changes in your working directory. |
| **"I want to use it with my team"** | Multi-user **scrypt authentication**, HttpOnly sessions + CSRF protection, API keys, global `admin`/`member` roles, per-project **ACL** (`owner`, `maintainer`, `contributor`, `viewer`), and ACL-filtered live SSE streams. |
| **"Docs live in our repo — or in HiveVault"** | Clean XOR configuration per project: point to a local **Docs Folder** *or* connect directly to a **Company Brain HiveVault**. |
| **"I want visibility, not a black box"** | Built-in **Observability Dashboards** (uPlot time-series, KPI sparklines, LLM throughput/latency by purpose, pipeline funnel, host CPU/RAM/Disk/GPU) + Prometheus `/metrics`. |
| **"Developer tools shouldn't hurt my eyes"** | Calm, accessible **Svelte 5** interface with **Dark & Light themes**, **EN / IT i18n** (navigation, Kanban, task wizard, task inspector and login; other views are partly translated), live Markdown rendering, sticky auto-scroll, WCAG 2.2 AA contrast, full modal focus traps, and `prefers-reduced-motion` support. |

---

## Try It in 2 Minutes — Step-by-Step Installation

### Prerequisites
- **Node.js `>= 22.19`** (includes `npm`)
- **Git** installed and available on `PATH`
- A running **OpenAI-compatible local LLM server** (e.g., `llama.cpp` `llama-server`, `ollama`, `strata`, `ninfer`, or `vLLM`)
- *(Optional)* **PostgreSQL 15+** if you prefer an external database over the zero-config embedded **PGlite**
- *(Optional)* **GitHub CLI (`gh`)** or **GitLab CLI (`glab`)** for automatic remote PR/MR creation

### 1. Clone the repository
```bash
git clone https://github.com/emonzani/private_forge.git
cd private_forge
```

### 2. Install dependencies
```bash
npm install
```
> **Windows PowerShell note:** If PowerShell blocks `npm.ps1` due to execution policy, use `npm.cmd` (e.g. `npm.cmd install`, `npm.cmd run web:build`, `npm.cmd start`).

### 3. Install the Agent Skills (from Matt Pocock's repository)
Private Forge drives its workflow with `SKILL.md` prompts written by **Matt Pocock**. They are **not bundled** in this repository: install them from [`github.com/mattpocock/skills`](https://github.com/mattpocock/skills) (MIT).

Private Forge uses these skills:

| Step | Skills |
| :--- | :--- |
| Task Wizard | `grill-with-docs` (with `grilling` and `domain-modeling`), `to-spec`, `to-tickets` |
| Implementation | `implement` (with `tdd`), `diagnosing-bugs` for tasks of type **Bug** |
| Review & learning | `code-review`, `retro` (with `writing-for-agents`) |

The upstream repository groups skills by category (`skills/engineering/tdd/SKILL.md`, `skills/productivity/grilling/SKILL.md`, …). Private Forge reads both a flat layout (`<SKILLS_DIR>/<name>/SKILL.md`) and that category layout (`<SKILLS_DIR>/<category>/<name>/SKILL.md`), so pick either option.

**Option A — Point `SKILLS_DIR` at a checkout (recommended, easy to update):**

```bash
git clone --depth 1 https://github.com/mattpocock/skills.git ../mattpocock-skills
```

Then set `SKILLS_DIR=../mattpocock-skills/skills` in your `.env` (step 4). To update the skills later, run `git -C ../mattpocock-skills pull` and restart Private Forge.

**Option B — Copy the skill folders into `./skills`:**

```bash
# macOS / Linux
git clone --depth 1 https://github.com/mattpocock/skills.git /tmp/mattpocock-skills
cp -R /tmp/mattpocock-skills/skills/*/* ./skills/
rm -rf /tmp/mattpocock-skills
```
```powershell
# Windows (PowerShell)
git clone --depth 1 https://github.com/mattpocock/skills.git "$env:TEMP\mattpocock-skills"
Get-ChildItem "$env:TEMP\mattpocock-skills\skills" -Directory | Get-ChildItem -Directory | Copy-Item -Destination .\skills -Recurse -Force
Remove-Item "$env:TEMP\mattpocock-skills" -Recurse -Force
```

Keep the default `SKILLS_DIR=./skills`. The copied folders are git-ignored.

To check that they are found, sign in after step 6 and open `http://localhost:3900/api/v1/skills`: it must list every skill in the table above. A missing skill does not stop Private Forge, but that step falls back to a generic one-line instruction and results get noticeably worse.

### 4. Configure environment variables
Copy `.env.example` to `.env`:

```bash
# macOS / Linux
cp .env.example .env
```
```powershell
# Windows (PowerShell)
Copy-Item .env.example .env
```

Edit `.env` to point to your local LLM server:

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `3900` | HTTP port for the API and Web UI |
| `HOST` | `0.0.0.0` | Network bind address |
| `DATABASE_URL` | `pglite://./data/pglite` | Embedded PGlite (zero-setup) or `postgres://user:pass@host:5432/private_forge` |
| `DATA_DIR` | `./data` | Storage for agent transcripts, git worktrees, and sandbox cache |
| `MASTER_KEY` | *(empty)* | 32-byte base64 key or passphrase for encrypting stored secrets (**set in production**) |
| `DEFAULT_LLM_URL` | `http://127.0.0.1:8000` | Base URL of your local LLM server (e.g. `http://localhost:8000` or `http://localhost:11434`) |
| `DEFAULT_LLM_NAME` | `Local llama.cpp` | Display name for the default LLM endpoint |
| `DEFAULT_LLM_KIND` | `llamacpp` | Backend type (`llamacpp`, `ollama`, `strata`, `ninfer`, `openai`) |
| `SANDBOX_MODE` | `auto` | `auto` (sandbox when available, otherwise run unsandboxed with a warning), `strict` (refuse commands without a working sandbox), `off` |
| `SANDBOX_BACKEND` | `auto` | `auto`, `bwrap`, `win-restricted`, `win-appcontainer`, `seatbelt`, `none` |
| `SANDBOX_ALLOW_NETWORK` | `true` | Network access for implement-stage commands (review stages never get network) |
| `WEB_DIR` | `packages/web/dist` | Path of the built web UI |
| `SKILLS_DIR` | `./skills` | Folder with the `SKILL.md` workflow prompts installed in step 3 (`./skills` or `../mattpocock-skills/skills`) |
| `LOG_LEVEL` | `info` | Server log level |

> [!TIP]
> Generate a strong `MASTER_KEY` in one command:
> ```bash
> node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
> ```

### 5. Build the Web UI
```bash
npm run web:build
```

### 6. Start Private Forge
```bash
npm start
```

Database migrations run automatically on startup. Your workbench is immediately live at **`http://localhost:3900`**.

> **Development mode (hot-reload):** run the API and Vite dev server in two terminals:
> ```bash
> npm run dev        # Backend API on http://localhost:3900 (auto-reloads on edit)
> npm run web:dev    # Svelte 5 UI on http://localhost:5320 (proxies /api to :3900)
> ```

### 7. Run your first autonomous task
1. Open **`http://localhost:3900`** and create the initial **Administrator** account.
2. Go to **Settings → LLM Servers**, click **Probe** on your server (or **+ Add LLM Server**) to verify health, auto-detected slots, context size, `reasoning_effort`, and `max_tokens`.
3. Go to **Settings → Projects & ACL → + New Project**:
   - Point **Working Directory** to any local Git repo (or an empty folder — Private Forge initializes Git for you).
   - Pick your documentation source (**Local Docs Folder** *or* **Company Brain HiveVault**).
   - Choose your **Merge Policy** (`local`, `remote-direct`, `remote-pr`, `remote-mr`) and approval mode (`human` or `llm`).
4. Open **Kanban**, click **+ New Task**, pick the task **Type** (choose **Bug** to run the `diagnosing-bugs` flow), walk through the **9-Step Wizard**, and click **Save & Move to Todo**. Rebuild the UI with `npm run web:build` after pulling changes, since `npm start` serves the last build.
5. Switch to **Trajectory** or **Dashboards** and watch your local LLM implement, test, review, merge, and reflect on your task in real time.

---

## Verification & Tests

```bash
npm run check      # TypeScript typecheck + Svelte check + end-to-end Vitest suite
```

---

## Credits & Third-Party Skills Disclaimer

> [!IMPORTANT]
> **Third-Party Skills Disclaimer:** The workflow skills used by Private Forge (`grill-with-docs`, `grilling`, `domain-modeling`, `to-spec`, `to-tickets`, `implement`, `tdd`, `diagnosing-bugs`, `code-review`, `retro`, `writing-for-agents`) are authored by **Matt Pocock** ([github.com/mattpocock/skills](https://github.com/mattpocock/skills)) and are **not** my original work. They are **not included** in this repository: install them from Matt Pocock's repository as described in [step 3](#3-install-the-agent-skills-from-matt-pococks-repository) and respect their upstream license and terms.

---

## License

Private Forge is open-source software released under the **MIT License**. See [LICENSE](./LICENSE) for details.
