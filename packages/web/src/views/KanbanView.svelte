<script lang="ts">
  import Icon from "../components/Icon.svelte";
  import { api } from "../lib/api.ts";
  import { i18n } from "../lib/i18n.svelte.ts";
  import type { Project, Task, TaskStatus } from "../lib/types.ts";

  let {
    project,
    tasks,
    onOpenWizard,
    onOpenTask,
    onReload,
  }: {
    project: Project;
    tasks: Task[];
    onOpenWizard: () => void;
    onOpenTask: (id: string) => void;
    onReload: () => void;
  } = $props();

  const COLUMNS: TaskStatus[] = ["new", "todo", "in_progress", "review", "completed", "retro", "done"];

  function byStatus(st: TaskStatus): Task[] {
    return tasks.filter((t) => t.status === st);
  }

  let actionError = $state("");

  async function quickAction(e: Event, path: string, body?: unknown) {
    e.stopPropagation();
    actionError = "";
    try {
      await api(path, { method: "POST", body });
      onReload();
    } catch (err) {
      actionError = err instanceof Error ? err.message : String(err);
    }
  }

  let docsLabel = $derived(
    project.docSourceType === "folder" ? (project.docsFolder ?? "") : `HiveVault:${project.hiveConfig?.slug ?? ""}`,
  );

  function prioClass(p: string) {
    if (p === "urgent") return "danger";
    if (p === "high") return "warn";
    if (p === "medium") return "info";
    return "";
  }
</script>

<section class="kanban-wrap">
  <header class="view-head">
    <div>
      <h1>{project.name} — {i18n.t("nav.kanban")}</h1>
      <div class="meta-chips">
        <span class="meta-chip"><Icon name="branch" size={12} /> <code>{project.mainBranch}</code></span>
        <span class="meta-chip">{i18n.t("kanban.merge")} <code>{project.mergePolicy.target}</code> · {project.mergePolicy.approval}</span>
        <span class="meta-chip path-chip" title={docsLabel}><Icon name="folder" size={12} /> <code>{docsLabel}</code></span>
      </div>
    </div>
    <button class="primary" onclick={onOpenWizard}>
      <Icon name="plus" size={14} />
      <span>{i18n.t("action.newTask")}</span>
    </button>
  </header>

  {#if actionError}
    <div class="error-banner" role="alert"><Icon name="alert" size={14} /> <span>{actionError}</span></div>
  {/if}

  <div class="board" role="region" aria-label="Kanban board">
    {#each COLUMNS as col}
      {@const colTasks = byStatus(col)}
      <div class="col" class:col-empty-state={colTasks.length === 0}>
        <div class="col-head">
          <span class="col-title">
            <span class="col-dot col-{col}" aria-hidden="true"></span>
            {i18n.t(`col.${col}`)}
          </span>
          <span class="badge tabular">{colTasks.length}</span>
        </div>
        <div class="col-body">
          {#each colTasks as t (t.id)}
            <article class="task-card" class:paused={t.paused}>
              <button class="task-main" onclick={() => onOpenTask(t.id)}>
                <div class="task-top">
                  <span class="code">{t.code}</span>
                  <span class="badge {prioClass(t.priority)}">{i18n.t(`prio.${t.priority}`)}</span>
                  {#if t.type !== "feature"}<span class="badge">{i18n.t(`type.${t.type}`)}</span>{/if}
                  {#if t.paused}<span class="badge warn">{i18n.t("common.paused")}</span>{/if}
                  {#if t.status === "completed" && t.mergeStatus === "awaiting_human"}
                    <span class="badge accent">{i18n.t("kanban.approve")}</span>
                  {/if}
                </div>
                <div class="task-title">{t.title}</div>
                {#if t.paused && t.reviewFeedback}
                  <div class="pause-reason" title={t.reviewFeedback}>{t.reviewFeedback}</div>
                {/if}
                {#if t.labels.length}
                  <div class="labels">
                    {#each t.labels as lbl}<span class="lbl">{lbl}</span>{/each}
                  </div>
                {/if}
              </button>

              {#if t.subtasks && t.subtasks.length > 0}
                <div class="subtasks-compact" aria-label="Subtasks">
                  {#each t.subtasks as sub (sub.id)}
                    <button class="sub-chip" onclick={() => onOpenTask(sub.id)} title={`${sub.code}: ${sub.title} (${i18n.t(`col.${sub.status}`)})`}>
                      <span class="sub-dot" class:done={sub.status === "done"} class:active={sub.status === "in_progress" || sub.status === "review"} aria-hidden="true"></span>
                      <span class="sr-only">{i18n.t(`col.${sub.status}`)}:</span>
                      <span class="sub-code">{sub.code}</span>
                      <span class="sub-name">{sub.title}</span>
                    </button>
                  {/each}
                </div>
              {/if}

              <div class="task-actions">
                {#if t.status === "new"}
                  <button class="sm" onclick={(e) => quickAction(e, `/api/v1/tasks/${t.id}/move`, { status: "todo" })}>
                    <Icon name="play" size={12} /> {i18n.t("action.moveToTodo")}
                  </button>
                {:else if !["done", "cancelled"].includes(t.status)}
                  {#if t.paused}
                    <button class="sm" onclick={(e) => quickAction(e, `/api/v1/tasks/${t.id}/resume`, {})}>
                      <Icon name="play" size={12} /> {i18n.t("action.resume")}
                    </button>
                  {:else}
                    <button class="sm" onclick={(e) => quickAction(e, `/api/v1/tasks/${t.id}/pause`, {})}>
                      <Icon name="pause" size={12} /> {i18n.t("action.pause")}
                    </button>
                  {/if}
                  <button class="sm ghost" onclick={(e) => quickAction(e, `/api/v1/tasks/${t.id}/cancel`, {})}>
                    <Icon name="stop" size={12} /> {i18n.t("action.cancel")}
                  </button>
                {/if}
              </div>
            </article>
          {:else}
            <div class="col-empty">{i18n.t("kanban.empty")}</div>
          {/each}
        </div>
      </div>
    {/each}
  </div>
</section>

<style>
  .kanban-wrap { display: flex; flex-direction: column; gap: var(--sp-4); flex: 1; min-height: 0; min-width: 0; }
  .view-head { display: flex; justify-content: space-between; align-items: flex-start; gap: var(--sp-4); flex-wrap: wrap; }
  .view-head h1 { margin: 0; font-size: var(--text-xl); }
  .view-head > div { flex: 1 1 280px; min-width: 0; }
  .meta-chips { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-top: 6px; font-size: var(--text-xs); color: var(--ink-2); }
  .meta-chip { display: inline-flex; align-items: center; gap: 5px; min-width: 0; }
  .path-chip { max-width: min(420px, 100%); }
  .path-chip code { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; direction: rtl; text-align: left; }
  /* Columns with tasks share the width; empty columns shrink to a narrow lane so the whole flow fits. */
  /* Seven equal-width columns; below 7 × 150px the board scrolls horizontally instead of squeezing. */
  .board {
    display: grid;
    grid-template-columns: repeat(7, minmax(150px, 1fr));
    /* min-width: 0 lets the grid scroll inside the page instead of widening it to 7 × min track. */
    min-width: 0;
    gap: var(--sp-3);
    overflow-x: auto;
    padding-bottom: var(--sp-2);
    flex: 1;
    min-height: 0;
    align-items: stretch;
  }
  .col {
    min-width: 0;
    background: var(--bg-surface);
    border: 1px solid var(--border-subtle);
    border-radius: var(--radius-md);
    display: flex;
    flex-direction: column;
    min-height: 420px;
  }
  .col.col-empty-state { background: transparent; border-style: dashed; }
  .col-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 6px;
    padding: 10px 12px;
    border-bottom: 1px solid var(--border-subtle);
    font-size: var(--text-sm);
    font-weight: 600;
    color: var(--ink-1);
  }
  .col-title { display: inline-flex; align-items: center; gap: 7px; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .col-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--ink-3); }
  .col-dot.col-todo { background: var(--info); }
  .col-dot.col-in_progress { background: var(--accent); }
  .col-dot.col-review { background: var(--warn); }
  .col-dot.col-completed { background: var(--ok); }
  .col-dot.col-retro { background: var(--info); }
  .col-dot.col-done { background: var(--ok); }
  .col-body { display: flex; flex-direction: column; gap: 8px; padding: 10px; flex: 1; }
  .col-empty { text-align: center; color: var(--ink-3); font-size: var(--text-xs); padding: var(--sp-6) 0; }
  .task-card {
    background: var(--bg-elevated);
    border: 1px solid var(--border-subtle);
    border-radius: var(--radius-sm);
    overflow: hidden;
    transition: border-color var(--t-fast), box-shadow var(--t-fast);
  }
  .task-card:hover { border-color: var(--border-strong); box-shadow: var(--shadow-card); }
  .task-card.paused { border-color: var(--warn-line); }
  .task-main {
    width: 100%;
    text-align: left;
    background: transparent;
    border: 0;
    border-radius: 0;
    padding: 10px;
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 6px;
  }
  .task-main:hover { background: var(--bg-hover); }
  .task-top { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
  .code { font-family: var(--font-mono); font-size: 0.72rem; color: var(--ink-2); font-weight: 600; }
  .task-title { font-size: var(--text-sm); font-weight: 600; color: var(--ink-0); line-height: 1.35; }
  .labels { display: flex; flex-wrap: wrap; gap: 4px; }
  .lbl { font-size: 0.68rem; padding: 1px 6px; border-radius: 4px; background: var(--bg-subtle); color: var(--ink-2); }
  .subtasks-compact {
    border-top: 1px solid var(--border-subtle);
    background: var(--bg-canvas);
    padding: 6px;
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .sub-chip {
    display: flex;
    align-items: center;
    justify-content: flex-start;
    gap: 6px;
    width: 100%;
    text-align: left;
    padding: 4px 6px;
    border: 0;
    background: transparent;
    border-radius: 4px;
    font-size: 0.74rem;
  }
  .sub-chip:hover { background: var(--bg-hover); }
  .sub-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--ink-3); flex-shrink: 0; }
  .sub-dot.done { background: var(--ok); }
  .sub-dot.active { background: var(--accent); }
  .sub-code { font-family: var(--font-mono); font-size: 0.68rem; color: var(--ink-2); flex-shrink: 0; }
  .sub-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ink-1); }
  .task-actions {
    display: flex;
    gap: 6px;
    padding: 6px 8px;
    border-top: 1px solid var(--border-subtle);
    background: var(--bg-surface);
  }
  .task-actions:empty { display: none; }
  /* Narrow equal-width columns: let Resume/Cancel wrap instead of overflowing the card. */
  .task-actions { flex-wrap: wrap; }
  /* Contain the sr-only status text inside the scrolling board (it would otherwise widen the document). */
  .sub-chip { position: relative; }
  /* On pointer devices the per-card actions appear on hover/focus, so a column of drafts is not a wall of buttons.
     Paused cards keep them visible because resuming is the next step. Touch devices always show them. */
  @media (hover: hover) and (pointer: fine) {
    .task-card:not(.paused) .task-actions {
      display: none;
    }
    .task-card:not(.paused):hover .task-actions,
    .task-card:not(.paused):focus-within .task-actions {
      display: flex;
    }
  }
  .pause-reason {
    font-size: var(--text-xs);
    color: var(--warn);
    line-height: 1.4;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  @media (max-width: 820px) {
    .board { scroll-snap-type: x mandatory; grid-template-columns: repeat(7, minmax(240px, 80vw)); }
    .col { scroll-snap-align: start; }
  }
</style>
