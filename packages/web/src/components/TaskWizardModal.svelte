<script lang="ts">
  import Icon from "./Icon.svelte";
  import { api } from "../lib/api.ts";
  import { renderMarkdown } from "../lib/markdown.ts";
  import { modalDialog } from "../lib/modal.ts";
  import { i18n } from "../lib/i18n.svelte.ts";
  import type { Project, Task, TaskChatMessage, TaskPriority, TaskType } from "../lib/types.ts";

  let {
    project,
    streamContent = "",
    streamReasoning = "",
    streamUsingTools = false,
    onResetStream,
    onTaskBound,
    onClose,
    onCompleted,
  }: {
    project: Project;
    streamContent?: string;
    streamReasoning?: string;
    streamUsingTools?: boolean;
    onResetStream?: () => void;
    onTaskBound?: (taskId: string) => void;
    onClose: () => void;
    onCompleted: (task: Task) => void;
  } = $props();

  const FEATURE_STEPS = [
    "wiz.step.metadata",
    "wiz.step.todo",
    "wiz.step.grill",
    "wiz.step.reviewTodo",
    "wiz.step.toSpec",
    "wiz.step.reviewSpec",
    "wiz.step.toTickets",
    "wiz.step.reviewSubtasks",
    "wiz.step.finish",
  ];
  // Bugs follow diagnosing-bugs: intake interview, bug report, one "diagnose and fix" ticket.
  const BUG_STEPS = [
    "wiz.step.metadata",
    "wiz.step.bugDescription",
    "wiz.step.bugIntake",
    "wiz.step.reviewDescription",
    "wiz.step.bugReport",
    "wiz.step.reviewReport",
    "wiz.step.fixTicket",
    "wiz.step.reviewTicket",
    "wiz.step.finish",
  ];

  let step = $state(1);
  let busy = $state(false);
  let error = $state("");

  // Step 1 & 2 fields
  let title = $state("");
  let type = $state<TaskType>("feature");
  let priority = $state<TaskPriority>("medium");
  let labelsText = $state("");
  let baseBranch = $state("");
  let extraFilesText = $state("");
  let todoMd = $state("");
  let previewMd = $state(false);
  let previewTodoReview = $state(true);
  let previewSpecReview = $state(true);

  let isBug = $derived(type === "bug");
  let steps = $derived(isBug ? BUG_STEPS : FEATURE_STEPS);
  let chatRole = $derived(i18n.t(isBug ? "wiz.chatRoleBug" : "wiz.chatRole"));

  // Persisted draft task created when moving from Step 2 -> 3
  let task = $state<Task | null>(null);
  let chats = $state<TaskChatMessage[]>([]);
  let chatInput = $state("");
  let specMd = $state("");

  // Step 8 inline subtask add/edit
  let newSubTitle = $state("");
  let newSubTodo = $state("");
  let editingSubId = $state<string | null>(null);
  let editSubTitle = $state("");
  let editSubTodo = $state("");
  let editSubCriteria = $state("");
  let editSubBlockedBy = $state<string[]>([]);

  function toggleBlocker(id: string) {
    editSubBlockedBy = editSubBlockedBy.includes(id) ? editSubBlockedBy.filter((b) => b !== id) : [...editSubBlockedBy, id];
  }

  function blockerCodes(ids: string[]): string {
    const subs = task?.subtasks ?? [];
    return ids.map((id) => subs.find((s) => s.id === id)?.code ?? "?").join(", ");
  }

  // Sticky auto-scroll for interactive chat (Step 3) and streaming output (Steps 5 & 7)
  const BOTTOM_THRESHOLD_PX = 32;
  let chatBoxEl = $state<HTMLDivElement | undefined>();
  let streamEl = $state<HTMLElement | undefined>();
  let pinChatBottom = $state(true);
  let pinStreamBottom = $state(true);

  function isNearBottom(el: HTMLElement): boolean {
    return el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_THRESHOLD_PX;
  }

  function handleChatScroll() {
    if (chatBoxEl) pinChatBottom = isNearBottom(chatBoxEl);
  }

  function handleStreamScroll() {
    if (streamEl) pinStreamBottom = isNearBottom(streamEl);
  }

  $effect(() => {
    chats.length;
    streamContent;
    streamReasoning;
    busy;
    step;
    if (step === 3 && chatBoxEl && pinChatBottom) {
      const el = chatBoxEl;
      requestAnimationFrame(() => {
        if (pinChatBottom) el.scrollTop = el.scrollHeight;
      });
    }
    if ((step === 5 || step === 7) && streamEl && pinStreamBottom) {
      const el = streamEl;
      requestAnimationFrame(() => {
        if (pinStreamBottom) el.scrollTop = el.scrollHeight;
      });
    }
  });

  function parseList(raw: string): string[] {
    return raw
      .split(/[,\n]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  async function ensureDraftTask(): Promise<Task> {
    if (!title.trim()) throw new Error(i18n.t("wiz.titleRequired"));
    const payload = {
      title: title.trim(),
      type,
      priority,
      labels: parseList(labelsText),
      baseBranch: baseBranch.trim() || null,
      extraFiles: parseList(extraFilesText),
      todoMd,
    };
    if (!task) {
      task = await api<Task>(`/api/v1/projects/${project.id}/tasks`, { method: "POST", body: payload });
    } else {
      task = await api<Task>(`/api/v1/tasks/${task.id}`, { method: "PATCH", body: payload });
    }
    onTaskBound?.(task.id);
    return task;
  }

  async function startGrill() {
    error = "";
    onResetStream?.();
    pinChatBottom = true;
    busy = true;
    try {
      const t = await ensureDraftTask();
      step = 3;
      const res = await api<{ message: TaskChatMessage; history: TaskChatMessage[] }>(
        `/api/v1/tasks/${t.id}/wizard/grill`,
        { method: "POST", body: {} },
      );
      chats = res.history;
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
    }
  }

  async function sendGrillMessage() {
    if (!task || !chatInput.trim() || busy) return;
    error = "";
    onResetStream?.();
    pinChatBottom = true;
    busy = true;
    const msg = chatInput.trim();
    chatInput = "";
    try {
      const res = await api<{ message: TaskChatMessage; history: TaskChatMessage[] }>(
        `/api/v1/tasks/${task.id}/wizard/grill`,
        { method: "POST", body: { message: msg } },
      );
      chats = res.history;
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
    }
  }

  async function finalizeGrill() {
    if (!task || busy) return;
    error = "";
    onResetStream?.();
    busy = true;
    try {
      task = await api<Task>(`/api/v1/tasks/${task.id}/wizard/finalize-grill`, { method: "POST", body: {} });
      todoMd = task.todoMd;
      step = 4;
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
    }
  }

  async function runToSpec() {
    if (!task || busy) return;
    error = "";
    onResetStream?.();
    pinStreamBottom = true;
    busy = true;
    try {
      await api<Task>(`/api/v1/tasks/${task.id}`, { method: "PATCH", body: { todoMd } });
      step = 5;
      task = await api<Task>(`/api/v1/tasks/${task.id}/wizard/to-spec`, { method: "POST", body: {} });
      specMd = task.specMd;
      step = 6;
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
      step = 4;
    } finally {
      busy = false;
    }
  }

  async function runToTickets() {
    if (!task || busy) return;
    error = "";
    onResetStream?.();
    pinStreamBottom = true;
    busy = true;
    try {
      await api<Task>(`/api/v1/tasks/${task.id}`, { method: "PATCH", body: { specMd } });
      step = 7;
      task = await api<Task>(`/api/v1/tasks/${task.id}/wizard/to-tickets`, { method: "POST", body: {} });
      step = 8;
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
      step = 6;
    } finally {
      busy = false;
    }
  }

  async function addSubtask() {
    if (!task || !newSubTitle.trim()) return;
    error = "";
    try {
      await api(`/api/v1/projects/${project.id}/tasks`, {
        method: "POST",
        body: { parentId: task.id, title: newSubTitle.trim(), todoMd: newSubTodo.trim(), status: "todo" },
      });
      newSubTitle = "";
      newSubTodo = "";
      task = await api<Task>(`/api/v1/tasks/${task.id}`);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
  }

  async function saveSubtaskEdit(subId: string) {
    if (!task) return;
    error = "";
    try {
      await api(`/api/v1/tasks/${subId}`, {
        method: "PATCH",
        body: {
          title: editSubTitle,
          todoMd: editSubTodo,
          acceptanceCriteria: editSubCriteria.split("\n").map((s) => s.trim()).filter(Boolean),
          blockedBy: editSubBlockedBy,
        },
      });
      editingSubId = null;
      task = await api<Task>(`/api/v1/tasks/${task.id}`);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
  }

  async function deleteSubtask(subId: string) {
    if (!task) return;
    error = "";
    try {
      await api(`/api/v1/tasks/${subId}`, { method: "DELETE" });
      task = await api<Task>(`/api/v1/tasks/${task.id}`);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
  }

  /** Single-session change: to-spec/to-tickets add nothing, so go straight to Finish; the pipeline runs one implement subtask. */
  async function skipToFinish() {
    if (!task || busy) return;
    error = "";
    busy = true;
    try {
      await api<Task>(`/api/v1/tasks/${task.id}`, { method: "PATCH", body: { todoMd } });
      task = await api<Task>(`/api/v1/tasks/${task.id}/subtasks`, { method: "DELETE" });
      specMd = "";
      step = 9;
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
    }
  }

  async function clearAllAndRepeatGrill() {
    if (!task || busy) return;
    error = "";
    busy = true;
    try {
      task = await api<Task>(`/api/v1/tasks/${task.id}/subtasks`, { method: "DELETE" });
      step = 3;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    } finally {
      busy = false;
    }
  }

  async function finishWizard(moveToTodo: boolean) {
    if (!task) return;
    busy = true;
    try {
      await api(`/api/v1/tasks/${task.id}`, { method: "PATCH", body: { todoMd, specMd, wizardStep: 9 } });
      if (moveToTodo) {
        task = await api<Task>(`/api/v1/tasks/${task.id}/move`, { method: "POST", body: { status: "todo" } });
      } else {
        task = await api<Task>(`/api/v1/tasks/${task.id}`);
      }
      onCompleted(task);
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
  aria-label={i18n.t("wiz.title")}
  use:modalDialog={{
    onClose,
    isDirty: () => busy || (!task && Boolean(title.trim() || todoMd.trim())),
    confirmMessage: busy ? i18n.t("wiz.confirmBusy") : i18n.t("wiz.confirmDiscard"),
  }}
>
  <div class="modal-panel wizard-panel">
    <div class="modal-head">
      <div>
        <h2 style="margin:0;font-size:var(--text-lg);">{i18n.t("wiz.heading", { project: project.name })}</h2>
        <div class="stepper">
          <div class="step-now">
            <span class="step-count">{i18n.t("wiz.stepOf", { n: step, total: steps.length })}</span>
            <span class="step-label">{i18n.t(steps[step - 1] ?? "")}</span>
          </div>
          <ol
            class="step-track"
            aria-label={i18n.t("wiz.stepsAria")}
          >
            {#each steps as label, i}
              <li
                class="step-seg"
                class:active={step === i + 1}
                class:done={step > i + 1}
                title={`${i + 1}. ${i18n.t(label)}`}
                aria-current={step === i + 1 ? "step" : undefined}
              >
                <span class="sr-only">{i + 1}. {i18n.t(label)}</span>
              </li>
            {/each}
          </ol>
        </div>
      </div>
      <button class="ghost icon-btn" onclick={onClose} aria-label={i18n.t("wiz.close")}><Icon name="close" size={16} /></button>
    </div>

    <div class="modal-body">
      {#if error}
        <div class="error-banner" role="alert" style="margin-bottom:var(--sp-3);"><Icon name="alert" size={14} /> <span>{error}</span></div>
      {/if}

      {#if step === 1}
        <div class="form-grid">
          <label class="field">
            {i18n.t("wiz.fieldTitle")}
            <input type="text" bind:value={title} placeholder={i18n.t("wiz.titlePh")} />
          </label>
          <div class="row-2">
            <label class="field">
              {i18n.t("type.label")}
              <select bind:value={type} disabled={Boolean(task)}>
                <option value="feature">{i18n.t("type.feature")}</option>
                <option value="bug">{i18n.t("type.bug")}</option>
                <option value="refactor">{i18n.t("type.refactor")}</option>
                <option value="chore">{i18n.t("type.chore")}</option>
              </select>
              {#if isBug}
                <span class="field-hint">{i18n.t("wiz.bugHint")}</span>
              {/if}
            </label>
            <label class="field">
              {i18n.t("prio.label")}
              <select bind:value={priority}>
                <option value="urgent">{i18n.t("prio.urgent")}</option>
                <option value="high">{i18n.t("prio.high")}</option>
                <option value="medium">{i18n.t("prio.medium")}</option>
                <option value="low">{i18n.t("prio.low")}</option>
              </select>
            </label>
            <label class="field">
              {i18n.t("wiz.baseBranch", { branch: project.mainBranch })}
              <input type="text" bind:value={baseBranch} placeholder={project.mainBranch} />
            </label>
            <label class="field">
              {i18n.t("wiz.labels")}
              <input type="text" bind:value={labelsText} placeholder="auth, backend, security" />
            </label>
          </div>
          <label class="field">
            {i18n.t("wiz.extraFiles")}
            <textarea rows="3" class="mono" bind:value={extraFilesText} placeholder="docs/architecture.md&#10;src/auth/index.ts"></textarea>
          </label>
        </div>

      {:else if step === 2}
        <div class="md-toolbar">
          <span style="font-weight:600;font-size:var(--text-sm);">{i18n.t(isBug ? "wiz.descMdBug" : "wiz.descMd")}</span>
          <div class="seg" role="group" aria-label={i18n.t("common.viewMode")}>
            <button class="sm" aria-pressed={!previewMd} class:active={!previewMd} onclick={() => (previewMd = false)}>{i18n.t("action.edit")}</button>
            <button class="sm" aria-pressed={previewMd} class:active={previewMd} onclick={() => (previewMd = true)}>{i18n.t("common.preview")}</button>
          </div>
        </div>
        {#if previewMd}
          <div class="card md-body md-preview-box">{@html renderMarkdown(todoMd)}</div>
        {:else}
          <textarea rows="12" class="mono" bind:value={todoMd} placeholder={i18n.t(isBug ? "wiz.descPhBug" : "wiz.descPh")}></textarea>
        {/if}

      {:else if step === 3}
        <div class="chat-box" bind:this={chatBoxEl} onscroll={handleChatScroll}>
          {#each chats as msg}
            <div class="chat-msg" class:user={msg.role === "user"}>
              <div class="chat-role">{msg.role === "user" ? i18n.t("common.you") : chatRole}</div>
              {#if msg.reasoning}
                <details class="thinking-box">
                  <summary>{i18n.t("common.thinking")}</summary>
                  <pre class="stream-pre">{msg.reasoning}</pre>
                </details>
              {/if}
              <div class="md-body">{@html renderMarkdown(msg.content)}</div>
            </div>
          {/each}
          {#if busy}
            <div class="chat-msg streaming">
              <div class="chat-role">{chatRole}</div>
              {#if streamUsingTools}
                <div class="thinking-label">{i18n.t("wiz.usingTools")}</div>
              {:else if streamReasoning}
                <details class="thinking-box">
                  <summary>{i18n.t("common.thinking")}</summary>
                  <pre class="stream-pre">{streamReasoning}</pre>
                </details>
              {:else if !streamContent}
                <div class="thinking-label">{i18n.t("common.thinking")}</div>
              {/if}
              {#if streamContent}
                <div class="md-body">{@html renderMarkdown(streamContent)}</div>
              {/if}
            </div>
          {/if}
        </div>
        <div class="chat-input-row">
          <textarea
            rows="2"
            bind:value={chatInput}
            placeholder={i18n.t("wiz.chatPh")}
            onkeydown={(e) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) sendGrillMessage();
            }}
          ></textarea>
          <button class="primary" disabled={busy || !chatInput.trim()} onclick={sendGrillMessage}>{i18n.t("wiz.send")}</button>
        </div>

      {:else if step === 4}
        <div class="md-toolbar">
          <span style="font-weight:600;font-size:var(--text-sm);">{i18n.t(isBug ? "wiz.reviewTodoBug" : "wiz.reviewTodo")}</span>
          <div class="toolbar-actions">
            <div class="seg" role="group" aria-label={i18n.t("common.viewMode")}>
              <button class="sm" aria-pressed={previewTodoReview} class:active={previewTodoReview} onclick={() => (previewTodoReview = true)}>{i18n.t("common.preview")}</button>
              <button class="sm" aria-pressed={!previewTodoReview} class:active={!previewTodoReview} onclick={() => (previewTodoReview = false)}>{i18n.t("action.edit")}</button>
            </div>
            <button class="sm" onclick={() => (step = 3)}>{i18n.t("wiz.repeatGrill")}</button>
          </div>
        </div>
        {#if previewTodoReview}
          <div class="card md-body md-preview-box">{@html renderMarkdown(todoMd)}</div>
        {:else}
          <textarea rows="14" class="mono" bind:value={todoMd}></textarea>
        {/if}

      {:else if step === 5}
        <div class="gen-box card">
          <p class="gen-title"><span class="spinner" aria-hidden="true"></span> <strong>{i18n.t(isBug ? "wiz.runningBugReport" : "wiz.runningSpec")}</strong></p>
          {#if streamReasoning}
            <details class="thinking-box">
              <summary>{i18n.t("common.thinking")}</summary>
              <pre class="stream-pre">{streamReasoning}</pre>
            </details>
          {:else if !streamContent}
            <div class="thinking-label">{i18n.t("common.thinking")}</div>
          {/if}
          {#if streamContent}
            <div class="md-body stream-scroll" bind:this={streamEl} onscroll={handleStreamScroll}>{@html renderMarkdown(streamContent)}</div>
          {/if}
        </div>

      {:else if step === 6}
        <div class="md-toolbar">
          <span style="font-weight:600;font-size:var(--text-sm);">{i18n.t(isBug ? "wiz.reviewBugReport" : "wiz.reviewSpec")}</span>
          <div class="toolbar-actions">
            <div class="seg" role="group" aria-label={i18n.t("common.viewMode")}>
              <button class="sm" aria-pressed={previewSpecReview} class:active={previewSpecReview} onclick={() => (previewSpecReview = true)}>{i18n.t("common.preview")}</button>
              <button class="sm" aria-pressed={!previewSpecReview} class:active={!previewSpecReview} onclick={() => (previewSpecReview = false)}>{i18n.t("action.edit")}</button>
            </div>
            <button class="sm" onclick={() => (step = 3)}>{i18n.t("wiz.repeatGrill")}</button>
          </div>
        </div>
        {#if previewSpecReview}
          <div class="card md-body md-preview-box">{@html renderMarkdown(specMd)}</div>
        {:else}
          <textarea rows="15" class="mono" bind:value={specMd}></textarea>
        {/if}

      {:else if step === 7}
        <div class="gen-box card">
          <p class="gen-title"><span class="spinner" aria-hidden="true"></span> <strong>{i18n.t(isBug ? "wiz.runningFixTicket" : "wiz.runningTickets")}</strong></p>
          {#if streamReasoning}
            <details class="thinking-box">
              <summary>{i18n.t("common.thinking")}</summary>
              <pre class="stream-pre">{streamReasoning}</pre>
            </details>
          {:else if !streamContent}
            <div class="thinking-label">{i18n.t("common.thinking")}</div>
          {/if}
          {#if streamContent}
            <pre class="stream-pre stream-scroll" bind:this={streamEl} onscroll={handleStreamScroll}>{streamContent}</pre>
          {/if}
        </div>

      {:else if step === 8}
        <div class="md-toolbar">
          <span style="font-weight:600;font-size:var(--text-sm);">{i18n.t("wiz.reviewSubtasks", { n: task?.subtasks?.length ?? 0 })}</span>
          <button class="sm danger" disabled={busy} onclick={clearAllAndRepeatGrill}>{i18n.t("wiz.deleteAllRepeat")}</button>
        </div>

        <div class="sub-list">
          {#each task?.subtasks ?? [] as sub}
            <div class="card sub-item">
              {#if editingSubId === sub.id}
                <input type="text" bind:value={editSubTitle} />
                <textarea rows="3" class="mono" bind:value={editSubTodo}></textarea>
                <label class="field sub-field">
                  {i18n.t("wiz.acceptanceEdit")}
                  <textarea rows="3" class="mono" bind:value={editSubCriteria}></textarea>
                </label>
                {#if (task?.subtasks?.length ?? 0) > 1}
                  <fieldset class="sub-field blockers">
                    <legend>{i18n.t("wiz.blockedBy")}</legend>
                    {#each (task?.subtasks ?? []).filter((o) => o.id !== sub.id) as other}
                      <label class="check">
                        <input type="checkbox" checked={editSubBlockedBy.includes(other.id)} onchange={() => toggleBlocker(other.id)} />
                        {other.code}
                      </label>
                    {/each}
                  </fieldset>
                {/if}
                <div style="display:flex;gap:8px;margin-top:6px;">
                  <button class="sm primary" onclick={() => saveSubtaskEdit(sub.id)}>{i18n.t("action.save")}</button>
                  <button class="sm" onclick={() => (editingSubId = null)}>{i18n.t("action.cancel")}</button>
                </div>
              {:else}
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
                  <strong>{sub.code} — {sub.title}</strong>
                  <div style="display:flex;gap:6px;">
                    <button
                      class="sm"
                      onclick={() => {
                        editingSubId = sub.id;
                        editSubTitle = sub.title;
                        editSubTodo = sub.todoMd;
                        editSubCriteria = sub.acceptanceCriteria.join("\n");
                        editSubBlockedBy = [...sub.blockedBy];
                      }}
                    >{i18n.t("action.edit")}</button>
                    <button class="sm danger" onclick={() => deleteSubtask(sub.id)}>{i18n.t("action.delete")}</button>
                  </div>
                </div>
                <div class="sub-blocked">
                  {i18n.t("wiz.blockedBy")}:
                  {sub.blockedBy.length ? blockerCodes(sub.blockedBy) : i18n.t("wiz.blockedByNone")}
                </div>
                {#if sub.todoMd}
                  <div class="md-body sub-md">{@html renderMarkdown(sub.todoMd)}</div>
                {/if}
                {#if sub.acceptanceCriteria.length}
                  <div class="sub-md">
                    <strong>{i18n.t("task.acceptance")}</strong>
                    <ul class="sub-criteria">
                      {#each sub.acceptanceCriteria as ac}<li>{ac}</li>{/each}
                    </ul>
                  </div>
                {/if}
              {/if}
            </div>
          {/each}
        </div>

        <div class="card" style="margin-top:var(--sp-3);display:flex;flex-direction:column;gap:8px;">
          <strong style="font-size:var(--text-xs);color:var(--ink-2);">{i18n.t("wiz.addSubtask")}</strong>
          <input type="text" bind:value={newSubTitle} placeholder={i18n.t("wiz.subTitlePh")} />
          <textarea rows="2" class="mono" bind:value={newSubTodo} placeholder={i18n.t("wiz.subTodoPh")}></textarea>
          <div><button class="sm" onclick={addSubtask} disabled={!newSubTitle.trim()}>{i18n.t("wiz.addSubtaskBtn")}</button></div>
        </div>

      {:else if step === 9}
        <div class="empty-state" style="border-style:solid;">
          <h3 style="margin-top:0;color:var(--ink-0);">{i18n.t("wiz.ready", { code: task?.code ?? "", title: task?.title ?? "" })}</h3>
          <p>
            {task?.subtasks?.length
              ? i18n.t("wiz.readySubtasks", { n: task.subtasks.length })
              : i18n.t("wiz.readyNoSubtasks")}
          </p>
          <p>{i18n.t("wiz.readyHint")}</p>
          <div style="display:flex;gap:10px;justify-content:center;margin-top:var(--sp-4);">
            <button disabled={busy} onclick={() => finishWizard(false)}>{i18n.t("wiz.saveDraft")}</button>
            <button class="primary" disabled={busy} onclick={() => finishWizard(true)}>{i18n.t("wiz.saveTodo")}</button>
          </div>
        </div>
      {/if}
    </div>

    <div class="modal-foot">
      <div>
        {#if step === 2}
          <button onclick={() => (step = 1)}>{i18n.t("wiz.back")}</button>
        {:else if step === 4}
          <button onclick={() => (step = 3)}>{i18n.t("wiz.backGrill")}</button>
        {:else if step === 6}
          <button onclick={() => (step = 4)}>{i18n.t("wiz.backTodo")}</button>
        {:else if step === 8}
          <button onclick={() => (step = 6)}>{i18n.t("wiz.backSpec")}</button>
        {/if}
      </div>
      <div style="display:flex;gap:8px;">
        <button class="ghost" onclick={onClose}>{i18n.t("action.close")}</button>
        {#if step === 1}
          <button class="primary" disabled={!title.trim()} onclick={() => (step = 2)}>{i18n.t("wiz.nextText")}</button>
        {:else if step === 2}
          <button class="primary" disabled={busy || !todoMd.trim()} onclick={startGrill}>{i18n.t(isBug ? "wiz.startBugIntake" : "wiz.startGrill")}</button>
        {:else if step === 3}
          <button class="primary" disabled={busy || chats.length === 0} onclick={finalizeGrill}>{i18n.t("wiz.finalizeGrill")}</button>
        {:else if step === 4}
          {#if !isBug}
            <button disabled={busy} onclick={skipToFinish} title={i18n.t("wiz.skipSpecHint")}>{i18n.t("wiz.skipSpec")}</button>
          {/if}
          <button class="primary" disabled={busy} onclick={runToSpec}>{i18n.t(isBug ? "wiz.nextBugReport" : "wiz.nextSpec")}</button>
        {:else if step === 6}
          <button class="primary" disabled={busy} onclick={runToTickets}>{i18n.t(isBug ? "wiz.nextFixTicket" : "wiz.nextTickets")}</button>
        {:else if step === 8}
          <button class="primary" onclick={() => (step = 9)}>{i18n.t("wiz.nextFinish")}</button>
        {/if}
      </div>
    </div>
  </div>
</div>

<style>
  .wizard-panel { width: min(980px, 100%); }
  .stepper { margin-top: var(--sp-2); display: flex; flex-direction: column; gap: 6px; min-width: min(420px, 60vw); }
  .step-now { display: flex; align-items: baseline; gap: var(--sp-2); font-size: var(--text-sm); }
  .step-count { color: var(--ink-3); font-variant-numeric: tabular-nums; }
  .step-label { color: var(--ink-1); font-weight: 600; }
  .step-track { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(9, 1fr); gap: 3px; }
  .step-seg { height: 4px; border-radius: var(--radius-pill); background: var(--bg-subtle); }
  .step-seg.done { background: var(--accent-line); }
  .step-seg.active { background: var(--accent); }
  .form-grid { display: flex; flex-direction: column; gap: var(--sp-3); }
  .row-2 { display: grid; grid-template-columns: 1fr 1fr; gap: var(--sp-3); }
  @media (max-width: 640px) {
    .row-2 { grid-template-columns: 1fr; }
    .stepper { min-width: 0; }
  }
  .field-hint { font-size: var(--text-xs); font-weight: 400; color: var(--ink-2); }
  .md-toolbar { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: var(--sp-2); }
  .toolbar-actions { display: flex; align-items: center; gap: 8px; }
  .seg { display: flex; gap: 4px; }
  .seg button.active { background: var(--accent-soft); border-color: var(--accent-line); color: var(--accent); }
  .md-preview-box { max-height: 52vh; overflow: auto; }
  .chat-box { display: flex; flex-direction: column; gap: var(--sp-3); max-height: 46vh; overflow-y: auto; padding-right: 4px; margin-bottom: var(--sp-3); }
  .chat-msg { background: var(--bg-elevated); border: 1px solid var(--border-subtle); border-radius: var(--radius-md); padding: var(--sp-3); }
  .chat-msg.user { background: var(--accent-soft); border-color: var(--accent-line); }
  .chat-role { font-size: var(--text-xs); font-weight: 700; color: var(--ink-2); margin-bottom: 4px; }
  .chat-input-row { display: flex; gap: var(--sp-2); align-items: flex-end; }
  .stream-pre { margin: 0; font-family: var(--font-mono); font-size: 0.78rem; white-space: pre-wrap; color: var(--ink-1); }
  .stream-scroll { max-height: 46vh; overflow-y: auto; padding: 10px; background: var(--bg-canvas); border: 1px solid var(--border-subtle); border-radius: var(--radius-sm); margin-top: 8px; }
  .gen-box { display: flex; flex-direction: column; gap: 6px; }
  .gen-title { margin: 0 0 6px; display: flex; align-items: center; gap: 8px; }
  .thinking-label { font-size: var(--text-xs); color: var(--ink-2); font-style: italic; }
  .thinking-box { margin: 4px 0 8px; }
  .thinking-box summary { cursor: pointer; font-size: var(--text-xs); color: var(--ink-2); font-style: italic; user-select: none; }
  .thinking-box pre { margin-top: 6px; padding: 8px 10px; background: var(--bg-canvas); border: 1px solid var(--border-subtle); border-radius: var(--radius-sm); max-height: 220px; overflow-y: auto; color: var(--ink-2); }
  .sub-list { display: flex; flex-direction: column; gap: var(--sp-2); }
  .sub-item { padding: var(--sp-3); }
  .sub-md { margin-top: 6px; font-size: var(--text-xs); color: var(--ink-2); }
  .sub-blocked { margin-top: 4px; font-size: var(--text-xs); color: var(--ink-2); }
  .sub-criteria { margin: 4px 0 0; padding-left: 18px; }
  .sub-field { margin-top: 6px; }
  .blockers { border: 1px solid var(--border-subtle); border-radius: var(--radius-sm); padding: 6px 10px; display: flex; flex-wrap: wrap; gap: 10px; font-size: var(--text-xs); }
  .blockers legend { padding: 0 4px; color: var(--ink-2); }
  .check { display: inline-flex; align-items: center; gap: 4px; }
  .sub-md :global(p:first-child) { margin-top: 0; }
  .sub-md :global(p:last-child) { margin-bottom: 0; }
</style>
