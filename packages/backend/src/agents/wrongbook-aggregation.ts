/**
 * wrongbook-aggregation.ts — Wrongbook aggregation logic for quiz evaluation.
 *
 * Extracted from quiz-evaluate.ts. Contains pure data aggregation functions
 * for wrongbook management: aggregation, node creation, graduation, mastery
 * merging, and concept counting.
 */

import {
  CURRENT_DATA_VERSION,
  type QuizEvaluationData,
  type WrongBookFile,
  type WrongBookEntry,
  type WrongRecord,
  type ConceptMasteryRecord,
  type KnowledgeNode,
  type MapRoot,
} from "@knowledge-world/shared";
import { MapService } from "../services/map-service.js";
import { logWarn } from "../services/logger.js";
import type { ExtractedQuestion } from "./quiz-extract.js";

// ---------------------------------------------------------------------------
// Aggregate wrong answers into wrongbook
// ---------------------------------------------------------------------------

/** Aggregate wrong answers from a quiz evaluation into the wrongbook.
 *  Finds or creates the wrongbook node, merges wrong records by concept,
 *  checks graduation, and writes the updated wrongbook.json.
 *  The entire read-modify-write sequence runs under withWriteLock to
 *  prevent TOCTOU races and lost updates from concurrent calls.
 *  Returns the list of node IDs that were updated. */
export async function aggregateWrongbook(
  userId: string,
  examNodeId: string,
  parentNodeId: string,
  evaluationData: QuizEvaluationData,
  knowledgeNodeLabel: string,
  now: string,
  mapService: MapService,
  extractedQuestions: ExtractedQuestion[] = [],
): Promise<string[]> {
  return mapService.withWriteLock(userId, async () => {
    // 1. Extract wrong questions
    const wrongQuestions = evaluationData.question_results.filter((qr) => !qr.is_correct);
    if (wrongQuestions.length === 0) return [];

    // 1b. Build question-ref → ExtractedQuestion map for enriching wrong records
    const questionMap = new Map(extractedQuestions.map((q) => [q.question_ref, q]));

    // 2. Find or create the wrongbook node
    let wrongbookNodeId = await mapService.findWrongbookChild(userId, parentNodeId);
    let mountParentId = parentNodeId;

    if (wrongbookNodeId) {
      // Wrongbook already exists at an ancestor — read its actual mount parent
      const wrongbookNode = await mapService.readNode(userId, wrongbookNodeId);
      mountParentId = wrongbookNode.parent ?? parentNodeId;
    } else {
      mountParentId = await mapService.findMountTarget(userId, parentNodeId);
      wrongbookNodeId = await createWrongbookNodeUnderLock(userId, mountParentId, mapService);
    }

    // 3. Read existing wrongbook data (or initialize empty)
    let wrongbookData: WrongBookFile = await mapService.readWrongbook(userId, wrongbookNodeId) ?? {
      _version: 1,
      parent_node_id: mountParentId,
      entries: [],
    };

    // 4. Process each wrong question — each question may reference multiple concepts
    for (const wq of wrongQuestions) {
      // P2-10: warn when a wrong question has no concepts (silently discarded otherwise)
      if (wq.concepts.length === 0) {
        logWarn("aggregateWrongbook: wrong question has empty concepts — no tracking possible", {
          userId, examNodeId, question_ref: wq.question_ref,
        });
        continue;
      }

      const wrongRecord: WrongRecord = {
        exam_node_id: examNodeId,
        question_ref: wq.question_ref,
        user_answer: wq.user_answer,
        correct_answer: wq.correct_answer,
        analysis: wq.analysis,
        wrong_at: now,
        question_text: questionMap.get(wq.question_ref)?.question_text ?? "",
        options: questionMap.get(wq.question_ref)?.options ?? [],
      };

      // P2-9: deduplicate concepts to prevent double counting
      for (const concept of [...new Set(wq.concepts)]) {
        const existingEntry = wrongbookData.entries.find((e) => e.concept === concept);

        if (existingEntry) {
          // Append to existing entry
          existingEntry.wrong_records.push(wrongRecord);
          existingEntry.wrong_count += 1;
          existingEntry.last_wrong_at = now;
          if (!existingEntry.source_exam_nodes.includes(examNodeId)) {
            existingEntry.source_exam_nodes.push(examNodeId);
          }
          // Re-check graduation since a new wrong answer resets progress
          existingEntry.status = "active";
        } else {
          // P3-14: generate entry_id using max existing + 1 to avoid duplicates
          // even when entries have been cleared/removed
          const maxNum = wrongbookData.entries.reduce((max, e) => {
            const m = e.entry_id.match(/^wq-(\d+)$/);
            return m ? Math.max(max, parseInt(m[1], 10)) : max;
          }, 0);

          // Create new entry
          // Phase 1 placeholder: concept_category = knowledgeNodeLabel (P3-15).
          // Phase 2 will implement real classification inference.
          const newEntry: WrongBookEntry = {
            entry_id: `wq-${maxNum + 1}`,
            concept_category: knowledgeNodeLabel,
            concept,
            wrong_records: [wrongRecord],
            wrong_count: 1,
            first_wrong_at: now,
            last_wrong_at: now,
            last_reviewed_at: null,
            status: "active",
            source_exam_nodes: [examNodeId],
          };
          wrongbookData.entries.push(newEntry);
        }
      }
    }

    // 5. Determine graduation for all entries — read fullMap once (P3-13)
    const fullMap = await mapService.readFullMap(userId);
    for (const entry of wrongbookData.entries) {
      if (entry.status === "cleared") continue; // Already graduated, skip
      await determineGraduation(userId, entry, mountParentId, mapService, fullMap);
    }

    // 6. Write updated wrongbook
    await mapService.writeWrongbook(userId, wrongbookNodeId, wrongbookData);

    return [wrongbookNodeId];
  });
}

// ---------------------------------------------------------------------------
// Wrongbook node creation
// ---------------------------------------------------------------------------

/** Create a wrongbook node without acquiring its own write lock.
 *  This is the lock-free internals of createWrongbookNode, meant to be
 *  called only when the caller already holds withWriteLock. */
async function createWrongbookNodeUnderLock(
  userId: string,
  parentNodeId: string,
  mapService: MapService,
): Promise<string> {
  const parent = await mapService.readNode(userId, parentNodeId);

  // Build candidate suffix list: -wrongbook, -wb-alt, -wb-alt-b, -wb-alt-c, ... (-wb-alt-z)
  const suffixes: string[] = ["-wrongbook", "-wb-alt"];
  for (let i = 1; i < 26; i++) {
    suffixes.push(`-wb-alt-${String.fromCharCode(97 + i)}`);
  }

  let wrongbookId = "";
  for (const suffix of suffixes) {
    const candidateId = `${parentNodeId}${suffix}`;
    try {
      const existing = await mapService.readNode(userId, candidateId);
      // If an existing page:wrongbook is already here, return its ID (idempotent)
      if (existing.node_type === "page:wrongbook" && existing.parent === parentNodeId) {
        return candidateId;
      }
      // Candidate occupied by a non-wrongbook node — try next suffix
    } catch {
      // Node doesn't exist — candidate is available
      wrongbookId = candidateId;
      break;
    }
  }

  if (!wrongbookId) {
    throw new Error(
      `createWrongbookNodeUnderLock: all candidate IDs under "${parentNodeId}" are occupied ` +
      `(tried ${suffixes.length} suffixes)`
    );
  }

  const wrongbookNode: KnowledgeNode = {
    id: wrongbookId,
    label: `${parent.label}错题本`,
    parent: parentNodeId,
    status: "unvisited",
    children: [],
    node_type: "page:wrongbook",
    html_files: [],
    tags: [],
    relations: [],
    level: "general",
    guidance: null,
    primary_html_file: null,
    link_target: null,
    _version: CURRENT_DATA_VERSION,
  };

  await mapService.addNode(userId, parentNodeId, wrongbookNode);

  // Initialize empty wrongbook.json
  await mapService.writeWrongbook(userId, wrongbookId, {
    _version: 1,
    parent_node_id: parentNodeId,
    entries: [],
  });

  return wrongbookId;
}

// ---------------------------------------------------------------------------
// Exam node collection & concept counting
// ---------------------------------------------------------------------------

/** Collect all descendant exam node IDs of a given parent node.
 *  Traverses the fullMap tree recursively. */
export function collectDescendantExamNodes(
  mountParentNodeId: string,
  nodes: Record<string, KnowledgeNode & { has_html: boolean; html_file?: string; html_files: string[] }>,
): string[] {
  const examNodeIds: string[] = [];
  const collectExams = (nodeId: string) => {
    const node = nodes[nodeId];
    if (!node) return;
    if (node.node_type === "page:quiz" || node.node_type === "page:exercise") {
      examNodeIds.push(nodeId);
    }
    for (const childId of node.children) {
      collectExams(childId);
    }
  };
  collectExams(mountParentNodeId);
  return examNodeIds;
}

/** Compute the total correct_count for a concept across descendant exam nodes.
 *  Sums QuestionResult.correct_count for all questions whose concepts[] includes
 *  the given concept name.
 *  Accepts fullMap from the caller to avoid O(N) redundant readFullMap calls (P3-13). */
export async function computeConceptCorrectCount(
  userId: string,
  concept: string,
  mountParentNodeId: string,
  mapService: MapService,
  fullMap: MapRoot & { nodes: Record<string, KnowledgeNode & { has_html: boolean; html_file?: string; html_files: string[] }> },
): Promise<number> {
  const nodes = fullMap.nodes;
  const examNodeIds = collectDescendantExamNodes(mountParentNodeId, nodes);

  let totalCorrectCount = 0;
  for (const examId of examNodeIds) {
    const evalData = await mapService.readQuizEvaluation(userId, examId);
    if (!evalData) continue;
    for (const qr of evalData.evaluation.question_results) {
      if (qr.concepts.includes(concept)) {
        totalCorrectCount += qr.correct_count;
      }
    }
  }

  return totalCorrectCount;
}

// ---------------------------------------------------------------------------
// Graduation & mastery
// ---------------------------------------------------------------------------

/** Check if a wrongbook entry can graduate (status → cleared).
 *  Per §7.7: traverse all descendant exam nodes of the mount parent,
 *  sum correct_count for questions referencing this concept, if >= 3 → cleared.
 *  Accepts fullMap from the caller to avoid O(N) redundant readFullMap calls (P3-13). */
export async function determineGraduation(
  userId: string,
  entry: WrongBookEntry,
  mountParentNodeId: string,
  mapService: MapService,
  fullMap: MapRoot & { nodes: Record<string, KnowledgeNode & { has_html: boolean; html_file?: string; html_files: string[] }> },
): Promise<boolean> {
  const totalCorrectCount = await computeConceptCorrectCount(
    userId, entry.concept, mountParentNodeId, mapService, fullMap,
  );

  if (totalCorrectCount >= 3) {
    entry.status = "cleared";
    return true;
  }

  return false;
}

/** Merge existing concept records with new ones from LLM evaluation */
export function mergeMasteryConcepts(
  existing: ConceptMasteryRecord[],
  updated: ConceptMasteryRecord[],
): ConceptMasteryRecord[] {
  const result = new Map<string, ConceptMasteryRecord>();

  // Start with existing records
  for (const c of existing) {
    result.set(c.concept, c);
  }

  // Override with new records (LLM re-evaluates all concepts it sees)
  for (const c of updated) {
    result.set(c.concept, c);
  }

  return [...result.values()];
}
