/**
 * bounded-html-tools.ts — 通用子 Agent 的有界 HTML 工具（P2）。
 *
 * 与 shared-html-tools 的区别：预算写死在工具里（构造性保证输入规模），
 * 而不是靠模型自觉遵守 prompt：
 * - search_bounded：max_matches 钳到 ≤5、context_lines 钳到 ≤2，输出走
 *   formatSearchDetail（2000 字自动降级）。钳制时在输出里明示。
 * - read_bounded：单次 ≤60 行、全轮累计 ≤120 行（`readBudget` 计数器跨调用
 *   共享）；再叠加 P1 的字符预算（6000/8000）。
 * - read_visual_report：只读 `_visual_review.json` 的文本结论（outcome +
 *   findings 摘要，≤1000 字）；无报告返回 NEED_VISUAL（子 Agent 不得为此空转）。
 *
 * 最坏情况（review-v2：6 步）：6 × max(2k search, 8k read) ≈ 48k 字符 ≈ 21k
 * tokens；典型（search 为主）<10k 字符。对比老链路 93k 字符/40k tokens。
 */

import { tool as aiTool, zodSchema } from "ai";
import { z } from "zod";
import { searchInHtml, readHtmlRange, selectDetailLevel, formatSearchDetail } from "../html-search.js";
import type { VisualReviewReport } from "../visual-review/pipeline/types.js";

// ---------------------------------------------------------------------------
// Budgets
// ---------------------------------------------------------------------------

/** search_bounded 上限（execute 内钳制，不抛错——省一次模型重试步数）。 */
export const BOUNDED_SEARCH_MAX_MATCHES = 5;
export const BOUNDED_SEARCH_CONTEXT_LINES = 2;

/** read_bounded 上限：单次 60 行，全轮累计 120 行。 */
export const BOUNDED_READ_MAX_LINES_PER_CALL = 60;
export const BOUNDED_READ_MAX_LINES_TOTAL = 120;

/** read_visual_report 输出上限（findings 摘要截断到此）。 */
export const BOUNDED_VISUAL_REPORT_MAX_CHARS = 1000;

/** 全轮 read 行预算计数器（可变容器，一次子 Agent 运行共享一个）。 */
export interface ReadBudget {
  usedLines: number;
}

export function createReadBudget(): ReadBudget {
  return { usedLines: 0 };
}

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const searchBoundedSchema = z.object({
  query: z.string().describe("搜索关键词（命中>5 个请换更具体的词重搜）"),
  context_lines: z.number().optional().describe("上下文行数（>2 会被钳到 2）"),
  case_sensitive: z.boolean().optional().describe("区分大小写（默认false）"),
  max_matches: z.number().optional().describe("最大匹配数（>5 会被钳到 5）"),
});

const readBoundedSchema = z.object({
  start_line: z.number().describe("起始行号（1-based）"),
  end_line: z.number().describe("结束行号（单次最多 60 行，全轮累计最多 120 行）"),
});

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export interface BoundedHtmlToolsDeps {
  readonly getBodyContent: () => Promise<string>;
  readonly readBudget: ReadBudget;
  /** 读视觉报告（调用方接 readVisualReviewReport；null = 无报告）。永不抛错。 */
  readonly getVisualReport: () => Promise<VisualReviewReport | null>;
  /** Called after each successful page read (observation recording). */
  readonly onRead?: () => Promise<void>;
}

export function buildBoundedHtmlTools(deps: BoundedHtmlToolsDeps) {
  return {
    search_bounded: aiTool({
      description: "搜索 HTML 中的文本/代码片段（最多5匹配×2行上下文，超量自动精简为行号索引）。命中多时换更具体的词重搜，再用 read_bounded 读完整代码。",
      inputSchema: zodSchema(searchBoundedSchema),
      execute: async (args: z.infer<typeof searchBoundedSchema>) => {
        const bodyContent = await deps.getBodyContent();
        await deps.onRead?.();
        const clampedMax = Math.min(args.max_matches ?? BOUNDED_SEARCH_MAX_MATCHES, BOUNDED_SEARCH_MAX_MATCHES);
        const clampedCtx = Math.min(args.context_lines ?? BOUNDED_SEARCH_CONTEXT_LINES, BOUNDED_SEARCH_CONTEXT_LINES);
        const result = searchInHtml(bodyContent, args.query, {
          contextLines: clampedCtx,
          caseSensitive: args.case_sensitive,
          maxMatches: clampedMax,
        });
        if (result.totalMatches === 0) {
          return `未找到匹配「${args.query}」的代码`;
        }
        const detail = formatSearchDetail(result, selectDetailLevel(result.totalMatches, clampedMax), args.query);
        const clampNote = (args.max_matches !== undefined && args.max_matches > BOUNDED_SEARCH_MAX_MATCHES) ||
          (args.context_lines !== undefined && args.context_lines > BOUNDED_SEARCH_CONTEXT_LINES)
          ? `\n\n[注：已按有界预算钳制到 ${BOUNDED_SEARCH_MAX_MATCHES} 匹配×${BOUNDED_SEARCH_CONTEXT_LINES} 行上下文]`
          : "";
        return detail + clampNote;
      },
    }),

    read_bounded: aiTool({
      description: "按行号读 HTML 代码（单次≤60 行，全轮累计≤120 行，先 search 定位再读）。",
      inputSchema: zodSchema(readBoundedSchema),
      execute: async (args: z.infer<typeof readBoundedSchema>) => {
        const remaining = BOUNDED_READ_MAX_LINES_TOTAL - deps.readBudget.usedLines;
        if (remaining <= 0) {
          return `read 预算已用完（全轮累计 ${BOUNDED_READ_MAX_LINES_TOTAL} 行）：请用已有信息写报告，不得再读。`;
        }
        const requested = Math.max(0, args.end_line - args.start_line + 1);
        // 单次 60 行钳制 + 全轮 120 行钳制，先到先停。
        const allowed = Math.min(requested, BOUNDED_READ_MAX_LINES_PER_CALL, remaining);
        const bodyContent = await deps.getBodyContent();
        await deps.onRead?.();
        const result = readHtmlRange(bodyContent, args.start_line, args.start_line + allowed - 1);
        deps.readBudget.usedLines += (result.endLine - result.startLine + 1);
        const clampNotes: string[] = [];
        if (requested > BOUNDED_READ_MAX_LINES_PER_CALL) {
          clampNotes.push(`单次已钳到 ${BOUNDED_READ_MAX_LINES_PER_CALL} 行`);
        }
        if (allowed < requested && requested <= BOUNDED_READ_MAX_LINES_PER_CALL) {
          clampNotes.push(`全轮累计剩 ${remaining} 行，已钳`);
        }
        if (result.truncatedBy === "chars") {
          clampNotes.push("达6000字符上限");
        }
        const note = clampNotes.length > 0 ? ` [${clampNotes.join("；")}]` : "";
        return `Lines ${result.startLine}-${result.endLine} (total: ${result.totalLines}, budget: ${deps.readBudget.usedLines}/${BOUNDED_READ_MAX_LINES_TOTAL})${note}:\n${result.lines}`;
      },
    }),

    read_visual_report: aiTool({
      description: "读截图视觉审核的文本结论（outcome + findings 摘要）。像素问题以它为准；无报告时返回 NEED_VISUAL，不要为此反复调用。",
      inputSchema: zodSchema(z.object({})),
      execute: async () => {
        let report: VisualReviewReport | null = null;
        try {
          report = await deps.getVisualReport();
        } catch {
          report = null;
        }
        if (!report) {
          return "NEED_VISUAL：尚无截图视觉审核报告（视觉审核关闭或未运行）。像素类问题请在报告里写“需视觉复验”，不得靠搜代码猜画面、不得空转。";
        }
        const lines: string[] = [
          `视觉报告（${report.status}/${report.outcome}，${report.updatedAt}）：`,
        ];
        const shown = report.findings.slice(0, 5);
        for (const f of shown) {
          lines.push(`- [${f.severity}/${f.kind}] ${f.target}：看到 ${f.observed}；应为 ${f.expected}；建议 ${f.suggestion}`);
        }
        if (report.findings.length > shown.length) {
          lines.push(`- …还有 ${report.findings.length - shown.length} 条（已截断）`);
        }
        if (shown.length === 0) {
          lines.push("- 无 findings（像素层面通过或跳过，见 status/outcome）。");
        }
        let text = lines.join("\n");
        if (text.length > BOUNDED_VISUAL_REPORT_MAX_CHARS) {
          text = `${text.slice(0, BOUNDED_VISUAL_REPORT_MAX_CHARS)}…[已截断]`;
        }
        return text;
      },
    }),
  };
}
