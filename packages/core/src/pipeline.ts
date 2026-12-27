import { existsSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { Db } from "@pforge/db";
import { LLM_PRIORITY, type LlmService } from "@pforge/llm";
import { badRequest, conflict, logger, type SandboxConfig } from "@pforge/shared";
import { runAgent } from "./agent.ts";
import type { User } from "./auth.ts";
import type { EventBus } from "./events.ts";
import { branchDiff, createWorktree, diffStat, executeMerge, removeWorktree } from "./git.ts";
import type { KnowledgeService, RetroFinding } from "./knowledge.ts";
import type { Project, ProjectService } from "./projects.ts";
import type { SkillRegistry } from "./skills.ts";
import type { Task, TaskService } from "./tasks.ts";
import { BUG_ACCEPTANCE_CRITERIA } from "./wizard.ts";
import { describeRepoGuardrails } from "./guardrails.ts";

const log = logger("pipeline");

function isInside(root: string, path: string): boolean {
  const rel = relative(resolve(root), resolve(path));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

const PRIORITY_WEIGHT: Record<string, number> = { urgent: 4, high: 3, medium: 2, low: 1 };
const MAX_SUBTASK_REVIEW_ROUNDS = 3;
const MAX_TASK_REVIEW_ROUNDS = 3;

const KB_REVIEW_NOTE =
  "Note: Project Glossary and ADRs are stored in Private Forge's Knowledge Base database (snapshot below), NOT in `GLOSSARY.md` or `docs/adr/*.md`. Do not fail the review because those files were not modified in git.";

/** Reasons a finished task is worth a retro; empty means the run was smooth and retro is skipped. */
export function retroSignals(
  task: Pick<Task, "type">,
  runs: Array<{ stage: string; status: string }>,
  events: Array<{ eventType: string; actor: string; fromStatus: string | null; toStatus: string | null }>,
): string[] {
  const reasons: string[] = [];
  if (task.type === "bug") reasons.push("bug fix: ask what would have prevented it");
  const failed = runs.filter((r) => r.status === "failed").length;
  if (failed) reasons.push(`${failed} failed agent run(s)`);
  const reviewsPerStage = new Map<string, number>();
  for (const r of runs) {
    if (/^(code-review|task-review):.*:spec$/.test(r.stage)) reviewsPerStage.set(r.stage, (reviewsPerStage.get(r.stage) ?? 0) + 1);
  }
  const repeated = [...reviewsPerStage.entries()].filter(([, n]) => n > 1);
  if (repeated.length) reasons.push(`review needed several rounds (${repeated.map(([s, n]) => `${s} ×${n}`).join(", ")})`);
  if (events.some((e) => e.eventType === "paused" && e.actor === "system")) reasons.push("pipeline paused the task on an error or a limit");
  if (events.some((e) => e.eventType === "status_changed" && e.fromStatus === "completed" && e.toStatus === "in_progress")) {
    reasons.push("a human sent the task back with new instructions");
  }
  return reasons;
}

function sectionBetween(text: string, start: string, end: string): string {
  const i = text.indexOf(start);
  if (i < 0) return "";
  const from = i + start.length;
  const j = text.indexOf(end, from);
  return text.slice(from, j < 0 ? undefined : j).trim();
}
/** Diagnosis needs room for loop building, minimising and instrumenting before the fix. */
const BUG_MAX_STEPS = 40;

const BUG_AGENT_DIRECTIVE = [
  "This subtask is a BUG. Run the `diagnosing-bugs` phases above in this workspace using your tools; nobody is available to answer questions during this run.",
  "- Phase 1: build the feedback loop with `bash` and show its red output before reading code for a theory.",
  "- Phase 3: write your 3–5 ranked, falsifiable hypotheses in a message, then continue with your own ranking.",
  "- Phase 5–6: commit with `git_commit`; the commit message must state the confirmed root-cause hypothesis. Remove every `[DEBUG-` log and throwaway harness before committing.",
  "- Record any glossary terms or ADRs with `glossary_upsert` / `adr_create` (not as files). A missing correct seam is an architecture finding: record it with `adr_create` (status `proposed`) and mention it in `finish`.",
  "- If you cannot build a feedback loop, do NOT guess a fix: call `finish` with ok=false, list what you tried in `details`, and say what you need (environment access, a redacted artifact, or permission for temporary instrumentation).",
  "- On success call `finish` with ok=true and `details` containing: the feedback-loop command, the confirmed hypothesis, and the regression test (or why no correct seam exists).",
].join("\n");

const BUG_REVIEW_DIRECTIVE =
  "This is a BUG fix produced with `diagnosing-bugs`. Besides Standards and Spec, fail the review (ok=false) if: the diff adds no regression test and the diagnosis report does not explain why no correct seam exists; any `[DEBUG-` instrumentation or throwaway harness remains in the diff; or the change fixes something other than the reported symptom.";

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
    private sandboxConfig?: SandboxConfig,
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
    // Runs left 'running' by a crash are never resumed: the task restarts its stage in a new run.
    // Close them as cancelled so they do not look resumable or stay "paused" forever.
    const stale = await this.db.query<{ id: string; task_id: string }>(`select id, task_id from runs where status = 'running'`);
    for (const r of stale) {
      await this.db.query(
        `update runs set status = 'cancelled', error = 'Interrupted by restart; the task restarts this stage in a new run', finished_at = now(), updated_at = now() where id = $1`,
        [r.id],
      );
      log.info("recovered interrupted run", { runId: r.id, taskId: r.task_id });
    }
    // The scheduler skips `merging` tasks, so a merge cut off by a crash must go back to a human or it hangs forever.
    const merging = await this.db.query<{ id: string }>(`select id from tasks where status = 'completed' and merge_status = 'merging'`);
    for (const t of merging) {
      await this.tasks.update(
        t.id,
        { mergeStatus: "awaiting_human", reviewFeedback: "The merge was interrupted by a restart. Check the base branch, then approve again." },
        "system",
      );
    }
  }

  /**
   * Aborts the task's run. The controller stays registered until the run has really stopped (its owner removes it):
   * dropping it here would let a resume start a second run in the same worktree.
   */
  private abortRun(taskId: string, reason: string): void {
    this.activeControllers.get(taskId)?.abort(new Error(reason));
  }

  /** Runs `fn` while holding the task, reserved before the first await so that two requests cannot both enter. */
  private async exclusive<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    if (this.activeControllers.has(taskId)) {
      throw conflict("Task is currently busy (merge or pipeline already running)");
    }
    this.activeControllers.set(taskId, new AbortController());
    try {
      return await fn();
    } finally {
      this.activeControllers.delete(taskId);
    }
  }

  getActiveTaskIds(): string[] {
    return [...this.activeControllers.keys()];
  }

  async pauseTask(taskId: string, actor: string): Promise<Task> {
    this.abortRun(taskId, "Paused by user");
    return this.tasks.update(taskId, { paused: true }, actor);
  }

  async resumeTask(taskId: string, actor: string): Promise<Task> {
    const updated = await this.tasks.update(taskId, { paused: false }, actor);
    void this.tick();
    return updated;
  }

  async cancelTask(taskId: string, actor: string): Promise<Task> {
    const task = await this.tasks.get(taskId);
    if (task.status === "done") throw conflict("Task is already done and cannot be cancelled");
    if (task.status === "completed" && task.mergeStatus === "merging") throw conflict("Task is being merged and cannot be cancelled");
    this.abortRun(taskId, "Cancelled by user");
    if (task.worktreePath) {
      const project = await this.projects.get(task.projectId);
      await removeWorktree(project.workingDir, task.worktreePath).catch(() => {});
    }
    return this.tasks.update(taskId, { status: "cancelled", paused: false }, actor);
  }

  /** Aborts any active pipeline execution and removes the worktree for a task being deleted. */
  async stopAndCleanupTask(taskId: string): Promise<void> {
    this.abortRun(taskId, "Task deleted");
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
      this.abortRun(r.id, "Project deleted");
      if (r.worktree_path && project) {
        await removeWorktree(project.workingDir, r.worktree_path).catch(() => {});
      }
    }
  }

  /** Human approval on a `completed` task waiting for merge approval. */
  async approveMerge(taskId: string, actor: string): Promise<Task> {
    return this.exclusive(taskId, async () => {
      const task = await this.tasks.get(taskId);
      if (task.status !== "completed" || task.mergeStatus !== "awaiting_human") {
        throw badRequest(`Task is not awaiting merge approval (status=${task.status}, mergeStatus=${task.mergeStatus})`);
      }
      const project = await this.projects.get(task.projectId);
      try {
        await this.tasks.update(taskId, { mergeStatus: "merging" }, actor);
        await this.performMergeAndAdvance(task, project, actor);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await this.tasks
          .update(taskId, { mergeStatus: "awaiting_human", reviewFeedback: `Merge failed: ${msg}` }, "system")
          .catch(() => {});
        throw err;
      }
      return this.tasks.get(taskId);
    });
  }

  /** Human rejects merge in `completed` state, provides new instructions, and sends back to `in_progress`. */
  async requestChangesFromCompleted(taskId: string, feedback: string, actor: Pick<User, "id" | "username">): Promise<Task> {
    const updated = await this.exclusive(taskId, async () => {
      const task = await this.tasks.get(taskId);
      if (task.status !== "completed" || task.mergeStatus !== "awaiting_human") {
        throw badRequest(`Changes can only be requested on a task awaiting merge approval (status=${task.status}, mergeStatus=${task.mergeStatus})`);
      }
      await this.tasks.create({
        projectId: task.projectId,
        parentId: task.id,
        title: `Address review feedback`,
        priority: task.priority,
        todoMd: feedback,
        acceptanceCriteria: ["Implement all requested changes from human review"],
        status: "todo",
        createdBy: actor.id,
      });
      return this.tasks.update(
        task.id,
        { status: "in_progress", paused: false, reviewFeedback: feedback, mergeStatus: "changes_requested" },
        actor.username,
      );
    });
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
          await this.handleTodo(task, project, signal);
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
    const wtRoot = resolve(this.dataDir, "worktrees", project.id);
    if (task.worktreePath && existsSync(task.worktreePath) && isInside(wtRoot, task.worktreePath)) {
      return task.worktreePath;
    }
    const baseBranch = task.baseBranch || project.mainBranch;
    const featureBranch = task.featureBranch || `${project.featurePrefix}${task.code.toLowerCase()}`;
    const worktreePath = await createWorktree({
      repoDir: project.workingDir,
      worktreeRoot: wtRoot,
      baseBranch,
      featureBranch,
    });
    await this.tasks.update(task.id, { featureBranch, worktreePath }, "system");
    return worktreePath;
  }

  private async handleTodo(task: Task, project: Project, signal: AbortSignal): Promise<void> {
    await this.ensureTaskWorktree(task, project);
    signal.throwIfAborted(); // a pause or cancel during the checkout must not be overwritten below
    await this.tasks.update(task.id, { status: "in_progress", attempt: task.attempt + 1 }, "system");
  }

  private async handleInProgress(task: Task, project: Project, signal: AbortSignal): Promise<void> {
    const workDir = await this.ensureTaskWorktree(task, project);
    const baseBranch = task.baseBranch || project.mainBranch;
    let subtasks = task.subtasks ?? [];

    const isBug = task.type === "bug";

    // If user moved a task to todo without subtasks, create a single default subtask
    if (subtasks.length === 0) {
      const sub = await this.tasks.create({
        projectId: task.projectId,
        parentId: task.id,
        title: isBug ? `Diagnose and fix: ${task.title}` : task.title,
        priority: task.priority,
        todoMd: task.specMd || task.todoMd,
        acceptanceCriteria: isBug ? BUG_ACCEPTANCE_CRITERIA : undefined,
        status: "todo",
      });
      subtasks = [sub];
    }

    // Bugs run the `diagnosing-bugs` loop instead of `implement` (its Phase 5 already covers the regression test).
    const implSkill = this.skills.compose(isBug ? "diagnosing-bugs" : "implement");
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

        // 1. Implement subtask (or diagnose and fix, for bugs)
        const impl = await runAgent({
          db: this.db,
          llm: this.llm,
          events: this.events,
          knowledge: this.knowledge,
          dataDir: this.dataDir,
          sandboxConfig: this.sandboxConfig,
          projectId: project.id,
          taskId: task.id,
          subtaskId: next.id,
          endpointId: project.llmEndpointId,
          stage: `${isBug ? "diagnose" : "implement"}:${next.code}`,
          workDir,
          trustedRepoRoot: project.workingDir,
          allowWrite: true,
          readDocs,
          maxSteps: isBug ? BUG_MAX_STEPS : undefined,
          signal,
          systemPrompt: [
            implSkill,
            `Glossary:\n${freshGlossary}`,
            `ADRs:\n${freshAdrs}`,
            isBug
              ? BUG_AGENT_DIRECTIVE
              : "Implement the subtask cleanly in the workspace, run tests/typechecks with `bash`, record any glossary terms or ADRs in Private Forge's Knowledge Base using `glossary_upsert` / `adr_create` (do NOT create standalone GLOSSARY.md or docs/adr/*.md files), commit with `git_commit`, then call `finish`.",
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

        signal.throwIfAborted();

        // diagnosing-bugs: no feedback loop means stop and ask for access or artifacts, never guess a fix.
        if (isBug && !impl.ok) {
          const blocked = `Diagnosis of ${next.code} stopped: ${impl.summary}\n${impl.details}`.trim();
          await this.tasks.update(next.id, { status: "in_progress", reviewFeedback: blocked }, "system");
          await this.tasks.update(task.id, { paused: true, reviewFeedback: blocked }, "system");
          return;
        }

        // 2. Two-axis code review of the subtask (Standards and Spec run as separate agents)
        await this.tasks.update(next.id, { status: "review" }, "system");
        const rev = await this.twoAxisReview({
          task,
          project,
          subtaskId: next.id,
          stage: `code-review:${next.code}`,
          scope: "subtask",
          workDir,
          baseBranch,
          readDocs,
          signal,
          isBug,
          header: `Subtask ${next.code}: ${next.title}`,
          spec: [
            `Requirements:\n${next.todoMd}`,
            next.acceptanceCriteria.length ? `Acceptance Criteria:\n- ${next.acceptanceCriteria.join("\n- ")}` : "",
          ]
            .filter(Boolean)
            .join("\n\n"),
          extraContext: isBug ? `Diagnosis report from the fixing agent:\n${impl.summary}\n${impl.details}` : "",
        });
        signal.throwIfAborted();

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
    const stat = await diffStat(workDir, baseBranch);

    const rev = await this.twoAxisReview({
      task,
      project,
      stage: `task-review:${task.code}`,
      scope: "task",
      workDir,
      baseBranch,
      readDocs: () => this.projects.readProjectDocs(project.id, 12_000),
      signal,
      isBug: task.type === "bug",
      header: `Task ${task.code}: ${task.title}`,
      spec: `Specification:\n${task.specMd || task.todoMd}`,
      extraContext: `Diff Stat:\n${stat}`,
    });
    signal.throwIfAborted();

    if (rev.ok) {
      await this.tasks.update(task.id, { status: "completed", reviewFeedback: rev.summary, mergeStatus: "pending" }, "system");
      return;
    }

    // Reviews do not converge (each fix adds code to review): cap the whole-task rounds and hand over to a human.
    const rounds = await this.countTaskReviewRounds(task.id);
    if (rounds >= MAX_TASK_REVIEW_ROUNDS) {
      await this.tasks.update(
        task.id,
        {
          paused: true,
          reviewFeedback: `Whole-task review failed ${rounds} rounds in a row; paused for a human decision. Resume to allow ${MAX_TASK_REVIEW_ROUNDS} more rounds, or cancel.\n\n${rev.details}`,
        },
        "system",
      );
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

  /** Failed whole-task review rounds since the task was last resumed or sent back by a human. */
  private async countTaskReviewRounds(taskId: string): Promise<number> {
    const row = await this.db.one<{ n: number }>(
      `select count(*)::int as n from runs
       where task_id = $1 and stage like 'task-review:%:spec' and status = 'completed'
         and started_at > coalesce(
           (select max(created_at) from task_events
            where task_id = $1
              and (event_type = 'resumed' or (event_type = 'status_changed' and actor not in ('system', 'llm', 'wizard')))),
           to_timestamp(0))`,
      [taskId],
    );
    return row?.n ?? 0;
  }

  /**
   * `code-review` as the skill describes it: two independent reviewers (Standards, Spec) with fresh contexts,
   * reported side by side under `## Standards` and `## Spec`. Only findings that cite a documented rule or quote
   * the spec fail an axis; baseline smells are judgement calls and never fail the review on their own.
   */
  private async twoAxisReview(p: {
    task: Task;
    project: Project;
    subtaskId?: string;
    stage: string;
    scope: "subtask" | "task";
    workDir: string;
    baseBranch: string;
    readDocs: () => Promise<string>;
    signal: AbortSignal;
    isBug: boolean;
    header: string;
    spec: string;
    extraContext: string;
  }): Promise<{ ok: boolean; summary: string; details: string; newSubtasks?: Array<{ title: string; todoMd: string; acceptanceCriteria?: string[] }> }> {
    const diff = await branchDiff(p.workDir, p.baseBranch);
    const [glossary, adrs] = await Promise.all([
      this.knowledge.formatGlossaryPrompt(p.project.id),
      this.knowledge.formatAdrsPrompt(p.project.id),
    ]);
    const skillBody = this.skills.get("code-review")?.body ?? "";
    const smellBaseline = sectionBetween(skillBody, "### 3. Identify the standards sources", "### 4.");
    const finishRule =
      p.scope === "task"
        ? "Call `finish` with ok=true if this axis passes, or ok=false with your findings in `details` and corrective `newSubtasks` (one per finding group)."
        : "Call `finish` with ok=true if this axis passes, or ok=false with your findings in `details`.";
    const userPrompt = [
      p.header,
      p.spec,
      p.extraContext,
      `Private Forge Knowledge Base — Current Glossary:\n${glossary}`,
      `Private Forge Knowledge Base — Current ADRs:\n${adrs}`,
      `Diff (${p.baseBranch}...HEAD):\n\`\`\`diff\n${diff}\n\`\`\``,
    ]
      .filter(Boolean)
      .join("\n\n");

    // When one reviewer fails, stop the other and wait for it: it must not keep running after this stage has ended.
    const siblings = new AbortController();
    const signal = AbortSignal.any([p.signal, siblings.signal]);
    let failure: { error: unknown } | null = null;
    const run = (axis: "standards" | "spec", systemPrompt: string) =>
      runAgent({
        db: this.db,
        llm: this.llm,
        events: this.events,
        dataDir: this.dataDir,
        sandboxConfig: this.sandboxConfig,
        projectId: p.project.id,
        taskId: p.task.id,
        subtaskId: p.subtaskId ?? null,
        endpointId: p.project.llmEndpointId,
        stage: `${p.stage}:${axis}`,
        workDir: p.workDir,
        trustedRepoRoot: p.project.workingDir,
        allowWrite: false,
        readDocs: p.readDocs,
        maxSteps: p.scope === "task" ? 16 : 14,
        signal,
        systemPrompt,
        userPrompt,
      }).catch((error: unknown) => {
        failure ??= { error };
        siblings.abort(error);
        return null;
      });

    const [standards, spec] = await Promise.all([
      run(
        "standards",
        [
          "# Skill: code-review — Standards axis",
          "You are the Standards reviewer. Judge only whether the diff follows this repository's documented coding standards. Another reviewer covers the spec; do not review requirements.",
          "Find the documented standards with `list_files`, `grep` and `read_file` (for example `CODING_STANDARDS.md`, `CONTRIBUTING.md`, lint and formatter configs). Skip anything tooling already enforces.",
          smellBaseline ? `## Smell baseline\n${smellBaseline}` : "",
          KB_REVIEW_NOTE,
          "Report per file/hunk: (a) every violation of a documented standard, citing the file and the rule; (b) any baseline smell, named, with the hunk quoted. Mark each finding as a hard violation or a judgement call. Under 400 words.",
          "Verdict rule: ok=false only when there is at least one hard violation that cites a documented rule. Judgement calls and smells go in `details` but never fail the review on their own.",
          finishRule,
        ]
          .filter(Boolean)
          .join("\n\n"),
      ),
      run(
        "spec",
        [
          "# Skill: code-review — Spec axis",
          "You are the Spec reviewer. Judge only whether the diff implements what the spec below asked for. Another reviewer covers coding standards; do not review style.",
          KB_REVIEW_NOTE,
          "Report: (a) requirements that are missing or partial; (b) behaviour in the diff that was not asked for (scope creep); (c) requirements that look implemented but look wrong. Quote the spec line for each finding. Under 400 words.",
          "Verdict rule: ok=false only for findings that quote a line of the spec. Do not invent requirements the spec does not state.",
          p.isBug ? BUG_REVIEW_DIRECTIVE : "",
          finishRule,
        ]
          .filter(Boolean)
          .join("\n\n"),
      ),
    ]);

    if (!standards || !spec) throw (failure as { error: unknown } | null)?.error;

    const verdict = (ok: boolean) => (ok ? "pass" : "fail");
    return {
      ok: standards.ok && spec.ok,
      summary: `Standards: ${verdict(standards.ok)} — ${standards.summary} | Spec: ${verdict(spec.ok)} — ${spec.summary}`,
      details: `## Standards\n${standards.summary}\n${standards.details}\n\n## Spec\n${spec.summary}\n${spec.details}`.trim(),
      newSubtasks: [...(standards.ok ? [] : standards.newSubtasks ?? []), ...(spec.ok ? [] : spec.newSubtasks ?? [])],
    };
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

    signal.throwIfAborted();

    // Fail closed: only an explicit `"approved": true` merges; anything unparseable goes to a human.
    let approved = false;
    try {
      const m = res.content.match(/\{[\s\S]*\}/);
      if (m) approved = (JSON.parse(m[0]) as { approved?: unknown }).approved === true;
    } catch {
      approved = false;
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

    // retro is for runs that were harder than they should have been; after a smooth run it mostly invents rules.
    const struggles = retroSignals(task, runs, events);
    if (struggles.length === 0) {
      log.info("retro skipped: smooth run", { taskId: task.id });
      await this.tasks.update(task.id, { status: "done" }, "system");
      return;
    }

    const retroMessages = [
      {
        role: "system" as const,
        content: [
          retroSkill,
          "You have NO tools available in this call. NEVER emit `<tool_call>`, `<function=...>`, or XML tags.",
          "All session logs, runs, checkpoints, tool failures, and review outcomes are ALREADY provided in the user message below, together with a snapshot of the repository's guardrails (check scripts, hooks, CI, standards files). Judge whether a check exists, is unwired, or is missing from that snapshot.",
          "Every finding must point to a specific moment in the session data (a run, checkpoint, review verdict or event). Drop any candidate you cannot trace to one.",
          "Analyze the completed task lifecycle and output ONLY valid JSON (optionally inside ```json ... ```) with shape: {\"summary\": \"...\", \"findings\": [{\"category\": \"Navigation|Automated checks|Coding standards|Tool economy|Information access\", \"severity\": \"high|medium|low\", \"title\": \"...\", \"recommendation\": \"...\"}], \"markdown\": \"full markdown report\"}.",
        ].join("\n\n"),
      },
      {
        role: "user" as const,
        content: [
          `Task ${task.code}: ${task.title}`,
          task.type === "bug"
            ? "This task fixed a BUG. Include at least one finding on what would have prevented the bug or caught it earlier (missing test, check, seam, or documentation)."
            : "",
          `Why this retro runs: ${struggles.join("; ")}`,
          `Subtasks: ${(task.subtasks ?? []).map((s) => `${s.code} ${s.title} (${s.status})`).join("; ")}`,
          `Repository guardrails (${project.mainBranch}):\n${describeRepoGuardrails(project.workingDir)}`,
          `Runs (${runs.length}): ${JSON.stringify(runs)}`,
          `Key Checkpoints (verdicts & tool errors): ${JSON.stringify(checkpoints).slice(0, 10_000)}`,
          `Events: ${JSON.stringify(events.slice(0, 30))}`,
          `Review Feedback: ${task.reviewFeedback ?? "none"}`,
        ]
          .filter(Boolean)
          .join("\n\n"),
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
