import type { LlmKind, LlmProbeResult, LlmSlotInfo } from "./types.ts";

/** Normalizes base URL by stripping trailing slashes and optional /v1 suffix. */
export function normalizeServerRoot(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "").replace(/\/v1$/, "");
}

export function openAiBaseUrl(baseUrl: string): string {
  return `${normalizeServerRoot(baseUrl)}/v1`;
}

async function fetchJson<T>(url: string, apiKey?: string | null, timeoutMs = 5000): Promise<T | null> {
  try {
    const headers: Record<string, string> = {};
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

/**
 * Probes an OpenAI-compatible local LLM server (llama.cpp, strata, ninfer, ollama, etc.)
 * to detect health, model name, context window, tool/reasoning capabilities, and parallelism (`total_slots`).
 * Values the server does not report (busy, restarting) keep their `previous` value instead of a generic default.
 */
export async function probeEndpoint(
  endpointId: string,
  baseUrl: string,
  kind: LlmKind,
  apiKey?: string | null,
  previous?: Pick<LlmProbeResult, "totalSlots" | "nCtx" | "supportsTools" | "supportsReasoning">,
): Promise<LlmProbeResult> {
  const root = normalizeServerRoot(baseUrl);
  const checkedAt = new Date().toISOString();

  let healthy = false;
  let status: "ok" | "loading" | "error" = "error";
  let error: string | undefined;
  let totalSlots = previous?.totalSlots ?? 1;
  let nCtx = previous?.nCtx ?? 32768;
  let modelId: string | undefined;
  let supportsTools = previous?.supportsTools ?? true;
  let supportsReasoning = previous?.supportsReasoning ?? false;
  let endpointMetrics = false;
  let slots: LlmSlotInfo[] = [];

  // Probe /health, /props, /slots, and /v1/models in parallel to avoid cumulative timeouts when unreachable
  const [health, props, rawSlots, models] = await Promise.all([
    fetchJson<{ status?: string }>(`${root}/health`, apiKey, 4000),
    fetchJson<{
      total_slots?: number;
      model_alias?: string;
      model_path?: string;
      endpoint_metrics?: boolean;
      default_generation_settings?: { n_ctx?: number };
      chat_template_caps?: {
        supports_tools?: boolean;
        supports_tool_calls?: boolean;
        supports_reasoning_effort?: boolean;
        supports_preserve_reasoning?: boolean;
      };
    }>(`${root}/props`, apiKey, 5000),
    fetchJson<Array<{ id: number; n_ctx?: number; is_processing?: boolean; speculative?: boolean; id_task?: number }>>(
      `${root}/slots`,
      apiKey,
      4000,
    ),
    fetchJson<{ data?: Array<{ id: string; meta?: { n_ctx?: number } }> }>(`${root}/v1/models`, apiKey, 5000),
  ]);

  if (health) {
    if (health.status === "ok") {
      healthy = true;
      status = "ok";
    } else if (health.status === "loading model") {
      status = "loading";
    }
  }

  if (props) {
    healthy = true;
    if (status === "error") status = "ok";
    if (typeof props.total_slots === "number" && props.total_slots > 0) {
      totalSlots = props.total_slots;
    }
    if (props.default_generation_settings?.n_ctx) {
      nCtx = props.default_generation_settings.n_ctx;
    }
    modelId = props.model_alias || props.model_path || modelId;
    endpointMetrics = Boolean(props.endpoint_metrics);
    if (props.chat_template_caps) {
      supportsTools = Boolean(props.chat_template_caps.supports_tools || props.chat_template_caps.supports_tool_calls);
      supportsReasoning = Boolean(
        props.chat_template_caps.supports_reasoning_effort || props.chat_template_caps.supports_preserve_reasoning,
      );
    }
  }

  if (Array.isArray(rawSlots) && rawSlots.length > 0) {
    slots = rawSlots.map((s) => ({
      id: s.id,
      nCtx: s.n_ctx ?? nCtx,
      isProcessing: Boolean(s.is_processing),
      speculative: s.speculative,
      taskId: s.id_task,
    }));
    if (!props?.total_slots) totalSlots = slots.length;
    healthy = true;
    if (status === "error") status = "ok";
  }

  if (models?.data?.length) {
    healthy = true;
    if (status === "error") status = "ok";
    const first = models.data[0]!;
    if (!modelId) modelId = first.id;
    if (first.meta?.n_ctx && !props?.default_generation_settings?.n_ctx) {
      nCtx = first.meta.n_ctx;
    }
  }

  if (!healthy) {
    error = `Unable to reach ${kind} server at ${root}`;
  }

  const busySlots = slots.filter((s) => s.isProcessing).length;
  const freeSlots = Math.max(0, totalSlots - busySlots);

  return {
    endpointId,
    healthy,
    status,
    error,
    modelId,
    totalSlots,
    busySlots,
    freeSlots,
    nCtx,
    supportsTools,
    supportsReasoning,
    endpointMetrics,
    slots,
    checkedAt,
  };
}
