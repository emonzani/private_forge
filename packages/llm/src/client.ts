import type { ChatMessage, ChatRequest, ChatResponse, ToolCall } from "./types.ts";
import { openAiBaseUrl } from "./probe.ts";

/** Rough token estimate (~3.5 chars per token, conservative for code/markdown). */
export function estimateTokens(messages: ChatMessage[]): number {
  let chars = 0;
  for (const m of messages) {
    chars += (m.content?.length ?? 0) + (m.reasoning_content?.length ?? 0) + 24;
    if (m.tool_calls) {
      for (const tc of m.tool_calls) {
        chars += tc.function.name.length + tc.function.arguments.length + 16;
      }
    }
  }
  return Math.ceil(chars / 3.5);
}

/**
 * Context guard: keeps system prompt + first user message + recent turns within 80% of n_ctx,
 * ensuring tool_call and matching tool result messages are never split apart.
 */
export function compactMessages(messages: ChatMessage[], maxCtxTokens: number): ChatMessage[] {
  const budget = Math.max(4096, Math.floor(maxCtxTokens * 0.78));
  if (estimateTokens(messages) <= budget || messages.length <= 6) return messages;

  const head: ChatMessage[] = [];
  let startIdx = 0;
  if (messages[0]?.role === "system") {
    head.push(messages[0]);
    startIdx = 1;
  }
  if (messages[startIdx]?.role === "user") {
    head.push(messages[startIdx]!);
    startIdx++;
  }

  const tail = messages.slice(startIdx);
  // Group assistant(tool_calls) with its immediately following tool messages
  const groups: ChatMessage[][] = [];
  for (let i = 0; i < tail.length; i++) {
    const m = tail[i]!;
    if (m.role === "assistant" && m.tool_calls?.length) {
      const grp: ChatMessage[] = [m];
      while (i + 1 < tail.length && tail[i + 1]!.role === "tool") {
        grp.push(tail[++i]!);
      }
      groups.push(grp);
    } else {
      groups.push([m]);
    }
  }

  const kept: ChatMessage[][] = [];
  let used = estimateTokens(head) + 120;
  for (let i = groups.length - 1; i >= 0; i--) {
    const grp = groups[i]!;
    const cost = estimateTokens(grp);
    if (used + cost > budget && kept.length >= 2) break;
    kept.unshift(grp);
    used += cost;
  }

  const dropped = groups.length - kept.length;
  const notice: ChatMessage[] =
    dropped > 0
      ? [
          {
            role: "user",
            content: `[Context compacted: ${dropped} earlier turn(s) omitted to stay within context window. Continue from the recent state.]`,
          },
        ]
      : [];

  return [...head, ...notice, ...kept.flat()];
}

interface StreamDelta {
  content?: string | null;
  reasoning_content?: string | null;
  tool_calls?: Array<{
    index: number;
    id?: string;
    type?: "function";
    function?: { name?: string; arguments?: string };
  }>;
}

/**
 * Streams a chat completion from an OpenAI-compatible endpoint (llama.cpp, strata, ninfer, ollama).
 * Supports delta.content, delta.reasoning_content, inline <think> tags, incremental tool_calls,
 * idle watchdog, total watchdog, and external AbortSignal.
 */
/**
 * Splits streamed content into reasoning (inside `<think>…</think>`) and answer text. Tags can arrive split
 * across chunks (`"<thi"` + `"nk>"`), so a trailing partial tag is held back until the next chunk decides it.
 */
export class ThinkTagSplitter {
  private inThink = false;
  private pending = "";

  push(chunk: string): Array<{ kind: "content" | "reasoning"; text: string }> {
    const out: Array<{ kind: "content" | "reasoning"; text: string }> = [];
    let text = this.pending + chunk;
    this.pending = "";
    for (;;) {
      const tag = this.inThink ? "</think>" : "<think>";
      const kind = this.inThink ? "reasoning" : "content";
      const at = text.indexOf(tag);
      if (at >= 0) {
        if (at > 0) out.push({ kind, text: text.slice(0, at) });
        this.inThink = !this.inThink;
        text = text.slice(at + tag.length);
        continue;
      }
      // Hold back the longest suffix that could be the start of the tag.
      let keep = 0;
      for (let n = Math.min(tag.length - 1, text.length); n > 0; n--) {
        if (tag.startsWith(text.slice(text.length - n))) {
          keep = n;
          break;
        }
      }
      const emitText = text.slice(0, text.length - keep);
      if (emitText) out.push({ kind, text: emitText });
      this.pending = text.slice(text.length - keep);
      return out;
    }
  }

  flush(): Array<{ kind: "content" | "reasoning"; text: string }> {
    const text = this.pending;
    this.pending = "";
    return text ? [{ kind: this.inThink ? "reasoning" : "content", text }] : [];
  }
}

export async function streamChatCompletion(opts: {
  baseUrl: string;
  apiKey?: string | null;
  model: string;
  nCtx: number;
  endpointId: string;
  request: ChatRequest;
}): Promise<Omit<ChatResponse, "waitMs">> {
  const { baseUrl, apiKey, model, nCtx, endpointId, request } = opts;
  const started = Date.now();
  const messages = compactMessages(request.messages, nCtx);

  const ac = new AbortController();
  const onOuterAbort = () => ac.abort(request.signal?.reason ?? new Error("Aborted"));
  if (request.signal) {
    if (request.signal.aborted) throw new Error("Aborted");
    request.signal.addEventListener("abort", onOuterAbort, { once: true });
  }

  const idleMs = request.idleTimeoutMs ?? 120_000;
  const totalMs = request.totalTimeoutMs ?? 15 * 60_000;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const resetIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => ac.abort(new Error(`LLM idle timeout after ${idleMs}ms`)), idleMs);
  };
  const totalTimer = setTimeout(() => ac.abort(new Error(`LLM total timeout after ${totalMs}ms`)), totalMs);
  resetIdle();

  try {
    const body: Record<string, unknown> = {
      model,
      messages,
      stream: true,
      stream_options: { include_usage: true },
      temperature: request.temperature ?? 0.3,
    };
    if (request.maxTokens && request.maxTokens > 0) body.max_tokens = request.maxTokens;
    if (request.tools?.length) {
      body.tools = request.tools;
      body.tool_choice = "auto";
    }
    if (request.reasoningEffort) {
      body.reasoning_effort = request.reasoningEffort;
    }

    const headers: Record<string, string> = { "content-type": "application/json" };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;

    const res = await fetch(`${openAiBaseUrl(baseUrl)}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: ac.signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`LLM HTTP ${res.status}: ${errText.slice(0, 400)}`);
    }

    const reader = res.body?.getReader();
    if (!reader) throw new Error("LLM response has no readable body");

    const decoder = new TextDecoder();
    let buffer = "";
    let content = "";
    let reasoning = "";
    let finishReason = "stop";
    let promptTokens = 0;
    let completionTokens = 0;
    const toolMap = new Map<number, ToolCall>();

    // Fallback parser for models that emit <think>...</think> inside content
    const think = new ThinkTagSplitter();

    const emit = (kind: "content" | "reasoning" | "tool_call", delta: string) => {
      if (!delta) return;
      request.onToken?.({
        endpointId,
        projectId: request.projectId,
        taskId: request.taskId,
        runId: request.runId,
        purpose: request.purpose,
        kind,
        delta,
      });
    };

    const route = (part: { kind: "content" | "reasoning"; text: string }) => {
      if (part.kind === "reasoning") reasoning += part.text;
      else content += part.text;
      emit(part.kind, part.text);
    };

    const processLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line.startsWith("data:")) return;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") return;

      let parsed: {
        error?: { message?: string } | string;
        choices?: Array<{ delta?: StreamDelta; finish_reason?: string | null }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
        timings?: { prompt_n?: number; predicted_n?: number };
      };
      try {
        parsed = JSON.parse(payload);
      } catch {
        return;
      }

      // Servers report failures after the headers are sent (HTTP 200) as an error event: an empty answer would look like success.
      if (parsed.error) {
        const detail = typeof parsed.error === "string" ? parsed.error : (parsed.error.message ?? JSON.stringify(parsed.error));
        throw new Error(`LLM stream error: ${detail.slice(0, 400)}`);
      }

      if (parsed.usage) {
        promptTokens = parsed.usage.prompt_tokens ?? promptTokens;
        completionTokens = parsed.usage.completion_tokens ?? completionTokens;
      }
      if (parsed.timings) {
        if (!promptTokens && parsed.timings.prompt_n) promptTokens = parsed.timings.prompt_n;
        if (!completionTokens && parsed.timings.predicted_n) completionTokens = parsed.timings.predicted_n;
      }

      const choice = parsed.choices?.[0];
      if (!choice) return;
      if (choice.finish_reason) finishReason = choice.finish_reason;

      const delta = choice.delta;
      if (!delta) return;

      if (delta.reasoning_content) {
        reasoning += delta.reasoning_content;
        emit("reasoning", delta.reasoning_content);
      }

      if (delta.content) {
        for (const part of think.push(delta.content)) route(part);
      }

      if (delta.tool_calls?.length) {
        for (const tc of delta.tool_calls) {
          let cur = toolMap.get(tc.index);
          if (!cur) {
            cur = {
              id: tc.id || `call_${tc.index}_${Date.now()}`,
              type: "function",
              function: { name: tc.function?.name ?? "", arguments: "" },
            };
            toolMap.set(tc.index, cur);
          } else {
            if (tc.id) cur.id = tc.id;
            if (tc.function?.name) cur.function.name += tc.function.name;
          }
          if (tc.function?.arguments) {
            cur.function.arguments += tc.function.arguments;
            emit("tool_call", tc.function.arguments);
          }
        }
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      resetIdle();
      buffer += decoder.decode(value, { stream: true });

      let nlIdx: number;
      while ((nlIdx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nlIdx);
        buffer = buffer.slice(nlIdx + 1);
        processLine(line);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) processLine(buffer);
    for (const part of think.flush()) route(part);

    const durationMs = Math.max(1, Date.now() - started);
    if (!promptTokens) promptTokens = estimateTokens(messages);
    if (!completionTokens) completionTokens = Math.ceil((content.length + reasoning.length) / 3.5);
    const tokensPerSec = Number(((completionTokens * 1000) / durationMs).toFixed(2));

    const toolCalls = [...toolMap.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);

    return {
      content: content.trim(),
      reasoning: reasoning.trim(),
      toolCalls,
      finishReason,
      model,
      usage: {
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
      },
      durationMs,
      tokensPerSec,
    };
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    clearTimeout(totalTimer);
    if (request.signal) request.signal.removeEventListener("abort", onOuterAbort);
  }
}
