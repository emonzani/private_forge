<script lang="ts">
  import { untrack } from "svelte";
  import Icon from "./Icon.svelte";
  import { api } from "../lib/api.ts";
  import { renderMarkdown } from "../lib/markdown.ts";
  import { modalDialog } from "../lib/modal.ts";
  import { i18n } from "../lib/i18n.svelte.ts";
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
    const id = taskId;
    error = "";
    try {
      const [t, c, r] = await Promise.all([
        api<Task>(`/api/v1/tasks/${id}`),
        api<TaskChatMessage[]>(`/api/v1/tasks/${id}/chats`),
        api<typeof runs>(`/api/v1/tasks/${id}/runs`),
      ]);
      if (id !== taskId) return;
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
    untrack(() => {
      // Subtasks have no "subtasks" tab: keeping the parent's one would show an empty panel.
      tab = "overview";
      editing = false;
      changeFeedback = "";
      void load();
    });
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
      changeFeedback = "";
      await load();
      onChanged();
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
    }
  }

  async function deleteTask() {
    if (!task || !confirm(i18n.t("task.confirmDelete", { code: task.code }))) return;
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
  aria-label={i18n.t("task.inspector")}
  use:modalDialog={{
    onClose,
    isDirty: () => editing || Boolean(changeFeedback.trim()),
    confirmMessage: i18n.t("task.confirmDiscard"),
  }}
>
  <div class="modal-panel">
    <div class="modal-head">
      <div>
        {#if task}
          <div class="meta-badges">
            <span class="badge accent">{task.code}</span>
            <span class="badge">{i18n.t(`type.${task.type}`)}</span>
            <span class="badge">{i18n.t(`col.${task.status}`)}</span>
            {#if task.paused}<span class="badge warn">{i18n.t("common.paused")}</span>{/if}
            {#if task.featureBranch}<span class="badge info"
                >{task.featureBranch}</span
              >{/if}
          </div>
          <h2 class="task-heading">{task.title}</h2>
        {:else}
          <div class="loading-state compact-loading">
            <span class="spinner" aria-hidden="true"></span> {i18n.t("common.loading")}
          </div>
        {/if}
      </div>
      <button class="ghost icon-btn" onclick={onClose} aria-label={i18n.t("action.close")}
        ><Icon name="close" size={16} /></button
      >
    </div>

    <div class="modal-body">
      {#if error}<div
          class="error-banner mb-3"
          role="alert"
        >
          <Icon name="alert" size={14} /> <span>{error}</span>
        </div>{/if}

      {#if task}
        {#if task.status === "completed" && task.mergeStatus === "awaiting_human"}
          <div class="card banner-warn">
            <strong>{i18n.t("task.mergeRequired")}</strong>
            <p class="banner-text">
              {i18n.t("task.mergeExplain")}
            </p>
            <div class="row-gap mb-2">
              <button
                class="primary"
                disabled={busy}
                onclick={() =>
                  action(`/api/v1/tasks/${task!.id}/approve-merge`, {})}
              >
                {i18n.t("task.approveMerge")}
              </button>
            </div>
            <div class="row-gap">
              <input
                type="text"
                bind:value={changeFeedback}
                placeholder={i18n.t("task.feedbackPh")}
              />
              <button
                disabled={busy || !changeFeedback.trim()}
                onclick={() =>
                  action(`/api/v1/tasks/${task!.id}/request-changes`, {
                    feedback: changeFeedback,
                  })}>{i18n.t("task.sendBack")}</button
              >
            </div>
          </div>
        {/if}

        {#if task.reviewFeedback}
          <!-- A paused task's note explains why it stopped: show it as a warning, not as info. -->
          <div class="card note" class:note-warn={task.paused}>
            <div class="note-title">
              {i18n.t("task.latestNote")}
            </div>
            <div class="md-body">
              {@html renderMarkdown(task.reviewFeedback)}
            </div>
          </div>
        {/if}

        <div class="tabs" role="tablist" aria-label={i18n.t("task.sectionsAria")}>
          <button
            role="tab"
            aria-selected={tab === "overview"}
            class:active={tab === "overview"}
            onclick={() => (tab = "overview")}>{i18n.t("task.tab.overview")}</button
          >
          {#if !task.parentId}
            <button
              role="tab"
              aria-selected={tab === "subtasks"}
              class:active={tab === "subtasks"}
              onclick={() => (tab = "subtasks")}
              >{i18n.t("task.tab.subtasks", { n: task.subtasks?.length ?? 0 })}</button
            >
          {/if}
          <button
            role="tab"
            aria-selected={tab === "chat"}
            class:active={tab === "chat"}
            onclick={() => (tab = "chat")}
            >{i18n.t("task.tab.chat", { n: chats.length })}</button
          >
          <button
            role="tab"
            aria-selected={tab === "runs"}
            class:active={tab === "runs"}
            onclick={() => (tab = "runs")}
            >{i18n.t("task.tab.runs", { n: runs.length })}</button
          >
        </div>

        {#if tab === "overview"}
          {#if editing}
            <div class="stack-3">
              <label class="field"
                >{i18n.t("task.fieldTitle")} <input type="text" bind:value={editTitle} /></label
              >
              <label class="field"
                >{i18n.t("task.fieldTodo")} <textarea
                  rows="8"
                  class="mono"
                  bind:value={editTodo}></textarea></label
              >
              <label class="field"
                >{i18n.t("task.spec")} <textarea
                  rows="10"
                  class="mono"
                  bind:value={editSpec}></textarea></label
              >
              <div class="row-gap">
                <button class="primary" disabled={busy} onclick={saveEdit}
                  >{i18n.t("task.saveChanges")}</button
                >
                <button onclick={() => (editing = false)}>{i18n.t("action.cancel")}</button>
              </div>
            </div>
          {:else}
            <div class="row-end mb-2">
              {#if task.status === "new" || task.parentId}
                <button class="sm" onclick={() => (editing = true)}
                  ><Icon name="edit" size={12} /> {i18n.t("action.edit")}</button
                >
              {/if}
            </div>
            <h3 class="section-label first">
              {i18n.t("task.description")}
            </h3>
            <div class="card md-body">
              {@html renderMarkdown(task.todoMd || i18n.t("task.noDescription"))}
            </div>
            {#if task.specMd}
              <h3 class="section-label">
                {i18n.t("task.spec")}
              </h3>
              <div class="card md-body">
                {@html renderMarkdown(task.specMd)}
              </div>
            {/if}
            {#if task.acceptanceCriteria.length}
              <h3 class="section-label">
                {i18n.t("task.acceptance")}
              </h3>
              <ul>
                {#each task.acceptanceCriteria as ac}
                  <li>{ac}</li>
                {/each}
              </ul>
            {/if}
          {/if}
        {:else if tab === "subtasks"}
          <div class="stack-2">
            {#each task.subtasks ?? [] as sub}
              <button class="sub-row" onclick={() => onSelectTask(sub.id)}>
                <span><strong>{sub.code}</strong> — {sub.title}</span>
                <span
                  class="badge"
                  class:ok={sub.status === "done"}
                  class:info={sub.status === "in_progress"}>{i18n.t(`col.${sub.status}`)}</span
                >
              </button>
            {:else}
              <div class="empty-state">{i18n.t("task.noSubtasks")}</div>
            {/each}
          </div>
        {:else if tab === "chat"}
          {#each chats as m}
            <div class="card mb-2">
              <div class="chat-role">
                {m.role}
              </div>
              <div class="md-body">{@html renderMarkdown(m.content)}</div>
            </div>
          {:else}
            <div class="empty-state">{i18n.t("task.noChats")}</div>
          {/each}
        {:else if tab === "runs"}
          {#each runs as r}
            <div class="card mb-2 run-row">
              <div>
                <strong>{r.stage}</strong>
                <div class="meta-text">
                  {i18n.t("task.steps", { n: r.step_index })} · {new Date(
                    r.started_at,
                  ).toLocaleString()}
                </div>
                {#if r.error}<div class="run-error">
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
            <div class="empty-state">{i18n.t("task.noRuns")}</div>
          {/each}
        {/if}
      {/if}
    </div>

    {#if task}
      <div class="modal-foot">
        <div class="row-gap">
          {#if task.status === "new" && !task.parentId}
            <button
              class="primary"
              disabled={busy}
              onclick={() =>
                action(`/api/v1/tasks/${task!.id}/move`, { status: "todo" })}
            >
              <Icon name="play" size={14} /> {i18n.t("task.moveStart")}
            </button>
          {/if}
          {#if !task.parentId && !["new", "done", "cancelled"].includes(task.status)}
            {#if task.paused}
              <button
                class="primary"
                disabled={busy}
                onclick={() => action(`/api/v1/tasks/${task!.id}/resume`, {})}
                ><Icon name="play" size={14} /> {i18n.t("action.resume")}</button
              >
            {:else}
              <button
                disabled={busy}
                onclick={() => action(`/api/v1/tasks/${task!.id}/pause`, {})}
                ><Icon name="pause" size={14} /> {i18n.t("action.pause")}</button
              >
            {/if}
            <button
              class="danger"
              disabled={busy}
              onclick={() => action(`/api/v1/tasks/${task!.id}/cancel`, {})}
              ><Icon name="stop" size={14} /> {i18n.t("task.cancelTask")}</button
            >
          {/if}
        </div>
        <div class="row-gap">
          {#if task.status === "new" || task.parentId}
            <button class="danger" onclick={deleteTask}
              ><Icon name="trash" size={14} /> {i18n.t("action.delete")}</button
            >
          {/if}
          <button onclick={onClose}>{i18n.t("action.close")}</button>
        </div>
      </div>
    {/if}
  </div>
</div>

<style>

  /* Layout and text helpers (token-based, replaces inline styles). */
  .row-gap { display: flex; gap: var(--sp-2); }
  .row-end { display: flex; justify-content: flex-end; }
  .stack-2 { display: flex; flex-direction: column; gap: var(--sp-2); }
  .stack-3 { display: flex; flex-direction: column; gap: var(--sp-3); }
  .mb-2 { margin-bottom: var(--sp-2); }
  .banner-text { margin: var(--sp-1) 0 var(--sp-3); font-size: var(--text-sm); }
  .note { margin-bottom: var(--sp-3); border-color: var(--info-line); }
  .note-title { font-size: var(--text-xs); font-weight: 600; color: var(--info); margin-bottom: var(--sp-1); }
  .note.note-warn { border-color: var(--warn-line); }
  .note.note-warn .note-title { color: var(--warn); }
  .section-label { margin: var(--sp-4) 0 var(--sp-2); font-size: var(--text-sm); font-weight: 600; color: var(--ink-2); }
  .section-label.first { margin-top: 0; }
  .chat-role { font-size: var(--text-xs); font-weight: 600; color: var(--ink-2); }
  .run-row { display: flex; justify-content: space-between; align-items: center; gap: var(--sp-3); }
  .meta-text { font-size: var(--text-xs); color: var(--ink-2); }
  .run-error { font-size: var(--text-xs); color: var(--danger); margin-top: var(--sp-1); }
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
