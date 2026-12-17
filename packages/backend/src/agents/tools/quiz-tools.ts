/**
 * Quiz tools — evaluate_quiz_answers / extract_quiz_questions.
 *
 * Every tool's execute closure reads from `ctx: ToolContext` instead of
 * capturing individual parameters from `createAgentTools`'s scope.
 */

import { jsonSchema } from "ai";
import fse from "fs-extra";
import path from "node:path";
import { executeQuizEvaluation } from "../quiz-evaluate.js";
import { extractQuizQuestions as extractQuizQuestionsFromHtml, formatQuizSummary as formatQuizSummaryFromQuestions } from "../quiz-extract.js";
import { reconcileProfileAwait } from "./utils.js";
import type { ToolContext } from "./context.js";
import type { ToolResult, AgentToolDef } from "./types.js";

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function makeQuizTools(ctx: ToolContext): Record<string, AgentToolDef> {
  const { userId, dataDir, mapService, llmConfig, quizEvalModelOverride, rawLog } = ctx;

  return {
    // ========================================================================
    // evaluate_quiz_answers — Evaluate quiz/exercise answers via LLM
    // ========================================================================
    evaluate_quiz_answers: {
      description: "评估用户提交的考试/练习答案。当用户提交考试答案或说'评估我的答案'时使用。返回评分、逐题解析、薄弱知识点诊断，并更新掌握度记录。",
      mapDirty: true,
      inputSchema: jsonSchema({
        type: "object" as const,
        properties: {
          node_id: { type: "string" as const, description: "考试节点ID" },
          html_file: { type: "string" as const, description: "考试页面文件名" },
          user_answers: { type: "object" as const, description: "用户答案，key为题号（如Q1），value为答案（单选/填空为string，多选为string[]）" },
        },
        required: ["node_id", "html_file", "user_answers"],
      }),
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const nodeId = rawArgs.node_id as string;
        const htmlFile = rawArgs.html_file as string;
        const userAnswers = rawArgs.user_answers as Record<string, string | string[]>;

        if (!nodeId || !htmlFile || !userAnswers) {
          return { success: false, result: "error", display: "缺少必要参数：node_id, html_file, user_answers" };
        }

        try {
          const result = await executeQuizEvaluation({
            userId,
            nodeId,
            htmlFile,
            userAnswers,
            llmConfig: llmConfig ?? {},
            // Use quizEvalModelOverride (a dedicated mock in test mode,
            // or undefined in production to use the user's llmConfig).
            // Do NOT pass introModelOverride — that model is for intro generation,
            // not quiz evaluation reasoning.
            modelOverride: quizEvalModelOverride,
            rawLog: rawLog ? { dataDir, sessionId: rawLog.sessionId, sessionTitle: rawLog.sessionTitle, traceId: rawLog.traceId } : undefined,
          }, mapService);

          // #1 触发点：考试评估完成 → await reconcile（画像立即更新，quiz 证据进入）
          await reconcileProfileAwait(ctx.profileService, userId, "evaluate_quiz_answers");

          return {
            success: true,
            result: "success",
            display: result.display,
            updated_nodes: result.updated_nodes,
          };
        } catch (err) {
          return { success: false, result: "error", display: `评估失败: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
    },

    // ========================================================================
    // Quiz question extraction tool
    // ========================================================================

    extract_quiz_questions: {
      description: "提取考试/练习页面中的题目结构。当你需要了解某个测验包含哪些题目、题型、正确答案、知识点时使用。返回每道题的题号、题型、答案键、知识点和解析。",
      readOnly: true,
      inputSchema: jsonSchema({
        type: "object" as const,
        properties: {
          node_id: { type: "string" as const, description: "考试节点ID" },
          html_file: { type: "string" as const, description: "考试页面文件名" },
        },
        required: ["node_id", "html_file"],
        additionalProperties: false,
      }),
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const nodeId = rawArgs.node_id as string;
        const htmlFile = rawArgs.html_file as string;

        if (!nodeId || !htmlFile) {
          return { success: false, result: "error", display: "缺少必要参数：node_id, html_file" };
        }

        try {
          const nodeDir = mapService.nodeDir(userId, nodeId);
          const htmlPath = path.join(nodeDir, htmlFile);
          const htmlContent = await fse.readFile(htmlPath, "utf-8");

          const questions = extractQuizQuestionsFromHtml(htmlContent);

          if (questions.length === 0) {
            return { success: true, result: "success", display: "未在页面中找到题目结构（可能不是标准测验页面）", data: { questions: [] } };
          }

          const summary = formatQuizSummaryFromQuestions(questions);
          return {
            success: true,
            result: "success",
            display: summary,
            data: { questions },
          };
        } catch (err) {
          return { success: false, result: "error", display: `提取题目失败: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
    },
  };
}
