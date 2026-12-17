/**
 * Shared test utilities for backend service tests.
 *
 * removeDirWithRetry — resilient directory cleanup for Windows + node --test
 * concurrency. fse.remove (rimraf) flakes under concurrency: MapService /
 * GitStateService write map.json / wrongbook.json / .git index asynchronously,
 * and the file handle can still be releasing when the next subtest's beforeEach
 * tries to rmdir the parent, raising ENOTEMPTY / EBUSY / EPERM. Retry with
 * backoff so the handle drains. Single-run (no concurrency) never hits this;
 * it only surfaces in full smoke where CPU contention stretches async writes.
 */

import fse from "fs-extra";

const RETRYABLE_CODES = new Set(["ENOTEMPTY", "EBUSY", "EPERM"]);

/**
 * 真机排障开关：`KEEP_TEST_DIR=1` 时保留 data-test 目录不删。
 *
 * 动机：真机用例失败后，判定「真 bug 还是模型抖动」几乎全靠它留下的批次状态
 * （`{user}/tasks/batch-*.json` 里每个任务的 status/result.report）。而用例的
 * `finally { removeDirWithRetry(...) }` 会在断言抛出时**照样把现场删掉**，
 * 事后只能靠日志猜（2026-10-15 42-skill-batch-flow 即此：日志只显示
 * `{"total":8,"completed":5,"failed":2}`，两个子任务 `subagent_end=completed`
 * 却在 `subtask_complete` 被判 failed，原因无处可查）。
 *
 * 默认行为不变（不设该环境变量＝照旧删除），只在显式排障时保留。
 */
export function shouldKeepTestDir(): boolean {
  return process.env.KEEP_TEST_DIR === "1";
}

/**
 * 停掉某个测试数据目录下所有**非终态**批次（含 `prebuild-*.json`：`listBatches` 只排除
 * `.prebuild.json` sidecar 与 `.terminal-reported.json` marker，所以 prebuild 批次会被列出）。
 *
 * 动机（2026-10-16 实测）：真机用例断言失败/超时退出时**不会**取消底层批次，
 * 于是测试进程结束后批次仍在跑——同一条 prebuild 在测试退出后的 16 分钟里
 * 从 `25 completed / 7 running` 涨到 `33 completed / 3 running`（120 KB → 155 KB），
 * 既白烧 token 又污染后续用例的配额与现场。
 *
 * 放在收尾公共路径（`removeDirWithRetry`）而不是逐个用例改：mock 用例同样受益。
 * 用**动态 import** 引 orchestrator：避免让所有 import 本模块的测试都背上这条重依赖图。
 *
 * @returns 被取消的 batchId 列表（调试/断言用；无批次或目录不存在时返回空数组）
 */
export async function cancelLiveBatchesInDataDir(dataDir: string): Promise<string[]> {
  const cancelled: string[] = [];
  try {
    const { TaskBatchService } = await import("./services/task-batch-service.js");
    const { cancelBatchJob } = await import("./agents/orchestrator/background-batch.js");
    const userIds = await fse.readdir(dataDir).catch(() => [] as string[]);
    for (const userId of userIds) {
      const svc = new TaskBatchService(dataDir);
      // listBatches 返回 batchId 列表；目录不存在时它自己会抛/返回空，这里统一兜底
      const batchIds = await svc.listBatches(userId).catch(() => [] as string[]);
      for (const batchId of batchIds) {
        try {
          const res = await cancelBatchJob(userId, dataDir, batchId);
          if (!res.alreadyTerminal) cancelled.push(batchId);
        } catch {
          // 单个批次取消失败不阻断收尾（例如批次文件已被并发清理）
        }
      }
    }
  } catch {
    // 动态 import 失败 / 目录不可读 —— 收尾不应因此失败
  }
  return cancelled;
}

export async function removeDirWithRetry(target: string, retries = 15): Promise<void> {
  // 删目录前先停掉里面仍在跑的批次：用例断言失败/超时退出后，底层批次会继续烧 token
  // 干活（2026-10-16 实测：同一 prebuild 在测试退出后 16 分钟里从 25完成/7运行 涨到 33完成/3运行）。
  await cancelLiveBatchesInDataDir(target);
  if (shouldKeepTestDir()) {
    // eslint-disable-next-line no-console
    console.log(`[KEEP_TEST_DIR] 保留排障现场: ${target}`);
    return;
  }
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      await fse.remove(target);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (!RETRYABLE_CODES.has(code ?? "")) throw err;
      // Backoff: 50ms, 100ms, 150ms, ... — git/MapService handles usually drain
      // within a few hundred ms, but Windows high-concurrency smoke can hold
      // map.json / .git index handles 2-3s. 15 retries × growing backoff covers
      // ~6s total, enough for the worst observed contention without masking a
      // truly stuck handle (which would still EPERM past the final attempt).
      await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
    }
  }
  // Final attempt — let the real error propagate if it still fails.
  await fse.remove(target);
}
