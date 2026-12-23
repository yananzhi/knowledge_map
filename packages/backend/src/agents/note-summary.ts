/**
 * Summarize one assistant answer into clean Markdown that can be appended to a
 * note. The three styles are deliberately different in depth:
 * - detailed: keeps the full knowledge structure with definitions, formulas,
 *   derivations, examples and conclusions.
 * - classic: keeps only the core knowledge skeleton (concepts / formulas /
 *   relationships / conclusions).
 * - memory: minimal memory card — bold key concepts and a compact diagram /
 *   relationship structure.
 *
 * Regardless of style, process narration / thinking / tool-call chatter must
 * never be written into the note.
 */

import { generateText } from "ai";
import type { NoteSummaryMode } from "@knowledge-world/shared";
import { createModel, type LanguageModelV3, type LLMConfig } from "../services/llm/llm.js";
import { DEFAULT_MAX_OUTPUT_TOKENS } from "../services/chat-service.js";
import { logInfo, logWarn } from "../services/logger.js";

export const NOTE_SUMMARY_MODE_LABELS: Record<NoteSummaryMode, string> = {
  detailed: "详细总结",
  classic: "经典总结",
  memory: "方便记忆总结",
};

const MAX_SOURCE_CHARS = 60_000;
const SUMMARY_MIN_MAX_OUTPUT_TOKENS = 4096;
const SUMMARY_TIMEOUT_MS = 180_000;

const SHARED_SYSTEM_RULES = `你是一位严谨的学习笔记整理助手。用户会提供一段 AI 回答，你需要把其中值得长期保留的知识内容整理成一份可以直接追加到 Markdown 笔记中的成稿。

硬性规则（任何风格都必须遵守）：
1. 只整理知识内容：概念、定义、公式、推导、关系、方法、例子、结论、易错点等。
2. 彻底排除过程性文字：AI 的思考与自言自语、计划与检查过程（例如“让我看一下”“我先调用工具”“我来验证一下”“现在开始执行”“审核通过”）、工具调用或文件操作说明、系统/代理行为描述、寒暄客套，都不属于笔记内容，严禁写入。
3. 不要原样抄录整段对话或整篇回答；只提炼知识。不要提到“用户”“AI”“回答”“原文”“上文”“总结”等对话元信息，也不要写“以下是总结”“根据上文”之类的开场白。
4. 不编造原文没有的事实；不确定或含糊的内容不写。
5. 使用与原文相同的语言（通常是中文）。数学公式使用 LaTeX：行内公式用 $...$，独立公式用 $$...$$（独占一段，前后空行）。
6. 严格遵循标准 Markdown（GFM）语法：
   - 标题、段落、列表、代码块、表格、独立公式等块级元素之间各空一行；
   - 列表每项单独一行，以 "- " 或 "1. " 开头，不要把所有要点挤在一行；
   - 加粗用 **...** 且必须成对闭合；行内公式 $...$ 与独立公式 $$...$$ 必须成对闭合；
   - 代码块或图示使用 \`\`\` 围栏并闭合，可标注 text 等语言；
   - 不要输出 HTML、::: 自定义容器或未闭合的标记。
7. 只输出 Markdown 正文：整篇以二级标题 "## " 开头（标题根据内容自拟）；不要用 \`\`\` 包裹整篇输出，不要在正文前后添加任何解释或说明。`;

const MODE_RULES: Record<NoteSummaryMode, string> = {
  detailed: `本次风格：详细总结。
- 尽量完整地保留知识结构与论证脉络：定义、公式、关键推导步骤、例子（含条件、思路与结论）、注意事项、最终结论都要覆盖。
- 使用清晰的层级：## 主标题、### 小节标题、编号或要点列表、公式块、表格等，让读者条理清楚。
- 允许篇幅较长，但要精炼去重，不能变成逐字誊抄整篇回答。
- 目标：读者只看这份总结，就能掌握回答讲的全部核心知识点。`,
  classic: `本次风格：经典总结。
- 只保留最核心的知识骨架：核心概念、关键定义、核心公式或定理、主要关系与方法、最终结论。
- 用简洁的层级结构呈现（## 主标题 + 少量 ### 小节 / 要点列表 / 关系式）；省略次要例子、详细推导、重复解释、铺垫和修饰性内容。
- 篇幅适中，明显短于详细总结，但信息完整，不是只言片语。
- 目标：读者快速看懂这一节“讲了什么、核心结构是什么”。`,
  memory: `本次风格：方便记忆总结。
- 极简：篇幅不超过经典总结的一半，只保留 3–5 个最关键的记忆点，只说关键点，能删就删；不写长段落、推导和例子。
- 必须突出关键概念与关键关系：
  · 用 **加粗** 标出关键概念、关键词和核心结论；
  · 必须包含一处图示/结构来展示核心关系：箭头流程、缩进树、小表格，或代码块中的树状/箭头示意图（例如 A ──关系或公式──> B）；不要只堆公式，也不要同时堆叠多个图表。
- 只保留 1–2 个最核心的公式，写法简洁。
- 推荐结构：## 主题；一行 **核心概念**；一个关系图或小表；不超过 4 条极短要点（每条尽量不超过 20 字）。
- 目标：扫一眼就能回忆起关键概念以及它们之间的关系。`,
};

export function buildNoteSummarySystemPrompt(mode: NoteSummaryMode): string {
  return `${SHARED_SYSTEM_RULES}\n\n${MODE_RULES[mode]}`;
}

export function buildNoteSummaryUserPrompt(input: {
  readonly mode: NoteSummaryMode;
  readonly sourceText: string;
  readonly noteLabel?: string | null;
}): string {
  const source = input.sourceText.length > MAX_SOURCE_CHARS
    ? `${input.sourceText.slice(0, MAX_SOURCE_CHARS)}\n\n[原始回答过长，已截断]`
    : input.sourceText;
  const parts: string[] = [];
  if (input.noteLabel?.trim()) parts.push(`目标笔记：《${input.noteLabel.trim()}》`);
  parts.push(
    `请阅读下面的 AI 回答，按「${NOTE_SUMMARY_MODE_LABELS[input.mode]}」风格提炼成可直接追加到笔记的知识正文。` +
    "忽略回答中的思考过程、工具调用、文件操作和对话过程，只保留知识本身。",
  );
  parts.push(`<answer>\n${source}\n</answer>`);
  return parts.join("\n\n");
}

function normalizeSummaryMarkdown(text: string): string {
  let cleaned = text.replace(/\r\n?/g, "\n").trim();
  const fenced = /^```(?:markdown|md)?\s*\n([\s\S]*?)\n?```\s*$/i.exec(cleaned);
  if (fenced) cleaned = (fenced[1] ?? "").trim();
  return cleaned;
}

export interface GenerateNoteSummaryInput {
  readonly llmConfig: LLMConfig;
  readonly mode: NoteSummaryMode;
  readonly sourceText: string;
  readonly noteLabel?: string | null;
  readonly modelOverride?: LanguageModelV3;
  readonly signal?: AbortSignal;
  readonly userId?: string;
  readonly traceId?: string;
}

export interface GenerateNoteSummaryResult {
  readonly markdown: string;
}

export async function generateNoteSummary(input: GenerateNoteSummaryInput): Promise<GenerateNoteSummaryResult> {
  const sourceText = input.sourceText.trim();
  if (!sourceText) {
    throw new Error("没有可总结的内容");
  }
  if (!input.llmConfig.api_key) {
    throw new Error("当前 LLM 未配置 API Key，无法生成笔记总结");
  }

  // Summary is a simple structured task: disable thinking and keep enough
  // output budget for reasoning-capable providers.
  const effectiveConfig: LLMConfig = {
    ...input.llmConfig,
    thinking_mode: "disabled",
    thinking_effort: "off",
  };
  const maxOutputTokens = Math.max(
    effectiveConfig.max_tokens || DEFAULT_MAX_OUTPUT_TOKENS,
    SUMMARY_MIN_MAX_OUTPUT_TOKENS,
  );
  const system = buildNoteSummarySystemPrompt(input.mode);
  const prompt = buildNoteSummaryUserPrompt({
    mode: input.mode,
    sourceText,
    noteLabel: input.noteLabel ?? null,
  });
  const startedAt = Date.now();
  try {
    const result = await generateText({
      model: createModel(effectiveConfig, input.modelOverride),
      system,
      prompt,
      maxOutputTokens,
      abortSignal: input.signal ?? AbortSignal.timeout(SUMMARY_TIMEOUT_MS),
      ...(effectiveConfig.protocol === "anthropic"
        ? { experimental_thinking: { type: "disabled" } as never }
        : {}),
    } as Parameters<typeof generateText>[0]);
    const markdown = normalizeSummaryMarkdown(result.text ?? "");
    if (!markdown) {
      throw new Error("AI 没有返回可写入的总结内容");
    }
    logInfo("note-summary: generated", {
      userId: input.userId,
      traceId: input.traceId,
      mode: input.mode,
      sourceChars: sourceText.length,
      summaryChars: markdown.length,
      elapsedMs: Date.now() - startedAt,
    });
    return { markdown };
  } catch (error) {
    logWarn("note-summary: generation failed", {
      userId: input.userId,
      traceId: input.traceId,
      mode: input.mode,
      sourceChars: sourceText.length,
      failure: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}
