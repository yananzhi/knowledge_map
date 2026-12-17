/**
 * Chat guidance word generator — produces clickable suggestion chips
 * for the chat panel when users don't know what to ask next.
 *
 * Two scenarios:
 * 1. Blank session: based on map overview + selected node
 * 2. Post-conversation: based on recent messages + node context
 *
 * Reliability is not guaranteed — if LLM fails, fallback guidance is returned.
 */

import { streamText } from "ai";
import { createModel, type LLMConfig, type LanguageModelV3 } from "../services/llm/llm.js";
import { type AgentContext } from "./context.js";
import { type ChatMessage, FALLBACK_GUIDANCE, ChatGuidanceWordSchema } from "@knowledge-world/shared";
import { agentLog, appendTraceLog } from "./trace.js";
import { logInfo, logWarn, logError, redactApiKey } from "../services/logger.js";
import { stripMarkdownCodeFence } from "./llm-text-utils.js";
import { LlmRawLogService } from "../services/llm/llm-raw-log-service.js";
import { guardConfig } from "./guard-config.js";
import { DEFAULT_MAX_OUTPUT_TOKENS } from "../services/chat-service.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ChatGuidanceResult {
  words: import("@knowledge-world/shared").ChatGuidanceWord[];
  isFallback: boolean;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const GUIDANCE_TIMEOUT_MS = guardConfig.timeouts.guidanceTimeoutMs;
const MAX_TEXT_LENGTH = 12;
const MIN_GUIDANCE_COUNT = 2;
const MAX_GUIDANCE_COUNT = 4;

const CONTEXT_WARNING_THRESHOLD = 50;

// ---------------------------------------------------------------------------
// System prompt for guidance generation
// ---------------------------------------------------------------------------

const GUIDANCE_SYSTEM_PROMPT = `你是一个面向小学生的AI学习伙伴的引导词生成器。你的任务是在用户不知道该问什么的时候，给出让他「诶，这个有意思」的引导词。

核心目标：让用户觉得知识跟他有关系，不是课本上冷冰冰的东西。

引导词分为五类，按优先级排列：

1. **现实联系**（最优先）：这个知识在现实生活中哪里用得到？小孩能感知到什么？
   - 好例子：「分数在超市哪里用得到？」「骑自行车跟力矩有什么关系？」「为什么手机屏幕是长方形不是正方形？」
   - 坏例子：「分数在生活中的应用」（太教科书了）

2. **知识关联**（第二）：用用户已经知道的东西去连接新知识
   - 好例子：「分数和小数是同一件事吗？」「乘法和加法到底是什么关系？」「面积和周长谁大谁小？」
   - 坏例子：「请了解分数与小数的关系」（没有好奇心）

3. **反直觉追问**（第三）：利用认知冲突激发好奇心
   - 好例子：「0.1+0.2为什么不等于0.3？」「负数乘负数为什么是正数？」「零到底是不是偶数？」
   - 注意：不是每个知识点都有反直觉之处，没有就不要硬编

4. **动手试试**（第四）：给一个可操作的小目标
   - 好例子：「给我出一道题」「让我试试做这个实验」「帮我做个测验」
   - 坏例子：「请为我生成练习题」（不像小孩说的话）

5. **我卡住了**（第五）：降低求救门槛
   - 好例子：「我没听懂，再说一遍」「用更简单的话解释」「画个图给我看看」
   - 坏例子：「请提供更详细的解释」（太正式）

格式规则：
- 每条引导词包含 text（显示文本，12字以内，口语化）和 message（点击后发送的完整消息，自然口语）
- text 是 chip 上显示的短文本，必须口语化、有吸引力、像小孩会说的话
- message 是点击后 AI 收到的完整消息，必须语义明确，让 AI 能精准回应
- 输出 JSON 数组：[{"text":"...","message":"..."}, ...]
- 只输出 JSON，不要其他文字`;

// ---------------------------------------------------------------------------
// User prompt builders
// ---------------------------------------------------------------------------

function buildBlankSessionPrompt(context: AgentContext): string {
  const parts: string[] = [];

  if (context.selected_node) {
    parts.push(`用户当前选中的节点：${context.selected_node.label}（状态：${context.selected_node.status}）`);
    if (context.selected_node.mastery) {
      parts.push(`学习程度：${context.selected_node.mastery}`);
    }
    if (context.selected_node.children.length > 0) {
      parts.push(`子节点：${context.selected_node.children.join("、")}`);
    }
  }

  if (context.map_summary.subjects.length > 0) {
    parts.push("知识地图概览：");
    for (const s of context.map_summary.subjects) {
      const info: string[] = [];
      if (s.status_count.unvisited > 0) info.push(`${s.status_count.unvisited}个没学过`);
      if (s.status_count.need_review > 0) info.push(`${s.status_count.need_review}个该复习了`);
      if (s.status_count.mastered > 0) info.push(`${s.status_count.mastered}个学会了`);
      parts.push(`- ${s.label}：${info.join("，")}`);
    }
  }

  if (parts.length === 0) {
    parts.push("用户还没有任何知识节点，是完全的新用户。");
  }

  const isNewUser = context.map_summary.subjects.length === 0 && !context.selected_node;

  if (isNewUser) {
    return `用户是全新的，还没有任何知识节点。请给 5 条引导词帮助他开始：
1. 推荐一个生活中常见的学习话题（如分数、光、力）
2. 告诉他这个软件能做什么
- 优先给「现实联系」类引导词——告诉用户学这个有什么用、在生活中哪里见得到
- 最多1条「动手试试」或「我卡住了」类
- text 12字以内，message 自然口语

上下文：
${parts.join("\n")}`;
  }

  return `用户打开了一个空白聊天，不知道该说什么。请根据以下上下文生成 4-5 条引导词，帮用户迈出第一步。

要求：
- 优先给「现实联系」类引导词——告诉用户学这个有什么用、在生活中哪里见得到
- 如果用户有已学过的知识，给「知识关联」类——用已知连接未知
- 最多1条「动手试试」或「我卡住了」类
- text 12字以内，message 自然口语

上下文：
${parts.join("\n")}`;
}

function buildPostConversationPrompt(context: AgentContext, recentMessages: Array<Pick<ChatMessage, "role" | "content" | "ts">>): string {
  const parts: string[] = [];

  if (context.selected_node) {
    parts.push(`当前节点：${context.selected_node.label}（状态：${context.selected_node.status}）`);
    if (context.selected_node.children.length > 0) {
      parts.push(`子节点：${context.selected_node.children.join("、")}`);
    }
  }

  // Last 2-3 messages summary
  const lastMessages = recentMessages.slice(-3);
  parts.push("最近的对话：");
  for (const m of lastMessages) {
    const role = m.role === "user" ? "用户" : "助手";
    parts.push(`- ${role}：${m.content.slice(0, 200)}${m.content.length > 200 ? "..." : ""}`);
  }

  return `AI 刚刚回复完毕，用户不知道接下来该做什么。请根据最近对话和当前节点上下文，生成 2-4 条引导词。

要求：
- 根据对话内容判断 AI 刚才做了什么（讲了概念/出了题/创建了页面...），选择最合适的引导词组合
- 如果 AI 讲了一个概念，优先给「反直觉追问」和「现实联系」
- 如果 AI 出了练习或测验，优先给「我卡住了」和「动手试试」
- 如果 AI 讲了介绍页内容，优先给「知识关联」和「现实联系」
- text 12字以内，message 自然口语

上下文：
${parts.join("\n")}`;
}

// ---------------------------------------------------------------------------
// Core generator
// ---------------------------------------------------------------------------

/**
 * Generate chat guidance words. Two scenarios:
 * 1. Blank session: based on map overview + selected node
 * 2. Post-conversation: based on recent messages + node context
 *
 * @param llmConfig   LLM configuration
 * @param context     Agent context (selected node, map summary)
 * @param recentMessages  Recent chat messages (empty = blank session)
 * @param modelOverride   Optional model override (e.g. for testing)
 * @param signal      AbortSignal for cancellation / timeout
 * @param dataDir     Data directory for trace logging
 * @param userId      User ID for trace logging
 * @param traceId     Trace ID for trace logging (agent-flow path)
 */
export async function generateChatGuidance(
  llmConfig: LLMConfig,
  context: AgentContext,
  recentMessages?: Array<Pick<ChatMessage, "role" | "content" | "ts">>,
  modelOverride?: LanguageModelV3,
  signal?: AbortSignal,
  dataDir?: string,
  userId?: string,
  traceId?: string,
  sessionId?: string,
  sessionTitle?: string | null,
): Promise<ChatGuidanceResult> {
  const messageCount = recentMessages?.length ?? 0;

  // Long context: skip LLM, return fallback directly
  if (messageCount > CONTEXT_WARNING_THRESHOLD) {
    logGuidance(dataDir, userId, traceId, FALLBACK_GUIDANCE, true, "long_context");
    logInfo("[guidance] SKIP: long context, returning fallback", { userId, messageCount, traceId });
    return { words: FALLBACK_GUIDANCE, isFallback: true };
  }

  // Already aborted: return fallback immediately
  if (signal?.aborted) {
    logGuidance(dataDir, userId, traceId, FALLBACK_GUIDANCE, true, "pre_aborted");
    logInfo("[guidance] SKIP: signal already aborted, returning fallback", { userId, traceId });
    return { words: FALLBACK_GUIDANCE, isFallback: true };
  }

  // No LLM configured: return fallback silently (don't disrupt the user)
  if (!llmConfig.api_key) {
    logInfo("[guidance] SKIP: no LLM api_key configured, returning fallback", { userId, traceId });
    logGuidance(dataDir, userId, traceId, FALLBACK_GUIDANCE, true, "no_api_key");
    return { words: FALLBACK_GUIDANCE, isFallback: true };
  }

  logInfo("[guidance] START: calling LLM", {
    userId,
    traceId,
    messageCount,
    llmConfig_protocol: llmConfig.protocol,
    llmConfig_provider: llmConfig.provider,
    llmConfig_model: llmConfig.model,
    llmConfig_base_url: llmConfig.base_url?.slice(0, 50),
    llmConfig_api_key_set: !!llmConfig.api_key,
    llmConfig_api_key_redacted: redactApiKey(llmConfig.api_key),
    selected_node: context.selected_node?.label ?? null,
    map_subjects_count: context.map_summary.subjects.length,
  });

  const model = createModel(llmConfig, modelOverride);
  const isBlankSession = messageCount === 0;

  const userPrompt = isBlankSession
    ? buildBlankSessionPrompt(context)
    : buildPostConversationPrompt(context, recentMessages!);

  try {
    logInfo("[guidance] streamText: sending request to LLM", { userId, traceId, timeout_chunkMs: GUIDANCE_TIMEOUT_MS });
    const startTime = Date.now();

    const result = streamText({
      model,
      system: GUIDANCE_SYSTEM_PROMPT,
      messages: [{ role: "user", content: userPrompt }],
      // Use the user's configured max_tokens (or default) — reasoning models need
      // enough budget for both thinking and text output.
      maxOutputTokens: llmConfig.max_tokens || DEFAULT_MAX_OUTPUT_TOKENS,
      // Disable thinking — guidance generation is simple enough that reasoning
      // is unnecessary, and it wastes tokens/time on proxy-based models.
      ...(llmConfig.protocol === "anthropic"
        ? { experimental_thinking: { type: "disabled" } as any }
        : {}),
      abortSignal: signal,
      timeout: { chunkMs: GUIDANCE_TIMEOUT_MS },
    });

    const text = await result.text;
    const elapsed = Date.now() - startTime;

    // Write raw log for guidance generation
    if (dataDir && userId && sessionId) {
      try {
        const rawLogService = new LlmRawLogService(dataDir);
        await rawLogService.appendLog(userId, sessionId, sessionTitle ?? null, {
          traceId: traceId ?? "no-trace",
          sessionId,
          callType: "GUIDANCE_GENERATION",
          request: {
            protocol: llmConfig.protocol,
            model: llmConfig.model,
            baseUrl: llmConfig.base_url,
            systemPrompt: GUIDANCE_SYSTEM_PROMPT,
            messages: [{ role: "user", content: userPrompt }],
            maxOutputTokens: llmConfig.max_tokens || DEFAULT_MAX_OUTPUT_TOKENS,
          },
          response: {
            // finishReason from streamText is a Promise<string> — must await it
            finishReason: String(await (result as any).finishReason ?? "unknown"),
            text,
            toolCalls: [],
            usage: (result as any).usage ? {
              inputTokens: (result as any).usage.inputTokens?.total,
              outputTokens: (result as any).usage.outputTokens?.total,
              totalTokens: (result as any).usage.totalTokens,
            } : undefined,
            durationMs: elapsed,
          },
        });
      } catch (err) {
        logInfo("[raw-log] GUIDANCE_GENERATION write failed (non-critical)", { traceId, err: err instanceof Error ? err.message : String(err) });
      }
    }

    logInfo("[guidance] streamText: LLM responded", { userId, traceId, elapsed_ms: elapsed, response_length: text.length, response_preview: text.slice(0, 300) });

    // Strip markdown code fences (```json ... ```) that LLMs commonly wrap around JSON.
    // Without this, JSON.parse fails on the leading backticks.
    const stripped = stripMarkdownCodeFence(text);
    if (stripped !== text) {
      logInfo("[guidance] stripped markdown code fence from LLM response", { userId, traceId, original_length: text.length, stripped_length: stripped.length });
    }

    // Parse JSON array
    let parsed: unknown;
    try {
      parsed = JSON.parse(stripped);
    } catch (parseErr) {
      logWarn("[guidance] FALLBACK: JSON.parse failed on LLM response", { userId, traceId, response_text: text.slice(0, 500), parse_error: parseErr instanceof Error ? parseErr.message : String(parseErr) });
      logGuidance(dataDir, userId, traceId, FALLBACK_GUIDANCE, true, "json_parse_error");
      return { words: FALLBACK_GUIDANCE, isFallback: true };
    }
    if (!Array.isArray(parsed)) {
      logGuidance(dataDir, userId, traceId, FALLBACK_GUIDANCE, true, "not_array");
      logWarn("[guidance] FALLBACK: LLM response is not JSON array", { userId, traceId, parsed_type: typeof parsed, response_preview: text.slice(0, 200) });
      return { words: FALLBACK_GUIDANCE, isFallback: true };
    }

    logInfo("[guidance] JSON parsed OK, array length", { userId, traceId, array_length: parsed.length });

    // Validate and map items
    const valid = parsed
      .filter((w: unknown) => {
        if (typeof w !== "object" || w === null) return false;
        const obj = w as Record<string, unknown>;
        return typeof obj.text === "string" && typeof obj.message === "string";
      })
      .map((w: Record<string, unknown>) => ({
        text: String(w.text).slice(0, MAX_TEXT_LENGTH),
        message: String(w.message),
      }));

    if (valid.length === 0) {
      logGuidance(dataDir, userId, traceId, FALLBACK_GUIDANCE, true, "empty_valid");
      logWarn("[guidance] FALLBACK: no valid items after filtering", { userId, traceId, parsed_count: parsed.length });
      return { words: FALLBACK_GUIDANCE, isFallback: true };
    }

    logInfo("[guidance] valid items after filter", { userId, traceId, valid_count: valid.length, valid_texts: valid.map((w) => w.text) });

    // Truncate if > MAX_GUIDANCE_COUNT
    const truncated = valid.slice(0, MAX_GUIDANCE_COUNT);

    // Pad with fallback if < MIN_GUIDANCE_COUNT
    const padded = truncated.length < MIN_GUIDANCE_COUNT
      ? [...truncated, ...FALLBACK_GUIDANCE.slice(0, MIN_GUIDANCE_COUNT - truncated.length)]
      : truncated;

    // Validate with Zod schema
    const schemaValidated = padded.filter((w) => ChatGuidanceWordSchema.safeParse(w).success);

    logGuidance(dataDir, userId, traceId, schemaValidated, false, isBlankSession ? "blank_session" : "post_conversation");
    logInfo("[guidance] SUCCESS: returning LLM-generated words", { userId, traceId, is_fallback: false, word_count: schemaValidated.length, words: schemaValidated.map((w) => w.text) });
    return { words: schemaValidated, isFallback: false };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const errName = err instanceof Error ? err.constructor.name : "Unknown";
    const errStack = err instanceof Error ? err.stack?.slice(0, 500) : undefined;
    logGuidance(dataDir, userId, traceId, FALLBACK_GUIDANCE, true, "llm_error");
    logError("[guidance] FALLBACK: streamText threw error", { userId, traceId, error_name: errName, error_message: errMsg, error_stack: errStack });
    return { words: FALLBACK_GUIDANCE, isFallback: true };
  }
}

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------

function logGuidance(
  dataDir: string | undefined,
  userId: string | undefined,
  traceId: string | undefined,
  words: import("@knowledge-world/shared").ChatGuidanceWord[],
  isFallback: boolean,
  source: string,
): void {
  const logData = {
    words: words.map((w) => ({ text: w.text, message: w.message })),
    is_fallback: isFallback,
    source,
  };

  // Agent-flow path: use trace logging
  if (traceId) {
    agentLog(traceId, "chat_guidance_generated", logData);
    if (dataDir && userId) {
      appendTraceLog(dataDir, userId, traceId, {
        trace_id: traceId,
        event: "chat_guidance_generated",
        ...logData,
      }).catch(() => { /* non-critical */ });
    }
  }
}
