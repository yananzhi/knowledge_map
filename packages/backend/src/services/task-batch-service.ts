/**
 * task-batch-service.ts — TaskBatch 读写 + resume 扫描 service（S5）。
 *
 * 长程任务编排的任务树持久化层。每个 TaskBatch 存
 * data/{userId}/tasks/{batchId}.json。Orchestrator（S6）读它驱动状态机，
 * S10 在 app.ready hook 调 scanForResume 恢复中断批次。
 *
 * 设计要点：
 * - 复用 map-service 的 fse 模式（readdir/readJson/ensureDir/pathExists）
 * - 写盘原子发布：同目录 tmp + rename 覆盖（约束 §6），torn write 物理不可能
 * - schema 校验：读写都经 TaskBatchSchema.parse，拒绝非法结构
 * - scanForResume 纯方法：扫描 tasks/*.json + running/suspended→interrupted +
 *   返回需重派 taskId 列表；app.ready hook 接入留给 S10
 *
 * 类型适配：shared 的 TaskSubAgentRunResult 与 backend SubAgentRunResult 字段对齐，
 *   但 backend SubAgentRunResult 是 readonly + 含具体嵌套类型，service 层做结构转换。
 */

import fse from "fs-extra";
import path from "node:path";
import {
  TaskBatchSchema,
  upgradeTaskBatch,
  type TaskBatch,
  type TaskNode,
  type TaskNodeStatus,
} from "@knowledge-world/shared";
import { logWarn } from "./logger.js";
import { WriteLock } from "./concurrency/write-lock.js";
import { atomicRename } from "./concurrency/atomic-rename.js";

/**
 * B-fix 全进程单例锁表（约束 I1，见 docs/架构/TaskBatch并发与状态机设计.md §3.1）。
 * 事故根因：锁状态长在 service 实例身上（10 个 `new TaskBatchService` 各一把），
 * 写同一文件的实例互不知晓。key=dataDir::batchId（batchId 全局唯一，dataDir 隔离测试）。
 * dataDir 经 path.resolve 归一：相对/绝对/尾部分隔符等不同字符串指向同目录时
 * 必须命中同一把锁，否则同文件分锁即 torn 复发。
 */
const batchWriteLocks = new Map<string, WriteLock>();

/** batchId 安全校验（防路径穿越）：只允许字母数字下划线连字符，1~64 字符。 */
const SAFE_BATCH_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

function assertSafeBatchId(batchId: string): void {
  if (!SAFE_BATCH_ID_RE.test(batchId)) {
    throw new Error(`TaskBatch 非法 batchId（疑似路径穿越）: ${batchId}`);
  }
}

function lockFor(dataDir: string, batchId: string): WriteLock {
  const key = `${path.resolve(dataDir)}::${batchId}`;
  let lock = batchWriteLocks.get(key);
  if (!lock) {
    lock = new WriteLock();
    batchWriteLocks.set(key, lock);
  }
  return lock;
}

/** 隔离评审测试钩子：同目录不同字符串是否归一到同一把锁。 */
export function __lockForForTests(dataDir: string, batchId: string): WriteLock {
  return lockFor(dataDir, batchId);
}

/** 锁等待上限 10s（§3.2）：临界区毫秒级，等不到即死锁前兆，转用户可读错误。禁无限等。 */
const BATCH_WRITE_LOCK_TIMEOUT_MS = 10_000;

/** resume 扫描结果：需重派的批次 + 各批次的需重派 taskId 列表 */
export interface ResumeScanResult {
  batchId: string;
  tasksToResume: string[]; // 需重派的 taskId（原 running/suspended→interrupted + pending）
}

/**
 * TaskBatch 读写 + resume 扫描 service（S5）。
 *
 * 并发安全（S8a）：writeBatch 是全量覆写 + 原子发布（同目录 tmp + rename，
 * 约束 §6），裸 read-modify-write 在并发派发（S8b Orchestrator 并发池）下会丢更新。
 * 本 service 持有全进程单例 per-batchId 写锁（粒度=batchId，不同 batch 不互斥），通过
 * {@link withBatchWrite} 把 read→modify→write 整体收进临界区。调用方（Orchestrator）
 * 也必须用 withBatchWrite 包住跨 read/write 的逻辑（如 find pending→mark running）。
 * 注意：固定 tmp 名（`${final}.tmp`）要求锁串行是前置条件——无锁并发两写者互踩同一
 * .tmp，原子性不成立。故所有跨 read/write 的调用必须走 withBatchWrite，单次
 * writeBatch 仅用于新建文件（无竞争者知晓该 batchId）或锁内回写。
 */
export class TaskBatchService {
  constructor(private readonly dataDir: string) {}

  /**
   * 在 per-batch 写锁内执行 fn（read→modify→write 临界区）。
   * 同一 batchId 全进程串行（单例锁表，I1），防裸 RMW 丢更新；不同 batchId 并行不互斥。
   * 等待上限 10s（超限抛 LockAcquireTimeoutError，转§7用户文案）；禁无限等。
   * 可重入：同 async context 内嵌套调用同 batchId 直接执行（防死锁）。 */
  withBatchWrite<T>(userId: string, batchId: string, fn: () => Promise<T>): Promise<T> {
    return lockFor(this.dataDir, batchId).withWriteLockTimed(batchId, fn, {
      timeoutMs: BATCH_WRITE_LOCK_TIMEOUT_MS,
    });
  }

  private tasksDir(userId: string): string {
    return path.join(this.dataDir, userId, "tasks");
  }

  private batchPath(userId: string, batchId: string): string {
    assertSafeBatchId(batchId);
    return path.join(this.tasksDir(userId), `${batchId}.json`);
  }

  /** 读一个批次（schema 校验） */
  async readBatch(userId: string, batchId: string): Promise<TaskBatch> {
    assertSafeBatchId(batchId);
    const filePath = this.batchPath(userId, batchId);
    if (!(await fse.pathExists(filePath))) {
      // Loop1-F1 取证：batch 文件中途消失之谜——错误里带 tasks 目录快照，
      // 下次复现时一眼区分"从未建过" vs "建后被删"（并看兄弟文件是否健在）。
      let siblings = "<list-failed>";
      try {
        siblings = (await fse.readdir(this.tasksDir(userId))).join(",");
      } catch {
        siblings = "<no-tasks-dir>";
      }
      throw new Error(`TaskBatch 不存在: ${batchId}（tasks/ 现存: ${siblings}）`);
    }
    const raw = await fse.readJson(filePath);
    return upgradeTaskBatch(raw);
  }

  /** 写一个批次（schema 校验 + 更新 updatedAt + ensureDir）。
   *  不覆盖 _version——让 schema 校验它（非法版本被拒绝）。
   *  原子发布（约束 §6）：同目录 `.tmp` 写完后 rename 覆盖。同卷 rename 是文件系统级
   *  原子操作（POSIX rename(2) 原子替换；Windows 经 libuv MoveFileEx 原子覆盖），
   *  不存在“写一半”的中间态：崩溃只可能留下旧完整版（+无害 .tmp 残留，下次写覆盖）
   *  或新完整版。读者（I4 无锁读）永远看到完整文件。禁止跨卷搬运（非原子）。
   *  禁用 fse.move：它 overwrite 时先 remove 再 rename，中间存在文件消失窗口
   *  （并发读 ENOENT，崩溃丢数据）——必须用裸 rename 单系统调用。
   *  裸 rename 的瞬时占锁重试（Windows 读者句柄 → EPERM/EBUSY）统一收在
   *  concurrency/atomic-rename.ts（限时预算 + 退避，见该文件预算依据）。 */
  async writeBatch(userId: string, batch: TaskBatch): Promise<void> {
    const parsed = TaskBatchSchema.parse({
      ...upgradeTaskBatch(batch),
      updatedAt: new Date().toISOString(),
    });
    await fse.ensureDir(this.tasksDir(userId));
    const finalPath = this.batchPath(userId, parsed.batchId);
    const tmpPath = `${finalPath}.tmp`;
    await fse.writeJson(tmpPath, parsed, { spaces: 2 });
    // 原子发布 + 限时重试（读者句柄导致的瞬时 EPERM/EBUSY）：见 concurrency/atomic-rename.ts。
    await atomicRename(tmpPath, finalPath);
  }

  /** 列出用户所有批次 id（按文件名，不读内容） */
  async listBatches(userId: string): Promise<string[]> {
    const dir = this.tasksDir(userId);
    if (!(await fse.pathExists(dir))) return [];
    const entries = await fse.readdir(dir);
    return entries
      .filter(f => f.endsWith(".json"))
      // C4-G0：*.prebuild.json 是回填 sidecar（非批次），不得冒充 batch id
      //（否则 scan 空耗写锁 + warn 噪音；list 工具靠读失败跳过才侥幸不可见）。
      .filter(f => !f.endsWith(".prebuild.json"))
      // M8 S-N1：*.terminal-reported.json 是终态幂等 marker（旁路，非批次），
      // 同样不得冒充 batch id（否则 list_batches 多出幽灵批次、grounding 护栏误拦）。
      .filter(f => !f.endsWith(".terminal-reported.json"))
      .map(f => f.replace(/\.json$/, ""));
  }

  /** 更新单个 task 状态（读-改-写，schema 校验）。
   *  S8a：整体收进 withBatchWrite 临界区，防并发 read-modify-write 丢更新。 */
  async updateTaskStatus(
    userId: string,
    batchId: string,
    taskId: string,
    status: TaskNodeStatus,
    patch?: Partial<Pick<TaskNode, "result" | "startedAt" | "completedAt" | "attempt">>,
  ): Promise<TaskBatch> {
    return this.withBatchWrite(userId, batchId, async () => {
      const batch = await this.readBatch(userId, batchId);
      const task = batch.tasks[taskId];
      if (!task) {
        throw new Error(`Task 不存在: ${taskId}（batch ${batchId}）`);
      }
      batch.tasks[taskId] = {
        ...task,
        status,
        ...(patch?.result !== undefined ? { result: patch.result } : {}),
        ...(patch?.startedAt !== undefined ? { startedAt: patch.startedAt } : {}),
        ...(patch?.completedAt !== undefined ? { completedAt: patch.completedAt } : {}),
        ...(patch?.attempt !== undefined ? { attempt: patch.attempt } : {}),
      };
      await this.writeBatch(userId, batch);
      return batch;
    });
  }

  /**
   * resume 扫描：扫描用户所有未完成批次，把 running/suspended 节点改 interrupted，
   * 返回需重派的 taskId 列表（interrupted + pending）。
   *
   * S5 只实现纯方法，app.ready hook 接入留给 S10。
   *
   * 逻辑（设计文档 §6.3）：
   * - 对每个 status !== "completed" 的批次：
   *   - running/suspended 节点 → interrupted（重新派发时 attempt+1，由 Orchestrator 负责）
   *   - pending 节点 → 照常派发
   *   - completed 节点 → 跳过，复用持久化 result
   *   - failed/interrupted 节点 → 不重派（已失败/已中断的最终态，除非父 LLM 重规划）
   */
  async scanForResume(userId: string): Promise<ResumeScanResult[]> {
    const batchIds = await this.listBatches(userId);
    const results: ResumeScanResult[] = [];

    for (const batchId of batchIds) {
      // 每个 batch 的 read+modify+write 收进各自 batchId 的写锁（S8a），
      // 防 resume 与其它写并发丢更新。
      const result = await this.withBatchWrite(userId, batchId, async (): Promise<ResumeScanResult | null> => {
        let batch: TaskBatch;
        try {
          batch = await this.readBatch(userId, batchId);
        } catch (err) {
          // 单个批次读失败不阻断其他批次恢复
          logWarn("task-batch-service: scanForResume 跳过不可读批次", {
            userId, batchId,
            err: err instanceof Error ? err.message : String(err),
          });
          return null;
        }

        // 已终态批次跳过：completed（旧语义）+ failed（B2：终态不再复活。
        // 否则 failed 批次重启后走 resume reviewing→finalize 被误收尾为 completed，
        // cancel 的批次也会复活。failed 的显式重跑请走 rerun/batch-control 通道。）
        if (batch.status === "completed" || batch.status === "failed") return null;

        let dirty = false;
        const tasksToResume: string[] = [];

        for (const [taskId, task] of Object.entries(batch.tasks)) {
          if (task.type === "main-agent" && task.handoff?.state === "running" && task.status === "running") {
            batch.tasks[taskId] = {
              ...task, status: "suspended",
              handoff: { ...task.handoff, state: "uncertain", reason: "执行过程中断，需核对操作结果" },
            };
            dirty = true;
            continue;
          }
          if (task.type === "main-agent" && (task.handoff?.state === "uncertain" || task.handoff?.state === "retry_wait" || task.handoff?.state === "needs_user")) continue;
          if (task.status === "running" || task.status === "suspended") {
            // running/suspended → interrupted（进程中断，未正常结束）
            batch.tasks[taskId] = { ...task, status: "interrupted" };
            tasksToResume.push(taskId);
            dirty = true;
          } else if (task.status === "pending") {
            // pending 照常派发
            tasksToResume.push(taskId);
          }
          // completed/failed/interrupted 不重派
        }

        if (dirty) {
          await this.writeBatch(userId, batch);
        }

        // 非完成批次都返回（即使 tasksToResume 为空，调用方需知道批次待处理/需父 LLM 重规划）
        return { batchId, tasksToResume };
      });

      if (result) results.push(result);
    }

    return results;
  }
}
