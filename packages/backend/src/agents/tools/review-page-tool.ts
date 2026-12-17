/**
 * review_page 工具（P2）：派通用子 Agent（skill=review-v2）审核页面。
 *
 * 顶替老 `review_animation` 的注册位（老工具不再注册；老 spec/薄壳代码保留）。
 * 开关语义：三档全注册；`off` 时 description 加"禁止主动调用"门（定案"只管
 * 自动，不管显式要求"），由模型自律 + 台账审计保证。
 */

import path from "node:path";
import fse from "fs-extra";
import { findPrimaryHtmlFile } from "../../services/map-service.js";
import { isValidNodeId, isValidHtmlFilename } from "../path-guard.js";
import { createModel, type LanguageModelV3 } from "../../services/llm/llm.js";
import { DEFAULT_MAX_OUTPUT_TOKENS } from "../../services/chat-service.js";
import { turnRegistry } from "../../services/debug/turn-registry.js";
import { verdictOfReport } from "../../services/review-log-service.js";
import { reviewPageInputSchema, reviewPageArgsSchema } from "../tools-schemas.js";
import type { ToolContext } from "./context.js";
import type { ToolResult, AgentToolDef } from "./types.js";
import { buildSubAgentLlmConfig } from "./subagent-llm-config.js";
import "../sub-agent/generic-spec.js"; // 触发 registerSubAgent(genericSpec) 副作用

/**
 * review 成功回执文案（F-R1-11，由 html-tools.ts 搬入，随绑定替换搬家）。
 *
 * “已修复N处”指审核项自动修复，曾让 agent 误以为用户原始问题已解决而收尾
 * （75 R1/R3：折射角度未动）。文案必须把“审核项修复”与“用户问题核验”分开，
 * 未通过时显式要求核验 + 续 edit。
 */
export function formatReviewDisplay(result: { passed: boolean; editsApplied: number; durationMs: number }): string {
  if (result.passed) return `✅ 审核通过，无需修改（${result.durationMs}ms）`;
  const fixed = result.editsApplied > 0 ? `，审核项已自动修复${result.editsApplied}处` : "";
  return `⚠️ 审核发现问题${fixed}（${result.durationMs}ms）：以上仅审核项，用户原始问题请用 read_html_range 核验是否已解决，未解决继续调 edit_html`;
}

const OFF_GATE = "【当前为关闭档：禁止主动调用，仅用户本轮明确要求审核页面时才可调用】\n";

export function makeReviewPageTool(ctx: ToolContext): AgentToolDef {
  const { userId, dataDir, mapService, llmConfig, reviewModelOverride, rawLog, abortSignal, parentTraceCtx, sessionId } = ctx;

  const description = `${ctx.reviewAnimationMode === "off" ? OFF_GATE : ""}` +
    `派通用子 Agent 审核页面（Skill=review-v2：动态图 JS + 示意图 LaTeX + 读视觉报告；静态页 fast-path 直接通过）。` +
    `子 Agent 独立上下文（不占主代理上下文），完成后返回审核报告。何时派、选哪档见 html-authoring Skill 的"动画/交互审核与修复"一节。` +
    `\n\n参数说明：` +
    `\n- node_id：节点ID` +
    `\n- problem：问题描述，尽量具体（如"筷子折射动画的光源不移动"比"动画有问题"更有效）` +
    `\n- focus：diagram（动态图）/ latex（公式）/ visual（只读视觉报告）/ all（默认，先 fast-path 再按需深审）` +
    `\n- filename：HTML 文件名（默认主HTML）`;

  return {
    description,
    inputSchema: reviewPageInputSchema,
    mapDirty: true,
    silent: false,
    execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
      const parsed = reviewPageArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return { success: false, result: "error", display: `参数校验失败: ${parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}` };
      }
      const args = parsed.data;

      if (!isValidNodeId(args.node_id)) {
        return { success: false, result: "error", display: "节点ID格式错误", detail: `正确格式如 math、grade4-vocab，只能小写字母和连字符，每段可含数字但必须字母开头。收到: "${args.node_id}"` };
      }

      if (args.filename && !isValidHtmlFilename(args.filename)) {
        return { success: false, result: "error", display: "filename 参数不合法" };
      }

      if (!llmConfig || !(llmConfig as Record<string, unknown>).api_key) {
        return { success: false, result: "error", display: "review_page 需要 LLM 配置才能运行子代理" };
      }

      try {
        const nodeDir = path.join(dataDir, userId, "nodes", args.node_id);
        let htmlFile = args.filename;
        if (!htmlFile) {
          const found = await findPrimaryHtmlFile(nodeDir, args.node_id);
          if (!found) {
            return { success: false, result: "error", display: `节点「${args.node_id}」没有HTML文件` };
          }
          htmlFile = found;
        }
        const htmlPath = path.join(nodeDir, htmlFile);
        if (!(await fse.pathExists(htmlPath))) {
          return { success: false, result: "error", display: `HTML文件「${htmlFile}」不存在` };
        }

        const effectiveLlmConfig = buildSubAgentLlmConfig(llmConfig as never);
        const model = (reviewModelOverride ?? createModel(effectiveLlmConfig)) as LanguageModelV3;

        const { runSubAgent } = await import("../sub-agent/registry.js");
        const reviewState = { editsApplied: 0 };
        const startedAt = Date.now();
        const result = await runSubAgent({
          taskId: `review-page-${args.node_id}`,
          type: "generic",
          description: args.problem,
          inputs: {
            nodeId: args.node_id,
            filename: htmlFile,
            constraints: { skill: "review-v2", focus: args.focus ?? "all", trigger: "review_page", mode: ctx.reviewAnimationMode ?? "auto" },
          },
          ctx: {
            userId, dataDir, nodeId: args.node_id,
            ...(parentTraceCtx ? { parentTraceCtx } : {}),
            ...(sessionId ? { sessionId, parentAgentId: sessionId } : {}),
          },
          model,
          maxOutputTokens: effectiveLlmConfig.max_tokens || DEFAULT_MAX_OUTPUT_TOKENS,
          abortSignal,
          runtime: { htmlPath, nodeDir, reviewState },
          rawLog,
          llmConfigMeta: {
            protocol: effectiveLlmConfig.protocol,
            model: effectiveLlmConfig.model,
            baseUrl: effectiveLlmConfig.base_url,
          },
          onTiming: (breakdown) => {
            const tid = rawLog?.traceId;
            if (tid) {
              try {
                turnRegistry.attachSubagentBreakdown(tid, breakdown);
              } catch {
                // Registry is best-effort — never let it break the tool.
              }
            }
          },
        });

        if (result.status === "failed") {
          return { success: false, result: "error", display: result.report };
        }
        // P3: 与台账同口径（注意"审核发现 N 个问题"的 N 让旧 includes 判据失效）。
        const passed = verdictOfReport(result.report, result.status, reviewState.editsApplied) === "passed";
        const durationMs = result.metrics.durationMs ?? (Date.now() - startedAt);
        return {
          success: true,
          result: "success",
          display: formatReviewDisplay({ passed, editsApplied: reviewState.editsApplied, durationMs }),
          detail: result.report,
          data: {
            passed,
            edits_applied: reviewState.editsApplied,
            duration_ms: durationMs,
            token_usage: result.metrics.tokens,
          },
          updated_nodes: reviewState.editsApplied > 0 ? [args.node_id] : undefined,
        };
      } catch (err) {
        return { success: false, result: "error", display: `review_page 失败: ${err instanceof Error ? err.message : String(err)}` };
      }
    },
    toModelOutput: async ({ output }: { output: ToolResult }) => {
      if (!output.success) {
        return { type: "text" as const, value: `审核失败: ${output.display}` };
      }
      const passed = output.data?.passed as boolean | undefined;
      if (passed) {
        return { type: "text" as const, value: output.detail ?? "✅ 审核通过" };
      }
      return { type: "text" as const, value: output.detail ?? output.display ?? "⚠️ 审核发现问题" };
    },
  };
}
