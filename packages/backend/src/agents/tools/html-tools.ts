/**
 * HTML interaction tools — get / search / read / edit / explore / review.
 *
 * Every tool's execute closure reads from `ctx: ToolContext` instead of
 * capturing individual parameters from `createAgentTools`'s scope.
 */

import fse from "fs-extra";
import path from "node:path";
import { jsonSchema } from "ai";
import { z } from "zod";
import { MapService, findPrimaryHtmlFile } from "../../services/map-service.js";
import { isValidNodeId, isValidHtmlFilename, normalizeHtmlFileName } from "../path-guard.js";
import { createModel } from "../../services/llm/llm.js";
import { DEFAULT_MAX_OUTPUT_TOKENS } from "../../services/chat-service.js";
import { applyEditWithValidation } from "../file-edit.js";
import { searchInHtml, readHtmlRange, extractDomSkeleton, selectDetailLevel, formatSearchDetail, clusterMatchLines } from "../html-search.js";
import {
  HtmlObservationGate,
  makeObservationKey,
  type FileStatSnapshot,
} from "../html-observation.js";
import { runExploreHtmlAgent, type ThoroughnessLevel } from "../explore-html-agent.js";
import { turnRegistry } from "../../services/debug/turn-registry.js";
import { makeReviewPageTool } from "./review-page-tool.js";
import { readHtmlBodyFromDisk } from "../html-io.js";
import { recordNodeObservationSnapshot } from "./node-observation.js";
import { logWarn } from "../../services/logger.js";
import { isQuizNode, validateQuizBodyHtml, describeQuizContractViolation } from "../sub-agent/quiz-guard.js";
import { buildHtmlDocument, buildVizHtmlDocument, cleanHtmlBody } from "../html-templates.js";
import {
  getNodeInputSchema,
  getNodeArgsSchema,
  searchHtmlInputSchema,
  searchHtmlArgsSchema,
  readHtmlRangeInputSchema,
  readHtmlRangeArgsSchema,
  editHtmlArgsSchema,
  exploreHtmlInputSchema,
  exploreHtmlArgsSchema,
} from "../tools-schemas.js";
import type { ToolContext } from "./context.js";
import type { ToolResult, AgentToolDef } from "./types.js";
import { buildSubAgentLlmConfig } from "./subagent-llm-config.js";
import { cleanupOrphanVizFiles } from "./utils.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const HTML_SIZE_LIMIT = 20_000; // 20KB — HTML body exceeding this will be truncated

/** P2: 回执文案随绑定搬家到 review-page-tool.ts；此处再导出保既有 import 可用。 */
export { formatReviewDisplay } from "./review-page-tool.js";

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * M13-D3：`get_node` 单独成组，**留 BASE 常驻**。
 *
 * 它是通用"读一个节点"的读取器（learning 对接进度 / batch grounding / recap 汇总 /
 * map-organize 都要用），description 只有 540 字节；把它一起搬进 Skill 会让
 * 「没有激活 html-authoring 的 turn」读不到节点。
 */
/** P0-1 observation 门辅助：读盘 stat 快照（mtime/size 廉价过滤，最终以 bodyHash 为准）。 */
async function statSnapshot(htmlPath: string): Promise<FileStatSnapshot> {
  try {
    const st = await fse.stat(htmlPath);
    return { mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return { mtimeMs: 0, size: 0 };
  }
}

/** P0-1：为一次成功读取建立观察（search/read/get(include_html)/explore 共用）。
 *  Design §3.2 v1f: record the digest of the actual file bytes (head + body),
 *  so a concurrent head-only writer also invalidates the observation. */
async function observeRead(
  ctx: ToolContext,
  nodeId: string,
  htmlFile: string,
  htmlPath: string,
): Promise<void> {
  try {
    const fullContent = await fse.readFile(htmlPath, "utf-8");
    const gate = new HtmlObservationGate(ctx.htmlObservationTurnStore);
    gate.observe(
      makeObservationKey(ctx.userId, nodeId, htmlFile),
      fullContent,
      await statSnapshot(htmlPath),
    );
  } catch (err) {
    logWarn("html-tools: observeRead could not record full-file observation", {
      nodeId,
      htmlFile,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

export function makeCoreHtmlTools(ctx: ToolContext): Record<string, AgentToolDef> {
  const { userId, dataDir, mapService } = ctx;

  return {
    // ========================================================================
    // 3. get_node
    // ========================================================================
    get_node: {
      description: "查询知识节点的完整信息。当你需要了解某个节点的详情（学习程度、子节点、HTML页面等）时使用，结果供你内部决策，不展示给用户。设置 include_html=true 可返回主HTML文件的body内容（大文件超过20KB会自动替换为DOM骨架摘要，不返回截断HTML——此时用 search_html 定位代码）。设置 include_structure=true 可返回DOM骨架摘要（了解页面结构），与include_html互斥。修复页面时推荐：include_structure → search_html → edit_html",
      inputSchema: getNodeInputSchema,
      readOnly: true,
      silent: true,
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const parsed = getNodeArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return { success: false, result: "error", display: `参数校验失败: ${parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}` };
        }
        const args = parsed.data;
        try {
          let node: Awaited<ReturnType<MapService["readNode"]>> | null = null;
          let observation: import("../../services/map/observation-tokens.js").NodeObservationSnapshot | null = null;
          try {
            const pair = await mapService.getNodeWithObservation(userId, args.node_id);
            node = pair.node;
            observation = pair.observation;
          } catch {
            node = null;
          }
          if (!node) {
            return { success: false, result: "error", display: `节点「${args.node_id}」不存在` };
          }

          const nodeDir = path.join(dataDir, userId, "nodes", args.node_id);
          const htmlFile = await findPrimaryHtmlFile(nodeDir, args.node_id);

          const data: Record<string, unknown> = {
            id: node.id,
            label: node.label,
            parent: node.parent,
            children: node.children,
            level: node.level,
            grade: node.grade,
            tags: node.tags,
            status: node.status,
            relations: node.relations,
            mastery: node.mastery,
            last_topic: node.last_topic,
            first_learn: node.first_learn,
            last_review: node.last_review,
            node_type: node.node_type,
            has_html: htmlFile !== null,
            html_file: htmlFile ?? undefined,
            html_files: node.html_files ?? (htmlFile ? [htmlFile] : []),
          };
          // Design §3.2: get_node records the C/S domains actually read from
          // the same protected read that produced the returned node data.
          if (observation) recordNodeObservationSnapshot(ctx, observation);

          if (args.include_html && htmlFile) {
            const htmlPath = path.join(nodeDir, htmlFile);
            const bodyContent = await readHtmlBodyFromDisk(htmlPath);
            if (bodyContent.length > HTML_SIZE_LIMIT) {
              // Program-level enforcement: return skeleton instead of truncated HTML.
              // Truncated HTML wastes context (20KB of partial code) and reasoning
              // models still get overwhelmed. Skeleton + search_html is the correct path.
              const skeletonResult = extractDomSkeleton(bodyContent);
              data.html_structure = skeletonResult.skeleton;
              data.html_structure_element_count = skeletonResult.elementCount;
              data.html_truncated = true;
              data.html_total_size = bodyContent.length;
              // display tells the LLM what happened and what to do next
              const truncationDisplay = `HTML文件过大（${bodyContent.length}字节），已自动返回DOM骨架摘要代替完整HTML。用 search_html 定位具体代码，用 read_html_range 读取代码段。`;
              return {
                success: true,
                result: "success",
                display: truncationDisplay,
                data,
              };
            } else {
              data.html_content = bodyContent;
              // P0-1: 小文件整读即观察（未降级骨架时）。大文件走 search/read 建观察。
              await observeRead(ctx, args.node_id, htmlFile, htmlPath);
            }
          }

          if (args.include_structure && htmlFile) {
            const htmlPath = path.join(nodeDir, htmlFile);
            const bodyContent = await readHtmlBodyFromDisk(htmlPath);
            const skeletonResult = extractDomSkeleton(bodyContent);
            data.html_structure = skeletonResult.skeleton;
            data.html_structure_element_count = skeletonResult.elementCount;
          }

          return {
            success: true,
            result: "success",
            data,
          };
        } catch (err) {
          return { success: false, result: "error", display: `查询失败: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
    },
  };
}

/**
 * M13：html 链 5 件改由 `html-authoring` 槽位在 **runN 懒加载**。
 *
 * 与旧 `makeHtmlTools` 的差异：
 *  ① 不再含 `get_node`（见 `makeCoreHtmlTools`）；
 *  ② P2：审核位由 `review_page` 顶替 `review_animation`，三档全注册（开关新语义：
 *     只管自动不管显式要求；`off` 门禁在工具 description 里）。老 D-M13-4 的
 *     `off` 删门随老工具下线而删除。
 */
export function makeHtmlChainTools(ctx: ToolContext): Record<string, AgentToolDef> {
  const { userId, dataDir, mapService, llmConfig, introGenerationMode, rawLog, abortSignal, parentTraceCtx, sessionId } = ctx;

  const tools: Record<string, AgentToolDef> = {
    // ========================================================================
    // 3a. search_html — 搜索 HTML 内容（带行号+上下文）
    // ========================================================================
    search_html: {
      description: `在节点的HTML文件中搜索包含特定文本的代码片段，返回匹配行及上下文（含行号）。修复页面时优先用此工具定位代码，避免加载完整HTML。

搜索策略（选对关键词减少匹配数，提高定位效率）：
- 中文文本（如"折射""筷子"）通常匹配最少，适合快速定位
- CSS 属性值（如"rotate(-12deg)""0.6s ease"）更精准
- 函数名（如"initChopstick"）在 JS 中更精准
- ID 名（如"anim-chopstick"）会匹配 CSS+JS+HTML 多处，匹配数多时按区域摘要选 read 范围
- 第一次搜索匹配太多时，换更具体的关键词重新搜索比逐段 read 更高效

命名规则（系统生成的 HTML 遵循以下约定）：
- 动画容器：id="anim-{keyword}"（如 anim-chopstick、anim-snell）
- Canvas 元素：id="{keyword}-canvas" 或 id="canvas-{keyword}"
- 独立 viz 页面：filename 用 "viz/{keyword}.html"
- 页面段落：id="section-{keyword}" 或 id="{keyword}"
- 交互按钮：class="btn-{action}" 或 id="btn-{keyword}"

匹配数多时结果会自动精简（只显示行号索引+区域分布），此时用 read_html_range 按行号读取完整代码段。`,
      inputSchema: searchHtmlInputSchema,
      readOnly: true,
      silent: true,
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const parsed = searchHtmlArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return { success: false, result: "error", display: `参数校验失败: ${parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}` };
        }
        const args = parsed.data;
        try {
          const node = await mapService.readNode(userId, args.node_id).catch(() => null);
          if (!node) {
            return { success: false, result: "error", display: `节点「${args.node_id}」不存在` };
          }

          const nodeDir = path.join(dataDir, userId, "nodes", args.node_id);
          // Determine HTML file to search
          let htmlFile: string | undefined = args.filename;
          if (!htmlFile) {
            const primary = await findPrimaryHtmlFile(nodeDir, args.node_id);
            if (!primary) {
              return { success: false, result: "error", display: `节点「${args.node_id}」没有HTML文件` };
            }
            htmlFile = primary;
          } else if (!isValidHtmlFilename(htmlFile)) {
            return { success: false, result: "error", display: "filename 参数不合法", detail: "禁止包含 '..' 或绝对路径，仅允许如 'viz/xxx.html' 格式" };
          }

          const htmlPath = path.join(nodeDir, htmlFile);
          if (!(await fse.pathExists(htmlPath))) {
            return { success: false, result: "error", display: `HTML文件「${htmlFile}」不存在` };
          }

          const bodyContent = await readHtmlBodyFromDisk(htmlPath);

          const result = searchInHtml(bodyContent, args.query, {
            contextLines: args.context_lines,
            caseSensitive: args.case_sensitive,
            maxMatches: args.max_matches,
          });

          // P0-1: 搜索即观察（成功读到 body 就记；零匹配也记——"确认过不存在"同样是观察）。
          await observeRead(ctx, args.node_id, htmlFile, htmlPath);

          if (result.totalMatches === 0) {
            return {
              success: true,
              result: "success",
              display: `未找到匹配「${args.query}」的代码`,
              data: { matches: [], totalMatches: 0, truncated: false },
            };
          }

          // Select detail level based on match count
          const effectiveMax = args.max_matches ?? 5;
          const level = selectDetailLevel(result.totalMatches, effectiveMax);
          const detail = formatSearchDetail(result, level, args.query);

          // P1-7: data 加全量簇（密度优先），供模型程序化选"最密集簇"。
          // toModelOutput 不动（仍只给 detail，防 double-encode）；inputSchema/
          // description 不动（不碰录制 hash）。
          return {
            success: true,
            result: "success",
            display: `找到 ${result.totalMatches} 个匹配「${args.query}」的代码${result.truncated ? "（已截断）" : ""}`,
            data: {
              matches: result.matches,
              totalMatches: result.totalMatches,
              truncated: result.truncated,
              clusters: clusterMatchLines(result.allMatchLineNums),
            },
            detail,
          };
        } catch (err) {
          return { success: false, result: "error", display: `搜索失败: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
      // Only send the formatted detail to the LLM — not the full ToolResult JSON
      // (which would double-encode the same content via detail + data.matches[].context)
      toModelOutput: async ({ output }: { output: ToolResult }) => {
        if (!output.success) {
          return { type: "text" as const, value: `搜索失败: ${output.display}` };
        }
        const totalMatches = (output.data as Record<string, unknown>)?.totalMatches as number | undefined;
        if (totalMatches === 0) {
          return { type: "text" as const, value: output.display ?? "未找到匹配" };
        }
        return { type: "text" as const, value: output.detail ?? output.display ?? "搜索完成" };
      },
    },

    // ========================================================================
    // 3b. read_html_range — 按行号读取 HTML 代码段
    // ========================================================================
    read_html_range: {
      description: `读取节点HTML文件中指定行号范围的内容。search_html 找到目标后，如需查看完整代码块可用此工具。最多返回150行或6000字符（先到先停，硬上限200行/8000字符）。`,
      readOnly: true,
      silent: true,
      inputSchema: readHtmlRangeInputSchema,
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const parsed = readHtmlRangeArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return { success: false, result: "error", display: `参数校验失败: ${parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}` };
        }
        const args = parsed.data;
        try {
          if (args.start_line > args.end_line) {
            return { success: false, result: "error", display: "start_line 不能大于 end_line" };
          }

          const node = await mapService.readNode(userId, args.node_id).catch(() => null);
          if (!node) {
            return { success: false, result: "error", display: `节点「${args.node_id}」不存在` };
          }

          const nodeDir = path.join(dataDir, userId, "nodes", args.node_id);
          let htmlFile: string | undefined = args.filename;
          if (!htmlFile) {
            const primary = await findPrimaryHtmlFile(nodeDir, args.node_id);
            if (!primary) {
              return { success: false, result: "error", display: `节点「${args.node_id}」没有HTML文件` };
            }
            htmlFile = primary;
          } else if (!isValidHtmlFilename(htmlFile)) {
            return { success: false, result: "error", display: "filename 参数不合法", detail: "禁止包含 '..' 或绝对路径，仅允许如 'viz/xxx.html' 格式" };
          }

          const htmlPath = path.join(nodeDir, htmlFile);
          if (!(await fse.pathExists(htmlPath))) {
            return { success: false, result: "error", display: `HTML文件「${htmlFile}」不存在` };
          }

          const bodyContent = await readHtmlBodyFromDisk(htmlPath);

          const result = readHtmlRange(bodyContent, args.start_line, args.end_line);

          // P0-1: 读即观察（成功读到 body 就记）。
          await observeRead(ctx, args.node_id, htmlFile, htmlPath);

          // P1: tell the model which budget bound the read so it can adapt
          // (narrow the window for chars, page for lines).
          const truncationNote = result.truncatedBy === "chars"
            ? " [已截断：达6000字符上限，请缩小行号窗口]"
            : result.truncatedBy === "lines"
              ? " [已截断至150行]"
              : "";
          return {
            success: true,
            result: "success",
            display: `读取 line ${result.startLine}-${result.endLine}（共${result.totalLines}行）${truncationNote}`,
            data: {
              lines: result.lines,
              startLine: result.startLine,
              endLine: result.endLine,
              totalLines: result.totalLines,
              truncated: result.truncated,
              truncatedBy: result.truncatedBy,
              returnedChars: result.returnedChars,
            },
          };
        } catch (err) {
          return { success: false, result: "error", display: `读取失败: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
      // Only send the code content to the LLM — not the full ToolResult JSON wrapper.
      // P0-2: 截断时必须把 footer（行范围+总数+截断原因+续读指引）拼进模型文本，
      // 否则模型会基于不全代码编 old_string，白白贡献 errorCode 8。
      toModelOutput: async ({ output }: { output: ToolResult }) => {
        if (!output.success) {
          return { type: "text" as const, value: `读取失败: ${output.display}` };
        }
        const data = output.data as Record<string, unknown> | undefined;
        const lines = data?.lines as string | undefined;
        const body = lines ?? output.display ?? "读取完成";
        const truncatedBy = data?.truncatedBy as "lines" | "chars" | null | undefined;
        if (truncatedBy === "chars" || truncatedBy === "lines") {
          const startLine = data?.startLine as number | undefined;
          const endLine = data?.endLine as number | undefined;
          const totalLines = data?.totalLines as number | undefined;
          const range = startLine !== undefined && endLine !== undefined
            ? `Lines ${startLine}-${endLine}` : "本次读取";
          const total = totalLines !== undefined ? ` (total ${totalLines} body lines)` : "";
          const reason = truncatedBy === "chars"
            ? "已截断：达 6000 字符上限"
            : "已截断：达 150 行上限";
          return {
            type: "text" as const,
            value: `${body}\n\n[${range}${total}，${reason}，内容不全。请缩小行号窗口分段读取后再编 old_string。]`,
          };
        }
        return { type: "text" as const, value: body };
      },
    },

    // ========================================================================
    // 10. edit_html — 修改已有 HTML 文件（通用，借鉴 Claude Code Edit Tool）
    // ========================================================================
    edit_html: {
      description: `修改节点已有的 HTML 文件内容。当需要修复或改进已有页面/可视化时使用。
你必须先了解当前文件内容，再精确指定要替换的代码片段。
- 小文件（<20KB）：可用 get_node(include_html=true) 一次查看完整内容
- 大文件（≥20KB）：用 search_html 定位代码 + read_html_range 查看上下文（不要用 get_node(include_html=true)，会被截断）
- old_string 必须精确匹配文件中的内容（包括缩进和空格）
- old_string 在文件中必须是唯一的，除非设置 replace_all=true
- 如果修改幅度很大，可以分多次调用

文件类型与 filename 参数：
- 修改 viz 动画：filename 填 "viz/viz_id.html"（如 "viz/reflection-demo.html"）
- 修改节点主页面：filename 可省略（默认主 HTML 文件）
- 每个节点的 HTML 文件结构：
  - 主页面：{node_id}.html — 包含文字内容 + 嵌入 viz 动画的 iframe
  - viz 动画：viz/{viz_id}.html — 独立的可视化 HTML，被主页面的 iframe 引用

viz 动画与主页面的关系：
- 主页面通过 <iframe src="viz/{viz_id}.html"> 嵌入 viz 动画
- 修改 viz 动画的代码（样式、交互、逻辑）→ 用 edit_html(filename="viz/{viz_id}.html")
- 修改主页面的文字内容（不涉及动画逻辑）→ 用 edit_html（省略 filename）
- 不要在主页面中修改 iframe 内的代码，iframe 内容是独立的 viz 文件
- 修改 viz 动画时，iframe src 中的文件名不变，无需更新主页面

重要约束（对齐 Claude Code Edit tool）：
- 你必须先读取当前文件内容再进行编辑（小文件可用 get_node(include_html=true)，大文件用 search_html + read_html_range）
- old_string 必须精确匹配文件中的内容，包括缩进和空格
- 如果 old_string 在文件中出现多次，要么提供更多上下文使其唯一，要么设置 replace_all=true
- replace_all=true 适用于重命名变量、批量替换类名等场景
- new_string 叙述文本须遵守系统提示词语言守则：禁用误插英文单词（如 where→哪里），混用会被系统拦截（代码/标签/类名原文不动）
- 修改成功后，在最终回复末尾用[页面标题](工具结果中的link)给出可点击链接（link照抄工具结果，不要改写URL）`,
      mapDirty: true,
      inputSchema: jsonSchema({
        type: "object" as const,
        properties: {
          node_id: { type: "string" as const, description: "节点ID" },
          filename: { type: "string" as const, description: "HTML 文件名（不含路径），默认为主 HTML 文件。viz 文件用 viz/viz_id.html 格式" },
          old_string: { type: "string" as const, description: "需要替换的原始代码片段，必须精确匹配文件中的内容（包括缩进和空格）" },
          new_string: { type: "string" as const, description: "替换后的新代码片段" },
          replace_all: { type: "boolean" as const, description: "是否替换所有匹配项（默认 false）。当 old_string 出现多次时必须设为 true" },
        },
        required: ["node_id", "old_string", "new_string"],
        additionalProperties: false,
      }),
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const parsed = editHtmlArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return { success: false, result: "error", display: `参数校验失败: ${parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}` };
        }
        const args = parsed.data;
        try {
          if (!isValidNodeId(args.node_id)) {
            return { success: false, result: "error", display: "节点ID格式错误", detail: `正确格式如 math、grade4-vocab，只能小写字母和连字符，每段可含数字但必须字母开头。收到: "${args.node_id}"` };
          }

          const nodeDir = path.join(dataDir, userId, "nodes", args.node_id);
          if (!await fse.pathExists(nodeDir)) {
            return { success: false, result: "error", display: `节点「${args.node_id}」不存在` };
          }

          // Resolve filename: viz/xxx.html or primary HTML
          const isVizFile = args.filename?.startsWith("viz/") ?? false;

          // Validate filename for path traversal
          if (args.filename && !isValidHtmlFilename(args.filename)) {
            return { success: false, result: "error", display: "filename 参数不合法", detail: "禁止包含 '..' 或绝对路径，仅允许如 'viz/xxx.html' 格式" };
          }

          // Single-file mode: reject viz file edits
          if (introGenerationMode === "single-file" && isVizFile) {
            return {
              success: false,
              result: "error",
              display: "单文件模式下不使用 viz 子目录",
              detail: "请用 edit_html 编辑主页面中的动画容器，不要使用 viz/ 路径",
            };
          }

          let htmlFilePath: string;
          let htmlFileName: string;

          if (args.filename) {
            htmlFileName = args.filename;
            htmlFilePath = path.join(nodeDir, args.filename);
          } else {
            const primaryHtml = await findPrimaryHtmlFile(nodeDir, args.node_id);
            if (!primaryHtml) {
              return { success: false, result: "error", display: `节点「${args.node_id}」没有 HTML 文件` };
            }
            htmlFileName = primaryHtml;
            htmlFilePath = path.join(nodeDir, primaryHtml);
          }

          if (!await fse.pathExists(htmlFilePath)) {
            if (isVizFile) {
              return {
                success: false,
                result: "error",
                display: `可视化文件 ${args.filename} 不存在`,
                detail: "请先调用 generate_viz 生成此可视化",
              };
            }
            return { success: false, result: "error", display: `HTML 文件 ${htmlFileName} 不存在` };
          }

          // Read current HTML and extract body content
          // P0-4 保真：不 trim（与 readHtmlBodyFromDisk 一致，行号与盘上字节对齐）。
          const currentHtml = await fse.readFile(htmlFilePath, "utf-8");
          const bodyMatch = currentHtml.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
          const existingBody = bodyMatch ? bodyMatch[1] : cleanHtmlBody(currentHtml);

          // P0-1 observation 门（strict）：无观察 / 盘上已变一律拒绝，fail-closed。
          // key 粒度是展示页（归一后的 htmlFileName）；hash 只对 body。
          // 文案只进 display/detail，不改 result:"error" 形状，前端卡片零改。
          {
            const gate = new HtmlObservationGate(ctx.htmlObservationTurnStore);
            const check = gate.requireFresh(
              makeObservationKey(userId, args.node_id, htmlFileName),
              currentHtml,
              await statSnapshot(htmlFilePath),
            );
            if (!check.ok) {
              const code = check.code === "FS_NOT_OBSERVED" ? "FS_NOT_OBSERVED" : "FS_STALE_VERSION";
              return {
                success: false,
                result: "error",
                display: `编辑 HTML 被拒绝（${code}）：${check.remedy}`,
              };
            }
          }

          // Apply edit with validation
          const editResult = applyEditWithValidation(existingBody, {
            old_string: args.old_string,
            new_string: args.new_string,
            replace_all: args.replace_all,
          });

          if (!editResult.success) {
            // P0-3: 多匹配行号已由引擎 message 给出（body Lx、Ly…），此处不再附 500 字
            // 头部片段——它常把 head 噪音塞给模型，不如行号+search 簇有效。
            // errorCode 保持 1/2/8/9 不变（避免 breaking）。
            return {
              success: false,
              result: "error",
              display: `编辑 HTML 失败: ${editResult.display}`,
              detail: editResult.errorCode ? `错误代码: ${editResult.errorCode}` : undefined,
            };
          }

          // 题页结构契约 parity（对齐子 agent edit_html 守卫＋零 data-q-id 拦截）：
          // quiz/exercise 节点落盘前校验新正文。viz 文件不触发。
          if (!isVizFile) {
            try {
              const nodeJson = await fse.readJson(path.join(nodeDir, "node.json"));
              if (isQuizNode(nodeJson.node_type ?? "")) {
                const validation = validateQuizBodyHtml(editResult.result);
                if (!validation.ok) {
                  return { success: false, result: "error", display: describeQuizContractViolation(validation) };
                }
              }
            } catch (err) {
              // node.json 读失败，fail-open（同子 agent 守卫现状）
              logWarn("html-tools: edit_html quiz-contract check skipped, node.json unreadable", {
                userId, nodeId: args.node_id,
                err: err instanceof Error ? err.message : String(err),
              });
            }
          }

          // Extract title from existing HTML
          const titleMatch = currentHtml.match(/<title[^>]*>([^<]*)<\/title>/i);
          const title = titleMatch?.[1] ?? args.node_id;

          // Re-wrap with appropriate document builder
          let newFullHtml: string;
          if (isVizFile) {
            newFullHtml = buildVizHtmlDocument(title, editResult.result);
          } else {
            newFullHtml = buildHtmlDocument(title, editResult.result, args.node_id, htmlFileName);
          }

          // Write via mapService for primary HTML, direct fs for viz
          if (isVizFile) {
            await fse.writeFile(htmlFilePath, newFullHtml, "utf-8");
          } else {
            await mapService.addHtmlFile(userId, args.node_id, htmlFileName, newFullHtml);
          }

          // P0-1: 写盘成功后刷新观察（自写不算过期）。body 取 edit 结果（重包前），
          // stat 取写后最新（mtime 已变）。
          {
            const gate = new HtmlObservationGate(ctx.htmlObservationTurnStore);
            gate.observe(
              makeObservationKey(userId, args.node_id, htmlFileName),
              newFullHtml,
              await statSnapshot(htmlFilePath),
            );
          }

          // Clean up orphan viz files if we edited a viz
          if (isVizFile) {
            const vizDir = path.join(nodeDir, "viz");
            await cleanupOrphanVizFiles(nodeDir, vizDir);
          }

          const url = isVizFile
            ? `/api/pages/${userId}/${args.node_id}/${htmlFileName}`
            : `/api/pages/${userId}/${args.node_id}/${htmlFileName}`;

          // Warn if new_string contains LaTeX inside <script> — KaTeX won't process it
          const hasScriptAndLatex = /<script/i.test(args.new_string) &&
            /\$[^$]+\$/.test(args.new_string) &&
            /\\|\^|_|\\frac|\\sqrt|\\pm|\\times|\\div/.test(args.new_string);
          const latexInScriptHint = hasScriptAndLatex
            ? "\nNote: new code contains LaTeX ($...$) inside a <script> block. The page template uses a MutationObserver to automatically detect and re-render LaTeX in new DOM content, so explicit renderMath() calls are optional. If you want to force immediate rendering, call renderMath(element) after the DOM modification."
            : undefined;

          return {
            success: true,
            result: "success",
            display: `HTML 已修改: ${editResult.display}`,
            detail: latexInScriptHint,
            // B0：键名与 create_node/update_node 对齐为 link——agent-flow SSE 透传
            // 与工具卡片只认 data.link（url 到此会被丢弃）。
            data: { filename: htmlFileName, link: url },
            updated_nodes: [args.node_id],
          };
        } catch (err) {
          return { success: false, result: "error", display: `编辑 HTML 失败: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
    },

    // ========================================================================
    // 10b. insert_html — 按 body 行号插入（动画注入/脚本追加类任务首选）
    // ========================================================================
    insert_html: {
      description: `在节点 HTML 文件的指定 body 行号处插入新代码（body 行号：search_html/read_html_range 给出的行号，
与 edit_html 同坐标系）。动画注入、脚本尾部追加类任务优先用它（无需凑 old_string，
天然避开唯一性难题）。insert_line 是 body 0-based“插在该行之前”：0=文首，=总行数=文末，
范围外拒绝。viz 文件拒绝（与 edit_html 同规则：单文件模式不用 viz）。
new_string 单次 ≤200 行且 ≤8000 字符，超量请拆次。题页同样过结构契约。
先读后写门与 edit_html 同规（先 search_html/read_html_range 定位，否则 FS_NOT_OBSERVED）。`,
      mapDirty: true,
      inputSchema: jsonSchema({
        type: "object" as const,
        properties: {
          node_id: { type: "string" as const, description: "节点ID" },
          filename: { type: "string" as const, description: "HTML 文件名（不含路径），默认为主 HTML 文件。viz 路径会被拒绝（单文件模式不用 viz）" },
          insert_line: { type: "number" as const, description: "body 0-based 行号：new_string 插在该行之前。0=文首，=总行数=文末" },
          new_string: { type: "string" as const, description: "要插入的新代码片段（单次 ≤200 行且 ≤8000 字符）" },
        },
        required: ["node_id", "insert_line", "new_string"],
        additionalProperties: false,
      }),
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const schema = z.object({
          node_id: z.string(),
          filename: z.string().optional(),
          insert_line: z.number().int().min(0),
          new_string: z.string().min(1),
        });
        const parsed = schema.safeParse(rawArgs);
        if (!parsed.success) {
          return { success: false, result: "error", display: `参数校验失败: ${parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}` };
        }
        const args = parsed.data;
        try {
          if (!isValidNodeId(args.node_id)) {
            return { success: false, result: "error", display: "节点ID格式错误", detail: `正确格式如 math、grade4-vocab，只能小写字母和连字符，每段可含数字但必须字母开头。收到: "${args.node_id}"` };
          }

          const nodeDir = path.join(dataDir, userId, "nodes", args.node_id);
          if (!await fse.pathExists(nodeDir)) {
            return { success: false, result: "error", display: `节点「${args.node_id}」不存在` };
          }

          const isVizFile = args.filename?.startsWith("viz/") ?? false;
          if (args.filename && !isValidHtmlFilename(args.filename)) {
            return { success: false, result: "error", display: "filename 参数不合法", detail: "禁止包含 '..' 或绝对路径，仅允许如 'viz/xxx.html' 格式" };
          }
          // P1-5：insert 仅支持主文件（多文件已废弃，见分析文档 §5.1）
          if (isVizFile) {
            return {
              success: false,
              result: "error",
              display: "insert_html 不支持 viz 子目录（单文件模式不用 viz）",
              detail: "请用 insert_html 在主页面 body 行号处插入；viz 遗留文件只读",
            };
          }

          let htmlFilePath: string;
          let htmlFileName: string;
          if (args.filename) {
            htmlFileName = args.filename;
            htmlFilePath = path.join(nodeDir, args.filename);
          } else {
            const primaryHtml = await findPrimaryHtmlFile(nodeDir, args.node_id);
            if (!primaryHtml) {
              return { success: false, result: "error", display: `节点「${args.node_id}」没有 HTML 文件` };
            }
            htmlFileName = primaryHtml;
            htmlFilePath = path.join(nodeDir, primaryHtml);
          }

          if (!await fse.pathExists(htmlFilePath)) {
            return { success: false, result: "error", display: `HTML 文件 ${htmlFileName} 不存在` };
          }

          // P0-1 observation 门（与 edit_html 同规）
          const currentHtml = await fse.readFile(htmlFilePath, "utf-8");
          const bodyMatch = currentHtml.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
          const existingBody = bodyMatch ? bodyMatch[1] : cleanHtmlBody(currentHtml);
          {
            const gate = new HtmlObservationGate(ctx.htmlObservationTurnStore);
            const check = gate.requireFresh(
              makeObservationKey(userId, args.node_id, htmlFileName),
              currentHtml,
              await statSnapshot(htmlFilePath),
            );
            if (!check.ok) {
              const code = check.code === "FS_NOT_OBSERVED" ? "FS_NOT_OBSERVED" : "FS_STALE_VERSION";
              return {
                success: false,
                result: "error",
                display: `插入 HTML 被拒绝（${code}）：${check.remedy}`,
              };
            }
          }

          // 行列校验（body 行号域）+ new_string 预算（§5.5：200 行/8000 字）
          const bodyLines = existingBody === "" ? [] : existingBody.split("\n");
          const totalLines = bodyLines.length;
          if (args.insert_line > totalLines) {
            return {
              success: false,
              result: "error",
              display: `insert_line 越界：body 共 ${totalLines} 行，insert_line=${args.insert_line} 应在 [0, ${totalLines}] 内（0=文首，${totalLines}=文末）`,
            };
          }
          const newLines = args.new_string.split("\n");
          if (newLines.length > 200 || Buffer.byteLength(args.new_string, "utf-8") > 8000) {
            return {
              success: false,
              result: "error",
              display: `new_string 超预算（单次 ≤200 行且 ≤8000 字符，实际 ${newLines.length} 行）：请拆成多次 insert_html`,
            };
          }

          const nextBody = [...bodyLines.slice(0, args.insert_line), ...newLines, ...bodyLines.slice(args.insert_line)].join("\n");

          // 题页结构契约（与 edit_html 同规；viz 已拒，此处全量校验）
          try {
            const nodeJson = await fse.readJson(path.join(nodeDir, "node.json"));
            if (isQuizNode(nodeJson.node_type ?? "")) {
              const validation = validateQuizBodyHtml(nextBody);
              if (!validation.ok) {
                return { success: false, result: "error", display: describeQuizContractViolation(validation) };
              }
            }
          } catch (err) {
            logWarn("html-tools: insert_html quiz-contract check skipped, node.json unreadable", {
              userId, nodeId: args.node_id,
              err: err instanceof Error ? err.message : String(err),
            });
          }

          const titleMatch = currentHtml.match(/<title[^>]*>([^<]*)<\/title>/i);
          const title = titleMatch?.[1] ?? args.node_id;
          const newFullHtml = buildHtmlDocument(title, nextBody, args.node_id, htmlFileName);
          await mapService.addHtmlFile(userId, args.node_id, htmlFileName, newFullHtml);

          // 写后刷新观察（自写不算过期）
          {
            const gate = new HtmlObservationGate(ctx.htmlObservationTurnStore);
            gate.observe(
              makeObservationKey(userId, args.node_id, htmlFileName),
              newFullHtml,
              await statSnapshot(htmlFilePath),
            );
          }

          const url = `/api/pages/${userId}/${args.node_id}/${htmlFileName}`;
          return {
            success: true,
            result: "success",
            display: `HTML 已插入：body 第 ${args.insert_line} 行之前插入 ${newLines.length} 行（共${totalLines}→${totalLines + newLines.length}行）`,
            data: { filename: htmlFileName, link: url, insert_line: args.insert_line, inserted_lines: newLines.length },
            updated_nodes: [args.node_id],
          };
        } catch (err) {
          return { success: false, result: "error", display: `插入 HTML 失败: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
    },

    // ========================================================================
    // 13. explore_html — 只读子代理探索 HTML
    // ========================================================================
    explore_html: {
      description: `派一个只读子代理深入探索节点的HTML内容，根据语义描述定位代码位置。子代理多轮搜索（独立上下文，不占主代理上下文），只返回最终定位结果+行号上下文。
当 search_html 找不到目标（命名不符合规则、HTML非系统生成）或用户描述模糊无法推断搜索关键词时使用。
探索深度：quick=3步, medium=6步, very thorough=10步`,
      inputSchema: exploreHtmlInputSchema,
      readOnly: true,
      silent: true,
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const parsed = exploreHtmlArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return { success: false, result: "error", display: `参数校验失败: ${parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}` };
        }
        const args = parsed.data;

        // Validate filename for path traversal
        if (args.filename && !isValidHtmlFilename(args.filename)) {
          return { success: false, result: "error", display: "filename 参数不合法", detail: "禁止包含 '..' 或绝对路径，仅允许如 'viz/xxx.html' 格式" };
        }

        // Need LLM config to create model for sub-agent
        if (!llmConfig || !llmConfig.api_key) {
          return { success: false, result: "error", display: "explore_html 需要 LLM 配置才能运行子代理" };
        }

        try {
          const effectiveLlmConfig = buildSubAgentLlmConfig(llmConfig);
          const model = createModel(effectiveLlmConfig);

          const result = await runExploreHtmlAgent({
            userId,
            dataDir,
            nodeId: args.node_id,
            task: args.task,
            filename: args.filename,
            thoroughness: args.thoroughness as ThoroughnessLevel | undefined,
            model,
            maxOutputTokens: effectiveLlmConfig.max_tokens || DEFAULT_MAX_OUTPUT_TOKENS,
            abortSignal,
            rawLog,
            // M7-T0：turn 根 span 透传 → 子 agent 挂 childSpan（谱系不断链）
            ...(parentTraceCtx ? { parentTraceCtx } : {}),
            // M7-T1：会话归属透传（父 = 主 agent = 会话）
            ...(sessionId ? { sessionId, parentAgentId: sessionId } : {}),
            llmConfigMeta: {
              protocol: effectiveLlmConfig.protocol,
              model: effectiveLlmConfig.model,
              baseUrl: effectiveLlmConfig.base_url,
            },
            // Attach the sub-agent's internal LLM-vs-tool timing to the parent
            // turn's timeline, so a slow explore_html call can be diagnosed
            // as "LLM inside the sub-agent" vs "internal tool execution".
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

          if (!result.success) {
            return { success: false, result: "error", display: result.report };
          }

          // P0-1: explore 成功即观察（回报告时记"已定位该页"，hash 取执行后盘上 body）。
          // filename 缺席时按展示页解析（与 search/read 同规则）。
          try {
            const nodeDir = path.join(dataDir, userId, "nodes", args.node_id);
            let exploreFile = args.filename;
            if (!exploreFile) {
              exploreFile = await findPrimaryHtmlFile(nodeDir, args.node_id) ?? undefined;
            }
            if (exploreFile) {
              const explorePath = path.join(nodeDir, exploreFile);
              if (await fse.pathExists(explorePath)) {
                await observeRead(ctx, args.node_id, exploreFile, explorePath);
              }
            }
          } catch {
            // 观察失败永不阻断主流程（fail-open：门缺记录时 strict 拒绝，但 explore 本身成功）
          }

          return {
            success: true,
            result: "success",
            display: `子代理探索完成（${result.durationMs}ms）`,
            detail: result.report,
            data: {
              report: result.report,
              duration_ms: result.durationMs,
              token_usage: result.tokenUsage,
            },
          };
        } catch (err) {
          return { success: false, result: "error", display: `explore_html 失败: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
      // Only send the sub-agent's report text to the LLM — not the full ToolResult JSON
      toModelOutput: async ({ output }: { output: ToolResult }) => {
        if (!output.success) {
          return { type: "text" as const, value: `探索失败: ${output.display}` };
        }
        return { type: "text" as const, value: output.detail ?? output.display ?? "探索完成" };
      },
    },

    // ========================================================================
    // 14. review_page — 通用子 Agent 审核（P2，顶替 review_animation 注册位）
    // ========================================================================
    review_page: makeReviewPageTool(ctx),
  };

  // P2 开关新语义：三档全注册 review_page（定案"只管自动，不管显式要求"）。
  // `off` 的门禁在工具 description 里（模型自律 + 台账审计），不再删工具。
  // 老 D-M13-4 的 delete 随 review_animation 下线而删除。

  return tools;
}
