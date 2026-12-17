/**
 * progress-types.ts — 批次进度事件类型 + SSE 包装。
 *
 * Orchestrator 在 5 个状态机挂点通过 {@link OrchestratorInput.onProgress} 回调
 * 发出 {@link BatchProgressEvent}；Skill 路经 batch-job 工具消费（query 真相源），
 * 前端 dispatchSSEEvent 分发到 BatchProgressPanel。
 *（Phase6：旧 agent-flow batchMode 早返分支已删，不再直连 chat SSE 流。）
 *
 * 6 种事件对齐设计文档 §9.3。subtask_status（步骤级）S11 只定义类型不发——
 * 需 SubAgentRunInput 加 onStep + 薄壳透传，推 S11b。
 *
 * 仅 `import type SSEEvent`（类型擦除，不产生运行时模块加载），避免与 agent-flow
 * 形成运行时循环依赖。
 */

import type { SSEEvent } from "../agent-flow.js";

/**
 * 批次进度事件（discriminated union）。Orchestrator → onProgress → SSEEvent → 前端。
 */
export type BatchProgressEvent =
  | { readonly type: "batch_start"; readonly batchId: string; readonly rootRequest: string; readonly taskCount: number; readonly concurrency: number }
  | { readonly type: "subtask_start"; readonly taskId: string; readonly taskType: string; readonly parentId: string | null; readonly label: string }
  | { readonly type: "subtask_status"; readonly taskId: string; readonly phase: string; readonly step?: number }
  | { readonly type: "subtask_end"; readonly taskId: string; readonly status: "completed" | "failed"; readonly reportSummary: string; readonly taskType?: string; readonly parentId?: string | null; readonly label?: string }
  | { readonly type: "batch_review"; readonly batchId: string; readonly phase: "reviewing" }
  | { readonly type: "batch_done"; readonly batchId: string; readonly status: string; readonly summary: string };

/**
 * 把 BatchProgressEvent 包装成 SSEEvent（type 字段 + 所有 payload 字段展开）。
 *
 * SSEEvent 的 type 是字面量 union（不含 batch_*），但索引签名 `[key: string]: unknown`
 * 允许任意额外字段。这里先转 unknown 再转 SSEEvent：type 字段运行时是 batch_* 字符串，
 * 与字面量 union 不重合但索引签名兜底，前端 dispatchSSEEvent 按 event.type 分发。
 */
export function wrapProgressAsSSEEvent(e: BatchProgressEvent): SSEEvent {
  return { ...e, type: e.type } as unknown as SSEEvent;
}
