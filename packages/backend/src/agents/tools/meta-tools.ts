/**
 * Meta tools — record_progress / lookup_manual.
 *
 * Every tool's execute closure reads from `ctx: ToolContext` instead of
 * capturing individual parameters from `createAgentTools`'s scope.
 */

import fse from "fs-extra";
import path from "node:path";
import { jsonSchema } from "ai";
import { type ActionRecord } from "@knowledge-world/shared";
import { searchManualEntries } from "../manual-index-data.js";
import {
  recordProgressInputSchema,
  recordProgressArgsSchema,
} from "../tools-schemas.js";
import type { ToolContext } from "./context.js";
import type { ToolResult, AgentToolDef } from "./types.js";

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function makeMetaTools(ctx: ToolContext): Record<string, AgentToolDef> {
  const { userId, dataDir } = ctx;

  return {
    // ========================================================================
    // 6. record_progress
    // ========================================================================
    record_progress: {
      description: "记录用户的学习动作和进度。当用户完成了某个学习步骤、做了练习、或应该记录时间点时使用。",
      inputSchema: recordProgressInputSchema,
      silent: true,
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const parsed = recordProgressArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return { success: false, result: "error", display: `参数校验失败: ${parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}` };
        }
        const args = parsed.data;
        try {
          const actionsDir = path.join(dataDir, userId);
          await fse.ensureDir(actionsDir);
          const actionsPath = path.join(actionsDir, "actions.jsonl");
          const record: ActionRecord = {
            ts: new Date().toISOString(),
            node_id: args.node_id,
            action: args.action,
            detail: args.detail,
            score: args.score,
          };
          await fse.appendFile(actionsPath, JSON.stringify(record) + "\n", "utf-8");
          return { success: true, result: "success" };
        } catch (err) {
          return { success: false, result: "error", display: `记录进度失败: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
    },

    // ========================================================================
    // 10a. lookup_manual — 查找软件使用说明
    // ========================================================================
    lookup_manual: {
      description: `查找本软件的使用说明。当用户问"怎么用"、"如何操作"、"XXX在哪"、"XX怎么做"等关于本软件使用方法的问题时使用。返回匹配的使用说明内容和对应的帮助页面链接。

典型触发场景：
- 用户问"怎么配置AI"、"如何添加模型" → lookup_manual(query="配置AI")
- 用户问"AI不回复怎么办" → lookup_manual(query="AI不回复")
- 用户问"怎么导出地图" → lookup_manual(query="导出地图")
- 用户问"手机端怎么用" → lookup_manual(query="手机端使用")
- 用户问"错题本在哪" → lookup_manual(query="错题本")
- 用户问"学习计划/摸底卷/批量建页" → lookup_manual(query="学习计划")
- 用户问"长任务卡住/后台进度在哪看" → lookup_manual(query="长程任务")
- 用户问"画像/薄弱点在哪看" → lookup_manual(query="学习画像")
- 用户问"Skill/技能怎么用" → lookup_manual(query="Skill管理")
- 用户问"依赖图/前置关系" → lookup_manual(query="依赖图")

注意：只在用户问关于「本软件」的使用方法时调用。用户问知识内容本身（如"什么是分数"）时不要调用。回答时引用说明内容并附 [📖 查看详细说明：XXX](manual://page_id) 链接；需引导开设置面板时用 [前往设置](settings://) 链接。`,
      inputSchema: jsonSchema({
        type: "object" as const,
        properties: {
          query: { type: "string" as const, description: "用户的使用问题关键词，如'配置AI'、'导出地图'、'AI不回复'、'手机端'" },
        },
        required: ["query"],
        additionalProperties: false,
      }),
      readOnly: true,
      silent: true,
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const query = typeof rawArgs.query === "string" ? rawArgs.query : "";
        if (!query.trim()) {
          return { success: false, result: "error", display: "query 参数不能为空" };
        }

        const results = searchManualEntries(query);

        if (results.length === 0) {
          return {
            success: true,
            result: "success",
            display: `未找到与"${query}"相关的使用说明`,
            data: { matches: [], total: 0 },
          };
        }

        // Return top 3 matches
        const topResults = results.slice(0, 3);
        const matches = topResults.map((r) => ({
          page_id: r.page_id,
          title: r.title,
          summary: r.summary,
          details: r.details,
          matchScore: r.matchScore,
        }));

        return {
          success: true,
          result: "success",
          display: `找到 ${results.length} 条与"${query}"相关的使用说明`,
          data: { matches, total: results.length },
        };
      },
      // Format the output for the LLM — include details + link reference
      toModelOutput: async ({ output }: { output: ToolResult }) => {
        if (!output.success) {
          return { type: "text" as const, value: `查找使用说明失败: ${output.display}` };
        }
        const data = output.data as Record<string, unknown> | undefined;
        const matches = data?.matches as Array<{ page_id: string; title: string; summary: string; details: string; matchScore: number }> | undefined;
        if (!matches || matches.length === 0) {
          return { type: "text" as const, value: output.display ?? "未找到相关使用说明" };
        }

        const sections = matches.map((m, i) => {
          const link = `[📖 查看详细说明：${m.title}](manual://${m.page_id})`;
          return `### ${i + 1}. ${m.title}\n${m.details}\n\n${link}`;
        });

        return { type: "text" as const, value: sections.join("\n\n---\n\n") };
      },
    },
  };
}
