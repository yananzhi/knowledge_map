/**
 * BatchControl — 运行中批次的可变控制句柄（S12b 控制能力）。
 *
 * OrchestratorInput 全 readonly、不可变，无法承载「运行中暂停」这种运行时状态。
 * BatchControl 是一个独立于 input 的可变对象：runOrchestrator 入口创建并存入进程内
 * 注册表（Map<batchId, BatchControl>），同时作为 pauseController 透传给
 * dispatchPendingTasks；外部 debug 控制端点通过 getBatchControl(batchId) 拿到同一实例，
 * 修改其 flag，dispatchPendingTasks 的 while 循环下一轮读到新值即生效。
 *
 * 语义（见 plan/tmp/2026-07-28-s12-debug-tools.md 风险与缓解 §3）：
 * - setPaused(true)：暂停 = 不再派新的 pending，已 inflight 的并发子任务跑到完成。
 *   dispatchPendingTasks 的 while(!isPaused()) 下一轮 break，函数返回。
 * - setPaused(false)：解除暂停。但 dispatchPendingTasks 已 break 返回，单纯 resume
 *   不会自动重新进入派发循环——需配合 step 或外部重新触发 runOrchestrator(resumeFrom)。
 *   真自动 resume 推 S13+。
 * - stepOnce()：暂停状态下「派一个就停」。设 stepRequested=true，isPaused 临时返回
 *   false 一轮（放行一次 while 迭代取一个 pending），下一轮 isPaused 检测到 stepRequested
 *   已被消费，清掉并回到 paused，再次 break。
 * - abort()：中止 = 在途派发/子 agent 的 AbortSignal 触发，各自 fail-fast 收敛为 failed
 *   （写回时终态守卫保持 cancel 文案，见 orchestrator 临界区2 I5）。cancelBatchJob 先落盘
 *   failed 再调 abort（省 token + 进程干净退出）；调用方 abortSignal（如 turn 中断）进
 *   runOrchestrator 即链接到同一 controller。幂等，control 注销后调用无影响。
 *
 * 注册表是进程级 Map，runOrchestrator 的 finally 块负责 deleteBatchControl 防泄漏。
 * 进程重启自动清空（内存态，不落盘）。
 */

/** 运行中批次的控制句柄。isPaused 由 dispatchPendingTasks 的 while 条件读取。 */
export interface BatchControl {
  /** 当前是否暂停。dispatchPendingTasks 的 while(!isPaused()) 每轮读它。 */
  isPaused: () => boolean;
  /** 设暂停 flag。true=暂停（不派新的），false=解除。 */
  setPaused: (paused: boolean) => void;
  /** 单步：暂停状态下放行一轮 while（派一个 pending）后回到暂停。非暂停态调用为 no-op。 */
  stepOnce: () => void;
  /** 本批次的中止信号。runOrchestrator 内所有派发/planner turn/子 agent 共用它。 */
  readonly signal: AbortSignal;
  /** 触发中止（幂等）。在途工作各自以 AbortError fail-fast；文件状态由调用方负责。 */
  abort: () => void;
}

interface BatchControlState {
  paused: boolean;
  /** stepOnce 设的「放行一轮」标记。isPaused 消费后清零。 */
  stepRequested: boolean;
  /** 批次级 AbortController（create 时新建；重复 create 覆盖即重置）。 */
  abortController: AbortController;
}

/** 进程级注册表：batchId → 控制状态。runOrchestrator 创建、finally 删除。 */
const registry = new Map<string, BatchControlState>();

/** runOrchestrator 入口创建控制句柄并注册。若已存在（重复创建）覆盖之。 */
export function createBatchControl(batchId: string): BatchControl {
  const state: BatchControlState = { paused: false, stepRequested: false, abortController: new AbortController() };
  registry.set(batchId, state);
  return {
    isPaused: () => {
      if (state.stepRequested) {
        // 消费单步标记：本轮放行（返回 false = 不暂停），下一轮回到 paused。
        state.stepRequested = false;
        return false;
      }
      return state.paused;
    },
    setPaused: (paused: boolean) => {
      state.paused = paused;
      // 解除暂停时清掉残留的 stepRequested，避免下一轮误放行。
      if (!paused) state.stepRequested = false;
    },
    stepOnce: () => {
      // 仅在暂停态有意义：放行一轮后回暂停。非暂停态调用 no-op（本来就在派）。
      if (state.paused) state.stepRequested = true;
    },
    signal: state.abortController.signal,
    abort: () => {
      state.abortController.abort();
    },
  };
}

/** 外部端点（batch-control-routes）按 batchId 拿控制句柄。批次未运行返回 null。 */
export function getBatchControl(batchId: string): BatchControl | null {
  const state = registry.get(batchId);
  if (!state) return null;
  return {
    isPaused: () => state.paused,
    setPaused: (paused: boolean) => {
      state.paused = paused;
      if (!paused) state.stepRequested = false;
    },
    stepOnce: () => {
      if (state.paused) state.stepRequested = true;
    },
    signal: state.abortController.signal,
    abort: () => {
      state.abortController.abort();
    },
  };
}

/** runOrchestrator finally 块调用，防注册表泄漏。 */
export function deleteBatchControl(batchId: string): void {
  registry.delete(batchId);
}

/** 测试用：清空注册表。生产代码不应调用。 */
export function __clearBatchControlRegistryForTests(): void {
  registry.clear();
}
