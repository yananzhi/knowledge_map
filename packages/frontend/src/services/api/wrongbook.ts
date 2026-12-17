import type { Transport } from "../transport.js";
import { defaultTransport } from "./transport.js";

// ---------------------------------------------------------------------------
// Wrongbook
// ---------------------------------------------------------------------------

/** API response entry type with dynamically computed correct_count */
export interface WrongBookEntryWithCorrectCount {
  entry_id: string;
  concept_category: string;
  concept: string;
  wrong_records: Array<{
    exam_node_id: string;
    question_ref: string;
    user_answer: string | string[];
    correct_answer: string | string[];
    analysis: string;
    wrong_at: string;
    question_text?: string;
    options?: string[];
  }>;
  wrong_count: number;
  first_wrong_at: string;
  last_wrong_at: string;
  last_reviewed_at: string | null;
  status: "active" | "cleared";
  source_exam_nodes: string[];
  /** Concept-level cumulative correct count (computed at API time, not persisted) */
  correct_count: number;
}

export interface WrongBookFileWithCorrectCount {
  _version: number;
  parent_node_id: string;
  entries: WrongBookEntryWithCorrectCount[];
  wrongbook_node_id?: string;
}

export async function apiGetWrongbook(
  userId: string,
  nodeId: string,
  transport: Transport = defaultTransport(),
): Promise<WrongBookFileWithCorrectCount> {
  return transport.request("wrongbook:read", {
    _url: `/api/wrongbook/${userId}/${nodeId}`,
    userId,
    nodeId,
  }) as Promise<WrongBookFileWithCorrectCount>;
}
