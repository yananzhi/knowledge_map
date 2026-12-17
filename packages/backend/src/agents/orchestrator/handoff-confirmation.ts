import type { ToolResult } from "../tools/types.js";
import { createHash } from "node:crypto";

export const HANDOFF_CONFIRM_OPTIONS = ["确认删除", "取消"] as const;
export const HANDOFF_MANUAL_OPTIONS = ["确认已人工完成", "取消"] as const;

/** 问题包含批次、任务、目标和全部引用，避免确认被用于其他操作。 */
export function confirmationQuestion(batchId: string, taskId: string, nodeId: string, referrers: readonly string[]): string {
  return `确认批次 ${batchId} 的任务 ${taskId} 删除节点 ${nodeId}，并连带删除引用 ${[...referrers].sort().join("、")}？`;
}

export function manualResolutionQuestion(batchId: string, taskId: string, attemptId: string, description: string, reason: string): string {
  const clip = (value: string, limit: number): string => [...value].length > limit ? `${[...value].slice(0, limit).join("")}…` : value;
  const fingerprint = createHash("sha256").update(JSON.stringify([description, reason])).digest("hex").slice(0, 16);
  return `批次 ${batchId} 任务 ${taskId}（尝试 ${attemptId}，核对码 ${fingerprint}）结果未核实：${clip(reason, 100)}。任务：${clip(description, 120)}。请先人工核对完整任务、全部操作及副作用；是否确认已人工完成并允许后续任务继续？`;
}

export function isConfirmedAnswer(args: Readonly<Record<string, unknown>>, result: ToolResult, expectedQuestion: string): boolean {
  const options = args.options;
  const selected = result.data?.selected_options;
  return result.success && args.question === expectedQuestion &&
    Array.isArray(options) && options.length === 2 && options[0] === HANDOFF_CONFIRM_OPTIONS[0] && options[1] === HANDOFF_CONFIRM_OPTIONS[1] &&
    (args.option_mode === undefined || args.option_mode === "single") &&
    Array.isArray(selected) && selected.length === 1 && selected[0] === HANDOFF_CONFIRM_OPTIONS[0] &&
    result.data?.timed_out === false && result.data?.skipped !== true;
}

export function isManualResolutionAnswer(args: Readonly<Record<string, unknown>>, result: ToolResult): boolean {
  const options = args.options;
  const selected = result.data?.selected_options;
  return result.success && Array.isArray(options) && options.length === 2 && options[0] === HANDOFF_MANUAL_OPTIONS[0] && options[1] === HANDOFF_MANUAL_OPTIONS[1] &&
    (args.option_mode === undefined || args.option_mode === "single") && Array.isArray(selected) && selected.length === 1 &&
    selected[0] === HANDOFF_MANUAL_OPTIONS[0] && result.data?.timed_out === false && result.data?.skipped !== true;
}
