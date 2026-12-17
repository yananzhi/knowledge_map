/**
 * atomic-rename.ts — 同目录 tmp → 目标文件的原子发布（TaskBatch §6/§8，profile/learning-plan 同模式）。
 *
 * 语义：**单个 `rename` 系统调用**把已写好的临时文件发布到最终路径。
 * 同卷 rename 是文件系统级原子替换（POSIX rename(2)；Windows 经 libuv MoveFileExW
 * MOVEFILE_REPLACE_EXISTING），不存在"写一半"的中间态，读者永远看到完整文件。
 *
 * 为什么必须重试：Windows 上目标文件此刻被读者持有句柄（进程内轮询/裸读、杀软扫描、
 * 编辑器、导出）时，替换会返回 ERROR_ACCESS_DENIED(EPERM) / ERROR_SHARING_VIOLATION(EBUSY) /
 * ERROR_ACCESS_DENIED(EACCES)。这是**瞬时**失败：句柄释放后同一 rename 即可成功。
 * 故重试窗口必须覆盖"读者句柄存活时间"，而不是固定几次拍脑袋的短等。
 *
 * 预算依据（2026-09-15 实测，见 plan/tmp/2026-09-15-task-batch-flake-fix.md）：
 * 10 份 task-batch-concurrency 并发放大下 204 次重试事件，EPERM 持续时长
 * p95=50ms / p99=67ms / max=80ms；旧实现 5×10ms≈50ms 窗口正好压在 p95 上 → 约 5% 的
 * EPERM 事件耗尽预算抛错（300 次放大运行复现 2 次红）。默认预算取 1500ms ≈ 实测最坏值的
 * 19 倍，用足够余量吸收"机器状态函数"的尾部（杀软全盘扫描等），同时远小于
 * BATCH_WRITE_LOCK_TIMEOUT_MS(10s)——单次卡顿不会把同 batch 的写者推过锁超时。
 *
 * 禁用 fse.move 替代：它 overwrite 时先 remove(dest) 再 rename，中间存在文件消失窗口
 * （并发读 ENOENT / 崩溃丢数据），且 remove 自身失败时不重试。
 */

import { rename } from "node:fs/promises";
import { logWarn } from "../logger.js";

/** 可重试的瞬时失败码：Windows 上"目标被读者持有句柄"的三种表现。 */
const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

/** 重试总预算默认值（ms）。到点仍失败即抛原始错误，绝不用无限等掩盖真故障。 */
export const DEFAULT_ATOMIC_RENAME_MAX_WAIT_MS = 1_500;
/** 首次退避（ms），随尝试次数线性增长到 maxDelayMs——前几次快探，后几次慢等，少做无用 rename。 */
export const DEFAULT_ATOMIC_RENAME_BASE_DELAY_MS = 10;
/** 单次退避上限（ms）。线性增长封顶，避免退避本身把预算一次吃光。 */
export const DEFAULT_ATOMIC_RENAME_MAX_DELAY_MS = 150;

export interface AtomicRenameOptions {
  /** 重试总预算（ms），默认 {@link DEFAULT_ATOMIC_RENAME_MAX_WAIT_MS}。 */
  maxWaitMs?: number;
  /** 首次退避（ms），默认 {@link DEFAULT_ATOMIC_RENAME_BASE_DELAY_MS}。 */
  baseDelayMs?: number;
  /** 单次退避上限（ms），默认 {@link DEFAULT_ATOMIC_RENAME_MAX_DELAY_MS}。 */
  maxDelayMs?: number;
  /** rename 实现（默认 node:fs/promises.rename）；测试注入失败序列用。 */
  renameFn?: (src: string, dest: string) => Promise<void>;
  /** 抖动源（返回 [0,1)），默认 Math.random。抖动防多进程锁步重试；测试可固定为 0。 */
  random?: () => number;
}

/**
 * 把 tmpPath 原子发布到 finalPath，对 Windows 瞬时占锁做限时重试。
 *
 * 退避曲线：`delay = min(baseDelayMs × attempt, maxDelayMs) + jitter(0~50%)`，总等待不超过
 * maxWaitMs（sleep 也被裁剪到剩余预算内）。非瞬时错误（如 ENOENT/EXDEV）**立即抛出**不重试；
 * 预算耗尽则 logWarn 记录尝试次数与耗时后抛**原始错误**（保留 code/syscall 供上层与测试断言）。
 */
export async function atomicRename(
  tmpPath: string,
  finalPath: string,
  options: AtomicRenameOptions = {},
): Promise<void> {
  const renameFn = options.renameFn ?? rename;
  const maxWaitMs = options.maxWaitMs ?? DEFAULT_ATOMIC_RENAME_MAX_WAIT_MS;
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_ATOMIC_RENAME_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_ATOMIC_RENAME_MAX_DELAY_MS;
  const random = options.random ?? Math.random;

  const startedAt = Date.now();
  const deadline = startedAt + maxWaitMs;
  let attempt = 0;
  let lastErr: NodeJS.ErrnoException | null = null;

  for (;;) {
    try {
      await renameFn(tmpPath, finalPath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === undefined || !RETRYABLE_RENAME_CODES.has(code)) throw err;
      lastErr = err as NodeJS.ErrnoException;
      attempt++;

      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) break;

      const backoffMs = Math.min(baseDelayMs * attempt, maxDelayMs);
      const jitterMs = Math.floor(backoffMs * 0.5 * random());
      await sleep(Math.min(backoffMs + jitterMs, remainingMs));
    }
  }

  // 大声抛：预算内没能等到读者释放句柄，说明不是瞬时占用（或机器被极端挤占）。
  logWarn("atomic-rename: 重试预算内 rename 仍失败", {
    tmpPath,
    finalPath,
    attempts: attempt,
    waitedMs: Date.now() - startedAt,
    maxWaitMs,
    code: lastErr?.code,
  });
  throw lastErr ?? new Error(`atomicRename 失败: ${tmpPath} -> ${finalPath}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
