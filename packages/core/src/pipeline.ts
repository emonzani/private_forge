import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { Db } from "@pforge/db";
import { LLM_PRIORITY, type LlmService } from "@pforge/llm";
import { badRequest, conflict, logger } from "@pforge/shared";
import { runAgent } from "./agent.ts";
import type { EventBus } from "./events.ts";
import { branchDiff, createWorktree, diffStat, executeMerge, removeWorktree } from "./git.ts";
import type { KnowledgeService, RetroFinding } from "./knowledge.ts";
import type { Project, ProjectService } from "./projects.ts";
import type { SkillRegistry } from "./skills.ts";
import type { Task, TaskService } from "./tasks.ts";

const log = logger("pipeline");

const PRIORITY_WEIGHT: Record<string, number> = { urgent: 4, high: 3, medium: 2, low: 1 };
const MAX_SUBTASK_REVIEW_ROUNDS = 3;

/**
 * Automated durable task pipeline & scheduler.
 *
 * Lifecycle:
 * - `new`: Draft only (never picked up automatically).
 * - `todo` -> `in_progress`: Creates `feature-<code>` branch + worktree.
 * - `in_progress`: For each subtask (respecting `blockedBy`): `implement` -> `code-review` loop.
 *                  When all subtasks are `done`, moves task to `review`.
 * - `review`: Runs whole-task `code-review` against `baseBranch...HEAD` & `specMd`.
 *             OK -> `completed`. KO -> opens new correction subtasks & returns to `in_progress`.
 * - `completed`: Runs merge policy (`local`, `remote-direct`, `remote-pr`, `remote-mr`) with `human` or `llm` approval.
 *                Human can approve OR provide new instructions & return to `in_progress`.
 *                After merge -> `retro`.
 * - `retro`: Runs `retro` skill, stores retrospective -> `done`.
 */
export class TaskPipeline {
  private activeControllers = new Map<string, AbortController>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;

  constructor(
    private db: Db,
    private llm: LlmService,
    private projects: ProjectService,
    private tasks: TaskService,
    private knowledge: KnowledgeService,
    private skills: SkillRegistry,
    private events: EventBus,
    private dataDir: string,
  ) {}

  async start(pollMs = 4000): Promise<void> {
    await this.recoverInterruptedRuns();
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), pollMs);
    void this.tick();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    for (const ac of this.activeControllers.values()) ac.abort(new Error("Server shutting down"));
    this.activeControllers.clear();
  }

  private async recoverInterruptedRuns(): Promise<void> {
    // Mark any leftover 'running' runs from a previous crash as 'paused' so tasks resume cleanly
    const stale = await this.db.query<{ id: string; task_id: string }>(`select id, task_id from runs where status = 'running'`);
    for (const r of stale) {
      await this.db.query(`update runs set status = 'paused', error = 'Interrupted by restart; ready to resume', updated_at = now() where id = $1`, [r.id]);
      log.info("recovered interrupted run", { runId: r.id, taskId: r.task_id });
    }
  }

  getActiveTaskIds(): string[] {
    return [...this.activeControllers.keys()];
  }

  async pauseTask(taskId: string, actor: string): Promise<Task> {
    const ac = this.activeControllers.get(taskId);
    if (ac) {
      ac.abort(new Error("Paused by user"));
      this.activeControllers.delete(taskId);
    }
    return this.tasks.update(taskId, { paused: true }, actor);
  }

  async resumeTask(taskId: string, actor: string): Promise<Task> {
    const updated = await this.tasks.update(taskId, { paused: false }, actor);
    void this.tick();
    return updated;
  }

  async cancelTask(taskId: string, actor: string): Promise<Task> {
    const ac = this.activeControllers.get(taskId);
    if (ac) {
      ac.abort(new Error("Cancelled by user"));
      this.activeControllers.delete(taskId);
    }
    const task = await this.tasks.get(taskId);
    if (task.worktreePath) {
      const project = await this.projects.get(task.projectId);
      await removeWorktree(project.workingDir, task.worktreePath).catch(() => {});
    }
    return this.tasks.update(taskId, { status: "cancelled", paused: false }, actor);
  }

  /** Aborts any active pipeline execution and removes the worktree for a task being deleted. */
  async stopAndCleanupTask(taskId: string): Promise<void> {
    const ac = this.activeControllers.get(taskId);
    if (ac) {
      ac.abort(new Error("Task deleted"));
      this.activeControllers.delete(taskId);
    }
    const task = await this.tasks.get(taskId).catch(() => null);
    if (task?.worktreePath) {
      const project = await this.projects.get(task.projectId).catch(() => null);
      if (project) await removeWorktree(project.workingDir, task.worktreePath).catch(() => {});
    }
  }

  /** Aborts all active pipeline runs and cleans up worktrees for a project being deleted. */
  async stopProjectTasks(projectId: string): Promise<void> {
    const rows = await this.db.query<{ id: string; worktree_path: string | null }>(
      `select id, worktree_path from tasks where project_id = $1 and parent_id is null`,
      [projectId],
    );
    const project = await this.projects.get(projectId).catch(() => null);
    for (const r of rows) {
      const ac = this.activeControllers.get(r.id);
      if (ac) {
        ac.abort(new Error("Project deleted"));
        this.activeControllers.delete(r.id);
      }
      if (r.worktree_path && project) {
        await removeWorktree(project.workingDir, r.worktree_path).catch(() => {});
      }
    }
  }

  /** Human approval on a `completed` task waiting for merge approval. */
  async approveMerge(taskId: string, actor: string): Promise<Task> {
    if (this.activeControllers.has(taskId)) {
      throw conflict("Task is currently busy (merge or pipeline already running)");
    }
    const task = await this.tasks.get(taskId);
    if (task.status !== "completed" || task.mergeStatus !== "awaiting_human") {
      throw badRequest(`Task is not awaiting merge approval (status=${task.status}, mergeStatus=${task.mergeStatus})`);
    }
    const project = await this.projects.get(task.projectId);
    const ac = new AbortController();
    this.activeControllers.set(taskId, ac);
    try {
      await this.tasks.update(taskId, { mergeStatus: "merging" }, actor);
      await this.performMergeAndAdvance(task, project, actor);
      return this.tasks.get(taskId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.tasks
        .update(taskId, { mergeStatus: "awaiting_human", reviewFeedback: `Merge failed: ${msg}` }, "system")
        .catch(() => {});
      throw err;
    } finally {
      this.activeControllers.delete(taskId);
    }
  }

  /** Human rejects merge in `completed` state, provides new instructions, and sends back to `in_progress`. */
  async requestChangesFromCompleted(taskId: string, feedback: string, actor: string): Promise<Task> {
    const task = await this.tasks.get(taskId);
    await this.tasks.create({
      projectId: task.projectId,
      parentId: task.id,
      title: `Address review feedback`,
      priority: task.priority,
      todoMd: feedback,
      acceptanceCriteria: ["Implement all requested changes from human review"],
      status: "todo",
      createdBy: actor,
    });
    const updated = await this.tasks.update(
      task.id,
      { status: "in_progress", paused: false, reviewFeedback: feedback, mergeStatus: "changes_requested" },
      actor,
    );
    void this.tick();
    return updated;
  }

  private async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      // Find root tasks ready to run: todo, in_progress, review, completed (non-human-waiting), retro
      const rows = await this.db.query<{ id: string; status: string; priority: string; merge_status: string }>(
        `select id, status, priority, merge_status from tasks
         where parent_id is null
           and paused = false
           and status in ('todo', 'in_progress', 'review', 'completed', 'retro')
         order by created_at asc`,
      );
      rows.sort((a, b) => (PRIORITY_WEIGHT[b.priority] ?? 0) - (PRIORITY_WEIGHT[a.priority] ?? 0));

      for (const row of rows) {
        if (this.activeControllers.has(row.id)) continue;
        if (row.status === "completed" && (row.merge_status === "awaiting_human" || row.merge_status === "merging")) continue;

        const ac = new AbortController();
        this.activeControllers.set(row.id, ac);
        void this.driveTask(row.id, ac.signal).finally(() => {
          this.activeControllers.delete(row.id);
        });
      }
    } catch (err) {
      log.error("scheduler tick error", { err: String(err) });
    } finally {
      this.ticking = false;
    }
  }

  private async driveTask(taskId: string, signal: AbortSignal): Promise<void> {
    try {
      while (!signal.aborted) {
        const task = await this.tasks.get(taskId);
        if (task.paused || task.status === "new" || task.status === "done" || task.status === "cancelled") {
          return;
        }
        const project = await this.projects.get(task.projectId);

        if (task.status === "todo") {
          await this.handleTodo(task, project);
        } else if (task.status === "in_progress") {
          await this.handleInProgress(task, project, signal);
        } else if (task.status === "review") {
          await this.handleReview(task, project, signal);
        } else if (task.status === "completed") {
          const waited = await this.handleCompleted(task, project, signal);
          if (waited) return; // Waiting for human approval
        } else if (task.status === "retro") {
          await this.handleRetro(task, project, signal);
          return;
        } else {
          return;
        }
      }
    } catch (err) {
      if (signal.aborted) return;
      const msg = err instanceof Error ? err.message : String(err);
      log.error("task pipeline error", { taskId, err: msg });
      await this.tasks.update(taskId, { paused: true, reviewFeedback: `Paused due to error: ${msg}` }, "system").catch(() => {});
    }
  }

  /** Guarantees an isolated worktree exists on the task's feature branch before running implement/review agents. */
  private async ensureTaskWorktree(task: Task, project: Project): Promise<string> {
    if (task.worktreePath && existsSync(task.worktreePath)) {
      return task.worktreePath;
    }
    const baseBranch = task.baseBranch || project.mainBranch;
    const featureBranch = task.featureBranch || `${project.featurePrefix}${task.code.toLowerCase()}`;
    const wtRoot = resolve(this.dataDir, "worktrees", project.id);
    const worktreePath = await createWorktree({
      repoDir: project.workingDir,
      worktreeRoot: wtRoot,
      baseBranch,
      featureBranch,
    });
    await this.tasks.update(task.id, { featureBranch, worktreePath }, "system");
    return worktreePath;
  }

  private async handleTodo(task: Task, project: Project): Promise<void> {
    const baseBranch = task.baseBranch || project.mainBranch;
    const featureBranch = task.featureBranch || `${project.featurePrefix}${task.code.toLowerCase()}`;
    const wtRoot = resolve(this.dataDir, "worktrees", project.id);
    const worktreePath = await createWorktree({
      repoDir: project.workingDir,
      worktreeRoot: wtRoot,
      baseBranch,
      featureBranch,
    });

    await this.tasks.update(
      task.id,
      { status: "in_progress", featureBranch, worktreePath, attempt: task.attempt + 1 },
      "system",
    );
  }

  private async handleInProgress(task: Task, project: Project, signal: AbortSignal): Promise<void> {
    const workDir = await this.ensureTaskWorktree(task, project);
    const baseBranch = task.baseBranch || project.mainBranch;
    let subtasks = task.subtasks ?? [];

    // If user moved a task to todo without subtasks, create a single default subtask
    if (subtasks.length === 0) {
      const sub = await this.tasks.create({
        projectId: task.projectId,
        parentId: task.id,
        title: task.title,
        priority: task.priority,
        todoMd: task.specMd || task.todoMd,
        status: "todo",
      });
      subtasks = [sub];
    }

    const implSkill = this.skills.compose("implement");
    const reviewSkill = this.skills.compose("code-review");
    const readDocs = () => this.projects.readProjectDocs(project.id, 12_000);

    while (!signal.aborted) {
      const fresh = await this.tasks.get(task.id);
      if (fresh.paused || fresh.status !== "in_progress") return;
      const subs = fresh.subtasks ?? [];
      const doneIds = new Set(subs.filter((s) => s.status === "done").map((s) => s.id));

      if (subs.every((s) => s.status === "done")) {
        await this.tasks.update(task.id, { status: "review" }, "system");
        return;
      }

      // Pick next ready subtask whose blockers are all done
      const next = subs.find(
        (s) => s.status !== "done" && s.status !== "cancelled" && s.blockedBy.every((b) => doneIds.has(b)),
      );
      if (!next) {
        await this.tasks.update(task.id, { paused: true, reviewFeedback: "No runnable subtask found (check blockedBy cycle)" }, "system");
        return;
      }

      await this.tasks.update(next.id, { status: "in_progress" }, "system");
      let feedback = next.reviewFeedback || "";
      let passed = false;

      for (let round = 1; round <= MAX_SUBTASK_REVIEW_ROUNDS; round++) {
        if (signal.aborted) return;

        // Refresh glossary & ADRs so subsequent subtasks see terms/ADRs recorded by earlier ones
        const freshGlossary = await this.knowledge.formatGlossaryPrompt(project.id);
        const freshAdrs = await this.knowledge.formatAdrsPrompt(project.id);

        // 1. Implement subtask
        await runAgent({
          db: this.db,
          llm: this.llm,
          events: this.events,
          knowledge: this.knowledge,
          dataDir: this.dataDir,
          projectId: project.id,
          taskId: task.id,
          subtaskId: next.id,
          endpointId: project.llmEndpointId,
          stage: `implement:${next.code}`,
          workDir,
          trustedRepoRoot: project.workingDir,
          allowWrite: true,
          readDocs,
          signal,
          systemPrompt: [
            implSkill,
            `Glossary:\n${freshGlossary}`,
            `ADRs:\n${freshAdrs}`,
            "Implement the subtask cleanly in the workspace, run tests/typechecks with `bash`, record any glossary terms or ADRs in Private Forge's Knowledge Base using `glossary_upsert` / `adr_create` (do NOT create standalone GLOSSARY.md or docs/adr/*.md files), commit with `git_commit`, then call `finish`.",
          ].join("\n\n"),
          userPrompt: [
            `Parent Task: ${task.code} — ${task.title}`,
            `Spec:\n${task.specMd || task.todoMd}`,
            `Subtask: ${next.code} — ${next.title}`,
            `Details:\n${next.todoMd}`,
            next.acceptanceCriteria.length ? `Acceptance Criteria:\n- ${next.acceptanceCriteria.join("\n- ")}` : "",
            feedback ? `Previous Code Review Feedback to Fix:\n${feedback}` : "",
          ]
            .filter(Boolean)
            .join("\n\n"),
        });

        // 2. Code review of subtask (refresh Knowledge Base snapshot so reviewer sees glossary_upsert / adr_create records)
        await this.tasks.update(next.id, { status: "review" }, "system");
        const diff = await branchDiff(workDir, baseBranch);
        const revGlossary = await this.knowledge.formatGlossaryPrompt(project.id);
        const revAdrs = await this.knowledge.formatAdrsPrompt(project.id);
        const rev = await runAgent({
          db: this.db,
          llm: this.llm,
          events: this.events,
          dataDir: this.dataDir,
          projectId: project.id,
          taskId: task.id,
          subtaskId: next.id,
          endpointId: project.llmEndpointId,
          stage: `code-review:${next.code}`,
          workDir,
          trustedRepoRoot: project.workingDir,
          allowWrite: false,
          readDocs,
          maxSteps: 14,
          signal,
          systemPrompt: [
            reviewSkill,
            "Note: Project Glossary and ADRs are stored in Private Forge's Knowledge Base database (provided below), NOT in standalone `GLOSSARY.md` or `docs/adr/*.md` files. Verify any glossary/ADR requirements against the Private Forge Knowledge Base snapshot below — do NOT fail review because those files were not modified in git.",
            "Review the subtask implementation along Standards and Spec axes. Keep your review focused (use at most 3–5 tool calls) and call `finish` promptly with ok=true if acceptable, or ok=false with concrete actionable findings in `details`.",
          ].join("\n\n"),
          userPrompt: [
            `Subtask ${next.code}: ${next.title}`,
            `Requirements:\n${next.todoMd}`,
            `Private Forge Knowledge Base — Current Glossary:\n${revGlossary}`,
            `Private Forge Knowledge Base — Current ADRs:\n${revAdrs}`,
            `Diff (${baseBranch}...HEAD):\n\`\`\`diff\n${diff}\n\`\`\``,
          ].join("\n\n"),
        });

        if (rev.ok) {
          passed = true;
          await this.tasks.update(next.id, { status: "done", reviewFeedback: rev.summary }, "system");
          break;
        }
        feedback = `${rev.summary}\n${rev.details}`;
        await this.tasks.update(next.id, { status: "in_progress", reviewFeedback: feedback }, "system");
      }

      if (!passed) {
        await this.tasks.update(
          task.id,
          { paused: true, reviewFeedback: `Subtask ${next.code} failed code review after ${MAX_SUBTASK_REVIEW_ROUNDS} rounds:\n${feedback}` },
          "system",
        );
        return;
      }
    }
  }

  private async handleReview(task: Task, project: Project, signal: AbortSignal): Promise<void> {
    const workDir = await this.ensureTaskWorktree(task, project);
    const baseBranch = task.baseBranch || project.mainBranch;
    const diff = await branchDiff(workDir, baseBranch);
    const stat = await diffStat(workDir, baseBranch);
    const reviewSkill = this.skills.compose("code-review");
    const revGlossary = await this.knowledge.formatGlossaryPrompt(project.id);
    const revAdrs = await this.knowledge.formatAdrsPrompt(project.id);

    const rev = await runAgent({
      db: this.db,
      llm: this.llm,
      events: this.events,
      dataDir: this.dataDir,
      projectId: project.id,
      taskId: task.id,
      endpointId: project.llmEndpointId,
      stage: `task-review:${task.code}`,
      workDir,
      trustedRepoRoot: project.workingDir,
      allowWrite: false,
      readDocs: () => this.projects.readProjectDocs(project.id, 12_000),
      maxSteps: 16,
      signal,
      systemPrompt: [
        reviewSkill,
        "Note: Project Glossary and ADRs are stored in Private Forge's Knowledge Base database (provided below), NOT in standalone `GLOSSARY.md` or `docs/adr/*.md` files. Verify glossary/ADR requirements against the Private Forge Knowledge Base snapshot below — do NOT fail review because those files were not modified in git.",
        "Perform a full-task two-axis code review (Standards + Spec). Keep tool calls concise and call `finish` promptly with ok=true if ready to complete, or ok=false with `details` and `newSubtasks` (list of corrective subtasks) if changes are required.",
      ].join("\n\n"),
      userPrompt: [
        `Task ${task.code}: ${task.title}`,
        `Specification:\n${task.specMd || task.todoMd}`,
        `Private Forge Knowledge Base — Current Glossary:\n${revGlossary}`,
        `Private Forge Knowledge Base — Current ADRs:\n${revAdrs}`,
        `Diff Stat:\n${stat}`,
        `Diff:\n\`\`\`diff\n${diff}\n\`\`\``,
      ].join("\n\n"),
    });

    if (rev.ok) {
      await this.tasks.update(task.id, { status: "completed", reviewFeedback: rev.summary, mergeStatus: "pending" }, "system");
      return;
    }

    // Review KO: open corrective subtasks and return to in_progress
    const rawList =
      rev.newSubtasks && rev.newSubtasks.length > 0
        ? rev.newSubtasks
        : [{ title: `Fix task review findings`, todoMd: `${rev.summary}\n\n${rev.details}`, acceptanceCriteria: ["Resolve all code review findings"] }];

    for (const item of rawList) {
      const title = String(item?.title || "Fix task review findings").trim() || "Fix task review findings";
      const todoMd = String(item?.todoMd || rev.details || rev.summary).trim();
      const acceptanceCriteria = Array.isArray(item?.acceptanceCriteria) ? item.acceptanceCriteria.map(String) : [];
      await this.tasks.create({
        projectId: project.id,
        parentId: task.id,
        title,
        priority: task.priority,
        todoMd,
        acceptanceCriteria,
        status: "todo",
      });
    }
    await this.tasks.update(task.id, { status: "in_progress", reviewFeedback: `${rev.summary}\n${rev.details}` }, "system");
  }

  private async handleCompleted(task: Task, project: Project, signal: AbortSignal): Promise<boolean> {
    if (project.mergePolicy.approval === "human") {
      if (task.mergeStatus !== "awaiting_human") {
        await this.tasks.update(task.id, { mergeStatus: "awaiting_human" }, "system");
      }
      return true; // Wait for human approval or change request
    }

    // LLM approval gate
    const workDir = task.worktreePath || project.workingDir;
    const baseBranch = task.baseBranch || project.mainBranch;
    const stat = await diffStat(workDir, baseBranch);
    const res = await this.llm.chat({
      endpointId: project.llmEndpointId ?? undefined,
      messages: [
        {
          role: "system",
          content: "You are a release gatekeeper. Reply with JSON {\"approved\": true|false, \"reason\": \"...\"}.",
        },
        {
          role: "user",
          content: `Task ${task.code}: ${task.title}\nReview summary: ${task.reviewFeedback ?? "passed"}\nDiff stat:\n${stat}`,
        },
      ],
      priority: LLM_PRIORITY.TASK,
      purpose: "merge:llm-approval",
      projectId: project.id,
      taskId: task.id,
      signal,
    });

    let approved = true;
    try {
      const m = res.content.match(/\{[\s\S]*\}/);
      if (m) approved = Boolean((JSON.parse(m[0]) as { approved?: boolean }).approved);
    } catch {
      approved = !/\bfalse\b/i.test(res.content);
    }

    if (!approved) {
      await this.tasks.update(task.id, { mergeStatus: "awaiting_human", reviewFeedback: `LLM merge gate declined: ${res.content}` }, "system");
      return true;
    }

    await this.performMergeAndAdvance(task, project, "llm");
    return false;
  }

  private async performMergeAndAdvance(task: Task, project: Project, actor: string): Promise<void> {
    const baseBranch = task.baseBranch || project.mainBranch;
    const featureBranch = task.featureBranch || `${project.featurePrefix}${task.code.toLowerCase()}`;
    if (task.worktreePath) {
      await removeWorktree(project.workingDir, task.worktreePath).catch(() => {});
    }

    const result = await executeMerge({
      projectId: project.id,
      repoDir: project.workingDir,
      baseBranch,
      featureBranch,
      policy: project.mergePolicy,
      title: `${task.code}: ${task.title}`,
      body: task.specMd || task.todoMd,
    });

    await this.tasks.update(
      task.id,
      {
        status: "retro",
        mergeStatus: "merged",
        mergeResult: result,
        worktreePath: null,
      },
      actor,
    );
  }

  private async handleRetro(task: Task, project: Project, signal: AbortSignal): Promise<void> {
    const retroSkill = this.skills.compose("retro");
    const events = await this.tasks.listEvents(task.id);
    const runs = await this.db.query<{ id: string; stage: string; status: string; step_index: number; error: string | null }>(
      `select id, stage, status, step_index, error from runs where task_id = $1 order by started_at asc`,
      [task.id],
    );
    const checkpoints = await this.db.query<{ stage: string; step_index: number; kind: string; tool_name: string | null; payload: unknown }>(
      `select r.stage, c.step_index, c.kind, c.tool_name, c.payload
       from run_checkpoints c
       join runs r on r.id = c.run_id
       where r.task_id = $1 and (c.kind = 'finish' or (c.kind = 'tool' and c.payload::text ilike '%EXIT%'))
       order by c.created_at asc
       limit 30`,
      [task.id],
    );

    const retroMessages = [
      {
        role: "system" as const,
        content: [
          retroSkill,
          "You have NO tools available in this call. NEVER emit `<tool_call>`, `<function=...>`, or XML tags.",
          "All session logs, runs, checkpoints, tool failures, and review outcomes are ALREADY provided in the user message below.",
          "Analyze the completed task lifecycle and output ONLY valid JSON (optionally inside ```json ... ```) with shape: {\"summary\": \"...\", \"findings\": [{\"category\": \"Navigation|Automated checks|Coding standards|Tool economy|Information access\", \"severity\": \"high|medium|low\", \"title\": \"...\", \"recommendation\": \"...\"}], \"markdown\": \"full markdown report\"}.",
        ].join("\n\n"),
      },
      {
        role: "user" as const,
        content: [
          `Task ${task.code}: ${task.title}`,
          `Subtasks: ${(task.subtasks ?? []).map((s) => `${s.code} ${s.title} (${s.status})`).join("; ")}`,
          `Runs (${runs.length}): ${JSON.stringify(runs)}`,
          `Key Checkpoints (verdicts & tool errors): ${JSON.stringify(checkpoints).slice(0, 10_000)}`,
          `Events: ${JSON.stringify(events.slice(0, 30))}`,
          `Review Feedback: ${task.reviewFeedback ?? "none"}`,
        ].join("\n\n"),
      },
    ];

    let res = await this.llm.chat({
      endpointId: project.llmEndpointId ?? undefined,
      messages: retroMessages,
      priority: LLM_PRIORITY.BACKGROUND,
      purpose: "retro",
      projectId: project.id,
      taskId: task.id,
      signal,
    });

    if (/<tool_call\b|<function\s*=/i.test(res.content)) {
      res = await this.llm.chat({
        endpointId: project.llmEndpointId ?? undefined,
        messages: [
          ...retroMessages,
          { role: "assistant" as const, content: res.content },
          {
            role: "user" as const,
            content:
              "ERROR: No tools are attached in this step. Do NOT emit `<tool_call>` or `<function=...>`. Output ONLY the requested JSON object using the session data already provided above.",
          },
        ],
        priority: LLM_PRIORITY.BACKGROUND,
        purpose: "retro",
        projectId: project.id,
        taskId: task.id,
        signal,
      });
    }

    let summary = `Retrospective for ${task.code}`;
    let findings: RetroFinding[] = [];
    let markdown = res.content;
    try {
      const m = res.content.match(/\{[\s\S]*\}/);
      if (m) {
        const parsed = JSON.parse(m[0]) as { summary?: string; findings?: RetroFinding[]; markdown?: string };
        if (parsed.summary) summary = parsed.summary;
        if (Array.isArray(parsed.findings)) findings = parsed.findings;
        if (parsed.markdown) markdown = parsed.markdown;
      }
    } catch {
      /* keep raw markdown */
    }

    await this.knowledge.createRetro({
      projectId: project.id,
      taskId: task.id,
      title: `${task.code}: ${task.title}`,
      summary,
      findings,
      markdown,
    });

    await this.tasks.update(task.id, { status: "done" }, "system");
  }
}
