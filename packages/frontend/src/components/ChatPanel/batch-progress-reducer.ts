/**
 * batch-progress-reducer.ts — 批次进度状态 reducer（S11b）。
 *
 * 纯函数：把后端 {@link BatchProgressEvent}（经 SSE 传到前端，dispatchSSEEvent
 * 分发到 onBatchProgress）reduce 成前端可渲染的 {@link BatchProgressState}。
 *
 * 6 种事件对齐设计文档 §9.3 + backend progress-types.ts：
 * - batch_start：初始化 state（rootRequest/taskCount/concurrency/status=running）
 * - subtask_start：插入/更新 task 为 running
 * - subtask_status：更新 task.phase（S11 后端不发，预留 S11b+ 步骤级）
 * - subtask_end：更新 task 为 completed/failed + reportSummary
 * - batch_review：state.status=reviewing
 * - batch_done：state.status=batch_done.status + summary
 *
 * 设计要点：
 * - 纯函数：无副作用，便于测试 + React useState 直接用
 * - 不可变更新：每次返回新对象，React 能正确 diff
 * - 容错：subtask_start 可能早于 batch_start 到达（SSE 顺序理论保证，但防御）
 */
import type { BatchProgressEvent } from "./batch-progress-types.js";

/** 单个子任务的前端状态 */
export interface SubTaskState {
  readonly taskId: string;
  readonly taskType: string;
  readonly parentId: string | null;
  readonly label: string;
  /** pending（已规划未派）/ running（派发中）/ completed / failed */
  readonly status: "pending" | "running" | "completed" | "failed";
  /** subtask_end 的报告摘要（截断 200 字） */
  readonly reportSummary?: string;
  /** subtask_status 的步骤级 phase（S11b+ 预留） */
  readonly phase?: string;
  readonly step?: number;
}

/** 批次进度整体状态（BatchProgressPanel 的 prop） */
export interface BatchProgressState {
  readonly batchId: string;
  readonly rootRequest: string;
  /** running（派发中）/ reviewing（父 LLM 审核中）/ completed / failed / interrupted */
  readonly status: "running" | "reviewing" | "completed" | "failed" | "interrupted";
  readonly taskCount: number;
  readonly concurrency: number;
  /** 子任务 map（taskId → state）。batch_start 后可能为空（planning 还没 write_subtask_spec） */
  readonly tasks: Readonly<Record<string, SubTaskState>>;
  /** batch_done 的总结 */
  readonly summary?: string;
  /** 事件到达时间戳（前端 Date.now，用于排序/展示，非后端时间） */
  readonly updatedAt: number;
}

/**
 * reduce 一个事件到当前 state。state 为 null 时按事件类型初始化。
 *
 * batch_start 之前到达的 subtask_* 事件：防御性地创建一个占位 state
 * （batchId/taskCount 未知用占位值），让后续 subtask 能挂上。
 */
export function batchProgressReducer(
  state: BatchProgressState | null,
  event: BatchProgressEvent,
  now: number = Date.now(),
): BatchProgressState | null {
  switch (event.type) {
    case "batch_start": {
      return {
        batchId: event.batchId,
        rootRequest: event.rootRequest,
        status: "running",
        taskCount: event.taskCount,
        concurrency: event.concurrency,
        tasks: state?.tasks ?? {},
        updatedAt: now,
      };
    }
    case "subtask_start": {
      // 防御：batch_start 未到先建占位 state
      const base = state ?? {
        batchId: "",
        rootRequest: "",
        status: "running" as const,
        taskCount: 0,
        concurrency: 0,
        tasks: {},
        updatedAt: now,
      };
      const task: SubTaskState = {
        taskId: event.taskId,
        taskType: event.taskType,
        parentId: event.parentId,
        label: event.label,
        status: "running",
      };
      return {
        ...base,
        tasks: { ...base.tasks, [event.taskId]: task },
        updatedAt: now,
      };
    }
    case "subtask_pending": {
      // A 项轮询合成：已规划未派发任务灰态占位。同 subtask_start 的防御逻辑，
      // 只是状态为 pending；任务已存在且终态时不回退（快照乱序到达的防御）。
      const base = state ?? {
        batchId: "",
        rootRequest: "",
        status: "running" as const,
        taskCount: 0,
        concurrency: 0,
        tasks: {},
        updatedAt: now,
      };
      const existing = base.tasks[event.taskId];
      if (existing && (existing.status === "completed" || existing.status === "failed")) {
        return { ...base, updatedAt: now };
      }
      const task: SubTaskState = {
        taskId: event.taskId,
        taskType: event.taskType,
        parentId: event.parentId,
        label: event.label,
        status: "pending",
        ...(event.reportSummary ? { reportSummary: event.reportSummary } : {}),
      };
      return {
        ...base,
        tasks: { ...base.tasks, [event.taskId]: task },
        updatedAt: now,
      };
    }
    case "subtask_status": {
      if (!state) return null;
      const existing = state.tasks[event.taskId];
      if (!existing) return state;
      return {
        ...state,
        tasks: {
          ...state.tasks,
          [event.taskId]: {
            ...existing,
            phase: event.phase,
            ...(event.step !== undefined ? { step: event.step } : {}),
          },
        },
        updatedAt: now,
      };
    }
    case "subtask_end": {
      if (!state) return null;
      const existing = state.tasks[event.taskId];
      if (!existing) {
        // 防御：subtask_start 未到，构造最小 task
        const fallback: SubTaskState = {
          taskId: event.taskId,
          taskType: event.taskType ?? "",
          parentId: event.parentId ?? null,
          label: event.label ?? "",
          status: event.status,
          reportSummary: event.reportSummary,
        };
        return {
          ...state,
          tasks: { ...state.tasks, [event.taskId]: fallback },
          updatedAt: now,
        };
      }
      return {
        ...state,
        tasks: {
          ...state.tasks,
          [event.taskId]: {
            ...existing,
            status: event.status,
            reportSummary: event.reportSummary,
          },
        },
        updatedAt: now,
      };
    }
    case "batch_review": {
      if (!state) return null;
      return { ...state, status: "reviewing", updatedAt: now };
    }
    case "batch_done": {
      if (!state) {
        // 防御：整个批次只收到 batch_done（异常路径），构造最小 state
        return {
          batchId: event.batchId,
          rootRequest: "",
          status: normalizeDoneStatus(event.status),
          taskCount: 0,
          concurrency: 0,
          tasks: {},
          summary: event.summary,
          updatedAt: now,
        };
      }
      return {
        ...state,
        status: normalizeDoneStatus(event.status),
        summary: event.summary,
        updatedAt: now,
      };
    }
    default: {
      // 穷尽检查：event.type 是 union，default 不可达
      return state;
    }
  }
}

/** 后端 batch.status（string）→ 前端 state.status union */
function normalizeDoneStatus(status: string): BatchProgressState["status"] {
  if (status === "completed") return "completed";
  if (status === "failed") return "failed";
  if (status === "interrupted") return "interrupted";
  if (status === "reviewing") return "reviewing";
  // running 或未知：保持 running 语义（批次还在跑但收到 done 是异常，归 running 不丢信息）
  return "running";
}
