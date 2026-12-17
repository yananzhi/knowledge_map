import { jsonSchema } from "ai";
import type { AgentToolDef, ToolResult } from "../tools/types.js";

export interface HandoffToolEvidence {
  readonly name: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly result: ToolResult;
}

/** 执行证据只取自真实工具返回值，完成回执由调用方验证并持久化。 */
export function instrumentHandoffTools(
  original: Record<string, AgentToolDef>,
  acknowledge: (report: string, evidence: readonly HandoffToolEvidence[]) => Promise<boolean>,
  authorize?: (name: string, args: Readonly<Record<string, unknown>>, definition: AgentToolDef) => boolean,
  onEvidence?: (evidence: HandoffToolEvidence, definition: AgentToolDef) => void,
  operationId?: string,
): Record<string, AgentToolDef> {
  const evidence: HandoffToolEvidence[] = [];
  const tools: Record<string, AgentToolDef> = {};
  let acknowledged = false;
  let acknowledging = false;
  for (const [name, definition] of Object.entries(original)) {
    tools[name] = {
      ...definition,
      execute: async (args) => {
        if (authorize && !authorize(name, args, definition)) {
          return { success: false, result: "rejected", display: "该工具调用不在当前交接任务授权范围内。" };
        }
        const effectiveArgs = name === "delete_node" && operationId
          ? { ...args, operation_id: operationId }
          : args;
        const result = await definition.execute(effectiveArgs);
        const item = { name, args: { ...effectiveArgs }, result };
        evidence.push(item);
        onEvidence?.(item, definition);
        return result;
      },
    };
  }
  tools.finish_handoff = {
    description: "完成当前交接任务。先调用所需工具并核对结果，再提交简短报告；执行证据不足时会被拒绝。",
    inputSchema: jsonSchema({
      type: "object", properties: { report: { type: "string", description: "本任务结果及证据摘要" } },
      required: ["report"], additionalProperties: false,
    }),
    readOnly: false,
    execute: async (args) => {
      if (typeof args.report !== "string" || !args.report.trim()) return { success: false, result: "error", display: "请填写交接结果。" };
      if (acknowledged || acknowledging) return { success: false, result: "error", display: "交接回执已提交或正在处理。" };
      acknowledging = true;
      try {
        if (!(await acknowledge(args.report, [...evidence]))) return { success: false, result: "error", display: "执行证据不足，交接尚未完成。" };
        acknowledged = true;
        return { success: true, result: "success", display: "交接结果已通过核对，等待调度器记录。" };
      } finally {
        acknowledging = false;
      }
    },
  };
  return tools;
}
