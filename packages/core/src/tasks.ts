import { asJson, type Db, iso, json } from "@pforge/db";
import { badRequest, newId, notFound } from "@pforge/shared";
import type { EventBus } from "./events.ts";
import { assertSafeGitRef, type MergeResult } from "./git.ts";
import type { ProjectService } from "./projects.ts";

export type TaskStatus = "new" | "todo" | "in_progress" | "review" | "completed" | "retro" | "done" | "cancelled";
export type TaskPriority = "urgent" | "high" | "medium" | "low";
export type TaskType = "feature" | "bug" | "refactor" | "chore";
export const TASK_TYPES: TaskType[] = ["feature", "bug", "refactor", "chore"];

function assertTaskType(type: unknown): TaskType {
  if (!TASK_TYPES.includes(type as TaskType)) {
    throw badRequest(`Invalid task type "${String(type)}" (expected ${TASK_TYPES.join("|")})`);
  }
  return type as TaskType;
}

export interface Task {
  id: string;
  projectId: string;
  parentId: string | null;
  code: string;
  title: string;
  status: TaskStatus;
  paused: boolean;
  type: TaskType;
  priority: TaskPriority;
  labels: string[];
  baseBranch: string | null;
  featureBranch: string | null;
  worktreePath: string | null;
  extraFiles: string[];
  todoMd: string;
  specMd: string;
  acceptanceCriteria: string[];
  blockedBy: string[];
  wizardStep: number;
  reviewFeedback: string | null;
  mergeStatus: string;
  mergeResult: MergeResult | null;
  boardOrder: number;
  attempt: number;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  subtasks?: Task[];
}

export interface TaskChatMessage {
  id: string;
  taskId: string;
  phase: string;
  role: "system" | "user" | "assistant";
  content: string;
  reasoning: string | null;
  createdAt: string;
}

export interface TaskEvent {
  id: string;
  taskId: string;
  projectId: string;
  eventType: string;
  fromStatus: string | null;
  toStatus: string | null;
  actor: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

function toTask(r: Record<string, unknown>): Task {
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    parentId: (r.parent_id as string | null) ?? null,
    code: String(r.code),
    title: String(r.title),
    status: r.status as TaskStatus,
    paused: Boolean(r.paused),
    type: (r.type as TaskType) ?? "feature",
    priority: r.priority as TaskPriority,
    labels: Array.isArray(r.labels) ? (r.labels as string[]) : [],
    baseBranch: (r.base_branch as string | null) ?? null,
    featureBranch: (r.feature_branch as string | null) ?? null,
    worktreePath: (r.worktree_path as string | null) ?? null,
    extraFiles: Array.isArray(r.extra_files) ? (r.extra_files as string[]) : [],
    todoMd: String(r.todo_md ?? ""),
    specMd: String(r.spec_md ?? ""),
    acceptanceCriteria: json<string[]>(r.acceptance_criteria, []),
    blockedBy: Array.isArray(r.blocked_by) ? (r.blocked_by as string[]) : [],
    wizardStep: Number(r.wizard_step ?? 1),
    reviewFeedback: (r.review_feedback as string | null) ?? null,
    mergeStatus: String(r.merge_status ?? "pending"),
    mergeResult: json<MergeResult | null>(r.merge_result, null),
    boardOrder: Number(r.board_order ?? 0),
    attempt: Number(r.attempt ?? 0),
    createdBy: (r.created_by as string | null) ?? null,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

export class TaskService {
  constructor(
    private db: Db,
    private projects: ProjectService,
    private events: EventBus,
  ) {}

  async listBoard(projectId: string): Promise<Task[]> {
    const rows = await this.db.query<Record<string, unknown>>(
      `select * from tasks where project_id = $1 order by board_order asc, created_at desc`,
      [projectId],
    );
    const all = rows.map(toTask);
    const roots: Task[] = [];
    const byParent = new Map<string, Task[]>();
    for (const t of all) {
      if (t.parentId) {
        const list = byParent.get(t.parentId) ?? [];
        list.push(t);
        byParent.set(t.parentId, list);
      } else {
        roots.push(t);
      }
    }
    for (const r of roots) {
      r.subtasks = (byParent.get(r.id) ?? []).sort((a, b) => a.boardOrder - b.boardOrder || a.code.localeCompare(b.code));
    }
    return roots;
  }

  async get(id: string): Promise<Task> {
    const row = await this.db.one<Record<string, unknown>>(`select * from tasks where id = $1`, [id]);
    if (!row) throw notFound("Task not found");
    const task = toTask(row);
    if (!task.parentId) {
      const subRows = await this.db.query<Record<string, unknown>>(
        `select * from tasks where parent_id = $1 order by board_order asc, code asc`,
        [id],
      );
      task.subtasks = subRows.map(toTask);
    }
    return task;
  }

  async create(input: {
    projectId: string;
    parentId?: string | null;
    title: string;
    type?: TaskType;
    priority?: TaskPriority;
    labels?: string[];
    baseBranch?: string | null;
    extraFiles?: string[];
    todoMd?: string;
    specMd?: string;
    acceptanceCriteria?: string[];
    blockedBy?: string[];
    wizardStep?: number;
    status?: TaskStatus;
    createdBy?: string | null;
  }): Promise<Task> {
    if (!input.title?.trim()) throw badRequest("Task title is required");
    let type: TaskType = input.type === undefined ? "feature" : assertTaskType(input.type);
    if (input.blockedBy !== undefined) await this.assertSiblingBlockers({ id: null, parentId: input.parentId ?? null }, input.blockedBy);
    const safeBaseBranch = input.baseBranch?.trim() ? assertSafeGitRef(input.baseBranch, "base branch") : null;

    let code: string;
    let boardOrder = 0;
    if (input.parentId) {
      const parent = await this.get(input.parentId);
      if (parent.projectId !== input.projectId) {
        throw badRequest("Parent task does not belong to this project");
      }
      if (parent.parentId) {
        throw badRequest("Subtasks cannot be nested more than one level");
      }
      if (input.type === undefined) type = parent.type;
      const existingRows = await this.db.query<{ code: string }>(`select code from tasks where parent_id = $1`, [input.parentId]);
      let maxIdx = 0;
      for (const r of existingRows) {
        const dot = r.code.lastIndexOf(".");
        const n = dot >= 0 ? Number(r.code.slice(dot + 1)) : 0;
        if (Number.isInteger(n) && n > maxIdx) maxIdx = n;
      }
      const idx = maxIdx + 1;
      code = `${parent.code}.${idx}`;
      boardOrder = idx;
    } else {
      code = await this.projects.nextTaskCode(input.projectId);
    }

    const id = newId("tsk");
    const status: TaskStatus = input.status ?? "new";
    await this.db.query(
      `insert into tasks (
         id, project_id, parent_id, code, title, status, priority, labels, base_branch,
         extra_files, todo_md, spec_md, acceptance_criteria, blocked_by, wizard_step, board_order, created_by, type
       ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
      [
        id,
        input.projectId,
        input.parentId ?? null,
        code,
        input.title.trim(),
        status,
        input.priority ?? "medium",
        input.labels ?? [],
        safeBaseBranch,
        input.extraFiles ?? [],
        input.todoMd ?? "",
        input.specMd ?? "",
        asJson(input.acceptanceCriteria ?? []),
        input.blockedBy ?? [],
        input.wizardStep ?? 1,
        boardOrder,
        input.createdBy ?? null,
        type,
      ],
    );

    const created = await this.get(id);
    await this.recordEvent(id, input.projectId, "created", null, status, input.createdBy ?? "system", { code });
    this.events.emit({ type: "task.created", projectId: input.projectId, taskId: id, data: { task: created } });
    return created;
  }

  async update(
    id: string,
    patch: Partial<{
      title: string;
      status: TaskStatus;
      paused: boolean;
      type: TaskType;
      priority: TaskPriority;
      labels: string[];
      baseBranch: string | null;
      featureBranch: string | null;
      worktreePath: string | null;
      extraFiles: string[];
      todoMd: string;
      specMd: string;
      acceptanceCriteria: string[];
      blockedBy: string[];
      wizardStep: number;
      reviewFeedback: string | null;
      mergeStatus: string;
      mergeResult: MergeResult | null;
      boardOrder: number;
      attempt: number;
    }>,
    actor = "system",
  ): Promise<Task> {
    const cur = await this.get(id);
    const nextStatus = patch.status ?? cur.status;
    if (patch.blockedBy !== undefined) await this.assertSiblingBlockers(cur, patch.blockedBy);
    const baseBranch = patch.baseBranch?.trim() ? assertSafeGitRef(patch.baseBranch, "base branch") : null;

    // Write only the patched columns: the pipeline and users update the same row concurrently, and writing back
    // the values read above would undo whatever the other one changed in between.
    const required: Record<string, unknown> = {
      title: patch.title?.trim() || undefined,
      status: patch.status,
      paused: patch.paused,
      type: patch.type !== undefined ? assertTaskType(patch.type) : undefined,
      priority: patch.priority,
      labels: patch.labels,
      extra_files: patch.extraFiles,
      todo_md: patch.todoMd,
      spec_md: patch.specMd,
      acceptance_criteria: patch.acceptanceCriteria ? asJson(patch.acceptanceCriteria) : undefined,
      blocked_by: patch.blockedBy,
      wizard_step: patch.wizardStep,
      merge_status: patch.mergeStatus,
      board_order: patch.boardOrder,
      attempt: patch.attempt,
    };
    const nullable: Record<string, unknown> = {
      base_branch: patch.baseBranch === undefined ? undefined : baseBranch,
      feature_branch: patch.featureBranch,
      worktree_path: patch.worktreePath,
      review_feedback: patch.reviewFeedback,
      merge_result: patch.mergeResult ? asJson(patch.mergeResult) : patch.mergeResult,
    };
    const changes = [
      ...Object.entries(required).filter(([, v]) => v != null),
      ...Object.entries(nullable).filter(([, v]) => v !== undefined),
    ];
    const assignments = changes.map(([col], i) => `${col} = $${i + 2}`);
    await this.db.query(`update tasks set ${[...assignments, "updated_at = now()"].join(", ")} where id = $1`, [
      id,
      ...changes.map(([, v]) => v),
    ]);

    if (nextStatus !== cur.status) {
      await this.recordEvent(id, cur.projectId, "status_changed", cur.status, nextStatus, actor, {});
    } else if (patch.paused !== undefined && patch.paused !== cur.paused) {
      await this.recordEvent(id, cur.projectId, patch.paused ? "paused" : "resumed", cur.status, cur.status, actor, {});
    }

    const updated = await this.get(id);
    this.events.emit({ type: "task.updated", projectId: cur.projectId, taskId: id, data: { task: updated } });
    return updated;
  }

  /** A subtask can only be blocked by other subtasks of the same parent. */
  private async assertSiblingBlockers(cur: { id: string | null; parentId: string | null }, blockedBy: string[]): Promise<void> {
    if (!Array.isArray(blockedBy)) throw badRequest("blockedBy must be an array of task ids");
    if (blockedBy.length === 0) return;
    if (!cur.parentId) throw badRequest("Only subtasks can be blocked by other subtasks");
    const rows = await this.db.query<{ id: string }>(`select id from tasks where parent_id = $1 and id is distinct from $2`, [cur.parentId, cur.id]);
    const siblings = new Set(rows.map((r) => r.id));
    const invalid = blockedBy.filter((b) => !siblings.has(b));
    if (invalid.length) throw badRequest(`blockedBy must reference sibling subtasks (invalid: ${invalid.join(", ")})`);
  }

  async delete(id: string): Promise<void> {
    const cur = await this.get(id);
    await this.db.query(`delete from tasks where id = $1`, [id]);
    this.events.emit({ type: "task.deleted", projectId: cur.projectId, taskId: id, data: { id, parentId: cur.parentId } });
  }

  async clearSubtasks(parentId: string): Promise<void> {
    const parent = await this.get(parentId);
    await this.db.query(`delete from tasks where parent_id = $1`, [parentId]);
    const refreshed = await this.get(parentId);
    this.events.emit({ type: "task.updated", projectId: parent.projectId, taskId: parentId, data: { task: refreshed } });
  }

  async listChats(taskId: string): Promise<TaskChatMessage[]> {
    const rows = await this.db.query<Record<string, unknown>>(
      `select * from task_chats where task_id = $1 order by created_at asc`,
      [taskId],
    );
    return rows.map((r) => ({
      id: String(r.id),
      taskId: String(r.task_id),
      phase: String(r.phase),
      role: r.role as "system" | "user" | "assistant",
      content: String(r.content),
      reasoning: (r.reasoning as string | null) ?? null,
      createdAt: iso(r.created_at),
    }));
  }

  async addChat(taskId: string, projectId: string, role: "user" | "assistant", content: string, reasoning?: string | null, phase = "grill"): Promise<TaskChatMessage> {
    const id = newId("msg");
    await this.db.query(
      `insert into task_chats (id, task_id, phase, role, content, reasoning) values ($1,$2,$3,$4,$5,$6)`,
      [id, taskId, phase, role, content, reasoning ?? null],
    );
    const msg: TaskChatMessage = {
      id,
      taskId,
      phase,
      role,
      content,
      reasoning: reasoning ?? null,
      createdAt: new Date().toISOString(),
    };
    this.events.emit({ type: "task.chat", projectId, taskId, data: { message: msg } });
    return msg;
  }

  async listEvents(taskId: string): Promise<TaskEvent[]> {
    const rows = await this.db.query<Record<string, unknown>>(
      `select * from task_events where task_id = $1 order by created_at desc limit 100`,
      [taskId],
    );
    return rows.map((r) => ({
      id: String(r.id),
      taskId: String(r.task_id),
      projectId: String(r.project_id),
      eventType: String(r.event_type),
      fromStatus: (r.from_status as string | null) ?? null,
      toStatus: (r.to_status as string | null) ?? null,
      actor: String(r.actor),
      payload: json<Record<string, unknown>>(r.payload, {}),
      createdAt: iso(r.created_at),
    }));
  }

  async recordEvent(
    taskId: string,
    projectId: string,
    eventType: string,
    fromStatus: string | null,
    toStatus: string | null,
    actor: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await this.db.query(
      `insert into task_events (id, task_id, project_id, event_type, from_status, to_status, actor, payload)
       values ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [newId("evt"), taskId, projectId, eventType, fromStatus, toStatus, actor, payload],
    );
  }
}
