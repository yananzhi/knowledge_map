/**
 * edit-html-tool.ts — 子 Agent 通用 edit_html 工厂（P2 抽取）。
 *
 * 逐字搬运自 review-spec.ts 的内联 edit_html（行为/文案零改），供 review-spec
 * 与 generic-spec 共用。含方案C守卫：quiz/exercise 节点拒绝覆盖考试核心函数。
 */

import { tool as aiTool, zodSchema } from "ai";
import { z } from "zod";
import fse from "fs-extra";
import path from "node:path";
import { applyEditWithValidation } from "../file-edit.js";
import { MapService } from "../../services/map-service.js";
import { buildHtmlDocument } from "../html-templates.js";
import { logWarn } from "../../services/logger.js";
import { isQuizNode, detectProtectedFunctionOverrides } from "./quiz-guard.js";
import type { SubAgentHtmlObservation } from "./html-observation.js";

export const editHtmlToolSchema = z.object({
  old_string: z.string().describe("需要替换的原始代码片段，必须精确匹配"),
  new_string: z.string().describe("替换后的新代码片段"),
  replace_all: z.boolean().optional().describe("是否替换所有匹配项"),
});

export interface EditHtmlToolOpts {
  /** 节点 HTML 文件绝对路径 */
  readonly htmlPath: string;
  /** 节点目录（读 node.json 判节点类型用） */
  readonly nodeDir: string;
  readonly nodeId: string;
  readonly htmlFile: string;
  readonly userId: string;
  readonly dataDir: string;
  /** 写盘成功后调用（调用方计数用）。 */
  readonly onEditApplied: () => void;
  /** Per-subagent HTML observation state (domain mode gate). */
  readonly observation?: SubAgentHtmlObservation;
  /** Node id used in the observation key. */
  readonly observationNodeId?: string;
  /** Structural repairs must preserve the original head and document wrapper. */
  readonly preserveDocument?: boolean;
  readonly abortSignal?: AbortSignal;
}

export function buildEditHtmlTool(opts: EditHtmlToolOpts) {
  const mapService = new MapService(opts.dataDir);
  return aiTool({
    description: "精确替换 HTML 中的代码片段。old_string 必须精确匹配文件中的内容。",
    inputSchema: zodSchema(editHtmlToolSchema),
    execute: async (args: z.infer<typeof editHtmlToolSchema>) => {
      opts.abortSignal?.throwIfAborted();
      // 1. 读当前 HTML
      const currentHtml = await fse.readFile(opts.htmlPath, "utf-8");
      if (opts.observation) {
        const stale = await opts.observation.requireFresh(
          opts.userId,
          opts.observationNodeId ?? opts.nodeId,
          opts.htmlPath,
          currentHtml,
        );
        if (stale) return stale;
      }

      // 2. 提取 body（P0-4 保真：不 trim，与 readHtmlBodyFromDisk 一致）
      const bodyMatch = currentHtml.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
      const existingBody = bodyMatch ? bodyMatch[1] : currentHtml;

      // 3. 应用编辑
      const editResult = applyEditWithValidation(existingBody, {
        old_string: args.old_string,
        new_string: args.new_string,
        replace_all: args.replace_all,
      });

      if (!editResult.success) {
        const hint = editResult.errorCode === 8
          ? "请先用 search_html 确认代码存在，注意缩进和空格必须精确匹配"
          : "";
        return `编辑失败: ${editResult.display}${hint ? "。提示：" + hint : ""}`;
      }

      // 4. 方案C守卫：quiz/exercise 节点禁止覆盖考试核心函数
      const nodeJsonPath = path.join(opts.nodeDir, "node.json");
      if (await fse.pathExists(nodeJsonPath)) {
        try {
          const nodeJson = await fse.readJson(nodeJsonPath);
          const nodeType: string = nodeJson.node_type ?? "";
          if (isQuizNode(nodeType)) {
            const overridden = detectProtectedFunctionOverrides(editResult.result);
            if (overridden.length > 0) {
              return `编辑被拒绝：检测到 <script> 块覆盖了考试核心函数 [${overridden.join(", ")}]。` +
                `这些函数是 LLM 评估通道（evaluateAnswers → postToHost → 后端评估 → 记错题/更新掌握度），` +
                `不允许在 <body> 中重新定义。如需修改考试逻辑，请修改 <head> 中已有的函数定义。` +
                `如需显示解析，请使用 data-explanation 属性（已有的 checkAnswers 会自动处理）。`;
            }
          }
        } catch (err) {
          // node.json 读失败，fail-open（同现状）
          logWarn("review-spec: node.json read failed, skipping quiz guard", {
            userId: opts.userId, nodeId: opts.nodeId,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      }

      // 5. 提取 title
      const titleMatch = currentHtml.match(/<title[^>]*>([^<]*)<\/title>/i);
      const title = titleMatch?.[1] ?? opts.nodeId;

      // 6. 重新包裹完整 HTML
      const bodyStart = bodyMatch ? (bodyMatch.index ?? 0) + bodyMatch[0].indexOf(">") + 1 : 0;
      const newFullHtml = opts.preserveDocument && bodyMatch
        ? currentHtml.slice(0, bodyStart) + editResult.result + currentHtml.slice(bodyStart + existingBody.length)
        : buildHtmlDocument(title, editResult.result, opts.nodeId, opts.htmlFile);

      // 7. 写盘
      opts.abortSignal?.throwIfAborted();
      await mapService.addHtmlFile(opts.userId, opts.nodeId, htmlFileSafe(opts), newFullHtml);
      if (opts.observation) {
        await opts.observation.recordFile(
          opts.userId,
          opts.observationNodeId ?? opts.nodeId,
          opts.htmlPath,
        );
      }

      // 8. 通知调用方计数
      opts.onEditApplied();

      return `编辑成功: ${editResult.display}`;
    },
  });
}

/** htmlFile 回落：与 review-spec 原逻辑一致（inputs.filename 缺席时取路径基名）。 */
function htmlFileSafe(opts: EditHtmlToolOpts): string {
  return opts.htmlFile || path.basename(opts.htmlPath);
}
