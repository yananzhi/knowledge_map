import type { LanguageModelV3 } from "@ai-sdk/provider";

export interface MockToolCall {
  toolName: string;
  args: Record<string, unknown>;
}

export type MockToolCallTransform = (toolCalls: readonly MockToolCall[]) => Promise<MockToolCall[]>;

export interface MalformedToolCall {
  toolName: string;
  /** Raw JSON string that will cause JSON.parse to fail (e.g. truncated) */
  rawInput: string;
  /** If true, this round's finishReason will be "length" (simulating truncation) */
  truncated?: boolean;
}

export interface MockLLMResponse {
  text?: string;
  toolCalls?: MockToolCall[];
  /** Preserve the provider's end condition so replay does not invent another model round. */
  finishReason?: "stop" | "tool-calls" | "length" | "error" | "content-filter" | "other";
  malformedToolCalls?: MalformedToolCall[];
  error?: {
    type: "rate_limit" | "auth_error" | "provider_error" | "timeout";
    message: string;
  };
  /**
   * Stream-level error part injected AFTER the normal parts (e.g. after a
   * successful tool-call + tool-result): simulates the gateway returning an
   * error mid-turn (real case: Command Go 429 / stale-call 400 after the tool
   * result was already executed locally). The error message is wrapped so that
   * agent-flow's classifyError sees the original text.
   */
  streamErrorAfterParts?: {
    message: string;
    statusCode?: number;
  };
  /** Multi-round support: array of responses, one per doStream call */
  multiRound?: MockLLMResponse[];
  /**
   * Override usage reporting for this response.
   * Useful for simulating reasoning models that report reasoningTokens > 0.
   */
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    reasoningTokens?: number;
    /** M1 TC5: cache-read passthrough (V3-nested inputTokens.cacheRead). 缺席即 0。 */
    cacheReadTokens?: number;
  };
  /**
   * After multiRound responses are consumed, subsequent calls return this
   * response instead of empty text. Useful for testing flows that make
   * additional LLM calls (e.g., title generation) after the main chat.
   * If not set, subsequent calls return empty text (current behavior).
   */
  subsequentResponse?: MockLLMResponse;
  /** Replay-only guard: fail if the model is asked for more rounds than recorded. */
  strictReplay?: boolean;
  /**
   * Callback invoked on each doStream/doGenerate call with the options received.
   * Used for testing that maxOutputTokens and other parameters are correctly passed.
   */
  onCallOptions?: (options: Record<string, unknown>) => void;
  /**
   * Async hook invoked at the start of each doStream call (after onCallOptions,
   * before producing the response). Used by concurrency tests to gate doStream
   * entry: the test can block here to force multiple concurrent doStream calls
   * to pile up, then observe in-flight count to assert the dispatch pool's
   * concurrency limit is honored. doGenerate does NOT invoke this hook (it is
   * not the streaming path the orchestrator's sub-agents use).
   */
  onBeforeStream?: () => Promise<void>;
  /**
   * If true, finish_reason will be "length" (simulating output token budget exhaustion).
   * Use with text responses to test truncation without tool calls.
   */
  truncated?: boolean;
}

const MOCK_USAGE = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 20, text: 20, reasoning: 0 },
  totalTokens: 30,
};

function buildUsage(current: MockLLMResponse) {
  if (!current.usage) return MOCK_USAGE;
  const input = current.usage.inputTokens ?? 10;
  const output = current.usage.outputTokens ?? 20;
  const reasoning = current.usage.reasoningTokens ?? 0;
  const cacheRead = current.usage.cacheReadTokens ?? 0;
  const text = output - reasoning;
  return {
    inputTokens: { total: input, noCache: input - cacheRead, cacheRead, cacheWrite: 0 },
    outputTokens: { total: output, text, reasoning },
    totalTokens: input + output,
  };
}

function makeFinishReason(reason: string) {
  return { unified: reason, raw: reason };
}

function textToStreamParts(text: string): any[] {
  const parts: any[] = [
    { type: "stream-start", warnings: [] },
  ];

  if (text) {
    const id = "text-0";
    parts.push({ type: "text-start", id });
    parts.push({ type: "text-delta", id, delta: text });
    parts.push({ type: "text-end", id });
  }

  return parts;
}

function toolCallsToStreamParts(toolCalls: MockToolCall[], malformedToolCalls?: MalformedToolCall[]): any[] {
  const parts: any[] = [
    { type: "stream-start", warnings: [] },
  ];

  for (let i = 0; i < toolCalls.length; i++) {
    const tc = toolCalls[i];
    const id = `tool-${i}`;
    parts.push({ type: "tool-input-start", id, toolName: tc.toolName });
    parts.push({ type: "tool-input-delta", id, delta: JSON.stringify(tc.args) });
    parts.push({ type: "tool-input-end", id });
    parts.push({
      type: "tool-call",
      toolCallId: id,
      toolName: tc.toolName,
      input: JSON.stringify(tc.args),
    });
  }

  // Malformed tool calls: emit with raw (unparseable) input to trigger InvalidToolInputError
  if (malformedToolCalls && malformedToolCalls.length > 0) {
    const offset = toolCalls.length;
    for (let i = 0; i < malformedToolCalls.length; i++) {
      const tc = malformedToolCalls[i];
      const id = `tool-malformed-${offset + i}`;
      parts.push({ type: "tool-input-start", id, toolName: tc.toolName });
      parts.push({ type: "tool-input-delta", id, delta: tc.rawInput });
      parts.push({ type: "tool-input-end", id });
      parts.push({
        type: "tool-call",
        toolCallId: id,
        toolName: tc.toolName,
        input: tc.rawInput,
      });
    }
  }

  return parts;
}

export function createMockModel(
  response: MockLLMResponse,
  replayOptions: { transformToolCalls?: MockToolCallTransform } = {},
): LanguageModelV3 {
  // Multi-round support: if multiRound is provided, use it; otherwise
  // treat the single response as round 0, with subsequent calls returning empty text.
  const rounds = response.multiRound ?? [response];
  let callIndex = 0;

  function getCurrentResponse(): MockLLMResponse {
    const idx = callIndex++;
    if (idx < rounds.length) return rounds[idx];
    if (response.strictReplay) {
      throw new Error(`Mock replay exhausted after ${rounds.length} recorded rounds`);
    }
    // Beyond defined rounds: use subsequentResponse if provided, else empty text
    if (response.subsequentResponse) return response.subsequentResponse;
    return { text: "" };
  }

  const modelV3: Record<string, unknown> = {
    specificationVersion: "v3",
    provider: "mock",
    modelId: "mock-model",

    supportedUrls: { "*/*": [/^https?:\/\//] },

    async doGenerate(options: any) {
      if (response.onCallOptions) response.onCallOptions(options as Record<string, unknown>);
      const current = getCurrentResponse();
      if (current.error) {
        throw new Error(current.error.message);
      }
      const toolCalls = replayOptions.transformToolCalls && current.toolCalls
        ? await replayOptions.transformToolCalls(current.toolCalls)
        : current.toolCalls;
      const hasToolCalls = (toolCalls?.length ?? 0) + (current.malformedToolCalls?.length ?? 0) > 0;
      const hasTruncation = current.truncated || (current.malformedToolCalls?.some(tc => tc.truncated) ?? false);
      const unified = current.finishReason ?? (hasTruncation ? "length" : hasToolCalls ? "tool-calls" : "stop");
      const toolCallsResult: any[] = [];
      // Normal tool calls
      if (toolCalls) {
        for (let i = 0; i < toolCalls.length; i++) {
          const tc = toolCalls[i];
          toolCallsResult.push({
            type: "tool-call" as const,
            toolCallId: `tool-${i}`,
            toolName: tc.toolName,
            input: JSON.stringify(tc.args),
          });
        }
      }
      // Malformed tool calls
      if (current.malformedToolCalls) {
        const offset = current.toolCalls?.length ?? 0;
        for (let i = 0; i < current.malformedToolCalls.length; i++) {
          const tc = current.malformedToolCalls[i];
          toolCallsResult.push({
            type: "tool-call" as const,
            toolCallId: `tool-malformed-${offset + i}`,
            toolName: tc.toolName,
            input: tc.rawInput,
          });
        }
      }
      return {
        content: current.text
          ? [{ type: "text", text: current.text }]
          : [],
        toolCalls: toolCallsResult.length > 0 ? toolCallsResult : undefined,
        usage: buildUsage(current),
        finishReason: makeFinishReason(unified),
        warnings: [],
        request: {},
        response: {},
      };
    },

    async doStream(options: any) {
      if (response.onCallOptions) response.onCallOptions(options as Record<string, unknown>);
      // Concurrency-test hook: gate doStream entry so tests can observe the
      // dispatch pool's in-flight count. Awaited before any response work.
      if (response.onBeforeStream) await response.onBeforeStream();
      const current = getCurrentResponse();
      if (current.error) {
        throw new Error(current.error.message);
      }
      const toolCalls = replayOptions.transformToolCalls && current.toolCalls
        ? await replayOptions.transformToolCalls(current.toolCalls)
        : current.toolCalls;

      let parts: any[];

      if (toolCalls && toolCalls.length > 0) {
        parts = toolCallsToStreamParts(toolCalls, current.malformedToolCalls);
      } else if (current.malformedToolCalls && current.malformedToolCalls.length > 0) {
        parts = toolCallsToStreamParts([], current.malformedToolCalls);
      } else {
        parts = textToStreamParts(current.text ?? "");
      }

      if (current.streamErrorAfterParts) {
        const err = new Error(current.streamErrorAfterParts.message);
        if (current.streamErrorAfterParts.statusCode !== undefined) {
          (err as any).statusCode = current.streamErrorAfterParts.statusCode;
        }
        parts.push({ type: "error", error: err });
      }

      const hasToolCalls = (toolCalls?.length ?? 0) + (current.malformedToolCalls?.length ?? 0) > 0;
      const hasTruncation = current.truncated || (current.malformedToolCalls?.some(tc => tc.truncated) ?? false);
      const unified = current.finishReason ?? (hasTruncation ? "length" : hasToolCalls ? "tool-calls" : "stop");
      parts.push({
        type: "finish",
        usage: buildUsage(current),
        finishReason: makeFinishReason(unified),
      });

      const stream = new ReadableStream({
        start(controller: ReadableStreamDefaultController) {
          for (const part of parts) {
            controller.enqueue(part);
          }
          controller.close();
        },
      });

      return { stream, request: {}, response: {} };
    },
  };

  return modelV3 as unknown as LanguageModelV3;
}
