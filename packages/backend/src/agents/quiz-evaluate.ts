import fse from "fs-extra";
import path from "node:path";
import { streamText } from "ai";
import {
  QuizEvaluationFileSchema,
  MasteryV3Schema,
  type QuizEvaluationFile,
  type QuizEvaluationData,
  type KnowledgeNode,
  type QuestionResult,
  type KnowledgePointDiagnosis,
  type ConceptMasteryRecord,
  type MasteryV3,
} from "@knowledge-world/shared";
import { MapService } from "../services/map-service.js";
import { createModel } from "../services/llm/llm.js";
import { logError, logWarn } from "../services/logger.js";
import { LlmRawLogService } from "../services/llm/llm-raw-log-service.js";
import { DEFAULT_MAX_OUTPUT_TOKENS } from "../services/chat-service.js";
import { extractJSONObject } from "./llm-text-utils.js";
import { extractQuizQuestions, type ExtractedQuestion } from "./quiz-extract.js";
import {
  QUIZ_EVALUATE_PROMPT,
  buildQuizEvaluateInput,
  type QuizEvaluateInput,
} from "./quiz-evaluate-prompts.js";
import {
  aggregateWrongbook,
  computeConceptCorrectCount,
  determineGraduation,
  mergeMasteryConcepts,
} from "./wrongbook-aggregation.js";

// Re-export symbols that external consumers import from this module
export { QUIZ_EVALUATE_PROMPT, buildQuizEvaluateInput, type QuizEvaluateInput } from "./quiz-evaluate-prompts.js";
export { aggregateWrongbook, computeConceptCorrectCount, determineGraduation, mergeMasteryConcepts } from "./wrongbook-aggregation.js";

// ---------------------------------------------------------------------------
// Execute quiz evaluation
// ---------------------------------------------------------------------------

export interface QuizEvaluationParams {
  userId: string;
  nodeId: string;
  htmlFile: string;
  userAnswers: Record<string, string | string[]>;
  llmConfig: Record<string, unknown>;
  /** Model override for the evaluation LLM call.
   *  When provided, takes precedence over llmConfig.
   *  In mock/test mode, this is a mock model; in production, pass undefined
   *  to use llmConfig (the user's configured LLM). */
  modelOverride?: unknown;
  /** Optional raw log params — when provided, LLM call is logged */
  rawLog?: {
    dataDir: string;
    sessionId: string;
    sessionTitle: string | null | undefined;
    traceId?: string;
  };
}

interface QuizEvaluationLLMOutput {
  score: number;
  summary: string;
  correct_ratio: string;
  question_results: QuestionResult[];
  weak_points: KnowledgePointDiagnosis[];
  strong_points: KnowledgePointDiagnosis[];
  mastery_concepts: ConceptMasteryRecord[];
  mastery_text: string;
}

export async function executeQuizEvaluation(
  params: QuizEvaluationParams,
  mapService: MapService,
): Promise<{ display: string; updated_nodes: string[] }> {
  const { userId, nodeId, htmlFile, userAnswers, llmConfig, modelOverride } = params;

  // 1. Read the exam HTML
  const nodeDir = mapService.nodeDir(userId, nodeId);
  const htmlPath = path.join(nodeDir, htmlFile);
  let quizHtml: string;
  try {
    quizHtml = await fse.readFile(htmlPath, "utf-8");
  } catch (err) {
    logError("quiz-evaluate: failed to read exam HTML", {
      userId, nodeId, htmlFile,
      err: err instanceof Error ? err.message : String(err),
    });
    return { display: "无法读取考试页面，请确认页面文件存在", updated_nodes: [] };
  }

  // 2. Read parent node mastery for existing concepts
  const examNode = await mapService.readNode(userId, nodeId);
  const parentNodeId = examNode.parent;
  let existingMastery: MasteryV3 = MasteryV3Schema.parse({});
  let parentLabel: string | undefined;
  if (parentNodeId) {
    try {
      const parentNode = await mapService.readNode(userId, parentNodeId);
      existingMastery = MasteryV3Schema.parse({
        mastery: parentNode.mastery,
        quiz_count: (parentNode as any).quiz_count,
        last_quiz_at: (parentNode as any).last_quiz_at,
        concepts: (parentNode as any).concepts ?? [],
        _version: (parentNode as any)._version,
      });
      parentLabel = parentNode.label;
    } catch {
      logWarn("quiz-evaluate: failed to read parent mastery", { userId, parentNodeId });
    }
  }

  // 3. Build knowledge context
  const knowledgeContext: QuizEvaluateInput["knowledge_context"] = {
    node_id: parentNodeId ?? nodeId,
    node_label: examNode.label,
    mastery_description: existingMastery.mastery ?? "",
    parent_label: parentLabel,
    existing_concepts: existingMastery.concepts,
  };

  // 4. Call LLM for evaluation
  const prompt = buildQuizEvaluateInput(quizHtml, userAnswers, knowledgeContext);

  const model = modelOverride
    ? modelOverride as any
    : createModel(llmConfig as any);

  // Determine protocol for provider-specific options.
  // When using modelOverride (mock), we skip providerOptions since mocks ignore them.
  const protocol = (llmConfig as any)?.protocol as string | undefined;

  logWarn("quiz-evaluate: sending prompt to LLM", {
    userId,
    nodeId,
    promptLength: prompt.length,
    promptPreview: prompt.slice(0, 2000),
    htmlLength: quizHtml.length,
    htmlTruncated: quizHtml.length > 8000,
    userAnswers,
    modelType: modelOverride ? "modelOverride" : "llmConfig",
    protocol,
  });

  let llmResponseText: string;
  const llmStartTime = Date.now();
  try {
    // Use streamText instead of generateText — some LLM proxies (e.g. huolilink)
    // don't properly support the non-streaming Anthropic messages endpoint,
    // but streaming works universally.
    //
    // Use the user's configured max_tokens (or default) — reasoning models need
    // enough budget for both thinking and text output. Hardcoded values like 8192
    // are insufficient: GLM-5.2 thinking can consume all 8192 tokens, leaving
    // the text block empty (stop_reason: "max_tokens") and causing evaluation failure.
    const effectiveMaxOutputTokens = (llmConfig as any).max_tokens || DEFAULT_MAX_OUTPUT_TOKENS;

    const streamTextOptions: Record<string, unknown> = {
      model,
      prompt,
      maxOutputTokens: effectiveMaxOutputTokens,
    };

    if (!modelOverride && protocol === "anthropic") {
      streamTextOptions.providerOptions = {
        anthropic: { thinking: { type: "disabled" } },
      };
    }

    const result = streamText(streamTextOptions as Parameters<typeof streamText>[0]);

    // Collect full text from the stream
    llmResponseText = (await result.text)?.trim() ?? "";

    // Write raw log for quiz evaluation
    if (params.rawLog) {
      try {
        const rawLogService = new LlmRawLogService(params.rawLog.dataDir);
        await rawLogService.appendLog(userId, params.rawLog.sessionId, params.rawLog.sessionTitle ?? null, {
          traceId: params.rawLog.traceId ?? "no-trace",
          sessionId: params.rawLog.sessionId,
          callType: "QUIZ_EVALUATION",
          request: {
            protocol: (llmConfig as any)?.protocol ?? "unknown",
            model: (llmConfig as any)?.model ?? "unknown",
            baseUrl: (llmConfig as any)?.base_url ?? "unknown",
            messages: [{ role: "user", content: prompt.slice(0, 500) + (prompt.length > 500 ? `... (truncated, total ${prompt.length} chars)` : "") }],
            maxOutputTokens: effectiveMaxOutputTokens,
          },
          response: {
            // finishReason from streamText is a Promise<string> — must await it
            finishReason: String(await (result as any).finishReason ?? "unknown"),
            text: llmResponseText,
            toolCalls: [],
            usage: (result as any).usage ? {
              inputTokens: (result as any).usage.inputTokens?.total,
              outputTokens: (result as any).usage.outputTokens?.total,
              totalTokens: (result as any).usage.totalTokens,
            } : undefined,
            durationMs: Date.now() - llmStartTime,
          },
        });
      } catch (err) {
        logWarn("quiz-evaluate: raw log write failed (non-critical)", { userId, nodeId, err: err instanceof Error ? err.message : String(err) });
      }
    }

    logWarn("quiz-evaluate: LLM response received", {
      userId,
      nodeId,
      responseLength: llmResponseText.length,
      responsePreview: llmResponseText.slice(0, 2000),
      // finishReason from streamText is a Promise<string> — must await it
      finishReason: await (result as any).finishReason ?? (result as any).finish_reason,
      usage: await (result as any).usage,
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    logError("quiz-evaluate: LLM call failed", {
      userId, nodeId,
      err: errMsg,
    });
    return {
      display: `⚠️ 考试评估失败：LLM 调用出错（${errMsg}）。请稍后重试。`,
      updated_nodes: [],
    };
  }

  // Extract JSON from the LLM response using robust extraction:
  // 1. Strip markdown code fences (```json ... ```) that LLMs commonly add
  // 2. Try JSON.parse on the cleaned text (fast path)
  // 3. Fall back to brace-counting extraction for text with surrounding prose
  const llmOutput = extractJSONObject<QuizEvaluationLLMOutput>(llmResponseText);
  if (!llmOutput) {
    logWarn("quiz-evaluate: no valid JSON found in LLM response", {
      userId, nodeId,
      responseText: llmResponseText.slice(0, 500),
    });
    return {
      display: `⚠️ 考试评估失败：LLM 未返回有效的评估结果。请稍后重试。\n\nLLM 回复预览：${llmResponseText.slice(0, 200)}`,
      updated_nodes: [],
    };
  }

  // 4.5 Post-LLM verification: cross-check is_correct against answer keys
  // The LLM may compute the correct answer itself instead of using the provided
  // answer key from the HTML (e.g. it solves the math problem and decides the
  // user's answer is "correct" even though it differs from the answer key).
  // For questions with an answer_key in the HTML, we deterministically verify
  // is_correct by comparing user_answer against the answer key.
  const extractedQuestions = extractQuizQuestions(quizHtml);
  const answerKeyByRef = new Map<string, ExtractedQuestion>();
  for (const q of extractedQuestions) {
    if (q.answer_key !== null) {
      answerKeyByRef.set(q.question_ref, q);
    }
  }

  if (answerKeyByRef.size > 0) {
    let corrections = 0;
    for (const qr of llmOutput.question_results) {
      const extracted = answerKeyByRef.get(qr.question_ref);
      if (!extracted) continue;

      const actualIsCorrect = checkAnswerAgainstKey(
        qr.user_answer,
        extracted.answer_key!,
        extracted.question_type,
      );

      if (qr.is_correct !== actualIsCorrect) {
        logWarn("quiz-evaluate: correcting LLM is_correct", {
          userId,
          nodeId,
          question_ref: qr.question_ref,
          llm_is_correct: qr.is_correct,
          corrected_is_correct: actualIsCorrect,
          user_answer: qr.user_answer,
          answer_key: extracted.answer_key,
          question_type: extracted.question_type,
        });
        qr.is_correct = actualIsCorrect;
        // Also correct correct_answer to match the answer key
        qr.correct_answer = extracted.answer_key!;
        // Correct partial_score to match the deterministic result
        qr.partial_score = actualIsCorrect ? 1 : 0;
        corrections++;
      }
    }
    if (corrections > 0) {
      logWarn("quiz-evaluate: corrected is_correct for questions", {
        userId, nodeId, corrections,
      });
    }
  }

  // 5. Build quiz-evaluation.json data
  const now = new Date().toISOString();
  const evaluationData: QuizEvaluationData = {
    score: llmOutput.score,
    correct_ratio: llmOutput.correct_ratio,
    summary: llmOutput.summary,
    question_results: llmOutput.question_results,
    weak_points: llmOutput.weak_points,
    strong_points: llmOutput.strong_points,
  };

  // 6. Merge with existing quiz-evaluation.json (accumulate counts)
  let existingEval = await mapService.readQuizEvaluation(userId, nodeId);
  let attemptCount = 1;
  if (existingEval) {
    attemptCount = existingEval.attempt_count + 1;
    // Accumulate correct_count/wrong_count, overwrite latest fields
    const existingResultsByRef = new Map(
      existingEval.evaluation.question_results.map((qr) => [qr.question_ref, qr])
    );
    for (const qr of evaluationData.question_results) {
      const existing = existingResultsByRef.get(qr.question_ref);
      if (existing) {
        qr.correct_count = existing.correct_count + (qr.is_correct ? 1 : 0);
        qr.wrong_count = existing.wrong_count + (qr.is_correct ? 0 : 1);
      } else {
        qr.correct_count = qr.is_correct ? 1 : 0;
        qr.wrong_count = qr.is_correct ? 0 : 1;
      }
    }
  } else {
    // First submission: set initial counts
    for (const qr of evaluationData.question_results) {
      qr.correct_count = qr.is_correct ? 1 : 0;
      qr.wrong_count = qr.is_correct ? 0 : 1;
    }
  }

  const evalFile: QuizEvaluationFile = {
    _version: 1,
    parent_node_id: parentNodeId ?? nodeId,
    html_file: htmlFile,
    evaluation: evaluationData,
    submitted_answers: userAnswers,
    taken_at: now,
    attempt_count: attemptCount,
  };

  // Validate before writing
  const parsed = QuizEvaluationFileSchema.safeParse(evalFile);
  if (!parsed.success) {
    logWarn("quiz-evaluate: evaluation data failed validation", {
      userId, nodeId,
      issues: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
    });
    // Abort downstream: do not write corrupted data to mastery or wrongbook
    const display = formatEvaluationDisplay(llmOutput) +
      `\n\n⚠️ 数据校验失败，评估结果未保存。请重新提交答案。`;
    return { display, updated_nodes: [] };
  }

  // Evaluation file, parent mastery and wrongbook aggregation share one
  // exclusive critical section; evaluation + parent mastery are also written
  // in one journal transaction (domain mode).
  const wrongbookUpdatedNodes: string[] = [];
  await mapService.withWriteLock(userId, async () => {
  let parentUpdate: { nodeId: string; node: KnowledgeNode } | undefined;
  if (parentNodeId) {
    try {
      const parentNode = await mapService.readNode(userId, parentNodeId);
      const newQuizCount = ((parentNode as any).quiz_count ?? 0) + 1;
      const mergedConcepts = mergeMasteryConcepts(
        (parentNode as any).concepts ?? [],
        llmOutput.mastery_concepts,
      );

      // Update the parent node with new mastery data
      const updatedNode = {
        ...parentNode,
        mastery: llmOutput.mastery_text,
        last_review: now,
      } as any;
      updatedNode.quiz_count = newQuizCount;
      updatedNode.last_quiz_at = now;
      updatedNode.concepts = mergedConcepts;
      parentUpdate = { nodeId: parentNodeId, node: updatedNode };
    } catch (err) {
      logWarn("quiz-evaluate: failed to prepare parent mastery", {
        userId, parentNodeId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
  await mapService.writeQuizEvaluation(userId, nodeId, parsed.data, parentUpdate);

  // 7b. Aggregate wrong answers into wrongbook
  if (parentNodeId) {
    try {
      const updated = await aggregateWrongbook(
        userId, nodeId, parentNodeId, evaluationData, parentLabel ?? examNode.label, now, mapService,
        extractedQuestions,
      );
      wrongbookUpdatedNodes.push(...updated);
    } catch (err) {
      logWarn("quiz-evaluate: failed to update wrongbook", {
        userId, parentNodeId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
  }, "quiz-evaluate-write");

  // 8. Build display text
  const display = formatEvaluationDisplay(llmOutput);
  return {
    display,
    updated_nodes: [
      ...(parentNodeId ? [parentNodeId, nodeId] : [nodeId]),
      ...wrongbookUpdatedNodes,
    ],
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Format evaluation result for display in chat */
function formatEvaluationDisplay(output: QuizEvaluationLLMOutput): string {
  const lines: string[] = [];

  lines.push(`## 📊 考试评估结果`);
  lines.push(``);
  lines.push(`**得分：${output.score}/100**  正确率：${output.correct_ratio}`);
  lines.push(``);
  lines.push(output.summary);
  lines.push(``);

  // Per-question results
  lines.push(`### 逐题解析`);
  lines.push(``);
  for (const qr of output.question_results) {
    const icon = qr.is_correct ? "✅" : "❌";
    lines.push(`${icon} **${qr.question_ref}**：${qr.analysis}`);
  }
  lines.push(``);

  // Weak points
  if (output.weak_points.length > 0) {
    lines.push(`### ⚠️ 薄弱知识点`);
    lines.push(``);
    for (const wp of output.weak_points) {
      lines.push(`- **${wp.concept}**：${wp.description}`);
    }
    lines.push(``);
  }

  // Strong points
  if (output.strong_points.length > 0) {
    lines.push(`### 💪 掌握较好`);
    lines.push(``);
    for (const sp of output.strong_points) {
      lines.push(`- **${sp.concept}**：${sp.description}`);
    }
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Deterministic answer checking against HTML answer keys
// ---------------------------------------------------------------------------

/**
 * Check a user's answer against the answer key from the quiz HTML.
 * This is a deterministic rule-based check that mirrors the client-side
 * checkSingleAnswer() logic in quiz HTML pages.
 *
 * Used as a post-LLM verification step: the LLM may compute the mathematically
 * correct answer itself and mark the user's answer as "correct" even when it
 * differs from the answer key in the HTML. This function ensures that for
 * questions with a defined answer key, is_correct reflects the actual comparison
 * between user_answer and the answer key.
 *
 * @param userAnswer - The user's submitted answer (string or string[])
 * @param answerKey - The correct answer from data-answer attribute
 * @param questionType - The question type (radio, checkbox, text, textarea)
 * @returns Whether the user's answer matches the answer key
 */
export function checkAnswerAgainstKey(
  userAnswer: string | string[],
  answerKey: string,
  questionType: ExtractedQuestion["question_type"],
): boolean {
  if (questionType === "radio") {
    const userVal = (typeof userAnswer === "string" ? userAnswer : "").trim();
    if (userVal === "") return false;
    return userVal === answerKey.trim();
  }

  if (questionType === "checkbox") {
    const userVals = Array.isArray(userAnswer)
      ? userAnswer.slice().map((v) => v.trim()).sort()
      : [];
    if (userVals.length === 0) return false;
    const correctVals = answerKey.split(",").map((v) => v.trim()).sort();
    if (userVals.length !== correctVals.length) return false;
    return userVals.every((v, i) => v === correctVals[i]);
  }

  if (questionType === "text") {
    const userText = (typeof userAnswer === "string" ? userAnswer : "").trim();
    if (userText === "") return false;
    // Support pipe-separated alternative answers (e.g. "0|0.0")
    const alternatives = answerKey.split("|").map((a) => a.trim().toLowerCase());
    return alternatives.includes(userText.toLowerCase());
  }

  if (questionType === "textarea") {
    // Textarea/essay questions typically don't have answer keys (AI-graded).
    // If they do have an answer key, treat it as a substring match for partial credit.
    const userText = (typeof userAnswer === "string" ? userAnswer : "").trim();
    if (userText === "") return false;
    const keyText = answerKey.trim().toLowerCase();
    return userText.toLowerCase().includes(keyText);
  }

  return false;
}
