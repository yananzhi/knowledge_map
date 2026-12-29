/**
 * transient-read.test.ts — 读侧瞬时不可读窗口的限时重试契约测试。
 *
 * 背景（flaky 现场）：v5-prebuild-run / unified-batch 并发跑时偶发
 * `TaskBatch 不存在: ...（tasks/ 现存: xxx.json,x.json）`——写者 atomicRename 替换目标的瞬间，
 * Windows 上并发读者会看到 ENOENT/EPERM/EBUSY/EACCES，旧 readBatch 用 pathExists 一次判死即抛
 * "不存在"。此处锁定修复后的契约：
 *   1) ENOENT/EPERM/EBUSY/EACCES 重试到成功；
 *   2) 重试有总时间预算，到点抛**原始错误**（保留 code），不无限等；
 *   3) 非瞬时错误（如 EISDIR）立即抛出，不做无意义重试；
 *   4) 真实 FS happy path 正常读取；真不存在时预算耗尽后抛 ENOENT（交给上层转"不存在"文案）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { readTextFileWithTransientRetry } from "./transient-read.js";
import { removeDirWithRetry } from "../../_test-utils.js";

const TMP_DIR = path.join(process.cwd(), `data-test-transient-read-${process.pid}-${Date.now()}`);

/** 造一个按序失败的读实现：前 failTimes 次抛 errCode，其后返回 text。 */
function flakyRead(failTimes: number, errCode: string, text = '{"ok":true}'): {
  fn: (p: string) => Promise<string>;
  attempts: () => number;
} {
  let attempts = 0;
  return {
    attempts: () => attempts,
    fn: async () => {
      attempts++;
      if (attempts <= failTimes) {
        const err = new Error(`${errCode}: simulated transient read failure`) as NodeJS.ErrnoException;
        err.code = errCode;
        err.syscall = "open";
        throw err;
      }
      return text;
    },
  };
}

describe("readTextFileWithTransientRetry — Windows 瞬时不可读窗口的限时重试", () => {
  it("ENOENT 连续 12 次后成功 → 返回内容（旧实现一次即失败）", async () => {
    const fake = flakyRead(12, "ENOENT");
    const text = await readTextFileWithTransientRetry("t.json", {
      readFn: fake.fn,
      random: () => 0,
      maxWaitMs: 1500,
      baseDelayMs: 5,
      maxDelayMs: 20,
    });
    assert.equal(text, '{"ok":true}');
    assert.equal(fake.attempts(), 13, "应一直重试到成功");
  });

  it("EPERM / EBUSY / EACCES 同样是可重试的瞬时失败", async () => {
    for (const code of ["EPERM", "EBUSY", "EACCES"]) {
      const fake = flakyRead(8, code);
      const text = await readTextFileWithTransientRetry("t.json", {
        readFn: fake.fn,
        random: () => 0,
        maxWaitMs: 1500,
        baseDelayMs: 5,
        maxDelayMs: 20,
      });
      assert.equal(text, '{"ok":true}');
      assert.equal(fake.attempts(), 9, `${code} 应重试到成功`);
    }
  });

  it("预算耗尽 → 抛出原始错误（保留 code/syscall），且总等待不超预算", async () => {
    const fake = flakyRead(Number.MAX_SAFE_INTEGER, "ENOENT");
    const started = Date.now();
    await assert.rejects(
      readTextFileWithTransientRetry("t.json", {
        readFn: fake.fn,
        random: () => 0,
        maxWaitMs: 200,
        baseDelayMs: 10,
        maxDelayMs: 40,
      }),
      (err: NodeJS.ErrnoException) => {
        assert.equal(err.code, "ENOENT", "必须抛原始错误，保留 code 供上层转'不存在'文案");
        assert.equal(err.syscall, "open");
        return true;
      },
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 150, `应等到预算附近才放弃（实际 ${elapsed}ms）`);
    assert.ok(elapsed < 200 + 300, `不得超出预算太多（实际 ${elapsed}ms）`);
    assert.ok(fake.attempts() >= 5, `200ms 预算内应至少尝试 5 次（实际 ${fake.attempts()}）`);
  });

  it("非瞬时错误（EISDIR）立即抛出，一次都不重试", async () => {
    const fake = flakyRead(Number.MAX_SAFE_INTEGER, "EISDIR");
    await assert.rejects(
      readTextFileWithTransientRetry("t.json", { readFn: fake.fn, random: () => 0, maxWaitMs: 1500 }),
      (err: NodeJS.ErrnoException) => err.code === "EISDIR",
    );
    assert.equal(fake.attempts(), 1, "非瞬时错误不得重试（避免把真故障拖成慢失败）");
  });

  it("shouldRetryEnoent 闸门：返回 false 时 ENOENT 立即抛出（真不存在不白等）；返回 true 照常重试", async () => {
    const denied = flakyRead(Number.MAX_SAFE_INTEGER, "ENOENT");
    await assert.rejects(
      readTextFileWithTransientRetry("t.json", {
        readFn: denied.fn, random: () => 0, maxWaitMs: 1500, shouldRetryEnoent: () => false,
      }),
      (err: NodeJS.ErrnoException) => err.code === "ENOENT",
    );
    assert.equal(denied.attempts(), 1, "闸门关闭时不得等待重试");

    const allowed = flakyRead(3, "ENOENT");
    const text = await readTextFileWithTransientRetry("t.json", {
      readFn: allowed.fn, random: () => 0, maxWaitMs: 1500, baseDelayMs: 5, maxDelayMs: 20,
      shouldRetryEnoent: () => true,
    });
    assert.equal(text, '{"ok":true}');
    assert.equal(allowed.attempts(), 4, "闸门开启时应重试到成功");
  });

  it("真实 FS：正常文件按 UTF-8 读出；真不存在时预算耗尽后抛 ENOENT", async () => {
    const file = path.join(TMP_DIR, "u1", "batch.json");
    try {
      await fse.ensureDir(path.dirname(file));
      await fse.writeFile(file, '{"v":2}', "utf-8");
      assert.equal(await readTextFileWithTransientRetry(file), '{"v":2}');

      // 真不存在：短预算下耗尽并抛原始 ENOENT（不吞错）
      await assert.rejects(
        readTextFileWithTransientRetry(path.join(TMP_DIR, "u1", "nope.json"), {
          random: () => 0,
          maxWaitMs: 40,
          baseDelayMs: 5,
          maxDelayMs: 10,
        }),
        (err: NodeJS.ErrnoException) => err.code === "ENOENT",
      );
    } finally {
      await removeDirWithRetry(TMP_DIR);
    }
  });
});