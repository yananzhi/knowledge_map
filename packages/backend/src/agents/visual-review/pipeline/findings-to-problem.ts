/**
 * findings-to-problem.ts — 把 findings 渲染成"给修复者看的 problem 文本"（S3.2）。**纯函数**。
 *
 * 为什么要单独一步：修复走 `runReviewAnimationAgent({problem})`——它只认一段**自然语言
 * 问题描述**。findings 是结构化数据，必须翻译成"改哪个容器、哪儿不对、应该怎样、怎么改"。
 *
 * 三条要求：
 *  1. **按严重度排序**（high 在前）：修的人/模型先看要紧的；且若因超长被截断，
 *     被丢掉的是低危而不是高危。
 *  2. **可定位**：带上容器 id、意图条款、帧号——否则修复者不知道改哪儿。
 *  3. **换行与结构标记必须清洗**：这段文本会被拼进修复 prompt，
 *     而 findings 的内容**间接来自模型**（它看了页面代码），属于不可信文本。
 */

import type { VisualFinding } from "../critic/types.js";
import { sanitizeUntrustedText } from "../critic/prompt.js";

/** 只有达到这个严重度才值得动页面。 */
export const FIX_WORTHY_SEVERITIES: readonly VisualFinding["severity"][] = ["high", "medium"];

const SEVERITY_ORDER: Record<VisualFinding["severity"], number> = { high: 0, medium: 1, low: 2 };
const SEVERITY_LABEL: Record<VisualFinding["severity"], string> = {
  high: "严重",
  medium: "中等",
  low: "轻微",
};

/** problem 文本长度上限（防把整个 findings 塞爆修复 prompt）。 */
export const MAX_PROBLEM_CHARS = 4_000;

/** 该 finding 是否值得触发修复。 */
export function isFixWorthy(f: VisualFinding): boolean {
  return FIX_WORTHY_SEVERITIES.includes(f.severity);
}

/** 挑出值得修的 findings（不改原数组顺序）。 */
export function selectFixWorthy(findings: readonly VisualFinding[]): VisualFinding[] {
  return findings.filter(isFixWorthy);
}

/** 按严重度排序（high → medium → low），同级保持原顺序（稳定排序）。 */
export function sortBySeverity(findings: readonly VisualFinding[]): VisualFinding[] {
  return findings
    .map((f, i) => ({ f, i }))
    .sort((a, b) => SEVERITY_ORDER[a.f.severity] - SEVERITY_ORDER[b.f.severity] || a.i - b.i)
    .map((x) => x.f);
}

function renderOne(f: VisualFinding, index: number): string {
  const where = f.target === "__fullpage__" ? "整页" : `容器 ${sanitizeUntrustedText(f.target, 60)}`;
  const frame = f.frameIndex !== undefined ? `，第 ${f.frameIndex + 1} 帧` : "";
  const intent =
    f.intentClause !== undefined ? `\n   违背的意图：${sanitizeUntrustedText(f.intentClause)}` : "";
  return [
    `${index + 1}. [${SEVERITY_LABEL[f.severity]}·${f.kind}] ${where}${frame}${intent}`,
    `   画面上看到的：${sanitizeUntrustedText(f.observed, 400)}`,
    `   应该是：${sanitizeUntrustedText(f.expected, 400)}`,
    `   建议改法：${sanitizeUntrustedText(f.suggestion, 400)}`,
  ].join("\n");
}

/**
 * findings → 修复用 problem 文本。
 *
 * @returns 空串表示"没有值得修的问题"（调用方据此**不调修复**）
 */
export function findingsToProblem(findings: readonly VisualFinding[], nodeLabel?: string): string {
  const worthy = sortBySeverity(findings.filter(isFixWorthy));
  if (worthy.length === 0) return "";

  const header = `对页面${nodeLabel !== undefined ? `「${sanitizeUntrustedText(nodeLabel, 80)}」` : ""}的视觉审核发现了以下问题，请修复：`;
  const lines: string[] = [header, ""];

  let truncatedAt: number | null = null;
  for (let i = 0; i < worthy.length; i++) {
    const block = renderOne(worthy[i], i);
    // 预判加上这一条会不会超限（同时给结尾说明留位置）
    if ([...lines, block].join("\n").length > MAX_PROBLEM_CHARS) {
      truncatedAt = i;
      break;
    }
    lines.push(block);
  }

  if (truncatedAt !== null) {
    lines.push("");
    lines.push(
      `（另有 ${worthy.length - truncatedAt} 条问题因文本过长未列出，已按严重度优先保留前面的）`,
    );
  }

  lines.push("");
  lines.push("请只修上述问题，不要重写无关部分。");
  return lines.join("\n");
}
