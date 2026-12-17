import { z } from "zod";

// --- Quiz evaluation schemas (SC-3) ---
// Per §8a.4 of 考试数据格式详细设计.md

/** Single question evaluation result */
export const QuestionResultSchema = z.object({
  /** Question ID matching data-q-id in HTML (e.g. "Q1") */
  question_ref: z.string(),
  /** User's submitted answer — string for single-choice/fill/essay, string[] for multi-choice */
  user_answer: z.union([z.string(), z.array(z.string())]),
  /** Whether the answer is correct */
  is_correct: z.boolean(),
  /** Correct answer — string for single-answer, string[] for multi-answer */
  correct_answer: z.union([z.string(), z.array(z.string())]),
  /** Per-question analysis, student-facing */
  analysis: z.string(),
  /** Knowledge concepts associated with this question */
  concepts: z.array(z.string()),
  /** Partial score 0-1: fully correct=1, fully wrong=0, partially correct=0.3-0.7 */
  partial_score: z.number().min(0).max(1),
  /** Cumulative correct count for this question across submissions */
  correct_count: z.number().default(0),
  /** Cumulative wrong count for this question across submissions */
  wrong_count: z.number().default(0),
  /** 最近 5 次作答的正误滚动窗口（true=对，false=错，最新在后；空=无历史）。
   *  v2.3 兼容扩展（带默认值，旧考试文件无此字段自动补 []，不触发数据迁移）。
   *  每次提交时由 quiz-evaluate 作答 merge 处追加：[...prev, is_correct].slice(-5)。
   *  该字段替代累计计数抑制作为派生信号源（近五次成绩覆盖"一次答对掩盖反复错"）。 */
  recent_results: z.array(z.boolean()).max(5).default([]),
});

export type QuestionResult = z.infer<typeof QuestionResultSchema>;

/** Knowledge-point-level diagnosis */
export const KnowledgePointDiagnosisSchema = z.object({
  /** Concept name (e.g. "分数通分") */
  concept: z.string(),
  /** Diagnosis description */
  description: z.string(),
  /** Associated question IDs */
  question_refs: z.array(z.string()),
});

export type KnowledgePointDiagnosis = z.infer<typeof KnowledgePointDiagnosisSchema>;

/** Quiz evaluation result data (nested inside QuizEvaluationFileSchema) */
export const QuizEvaluationDataSchema = z.object({
  /** Total score 0-100 */
  score: z.number().min(0).max(100),
  /** Correct ratio string like "3/5" */
  correct_ratio: z.string(),
  /** Natural language summary, student-facing */
  summary: z.string(),
  /** Per-question results (both correct and wrong) */
  question_results: z.array(QuestionResultSchema),
  /** Weak knowledge points diagnosed from wrong answers */
  weak_points: z.array(KnowledgePointDiagnosisSchema),
  /** Strong knowledge points diagnosed from correct answers */
  strong_points: z.array(KnowledgePointDiagnosisSchema),
});

export type QuizEvaluationData = z.infer<typeof QuizEvaluationDataSchema>;

/** Quiz evaluation file schema (stored as quiz-evaluation.json in exam node directory) */
export const QuizEvaluationFileSchema = z.object({
  /** Data format version, currently 1 */
  _version: z.number().default(1),
  /** Parent knowledge node ID (the knowledge this exam belongs to) */
  parent_node_id: z.string(),
  /** Exam page HTML file name */
  html_file: z.string(),
  /** Evaluation result */
  evaluation: QuizEvaluationDataSchema,
  /** User's submitted original answers (retained for record) */
  submitted_answers: z.record(z.string(), z.union([z.string(), z.array(z.string())])),
  /** Submission time (latest) — ISO 8601 */
  taken_at: z.string().datetime(),
  /** Number of times this exam has been submitted (increments on re-submission) */
  attempt_count: z.number().default(1),
});

export type QuizEvaluationFile = z.infer<typeof QuizEvaluationFileSchema>;
