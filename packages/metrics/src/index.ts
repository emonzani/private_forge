import { execFile } from "node:child_process";
import os from "node:os";
import { promisify } from "node:util";
import { type Db, iso, json } from "@pforge/db";
import type { TaskPipeline } from "@pforge/core";
import type { LlmService } from "@pforge/llm";
import { newId, registry } from "@pforge/shared";
import si from "systeminformation";

const execFileAsync = promisify(execFile);

export interface HostSnapshot {
  ts: string;
  cpuPct: number;
  memUsedPct: number;
  memUsedGb: number;
  memTotalGb: number;
  diskUsedPct: number;
  loadAvg1m: number;
  uptimeSec: number;
  gpu?: { name: string; utilPct: number; memUsedMb: number; memTotalMb: number; tempC: number } | null;
}

async function probeNvidiaGpu(): Promise<HostSnapshot["gpu"]> {
  try {
    const { stdout } = await execFileAsync(
      "nvidia-smi",
      ["--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu", "--format=csv,noheader,nounits"],
      { timeout: 3000 },
    );
    const line = stdout.trim().split(/\r?\n/)[0];
    if (!line) return null;
    const [name, util, used, total, temp] = line.split(",").map((s) => s.trim());
    if (!name) return null;
    return {
      name,
      utilPct: Number(util) || 0,
      memUsedMb: Number(used) || 0,
      memTotalMb: Number(total) || 0,
      tempC: Number(temp) || 0,
    };
  } catch {
    return null;
  }
}

export async function collectHostSnapshot(): Promise<HostSnapshot> {
  const [load, mem, fsSize, gpu] = await Promise.all([
    si.currentLoad().catch(() => ({ currentLoad: 0 })),
    si.mem().catch(() => ({ total: os.totalmem(), active: os.totalmem() - os.freemem() })),
    si.fsSize().catch(() => []),
    probeNvidiaGpu(),
  ]);

  const cpuPct = Number((load.currentLoad || 0).toFixed(1));
  const memTotalGb = Number((mem.total / 1024 ** 3).toFixed(2));
  const memUsedGb = Number(((mem.active ?? 0) / 1024 ** 3).toFixed(2));
  const memUsedPct = mem.total > 0 ? Number((((mem.active ?? 0) / mem.total) * 100).toFixed(1)) : 0;
  const disk = fsSize[0];
  const diskUsedPct = disk ? Number((disk.use || 0).toFixed(1)) : 0;

  registry.set("pforge_host_cpu_percent", "Host CPU utilization percent", cpuPct);
  registry.set("pforge_host_mem_percent", "Host memory utilization percent", memUsedPct);
  registry.set("pforge_host_disk_percent", "Host primary disk utilization percent", diskUsedPct);
  if (gpu) {
    registry.set("pforge_host_gpu_percent", "GPU utilization percent", gpu.utilPct, { gpu: gpu.name });
  }

  return {
    ts: new Date().toISOString(),
    cpuPct,
    memUsedPct,
    memUsedGb,
    memTotalGb,
    diskUsedPct,
    loadAvg1m: Number((os.loadavg()[0] ?? 0).toFixed(2)),
    uptimeSec: Math.floor(process.uptime()),
    gpu,
  };
}

export class MetricsService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private latestHost: HostSnapshot | null = null;

  constructor(
    private db: Db,
    private llm: LlmService,
    private pipeline: TaskPipeline,
  ) {}

  start(intervalMs = 30_000): void {
    if (this.timer) return;
    const sample = async () => {
      try {
        const host = await collectHostSnapshot();
        this.latestHost = host;
        await this.db.query(`insert into metric_samples (id, category, data) values ($1, 'host', $2)`, [newId("met"), host]);

        const llmRt = this.llm.getRuntimeStatus();
        const busy = llmRt.reduce((s, r) => s + r.running, 0);
        const waiting = llmRt.reduce((s, r) => s + r.waiting, 0);
        const capacity = llmRt.reduce((s, r) => s + r.capacity, 0);
        await this.db.query(`insert into metric_samples (id, category, data) values ($1, 'llm', $2)`, [
          newId("met"),
          { busy, waiting, capacity, activeTasks: this.pipeline.getActiveTaskIds().length },
        ]);

        // Retain 24h of high-res samples
        await this.db.query(`delete from metric_samples where ts < now() - interval '24 hours'`).catch(() => {});
      } catch {
        /* ignore sampling error */
      }
    };
    void sample();
    this.timer = setInterval(() => void sample(), intervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async getOverview(minutes = 120, allowedProjectIds: Set<string> | "all" = "all"): Promise<{
    host: HostSnapshot;
    processMem: { rssMb: number; heapUsedMb: number; heapTotalMb: number };
    llmEndpoints: Awaited<ReturnType<LlmService["listEndpoints"]>>;
    llmRuntime: ReturnType<LlmService["getRuntimeStatus"]>;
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
    recentRuns: Array<Record<string, unknown>>;
    recentCalls: Array<Record<string, unknown>>;
    series: {
      host: Array<{ ts: string; cpuPct: number; memUsedPct: number; gpuPct: number }>;
      llm: Array<{ ts: string; busy: number; waiting: number; capacity: number; activeTasks: number }>;
      calls: Array<{ ts: string; tokensPerSec: number; promptTokens: number; completionTokens: number }>;
    };
  }> {
    const host = this.latestHost ?? (await collectHostSnapshot());
    const mem = process.memoryUsage();
    const processMem = {
      rssMb: Math.round(mem.rss / 1024 / 1024),
      heapUsedMb: Math.round(mem.heapUsed / 1024 / 1024),
      heapTotalMb: Math.round(mem.heapTotal / 1024 / 1024),
    };

    const filterIds = allowedProjectIds === "all" ? null : [...allowedProjectIds];

    const [llmEndpoints, statusRows, runRows, purposeRows, projectRows, recentRuns, recentCalls, hostSamples, llmSamples] = await Promise.all([
      this.llm.listEndpoints(),
      filterIds
        ? this.db.query<{ status: string; c: string }>(
            `select status, count(*)::text as c from tasks where parent_id is null and project_id = any($1) group by status`,
            [filterIds],
          )
        : this.db.query<{ status: string; c: string }>(`select status, count(*)::text as c from tasks where parent_id is null group by status`),
      filterIds
        ? this.db.query<{ status: string; c: string }>(
            `select status, count(*)::text as c from runs where project_id = any($1) group by status`,
            [filterIds],
          )
        : this.db.query<{ status: string; c: string }>(`select status, count(*)::text as c from runs group by status`),
      filterIds
        ? this.db.query<{
            purpose: string;
            calls: string;
            errors: string;
            avg_ms: number;
            avg_tps: number;
            prompt_tokens: string;
            completion_tokens: string;
          }>(
            `select
               purpose,
               count(*)::text as calls,
               sum(case when status <> 'ok' then 1 else 0 end)::text as errors,
               coalesce(avg(duration_ms), 0)::float as avg_ms,
               coalesce(avg(tokens_per_sec), 0)::float as avg_tps,
               coalesce(sum(prompt_tokens), 0)::text as prompt_tokens,
               coalesce(sum(completion_tokens), 0)::text as completion_tokens
             from llm_calls
             where project_id = any($1)
             group by purpose
             order by count(*) desc
             limit 20`,
            [filterIds],
          )
        : this.db.query<{
            purpose: string;
            calls: string;
            errors: string;
            avg_ms: number;
            avg_tps: number;
            prompt_tokens: string;
            completion_tokens: string;
          }>(
            `select
               purpose,
               count(*)::text as calls,
               sum(case when status <> 'ok' then 1 else 0 end)::text as errors,
               coalesce(avg(duration_ms), 0)::float as avg_ms,
               coalesce(avg(tokens_per_sec), 0)::float as avg_tps,
               coalesce(sum(prompt_tokens), 0)::text as prompt_tokens,
               coalesce(sum(completion_tokens), 0)::text as completion_tokens
             from llm_calls
             group by purpose
             order by count(*) desc
             limit 20`,
          ),
      filterIds
        ? this.db.query<{
            id: string;
            name: string;
            code_prefix: string;
            total_tasks: string;
            done_tasks: string;
            active_tasks: string;
            adrs: string;
            retros: string;
            glossary_terms: string;
            tokens: string;
          }>(
            `select
               p.id, p.name, p.code_prefix,
               (select count(*)::text from tasks t where t.project_id = p.id and t.parent_id is null) as total_tasks,
               (select count(*)::text from tasks t where t.project_id = p.id and t.parent_id is null and t.status = 'done') as done_tasks,
               (select count(*)::text from tasks t where t.project_id = p.id and t.parent_id is null and t.status in ('todo','in_progress','review','completed','retro')) as active_tasks,
               (select count(*)::text from adrs a where a.project_id = p.id) as adrs,
               (select count(*)::text from retrospectives r where r.project_id = p.id) as retros,
               (select count(*)::text from glossary_terms g where g.project_id = p.id) as glossary_terms,
               (select coalesce(sum(c.prompt_tokens + c.completion_tokens), 0)::text from llm_calls c where c.project_id = p.id) as tokens
             from projects p
             where p.archived = false and p.id = any($1)
             order by p.created_at desc`,
            [filterIds],
          )
        : this.db.query<{
            id: string;
            name: string;
            code_prefix: string;
            total_tasks: string;
            done_tasks: string;
            active_tasks: string;
            adrs: string;
            retros: string;
            glossary_terms: string;
            tokens: string;
          }>(
            `select
               p.id, p.name, p.code_prefix,
               (select count(*)::text from tasks t where t.project_id = p.id and t.parent_id is null) as total_tasks,
               (select count(*)::text from tasks t where t.project_id = p.id and t.parent_id is null and t.status = 'done') as done_tasks,
               (select count(*)::text from tasks t where t.project_id = p.id and t.parent_id is null and t.status in ('todo','in_progress','review','completed','retro')) as active_tasks,
               (select count(*)::text from adrs a where a.project_id = p.id) as adrs,
               (select count(*)::text from retrospectives r where r.project_id = p.id) as retros,
               (select count(*)::text from glossary_terms g where g.project_id = p.id) as glossary_terms,
               (select coalesce(sum(c.prompt_tokens + c.completion_tokens), 0)::text from llm_calls c where c.project_id = p.id) as tokens
             from projects p
             where p.archived = false
             order by p.created_at desc`,
          ),
      filterIds
        ? this.db.query<Record<string, unknown>>(
            `select r.*, t.code as task_code, t.title as task_title, p.name as project_name
             from runs r
             join tasks t on t.id = r.task_id
             join projects p on p.id = r.project_id
             where r.project_id = any($1)
             order by r.started_at desc limit 30`,
            [filterIds],
          )
        : this.db.query<Record<string, unknown>>(
            `select r.*, t.code as task_code, t.title as task_title, p.name as project_name
             from runs r
             join tasks t on t.id = r.task_id
             join projects p on p.id = r.project_id
             order by r.started_at desc limit 30`,
          ),
      filterIds
        ? this.db.query<Record<string, unknown>>(
            `select c.*, e.name as endpoint_name
             from llm_calls c
             left join llm_endpoints e on e.id = c.endpoint_id
             where c.project_id = any($1)
             order by c.created_at desc limit 40`,
            [filterIds],
          )
        : this.db.query<Record<string, unknown>>(
            `select c.*, e.name as endpoint_name
             from llm_calls c
             left join llm_endpoints e on e.id = c.endpoint_id
             order by c.created_at desc limit 40`,
          ),
      this.db.query<{ ts: unknown; data: unknown }>(
        `select ts, data from metric_samples where category = 'host' and ts > now() - ($1 || ' minutes')::interval order by ts asc limit 360`,
        [minutes],
      ),
      this.db.query<{ ts: unknown; data: unknown }>(
        `select ts, data from metric_samples where category = 'llm' and ts > now() - ($1 || ' minutes')::interval order by ts asc limit 360`,
        [minutes],
      ),
    ]);

    const taskCounts: Record<string, number> = {};
    for (const r of statusRows) taskCounts[r.status] = Number(r.c);

    const runCounts: Record<string, number> = {};
    for (const r of runRows) runCounts[r.status] = Number(r.c);

    const mappedCalls = recentCalls.map((c) => ({
      id: c.id,
      endpointName: c.endpoint_name,
      purpose: c.purpose,
      model: c.model,
      priority: c.priority,
      waitMs: c.wait_ms,
      durationMs: c.duration_ms,
      promptTokens: Number(c.prompt_tokens ?? 0),
      completionTokens: Number(c.completion_tokens ?? 0),
      tokensPerSec: Number(c.tokens_per_sec ?? 0),
      status: c.status,
      error: c.error,
      createdAt: iso(c.created_at),
    }));

    return {
      host,
      processMem,
      llmEndpoints,
      llmRuntime: this.llm.getRuntimeStatus(),
      activeTaskIds: this.pipeline.getActiveTaskIds(),
      taskCounts,
      runCounts,
      purposeStats: purposeRows.map((p) => ({
        purpose: p.purpose,
        calls: Number(p.calls),
        errors: Number(p.errors),
        avgMs: Math.round(p.avg_ms),
        avgTokPerSec: Number(p.avg_tps.toFixed(1)),
        promptTokens: Number(p.prompt_tokens),
        completionTokens: Number(p.completion_tokens),
      })),
      projectStats: projectRows.map((p) => ({
        id: p.id,
        name: p.name,
        codePrefix: p.code_prefix,
        totalTasks: Number(p.total_tasks),
        doneTasks: Number(p.done_tasks),
        activeTasks: Number(p.active_tasks),
        adrs: Number(p.adrs),
        retros: Number(p.retros),
        glossaryTerms: Number(p.glossary_terms),
        tokens: Number(p.tokens),
      })),
      recentRuns: recentRuns.map((r) => ({
        id: r.id,
        projectId: r.project_id,
        projectName: r.project_name,
        taskId: r.task_id,
        taskCode: r.task_code,
        taskTitle: r.task_title,
        stage: r.stage,
        status: r.status,
        stepIndex: r.step_index,
        error: r.error,
        startedAt: iso(r.started_at),
        finishedAt: r.finished_at ? iso(r.finished_at) : null,
      })),
      recentCalls: mappedCalls,
      series: {
        host: hostSamples.map((s) => {
          const d = json<HostSnapshot>(s.data, host);
          return { ts: iso(s.ts), cpuPct: d.cpuPct ?? 0, memUsedPct: d.memUsedPct ?? 0, gpuPct: d.gpu?.utilPct ?? 0 };
        }),
        llm: llmSamples.map((s) => {
          const d = json<{ busy: number; waiting: number; capacity: number; activeTasks: number }>(s.data, {
            busy: 0,
            waiting: 0,
            capacity: 1,
            activeTasks: 0,
          });
          return { ts: iso(s.ts), ...d };
        }),
        calls: [...mappedCalls]
          .reverse()
          .map((c) => ({
            ts: c.createdAt,
            tokensPerSec: c.tokensPerSec,
            promptTokens: c.promptTokens,
            completionTokens: c.completionTokens,
          })),
      },
    };
  }
}
