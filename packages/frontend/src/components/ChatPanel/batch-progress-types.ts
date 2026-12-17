/**
 * batch-progress-types.ts — 前端批次进度事件类型（S11b）。
 *
 * 镜像 backend {@code packages/backend/src/agents/orchestrator/progress-types.ts}
 * 的 {@link BatchProgressEvent}。前端不直接 import backend 类型（前端只依赖
 * @knowledge-world/shared），独立定义避免跨包耦合。两处定义需手动保持一致。
 *
 * 6 种事件对齐设计文档 §9.3。subtask_status（步骤级）S11 后端不发，前端预留 case。
 */
export type BatchProgressEvent =
  | { readonly type: "batch_start"; readonly batchId: string; readonly rootRequest: string; readonly taskCount: number; readonly concurrency: number }
  | { readonly type: "subtask_start"; readonly taskId: string; readonly taskType: string; readonly parentId: string | null; readonly label: string }
  | { readonly type: "subtask_status"; readonly taskId: string; readonly phase: string; readonly step?: number }
  | { readonly type: "subtask_end"; readonly taskId: string; readonly status: "completed" | "failed"; readonly reportSummary: string; readonly taskType?: string; readonly parentId?: string | null; readonly label?: string }
  | { readonly type: "batch_review"; readonly batchId: string; readonly phase: "reviewing" }
  | { readonly type: "batch_done"; readonly batchId: string; readonly status: string; readonly summary: string }
  /**
   * 前端轮询合成事件（A 项）：快照里"已规划未派发"的任务。wire 上永远不出现
   * （后端只发 6 种），只由 batch-snapshot.ts 生成喂 reducer，让 pending 灰态可见。
   */
  | { readonly type: "subtask_pending"; readonly taskId: string; readonly taskType: string; readonly parentId: string | null; readonly label: string; readonly reportSummary?: string };
