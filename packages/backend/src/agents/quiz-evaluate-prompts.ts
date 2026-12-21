/**
 * quiz-evaluate-prompts.ts — Prompt and input builder for quiz evaluation.
 *
 * Extracted from quiz-evaluate.ts to keep the main file focused on
 * orchestration logic.
 */

import { logWarn } from "../services/logger.js";
import { extractQuizQuestions, formatQuizSummary, formatQuizFallback, type ExtractedQuestion } from "./quiz-extract.js";
import type { ConceptMasteryRecord } from "@knowledge-world/shared";

// ---------------------------------------------------------------------------
// Quiz evaluation prompt
// ---------------------------------------------------------------------------

export const QUIZ_EVALUATE_PROMPT = `你是一个考试评估助手。请根据以下考试内容和学生答案进行评估。

## 输入
- 考试题目摘要: {quiz_html}
  （结构化提取自原始 HTML，包含每题题号、题型、正确答案、知识点、解析和选项）
- 学生答案: {user_answers}
- 知识点上下文: {knowledge_context}
- 已有掌握度记录: {existing_mastery_concepts}

## 输出要求
请返回 JSON，包含以下字段：
1. score: 总分 0-100（整数）
2. summary: 面向学生的自然语言总结（口语化，鼓励为主）
3. correct_ratio: 正确率如 "3/5"
4. question_results: 逐题评价数组，每项包含：
   - question_ref: 题号（如 "Q1"）
   - user_answer: 用户的答案（**必须原样抄录输入中的学生答案，禁止改写、重述、转换格式**）
   - is_correct: 是否正确
   - correct_answer: 正确答案
   - analysis: 逐题解析（面向学生，简单易懂）：选择题必须逐个选项说明为什么对、为什么错，并写出考察知识点；非选择题写出解题关键步骤/思路与易错点，并写出考察知识点
   - concepts: 关联的知识点名称数组
   - partial_score: 部分得分 0-1（完全正确=1，完全错误=0，半对=0.5）
5. weak_points: 薄弱知识点诊断数组，每项包含 concept, description, question_refs
6. strong_points: 掌握较好的知识点数组，每项包含 concept, description, question_refs
7. mastery_concepts: 知识点掌握度更新数组，每项包含：
   - concept: 知识点名称（细粒度，如"分子定义"、"通分"）
   - status: "mastered" | "learning" | "weak"
   - note: 补充说明（可为 null）
   - last_assessed_at: ISO 8601 时间戳
   - source_exam_node: 来源考试节点 ID
8. mastery_text: mastery 自然语言描述（基于 concepts 数组生成，面向学生）

## 评分要点
- 逐题评价，不能只给分数
- 每道错题必须推测用户哪个概念没掌握
- 部分得分：半对=0.5，思路对但计算错=0.3-0.7
- mastery_concepts: 基于已有记录和本次考试结果综合判定 status
  - 已有记录中 status=mastered 的概念，本次做错 → 改为 weak
  - 已有记录中 status=weak 的概念，本次做对 → 可能升级为 learning/mastered
  - 新概念：本次首次出现
- mastery_text: 根据 mastery_concepts 生成自然语言描述，如"掌握了分子定义和分母定义，但在通分和比较大小上需要练习"

## user_answer 逐字抄录规则（最高优先级）
question_results[].user_answer 必须**逐字抄录**输入的学生答案，禁止任何改写：
- 单选题（radio）答案如 "B"、"C" → 原样输出 "B"、"C"，不要写成 "选项B" 或 "B. xxx"
- 多选题（checkbox）答案如 ["A","C"] → 原样输出 ["A","C"]
- 填空题（text）答案如 "0.25"、"2" → 原样输出 "0.25"、"2"，禁止转换成分数 "1/4" 或加单位
- 简答题（textarea）答案 → 原样输出学生原文，禁止概括或缩写
`;

// ---------------------------------------------------------------------------
// Build evaluation input
// ---------------------------------------------------------------------------

export interface QuizEvaluateInput {
  quiz_html: string;
  user_answers: Record<string, string | string[]>;
  knowledge_context: {
    node_id: string;
    node_label: string;
    mastery_description: string;
    parent_label?: string;
    children_labels?: string[];
    existing_concepts?: ConceptMasteryRecord[];
  };
}

export function buildQuizEvaluateInput(
  quizHtml: string,
  userAnswers: Record<string, string | string[]>,
  knowledgeContext: QuizEvaluateInput["knowledge_context"],
): string {
  // Extract structured question data instead of truncating raw HTML.
  // The old quizHtml.slice(0, 8000) was broken: when <head> CSS/JS exceeded 8000 chars,
  // the LLM never saw any question content.
  const questions = extractQuizQuestions(quizHtml);
  let quizContent: string;
  if (questions.length > 0) {
    quizContent = formatQuizSummary(questions);
  } else {
    // Fallback: extract body-only text (strips <head> boilerplate)
    quizContent = formatQuizFallback(quizHtml);
    logWarn("quiz-evaluate: extractQuizQuestions found 0 questions, using body-only fallback", {
      htmlLength: quizHtml.length,
      bodyLength: quizContent.length,
    });
  }

  return QUIZ_EVALUATE_PROMPT
    .replace("{quiz_html}", quizContent)
    .replace("{user_answers}", JSON.stringify(userAnswers, null, 2))
    .replace("{knowledge_context}", JSON.stringify(knowledgeContext, null, 2))
    .replace("{existing_mastery_concepts}", JSON.stringify(knowledgeContext.existing_concepts ?? [], null, 2));
}
