/**
 * Plan tools — plan_intro_page (conditional, single-file mode only).
 *
 * Every tool's execute closure reads from `ctx: ToolContext` instead of
 * capturing individual parameters from `createAgentTools`'s scope.
 */

import fse from "fs-extra";
import path from "node:path";
import { generateText } from "ai";
import { isValidNodeId } from "../path-guard.js";
import { createModel, type LanguageModelV3 } from "../../services/llm/llm.js";
import { DEFAULT_MAX_OUTPUT_TOKENS } from "../../services/chat-service.js";
import { logWarn } from "../../services/logger.js";
import {
  planIntroPageInputSchema,
  planIntroPageArgsSchema,
} from "../tools-schemas.js";
import type { ToolContext } from "./context.js";
import type { ToolResult, AgentToolDef } from "./types.js";
import { buildSubAgentLlmConfig } from "./subagent-llm-config.js";
import { parseVisualizationsFromPlan } from "./utils.js";

// ---------------------------------------------------------------------------
// Prompt templates for intro page generation
// ---------------------------------------------------------------------------

const PLAN_INTRO_PROMPT = `你是一个面向小学生的AI学习伙伴。请为以下知识点规划介绍页面的结构。

## 主页面可用 CSS 类

框架自动为主页面加载以下 CSS 类，规划时应使用这些类名：
- .example — 示例框（蓝色左边框 + 浅蓝背景）
- .tip — 小贴士框（橙色左边框 + 浅黄背景）
- .real-world — 现实联系框（绿色左边框 + 浅绿背景）
- .counter-intuitive — 反直觉说明框（粉红左边框 + 浅粉背景）
- .prerequisites — 前置知识列表（紫色左边框 + 浅紫背景，用 <ul class="prerequisites">）
- .animation-container — 可视化占位符，会被框架替换为 iframe 嵌入的动画
- .interactive — 可互动元素，hover 时有放大和阴影效果
- .feedback-hint — 反馈提示（灰色斜体小字）

## 知识点说明
{KNOWLEDGE_DESC}

## 要求
1. 列出页面应该包含的所有 <h2> 章节（标题和简要说明）
2. 对每个章节，说明是否需要互动可视化（动图/示意图）
3. 对于每个需要互动可视化的章节，**详细描述**这个可视化要表达什么概念、有什么交互、用户能看到什么效果

请以结构化的方式输出，格式如下：

## 页面结构规划

### 章节1：[章节标题]
- 内容说明：...
- 是否需要互动可视化：是/否
- 可视化描述（如需要）：
  - 表达的概念：...
  - 交互方式：...
  - 视觉效果：...`;

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Build plan_intro_page tool (only when introGenerationMode is set and
 * LLM config is available).
 *
 * Returns an empty object when the tool should not be registered.
 */
export function makePlanTools(ctx: ToolContext): Record<string, AgentToolDef> {
  const { userId, dataDir, mapService, llmConfig, introGenerationMode, introModelOverride, rawLog } = ctx;
  // 可视化风格（agent-flow 透传本 turn 生效值；缺省 undefined 按 diagram 处理）。
  // 只影响发给规划子 LLM 的 prompt 正文，不碰 tool description（prompt hash 安全）。
  const pageStyle = ctx.pageGenerationStyle ?? "diagram";
  const pageStyleFallback = ctx.pageGenerationStyleFallback ?? "diagram";
  const pageStyleLine =
    pageStyle === "animation"
      ? "## 可视化风格（本轮：动图为主）\n用户明确要动图/动画：每个需要可视化的章节都设计为动图或交互效果，并在可视化描述里写清交互方式与视觉效果。"
      : pageStyle === "auto"
        ? `## 可视化风格（本轮：按内容自选）\n用户没有指定动图还是示意图，你按每章节内容自选（每个可视化只选一种）：时序变化/运动过程/操作演示→动图；结构/分类/静态关系→静态示意图。每个章节注明选择及一句话理由；难以判断时偏向${pageStyleFallback === "animation" ? "动图" : "静态示意图"}。不要默认全做动图。`
        : "## 可视化风格（本轮：示意图为主）\n用户没有要求动图（或明确要静态图）：所有可视化一律设计为静态示意图效果，不要设计动画交互。";

  // Only register plan_intro_page when introGenerationMode is set and LLM is available
  if (!introGenerationMode || !(llmConfig || introModelOverride)) {
    return {};
  }

  const effectiveLlmConfig = buildSubAgentLlmConfig(llmConfig ?? undefined);
  const model = (introModelOverride ?? createModel(effectiveLlmConfig)) as LanguageModelV3;
  const maxVizOutputTokens = effectiveLlmConfig.max_tokens || DEFAULT_MAX_OUTPUT_TOKENS;

  return {
    // ======================================================================
    // 13. plan_intro_page
    // ======================================================================
    plan_intro_page: {
      description: introGenerationMode === "single-file"
        ? "规划介绍页面的结构和动画需求。输出动画 ID 列表（anim-xxx），供 create_node 生成骨架和 edit_html 填充动画时使用。"
        : "规划介绍页面的结构和动画需求。输出页面结构规划和动画需求列表。",
      inputSchema: planIntroPageInputSchema,
      mapDirty: true,
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const parsed = planIntroPageArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return { success: false, result: "error", display: `参数校验失败: ${parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}` };
        }
        const args = parsed.data;
        try {
          if (!isValidNodeId(args.node_id)) {
            return { success: false, result: "error", display: "节点ID格式错误", detail: `正确格式如 math、grade4-vocab，只能小写字母和连字符，每段可含数字但必须字母开头。收到: "${args.node_id}"` };
          }

          const prompt = `${PLAN_INTRO_PROMPT.replace("{KNOWLEDGE_DESC}", args.knowledge_desc)}\n\n${pageStyleLine}`;
          const startTime = Date.now();
          const result = await generateText({ model, prompt, maxOutputTokens: maxVizOutputTokens });
          const durationMs = Date.now() - startTime;
          const plan = result.text;

          // Write raw log for intro planning
          if (rawLog) {
            try {
              const { LlmRawLogService } = await import("../../services/llm/llm-raw-log-service.js");
              const rawLogService = new LlmRawLogService(dataDir);
              await rawLogService.appendLog(userId, rawLog.sessionId, rawLog.sessionTitle ?? null, {
                traceId: rawLog.traceId ?? "no-trace",
                sessionId: rawLog.sessionId,
                callType: "INTRO_PLANNING",
                request: {
                  protocol: (llmConfig as any)?.protocol ?? "unknown",
                  model: (llmConfig as any)?.model ?? "unknown",
                  baseUrl: (llmConfig as any)?.base_url ?? "unknown",
                  messages: [{ role: "user", content: prompt.slice(0, 500) + (prompt.length > 500 ? `... (truncated, total ${prompt.length} chars)` : "") }],
                  maxOutputTokens: maxVizOutputTokens,
                },
                response: {
                  // finishReason from streamText is a Promise<string> — must await it
                  finishReason: String(await (result as any).finishReason ?? "unknown"),
                  text: plan,
                  toolCalls: [],
                  usage: result.usage ? {
                    inputTokens: result.usage.inputTokens,
                    outputTokens: result.usage.outputTokens,
                    totalTokens: result.usage.totalTokens,
                  } : undefined,
                  durationMs,
                },
              });
            } catch (err) {
              // Raw log failure is non-critical
              logWarn("tools: plan_intro_page raw log write failed (non-critical)", { userId, node_id: args.node_id, err: err instanceof Error ? err.message : String(err) });
            }
          }

          const isSingleFile = introGenerationMode === "single-file";
          const visualizations = parseVisualizationsFromPlan(plan, args.node_id, isSingleFile);

          if (isSingleFile) {
            // Single-file mode: no viz/ directory, no _plan.json, output anim_id
            const summary = visualizations.map(v => `- ${v.title} (anim_id: ${v.anim_id ?? v.viz_id})`).join("\n");
            return {
              success: true,
              result: "success",
              display: `规划完成，识别到 ${visualizations.length} 个动画需求`,
              data: { plan_text: plan, visualizations },
              detail: summary,
              duration_ms: durationMs,
              token_usage: result.usage ? {
                input_tokens: result.usage.inputTokens,
                output_tokens: result.usage.outputTokens,
              } : undefined,
            };
          }

          // Multi-step mode: create viz/ directory and _plan.json (original behavior)
          const nodeDir = path.join(dataDir, userId, "nodes", args.node_id);
          const vizDir = path.join(nodeDir, "viz");
          await fse.ensureDir(vizDir);
          await fse.writeJson(path.join(vizDir, "_plan.json"), {
            node_id: args.node_id,
            knowledge_desc: args.knowledge_desc,
            plan_text: plan,
            visualizations,
            created_at: new Date().toISOString(),
          }, { spaces: 2 });

          const vizSummary = visualizations.map(v => `- ${v.title} (${v.viz_id})`).join("\n");
          return {
            success: true,
            result: "success",
            display: `规划完成，识别到 ${visualizations.length} 个可视化需求`,
            data: { plan_text: plan, visualizations },
            detail: vizSummary,
            duration_ms: durationMs,
            token_usage: result.usage ? {
              input_tokens: result.usage.inputTokens,
              output_tokens: result.usage.outputTokens,
            } : undefined,
          };
        } catch (err) {
          return { success: false, result: "error", display: `规划失败: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
    },
  };
}
