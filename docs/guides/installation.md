# Installation Guide

This guide installs Private Forge on a workstation or on a Linux server in your network. It is written for the person who installs and runs it, even without prior knowledge of the project. Read the entire guide before you start.

Private Forge is free open-source software under the MIT license, provided "as is", without warranty. It runs entirely on your hardware: the authors do not operate installations and receive no data.

## 1. Who does what

| Role | Tasks | Where |
|---|---|---|
| Who installs and runs the server (operator) | Prepares the host, installs, configures the LLM server and the sandbox, runs backups and updates, creates the first administrator | This guide, [operator guide](operator.md) |
| Private Forge administrators | Create users, register LLM servers, create projects and assign project roles | [Administrator guide](administrator.md) |
| Users | Create tasks with the wizard, follow the pipeline, approve merges, maintain the knowledge base | [User guide](user.md) |

## 2. Requirements

| Item | Minimum | Note |
|---|---|---|
| OS | Linux (Debian 12, Ubuntu 22.04 or newer), macOS, or Windows 10/11 | A Linux server is recommended for unattended use |
| Node.js | 22.19 or newer | Includes `npm` |
| Git | Any recent version, on `PATH` | Private Forge creates branches and worktrees in your repositories |
| LLM server | One OpenAI-compatible server with tool calling | `llama.cpp` (`llama-server`), `ollama`, vLLM, or any `/v1/chat/completions` endpoint (§6) |
| Disk | 2 GB + room for your repositories and worktrees | Each running task gets its own git worktree |
| OS sandbox (recommended) | `bubblewrap` on Linux; built in on Windows and macOS | Isolates the shell commands the agents run (§7) |
| Database | Embedded PGlite (default) or PostgreSQL 15+ | PGlite needs no setup |
| Optional | GitHub CLI (`gh`) or GitLab CLI (`glab`) | Only for the `remote-pr` and `remote-mr` merge policies |

## 3. Prepare the host (Linux server)

Skip this section on a workstation.

1. Install base packages and Node.js 22:

   ```bash
   sudo apt-get update
   sudo apt-get install -y ca-certificates curl git bubblewrap
   curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
   sudo apt-get install -y nodejs
   node -v    # must be v22.19 or newer
   ```

2. Create a dedicated service user. Do not use root.

   ```bash
   sudo adduser --disabled-password forge
   sudo loginctl enable-linger forge    # lets the user service start without a login
   ```

3. Check that unprivileged user namespaces work, which `bwrap` needs:

   ```bash
   sudo -iu forge bwrap --ro-bind / / --unshare-pid --proc /proc --dev /dev -- true && echo sandbox-ok
   ```

   If this fails, read §7 before you continue.

## 4. Installation

1. Get the code (as the service user on a server):

   ```bash
   git clone https://github.com/emonzani/private_forge.git
   cd private_forge
   npm ci
   ```

   On Windows, if PowerShell blocks `npm.ps1`, use `npm.cmd` (for example `npm.cmd ci`).

2. Install the agent skills (§5).

3. Create the configuration file:

   ```bash
   cp .env.example .env
   ```

   | Variable | Default | Meaning |
   |---|---|---|
   | `PORT` | `3900` | HTTP port of the API and the web UI |
   | `HOST` | `0.0.0.0` | Bind address. Use `127.0.0.1` if only this machine should reach it |
   | `DATABASE_URL` | `pglite://./data/pglite` | Embedded PGlite, or `postgres://user:pass@host:5432/private_forge` |
   | `DATA_DIR` | `./data` | Transcripts, worktrees, sandbox helper cache |
   | `MASTER_KEY` | empty | Encrypts stored secrets (LLM and HiveVault API keys). **Set it before first start** (see below) |
   | `DEFAULT_LLM_URL` | `http://127.0.0.1:8000` | LLM server registered on first start only |
   | `DEFAULT_LLM_NAME` | `Local llama.cpp` | Display name of that server |
   | `DEFAULT_LLM_KIND` | `llamacpp` | `llamacpp`, `ollama`, `strata`, `ninfer`, `openai` |
   | `SANDBOX_MODE` | `auto` | `auto`, `strict`, `off` (§7) |
   | `SANDBOX_BACKEND` | `auto` | `auto`, `bwrap`, `win-restricted`, `win-appcontainer`, `seatbelt`, `none` |
   | `SANDBOX_ALLOW_NETWORK` | `true` | Network for implement-stage commands; review stages never get network |
   | `SKILLS_DIR` | `./skills` | Folder with the `SKILL.md` workflow prompts (§5) |
   | `WEB_DIR` | `packages/web/dist` | Built web UI |
   | `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` |

   Generate a master key:

   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
   ```

   Without `MASTER_KEY` the server uses a development fallback key and logs a warning. Secrets encrypted with one key cannot be read with another, so keep the key with your backups (operator guide, §2).

4. Build the web UI:

   ```bash
   npm run web:build
   ```

5. Start the server:

   ```bash
   npm start
   ```

   Migrations run automatically. The workbench is at `http://<host>:3900`.

6. Open the address in a browser and create the first administrator account. The setup page is open to anyone who reaches the server until this account exists, so do it right after the first start.

For a server, install the service (operator guide, §1) instead of running `npm start` by hand.

## 5. Agent skills

The pipeline drives the LLM with `SKILL.md` workflow prompts written by Matt Pocock ([github.com/mattpocock/skills](https://github.com/mattpocock/skills), MIT). The public repository does not bundle them. If your copy already contains `skills/<name>/SKILL.md` folders, skip this section.

| Stage | Skills |
|---|---|
| Task wizard | `grill-with-docs` (with `grilling` and `domain-modeling`), `to-spec`, `to-tickets` |
| Implementation | `implement` (with `tdd`), `diagnosing-bugs` for tasks of type Bug |
| Review and learning | `code-review`, `retro` (with `writing-for-agents`) |

Private Forge reads `<SKILLS_DIR>/<name>/SKILL.md` and the upstream category layout `<SKILLS_DIR>/<category>/<name>/SKILL.md`.

**Option A, point `SKILLS_DIR` at a checkout (easy to update):**

```bash
git clone --depth 1 https://github.com/mattpocock/skills.git ../mattpocock-skills
```

Set `SKILLS_DIR=../mattpocock-skills/skills` in `.env`. Update later with `git -C ../mattpocock-skills pull` and a restart.

**Option B, copy the folders into `./skills`:**

```bash
git clone --depth 1 https://github.com/mattpocock/skills.git /tmp/mattpocock-skills
cp -R /tmp/mattpocock-skills/skills/*/* ./skills/
rm -rf /tmp/mattpocock-skills
```

```powershell
git clone --depth 1 https://github.com/mattpocock/skills.git "$env:TEMP\mattpocock-skills"
Get-ChildItem "$env:TEMP\mattpocock-skills\skills" -Directory | Get-ChildItem -Directory | Copy-Item -Destination .\skills -Recurse -Force
Remove-Item "$env:TEMP\mattpocock-skills" -Recurse -Force
```

Check: after signing in, open `http://<host>:3900/api/v1/skills`. It must list every skill in the table. A missing skill does not stop the server, but that stage falls back to a generic one-line instruction and results get noticeably worse.

## 6. LLM server

Private Forge talks to any OpenAI-compatible `/v1/chat/completions` endpoint with streaming. The agents need **tool calling**: the implement and review agents, and the wizard's grill step, call tools such as `read_file`, `bash`, and `glossary_upsert`.

| Item | Recommendation |
|---|---|
| Model | A coding model that handles tool calls reliably. Larger contexts help the review stages, which receive the whole branch diff |
| Context | 32k tokens minimum; 64k–128k recommended |
| Parallel slots | Any. Private Forge reads the slot count and queues calls by priority (wizard first, then task agents, then retrospectives) |

On first start, the server registers `DEFAULT_LLM_URL` as the default endpoint. Later changes happen in **Settings → LLM Servers** (administrator guide, §3). The **Probe** button shows health, detected slots, context size, tool support, and reasoning support.

## 7. OS sandbox

Agents run build and test commands through a `bash` tool. Private Forge runs them inside an OS sandbox when one is available:

| Platform | Backend | Isolation |
|---|---|---|
| Linux | `bwrap` (bubblewrap) | Read-only root, writable worktree only, separate PID/IPC/UTS namespaces, optional network namespace |
| Windows | `win-restricted` (restricted token, low integrity, job object) or `win-appcontainer` | Compiled once from `packages/core/src/win-sandbox.cs` with the built-in .NET compiler |
| macOS | `seatbelt` (`sandbox-exec`) | Deny-by-default profile, writable worktree |

| `SANDBOX_MODE` | Behaviour |
|---|---|
| `auto` (default) | Sandbox when a backend works; otherwise run unsandboxed and log a warning |
| `strict` | Refuse to run agent commands when no backend works |
| `off` | Never sandbox (development only) |

Set `SANDBOX_MODE=strict` on any shared or unattended installation. The **Trajectory** page header shows the active backend (`Sandbox: bwrap`); the API exposes the details at `GET /api/v1/sandbox/status`.

## 8. Final check

| Check | How |
|---|---|
| Server up | `curl http://<host>:3900/health` returns `{"status":"ok",…}` |
| LLM reachable | **Settings → LLM Servers → Probe** shows healthy, slots, and context |
| Skills found | `/api/v1/skills` lists every skill from §5 |
| Sandbox active | Trajectory header shows `Sandbox: bwrap` (or your backend) |
| Tests | `npm run check` passes (typecheck, Svelte check, test suite) |

## 9. Common issues

| Symptom | Cause | Fix |
|---|---|---|
| `npm.ps1 cannot be loaded` (Windows) | PowerShell execution policy | Use `npm.cmd` |
| Wizard answers are generic, no questions | Skills not found | Check `SKILLS_DIR` and `/api/v1/skills` (§5) |
| Probe shows the server unhealthy | Wrong URL or the LLM server listens on localhost only | Use the URL the Private Forge host can reach |
| Agents never call tools / write tool-call XML as text | Model or server without tool calling | Enable tool calling (for `llama-server`, start it with `--jinja`) or use another model |
| Warning "commands will run WITHOUT an OS sandbox" | No working backend | Install `bubblewrap` and check user namespaces (§3), or accept the risk |
| Old UI after an update | `npm start` serves the last build | Run `npm run web:build` |
