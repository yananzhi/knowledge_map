/**
 * atomic-rename.test.ts — 原子发布重试窗口的契约测试。
 *
 * 背景（flaky 现场）：task-batch-concurrency 的 4 写者 × 50 ops 覆写同一 batch 文件，
 * 同时有读者每 5ms 裸读该文件。Windows 上读者句柄会让 rename 瞬时 EPERM/EBUSY；
 * 旧实现只重试 5×10ms≈50ms，实测 EPERM 持续 p95=50ms → 窗口压线，全量并发跑时偶发红
 * （plan/tmp/2026-09-15-task-batch-flake-fix.md）。此处锁定修复后的契约：
 *   1) 重试次数必须显著超过旧的 5 次（覆盖更长的句柄存活期）；
 *   2) 重试有总时间预算，到点抛**原始错误**（带 code），不无限等；
 *   3) 非瞬时错误立即抛出，不做无意义重试；
 *   4) 真实 FS 上仍是单 rename 的半成品不可见语义（happy path）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { atomicRename } from "./atomic-rename.js";
import { removeDirWithRetry } from "../../_test-utils.js";

const TMP_DIR = path.join(process.cwd(), `data-test-atomic-rename-${process.pid}-${Date.now()}`);

/** 造一个按序失败的 rename 实现：前 failTimes 次抛 errCode，其后成功。 */
function flakyRename(failTimes: number, errCode: string): { fn: (s: string, d: string) => Promise<void>; attempts: () => number } {
  let attempts = 0;
  return {
    attempts: () => attempts,
    fn: async () => {
      attempts++;
      if (attempts <= failTimes) {
        const err = new Error(`${errCode}: operation not permitted, rename`) as NodeJS.ErrnoException;
        err.code = errCode;
        err.syscall = "rename";
        throw err;
      }
    },
  };
}

describe("atomicRename — Windows 瞬时占锁的限时重试窗口", () => {
  it("EPERM 连续 12 次后成功 → 不抛错（旧实现 5 次即放弃）", async () => {
    const fake = flakyRename(12, "EPERM");
    await atomicRename("t.tmp", "t.json", {
      renameFn: fake.fn,
      random: () => 0,
      maxWaitMs: 1500,
      baseDelayMs: 5,
      maxDelayMs: 20,
    });
    assert.equal(fake.attempts(), 13, "应一直重试到成功");
  });

  it("EBUSY / EACCES 同样是可重试的瞬时失败", async () => {
    for (const code of ["EBUSY", "EACCES"]) {
      const fake = flakyRename(8, code);
      await atomicRename("t.tmp", "t.json", {
        renameFn: fake.fn,
        random: () => 0,
        maxWaitMs: 1500,
        baseDelayMs: 5,
        maxDelayMs: 20,
      });
      assert.equal(fake.attempts(), 9, `${code} 应重试到成功`);
    }
  });

  it("预算耗尽 → 抛出原始错误（保留 code/syscall），且总等待不超预算", async () => {
    const fake = flakyRename(Number.MAX_SAFE_INTEGER, "EPERM");
    const started = Date.now();
    await assert.rejects(
      atomicRename("t.tmp", "t.json", {
        renameFn: fake.fn,
        random: () => 0,
        maxWaitMs: 200,
        baseDelayMs: 10,
        maxDelayMs: 40,
      }),
      (err: NodeJS.ErrnoException) => {
        assert.equal(err.code, "EPERM", "必须抛原始错误，保留 code 供上层/测试断言");
        assert.equal(err.syscall, "rename");
        return true;
      },
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 150, `应等到预算附近才放弃（实际 ${elapsed}ms）`);
    assert.ok(elapsed < 200 + 300, `不得超出预算太多（实际 ${elapsed}ms）`);
    assert.ok(fake.attempts() >= 5, `200ms 预算内应至少尝试 5 次（实际 ${fake.attempts()}）`);
  });

  it("非瞬时错误（ENOENT）立即抛出，一次都不重试", async () => {
    const fake = flakyRename(Number.MAX_SAFE_INTEGER, "ENOENT");
    await assert.rejects(
      atomicRename("t.tmp", "t.json", { renameFn: fake.fn, random: () => 0, maxWaitMs: 1500 }),
      (err: NodeJS.ErrnoException) => err.code === "ENOENT",
    );
    assert.equal(fake.attempts(), 1, "非瞬时错误不得重试（避免把真故障拖成慢失败）");
  });

  it("真实 FS：tmp 内容原子发布到目标路径，读者只见完整文件", async () => {
    const target = path.join(TMP_DIR, "u1", "atomic.json");
    const tmp = `${target}.tmp`;
    try {
      await fse.ensureDir(path.dirname(target));
      await fse.writeFile(target, JSON.stringify({ v: 1 }), "utf-8");
      await fse.writeFile(tmp, JSON.stringify({ v: 2 }), "utf-8");
      await atomicRename(tmp, target);
      assert.deepEqual(JSON.parse(await fse.readFile(target, "utf-8")), { v: 2 });
      assert.equal(await fse.pathExists(tmp), false, "发布后 tmp 不应残留");
    } finally {
      await removeDirWithRetry(TMP_DIR);
    }
  });
});
