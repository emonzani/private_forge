<script lang="ts">
  import { untrack } from "svelte";
  import Icon from "./Icon.svelte";
  import { api } from "../lib/api.ts";
  import { renderMarkdown } from "../lib/markdown.ts";
  import { modalDialog } from "../lib/modal.ts";
  import type { Task, TaskChatMessage } from "../lib/types.ts";

  let {
    taskId,
    onClose,
    onSelectTask,
    onChanged,
  }: {
    taskId: string;
    onClose: () => void;
    onSelectTask: (id: string) => void;
    onChanged: () => void;
  } = $props();

  let task = $state<Task | null>(null);
  let chats = $state<TaskChatMessage[]>([]);
  let runs = $state<
    Array<{
      id: string;
      stage: string;
      status: string;
      step_index: number;
      error: string | null;
      started_at: string;
    }>
  >([]);
  let tab = $state<"overview" | "subtasks" | "chat" | "runs">("overview");
  let editing = $state(false);
  let busy = $state(false);
  let error = $state("");

  // Edit fields (available in `new` draft or for subtasks)
  let editTitle = $state("");
  let editTodo = $state("");
  let editSpec = $state("");
  let changeFeedback = $state("");

  async function load() {
    error = "";
    try {
      const [t, c, r] = await Promise.all([
        api<Task>(`/api/v1/tasks/${taskId}`),
        api<TaskChatMessage[]>(`/api/v1/tasks/${taskId}/chats`),
        api<typeof runs>(`/api/v1/tasks/${taskId}/runs`),
      ]);
      task = t;
      chats = c;
      runs = r;
      editTitle = t.title;
      editTodo = t.todoMd;
      editSpec = t.specMd;
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
  }

  $effect(() => {
    taskId;
    untrack(() => void load());
  });

  async function saveEdit() {
    if (!task) return;
    busy = true;
    try {
      task = await api<Task>(`/api/v1/tasks/${task.id}`, {
        method: "PATCH",
        body: { title: editTitle, todoMd: editTodo, specMd: editSpec },
      });
      editing = false;
      onChanged();
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
    }
  }

  async function action(path: string, body?: unknown) {
    if (!task) return;
    busy = true;
    error = "";
    try {
      await api(path, { method: "POST", body });
      await load();
      onChanged();
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
    }
  }

  async function deleteTask() {
    if (!task || !confirm(`Delete ${task.code}?`)) return;
    busy = true;
    error = "";
    try {
      await api(`/api/v1/tasks/${task.id}`, { method: "DELETE" });
      onChanged();
      onClose();
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
    }
  }
</script>

<div
  class="modal-backdrop"
  role="dialog"
  aria-modal="true"
  aria-label="Task Inspector"
  use:modalDialog={{
    onClose,
    isDirty: () => editing || Boolean(changeFeedback.trim()),
    confirmMessage: "Discard unsaved edits in Task Inspector?",
  }}
>
  <div class="modal-panel">
    <div class="modal-head">
      <div>
        {#if task}
          <div class="meta-badges">
            <span class="badge accent">{task.code}</span>
            <span class="badge">{task.status}</span>
            {#if task.paused}<span class="badge warn">Paused</span>{/if}
            {#if task.featureBranch}<span class="badge info"
                >{task.featureBranch}</span
              >{/if}
          </div>
          <h2 class="task-heading">{task.title}</h2>
        {:else}
          <div class="loading-state compact-loading">
            <span class="spinner" aria-hidden="true"></span> Loading…
          </div>
        {/if}
      </div>
      <button class="ghost icon-btn" onclick={onClose} aria-label="Close"
        ><Icon name="close" size={16} /></button
      >
    </div>

    <div class="modal-body">
      {#if error}<div
          class="error-banner mb-3"
          role="alert"
        >
          <Icon name="alert" size={15} /> <span>{error}</span>
        </div>{/if}

      {#if task}
        {#if task.status === "completed" && task.mergeStatus === "awaiting_human"}
          <div class="card banner-warn">
            <strong>Merge Approval Required</strong>
            <p style="margin:6px 0 10px;font-size:var(--text-sm);">
              This task passed code review and is waiting for your approval to
              merge, or you can send new instructions to return it to <code
                >in_progress</code
              >.
            </p>
            <div style="display:flex;gap:8px;margin-bottom:10px;">
              <button
                class="primary"
                disabled={busy}
                onclick={() =>
                  action(`/api/v1/tasks/${task!.id}/approve-merge`, {})}
              >
                Approve & Merge
              </button>
            </div>
            <div style="display:flex;gap:8px;">
              <input
                type="text"
                bind:value={changeFeedback}
                placeholder="New instructions to send back to In Progress…"
              />
              <button
                disabled={busy || !changeFeedback.trim()}
                onclick={() =>
                  action(`/api/v1/tasks/${task!.id}/request-changes`, {
                    feedback: changeFeedback,
                  })}>Send Back</button
              >
            </div>
          </div>
        {/if}

        {#if task.reviewFeedback}
          <div
            class="card"
            style="margin-bottom:var(--sp-3);border-color:var(--info-line);"
          >
            <div
              style="font-size:var(--text-xs);font-weight:700;color:var(--info);margin-bottom:4px;"
            >
              Latest Review / Pipeline Note
            </div>
            <div class="md-body">
              {@html renderMarkdown(task.reviewFeedback)}
            </div>
          </div>
        {/if}

        <div class="tabs" role="tablist" aria-label="Task inspector sections">
          <button
            role="tab"
            aria-selected={tab === "overview"}
            class:active={tab === "overview"}
            onclick={() => (tab = "overview")}>Overview</button
          >
          {#if !task.parentId}
            <button
              role="tab"
              aria-selected={tab === "subtasks"}
              class:active={tab === "subtasks"}
              onclick={() => (tab = "subtasks")}
              >Subtasks (<span class="tabular"
                >{task.subtasks?.length ?? 0}</span
              >)</button
            >
          {/if}
          <button
            role="tab"
            aria-selected={tab === "chat"}
            class:active={tab === "chat"}
            onclick={() => (tab = "chat")}
            >Grill Chat (<span class="tabular">{chats.length}</span>)</button
          >
          <button
            role="tab"
            aria-selected={tab === "runs"}
            class:active={tab === "runs"}
            onclick={() => (tab = "runs")}
            >Runs (<span class="tabular">{runs.length}</span>)</button
          >
        </div>

        {#if tab === "overview"}
          {#if editing}
            <div style="display:flex;flex-direction:column;gap:12px;">
              <label class="field"
                >Title <input type="text" bind:value={editTitle} /></label
              >
              <label class="field"
                >Task (todo) <textarea
                  rows="8"
                  class="mono"
                  bind:value={editTodo}></textarea></label
              >
              <label class="field"
                >Specification <textarea
                  rows="10"
                  class="mono"
                  bind:value={editSpec}></textarea></label
              >
              <div style="display:flex;gap:8px;">
                <button class="primary" disabled={busy} onclick={saveEdit}
                  >Save Changes</button
                >
                <button onclick={() => (editing = false)}>Cancel</button>
              </div>
            </div>
          {:else}
            <div
              style="display:flex;justify-content:flex-end;margin-bottom:8px;"
            >
              {#if task.status === "new" || task.parentId}
                <button class="sm" onclick={() => (editing = true)}
                  ><Icon name="edit" size={12} /> Edit</button
                >
              {/if}
            </div>
            <h3
              style="margin-top:0;font-size:var(--text-sm);color:var(--ink-2);"
            >
              Task Description (todo)
            </h3>
            <div class="card md-body">
              {@html renderMarkdown(task.todoMd || "_No description_")}
            </div>
            {#if task.specMd}
              <h3
                style="margin-top:var(--sp-4);font-size:var(--text-sm);color:var(--ink-2);"
              >
                Specification
              </h3>
              <div class="card md-body">
                {@html renderMarkdown(task.specMd)}
              </div>
            {/if}
            {#if task.acceptanceCriteria.length}
              <h3
                style="margin-top:var(--sp-4);font-size:var(--text-sm);color:var(--ink-2);"
              >
                Acceptance Criteria
              </h3>
              <ul>
                {#each task.acceptanceCriteria as ac}
                  <li>{ac}</li>
                {/each}
              </ul>
            {/if}
          {/if}
        {:else if tab === "subtasks"}
          <div style="display:flex;flex-direction:column;gap:8px;">
            {#each task.subtasks ?? [] as sub}
              <button class="sub-row" onclick={() => onSelectTask(sub.id)}>
                <span><strong>{sub.code}</strong> — {sub.title}</span>
                <span
                  class="badge"
                  class:ok={sub.status === "done"}
                  class:info={sub.status === "in_progress"}>{sub.status}</span
                >
              </button>
            {:else}
              <div class="empty-state">No subtasks yet.</div>
            {/each}
          </div>
        {:else if tab === "chat"}
          {#each chats as m}
            <div class="card" style="margin-bottom:8px;">
              <div
                style="font-size:var(--text-xs);font-weight:700;color:var(--ink-2);"
              >
                {m.role}
              </div>
              <div class="md-body">{@html renderMarkdown(m.content)}</div>
            </div>
          {:else}
            <div class="empty-state">No grill chat messages recorded.</div>
          {/each}
        {:else if tab === "runs"}
          {#each runs as r}
            <div
              class="card"
              style="margin-bottom:8px;display:flex;justify-content:space-between;align-items:center;"
            >
              <div>
                <strong>{r.stage}</strong>
                <div style="font-size:var(--text-xs);color:var(--ink-2);">
                  Steps: {r.step_index} · {new Date(
                    r.started_at,
                  ).toLocaleString()}
                </div>
                {#if r.error}<div
                    style="font-size:var(--text-xs);color:var(--danger);margin-top:4px;"
                  >
                    {r.error}
                  </div>{/if}
              </div>
              <span
                class="badge"
                class:ok={r.status === "completed"}
                class:warn={r.status === "paused"}
                class:danger={r.status === "failed"}>{r.status}</span
              >
            </div>
          {:else}
            <div class="empty-state">No agent runs yet.</div>
          {/each}
        {/if}
      {/if}
    </div>

    {#if task}
      <div class="modal-foot">
        <div style="display:flex;gap:8px;">
          {#if task.status === "new" && !task.parentId}
            <button
              class="primary"
              disabled={busy}
              onclick={() =>
                action(`/api/v1/tasks/${task!.id}/move`, { status: "todo" })}
            >
              <Icon name="play" size={14} /> Move to Todo (Start)
            </button>
          {/if}
          {#if !task.parentId && !["new", "done", "cancelled"].includes(task.status)}
            {#if task.paused}
              <button
                class="primary"
                disabled={busy}
                onclick={() => action(`/api/v1/tasks/${task!.id}/resume`, {})}
                ><Icon name="play" size={14} /> Resume</button
              >
            {:else}
              <button
                disabled={busy}
                onclick={() => action(`/api/v1/tasks/${task!.id}/pause`, {})}
                ><Icon name="pause" size={14} /> Pause</button
              >
            {/if}
            <button
              class="danger"
              disabled={busy}
              onclick={() => action(`/api/v1/tasks/${task!.id}/cancel`, {})}
              ><Icon name="stop" size={14} /> Cancel Task</button
            >
          {/if}
        </div>
        <div style="display:flex;gap:8px;">
          {#if task.status === "new" || task.parentId}
            <button class="danger" onclick={deleteTask}
              ><Icon name="trash" size={14} /> Delete</button
            >
          {/if}
          <button onclick={onClose}>Close</button>
        </div>
      </div>
    {/if}
  </div>
</div>

<style>
  .meta-badges {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .task-heading {
    margin: 6px 0 0;
    font-size: var(--text-lg);
  }
  .compact-loading {
    padding: 0;
  }
  .mb-3 {
    margin-bottom: var(--sp-3);
  }
  .banner-warn {
    margin-bottom: var(--sp-4);
    border-color: var(--warn-line);
    background: var(--warn-soft);
  }
  .tabs {
    display: flex;
    gap: 6px;
    margin-bottom: var(--sp-3);
    border-bottom: 1px solid var(--border-subtle);
    padding-bottom: 8px;
  }
  .tabs button.active {
    background: var(--accent-soft);
    border-color: var(--accent-line);
    color: var(--accent);
  }
  .sub-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    width: 100%;
    text-align: left;
    padding: 10px 12px;
  }
</style>
