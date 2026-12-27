import { type Db, iso, isoOrNull } from "@pforge/db";
import { badRequest, logger, newId, notFound, registry, SecretBox, Semaphore } from "@pforge/shared";
import { streamChatCompletion } from "./client.ts";
import { probeEndpoint } from "./probe.ts";
import {
  LLM_PRIORITY,
  type ChatRequest,
  type ChatResponse,
  type LlmEndpoint,
  type LlmKind,
  type LlmProbeResult,
  type ReasoningEffort,
  type TokenChunkEvent,
} from "./types.ts";

const log = logger("llm");

interface EndpointRow {
  id: string;
  name: string;
  kind: LlmKind;
  base_url: string;
  api_key_enc: string | null;
  model_id: string | null;
  max_concurrency: number | null;
  detected_slots: number;
  detected_ctx: number;
  supports_tools: boolean;
  supports_reasoning: boolean;
  reasoning_effort: ReasoningEffort;
  max_tokens: number;
  is_default: boolean;
  enabled: boolean;
  last_status: string;
  last_checked_at: unknown;
  created_at: unknown;
  updated_at: unknown;
}

function toEndpoint(r: EndpointRow): LlmEndpoint {
  return {
    id: r.id,
    name: r.name,
    kind: r.kind,
    baseUrl: r.base_url,
    hasApiKey: Boolean(r.api_key_enc),
    modelId: r.model_id,
    maxConcurrency: r.max_concurrency,
    detectedSlots: r.detected_slots,
    detectedCtx: r.detected_ctx,
    supportsTools: r.supports_tools,
    supportsReasoning: r.supports_reasoning,
    reasoningEffort: r.reasoning_effort ?? "medium",
    maxTokens: r.max_tokens ?? 8192,
    isDefault: r.is_default,
    enabled: r.enabled,
    lastStatus: r.last_status,
    lastCheckedAt: isoOrNull(r.last_checked_at),
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

export class LlmService {
  private semaphores = new Map<string, Semaphore>();
  private latestProbes = new Map<string, LlmProbeResult>();
  private tokenListeners = new Set<(ev: TokenChunkEvent) => void>();
  private probeTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private db: Db,
    private secrets: SecretBox,
  ) {}

  onToken(fn: (ev: TokenChunkEvent) => void): () => void {
    this.tokenListeners.add(fn);
    return () => this.tokenListeners.delete(fn);
  }

  private getSemaphore(endpointId: string, capacity: number): Semaphore {
    let sem = this.semaphores.get(endpointId);
    if (!sem) {
      sem = new Semaphore(capacity, 60_000);
      this.semaphores.set(endpointId, sem);
    } else if (sem.capacity !== capacity) {
      sem.setLimit(capacity);
    }
    return sem;
  }

  async ensureDefaultEndpoint(defaults: { url: string; name: string; kind: string }): Promise<LlmEndpoint> {
    const existing = await this.listEndpoints();
    if (existing.length > 0) return existing.find((e) => e.isDefault) ?? existing[0]!;
    const ep = await this.createEndpoint({
      name: defaults.name,
      kind: (defaults.kind as LlmKind) || "llamacpp",
      baseUrl: defaults.url,
      isDefault: true,
    });
    await this.probe(ep.id).catch((err) => log.warn("initial LLM probe failed", { err: String(err) }));
    return (await this.getEndpoint(ep.id)) ?? ep;
  }

  startPolling(intervalMs = 30_000): void {
    if (this.probeTimer) return;
    const tick = async () => {
      const eps = await this.listEndpoints();
      for (const ep of eps) {
        if (!ep.enabled) continue;
        await this.probe(ep.id).catch(() => {});
      }
    };
    void tick();
    this.probeTimer = setInterval(() => void tick(), intervalMs);
  }

  stopPolling(): void {
    if (this.probeTimer) {
      clearInterval(this.probeTimer);
      this.probeTimer = null;
    }
  }

  async listEndpoints(): Promise<LlmEndpoint[]> {
    const rows = await this.db.query<EndpointRow>(`select * from llm_endpoints order by is_default desc, created_at asc`);
    return rows.map(toEndpoint);
  }

  async getEndpoint(id: string): Promise<LlmEndpoint | undefined> {
    const r = await this.db.one<EndpointRow>(`select * from llm_endpoints where id = $1`, [id]);
    return r ? toEndpoint(r) : undefined;
  }

  async createEndpoint(input: {
    name: string;
    kind: LlmKind;
    baseUrl: string;
    apiKey?: string | null;
    modelId?: string | null;
    maxConcurrency?: number | null;
    reasoningEffort?: ReasoningEffort;
    maxTokens?: number;
    isDefault?: boolean;
  }): Promise<LlmEndpoint> {
    const id = newId("llm");
    const apiKeyEnc = input.apiKey ? this.secrets.seal(input.apiKey) : null;
    const effort: ReasoningEffort = input.reasoningEffort ?? "medium";
    const rawMax = input.maxTokens !== undefined ? Number(input.maxTokens) : 8192;
    const maxTokens = Number.isFinite(rawMax) ? Math.max(256, Math.floor(rawMax)) : 8192;
    await this.db.tx(async (tx) => {
      if (input.isDefault) {
        await tx.query(`update llm_endpoints set is_default = false`);
      }
      await tx.query(
        `insert into llm_endpoints (id, name, kind, base_url, api_key_enc, model_id, max_concurrency, reasoning_effort, max_tokens, is_default)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [id, input.name, input.kind, input.baseUrl, apiKeyEnc, input.modelId ?? null, input.maxConcurrency ?? null, effort, maxTokens, Boolean(input.isDefault)],
      );
    });
    return (await this.getEndpoint(id))!;
  }

  async updateEndpoint(
    id: string,
    patch: Partial<{
      name: string;
      kind: LlmKind;
      baseUrl: string;
      apiKey: string | null;
      modelId: string | null;
      maxConcurrency: number | null;
      reasoningEffort: ReasoningEffort;
      maxTokens: number;
      isDefault: boolean;
      enabled: boolean;
    }>,
  ): Promise<LlmEndpoint> {
    const cur = await this.db.one<EndpointRow>(`select * from llm_endpoints where id = $1`, [id]);
    if (!cur) throw notFound("LLM endpoint not found");
    const apiKeyEnc =
      patch.apiKey === undefined ? cur.api_key_enc : patch.apiKey ? this.secrets.seal(patch.apiKey) : null;
    const rawMax = patch.maxTokens !== undefined ? Number(patch.maxTokens) : (cur.max_tokens ?? 8192);
    const maxTokens = Number.isFinite(rawMax) ? Math.max(256, Math.floor(rawMax)) : (cur.max_tokens ?? 8192);
    await this.db.tx(async (tx) => {
      if (patch.isDefault) await tx.query(`update llm_endpoints set is_default = false`);
      await tx.query(
        `update llm_endpoints set
           name = $2, kind = $3, base_url = $4, api_key_enc = $5, model_id = $6,
           max_concurrency = $7, reasoning_effort = $8, max_tokens = $9, is_default = $10, enabled = $11, updated_at = now()
         where id = $1`,
        [
          id,
          patch.name ?? cur.name,
          patch.kind ?? cur.kind,
          patch.baseUrl ?? cur.base_url,
          apiKeyEnc,
          patch.modelId !== undefined ? patch.modelId : cur.model_id,
          patch.maxConcurrency !== undefined ? patch.maxConcurrency : cur.max_concurrency,
          patch.reasoningEffort ?? cur.reasoning_effort ?? "medium",
          maxTokens,
          patch.isDefault ?? cur.is_default,
          patch.enabled ?? cur.enabled,
        ],
      );
    });
    return (await this.getEndpoint(id))!;
  }

  async deleteEndpoint(id: string): Promise<void> {
    await this.db.query(`delete from llm_endpoints where id = $1`, [id]);
    this.semaphores.delete(id);
    this.latestProbes.delete(id);
  }

  async probe(endpointId: string): Promise<LlmProbeResult> {
    const row = await this.db.one<EndpointRow>(`select * from llm_endpoints where id = $1`, [endpointId]);
    if (!row) throw notFound("LLM endpoint not found");
    const apiKey = row.api_key_enc ? this.secrets.open(row.api_key_enc) : null;
    const res = await probeEndpoint(row.id, row.base_url, row.kind, apiKey, {
      totalSlots: row.detected_slots,
      nCtx: row.detected_ctx,
      supportsTools: row.supports_tools,
      supportsReasoning: row.supports_reasoning,
    });
    this.latestProbes.set(row.id, res);

    const effSlots = row.max_concurrency ?? res.totalSlots;
    this.getSemaphore(row.id, effSlots);

    await this.db.query(
      `update llm_endpoints set
         detected_slots = $2, detected_ctx = $3, supports_tools = $4, supports_reasoning = $5,
         model_id = coalesce(model_id, $6), last_status = $7, last_checked_at = now(), updated_at = now()
       where id = $1`,
      [row.id, res.totalSlots, res.nCtx, res.supportsTools, res.supportsReasoning, res.modelId ?? null, res.status],
    );

    registry.set("pforge_llm_slots_total", "Total detected slots on LLM server", res.totalSlots, { endpoint: row.name });
    registry.set("pforge_llm_slots_busy", "Busy slots on LLM server", res.busySlots, { endpoint: row.name });
    registry.set("pforge_llm_healthy", "LLM endpoint health (1=ok, 0=down)", res.healthy ? 1 : 0, { endpoint: row.name });
    return res;
  }

  getRuntimeStatus(): Array<{
    endpointId: string;
    probe: LlmProbeResult | null;
    running: number;
    waiting: number;
    capacity: number;
    queueByPriority: Record<number, number>;
  }> {
    const ids = new Set([...this.semaphores.keys(), ...this.latestProbes.keys()]);
    return [...ids].map((id) => {
      const sem = this.semaphores.get(id);
      return {
        endpointId: id,
        probe: this.latestProbes.get(id) ?? null,
        running: sem?.running ?? 0,
        waiting: sem?.waiting ?? 0,
        capacity: sem?.capacity ?? 1,
        queueByPriority: sem?.queueByPriority() ?? {},
      };
    });
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    let row: EndpointRow | undefined;
    if (request.endpointId) {
      row = await this.db.one<EndpointRow>(`select * from llm_endpoints where id = $1`, [request.endpointId]);
      if (row && !row.enabled) throw badRequest(`Configured LLM endpoint "${row.name}" is disabled`);
    } else {
      row =
        (await this.db.one<EndpointRow>(`select * from llm_endpoints where is_default = true and enabled = true limit 1`)) ??
        (await this.db.one<EndpointRow>(`select * from llm_endpoints where enabled = true order by created_at asc limit 1`));
    }
    if (!row) throw notFound("No enabled LLM endpoint configured");

    const capacity = Math.max(1, row.max_concurrency ?? row.detected_slots ?? 1);
    const sem = this.getSemaphore(row.id, capacity);
    const priority = request.priority ?? LLM_PRIORITY.TASK;
    const waitStart = Date.now();
    const apiKey = row.api_key_enc ? this.secrets.open(row.api_key_enc) : null;
    const model = request.model || row.model_id || "default";

    registry.set("pforge_llm_queue_waiting", "Queued LLM requests", sem.waiting + 1, { endpoint: row.name });

    const callId = newId("call");
    let waitMs = 0;

    try {
      const result = await sem.run(
        async () => {
          waitMs = Date.now() - waitStart;
          registry.set("pforge_llm_queue_waiting", "Queued LLM requests", sem.waiting, { endpoint: row.name });
          registry.set("pforge_llm_active_calls", "Active LLM calls", sem.running, { endpoint: row.name });

          return await streamChatCompletion({
            baseUrl: row!.base_url,
            apiKey,
            model,
            nCtx: row!.detected_ctx || 32768,
            endpointId: row!.id,
            request: {
              ...request,
              maxTokens: request.maxTokens ?? row!.max_tokens ?? 8192,
              reasoningEffort: request.reasoningEffort ?? (row!.supports_reasoning ? row!.reasoning_effort ?? "medium" : undefined),
              onToken: (ev) => {
                request.onToken?.(ev);
                for (const fn of this.tokenListeners) fn(ev);
              },
            },
          });
        },
        priority,
        request.signal,
      );

      registry.inc("pforge_llm_calls_total", "Total LLM calls", { endpoint: row.name, status: "ok", purpose: request.purpose });
      registry.inc("pforge_llm_tokens_total", "Total LLM tokens", { endpoint: row.name, type: "prompt" }, result.usage.promptTokens);
      registry.inc("pforge_llm_tokens_total", "Total LLM tokens", { endpoint: row.name, type: "completion" }, result.usage.completionTokens);
      registry.set("pforge_llm_tokens_per_sec", "Last completion throughput tok/s", result.tokensPerSec, { endpoint: row.name });

      // Logging must not turn a successful completion into an error (e.g. the task or run was deleted meanwhile).
      await this.db.query(
        `insert into llm_calls (id, endpoint_id, project_id, task_id, run_id, purpose, model, priority, wait_ms, duration_ms, prompt_tokens, completion_tokens, tokens_per_sec, status)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'ok')`,
        [
          callId,
          row.id,
          request.projectId ?? null,
          request.taskId ?? null,
          request.runId ?? null,
          request.purpose,
          result.model,
          priority,
          waitMs,
          result.durationMs,
          result.usage.promptTokens,
          result.usage.completionTokens,
          result.tokensPerSec,
        ],
      ).catch((err) => log.warn("failed to record LLM call", { err: String(err) }));

      return { ...result, waitMs };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      registry.inc("pforge_llm_calls_total", "Total LLM calls", { endpoint: row.name, status: "error", purpose: request.purpose });
      await this.db
        .query(
          `insert into llm_calls (id, endpoint_id, project_id, task_id, run_id, purpose, model, priority, wait_ms, duration_ms, status, error)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'error',$11)`,
          [callId, row.id, request.projectId ?? null, request.taskId ?? null, request.runId ?? null, request.purpose, model, priority, waitMs, Date.now() - waitStart - waitMs, msg.slice(0, 1000)],
        )
        .catch(() => {});
      throw err;
    } finally {
      registry.set("pforge_llm_active_calls", "Active LLM calls", sem.running, { endpoint: row.name });
      registry.set("pforge_llm_queue_waiting", "Queued LLM requests", sem.waiting, { endpoint: row.name });
    }
  }
}
