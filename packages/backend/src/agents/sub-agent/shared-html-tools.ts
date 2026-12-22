/**
 * shared-html-tools.ts — Shared search_html / read_html_range tool constructors
 * for sub-agents (explore-html-agent, review-animation-agent).
 *
 * Both sub-agents define identical search_html and read_html_range tools
 * that differ only in how bodyContent is obtained:
 * - explore-html-agent: pre-loads once, captures in closure
 * - review-animation-agent: reads from disk each time (edit_html mutates files)
 *
 * This module provides a factory that accepts a getBodyContent callback,
 * returning the two tool definitions ready to spread into a tools object.
 */

import { tool as aiTool, zodSchema } from "ai";
import { z } from "zod";
import { searchInHtml, readHtmlRange, selectDetailLevel, formatSearchDetail } from "../html-search.js";

// ---------------------------------------------------------------------------
// Shared Zod schemas
// ---------------------------------------------------------------------------

export const searchHtmlToolSchema = z.object({
  query: z.string().describe("搜索关键词"),
  context_lines: z.number().min(0).max(10).optional().describe("上下文行数（默认5，上限10）"),
  case_sensitive: z.boolean().optional().describe("区分大小写（默认false）"),
  max_matches: z.number().min(1).max(20).optional().describe("最大匹配数（默认5，上限20）"),
});

export const readHtmlRangeToolSchema = z.object({
  start_line: z.number().describe("起始行号（1-based）"),
  end_line: z.number().describe("结束行号"),
});

// ---------------------------------------------------------------------------
// Tool factory
// ---------------------------------------------------------------------------

/** Callback that returns the current HTML body content.
 *  - For read-only sub-agents: returns a pre-loaded string (closure capture).
 *  - For read-write sub-agents: reads from disk each time (file may have changed). */
export type GetBodyContent = () => Promise<string>;

export interface SubAgentHtmlReadOpts {
  /** Called after each successful read so the subagent can observe the page. */
  readonly onRead?: () => Promise<void>;
}

/** Build search_html and read_html_range tool definitions for a sub-agent.
 *  @param getBodyContent - Callback returning the current HTML body content.
 *  @returns Object with search_html and read_html_range tool definitions. */
export function buildSubAgentHtmlTools(
  getBodyContent: GetBodyContent,
  opts: SubAgentHtmlReadOpts = {},
) {
  return {
    search_html: aiTool({
      description: "搜索 HTML 中的文本/代码片段，返回匹配行及上下文（含行号）。匹配多时自动精简为行号索引+区域分布，此时用 read_html_range 按行号读完整代码。",
      inputSchema: zodSchema(searchHtmlToolSchema),
      execute: async (args: z.infer<typeof searchHtmlToolSchema>) => {
        const bodyContent = await getBodyContent();
        await opts.onRead?.();
        const result = searchInHtml(bodyContent, args.query, {
          contextLines: args.context_lines,
          caseSensitive: args.case_sensitive,
          maxMatches: args.max_matches,
        });

        if (result.totalMatches === 0) {
          return `未找到匹配「${args.query}」的代码`;
        }

        // P1: same detail-level compression as the main-agent path
        // (2000-char auto-downgrade full→compact→index). Returning full
        // contexts here is what let one search dump a whole page.
        const effectiveMax = args.max_matches ?? 5;
        const level = selectDetailLevel(result.totalMatches, effectiveMax);
        return formatSearchDetail(result, level, args.query);
      },
    }),

    read_html_range: aiTool({
      description: "读取指定行号范围的 HTML 代码（150行或6000字符先到先停）",
      inputSchema: zodSchema(readHtmlRangeToolSchema),
      execute: async (args: z.infer<typeof readHtmlRangeToolSchema>) => {
        const bodyContent = await getBodyContent();
        await opts.onRead?.();
        const result = readHtmlRange(bodyContent, args.start_line, args.end_line);
        const truncationNote = result.truncatedBy === "chars"
          ? " [已截断：达6000字符上限，请缩小行号窗口]"
          : result.truncatedBy === "lines"
            ? " [已截断至150行]"
            : "";
        return `Lines ${result.startLine}-${result.endLine} (total: ${result.totalLines})${truncationNote}:\n${result.lines}`;
      },
    }),
  };
}
