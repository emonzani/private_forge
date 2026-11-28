export type LlmKind = "llamacpp" | "strata" | "ninfer" | "ollama" | "openai";
export type ReasoningEffort = "low" | "medium" | "xhigh";

export const LLM_PRIORITY = {
  INTERACTIVE: 100,
  TASK: 50,
  BACKGROUND: 10,
} as const;

export interface LlmEndpoint {
  id: string;
  name: string;
  kind: LlmKind;
  baseUrl: string;
  hasApiKey: boolean;
  modelId: string | null;
  maxConcurrency: number | null;
  detectedSlots: number;
  detectedCtx: number;
  supportsTools: boolean;
  supportsReasoning: boolean;
  reasoningEffort: ReasoningEffort;
  maxTokens: number;
  isDefault: boolean;
  enabled: boolean;
  lastStatus: string;
  lastCheckedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface LlmSlotInfo {
  id: number;
  nCtx: number;
  isProcessing: boolean;
  speculative?: boolean;
  taskId?: number;
}

export interface LlmProbeResult {
  endpointId: string;
  healthy: boolean;
  status: "ok" | "loading" | "error";
  error?: string;
  modelId?: string;
  totalSlots: number;
  busySlots: number;
  freeSlots: number;
  nCtx: number;
  supportsTools: boolean;
  supportsReasoning: boolean;
  endpointMetrics: boolean;
  slots: LlmSlotInfo[];
  checkedAt: string;
}

export interface ToolDef {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  reasoning_content?: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
}

export interface TokenChunkEvent {
  endpointId: string;
  projectId?: string;
  taskId?: string;
  runId?: string;
  purpose: string;
  kind: "content" | "reasoning" | "tool_call";
  delta: string;
}

export interface ChatRequest {
  endpointId?: string;
  model?: string;
  messages: ChatMessage[];
  tools?: ToolDef[];
  temperature?: number;
  maxTokens?: number;
  reasoningEffort?: "low" | "medium" | "xhigh";
  priority?: number;
  purpose: string;
  projectId?: string;
  taskId?: string;
  runId?: string;
  signal?: AbortSignal;
  idleTimeoutMs?: number;
  totalTimeoutMs?: number;
  onToken?: (chunk: TokenChunkEvent) => void;
}

export interface ChatResponse {
  content: string;
  reasoning: string;
  toolCalls: ToolCall[];
  finishReason: string;
  model: string;
  usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  waitMs: number;
  durationMs: number;
  tokensPerSec: number;
}
