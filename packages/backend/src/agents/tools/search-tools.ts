/**
 * search_content — 跨节点正文内容检索（LLM 用）。
 *
 * 薄适配器：复用 ContentSearchService（minisearch 底座 + 进程内 mtime 指纹缓存），
 * mode 固定 all、Top 8 固定（见 plan/tmp/2026-09-23-search-content-llm-tool-design.md §5.5
 * 召回实验结论：any 引入噪音、exact 与 all 无差，故不暴露旋钮）。
 *
 * 只读 + silent（与 search_nodes 同形）：不进 SSE 卡片、不触发 mapDirty 刷新。
 * userId 取 ctx，不进 args（防 confused deputy）。
 */

import { ContentSearchService } from "../../services/content-search-service.js";
import { searchContentInputSchema, searchContentArgsSchema } from "../tools-schemas.js";
import type { ToolContext } from "./context.js";
import type { AgentToolDef, ToolResult } from "./types.js";

/** 返回给 LLM 的条数上限（service 侧 Top 20，再截到 8，防撑爆上下文）。 */
const SEARCH_CONTENT_LIMIT = 8;

export function makeContentSearchTools(ctx: ToolContext): Record<string, AgentToolDef> {
  const { userId, dataDir, mapService } = ctx;

  return {
    search_content: {
      description:
        "按正文内容跨节点找页面（不知道节点名、只记得内容关键词时用，如" +
        "哪页讲过通分）。只返回标题/面包屑/命中片段定位（最多8条，按相关度排序），" +
        "不返回全文；定位到 node_id 后用 get_node 读页。" +
        "元数据筛选（按名/状态/标签）用 search_nodes；已知节点内找代码用 search_html。" +
        "空结果表示无页面提到该内容，不要编造引用。",
      inputSchema: searchContentInputSchema,
      readOnly: true,
      silent: true,
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const parsed = searchContentArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return { success: false, result: "error", display: `参数校验失败: ${parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}` };
        }
        const query = parsed.data.query.trim();
        if (!query) {
          return { success: false, result: "error", display: "query 不能为空" };
        }
        try {
          const startedAt = Date.now();
          const results = await new ContentSearchService(mapService, dataDir).search(userId, query, "all");
          const top = results.slice(0, SEARCH_CONTENT_LIMIT);
          if (top.length === 0) {
            return {
              success: true,
              result: "success",
              display: `没有页面提到「${query}」，可换词再搜，或改用 search_nodes 按标题找`,
              data: { matches: [], total: 0 },
              duration_ms: Date.now() - startedAt,
            };
          }
          return {
            success: true,
            result: "success",
            display: `找到 ${top.length} 个相关页面：${top.map((r) => `「${r.title}」`).join("、")}`,
            data: {
              matches: top.map((r) => ({
                node_id: r.nodeId,
                html_file: r.htmlFile,
                title: r.title,
                breadcrumb: r.breadcrumb,
                snippet: r.snippet,
                score: r.score,
              })),
              total: top.length,
            },
            duration_ms: Date.now() - startedAt,
          };
        } catch (err) {
          return { success: false, result: "error", display: `搜索失败: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
    },
  };
}
