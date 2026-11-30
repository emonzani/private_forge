# Security Model

Private Forge gives an LLM the ability to read and change code and to run commands on your server. This document lists what it protects, how, and what remains your responsibility. It describes the software, not a certification.

## 1. Assets and threats

| Asset | Threat |
|---|---|
| The server and its files | An agent, steered by a bad model output or by instructions hidden in repository content (prompt injection), runs harmful commands or writes outside its workspace |
| Project repositories | Unreviewed or wrong code reaches the main branch; your own uncommitted work is overwritten |
| Accounts and stored secrets | Password guessing, session theft, cross-site requests; LLM and HiveVault API keys read from the database |
| Other projects | A member of one project reads or influences another project |

## 2. Agent isolation

| Control | Effect |
|---|---|
| One git worktree per task | Agents never work in your working directory or on the main branch |
| Path checks on file tools | Paths are resolved inside the worktree; anything that escapes it or touches `.git` is refused |
| OS sandbox for `bash` | Linux `bwrap`, Windows restricted token or AppContainer, macOS `seatbelt`: read-only system, writable worktree only. Review agents get a read-only worktree and no network |
| `SANDBOX_MODE=strict` | Refuses to run commands when no sandbox backend works. The default `auto` runs them unsandboxed with a logged warning |
| Hardened git | Hooks disabled (`core.hooksPath=/dev/null`), `fsmonitor` off, `ext::` protocol refused, sanitized environment, ref names validated against argument injection |
| Dependency install | When a project has a `package.json` but no `node_modules`, the server runs one `npm install --ignore-scripts` on the host and links the result into worktrees, so agents can run tests without installing anything. Agents are instructed not to install packages |
| Commit guard | Temporary and debug files are refused by `git_commit` |
| Knowledge scope | Agents can write only their own project's glossary and ADRs, never global terms |

**Residual risk.** With `SANDBOX_MODE=auto` and no working backend, agent commands run with the service user's rights. With network allowed (the default for implement stages), commands can reach your network. Run the service as a dedicated user that owns only the projects it should touch, and prefer `strict`.

## 3. Review and merge gates

| Control | Effect |
|---|---|
| Two-axis review | Every subtask and the whole branch pass separate Standards and Spec reviews |
| Pipeline-owned states | Users can only create tasks or move them to `new` or `todo`; review, completion, and merge states are set by the pipeline. Branch, worktree, and merge fields cannot be set through the API |
| Merge approval | `human` approval requires a maintainer; the `llm` gate merges only on an explicit approval and otherwise asks a human |
| Safe local merge | Refused while the working directory has uncommitted changes to tracked files; the previously checked-out branch is restored |

## 4. Accounts and API

| Control | Effect |
|---|---|
| Passwords | scrypt (N=16384, r=8, p=1) with a random salt; constant-time comparison; login runs scrypt even for unknown usernames |
| Brute force | 10 requests per minute per IP on sign-in and setup; a username is locked for one minute after 5 failures |
| Sessions | Random 32-byte IDs in an `HttpOnly`, `SameSite=Lax` cookie, 7-day expiry, removed on password change or when a user is disabled |
| CSRF | Every state-changing request with a session cookie needs the `x-csrf-token` header bound to the session |
| API keys | Random, stored as SHA-256 hashes, sent as `Authorization: Bearer`; they act with their user's permissions |
| Project roles | Every project route checks the caller's role (viewer, contributor, maintainer, owner) |
| Live updates (SSE) | Events are filtered by the caller's projects; session and permissions are re-checked every 15 seconds |
| Host paths | Only administrators can create projects or set working directories, docs folders, git remotes, and HiveVault URLs |
| Secrets at rest | LLM and HiveVault API keys are encrypted with AES-256-GCM using `MASTER_KEY` |
| Rendering | Markdown is rendered with raw HTML disabled |

## 5. Operator responsibilities

| Item | Why |
|---|---|
| Create the first administrator right after the first start | The setup page is open to anyone until an account exists |
| Set `MASTER_KEY` and keep a copy | Without it, a development key protects stored secrets |
| Use TLS for remote access | The server speaks plain HTTP; put a reverse proxy with TLS in front |
| Restrict `/metrics` | It is unauthenticated |
| Choose the LLM server | Prompts contain your code and documentation; with a local server they never leave your network |
| Keep backups | See the [operator guide](../guides/operator.md), §2 |

## 6. Reporting a vulnerability

Do not open a public issue for a vulnerability. Contact the maintainers privately through the repository's security advisory feature on GitHub.
