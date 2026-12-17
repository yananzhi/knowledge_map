import { z } from "zod";

// --- Wrong-book schemas (SC-4) ---
// Per §8a.5 of 考试数据格式详细设计.md

/** Single wrong-answer record */
export const WrongRecordSchema = z.object({
  /** Source exam node ID */
  exam_node_id: z.string(),
  /** Question ID matching data-q-id in HTML */
  question_ref: z.string(),
  /** User's submitted wrong answer */
  user_answer: z.union([z.string(), z.array(z.string())]),
  /** Correct answer */
  correct_answer: z.union([z.string(), z.array(z.string())]),
  /** Analysis of why the answer is wrong */
  analysis: z.string(),
  /** Time when the wrong answer was submitted — ISO 8601 */
  wrong_at: z.string().datetime(),
  /** Question stem text (题干), extracted from exam HTML at write time. Empty for legacy records. */
  question_text: z.string().optional().default(""),
  /** Option labels for choice questions (e.g. ["A. 2/5", "B. 5/6"]). Empty for text/textarea and legacy records. */
  options: z.array(z.string()).optional().default([]),
});

export type WrongRecord = z.infer<typeof WrongRecordSchema>;

/** A wrong-book entry aggregated by concept */
export const WrongBookEntrySchema = z.object({
  /** Unique entry ID */
  entry_id: z.string(),
  /** Knowledge branch self-classification (e.g. "几何", "代数", "分数") */
  concept_category: z.string(),
  /** Weak concept name (aggregation key) */
  concept: z.string(),
  /** Wrong answer records for this concept */
  wrong_records: z.array(WrongRecordSchema),
  /** Cumulative wrong count for this concept */
  wrong_count: z.number(),
  /** First time this concept was answered wrong — ISO 8601 */
  first_wrong_at: z.string().datetime(),
  /** Most recent time this concept was answered wrong — ISO 8601 */
  last_wrong_at: z.string().datetime(),
  /** Most recent review time — ISO 8601, null if never reviewed */
  last_reviewed_at: z.string().datetime().nullable(),
  /** Status: active = still weak, cleared = graduated (correct ≥3 times across exams) */
  status: z.enum(["active", "cleared"]),
  /** Source exam node IDs (informational only, not used for graduation lookup) */
  source_exam_nodes: z.array(z.string()),
});

export type WrongBookEntry = z.infer<typeof WrongBookEntrySchema>;

/** Wrong-book file schema (stored as wrongbook.json in wrongbook node directory) */
export const WrongBookFileSchema = z.object({
  /** Data format version, currently 1 */
  _version: z.number().default(1),
  /** Parent knowledge node ID this wrongbook belongs to */
  parent_node_id: z.string(),
  /** Wrong-book entries aggregated by concept */
  entries: z.array(WrongBookEntrySchema),
});

export type WrongBookFile = z.infer<typeof WrongBookFileSchema>;
