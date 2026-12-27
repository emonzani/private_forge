<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import Icon from "../components/Icon.svelte";
  import TimeSeriesChart from "../components/TimeSeriesChart.svelte";
  import { api } from "../lib/api.ts";
  import { i18n } from "../lib/i18n.svelte.ts";
  import type { LlmEndpoint } from "../lib/types.ts";

  interface Overview {
    host: {
      cpuPct: number;
      memUsedPct: number;
      memUsedGb: number;
      memTotalGb: number;
      diskUsedPct: number;
      loadAvg1m: number;
      uptimeSec: number;
      gpu?: {
        name: string;
        utilPct: number;
        memUsedMb: number;
        memTotalMb: number;
        tempC: number;
      } | null;
    };
    processMem: { rssMb: number; heapUsedMb: number; heapTotalMb: number };
    llmEndpoints: LlmEndpoint[];
    llmRuntime: Array<{
      endpointId: string;
      running: number;
      waiting: number;
      capacity: number;
      probe: {
        healthy: boolean;
        totalSlots: number;
        busySlots: number;
        freeSlots: number;
        nCtx: number;
      } | null;
    }>;
    activeTaskIds: string[];
    taskCounts: Record<string, number>;
    runCounts: Record<string, number>;
    purposeStats: Array<{
      purpose: string;
      calls: number;
      errors: number;
      avgMs: number;
      avgTokPerSec: number;
      promptTokens: number;
      completionTokens: number;
    }>;
    projectStats: Array<{
      id: string;
      name: string;
      codePrefix: string;
      totalTasks: number;
      doneTasks: number;
      activeTasks: number;
      adrs: number;
      retros: number;
      glossaryTerms: number;
      tokens: number;
    }>;
    recentRuns: Array<{
      id: string;
      projectName: string;
      taskCode: string;
      taskTitle: string;
      stage: string;
      status: string;
      stepIndex: number;
      error: string | null;
      startedAt: string;
      finishedAt: string | null;
    }>;
    recentCalls: Array<{
      id: string;
      endpointName: string;
      purpose: string;
      model: string;
      waitMs: number;
      durationMs: number;
      promptTokens: number;
      completionTokens: number;
      tokensPerSec: number;
      status: string;
      createdAt: string;
    }>;
    series: {
      host: Array<{
        ts: string;
        cpuPct: number;
        memUsedPct: number;
        gpuPct: number;
      }>;
      llm: Array<{
        ts: string;
        busy: number;
        waiting: number;
        capacity: number;
        activeTasks: number;
      }>;
      calls: Array<{
        ts: string;
        tokensPerSec: number;
        promptTokens: number;
        completionTokens: number;
      }>;
    };
  }

  type DashTab = "host" | "llm" | "processes" | "projects";

  let tab = $state<DashTab>("host");
  let data = $state<Overview | null>(null);
  let rangeMin = $state(120);
  let error = $state("");
  let timer: ReturnType<typeof setInterval> | null = null;

  const PIPELINE_COLS = [
    "new",
    "todo",
    "in_progress",
    "review",
    "completed",
    "retro",
    "done",
    "cancelled",
  ];

  function sparklinePath(values: number[]): string {
    if (values.length < 2) return "";
    const min = Math.min(...values);
    const max = Math.max(...values, min + 1);
    const w = 110;
    const h = 28;
    return values
      .map((v, i) => {
        const x = (i / (values.length - 1)) * w;
        const y = h - ((v - min) / (max - min)) * (h - 4) - 2;
        return `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(" ");
  }

  function fmtUptime(sec: number): string {
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    return h > 0 ? `${h}h ${m}m` : `${m}m`;
  }

  async function load() {
    const range = rangeMin;
    try {
      const overview = await api<Overview>(
        `/api/v1/dashboards/overview?minutes=${range}`,
      );
      if (range !== rangeMin) return; // the range changed meanwhile: a newer load is on its way
      data = overview;
      error = "";
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
  }

  onMount(() => {
    void load();
    timer = setInterval(() => void load(), 10_000);
  });
  onDestroy(() => {
    if (timer) clearInterval(timer);
  });

  async function probe(id: string) {
    try {
      await api(`/api/v1/llm/endpoints/${id}/probe`, {
        method: "POST",
        body: {},
      });
      await load();
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
  }

  let avgTps = $derived.by(() => {
    const calls = data?.recentCalls.filter((c) => c.tokensPerSec > 0) ?? [];
    if (!calls.length) return 0;
    return Number(
      (calls.reduce((s, c) => s + c.tokensPerSec, 0) / calls.length).toFixed(1),
    );
  });

  let totalTasksCount = $derived(
    Object.values(data?.taskCounts ?? {}).reduce((a, b) => a + b, 0) || 1,
  );
</script>

<section class="dash-wrap">
  <header class="view-head">
    <div>
      <h1>{i18n.t("dash.title")}</h1>
      <p class="muted">
        {i18n.t("dash.subtitle")} (Prometheus at <code>/metrics</code>).
      </p>
    </div>
    <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
      <div class="tabs" role="tablist" aria-label="Dashboard sections">
        <button
          class="sm"
          role="tab"
          aria-selected={tab === "host"}
          class:active={tab === "host"}
          onclick={() => (tab = "host")}>{i18n.t("dash.tab.host")}</button
        >
        <button
          class="sm"
          role="tab"
          aria-selected={tab === "llm"}
          class:active={tab === "llm"}
          onclick={() => (tab = "llm")}>{i18n.t("dash.tab.llm")}</button
        >
        <button
          class="sm"
          role="tab"
          aria-selected={tab === "processes"}
          class:active={tab === "processes"}
          onclick={() => (tab = "processes")}>{i18n.t("dash.tab.processes")}</button
        >
        <button
          class="sm"
          role="tab"
          aria-selected={tab === "projects"}
          class:active={tab === "projects"}
          onclick={() => (tab = "projects")}>{i18n.t("dash.tab.projects")}</button
        >
      </div>
      <select bind:value={rangeMin} onchange={() => load()} aria-label="Time range" style="width:auto;">
        <option value={30}>Last 30m</option>
        <option value={120}>Last 2h</option>
        <option value={360}>Last 6h</option>
        <option value={1440}>Last 24h</option>
      </select>
      <button class="sm" onclick={load}><Icon name="refresh" size={12} /> {i18n.t("action.refresh")}</button>
    </div>
  </header>

  {#if error}
    <div class="error-banner" role="alert"><Icon name="alert" size={14} /> <span>{error}</span></div>
  {/if}

  {#if data}
    {#if tab === "host"}
      <div class="kpi-grid">
        <div class="card kpi">
          <div class="kpi-top">
            <div class="kpi-lbl">CPU Load</div>
            {#if data.series.host.length > 1}
              <svg class="spark" viewBox="0 0 110 28"
                ><path
                  d={sparklinePath(data.series.host.map((s) => s.cpuPct))}
                  stroke="#e07a52"
                /></svg
              >
            {/if}
          </div>
          <div class="kpi-val">{data.host.cpuPct}%</div>
          <div class="kpi-sub">
            Uptime {fmtUptime(data.host.uptimeSec)} · Load {data.host.loadAvg1m}
          </div>
        </div>

        <div class="card kpi">
          <div class="kpi-top">
            <div class="kpi-lbl">Host Memory</div>
            {#if data.series.host.length > 1}
              <svg class="spark" viewBox="0 0 110 28"
                ><path
                  d={sparklinePath(data.series.host.map((s) => s.memUsedPct))}
                  stroke="#6ea8e5"
                /></svg
              >
            {/if}
          </div>
          <div class="kpi-val">{data.host.memUsedPct}%</div>
          <div class="kpi-sub">
            {data.host.memUsedGb} / {data.host.memTotalGb} GB
          </div>
        </div>

        <div class="card kpi">
          <div class="kpi-top">
            <div class="kpi-lbl">Disk & GPU</div>
          </div>
          <div class="kpi-val">{data.host.diskUsedPct}%</div>
          <div class="kpi-sub">
            {data.host.gpu
              ? `GPU ${data.host.gpu.utilPct}% · ${data.host.gpu.memUsedMb}/${data.host.gpu.memTotalMb}MB (${data.host.gpu.tempC}°C)`
              : "No local GPU detected"}
          </div>
        </div>

        <div class="card kpi">
          <div class="kpi-top">
            <div class="kpi-lbl">Server Process</div>
          </div>
          <div class="kpi-val">{data.processMem.rssMb} MB</div>
          <div class="kpi-sub">
            Heap {data.processMem.heapUsedMb} / {data.processMem.heapTotalMb} MB
          </div>
        </div>

        <div class="card kpi">
          <div class="kpi-top">
            <div class="kpi-lbl">Throughput</div>
            {#if data.series.calls.length > 1}
              <svg class="spark" viewBox="0 0 110 28"
                ><path
                  d={sparklinePath(
                    data.series.calls.map((s) => s.tokensPerSec),
                  )}
                  stroke="#58b882"
                /></svg
              >
            {/if}
          </div>
          <div class="kpi-val">{avgTps} tok/s</div>
          <div class="kpi-sub">Active tasks: {data.activeTaskIds.length}</div>
        </div>
      </div>

      <div class="card">
        <div
          style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;"
        >
          <strong style="font-size:var(--text-sm);">Memory Breakdown</strong>
          <span class="muted"
            >{data.host.memUsedGb} GB used / {data.host.memTotalGb} GB total</span
          >
        </div>
        <div class="bar-track">
          <div
            class="bar-seg"
            style="width:{Math.min(
              100,
              data.host.memUsedPct,
            )}%;background:var(--info);"
          ></div>
        </div>
      </div>

      <div class="charts-grid">
        <TimeSeriesChart
          title="Host CPU & Memory (%)"
          timestamps={data.series.host.map((s) =>
            Math.floor(new Date(s.ts).getTime() / 1000),
          )}
          series={[
            {
              label: "CPU %",
              stroke: "#e07a52",
              values: data.series.host.map((s) => s.cpuPct),
            },
            {
              label: "RAM %",
              stroke: "#6ea8e5",
              values: data.series.host.map((s) => s.memUsedPct),
            },
          ]}
        />
        <TimeSeriesChart
          title="LLM Concurrency & Active Tasks"
          timestamps={data.series.llm.map((s) =>
            Math.floor(new Date(s.ts).getTime() / 1000),
          )}
          series={[
            {
              label: "Busy Slots",
              stroke: "#58b882",
              values: data.series.llm.map((s) => s.busy),
            },
            {
              label: "Queued",
              stroke: "#e0ad52",
              values: data.series.llm.map((s) => s.waiting),
            },
            {
              label: "Active Tasks",
              stroke: "#6ea8e5",
              values: data.series.llm.map((s) => s.activeTasks),
            },
          ]}
        />
      </div>
    {:else if tab === "llm"}
      <div class="card">
        <h3 style="margin:0 0 10px;">LLM Server Parallelism & Slots</h3>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Endpoint</th>
                <th>Status</th>
                <th>Model</th>
                <th>Slots</th>
                <th>Active / Queue</th>
                <th>Reasoning / Max Tok</th>
                <th>Context</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {#each data.llmEndpoints as ep}
                {@const rt = data.llmRuntime.find(
                  (r) => r.endpointId === ep.id,
                )}
                <tr>
                  <td
                    ><strong>{ep.name}</strong>
                    <div class="muted">{ep.baseUrl}</div></td
                  >
                  <td
                    ><span
                      class="badge"
                      class:ok={ep.lastStatus === "ok"}
                      class:danger={ep.lastStatus === "error"}
                      >{ep.lastStatus}</span
                    ></td
                  >
                  <td class="mono">{ep.modelId ?? "auto"}</td>
                  <td
                    ><strong>{ep.detectedSlots}</strong>{ep.maxConcurrency
                      ? ` (cap ${ep.maxConcurrency})`
                      : ""}</td
                  >
                  <td>{rt?.running ?? 0} running / {rt?.waiting ?? 0} queued</td
                  >
                  <td class="mono"
                    >{ep.reasoningEffort ?? "medium"} / {ep.maxTokens ??
                      8192}</td
                  >
                  <td>{ep.detectedCtx.toLocaleString()}</td>
                  <td
                    ><button class="sm" onclick={() => probe(ep.id)}
                      >Probe</button
                    ></td
                  >
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      </div>

      <div class="charts-grid">
        <TimeSeriesChart
          title="Generation Throughput (tok/s)"
          timestamps={data.series.calls.map((s) =>
            Math.floor(new Date(s.ts).getTime() / 1000),
          )}
          series={[
            {
              label: "tok/s",
              stroke: "#58b882",
              values: data.series.calls.map((s) => s.tokensPerSec),
            },
          ]}
        />
        <TimeSeriesChart
          title="Tokens per Call (Prompt vs Completion)"
          timestamps={data.series.calls.map((s) =>
            Math.floor(new Date(s.ts).getTime() / 1000),
          )}
          series={[
            {
              label: "Prompt",
              stroke: "#6ea8e5",
              values: data.series.calls.map((s) => s.promptTokens),
            },
            {
              label: "Completion",
              stroke: "#e07a52",
              values: data.series.calls.map((s) => s.completionTokens),
            },
          ]}
        />
      </div>

      <div class="card">
        <h3 class="card-title">Inference Breakdown by Purpose</h3>
        <div class="table-wrap">
          <table>
            <thead>
              <tr
                ><th>Purpose</th><th class="num">Calls</th><th class="num">Errors</th><th
                  class="num">Avg Latency</th
                ><th class="num">Avg Speed</th><th class="num">Prompt Tok</th><th class="num">Completion Tok</th
                ></tr
              >
            </thead>
            <tbody>
              {#each data.purposeStats as p}
                <tr>
                  <td class="mono">{p.purpose}</td>
                  <td class="num"><strong>{p.calls}</strong></td>
                  <td class="num"
                    ><span
                      class="badge"
                      class:danger={p.errors > 0}
                      class:ok={p.errors === 0}>{p.errors}</span
                    ></td
                  >
                  <td class="num">{(p.avgMs / 1000).toFixed(1)}s</td>
                  <td class="num">{p.avgTokPerSec} tok/s</td>
                  <td class="num">{p.promptTokens.toLocaleString()}</td>
                  <td class="num">{p.completionTokens.toLocaleString()}</td>
                </tr>
              {:else}
                <tr
                  ><td colspan="7" class="muted">No LLM calls recorded yet.</td
                  ></tr
                >
              {/each}
            </tbody>
          </table>
        </div>
      </div>

      <div class="card">
        <h3 class="card-title">Recent LLM Calls</h3>
        <div class="table-wrap">
          <table>
            <thead
              ><tr
                ><th>Time</th><th>Purpose</th><th>Status</th><th
                  class="num">Tokens (in/out)</th
                ><th class="num">Speed</th><th class="num">Wait / Dur</th></tr
              ></thead
            >
            <tbody>
              {#each data.recentCalls as c}
                <tr>
                  <td class="muted mono"
                    >{new Date(c.createdAt).toLocaleTimeString()}</td
                  >
                  <td class="mono">{c.purpose}</td>
                  <td
                    ><span
                      class="badge"
                      class:ok={c.status === "ok"}
                      class:danger={c.status !== "ok"}>{c.status}</span
                    ></td
                  >
                  <td class="num"
                    >{c.promptTokens.toLocaleString()} / {c.completionTokens.toLocaleString()}</td
                  >
                  <td class="num">{c.tokensPerSec} tok/s</td>
                  <td class="num">{c.waitMs}ms / {(c.durationMs / 1000).toFixed(1)}s</td>
                </tr>
              {:else}
                <tr><td colspan="6" class="muted">No calls yet.</td></tr>
              {/each}
            </tbody>
          </table>
        </div>
      </div>
    {:else if tab === "processes"}
      <div class="kpi-grid">
        <div class="card kpi">
          <div class="kpi-lbl">Running Runs</div>
          <div class="kpi-val">{data.runCounts.running ?? 0}</div>
          <div class="kpi-sub">Active tasks: {data.activeTaskIds.length}</div>
        </div>
        <div class="card kpi">
          <div class="kpi-lbl">Completed Runs</div>
          <div class="kpi-val">{data.runCounts.completed ?? 0}</div>
          <div class="kpi-sub">Paused: {data.runCounts.paused ?? 0}</div>
        </div>
        <div class="card kpi">
          <div class="kpi-lbl">Failed / Cancelled</div>
          <div class="kpi-val">
            {(data.runCounts.failed ?? 0) + (data.runCounts.cancelled ?? 0)}
          </div>
          <div class="kpi-sub">
            Failed {data.runCounts.failed ?? 0} · Cancelled {data.runCounts
              .cancelled ?? 0}
          </div>
        </div>
      </div>

      <div class="card">
        <h3 style="margin:0 0 12px;">Kanban Pipeline Distribution</h3>
        <div class="funnel-list">
          {#each PIPELINE_COLS as col}
            {@const cnt = data.taskCounts[col] ?? 0}
            <div class="funnel-row">
              <span class="mono" style="width:110px;">{col}</span>
              <div class="bar-track" style="flex:1;">
                <div
                  class="bar-seg"
                  style="width:{Math.round(
                    (cnt / totalTasksCount) * 100,
                  )}%;background:var(--accent);"
                ></div>
              </div>
              <strong style="width:32px;text-align:right;">{cnt}</strong>
            </div>
          {/each}
        </div>
      </div>

      <div class="card">
        <h3 style="margin:0 0 10px;">Recent Agent Processes</h3>
        <div class="table-wrap">
          <table>
            <thead
              ><tr
                ><th>Task</th><th>Stage</th><th>Steps</th><th>Status</th><th
                  >Started</th
                ></tr
              ></thead
            >
            <tbody>
              {#each data.recentRuns as r}
                <tr>
                  <td
                    ><strong>{r.taskCode}</strong>
                    <span class="muted">{r.projectName}</span></td
                  >
                  <td class="mono">{r.stage}</td>
                  <td>{r.stepIndex}</td>
                  <td
                    ><span
                      class="badge"
                      class:ok={r.status === "completed"}
                      class:info={r.status === "running"}
                      class:warn={r.status === "paused"}
                      class:danger={r.status === "failed"}>{r.status}</span
                    ></td
                  >
                  <td class="muted mono"
                    >{new Date(r.startedAt).toLocaleTimeString()}</td
                  >
                </tr>
              {:else}
                <tr><td colspan="5" class="muted">No runs recorded yet.</td></tr
                >
              {/each}
            </tbody>
          </table>
        </div>
      </div>
    {:else if tab === "projects"}
      <div class="card">
        <h3 style="margin:0 0 10px;">Projects & Knowledge Footprint</h3>
        <div class="table-wrap">
          <table>
            <thead>
              <tr
                ><th>Project</th><th>Tasks (Done / Active / Total)</th><th
                  >Glossary</th
                ><th>ADRs</th><th>Retros</th><th>LLM Tokens</th></tr
              >
            </thead>
            <tbody>
              {#each data.projectStats as p}
                <tr>
                  <td
                    ><span class="badge accent">{p.codePrefix}</span>
                    <strong style="margin-left:6px;">{p.name}</strong></td
                  >
                  <td
                    ><span class="badge ok">{p.doneTasks}</span> /
                    <span class="badge info">{p.activeTasks}</span>
                    / {p.totalTasks}</td
                  >
                  <td>{p.glossaryTerms}</td>
                  <td>{p.adrs}</td>
                  <td>{p.retros}</td>
                  <td class="mono">{p.tokens.toLocaleString()}</td>
                </tr>
              {:else}
                <tr><td colspan="6" class="muted">No projects yet.</td></tr>
              {/each}
            </tbody>
          </table>
        </div>
      </div>
    {/if}
  {:else}
    <div class="loading-state"><span class="spinner" aria-hidden="true"></span> Loading telemetry…</div>
  {/if}
</section>

<style>
  .dash-wrap {
    display: flex;
    flex-direction: column;
    gap: var(--sp-4);
  }
  .view-head {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    flex-wrap: wrap;
    gap: var(--sp-3);
  }
  .view-head h1 {
    margin: 0;
    font-size: var(--text-xl);
  }
  .tabs {
    display: flex;
    gap: 4px;
    flex-wrap: wrap;
  }
  .tabs button.active {
    background: var(--accent-soft);
    border-color: var(--accent-line);
    color: var(--accent);
  }
  .muted {
    font-size: var(--text-xs);
    color: var(--ink-2);
  }
  .kpi-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(185px, 1fr));
    gap: var(--sp-3);
  }
  .kpi {
    display: flex;
    flex-direction: column;
    transition: border-color var(--t-fast), box-shadow var(--t-fast);
  }
  .kpi:hover {
    border-color: var(--border-strong);
    box-shadow: var(--shadow-card);
  }
  .kpi-top {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    min-height: 28px;
  }
  .kpi-lbl {
    font-size: var(--text-xs);
    color: var(--ink-2);
    font-weight: 600;
    white-space: nowrap;
  }
  .kpi-val {
    font-size: var(--text-2xl);
    font-weight: 700;
    margin: 4px 0;
    font-variant-numeric: tabular-nums;
  }
  .kpi-sub {
    font-size: var(--text-xs);
    color: var(--ink-2);
    font-variant-numeric: tabular-nums;
  }
  .spark {
    width: 88px;
    height: 24px;
    flex-shrink: 0;
  }
  .spark path {
    fill: none;
    stroke-width: 2;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .bar-track {
    height: 10px;
    border-radius: var(--radius-pill);
    background: var(--bg-subtle);
    overflow: hidden;
  }
  .bar-seg {
    height: 100%;
    border-radius: var(--radius-pill);
    transition: width var(--t-med);
  }
  .funnel-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
    font-size: var(--text-xs);
    font-variant-numeric: tabular-nums;
  }
  .funnel-row {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .charts-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 380px), 1fr));
    gap: var(--sp-3);
  }
  .num {
    text-align: right;
  }
  .table-wrap {
    overflow-x: auto;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    font-size: var(--text-xs);
    font-variant-numeric: tabular-nums;
  }
  th,
  td {
    text-align: left;
    padding: 9px 10px;
    border-bottom: 1px solid var(--border-subtle);
  }
  tbody tr:hover {
    background: var(--bg-hover);
  }
  th {
    color: var(--ink-2);
    font-weight: 600;
    font-size: var(--text-xs);
  }
  .mono {
    font-family: var(--font-mono);
  }
</style>
