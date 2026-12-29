/**
 * transient-read.ts — 读侧对 Windows 瞬时不可读窗口的限时重试（atomic-rename 的读侧对称物）。
 *
 * 背景：本项目 JSON 文件写入统一走 `atomicRename(tmp → final)`（单次 rename 替换发布）。
 * 但 Windows 上替换进行中的极短窗口里，并发读者会看到 ENOENT/EPERM/EBUSY/EACCES：
 * 微实测（2026-12-29，写者每 ~5ms 一次 rename，读者并发裸读）：约 50% 的读落在窗口内遇
 * 瞬时 ENOENT，单次事件最长 ~31ms；`pathExists`（access）同样会出现假 false（2/346）。
 * 旧 TaskBatchService.readBatch 用 `pathExists` 一次判死 → 误抛
 * `TaskBatch 不存在: ...（tasks/ 现存: ...）`（v5-prebuild-run / unified-batch 并发跑 flake）。
 *
 * 与 atomicRename 同一套策略：**限时预算 + 线性退避（封顶）+ 抖动**，非瞬时错误立即抛，
 * 预算耗尽 logWarn 后抛**原始错误**（保留 code，交给上层转用户文案）。
 * 读侧重试即时长 = 覆盖瞬时窗口（实测毫秒级）而非等资源，默认 1500ms 与写侧对称，
 * 仅在"真不存在/真坏"的错误路径上付出该延迟（热路径成功一次即返回）。
 */

import { readFile } from "node:fs/promises";
import { logWarn } from "../logger.js";

/** 可重试的瞬时读失败码：rename 窗口内的 ENOENT + Windows 占锁三码（与并发探针 TRANSIENT_READ_CODES 一致）。 */
const RETRYABLE_READ_CODES = new Set(["ENOENT", "EPERM", "EBUSY", "EACCES"]);

/** 重试总预算默认值（ms）。到点仍失败即抛原始错误，绝不用无限等掩盖真故障。 */
export const DEFAULT_TRANSIENT_READ_MAX_WAIT_MS = 1_500;
/** 首次退避（ms）。 */
export const DEFAULT_TRANSIENT_READ_BASE_DELAY_MS = 10;
/** 单次退避上限（ms）。 */
export const DEFAULT_TRANSIENT_READ_MAX_DELAY_MS = 150;

export interface TransientReadOptions {
  /** 重试总预算（ms），默认 {@link DEFAULT_TRANSIENT_READ_MAX_WAIT_MS}。 */
  maxWaitMs?: number;
  /** 首次退避（ms），默认 {@link DEFAULT_TRANSIENT_READ_BASE_DELAY_MS}。 */
  baseDelayMs?: number;
  /** 单次退避上限（ms），默认 {@link DEFAULT_TRANSIENT_READ_MAX_DELAY_MS}。 */
  maxDelayMs?: number;
  /** 读实现（默认 node:fs/promises.readFile utf-8）；测试注入失败序列用。 */
  readFn?: (filePath: string) => Promise<string>;
  /** 抖动源（返回 [0,1)），默认 Math.random。抖动防多进程锁步重试；测试可固定为 0。 */
  random?: () => number;
  /**
   * ENOENT 的附加重试闸门（可选，默认不设＝ENOENT 照常重试）。
   * 供调用方区分"rename 窗口的瞬时 ENOENT"与"文件真不存在"：返回 false 时 ENOENT 立即抛出不等待。
   */
  shouldRetryEnoent?: () => boolean;
}

/**
 * 按 UTF-8 读取文本文件，对瞬时不可读错误做限时重试。
 *
 * 退避曲线：`delay = min(baseDelayMs × attempt, maxDelayMs) + jitter(0~50%)`，总等待不超过
 * maxWaitMs（sleep 也被裁剪到剩余预算内）。非瞬时错误立即抛出；预算耗尽则 logWarn
 * 记录尝试次数与耗时后抛**原始错误**（保留 code/syscall 供上层与测试断言）。
 */
export async function readTextFileWithTransientRetry(
  filePath: string,
  options: TransientReadOptions = {},
): Promise<string> {
  const readFn = options.readFn ?? ((p: string) => readFile(p, "utf-8"));
  const maxWaitMs = options.maxWaitMs ?? DEFAULT_TRANSIENT_READ_MAX_WAIT_MS;
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_TRANSIENT_READ_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_TRANSIENT_READ_MAX_DELAY_MS;
  const random = options.random ?? Math.random;

  const startedAt = Date.now();
  const deadline = startedAt + maxWaitMs;
  let attempt = 0;
  let lastErr: NodeJS.ErrnoException | null = null;

  for (;;) {
    try {
      return await readFn(filePath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === undefined || !RETRYABLE_READ_CODES.has(code)) throw err;
      if (code === "ENOENT" && options.shouldRetryEnoent && !options.shouldRetryEnoent()) throw err;
      lastErr = err as NodeJS.ErrnoException;
      attempt++;

      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) break;

      const backoffMs = Math.min(baseDelayMs * attempt, maxDelayMs);
      const jitterMs = Math.floor(backoffMs * 0.5 * random());
      await sleep(Math.min(backoffMs + jitterMs, remainingMs));
    }
  }

  logWarn("transient-read: 重试预算内读取仍失败", {
    filePath,
    attempts: attempt,
    waitedMs: Date.now() - startedAt,
    maxWaitMs,
    code: lastErr?.code,
  });
  throw lastErr ?? new Error(`transient-read 读取失败: ${filePath}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}