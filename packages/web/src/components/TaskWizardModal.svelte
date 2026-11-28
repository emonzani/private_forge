<script lang="ts">
  import Icon from "./Icon.svelte";
  import { api } from "../lib/api.ts";
  import { renderMarkdown } from "../lib/markdown.ts";
  import { modalDialog } from "../lib/modal.ts";
  import type { Project, Task, TaskChatMessage, TaskPriority } from "../lib/types.ts";

  let {
    project,
    streamContent = "",
    streamReasoning = "",
    onResetStream,
    onTaskBound,
    onClose,
    onCompleted,
  }: {
    project: Project;
    streamContent?: string;
    streamReasoning?: string;
    onResetStream?: () => void;
    onTaskBound?: (taskId: string) => void;
    onClose: () => void;
    onCompleted: (task: Task) => void;
  } = $props();

  const STEPS = [
    "1. Metadata",
    "2. Todo",
    "3. Grill Chat",
    "4. Review Todo",
    "5. To Spec",
    "6. Review Spec",
    "7. To Tickets",
    "8. Review Subtasks",
    "9. Finish",
  ];

  let step = $state(1);
  let busy = $state(false);
  let error = $state("");

  // Step 1 & 2 fields
  let title = $state("");
  let priority = $state<TaskPriority>("medium");
  let labelsText = $state("");
  let baseBranch = $state("");
  let extraFilesText = $state("");
  let todoMd = $state("");
  let previewMd = $state(false);
  let previewTodoReview = $state(true);
  let previewSpecReview = $state(true);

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
    if (!title.trim()) throw new Error("Title is required");
    const payload = {
      title: title.trim(),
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
    await api(`/api/v1/tasks/${subId}`, { method: "PATCH", body: { title: editSubTitle, todoMd: editSubTodo } });
    editingSubId = null;
    task = await api<Task>(`/api/v1/tasks/${task.id}`);
  }

  async function deleteSubtask(subId: string) {
    if (!task) return;
    await api(`/api/v1/tasks/${subId}`, { method: "DELETE" });
    task = await api<Task>(`/api/v1/tasks/${task.id}`);
  }

  async function clearAllAndRepeatGrill() {
    if (!task || busy) return;
    busy = true;
    try {
      task = await api<Task>(`/api/v1/tasks/${task.id}/subtasks`, { method: "DELETE" });
      step = 3;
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
  aria-label="New Task Wizard"
  use:modalDialog={{
    onClose,
    isDirty: () => busy || (!task && Boolean(title.trim() || todoMd.trim())),
    confirmMessage: busy ? "An LLM generation is in progress. Close the wizard anyway?" : "Discard this unsaved task draft?",
  }}
>
  <div class="modal-panel wizard-panel">
    <div class="modal-head">
      <div>
        <h2 style="margin:0;font-size:var(--text-lg);">New Task Wizard — {project.name}</h2>
        <div class="stepper" aria-label="Wizard steps">
          {#each STEPS as label, i}
            <span class="step-pill" class:active={step === i + 1} class:done={step > i + 1}>{label}</span>
          {/each}
        </div>
      </div>
      <button class="ghost icon-btn" onclick={onClose} aria-label="Close wizard"><Icon name="close" size={16} /></button>
    </div>

    <div class="modal-body">
      {#if error}
        <div class="error-banner" role="alert" style="margin-bottom:var(--sp-3);"><Icon name="alert" size={15} /> <span>{error}</span></div>
      {/if}

      {#if step === 1}
        <div class="form-grid">
          <label class="field">
            Title *
            <input type="text" bind:value={title} placeholder="e.g. Add OAuth2 PKCE login flow" />
          </label>
          <div class="row-2">
            <label class="field">
              Priority
              <select bind:value={priority}>
                <option value="urgent">Urgent</option>
                <option value="high">High</option>
                <option value="medium">Medium</option>
                <option value="low">Low</option>
              </select>
            </label>
            <label class="field">
              Reference Git Branch (optional, overrides "{project.mainBranch}")
              <input type="text" bind:value={baseBranch} placeholder={project.mainBranch} />
            </label>
          </div>
          <label class="field">
            Labels (comma-separated)
            <input type="text" bind:value={labelsText} placeholder="auth, backend, security" />
          </label>
          <label class="field">
            Additional File Paths (comma or newline separated, relative to project dir)
            <textarea rows="3" class="mono" bind:value={extraFilesText} placeholder="docs/architecture.md&#10;src/auth/index.ts"></textarea>
          </label>
        </div>

      {:else if step === 2}
        <div class="md-toolbar">
          <span style="font-weight:600;font-size:var(--text-sm);">Task Description (Markdown)</span>
          <div class="seg" role="group" aria-label="View mode">
            <button class="sm" aria-pressed={!previewMd} class:active={!previewMd} onclick={() => (previewMd = false)}>Edit</button>
            <button class="sm" aria-pressed={previewMd} class:active={previewMd} onclick={() => (previewMd = true)}>Preview</button>
          </div>
        </div>
        {#if previewMd}
          <div class="card md-body md-preview-box">{@html renderMarkdown(todoMd)}</div>
        {:else}
          <textarea rows="12" class="mono" bind:value={todoMd} placeholder="Describe what you want to build, constraints, and goals…"></textarea>
        {/if}

      {:else if step === 3}
        <div class="chat-box" bind:this={chatBoxEl} onscroll={handleChatScroll}>
          {#each chats as msg}
            <div class="chat-msg" class:user={msg.role === "user"}>
              <div class="chat-role">{msg.role === "user" ? "You" : "grill-with-docs"}</div>
              {#if msg.reasoning}
                <details class="thinking-box">
                  <summary>thinking…</summary>
                  <pre class="stream-pre">{msg.reasoning}</pre>
                </details>
              {/if}
              <div class="md-body">{@html renderMarkdown(msg.content)}</div>
            </div>
          {/each}
          {#if busy}
            <div class="chat-msg streaming">
              <div class="chat-role">grill-with-docs</div>
              {#if streamReasoning}
                <details class="thinking-box">
                  <summary>thinking…</summary>
                  <pre class="stream-pre">{streamReasoning}</pre>
                </details>
              {:else if !streamContent}
                <div class="thinking-label">thinking…</div>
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
            placeholder="Answer the questions or add clarifications (Ctrl+Enter to send)…"
            onkeydown={(e) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) sendGrillMessage();
            }}
          ></textarea>
          <button class="primary" disabled={busy || !chatInput.trim()} onclick={sendGrillMessage}>Send</button>
        </div>

      {:else if step === 4}
        <div class="md-toolbar">
          <span style="font-weight:600;font-size:var(--text-sm);">Review & Refine Task (todo)</span>
          <div class="toolbar-actions">
            <div class="seg" role="group" aria-label="View mode">
              <button class="sm" aria-pressed={previewTodoReview} class:active={previewTodoReview} onclick={() => (previewTodoReview = true)}>Preview</button>
              <button class="sm" aria-pressed={!previewTodoReview} class:active={!previewTodoReview} onclick={() => (previewTodoReview = false)}>Edit</button>
            </div>
            <button class="sm" onclick={() => (step = 3)}>Repeat Step 3 (Grill)</button>
          </div>
        </div>
        {#if previewTodoReview}
          <div class="card md-body md-preview-box">{@html renderMarkdown(todoMd)}</div>
        {:else}
          <textarea rows="14" class="mono" bind:value={todoMd}></textarea>
        {/if}

      {:else if step === 5}
        <div class="gen-box card">
          <p class="gen-title"><span class="spinner" aria-hidden="true"></span> <strong>Running <code>to-spec</code> skill…</strong></p>
          {#if streamReasoning}
            <details class="thinking-box">
              <summary>thinking…</summary>
              <pre class="stream-pre">{streamReasoning}</pre>
            </details>
          {:else if !streamContent}
            <div class="thinking-label">thinking…</div>
          {/if}
          {#if streamContent}
            <div class="md-body stream-scroll" bind:this={streamEl} onscroll={handleStreamScroll}>{@html renderMarkdown(streamContent)}</div>
          {/if}
        </div>

      {:else if step === 6}
        <div class="md-toolbar">
          <span style="font-weight:600;font-size:var(--text-sm);">Review & Edit Specification</span>
          <div class="toolbar-actions">
            <div class="seg" role="group" aria-label="View mode">
              <button class="sm" aria-pressed={previewSpecReview} class:active={previewSpecReview} onclick={() => (previewSpecReview = true)}>Preview</button>
              <button class="sm" aria-pressed={!previewSpecReview} class:active={!previewSpecReview} onclick={() => (previewSpecReview = false)}>Edit</button>
            </div>
            <button class="sm" onclick={() => (step = 3)}>Repeat Step 3 (Grill)</button>
          </div>
        </div>
        {#if previewSpecReview}
          <div class="card md-body md-preview-box">{@html renderMarkdown(specMd)}</div>
        {:else}
          <textarea rows="15" class="mono" bind:value={specMd}></textarea>
        {/if}

      {:else if step === 7}
        <div class="gen-box card">
          <p class="gen-title"><span class="spinner" aria-hidden="true"></span> <strong>Running <code>to-tickets</code> skill…</strong></p>
          {#if streamReasoning}
            <details class="thinking-box">
              <summary>thinking…</summary>
              <pre class="stream-pre">{streamReasoning}</pre>
            </details>
          {:else if !streamContent}
            <div class="thinking-label">thinking…</div>
          {/if}
          {#if streamContent}
            <pre class="stream-pre stream-scroll" bind:this={streamEl} onscroll={handleStreamScroll}>{streamContent}</pre>
          {/if}
        </div>

      {:else if step === 8}
        <div class="md-toolbar">
          <span style="font-weight:600;font-size:var(--text-sm);">Review Subtasks ({task?.subtasks?.length ?? 0})</span>
          <button class="sm danger" disabled={busy} onclick={clearAllAndRepeatGrill}>Delete All & Repeat Step 3</button>
        </div>

        <div class="sub-list">
          {#each task?.subtasks ?? [] as sub}
            <div class="card sub-item">
              {#if editingSubId === sub.id}
                <input type="text" bind:value={editSubTitle} />
                <textarea rows="3" class="mono" bind:value={editSubTodo}></textarea>
                <div style="display:flex;gap:8px;margin-top:6px;">
                  <button class="sm primary" onclick={() => saveSubtaskEdit(sub.id)}>Save</button>
                  <button class="sm" onclick={() => (editingSubId = null)}>Cancel</button>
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
                      }}
                    >Edit</button>
                    <button class="sm danger" onclick={() => deleteSubtask(sub.id)}>Delete</button>
                  </div>
                </div>
                {#if sub.todoMd}
                  <div class="md-body sub-md">{@html renderMarkdown(sub.todoMd)}</div>
                {/if}
              {/if}
            </div>
          {/each}
        </div>

        <div class="card" style="margin-top:var(--sp-3);display:flex;flex-direction:column;gap:8px;">
          <strong style="font-size:var(--text-xs);color:var(--ink-2);">Add Subtask</strong>
          <input type="text" bind:value={newSubTitle} placeholder="Subtask title" />
          <textarea rows="2" class="mono" bind:value={newSubTodo} placeholder="What to build end-to-end"></textarea>
          <div><button class="sm" onclick={addSubtask} disabled={!newSubTitle.trim()}>+ Add Subtask</button></div>
        </div>

      {:else if step === 9}
        <div class="empty-state" style="border-style:solid;">
          <h3 style="margin-top:0;color:var(--ink-0);">Task Ready: {task?.code} — {task?.title}</h3>
          <p>{task?.subtasks?.length ?? 0} subtask(s) prepared. The task is currently saved as <strong>New (Draft)</strong>.</p>
          <p>The system will only execute it once you move it to <strong>Todo</strong>.</p>
          <div style="display:flex;gap:10px;justify-content:center;margin-top:var(--sp-4);">
            <button disabled={busy} onclick={() => finishWizard(false)}>Save as New (Draft)</button>
            <button class="primary" disabled={busy} onclick={() => finishWizard(true)}>Save & Move to Todo</button>
          </div>
        </div>
      {/if}
    </div>

    <div class="modal-foot">
      <div>
        {#if step === 2}
          <button onclick={() => (step = 1)}>← Back</button>
        {:else if step === 4}
          <button onclick={() => (step = 3)}>← Back to Grill</button>
        {:else if step === 6}
          <button onclick={() => (step = 4)}>← Back to Todo</button>
        {:else if step === 8}
          <button onclick={() => (step = 6)}>← Back to Spec</button>
        {/if}
      </div>
      <div style="display:flex;gap:8px;">
        <button class="ghost" onclick={onClose}>Close</button>
        {#if step === 1}
          <button class="primary" disabled={!title.trim()} onclick={() => (step = 2)}>Next: Task Text →</button>
        {:else if step === 2}
          <button class="primary" disabled={busy || !todoMd.trim()} onclick={startGrill}>Start Step 3: Grill with Docs →</button>
        {:else if step === 3}
          <button class="primary" disabled={busy || chats.length === 0} onclick={finalizeGrill}>Finalize Grill & Rewrite Task →</button>
        {:else if step === 4}
          <button class="primary" disabled={busy} onclick={runToSpec}>Next: Generate Spec (to-spec) →</button>
        {:else if step === 6}
          <button class="primary" disabled={busy} onclick={runToTickets}>Next: Create Subtasks (to-tickets) →</button>
        {:else if step === 8}
          <button class="primary" onclick={() => (step = 9)}>Next: Finish →</button>
        {/if}
      </div>
    </div>
  </div>
</div>

<style>
  .wizard-panel { width: min(980px, 100%); }
  .stepper { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 8px; }
  .step-pill {
    font-size: 0.7rem;
    padding: 2px 7px;
    border-radius: var(--radius-pill);
    background: var(--bg-subtle);
    color: var(--ink-2);
    border: 1px solid var(--border-subtle);
  }
  .step-pill.active { background: var(--accent-soft); color: var(--accent); border-color: var(--accent-line); font-weight: 600; }
  .step-pill.done { background: var(--ok-soft); color: var(--ok); border-color: var(--ok-line); }
  .form-grid { display: flex; flex-direction: column; gap: var(--sp-3); }
  .row-2 { display: grid; grid-template-columns: 1fr 1fr; gap: var(--sp-3); }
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
  .sub-md :global(p:first-child) { margin-top: 0; }
  .sub-md :global(p:last-child) { margin-bottom: 0; }
</style>
