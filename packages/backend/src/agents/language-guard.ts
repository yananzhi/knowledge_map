/**
 * language-guard — 叙述文本中英文混用两级检查（程序初筛 + LLM 终判）。
 *
 * 背景：生成页面曾出现"现实里 where 用到？"类混用——中文叙述句中误插英文
 * 单词/疑问词/连接词。程序检查写死规则会误伤合法混用（公式、代码、英语
 * 学科叙述），所以程序只负责"放行 vs 升级"，可疑 spans 交 LLM 终判。
 *
 * 豁免（程序层直接放行）：
 * - english 学科整页（英文叙述合法，checkMixedLanguageNarrative 看 subjectId）
 * - LaTeX 公式（$..$/$$..$$/\(..\)/\[..\]）、script/style/标签属性、
 *   code-pre 代码块、URL
 * - 单字母 token（数学变量 x/y）、含数字 token（Q1）
 *
 * LLM 终判 fail-open：无 llmConfig、调用异常、JSON 解析失败一律放行。
 */

import { guardConfig } from "./guard-config.js";
import { logWarn } from "../services/logger.js";
import type { GuardContext, GuardResult } from "./guard.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface MixedLangSpan {
  /** 检出的英文 token（如 "where"） */
  token: string;
  /** token 附近上下文（前后各最多 12 字） */
  context: string;
  /** token 在叙述文本中的起始偏移 */
  index: number;
}

export type MixedLangVerdict =
  | { verdict: "allow" }
  | { verdict: "uncertain"; spans: MixedLangSpan[]; reason: string };

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff]/;
// 连续 2+ 拉丁字母（单字母是数学变量，含数字如 Q1 是题号/编号，不算）
const LATIN_TOKEN_RE = /[A-Za-z]{2,}/g;
const MAX_SPANS = 10;
const CONTEXT_RADIUS = 12;

// ---------------------------------------------------------------------------
// stripNonNarrative — 只留人类叙述文本
// ---------------------------------------------------------------------------

export function stripNonNarrative(html: string): string {
  if (!html || typeof html !== "string") return "";
  let text = html;
  // script/style 整块去掉（含内容）
  text = text.replace(/<script[\s\S]*?<\/script\s*>/gi, " ");
  text = text.replace(/<style[\s\S]*?<\/style\s*>/gi, " ");
  // code/pre 代码示例去掉（含内容，关键字非叙述）
  text = text.replace(/<(code|pre)[\s\S]*?<\/\1\s*>/gi, " ");
  // LaTeX：行间优先再行内（避免 $$ 被 $ 误切）
  text = text.replace(/\$\$[\s\S]*?\$\$/g, " ");
  text = text.replace(/\\\[[\s\S]*?\\\]/g, " ");
  text = text.replace(/\\\([\s\S]*?\\\)/g, " ");
  text = text.replace(/\$[^$\n]+?\$/g, " ");
  // URL 不算叙述
  text = text.replace(/https?:\/\/[^\s"'<>]+/gi, " ");
  // 去标签（属性值一并去掉）
  text = text.replace(/<[^>]+>/g, " ");
  // HTML 实体→空格（&nbsp; 等非叙述）
  text = text.replace(/&[a-zA-Z0-9#]+;/g, " ");
  return text.replace(/\s+/g, " ").trim();
}

// ---------------------------------------------------------------------------
// findMixedLangSpans — 中文上下文中的英文 token
// ---------------------------------------------------------------------------

export function findMixedLangSpans(narrativeText: string): MixedLangSpan[] {
  if (!narrativeText) return [];
  const spans: MixedLangSpan[] = [];
  for (const match of narrativeText.matchAll(LATIN_TOKEN_RE)) {
    const token = match[0];
    const index = match.index ?? 0;
    const context = narrativeText.slice(
      Math.max(0, index - CONTEXT_RADIUS),
      index + token.length + CONTEXT_RADIUS,
    );
    // 上下文无中文 → 纯英文句/独立英文片段，不算"混用"
    if (!CJK_RE.test(context)) continue;
    spans.push({ token, context: context.trim(), index });
    if (spans.length >= MAX_SPANS) break;
  }
  return spans;
}

// ---------------------------------------------------------------------------
// checkMixedLanguageNarrative — 程序初筛：allow（放行）或 uncertain（升级 LLM）
// ---------------------------------------------------------------------------

export function checkMixedLanguageNarrative(
  html: string | undefined | null,
  opts?: { subjectId?: string | null },
): MixedLangVerdict {
  if (!html || typeof html !== "string") return { verdict: "allow" };
  // 英语学科：英文叙述合法，整页豁免（兼容 en-/english- 两种 ID 前缀习惯）
  const subject = opts?.subjectId?.toLowerCase();
  if (subject === "english" || subject === "en") return { verdict: "allow" };
  const spans = findMixedLangSpans(stripNonNarrative(html));
  if (spans.length === 0) return { verdict: "allow" };
  const preview = spans
    .slice(0, 3)
    .map((s) => `「${s.token}」（…${s.context}…）`)
    .join("、");
  return {
    verdict: "uncertain",
    spans,
    reason: `叙述文本疑似中英文混用：${preview}。需 LLM 判定是否为误插英文。`,
  };
}

// ---------------------------------------------------------------------------
// LLM 终判 prompt（用户版严格规则 + few-shot，正文见 System Prompt 语言守则）
// ---------------------------------------------------------------------------

const LANGUAGE_JUDGE_PROMPT = `你是中文叙述校对助手。判断给定"可疑片段"是否为中文叙述句中误插的英文（中英文混用错误）。

【严格执行规则】
1. 保持原意、HTML 标签结构、LaTeX/数学公式（如 $x+y$）及英文教学内容完全不变。
2. 仅修正叙述性文本中误插入的英文单词/疑问词/连接词。
3. 合法混用一律判无问题：英文学科教学内容、专业术语（如 DNA、pH）、数学变量（如 x、y）、HTML/代码原文。
4. 若无中英文混输错误，判无问题，不要添加任何解释说明或多余前缀。

正例（有问题，has_issue=true）：
- "现实里 where 用到？" → where 是误插的疑问词，应为"哪里"
- "这个 case 很简单。" → case 是误插的名词，应为"例子"

反例（无问题，has_issue=false）：
- "Apple is red."（英文学科教学内容）
- "求解 $x+y=5$ 的正整数解。"（数学公式与变量）
- "点击 submit-btn 提交。"（代码标识原文）

可疑片段：
{SUSPECT_SPANS}

请只回答一个JSON对象：{"has_issue": true/false, "offending": ["原词"], "suggestion": "修正建议（一句话）"}。不确定时回答 {"has_issue": false}。`;

export interface LanguageJudgeResult {
  hasIssue: boolean;
  offending: string[];
  suggestion?: string;
}

/**
 * Tier 2：LLM 终判可疑 spans。
 * 使用 streamText（部分 LLM 代理不支持非流式端点，与 checkRelevanceWithLLM 同模式）。
 * 失败一律 fail-open 返回 { hasIssue: false }。
 */
export async function judgeMixedLanguageWithLLM(
  spans: MixedLangSpan[],
  llmConfig: Record<string, unknown>,
  modelOverride?: unknown,
): Promise<LanguageJudgeResult> {
  const fallback: LanguageJudgeResult = { hasIssue: false, offending: [] };
  if (spans.length === 0) return fallback;
  try {
    const { createModel } = await import("../services/llm/llm.js");
    const { streamText } = await import("ai");

    const model = createModel(llmConfig as never, modelOverride as never);
    const suspect = spans
      .slice(0, 5)
      .map((s) => `- "${s.token}"（上下文：…${s.context}…）`)
      .join("\n");
    const result = streamText({
      model,
      messages: [{ role: "user", content: LANGUAGE_JUDGE_PROMPT.replace("{SUSPECT_SPANS}", suspect) }],
      maxOutputTokens: guardConfig.timeouts.relevanceCheckMaxOutputTokens,
    });
    const text = await result.text;
    // 取包含 has_issue 的 JSON 块（judge 寒暄中的示例花括号不得误命中）
    const blockMatch = text.match(/\{[^{}]*has_issue[^{}]*\}/);
    const jsonMatch = blockMatch ?? text.trim().match(/\{[^}]+\}/);
    if (!jsonMatch) return fallback; // 解析失败 = fail-open
    const parsed = JSON.parse(jsonMatch[0]) as { has_issue?: unknown; offending?: unknown; suggestion?: unknown };
    if (parsed.has_issue !== true) return fallback;
    const offending = Array.isArray(parsed.offending)
      ? parsed.offending.map(String).filter(Boolean)
      : spans.map((s) => s.token);
    return {
      hasIssue: true,
      offending,
      suggestion: typeof parsed.suggestion === "string" ? parsed.suggestion : undefined,
    };
  } catch (err) {
    logWarn("language-guard: LLM judge skipped (fail-open)", {
      err: err instanceof Error ? err.message : String(err),
    });
    return fallback;
  }
}

// ---------------------------------------------------------------------------
// guardMixedLanguage — 供 guard.ts 调度的完整两级检查
// 返回 null 表示通过（继续后续检查），GuardResult 表示拒绝。
// ---------------------------------------------------------------------------

export async function guardMixedLanguage(
  html: string | undefined | null,
  subjectId: string | null | undefined,
  ctx: GuardContext,
): Promise<GuardResult | null> {
  const screening = checkMixedLanguageNarrative(html, { subjectId });
  if (screening.verdict === "allow") return null;
  // mock provider（VALID_LLM_CONFIG，单测/回放 deterministic 路径）跳过 judge：
  // judge 会消耗共享 mock 模型的轮次计数，导致外层录制回放错位。judge 行为由
  // 本文件单测（独立 mock 注入）覆盖。注意：属性文本（data-explanation 等）
  // 在剥离阶段已去掉，只走 review 清单，不管辖范围见 review-spec。
  const provider = (ctx.llmConfig as { provider?: unknown } | undefined)?.provider;
  if (provider === "mock") return null;
  // 降级模式：无 LLM 配置则放行（只记日志，不阻塞）
  if (!ctx.llmConfig) {
    logWarn("language-guard: no llmConfig, skipping LLM judge (allow)", { userId: ctx.userId });
    return null;
  }
  const judge = await judgeMixedLanguageWithLLM(screening.spans, ctx.llmConfig, ctx.modelOverride);
  if (!judge.hasIssue) return null;
  const offending = judge.offending.slice(0, 5).join("、");
  return {
    allowed: false,
    reason:
      `页面叙述文本存在中英文混用（${offending}）${judge.suggestion ? `：${judge.suggestion}` : ""}` +
      `。除英文学习内容/专业术语/数学变量/代码原文外，叙述性文本须用统一中文（如"现实里 where 用到？"应为"现实里哪里用到？"）。请修正后重试。`,
  };
}
