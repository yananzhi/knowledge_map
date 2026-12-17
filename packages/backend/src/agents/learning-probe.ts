/**
 * learning-probe.ts — 前置诊断问卷的出题与批量判定（09 §6.2/§6.3）。
 *
 * 两个 helper 均为一次 streamText + extractJSONObject + zod 校验 + fallback 永不抛错：
 * - 出题失败 → questions=[] + isFallback=true（Agent 降级为聊天内自由提问，工具不算错）
 * - 判定失败 → verdicts=[] + isFallback=true（**不得据此写档案**，工具层报 error）
 * 判定规则（09 §6.3 v1.1）：答对=mastered｜尝试但答错=weak｜部分/模糊=learning｜自述没学=learning+note"自述未学"
 */

import { streamText } from "ai";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import { z } from "zod";
import { createModel, type LLMConfig } from "../services/llm/llm.js";
import { extractJSONObject } from "./llm-text-utils.js";
import { logWarn } from "../services/logger.js";

export interface ProbeQuestion {
  id: string;
  concept: string;
  /** 摸底卷固定为选择题（choice），保留联合类型以兼容旧录制 */
  type: "choice" | "judge" | "short_answer";
  question: string;
  /** 选择题 4 选项，末项固定为“我不会” */
  options: string[] | null;
  /** 正确答案（选项文本或字母如 A/B/C，末项“我不会”永不为正确答案） */
  answer?: string | null;
}

export interface ProbeSubmission {
  concept: string;
  question?: string;
  user_answer: string;
}

export interface ProbeVerdict {
  concept: string;
  signal: "mastered" | "weak" | "learning";
  note: string | null;
}

export interface ProbeLLMOptions {
  modelOverride?: LanguageModelV3;
  signal?: AbortSignal;
}

/** 问卷总题量上限（09 §6.2 规则 1：每概念 1-2 题、整卷 ≤6） */
const MAX_PROBE_QUESTIONS = 6;

const WOBUHUI_OPTION = "我不会（还没学过）";

const RawQuestionsSchema = z.object({
  questions: z.array(
    z.object({
      concept: z.string().min(1),
      type: z.enum(["choice", "judge", "short_answer"]),
      question: z.string().min(1),
      options: z.array(z.string()).nullable().default(null),
      // LLM 可选提供正确答案（用于摸底卷 data-answer）；末项“我不会”永不为正确答案
      answer: z.string().nullable().optional(),
    }),
  ),
});

const RawVerdictsSchema = z.object({
  verdicts: z.array(
    z.object({
      concept: z.string().min(1),
      signal: z.enum(["mastered", "weak", "learning"]),
      note: z.string().nullable().default(null),
    }),
  ),
});

async function callLLMText(
  prompt: string,
  llmConfig: LLMConfig,
  opts: ProbeLLMOptions,
  logCtx: Record<string, unknown>,
): Promise<string> {
  const model = opts.modelOverride ?? createModel(llmConfig);
  const streamTextOptions: Record<string, unknown> = {
    model,
    prompt,
    maxOutputTokens: Math.max(llmConfig.max_tokens ?? 0, 4096),
  };
  if (!opts.modelOverride && llmConfig.protocol === "anthropic") {
    streamTextOptions.providerOptions = { anthropic: { thinking: { type: "disabled" } } };
  }
  if (opts.signal) streamTextOptions.abortSignal = opts.signal;
  const result = streamText(streamTextOptions as Parameters<typeof streamText>[0]);
  const text = await result.text;
  return (text ?? "").trim();
}

/** 保证每题为选择题且含“我不会”：后处理补齐/兜底 */
function normalizeProbeOptions(raw: string[] | null | undefined): string[] {
  const base = (raw ?? []).map((o) => o.trim()).filter(Boolean);
  // 去除已有的“我不会”变体，避免重复（仅匹配“我不会/还没学过”）
  const without = base.filter((o) => !/我不会|还没学过/.test(o));
  if (without.length !== base.length) {
    logWarn("learning-probe: stripping existing wobuhui option from LLM output", { before: base.length, after: without.length });
  }
  // 取前 3 个有效选项，末项固定为“我不会”
  const head = without.slice(0, 3);
  const hadPlaceholder = head.length < 3;
  // 若不足 3 个，用占位补齐（避免空卷；题目仍可评估）
  while (head.length < 3) head.push(head.length === 0 ? "选项A" : `选项${String.fromCharCode(65 + head.length)}`);
  if (hadPlaceholder) {
    logWarn("learning-probe: padded options with placeholder (insufficient LLM options)", { raw: base, padded: head });
  }
  return [...head.slice(0, 3), WOBUHUI_OPTION];
}

function isWobuhuiAnswer(ans: string | null | undefined): boolean {
  if (!ans) return false;
  return /我不会|还没学过/.test(ans.trim());
}

/** 生成前置诊断问卷（摸底卷）：仅选择题、每题 4 选项末项“我不会”（09 §6.2 改造） */
export async function generateProbeQuestions(
  concepts: string[],
  llmConfig: LLMConfig,
  opts: ProbeLLMOptions = {},
): Promise<{ questions: ProbeQuestion[]; isFallback: boolean }> {
  const trimmed = concepts.map((c) => c.trim()).filter(Boolean);
  if (trimmed.length === 0) return { questions: [], isFallback: false };
  const prompt = `你是学习诊断助手。为以下前置概念各出 1-2 道选择题小测验（整卷最多 ${MAX_PROBE_QUESTIONS} 题），判断用户是否掌握：

- 必须全部为选择题（type 固定为 "choice"），不要出判断题或简答题
- 每题给 4 个选项，最后一个固定为“我不会（还没学过）”，前 3 个为有效选项（生活化、考概念的【定义性特征】，如"90°角的三角形叫什么"，不出计算大题）
- 额外字段 answer：正确答案的选项文本（必须是前 3 个之一，不能是“我不会”）
- 只输出 JSON：{"questions": [{"concept": "...", "type": "choice", "question": "...", "options": ["A","B","C","我不会（还没学过）"], "answer": "A"}]}
- concept 必须从下面列表中选：${trimmed.join("、")}`;

  let text: string;
  try {
    text = await callLLMText(prompt, llmConfig, opts, { concepts: trimmed });
  } catch (err) {
    logWarn("learning-probe: question generation LLM call failed", {
      err: err instanceof Error ? err.message : String(err),
    });
    return { questions: [], isFallback: true };
  }
  const parsedJson = extractJSONObject<unknown>(text);
  const parsed = parsedJson ? RawQuestionsSchema.safeParse(parsedJson) : null;
  if (!parsed?.success) {
    logWarn("learning-probe: question schema validation failed", { responsePreview: text.slice(0, 300) });
    return { questions: [], isFallback: true };
  }
  const allowed = new Set(trimmed);
  // 摸底卷规格仅 choice；非 choice 自动转为 choice（兼容旧录制/LLM 变体），options 缺失时由 normalize 兜底
  const hadNonChoice = parsed.data.questions.some((q) => q.type !== "choice");
  if (hadNonChoice) {
    logWarn("learning-probe: converting non-choice questions to choice (prompt compliance)", { total: parsed.data.questions.length });
  }
  const rawFiltered = parsed.data.questions.map((q) => ({ ...q, type: "choice" as const }));
  const questions: ProbeQuestion[] = rawFiltered
    .filter((q) => allowed.has(q.concept.trim()))
    .slice(0, MAX_PROBE_QUESTIONS)
    .map((q, i) => {
      const opts = normalizeProbeOptions(q.options);
      // answer 必须指向前 3 个之一；若 LLM 给出“我不会”或无效，置 null（由出卷时按首项兜底或不写 data-answer）
      let ans: string | null = (q.answer ?? "").trim() || null;
      if (ans && isWobuhuiAnswer(ans)) {
        logWarn("learning-probe: answer is wobuhui, nulling (never correct)", { concept: q.concept, answer: ans });
        ans = null;
      }
      if (ans) {
        const a: string = ans;
        if (!opts.slice(0, 3).some((o) => o === a || o.includes(a) || a.includes(o))) {
          // 模糊匹配失败则置 null，后续出卷按首项兜底
          logWarn("learning-probe: answer not in options, nulling to fallback A", { concept: q.concept, answer: ans, options: opts });
          ans = null;
        }
      }
      return {
        id: `q${i + 1}`,
        concept: q.concept.trim(),
        type: "choice" as const,
        question: q.question.trim(),
        options: opts,
        answer: ans,
      };
    });
  // 概念非空却一条可用题都没有（LLM 返回空数组/概念全不在请求集）＝出题退化：
  // 空问卷没有诊断价值，按 fallback 处理引导 Agent 聊天内提问，而非谎报"已生成 0 题"
  if (questions.length === 0) {
    logWarn("learning-probe: no usable questions in LLM response", { responsePreview: text.slice(0, 300) });
    return { questions: [], isFallback: true };
  }
  return { questions, isFallback: false };
}

/** 批量判定问卷答案（一次调用逐题判定，规则见文件头） */
export async function assessProbeSubmissions(
  submissions: ProbeSubmission[],
  llmConfig: LLMConfig,
  opts: ProbeLLMOptions = {},
): Promise<{ verdicts: ProbeVerdict[]; isFallback: boolean }> {
  // 字段级防御：调用方（工具层已归一，但本函数是导出 API）传入缺 concept/user_answer
  // 的条目时不得抛 TypeError，静默剔除即可
  const valid = submissions.filter(
    (s) => typeof s.concept === "string" && s.concept.trim().length > 0
      && typeof s.user_answer === "string" && s.user_answer.trim().length > 0,
  );
  if (valid.length === 0) return { verdicts: [], isFallback: false };
  const items = valid
    .map((s) => `概念「${s.concept.trim()}」题目「${s.question?.trim() || "（未提供）"}」用户回答「${s.user_answer.trim()}」`)
    .join("\n");
  const prompt = `你是学习诊断评定员。对下面每条前置概念的作答给出判定 signal 与简短 note：

判定规则（严格遵守）：
- 答对 → signal="mastered"
- 尝试了但答错 → signal="weak"
- 部分正确/含糊 → signal="learning"
- 明确自述"没学过/不知道/没接触过" → signal="learning" 且 note 必须以"自述未学"开头

只输出 JSON：{"verdicts": [{"concept": "...", "signal": "mastered|weak|learning", "note": "..." | null}]}
concept 必须与输入一致，每条输入概念恰好一条判定：

${items}`;

  let text: string;
  try {
    text = await callLLMText(prompt, llmConfig, opts, { count: valid.length });
  } catch (err) {
    logWarn("learning-probe: assessment LLM call failed", {
      err: err instanceof Error ? err.message : String(err),
    });
    return { verdicts: [], isFallback: true };
  }
  const parsedJson = extractJSONObject<unknown>(text);
  const parsed = parsedJson ? RawVerdictsSchema.safeParse(parsedJson) : null;
  if (!parsed?.success) {
    logWarn("learning-probe: verdict schema validation failed", { responsePreview: text.slice(0, 300) });
    return { verdicts: [], isFallback: true };
  }
  const verdicts: ProbeVerdict[] = parsed.data.verdicts
    .filter((v) => valid.some((s) => s.concept.trim() === v.concept.trim()))
    .map((v) => ({ concept: v.concept.trim(), signal: v.signal, note: v.note ?? null }));
  if (verdicts.length === 0) return { verdicts: [], isFallback: true };
  return { verdicts, isFallback: false };
}

// ---------------------------------------------------------------------------
// 摸底卷 HTML 生成（供 probe_concept_mastery 建 page:quiz 测验页）
// ---------------------------------------------------------------------------

export const PROBE_WOBUHUI_OPTION = WOBUHUI_OPTION;

/** 把 ProbeQuestion[] 转为标准测验页 HTML 片段（data-q-id / data-answer / data-concepts） */
export function buildProbeQuizHtml(questions: ProbeQuestion[], opts?: { title?: string }): string {
  const title = opts?.title ?? "前置知识摸底小测";
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  const lines: string[] = [];
  lines.push(`<h1>${esc(title)}</h1>`);
  lines.push(`<p>共 ${questions.length} 题，均为选择题。如不会请选最后一项“我不会（还没学过）”。</p>`);
  const letters = ["A", "B", "C", "D"];
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    const qid = `Q${i + 1}`;
    const optsArr = q.options ?? normalizeProbeOptions(null);
    // answer 映射为字母：若 LLM 给出文本答案，找其在 opts 中的下标→字母；否则默认首项
    let answerLetter: string | null = null;
    if (q.answer) {
      const idx = optsArr.findIndex((o) => o === q.answer || o.includes(q.answer!) || q.answer!.includes(o));
      if (idx >= 0 && idx < 3) answerLetter = letters[idx];
    }
    if (!answerLetter) answerLetter = "A"; // 兜底：首项正确（保证 data-answer 有值，可本地判分）
    const answerAttr = ` data-answer="${esc(answerLetter)}"`;
    lines.push(`<div class="question" data-q-id="${qid}"${answerAttr} data-concepts="${esc(q.concept)}">`);
    lines.push(`  <h3>${qid}. ${esc(q.question)}</h3>`);
    for (let j = 0; j < optsArr.length; j++) {
      const letter = letters[j];
      const opt = esc(optsArr[j]);
      lines.push(`  <label><input type="radio" name="${qid}" value="${letter}"> ${letter}. ${opt}</label><br>`);
    }
    lines.push(`</div>`);
  }
  lines.push(`<button class="submit-btn" onclick="checkAnswers()">提交答案</button>`);
  lines.push(`<button id="evaluate-btn" class="evaluate-btn" style="display:none" onclick="evaluateAnswers()" title="将答案提交给 AI 评估，自动录入错题本并更新知识掌握度">评估并录入错题本</button>`);
  lines.push(`<button class="clear-btn" onclick="clearQuizState()">清除答题记录</button>`);
  return lines.join("\n");
}
