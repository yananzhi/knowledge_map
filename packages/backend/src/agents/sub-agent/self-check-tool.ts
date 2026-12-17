/**
 * self-check-tool.ts — page-gen 子 agent 的 Playwright 自检工具（S7b）。
 *
 * page-gen 生成页面后调 self_check 工具，用 validateHtmlWithPlaywright 做结构校验
 * （JS 错误/控制台错误/CSS 警告/DOM 错误/零尺寸容器）。准但慢，由 selfCheckMode 开关
 * 控制（S7a 加的 config 字段）：off 不自检 / auto 默认自检 / always 强制自检通过才算完成。
 *
 * 设计要点：
 * - 走 AI SDK 原生 aiTool（与 shared-html-tools 一致），子 agent spec.buildTools 返回
 * - htmlPath 通过 getHtmlPath 闭包获取（page-gen 的 htmlPath 在运行时才确定）
 * - 运行时来自工程内 vendor/ms-playwright；不可用时返回「自检未执行」，
 *   不把基础设施故障伪装成页面问题（也不会让模型反复 edit_html）
 * - 超时复用 validation_timeout_ms（guardConfig.timeouts.validationTimeoutMs）
 */

import { tool as aiTool, zodSchema } from "ai";
import { z } from "zod";
import { validateHtmlWithPlaywright } from "../validate-html.js";

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

export const selfCheckToolSchema = z.object({
  /** 只读指定行号范围校验（可选，默认校验整页）。
   *  当前实现忽略此参数，始终校验整页——预留供未来精细化校验。 */
  focus_section: z.string().optional().describe("重点关注区域（如 anim-canvas），可选"),
});

// ---------------------------------------------------------------------------
// Tool factory
// ---------------------------------------------------------------------------

/** 返回当前 HTML 文件绝对路径（page-gen 运行时确定，闭包捕获） */
export type GetHtmlPath = () => Promise<string>;

/** 构建 self_check 工具定义。
 *  @param getHtmlPath - 返回当前 HTML 文件绝对路径的回调
 *  @param opts.requireVizIntent - 是否要求 `data-viz-intent`（**按 visual_review_mode 条件化**，S6.3）。
 *         回调式：调用方在自检发生时按当时配置求值，避免把开关烤死在工具构造期。
 *  @returns self_check tool（AI SDK 原生 tool，供 spec.buildTools 返回） */
export function buildSelfCheckTool(
  getHtmlPath: GetHtmlPath,
  opts: { readonly requireVizIntent?: () => boolean } = {},
) {
  // 浏览器运行时不可用时，本次子 agent run 内不再反复尝试/反复让模型改页面。
  let runtimeUnavailableHint: string | null = null;
  return {
    self_check: aiTool({
      description: "用 Playwright 校验已生成的 HTML 页面结构（JS 错误/控制台错误/CSS 警告/零尺寸容器/DOM 错误）。生成页面后必须调用此工具自检。返回 passed=true 表示通过，false 表示有问题需修复。",
      inputSchema: zodSchema(selfCheckToolSchema),
      execute: async (args: z.infer<typeof selfCheckToolSchema>) => {
        if (runtimeUnavailableHint !== null) {
          return `⚠️ 自检未执行：${runtimeUnavailableHint}\n这不是页面问题，请不要修改页面。`;
        }

        const htmlPath = await getHtmlPath();
        const result = await validateHtmlWithPlaywright(htmlPath, {
          requireVizIntent: opts.requireVizIntent?.() === true,
        });

        if (result.skipped) {
          runtimeUnavailableHint = result.skipHint;
          return `⚠️ 自检未执行：${result.skipHint}\n这不是页面问题，请不要修改页面；本次任务内不再重复自检。`;
        }

        if (result.passed) {
          return `✅ 自检通过：HTML 结构校验无误${args.focus_section ? `（关注区域：${args.focus_section}）` : ""}`;
        }

        // 收集所有错误，给 LLM 看以便修复
        const errors: string[] = [];
        if (result.jsErrors.length > 0) {
          errors.push(`JS 错误（${result.jsErrors.length}）：\n${result.jsErrors.map(e => `- ${e}`).join("\n")}`);
        }
        if (result.consoleErrors.length > 0) {
          errors.push(`控制台错误（${result.consoleErrors.length}）：\n${result.consoleErrors.map(e => `- ${e}`).join("\n")}`);
        }
        if (result.domErrors.length > 0) {
          errors.push(`DOM 错误（${result.domErrors.length}）：\n${result.domErrors.map(e => `- ${e}`).join("\n")}`);
        }
        if (result.cssWarnings.length > 0) {
          errors.push(`CSS 警告（${result.cssWarnings.length}）：\n${result.cssWarnings.map(e => `- ${e}`).join("\n")}`);
        }

        return `❌ 自检失败：发现 ${errors.length} 类问题\n\n${errors.join("\n\n")}\n\n请用 edit_html 修复上述问题后重新自检。`;
      },
    }),
  };
}
