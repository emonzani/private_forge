<script lang="ts">
  import { onDestroy, untrack } from "svelte";
  import { flip } from "svelte/animate";
  import { fly } from "svelte/transition";
  import Icon from "../components/Icon.svelte";
  import { api } from "../lib/api.ts";
  import { i18n } from "../lib/i18n.svelte.ts";

  const reducedMotion = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  const animMs = reducedMotion ? 0 : 180;
  import { renderMarkdown } from "../lib/markdown.ts";
  import type { Project } from "../lib/types.ts";

  interface Checkpoint {
    id: string;
    stepIndex: number;
    kind: string;
    toolName: string | null;
    replaySafe: boolean;
    payload: Record<string, unknown>;
    createdAt: string;
  }

  interface RunSummary {
    id: string;
    projectId: string;
    projectName: string;
    taskId: string;
    taskCode: string;
    taskTitle: string;
    branch: string | null;
    stage: string;
    status: string;
    stepIndex: number;
    error: string | null;
    startedAt: string;
    finishedAt: string | null;
  }

  interface RunDetail extends RunSummary {
    checkpoints: Checkpoint[];
  }

  interface SandboxStatus {
    platform: string;
    activeBackend: string;
    enforced: boolean;
    details: string;
  }

  let {
    project,
    liveTick = 0,
  }: {
    project: Project | null;
    liveTick?: number;
  } = $props();

  let runs = $state<RunSummary[]>([]);
  let selectedId = $state<string | null>(null);
  let detail = $state<RunDetail | null>(null);
  let runDiff = $state<{ available: boolean; branch: string | null; stat: string; diff: string } | null>(null);
  let sandbox = $state<SandboxStatus | null>(null);
  let statusFilter = $state<"all" | "running" | "paused" | "completed" | "failed">("all");
  let scopeProjectOnly = $state(true);
  let loading = $state(true);
  let error = $state("");

  let filteredRuns = $derived(
    runs.filter((r) => {
      if (statusFilter === "running") return r.status === "running";
      if (statusFilter === "paused") return r.status === "paused";
      if (statusFilter === "completed") return r.status === "completed";
      if (statusFilter === "failed") return r.status === "failed" || r.status === "cancelled";
      return true;
    }),
  );

  function fmtDuration(start: string, end: string | null): string {
    const ms = Math.max(0, (end ? new Date(end).getTime() : Date.now()) - new Date(start).getTime());
    if (ms < 1000) return `${ms}ms`;
    const s = ms / 1000;
    if (s < 60) return `${s.toFixed(1)}s`;
    const totalSec = Math.round(s);
    return `${Math.floor(totalSec / 60)}m ${totalSec % 60}s`;
  }

  function badgeClass(status: string): string {
    if (status === "completed" || status === "ok") return "ok";
    if (status === "running") return "info";
    if (status === "paused") return "warn";
    if (status === "failed" || status === "cancelled") return "danger";
    return "";
  }

  let loadSeq = 0;

  async function load(includeDiff = true) {
    const seq = ++loadSeq;
    error = "";
    try {
      const qs = scopeProjectOnly && project ? `?projectId=${encodeURIComponent(project.id)}` : "";
      const [list, sbx] = await Promise.all([
        api<RunSummary[]>(`/api/v1/runs${qs}`),
        sandbox ? Promise.resolve(sandbox) : api<SandboxStatus>("/api/v1/sandbox/status").catch(() => null),
      ]);
      if (seq !== loadSeq) return; // a newer load (other project or filter) has started
      runs = list;
      if (sbx && !sandbox) sandbox = sbx;
      const target = selectedId && list.some((r) => r.id === selectedId) ? selectedId : list[0]?.id ?? null;
      if (target) await openRun(target, includeDiff || target !== detail?.id);
      else {
        selectedId = null;
        detail = null;
        runDiff = null;
      }
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      loading = false;
    }
  }

  async function openRun(id: string, fetchDiff = true) {
    selectedId = id;
    try {
      const run = await api<RunDetail>(`/api/v1/runs/${id}`);
      if (selectedId !== id) return;
      if (detail?.id !== id) runDiff = null;
      detail = run;
      if (fetchDiff) {
        const diff = await api<typeof runDiff>(`/api/v1/runs/${id}/diff`).catch(() => null);
        if (selectedId === id) runDiff = diff;
      }
    } catch (e) {
      if (selectedId === id) error = e instanceof Error ? e.message : String(e);
    }
  }

  async function cancelRun() {
    if (!detail) return;
    try {
      await api(`/api/v1/runs/${detail.id}/cancel`, { method: "POST", body: {} });
      await load(true);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
  }

  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  onDestroy(() => {
    if (debounceTimer) clearTimeout(debounceTimer);
  });

  $effect(() => {
    project?.id;
    scopeProjectOnly;
    untrack(() => void load(true));
  });

  $effect(() => {
    if (liveTick > 0) {
      untrack(() => {
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => void load(false), 1200);
      });
    }
  });
</script>

<section class="runs-wrap">
  <header class="view-head">
    <div>
      <h1>{i18n.t("runs.title")}</h1>
      <div class="sub-bar">
        <span>{i18n.t("runs.subtitle")}</span>
        {#if sandbox}
          <span class="badge" class:ok={sandbox.enforced} class:warn={!sandbox.enforced} title={sandbox.details}>
            <Icon name="shield" size={12} /> Sandbox: {sandbox.activeBackend}
          </span>
        {/if}
      </div>
    </div>
    <div class="controls-bar">
      {#if project}
        <label class="scope-check">
          <input type="checkbox" bind:checked={scopeProjectOnly} /> {i18n.t("runs.projectOnly")}
        </label>
      {/if}
      <div class="seg" role="group" aria-label="Filter runs">
        {#each ["all", "running", "paused", "completed", "failed"] as f}
          <button class="sm" aria-pressed={statusFilter === f} class:active={statusFilter === f} onclick={() => (statusFilter = f as typeof statusFilter)}>{f}</button>
        {/each}
      </div>
      <button class="sm" onclick={() => load(true)}><Icon name="refresh" size={12} /> {i18n.t("action.refresh")}</button>
    </div>
  </header>

  {#if error}
    <div class="error-banner" role="alert"><Icon name="alert" size={14} /> <span>{error}</span></div>
  {/if}

  <div class="runs-layout">
    <div class="card list-pane" aria-busy={loading}>
      {#if loading}
        <div class="loading-state"><span class="spinner" aria-hidden="true"></span> Loading runs…</div>
      {:else if !filteredRuns.length}
        <div class="empty-state">
          <Icon name="inbox" size={24} />
          <div>No agent runs yet. Move a task to <strong>Todo</strong> to start execution.</div>
        </div>
      {:else}
        {#each filteredRuns as r (r.id)}
          <div animate:flip={{ duration: animMs }} in:fly={{ y: -8, duration: animMs }}>
            <button class="run-item" class:active={detail?.id === r.id} onclick={() => openRun(r.id)}>
              <div class="run-row">
                <span class="badge {badgeClass(r.status)}">{r.status}</span>
                <span class="muted mono tabular">{fmtDuration(r.startedAt, r.finishedAt)}</span>
              </div>
              <div class="run-title"><strong>{r.taskCode}</strong> · <span class="mono">{r.stage}</span></div>
              <div class="run-row muted tabular">
                <span>{r.stepIndex} steps</span>
                <span>{new Date(r.startedAt).toLocaleTimeString()}</span>
              </div>
            </button>
          </div>
        {/each}
      {/if}
    </div>

    <div class="card detail-pane">
      {#if detail}
        <div class="detail-head">
          <div class="detail-meta">
            <span class="badge {badgeClass(detail.status)}">{detail.status}</span>
            <strong>{detail.taskCode} — {detail.taskTitle}</strong>
            <span class="badge accent">{detail.stage}</span>
            {#if detail.branch}<span class="badge info mono"><Icon name="branch" size={12} /> {detail.branch}</span>{/if}
            <span class="muted mono tabular">{fmtDuration(detail.startedAt, detail.finishedAt)}</span>
          </div>
          {#if detail.status === "running"}
            <button class="sm danger" onclick={cancelRun}><Icon name="stop" size={12} /> Cancel</button>
          {/if}
        </div>

        {#if detail.error}
          <div class="error-banner" role="alert" style="margin-bottom:var(--sp-3);"><Icon name="alert" size={14} /> <span>{detail.error}</span></div>
        {/if}

        {#if runDiff?.available && runDiff.diff}
          <details class="card diff-box">
            <summary class="diff-summary">
              <strong>Inspect Diff</strong>
              {#if runDiff.branch}<span class="badge mono">{runDiff.branch}</span>{/if}
            </summary>
            {#if runDiff.stat}<pre class="code-pre" style="margin-bottom:8px;">{runDiff.stat}</pre>{/if}
            <pre class="code-pre">{runDiff.diff}</pre>
          </details>
        {/if}

        <h3 class="traj-heading">Trajectory (<span class="tabular">{detail.checkpoints.length}</span> checkpoints)</h3>

        <div class="traj">
          {#each [...detail.checkpoints].reverse() as cp (cp.id)}
            <div class="traj-item" animate:flip={{ duration: animMs }} in:fly={{ y: -10, duration: animMs }}>
              <span class="traj-dot {cp.kind}"></span>
              <details class="traj-card" open={cp.kind === "finish" || cp.kind === "assistant"}>
                <summary class="traj-summary">
                  <span class="badge" class:info={cp.kind === "assistant"} class:accent={cp.kind === "tool"} class:ok={cp.kind === "finish"}>
                    Step {cp.stepIndex} · {cp.kind}{cp.toolName ? ` · ${cp.toolName}` : ""}
                  </span>
                  {#if cp.kind === "assistant" && Array.isArray(cp.payload.toolCalls) && cp.payload.toolCalls.length}
                    <span class="muted mono">→ {(cp.payload.toolCalls as string[]).join(", ")}</span>
                  {/if}
                  <span class="muted mono tabular" style="margin-left:auto;">{new Date(cp.createdAt).toLocaleTimeString()}</span>
                </summary>

                <div class="traj-body">
                  {#if cp.kind === "assistant"}
                    {#if typeof cp.payload.content === "string" && cp.payload.content}
                      <div class="md-body">{@html renderMarkdown(cp.payload.content)}</div>
                    {/if}
                    {#if cp.payload.usage && typeof cp.payload.usage === "object"}
                      {@const u = cp.payload.usage as { promptTokens?: number; completionTokens?: number }}
                      <div class="muted mono" style="margin-top:6px;">
                        tokens: {u.promptTokens ?? 0} prompt / {u.completionTokens ?? 0} completion
                      </div>
                    {/if}
                  {:else if cp.kind === "tool"}
                    {#if cp.payload.args}
                      <div class="muted" style="margin-bottom:4px;">Arguments:</div>
                      <pre class="code-pre">{JSON.stringify(cp.payload.args, null, 2)}</pre>
                    {/if}
                    {#if typeof cp.payload.outputPreview === "string" && cp.payload.outputPreview}
                      <div class="muted" style="margin:8px 0 4px;">Output:</div>
                      <pre class="code-pre">{cp.payload.outputPreview}</pre>
                    {/if}
                  {:else if cp.kind === "finish"}
                    <div style="margin-bottom:6px;">
                      <span class="badge" class:ok={Boolean(cp.payload.ok)} class:danger={!cp.payload.ok}>
                        {cp.payload.ok ? "VERDICT: OK" : "VERDICT: KO"}
                      </span>
                      <strong style="margin-left:8px;">{String(cp.payload.summary ?? "")}</strong>
                    </div>
                    {#if typeof cp.payload.details === "string" && cp.payload.details}
                      <div class="md-body">{@html renderMarkdown(cp.payload.details)}</div>
                    {/if}
                  {:else}
                    <pre class="code-pre">{JSON.stringify(cp.payload, null, 2)}</pre>
                  {/if}
                </div>
              </details>
            </div>
          {:else}
            <div class="empty-state">{detail.status === "running" ? "Waiting for first checkpoint…" : "No checkpoints were recorded for this run."}</div>
          {/each}
        </div>
      {:else}
        <div class="empty-state">Select a run from the left to inspect its step-by-step trajectory.</div>
      {/if}
    </div>
  </div>
</section>

<style>
  .runs-wrap { display: flex; flex-direction: column; gap: var(--sp-4); }
  .view-head { display: flex; justify-content: space-between; align-items: flex-start; gap: var(--sp-3); flex-wrap: wrap; }
  .view-head h1 { margin: 0; font-size: var(--text-xl); }
  .sub-bar { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-top: 5px; font-size: var(--text-xs); color: var(--ink-2); }
  .controls-bar { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .scope-check { display: inline-flex; align-items: center; gap: 6px; font-size: var(--text-xs); color: var(--ink-2); }
  .detail-meta { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .traj-heading { margin: 0 0 12px; font-size: var(--text-base); }
  .seg { display: flex; gap: 4px; }
  .seg button.active { background: var(--accent-soft); border-color: var(--accent-line); color: var(--accent); }
  .runs-layout { display: grid; grid-template-columns: 310px 1fr; gap: var(--sp-4); align-items: start; }
  .list-pane { max-height: calc(100vh - 150px); overflow-y: auto; padding: var(--sp-2); display: flex; flex-direction: column; gap: 6px; }
  .detail-pane { max-height: calc(100vh - 150px); overflow-y: auto; padding: var(--sp-4) var(--sp-5); }
  .run-item {
    width: 100%;
    text-align: left;
    padding: 10px 12px;
    border: 1px solid var(--border-subtle);
    background: var(--bg-elevated);
    border-radius: var(--radius-sm);
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 5px;
  }
  .run-item:hover { border-color: var(--border-strong); }
  .run-item.active { border-color: var(--accent-line); background: var(--bg-hover); box-shadow: inset 3px 0 0 var(--accent); }
  .run-row { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  .run-title { font-size: var(--text-sm); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .detail-head { display: flex; justify-content: space-between; align-items: center; gap: 10px; margin-bottom: var(--sp-4); padding-bottom: var(--sp-3); border-bottom: 1px solid var(--border-subtle); }
  .diff-box { margin-bottom: var(--sp-4); padding: var(--sp-3); background: var(--bg-elevated); }
  .diff-summary { cursor: pointer; display: flex; align-items: center; gap: 8px; font-size: var(--text-sm); }
  .traj { display: flex; flex-direction: column; gap: 10px; border-left: 2px solid var(--border-subtle); padding-left: 16px; margin-left: 6px; }
  .traj-item { position: relative; }
  .traj-dot { position: absolute; left: -22px; top: 14px; width: 10px; height: 10px; border-radius: 50%; background: var(--ink-3); border: 2px solid var(--bg-surface); }
  .traj-dot.assistant { background: var(--info); }
  .traj-dot.tool { background: var(--accent); }
  .traj-dot.finish { background: var(--ok); }
  .traj-card { background: var(--bg-elevated); border: 1px solid var(--border-subtle); border-radius: var(--radius-sm); padding: 10px 12px; }
  .traj-summary { cursor: pointer; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: var(--text-xs); }
  .traj-body { margin-top: 10px; padding-top: 8px; border-top: 1px solid var(--border-subtle); }
  .code-pre { margin: 0; padding: 10px; background: var(--bg-canvas); border: 1px solid var(--border-subtle); border-radius: var(--radius-sm); font-family: var(--font-mono); font-size: 0.76rem; overflow: auto; max-height: 260px; white-space: pre-wrap; }
  .muted { font-size: var(--text-xs); color: var(--ink-2); }
  .mono { font-family: var(--font-mono); }

  @media (max-width: 960px) {
    .runs-layout { grid-template-columns: 1fr; }
  }
</style>
