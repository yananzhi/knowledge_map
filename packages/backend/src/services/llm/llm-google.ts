import { GoogleGenAI } from "@google/genai";
import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3FinishReason,
  LanguageModelV3GenerateResult,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
  LanguageModelV3ToolCall,
  LanguageModelV3Usage,
  JSONObject,
} from "@ai-sdk/provider";
import { randomUUID } from "node:crypto";
import { withGoogleFetchRouter } from "./proxy-fetch.js";
import { logWarn } from "../logger.js";

/**
 * Gemini 原生接入适配器（方案 A）。
 *
 * 外层编排仍走 Vercel AI SDK streamText，本适配器把 LanguageModelV3 接口翻译成
 * @google/genai 原生的 generateContentStream 调用。设计依据：docs/架构/Google API的适配.md。
 *
 * 关键点：
 * - 工具调用的 thoughtSignature 必须原样回灌（Gemini 3.x 要求，否则 400）。
 *   适配器在流式产出 tool-call 时缓存 toolCallId -> thoughtSignature，
 *   下一轮重建 contents 时按 Vercel 的 toolCallId 回填（见 buildGeminiContents）。
 *   注意回填位置必须是 Part 级、与 functionCall 平级——@google/genai 的
 *   FunctionCall 序列化只保留 args/id/name，嵌进 functionCall.thoughtSignature 的
 *   字段会被静默丢弃（functionCallToMldev），线下 mock 测不出来、线上必 400。
 * - thinking 配置来自 config（thinking_mode / thinking_budget）或调用点 providerOptions
 *   （anthropic.thinking / google.thinking 的 disabled/enabled 提示）。
 * - maxOutputTokens 超过 Gemini 上限时不传（防 400）。
 */

const GOOGLE_MAX_OUTPUT_TOKENS_CAP = 65536;
const DEFAULT_THINKING_BUDGET = 10000;

/** Gemini chunk（流式）/ 响应 的最小结构（与 SDK 返回形状对齐，防御式读取）。 */
interface GeminiChunkLike {
  candidates?: Array<{
    content?: { role?: string; parts?: Array<Record<string, unknown>> };
    finishReason?: string;
  }>;
  usageMetadata?: Record<string, unknown>;
}

export interface GoogleGenaiClientLike {
  models: {
    generateContentStream(params: {
      model: string;
      contents: unknown;
      config?: unknown;
    }): Promise<AsyncGenerator<unknown>>;
    generateContent(params: {
      model: string;
      contents: unknown;
      config?: unknown;
    }): Promise<unknown>;
  };
}

export interface GoogleLanguageModelOptions {
  apiKey: string;
  baseUrl?: string;
  model: string;
  maxTokens?: number;
  thinkingMode?: "auto" | "enabled" | "disabled";
  thinkingBudget?: number;
  proxyUrl?: string;
  retryMaxAttempts?: number;
  auxiliaryLowThinking?: boolean;
}

/** 重建后的 Gemini contents 条目。 */
export interface GeminiContent {
  role: "user" | "model";
  parts: Array<Record<string, unknown>>;
}

export interface GeminiRequest {
  contents: GeminiContent[];
  systemInstruction?: { role: "user"; parts: Array<Record<string, unknown>> };
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** tool-call 入参归一化为 object：对象直接用，JSON 字符串解析（AI SDK 可能下发 string 形态）。 */
function normalizeToolCallArgs(input: unknown): Record<string, unknown> {
  if (isObject(input)) return input;
  if (typeof input === "string" && input.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(input);
      if (isObject(parsed)) return parsed;
    } catch {
      // 非 JSON 字符串降级为空 args，不抛出
    }
  }
  return {};
}

function readThinking(
  provider: unknown,
): { includeThoughts: boolean; thinkingBudget?: number } | undefined {
  if (!isObject(provider)) return undefined;
  const thinking = provider.thinking;
  if (!isObject(thinking)) return undefined;
  if (thinking.type === "disabled") return { includeThoughts: false };
  if (thinking.type === "enabled") {
    const budgetTokens = typeof thinking.budgetTokens === "number" ? thinking.budgetTokens : DEFAULT_THINKING_BUDGET;
    return { includeThoughts: true, thinkingBudget: budgetTokens };
  }
  return undefined;
}

/**
 * 解析 Gemini thinkingConfig。优先级：
 * 1. config 级 thinking_mode="disabled"（用户最强的禁用意图，压过一切）
 * 2. providerOptions.google.thinking
 * 3. providerOptions.anthropic.thinking
 * 4. config 级 thinking_mode="enabled"（最弱，仅在没有更明确的指示时生效）
 * "auto"/缺省返回 undefined，让模型自行决定。
 */
export function resolveThinkingConfig(
  opts: Pick<GoogleLanguageModelOptions, "thinkingMode" | "thinkingBudget">,
  providerOptions: unknown,
): { includeThoughts: boolean; thinkingBudget?: number } | undefined {
  if (opts.thinkingMode === "disabled") return { includeThoughts: false };
  if (isObject(providerOptions)) {
    const google = readThinking(providerOptions.google);
    if (google) return google;
    const anthropic = readThinking(providerOptions.anthropic);
    if (anthropic) return anthropic;
  }
  if (opts.thinkingMode === "enabled") {
    return {
      includeThoughts: true,
      thinkingBudget: opts.thinkingBudget ?? DEFAULT_THINKING_BUDGET,
    };
  }
  return undefined;
}

/** Gemini FinishReason -> AI SDK 统一 finish reason。 */
export function mapGeminiFinishReason(raw: string | undefined): LanguageModelV3FinishReason {
  switch (raw) {
    case "STOP":
      return { unified: "stop", raw };
    case "MAX_TOKENS":
      return { unified: "length", raw };
    case "SAFETY":
    case "RECITATION":
    case "BLOCKLIST":
    case "PROHIBITED_CONTENT":
    case "SPII":
      return { unified: "content-filter", raw };
    case "TOOL_CALLS":
      return { unified: "tool-calls", raw };
    default:
      return { unified: "other", raw };
  }
}

function convertGeminiUsage(usageMeta: Record<string, unknown> | undefined): LanguageModelV3Usage {
  const promptTokens = typeof usageMeta?.promptTokenCount === "number" ? usageMeta.promptTokenCount : undefined;
  const candidateTokens =
    typeof usageMeta?.candidatesTokenCount === "number" ? usageMeta.candidatesTokenCount : undefined;
  const thoughtsTokens =
    typeof usageMeta?.thoughtsTokenCount === "number" ? usageMeta.thoughtsTokenCount : undefined;
  const cachedTokens =
    typeof usageMeta?.cachedContentTokenCount === "number" ? usageMeta.cachedContentTokenCount : undefined;
  return {
    inputTokens: {
      total: promptTokens,
      noCache: promptTokens !== undefined && cachedTokens !== undefined ? promptTokens - cachedTokens : undefined,
      cacheRead: cachedTokens,
      cacheWrite: undefined,
    },
    outputTokens: {
      total: candidateTokens,
      text: candidateTokens !== undefined && thoughtsTokens !== undefined ? candidateTokens - thoughtsTokens : undefined,
      reasoning: thoughtsTokens,
    },
    raw: usageMeta === undefined ? undefined : (usageMeta as unknown as JSONObject),
  };
}

function toolResultOutputToGemini(output: { type: string; value?: unknown; reason?: string }): unknown {
  switch (output.type) {
    case "text":
      return { text: typeof output.value === "string" ? output.value : "" };
    case "json":
      return output.value;
    case "execution-denied":
      return { error: output.reason ?? "execution denied" };
    default:
      return { error: "unknown tool result type" };
  }
}

/**
 * 把 Vercel 多轮消息重建为 Gemini contents + systemInstruction。
 * - system -> systemInstruction（拼接）
 * - assistant 里的 tool-call -> model functionCall（命中缓存时回填 thoughtSignature）
 * - tool 结果 -> 单个 user content 内多条 functionResponse（并行调用合并，Gemini 约定）
 */
export function buildGeminiContents(
  prompt: LanguageModelV3Prompt,
  signatureCache: Map<string, string>,
): GeminiRequest {
  const contents: GeminiContent[] = [];
  const systemTexts: string[] = [];

  for (const msg of prompt) {
    if (msg.role === "system") {
      systemTexts.push(msg.content);
      continue;
    }
    if (msg.role === "user") {
      const parts: Array<Record<string, unknown>> = [];
      for (const part of msg.content) {
        if (part.type === "text" && part.text.trim().length > 0) {
          parts.push({ text: part.text });
        } else if (part.type === "file" && part.mediaType.startsWith("image/")) {
          // 2026-09-28 chat images：本版本 V3 user content 无 image part，
          // 图片以 file part 到达（data: Uint8Array | base64 string | URL）。
          const data = part.data;
          if (data instanceof Uint8Array) {
            parts.push({
              inlineData: { mimeType: part.mediaType, data: Buffer.from(data).toString("base64") },
            });
          } else if (typeof data === "string") {
            parts.push({ inlineData: { mimeType: part.mediaType, data } });
          } else if (data instanceof URL) {
            parts.push({ fileData: { fileUri: data.toString(), mimeType: part.mediaType } });
          }
        }
        // 非图片 file：本适配器无文档链，跳过（文本照常发送，不炸整轮）。
      }
      if (parts.length > 0) contents.push({ role: "user", parts });
      continue;
    }
    if (msg.role === "assistant") {
      const parts: Array<Record<string, unknown>> = [];
      for (const part of msg.content) {
        if (part.type === "text" && part.text.trim().length > 0) {
          parts.push({ text: part.text });
        } else if (part.type === "tool-call") {
          const functionCall: Record<string, unknown> = {
            name: part.toolName,
            args: normalizeToolCallArgs(part.input),
          };
          const geminiPart: Record<string, unknown> = { functionCall };
          const signature = signatureCache.get(part.toolCallId);
          if (signature) {
            // Part 级 sibling：@google/genai 的 FunctionCall 序列化只保留 args/id/name，
            // 嵌在 functionCall.thoughtSignature 里的字段会被静默丢弃（functionCallToMldev）。
            // Gemini 3.x 要求在 Part 层面读 thoughtSignature，与 functionCall 平级。
            geminiPart.thoughtSignature = signature;
          }
          parts.push(geminiPart);
        }
      }
      if (parts.length > 0) contents.push({ role: "model", parts });
      continue;
    }
    if (msg.role === "tool") {
      const parts: Array<Record<string, unknown>> = [];
      for (const part of msg.content) {
        if (part.type !== "tool-result") continue;
        parts.push({
          functionResponse: {
            name: part.toolName,
            response: toolResultOutputToGemini(part.output as { type: string; value?: unknown; reason?: string }),
          },
        });
      }
      if (parts.length > 0) contents.push({ role: "user", parts });
      continue;
    }
  }

  const systemInstruction =
    systemTexts.length > 0 ? { role: "user" as const, parts: [{ text: systemTexts.join("\n") }] } : undefined;

  return { contents, systemInstruction };
}

function buildRequest(
  this: GoogleLanguageModel,
  options: LanguageModelV3CallOptions,
): { contents: GeminiContent[]; config: Record<string, unknown> } {
  const { contents, systemInstruction } = buildGeminiContents(options.prompt, this.thoughtSignatures);

  const generationConfig: Record<string, unknown> = {};
  if (options.maxOutputTokens !== undefined && options.maxOutputTokens <= GOOGLE_MAX_OUTPUT_TOKENS_CAP) {
    generationConfig.maxOutputTokens = options.maxOutputTokens;
  }
  if (options.temperature !== undefined) generationConfig.temperature = options.temperature;
  if (options.topP !== undefined) generationConfig.topP = options.topP;
  if (options.topK !== undefined) generationConfig.topK = options.topK;
  if (options.stopSequences !== undefined && options.stopSequences.length > 0) {
    generationConfig.stopSequences = options.stopSequences;
  }
  const thinkingConfig = resolveThinkingConfig(this.opts, options.providerOptions);
  if (thinkingConfig) generationConfig.thinkingConfig = thinkingConfig;
  if (this.opts.auxiliaryLowThinking) {
    // Gemini 3 uses level controls; 2.5 Pro cannot disable thinking. Unknown
    // models keep SDK defaults rather than receiving an unsupported budget.
    const model = this.modelId.toLowerCase();
    generationConfig.thinkingConfig = /^gemini-3[.-]/.test(model)
      ? { includeThoughts: false, thinkingLevel: "LOW" }
      : /^gemini-2\.5-pro(?:$|-)/.test(model)
        ? { includeThoughts: false, thinkingBudget: 128 }
        : /^gemini-2\.5-flash(?:$|-)/.test(model)
          ? { includeThoughts: false, thinkingBudget: 0 }
          : { includeThoughts: false };
  }

  // @google/genai accepts flattened GenerateContentConfig and serializes it
  // into the wire generationConfig itself.
  const config: Record<string, unknown> = { ...generationConfig };
  if (systemInstruction) config.systemInstruction = systemInstruction;
  if (options.tools !== undefined && options.tools.length > 0) {
    const declarations = options.tools
      .filter((t) => t.type === "function")
      .map((t) => ({
        name: t.name,
        description: t.description,
        parametersJsonSchema: t.inputSchema,
      }));
    if (declarations.length > 0) config.tools = [{ functionDeclarations: declarations }];
  }
  if (options.abortSignal) config.abortSignal = options.abortSignal;

  return { contents, config };
}

function makeToolCallPart(this: GoogleLanguageModel, part: Record<string, unknown>): LanguageModelV3ToolCall {
  const functionCall = isObject(part.functionCall) ? part.functionCall : {};
  const name = typeof functionCall.name === "string" ? functionCall.name : "unknown";
  const args = isObject(functionCall.args) ? functionCall.args : {};
  const toolCallId = randomUUID();
  if (typeof part.thoughtSignature === "string") {
    this.thoughtSignatures.set(toolCallId, part.thoughtSignature);
  }
  return {
    type: "tool-call",
    toolCallId,
    toolName: name,
    input: JSON.stringify(args),
  };
}

class GoogleLanguageModel implements LanguageModelV3 {
  readonly specificationVersion = "v3" as const;
  readonly provider = "google";
  readonly modelId: string;
  readonly supportedUrls: Record<string, RegExp[]> = {};
  readonly opts: GoogleLanguageModelOptions;
  readonly client: GoogleGenaiClientLike;
  readonly thoughtSignatures = new Map<string, string>();

  constructor(opts: GoogleLanguageModelOptions, client: GoogleGenaiClientLike) {
    this.opts = opts;
    this.modelId = opts.model;
    this.client = client;
  }

  async doGenerate(options: LanguageModelV3CallOptions): Promise<LanguageModelV3GenerateResult> {
    const request = buildRequest.call(this, options);
    const response = (await this.client.models.generateContent({
      model: this.modelId,
      contents: request.contents,
      config: request.config,
    })) as GeminiChunkLike | undefined;

    const candidate = response?.candidates?.[0];
    const parts = candidate?.content?.parts ?? [];

    let textBuffer = "";
    const content: LanguageModelV3GenerateResult["content"] = [];
    for (const part of parts) {
      if (typeof part.text === "string") {
        textBuffer += part.text;
      } else if (isObject(part.functionCall) && typeof part.functionCall.name === "string") {
        content.push(makeToolCallPart.call(this, part));
      }
    }
    if (textBuffer.length > 0) content.unshift({ type: "text", text: textBuffer });

    return {
      content,
      finishReason: mapGeminiFinishReason(candidate?.finishReason),
      usage: convertGeminiUsage(response?.usageMetadata),
      warnings: [],
    };
  }

  async doStream(options: LanguageModelV3CallOptions): Promise<{
    stream: ReadableStream<LanguageModelV3StreamPart>;
    request?: { body?: unknown };
  }> {
    const request = buildRequest.call(this, options);
    const generator = await this.client.models.generateContentStream({
      model: this.modelId,
      contents: request.contents,
      config: request.config,
    });

    let finishReason: LanguageModelV3FinishReason = { unified: "other", raw: undefined };
    let sawCandidate = false;
    let usageMetadata: Record<string, unknown> | undefined;
    let hasActiveText = false;
    const textId = "0";

    const stream = new ReadableStream<LanguageModelV3StreamPart>({
      start: (controller) => {
        controller.enqueue({ type: "stream-start", warnings: [] });
        void (async () => {
          // 消费者 cancel() 后流进入 closed/cancelled 终端态，此时再 enqueue/close 会抛
          // ERR_INVALID_STATE。Node 的 controller.desiredSize 在该状态下并不会变成 null（实测恒为
          // 0），因此不能依赖它做守卫；全部写操作都必须异常安全，让这个 fire-and-forget promise
          // 不产生 unhandled rejection，并在写入失败时尽快停止消费底层 generator。
          const safeEnqueue = (part: LanguageModelV3StreamPart): boolean => {
            try {
              controller.enqueue(part);
              return true;
            } catch {
              return false; // 流已 closed/cancelled：消费者已离开，停止泵送
            }
          };
          const closeStream = (): void => {
            try {
              if (hasActiveText) controller.enqueue({ type: "text-end", id: textId });
              if (!sawCandidate && finishReason.unified === "other") {
                // 无任何 candidates 且未显式报错：视为空成功响应而不是未知错误（与设计文档 §4.3 一致）
                finishReason = { unified: "stop", raw: undefined };
              }
              controller.enqueue({
                type: "finish",
                finishReason,
                usage: convertGeminiUsage(usageMetadata),
              });
              controller.close();
            } catch {
              // 已被消费者取消：终态上的写入被可靠丢弃，无未处理拒绝
            }
          };
          try {
            for await (const rawChunk of generator) {
              const chunk = rawChunk as GeminiChunkLike | undefined;
              const candidate = chunk?.candidates?.[0];
              if (candidate) {
                sawCandidate = true;
                if (candidate.finishReason != null) {
                  finishReason = mapGeminiFinishReason(candidate.finishReason);
                }
              }
              const parts = candidate?.content?.parts ?? [];
              let aborted = false;
              for (const part of parts) {
                if (typeof part.text === "string" && part.text.length > 0) {
                  if (!hasActiveText) {
                    aborted = !safeEnqueue({ type: "text-start", id: textId });
                    hasActiveText = true;
                  }
                  if (!aborted) aborted = !safeEnqueue({ type: "text-delta", id: textId, delta: part.text });
                } else if (isObject(part.functionCall) && typeof part.functionCall.name === "string") {
                  const toolCall = makeToolCallPart.call(this, part);
                  aborted = !safeEnqueue({ type: "tool-input-start", id: toolCall.toolCallId, toolName: toolCall.toolName });
                  if (!aborted) {
                    const args = JSON.parse(toolCall.input) as Record<string, unknown>;
                    if (Object.keys(args).length > 0) {
                      aborted = !safeEnqueue({ type: "tool-input-delta", id: toolCall.toolCallId, delta: toolCall.input });
                    }
                  }
                  if (!aborted) aborted = !safeEnqueue({ type: "tool-input-end", id: toolCall.toolCallId });
                  if (!aborted) aborted = !safeEnqueue(toolCall);
                }
                if (aborted) break;
              }
              if (aborted) break;
              if (chunk?.usageMetadata) usageMetadata = chunk.usageMetadata;
            }
          } catch (err) {
            finishReason = { unified: "error", raw: undefined };
            safeEnqueue({ type: "error", error: err });
            if (err instanceof Error) {
              logWarn("llm-google: stream generation failed mid-stream", { model: this.modelId, err: err.message });
            }
          } finally {
            closeStream();
          }
        })();
      },
    });

    return { stream, request: { body: request } };
  }
}

function createGoogleClient(opts: GoogleLanguageModelOptions): GoogleGenaiClientLike {
  const route = {
    proxyUrl: opts.proxyUrl,
    endpointHost: opts.baseUrl ? new URL(opts.baseUrl).host : undefined,
  };
  const httpOptions: { baseUrl?: string; retryOptions?: { attempts: number } } = {};
  if (opts.baseUrl) httpOptions.baseUrl = opts.baseUrl;
  if (opts.retryMaxAttempts !== undefined) httpOptions.retryOptions = { attempts: Math.max(1, opts.retryMaxAttempts) };
  const { models } = new GoogleGenAI({ apiKey: opts.apiKey, httpOptions }) as unknown as GoogleGenaiClientLike;
  return { models: {
    generateContent: params => withGoogleFetchRouter(route, () => models.generateContent(params)),
    generateContentStream: params => withGoogleFetchRouter(route, () => models.generateContentStream(params)),
  } };
}

export function createGoogleLanguageModel(
  opts: GoogleLanguageModelOptions,
  client?: GoogleGenaiClientLike,
): LanguageModelV3 {
  return new GoogleLanguageModel(opts, client ?? createGoogleClient(opts));
}
