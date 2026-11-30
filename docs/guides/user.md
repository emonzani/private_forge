# User Guide

This guide explains how to turn an idea or a bug report into reviewed, merged code with Private Forge. Your administrator gives you an account and a role in one or more projects ([administrator guide](administrator.md), §5).

## 1. First sign-in

Open the address your administrator gave you and sign in with your username and password. Your session lasts 7 days. The buttons at the bottom of the sidebar switch the color theme (dark or light) and the language (English or Italian).

## 2. The screen

| Area | Content |
|---|---|
| Sidebar | Project selector; **Workspace**: Kanban, Trajectory, Dashboards; **Knowledge**: Glossary, ADRs, Retrospectives; **Settings** |
| Live indicator | "Live SSE" means the page receives updates in real time; the board refreshes by itself |
| Kanban | Seven columns, one per task state (§4) |

## 3. Creating a task: the wizard

Click **+ New Task**. The wizard has nine steps. The draft is saved from step 3 on: if you close the wizard, the task stays on the board as a draft, and you can edit it or move it to Todo from the inspector (§5).

### 3.1 Feature, refactor, or chore

| Step | What happens | Your part |
|---|---|---|
| 1. Metadata | Title, **type**, priority, base branch, labels, extra files to show the model | Pick the type: `Feature`, `Bug`, `Refactor`, or `Chore`. The type cannot change after step 2 |
| 2. Todo | Free-text description | Describe the goal and constraints |
| 3. Grill chat | The model interviews you: numbered questions, each with a recommended answer. It reads the repository to answer what the code can answer, records new domain terms in the glossary, and proposes the **test seams** (where tests will exercise the change) | Answer, or reply "yes" to accept recommendations. Confirm or change the seams |
| 4. Review todo | The conversation is rewritten into a precise task description | Edit if needed. For a change that fits one agent session, click **Small change: skip spec & tickets** to go straight to step 9 |
| 5–6. Spec | The `to-spec` skill writes a specification from the conversation, using the confirmed seams | Read the seams and the out-of-scope section: they are the cheapest place to catch a wrong decision |
| 7–8. Subtasks | The `to-tickets` skill slices the spec into vertical, demoable subtasks with acceptance criteria and **blocked-by** links | Merge, split, edit, or delete subtasks; fix acceptance criteria and blocked-by links |
| 9. Finish | | **Save as New (Draft)** or **Save & Move to Todo** |

### 3.2 Bug

Choose **Bug** in step 1. The wizard follows the `diagnosing-bugs` skill:

| Step | Difference |
|---|---|
| 3. Bug intake | Questions about the exact symptom, expected behaviour, reproduction steps, environment, last known-good state, and how to observe the failure automatically |
| 4–6. Bug report | A factual report; anything not stated is marked "unknown". No fix is proposed |
| 7–8. Fix ticket | One "Diagnose and fix" subtask with fixed acceptance criteria: reproduce first, regression test, no debug leftovers, root cause in the commit message |

The more precisely you describe how to reproduce the bug, the better the result. If the agent cannot reproduce it, the task pauses and tells you what it needs.

## 4. Task lifecycle

Moving a task to **Todo** starts the pipeline. You only act on drafts, paused tasks, and merge approvals.

| Column | What the pipeline does |
|---|---|
| New (Draft) | Nothing. Drafts are never picked up |
| Todo | Creates the branch `<prefix><task code>` and an isolated git worktree |
| In Progress | For each subtask, in blocked-by order: an **implement** agent (or **diagnose** for bugs) writes code and tests in the worktree and commits; then two reviewers check it, **Standards** (repository conventions) and **Spec** (does it do what was asked). Up to 3 rounds per subtask |
| Review | The whole branch is reviewed the same way. Findings become new subtasks and the task returns to In Progress, up to 3 rounds |
| Completed | Merge according to the project's policy: waits for a human (**Approve & Merge**) or for the LLM gate |
| Retro | After a hard run (failed runs, repeated reviews, pauses, a human send-back) or any bug fix, a retrospective proposes improvements to checks, standards, and documentation. Smooth runs skip it |
| Done | Finished |

When a limit is reached or something fails, the task is **paused** and its card shows the reason. Fix the cause, then click **Resume**.

## 5. The task card and the inspector

The card shows the code, priority, type (if not Feature), labels, the pause reason, and the subtasks. On a computer, the card's buttons appear when you point at it.

Click a card to open the **inspector**:

| Tab | Content |
|---|---|
| Overview | Description, specification, acceptance criteria; **Edit** for drafts and subtasks |
| Subtasks | Subtasks with their state; click one to open it |
| Grill chat | The wizard conversation |
| Runs | Every agent run of the task |

Buttons at the bottom: **Move to Todo (Start)** for drafts, **Pause** / **Resume**, **Cancel Task** (removes the worktree; the branch stays), **Delete** for drafts and subtasks.

### Approving a merge

A task waiting for approval shows **Merge Approval Required** in the inspector (and an **Approve** badge on its card). Maintainers can:

- **Approve & Merge**: merge or open the pull request according to the project policy;
- type new instructions and click **Send Back**: a new subtask is created and the task returns to In Progress.

## 6. Trajectory

**Trajectory** lists agent runs, newest first, filtered by state. Select a run to see each step: the model's messages, every tool call with its output, and the final verdict. **Inspect Diff** shows the branch diff against the base branch.

Run names tell you the stage:

| Run | Meaning |
|---|---|
| `implement:DEMO-1.1` / `diagnose:DEMO-1.1` | Coding the subtask (diagnose for bugs) |
| `code-review:DEMO-1.1:standards` and `…:spec` | The two reviewers of that subtask. They run at the same time, so you see two runs |
| `task-review:DEMO-1:standards` and `…:spec` | The two reviewers of the whole branch |

## 7. Knowledge base

| Page | Content |
|---|---|
| Glossary | The project's domain terms, plus global terms shared by all projects. Agents read them in every prompt |
| ADRs | Architecture decisions: context, decision, consequences, status |
| Retrospectives | Findings from hard runs, with recommendations |

Keep glossary terms short and free of implementation detail. Record an ADR only for a decision that is hard to reverse, surprising without context, and a real trade-off.

## 8. Tips

- Write tasks as outcomes, not as instructions to edit specific files.
- Answer the grill questions precisely: decisions that are not glossary terms or ADRs live only in the conversation and reach the spec through it.
- Prefer small tasks. A change that fits one agent session does not need a spec or subtasks.
- Read review findings before acting on them: each one cites the rule or spec line it is based on.
