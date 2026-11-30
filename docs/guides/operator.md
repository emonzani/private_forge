# Operator Guide

This guide is for the person who runs the server: service management, backups, restores, updates, and monitoring. To install the server, read the [installation guide](installation.md).

## 1. Service

On a Linux server, run Private Forge as a systemd user service of the service user (`forge` in the installation guide).

`~/.config/systemd/user/private-forge.service`:

```ini
[Unit]
Description=Private Forge
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/home/forge/private_forge
ExecStart=/usr/bin/node /home/forge/private_forge/node_modules/.bin/tsx /home/forge/private_forge/packages/server/src/index.ts
Restart=on-failure
RestartSec=5
Environment=NODE_ENV=production

[Install]
WantedBy=default.target
```

```bash
systemctl --user daemon-reload
systemctl --user enable --now private-forge.service
```

| Action | Command |
|---|---|
| Status | `systemctl --user status private-forge` |
| Logs | `journalctl --user -u private-forge -f` (one JSON line per event) |
| Restart | `systemctl --user restart private-forge` |
| Health | `curl http://127.0.0.1:3900/health` |

### Shutdown and restart behaviour

On `SIGTERM` the server stops the scheduler, aborts running agent calls, ends open live-update streams, closes HTTP, and closes the database. This normally takes well under a second. If shutdown does not finish within 10 seconds, the server closes the database and exits with code 1, so the service manager never has to kill it with the database open.

You do not need to pause tasks before a restart. Agent runs interrupted by a restart are closed as `cancelled`, and each task restarts the stage it was in (for example the current subtask's implement or review run) in a new run. Work already committed on the task's branch is kept.

## 2. Backups

### 2.1 What to back up

| Data | Location | Why |
|---|---|---|
| Database | `DATA_DIR/pglite` (PGlite), or your PostgreSQL database | Users, projects, tasks, runs, knowledge base, encrypted secrets |
| Agent transcripts | `DATA_DIR/transcripts/*.jsonl` | One file per agent run; used by Trajectory and retrospectives |
| Configuration | `.env` | Contains `MASTER_KEY` |
| Master key | `MASTER_KEY` in `.env` | Without it, stored LLM and HiveVault API keys cannot be decrypted |
| Project repositories | The projects' working directories | Your code. Back them up as you would any repository |

`DATA_DIR/worktrees` holds task worktrees; they are recreated from the task branches and do not need a backup. `DATA_DIR/sandbox-bin` is a rebuildable cache.

### 2.2 Making a backup (PGlite)

PGlite keeps its files open while the server runs. Take a consistent copy with the service stopped:

```bash
systemctl --user stop private-forge
tar -czf ~/backups/private_forge-$(date +%Y%m%d-%H%M%S).tgz \
  -C ~ --exclude=private_forge/node_modules private_forge
systemctl --user start private-forge
```

The archive contains the code, `.env`, and `data/`. With PostgreSQL, use `pg_dump` or your usual PostgreSQL backup instead and back up `.env` and `DATA_DIR/transcripts` separately.

## 3. Restore

1. Stop the service.
2. Move the current installation aside: `mv ~/private_forge ~/private_forge.broken`.
3. Extract the archive: `tar -xzf ~/backups/<archive>.tgz -C ~`.
4. Reinstall dependencies: `cd ~/private_forge && npm ci`.
5. Start the service and check `/health`.

Migrations only move forward. To go back to an older version, restore a backup taken before the update, not just the older code.

## 4. Updates

The safe procedure keeps the old installation until the new one runs:

1. Prepare the new version next to the running one (no downtime):

   ```bash
   cd ~
   rm -rf private_forge.new
   git clone --depth 1 <repository URL> private_forge.new
   # or extract a release archive into private_forge.new
   cp private_forge/.env private_forge.new/.env
   cd private_forge.new && npm ci && npm run web:build
   ```

   If your skills live in `./skills`, copy that folder too (`cp -R ~/private_forge/skills/. ~/private_forge.new/skills/`).

2. Stop, back up, swap, start:

   ```bash
   systemctl --user stop private-forge
   tar -czf ~/backups/private_forge-$(date +%Y%m%d-%H%M%S).tgz -C ~ --exclude=private_forge/node_modules private_forge
   rm -rf ~/private_forge.prev
   mv ~/private_forge ~/private_forge.prev
   mv ~/private_forge.new ~/private_forge
   mv ~/private_forge.prev/data ~/private_forge/data
   systemctl --user start private-forge
   ```

   This assumes the default `DATA_DIR=./data`. With an absolute `DATA_DIR` outside the code folder, skip the `mv … data` step.

3. Check `/health` and the log line `migration applied` for any new migration.

Rollback: stop the service, restore the backup taken in step 2 (§3).

## 5. Monitoring

| Source | What it shows |
|---|---|
| **Dashboards** page | Host CPU, memory, disk, GPU; LLM throughput, latency, queue, and slots; pipeline funnel; per-project statistics |
| **Trajectory** page | Every agent run with its checkpoints, tool calls, verdicts, and the branch diff |
| `GET /metrics` | Prometheus text format: `pforge_llm_calls_total`, `pforge_llm_tokens_total`, `pforge_llm_tokens_per_sec`, `pforge_llm_queue_waiting`, `pforge_llm_active_calls`, `pforge_llm_slots_total`, `pforge_llm_slots_busy`, `pforge_llm_healthy`, `pforge_host_*_percent` |
| Logs | JSON lines with `level`, `scope`, and `msg`; set `LOG_LEVEL=debug` for more detail |

`/health` and `/metrics` need no authentication. If the server is reachable from untrusted networks, block `/metrics` at the reverse proxy or firewall.

## 6. Operational security

| Topic | Recommendation |
|---|---|
| Network | Bind to `127.0.0.1` or a trusted network (`HOST`). Put a TLS reverse proxy (Caddy, nginx) in front for remote access; the server itself speaks plain HTTP |
| First start | Create the first administrator immediately: the setup page is open until then |
| Sandbox | Use `SANDBOX_MODE=strict` with a working backend on shared installations |
| Master key | Set `MASTER_KEY`, keep a copy outside the server |
| Service user | Run as a dedicated non-root user that owns only the projects it should touch |
| Project paths | Only administrators can point a project at a directory or URL; review project settings when you add administrators |

See the [security model](../security/security.md) for what each control protects against.

## 7. Common issues

| Symptom | Cause | Fix |
|---|---|---|
| Task paused with "Paused due to error: fetch failed" | LLM server unreachable | Probe the server, fix it, then **Resume** the task |
| Task paused "No runnable subtask found" | Cycle in the subtasks' blocked-by links | Edit the blocked-by lists, then **Resume** |
| Merge fails with "uncommitted changes" | Your own edits in the project's working directory | Commit or stash them, then **Approve & Merge** again |
| Task paused after "failed code review after 3 rounds" or "Whole-task review failed 3 rounds" | Review did not converge | Read the findings in the task, adjust the spec or send instructions, then **Resume** |
| Bug task paused "Diagnosis … stopped" | The agent could not reproduce the bug | Add reproduction details or access as the note asks, then **Resume** |
| Warning "commands will run WITHOUT an OS sandbox" at startup | No sandbox backend | See the installation guide, §7 |
