/**
 * Node guidance word generator — produces clickable suggestion chips
 * for the knowledge map when users click the 💡 icon on a node.
 *
 * Generates context-aware guidance based on:
 * - Node status (unvisited / need_review / mastered)
 * - Node type (knowledge / page:quiz / page:exercise / page:wrongbook)
 * - Mastery level, weak concepts, recent scores
 * - Child node status distribution
 *
 * Reliability is not guaranteed — if LLM fails, status-based fallback is returned.
 */

import { streamText } from "ai";
import { createModel, type LLMConfig, type LanguageModelV3 } from "../services/llm/llm.js";
import { getNodeFallback, NODE_FALLBACK_GUIDANCE, type GuidanceWord } from "@knowledge-world/shared";
import { stripMarkdownCodeFence } from "./llm-text-utils.js";
import { logInfo, logWarn, logError } from "../services/logger.js";
import { guardConfig } from "./guard-config.js";
import { DEFAULT_MAX_OUTPUT_TOKENS } from "../services/chat-service.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface NodeGuidanceInput {
  label: string;
  node_type: string;
  status: string;
  mastery: string | null;
  last_topic: string | null;
  children: string[];
  child_status_distribution: { unvisited: number; need_review: number; mastered: number };
  weak_concepts: string[];
  latest_score: number | null;
}

export interface NodeGuidanceResult {
  words: GuidanceWord[];
  isFallback: boolean;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const GUIDANCE_TIMEOUT_MS = guardConfig.timeouts.guidanceTimeoutMs;
const MAX_TEXT_LENGTH = 8;
const MIN_GUIDANCE_COUNT = 3;
const MAX_GUIDANCE_COUNT = 5;

// ---------------------------------------------------------------------------
// System prompt for node guidance generation
// ---------------------------------------------------------------------------

const NODE_GUIDANCE_SYSTEM_PROMPT = `你是一个面向小学生的AI学习伙伴的引导词生成器。你的任务是根据知识节点的状态，生成让用户「关于这个知识点，我现在可以做什么」的引导词。

核心目标：让用户觉得这个知识点跟他有关系，给他一个明确的下一步。

引导词按节点状态和掌握程度分类：

1. **unvisited（未学过）**：入门引导
   - 告诉用户这个知识是什么、在生活中哪里见得到
   - 如果有子话题，提示用户选一个开始
   - 好例子：「还没学过分数？先看看生活中哪里用得到」「分数下面有通分、约分几个子话题，从哪个开始？」
   - 坏例子：「请学习分数的基础知识」（太教科书）

2. **unvisited + 有子节点**：结构引导
   - 帮用户了解这个话题下有哪些分支
   - 好例子：「分数下面有3个子话题，先看看哪个有趣？」「加减和乘除，你想先了解哪个？」
   - 坏例子：「请浏览子节点」（没有吸引力）

3. **need_review + 有薄弱概念**：薄弱引导
   - 提醒用户在哪些概念上失分了，建议复习
   - 好例子：「上次考试通分扣分了，要不要重新看看？」「约分还不太熟，再练一下？」
   - 坏例子：「请复习薄弱知识点」（太空泛）

4. **need_review + 无明显薄弱**：巩固引导
   - 鼓励用户做练习巩固
   - 好例子：「掌握得不错了，做几道题试试？」「来个小测验检验一下？」
   - 坏例子：「请做练习题巩固」（不像小孩说的话）

5. **mastered（已掌握）**：进阶引导
   - 鼓励用户探索更难的内容或教别人
   - 好例子：「已经学会了！试试更有挑战的？」「帮弟弟妹妹学这个？」「看看有没有关联的新知识」
   - 坏例子：「请学习进阶内容」（没有动力）

6. **page:quiz / page:exercise**：考试/练习节点引导
   - 好例子：「做做这个测验？」「看看上次哪里做错了？」「再试一次？」

7. **page:wrongbook**：错题本引导
   - 好例子：「重新做做错题？」「看看哪些概念还薄弱？」

格式规则：
- 每条引导词包含 text（显示文本，8字以内，口语化）和 message（点击后发送的完整消息，自然口语）
- text 是 chip 上显示的短文本，必须口语化、有吸引力、像小孩会说的话
- message 是点击后 AI 收到的完整消息，必须语义明确，让 AI 能精准回应
- 生成 3-5 条引导词
- 输出 JSON 数组：[{"text":"...","message":"..."}, ...]
- 只输出 JSON，不要其他文字`;

// ---------------------------------------------------------------------------
// User prompt builder
// ---------------------------------------------------------------------------

function buildNodeGuidancePrompt(context: NodeGuidanceInput): string {
  const parts: string[] = [];

  parts.push(`节点名称：${context.label}`);
  parts.push(`节点类型：${context.node_type}`);
  parts.push(`学习状态：${context.status}`);

  if (context.mastery) {
    parts.push(`掌握程度：${context.mastery}`);
  }
  if (context.last_topic) {
    parts.push(`最近学习：${context.last_topic}`);
  }
  if (context.children.length > 0) {
    parts.push(`子话题：${context.children.join("、")}`);
    const dist = context.child_status_distribution;
    parts.push(`子话题状态分布：${dist.unvisited}个未学、${dist.need_review}个待复习、${dist.mastered}个已掌握`);
  }
  if (context.weak_concepts.length > 0) {
    parts.push(`薄弱概念：${context.weak_concepts.join("、")}`);
  }
  if (context.latest_score !== null) {
    parts.push(`最近考试分数：${context.latest_score}/100`);
  }

  return `请为以下知识节点生成 3-5 条引导词，告诉用户"关于这个知识点，你现在可以做什么"。

要求：
- 根据节点的状态和掌握程度选择合适的引导词类型
- text 8字以内，message 自然口语
- 引导词要口语化、有吸引力，像小伙伴会说的话

上下文：
${parts.join("\n")}`;
}

// ---------------------------------------------------------------------------
// Core generator
// ---------------------------------------------------------------------------

/**
 * Generate node guidance words based on node context.
 *
 * @param llmConfig  LLM configuration
 * @param input      Node context for prompt building
 * @param modelOverride  Optional model override (e.g. for testing)
 * @param signal     AbortSignal for cancellation / timeout
 * @param dataDir    Data directory for trace logging
 * @param userId     User ID for trace logging
 */
export async function generateNodeGuidance(
  llmConfig: LLMConfig,
  input: NodeGuidanceInput,
  modelOverride?: LanguageModelV3,
  signal?: AbortSignal,
  dataDir?: string,
  userId?: string,
): Promise<NodeGuidanceResult> {
  // Already aborted → return fallback
  if (signal?.aborted) {
    logInfo("[node-guidance] SKIP: signal already aborted, returning fallback", { userId });
    return { words: getNodeFallback(input.status), isFallback: true };
  }

  // No LLM configured → return fallback
  if (!llmConfig.api_key) {
    logInfo("[node-guidance] SKIP: no LLM api_key configured, returning fallback", { userId });
    return { words: getNodeFallback(input.status), isFallback: true };
  }

  logInfo("[node-guidance] START: calling LLM", {
    userId,
    node_label: input.label,
    node_type: input.node_type,
    status: input.status,
    child_count: input.children.length,
    llmConfig_protocol: llmConfig.protocol,
    llmConfig_provider: llmConfig.provider,
    llmConfig_model: llmConfig.model,
  });

  const model = createModel(llmConfig, modelOverride);

  try {
    const startTime = Date.now();

    const result = streamText({
      model,
      system: NODE_GUIDANCE_SYSTEM_PROMPT,
      messages: [{ role: "user", content: buildNodeGuidancePrompt(input) }],
      // Use the user's configured max_tokens (or default) — reasoning models need
      // enough budget for both thinking and text output.
      maxOutputTokens: llmConfig.max_tokens || DEFAULT_MAX_OUTPUT_TOKENS,
      // Disable thinking — node guidance is simple enough that reasoning
      // is unnecessary, and it wastes tokens/time on proxy-based models.
      ...(llmConfig.protocol === "anthropic"
        ? { experimental_thinking: { type: "disabled" } as any }
        : {}),
      abortSignal: signal,
      timeout: { chunkMs: GUIDANCE_TIMEOUT_MS },
    });

    const text = await result.text;
    const elapsed = Date.now() - startTime;

    logInfo("[node-guidance] streamText: LLM responded", {
      userId,
      node_label: input.label,
      elapsed_ms: elapsed,
      response_length: text.length,
      response_preview: text.slice(0, 300),
    });

    // Strip markdown code fences
    const stripped = stripMarkdownCodeFence(text);
    if (stripped !== text) {
      logInfo("[node-guidance] stripped markdown code fence from LLM response", {
        userId,
        original_length: text.length,
        stripped_length: stripped.length,
      });
    }

    // Parse JSON array
    let parsed: unknown;
    try {
      parsed = JSON.parse(stripped);
    } catch (parseErr) {
      logWarn("[node-guidance] FALLBACK: JSON.parse failed on LLM response", {
        userId,
        node_label: input.label,
        response_text: text.slice(0, 500),
        parse_error: parseErr instanceof Error ? parseErr.message : String(parseErr),
      });
      return { words: getNodeFallback(input.status), isFallback: true };
    }

    if (!Array.isArray(parsed)) {
      logWarn("[node-guidance] FALLBACK: LLM response is not JSON array", {
        userId,
        node_label: input.label,
        parsed_type: typeof parsed,
      });
      return { words: getNodeFallback(input.status), isFallback: true };
    }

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
      logWarn("[node-guidance] FALLBACK: no valid items after filtering", {
        userId,
        node_label: input.label,
        parsed_count: parsed.length,
      });
      return { words: getNodeFallback(input.status), isFallback: true };
    }

    logInfo("[node-guidance] valid items after filter", {
      userId,
      node_label: input.label,
      valid_count: valid.length,
      valid_texts: valid.map((w) => w.text),
    });

    // Truncate if > MAX_GUIDANCE_COUNT
    const truncated = valid.slice(0, MAX_GUIDANCE_COUNT);

    // Pad with fallback if < MIN_GUIDANCE_COUNT
    const fallback = getNodeFallback(input.status);
    const padded = truncated.length < MIN_GUIDANCE_COUNT
      ? [...truncated, ...fallback.slice(0, MIN_GUIDANCE_COUNT - truncated.length)]
      : truncated;

    logInfo("[node-guidance] SUCCESS: returning words", {
      userId,
      node_label: input.label,
      is_fallback: false,
      word_count: padded.length,
      words: padded.map((w) => w.text),
    });

    return { words: padded, isFallback: false };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const errName = err instanceof Error ? err.constructor.name : "Unknown";
    logError("[node-guidance] FALLBACK: streamText threw error", {
      userId,
      node_label: input.label,
      error_name: errName,
      error_message: errMsg,
    });
    return { words: getNodeFallback(input.status), isFallback: true };
  }
}
