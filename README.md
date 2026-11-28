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
- **Execute safely, never on `main`:** Every task runs in its own **isolated Git worktree** and **OS-level sandbox**, with pre-linked dependencies so tests actually run.
- **Review like a senior team:** Each subtask passes through an automated **implement → code-review** loop, followed by a whole-task two-axis review (Standards + Spec) and your chosen **human or LLM merge gate**.
- **Learn from every task:** After merge, Private Forge generates a **Retrospective** and maintains a live **Knowledge Base** (Glossary + ADRs) that agents read *and* update automatically — so your 10th task is smarter than your 1st.
- **See everything in real time:** Watch every checkpoint, tool call, diff, token/s throughput, LLM slot occupancy, and host CPU/RAM/GPU metric from a calm, Grafana-inspired UI.

> **100% yours. 100% local. 100% open-source (MIT).**  
> Zero external SaaS required. Zero per-seat fees. Runs out of the box with embedded PGlite — or scales to PostgreSQL when your team grows.

---

## How It Works (From Idea to Merged PR)

```
  1. New Task Wizard (Interactive)
     Metadata ─▶ Todo ─▶ Grill Chat ─▶ Spec ─▶ Vertical Subtasks ─▶ Draft (New)
                                                                       │
  2. Automated Durable Pipeline (when you move the card to Todo)       ▼
     Todo ─▶ In Progress (worktree + sandbox: implement ↔ code-review per subtask)
          ─▶ Review (full-task Standards + Spec review)
          ─▶ Completed (local / remote-direct / GitHub PR / GitLab MR — human or LLM approval)
          ─▶ Retro (automated retrospective) ─▶ Done
```

You stay in complete control: **pause, resume, cancel, inspect trajectories, or send a completed task back with new instructions** at any point. Every step is persisted in the database and a JSONL write-ahead log, so even a server restart picks up cleanly where it left off.

---

## What Makes It Different

| What you usually struggle with | How Private Forge solves it |
| :--- | :--- |
| **"My local LLM gets overwhelmed or stalls"** | Auto-detects server parallelism (`GET /props` → `total_slots` & `/slots`), queues calls with **priority + aging** (`Interactive Wizard` > `Task Agents` > `Retrospectives`), and lets you tune `reasoning_effort` & `max_tokens` per endpoint. |
| **"Agents forget our domain terms & architecture"** | Built-in **Global & Project Glossary**, **ADRs**, and **Retrospectives** stored in the app database — injected into every prompt and directly writable by agents via built-in `glossary_upsert` & `adr_create` tools. |
| **"I don't trust an AI running shell commands"** | Isolated **Git worktrees** per task + **OS sandbox** (`win-restricted` / `bwrap` / `seatbelt`) + temporary-file commit guardrails + configurable **Human Approval** before anything merges. |
| **"I want to use it with my team"** | Multi-user **scrypt authentication**, HttpOnly sessions + CSRF protection, API keys, global `admin`/`member` roles, per-project **ACL** (`owner`, `maintainer`, `contributor`, `viewer`), and ACL-filtered live SSE streams. |
| **"Docs live in our repo — or in HiveVault"** | Clean XOR configuration per project: point to a local **Docs Folder** *or* connect directly to a **Company Brain HiveVault**. |
| **"I want visibility, not a black box"** | Built-in **Observability Dashboards** (uPlot time-series, KPI sparklines, LLM throughput/latency by purpose, pipeline funnel, host CPU/RAM/Disk/GPU) + Prometheus `/metrics`. |
| **"Developer tools shouldn't hurt my eyes"** | Calm, accessible **Svelte 5** interface with **Dark & Light themes**, **EN / IT i18n**, live Markdown rendering, sticky auto-scroll, WCAG 2.2 AA contrast, full modal focus traps, and `prefers-reduced-motion` support. |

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

### 3. Install Agent Skills (from Matt Pocock's repository)
Private Forge's workflow prompts (`grill-with-docs`, `grilling`, `domain-modeling`, `to-spec`, `to-tickets`, `implement`, `tdd`, `code-review`, `retro`, `writing-for-agents`, etc.) are **not bundled** in this repository — they are authored by **Matt Pocock** and must be installed directly from [`github.com/mattpocock/skills`](https://github.com/mattpocock/skills).

**Option A — Copy into `./skills` (recommended):**

```bash
# macOS / Linux
git clone --depth 1 https://github.com/mattpocock/skills.git /tmp/mattpocock-skills
cp -R /tmp/mattpocock-skills/* ./skills/
rm -rf /tmp/mattpocock-skills
```
```powershell
# Windows (PowerShell)
git clone --depth 1 https://github.com/mattpocock/skills.git "$env:TEMP\mattpocock-skills"
Get-ChildItem "$env:TEMP\mattpocock-skills" -Directory | Where-Object { $_.Name -ne '.git' } | Copy-Item -Destination .\skills -Recurse -Force
Remove-Item "$env:TEMP\mattpocock-skills" -Recurse -Force
```

**Option B — Clone alongside and point `SKILLS_DIR` to it:**
```bash
git clone https://github.com/mattpocock/skills.git ../mattpocock-skills
# Then set SKILLS_DIR=../mattpocock-skills in your .env file
```

*(Private Forge automatically discovers every `<skill-name>/SKILL.md` folder inside `SKILLS_DIR` on startup.)*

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
| `SKILLS_DIR` | `./skills` | Path to your installed `SKILL.md` directories |
| `MASTER_KEY` | *(empty)* | 32-byte base64 key or passphrase for encrypting stored secrets (**set in production**) |
| `DEFAULT_LLM_URL` | `http://localhost:8000` | Base URL of your local LLM server (e.g. `http://localhost:8000` or `http://localhost:11434`) |
| `DEFAULT_LLM_NAME` | `Local llama.cpp` | Display name for the default LLM endpoint |
| `DEFAULT_LLM_KIND` | `llamacpp` | Backend type (`llamacpp`, `ollama`, `strata`, `ninfer`, `openai`) |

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
4. Open **Kanban**, click **+ New Task**, walk through the **9-Step Wizard**, and click **Save & Move to Todo**.
5. Switch to **Trajectory** or **Dashboards** and watch your local LLM implement, test, review, merge, and reflect on your task in real time.

---

## Verification & Tests

```bash
npm run check      # TypeScript typecheck + Svelte check + end-to-end Vitest suite
```

---

## Credits & Third-Party Skills Disclaimer

> [!IMPORTANT]
> **Third-Party Skills Disclaimer:** The workflow skill definitions used by Private Forge (`grill-with-docs`, `grilling`, `domain-modeling`, `to-spec`, `to-tickets`, `implement`, `tdd`, `code-review`, `retro`, `writing-for-agents`, etc.) are authored by **Matt Pocock** ([github.com/mattpocock/skills](https://github.com/mattpocock/skills)) and are **not** my original work. They are **not included** in this repository — please install them directly from Matt Pocock's repository as described in [Step 3](#3-install-agent-skills-from-matt-pococks-repository) and respect their upstream license and terms.

---

## License

Private Forge is open-source software released under the **MIT License**. See [LICENSE](./LICENSE) for details.
