import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import {
  cleanupOldTmpFiles,
  DEFAULT_MAX_AGE_MS,
  startPeriodicCleanup,
} from "./tmp-cleanup-service.js";
import { removeDirWithRetry } from "../_test-utils.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const tmpRoot = path.join(import.meta.dirname, "../../tmp-test-tmp-cleanup");

/** Create a file with a specific mtime (age in ms from now) */
async function createFileWithAge(
  filePath: string,
  content: string,
  ageMs: number,
): Promise<void> {
  await fse.ensureDir(path.dirname(filePath));
  await fse.writeFile(filePath, content, "utf-8");
  const targetTime = Date.now() - ageMs;
  // Set both mtime and atime to the target time
  await fse.utimes(filePath, new Date(targetTime), new Date(targetTime));
}

// ---------------------------------------------------------------------------
// cleanupOldTmpFiles
// ---------------------------------------------------------------------------

describe("cleanupOldTmpFiles", () => {
  beforeEach(async () => {
    // 自清：tmpRoot 是跨运行复用的固定路径。上一次运行被中断（或 teardown 被拦）留下过期文件时，
    // `deletes files older than 24 hours` 会把残留一起算进去（实测 deleted=6 而期望 1）。
    // 每个用例都从空目录出发，不再依赖「跑之前这个目录恰好是空的」这一隐含前提。
    await removeDirWithRetry(tmpRoot);
    await fse.ensureDir(tmpRoot);
  });

  afterEach(async () => {
    await removeDirWithRetry(tmpRoot);
  });

  it("deletes files older than 24 hours", async () => {
    const userTmp = path.join(tmpRoot, "user1", "_tmp");
    // Create a file that is 25 hours old
    await createFileWithAge(
      path.join(userTmp, "old-file.html"),
      "old content",
      25 * 60 * 60 * 1000,
    );

    const deleted = await cleanupOldTmpFiles(tmpRoot);

    assert.equal(deleted, 1);
    assert.equal(await fse.pathExists(path.join(userTmp, "old-file.html")), false);
  });

  it("keeps files newer than 24 hours", async () => {
    const userTmp = path.join(tmpRoot, "user1", "_tmp");
    // Create a file that is 12 hours old
    await createFileWithAge(
      path.join(userTmp, "recent-file.html"),
      "recent content",
      12 * 60 * 60 * 1000,
    );

    const deleted = await cleanupOldTmpFiles(tmpRoot);

    assert.equal(deleted, 0);
    assert.equal(await fse.pathExists(path.join(userTmp, "recent-file.html")), true);
  });

  it("handles non-existent _tmp directory gracefully", async () => {
    // Create a user directory without _tmp
    await fse.ensureDir(path.join(tmpRoot, "user1"));

    const deleted = await cleanupOldTmpFiles(tmpRoot);

    assert.equal(deleted, 0);
  });

  it("handles empty _tmp directory", async () => {
    await fse.ensureDir(path.join(tmpRoot, "user1", "_tmp"));

    const deleted = await cleanupOldTmpFiles(tmpRoot);

    assert.equal(deleted, 0);
  });

  it("returns count of deleted files", async () => {
    const userTmp = path.join(tmpRoot, "user1", "_tmp");
    // Create 3 old files
    await createFileWithAge(path.join(userTmp, "old1.html"), "a", 25 * 60 * 60 * 1000);
    await createFileWithAge(path.join(userTmp, "old2.html"), "b", 30 * 60 * 60 * 1000);
    await createFileWithAge(path.join(userTmp, "old3.html"), "c", 48 * 60 * 60 * 1000);
    // Create 1 recent file
    await createFileWithAge(path.join(userTmp, "recent.html"), "d", 1 * 60 * 60 * 1000);

    const deleted = await cleanupOldTmpFiles(tmpRoot);

    assert.equal(deleted, 3);
    // Recent file should still exist
    assert.equal(await fse.pathExists(path.join(userTmp, "recent.html")), true);
  });

  it("does not delete subdirectories inside _tmp", async () => {
    const userTmp = path.join(tmpRoot, "user1", "_tmp");
    // Create an old subdirectory
    const subDir = path.join(userTmp, "old-subdir");
    await fse.ensureDir(subDir);
    // Set directory mtime to old
    const targetTime = Date.now() - 25 * 60 * 60 * 1000;
    await fse.utimes(subDir, new Date(targetTime), new Date(targetTime));

    const deleted = await cleanupOldTmpFiles(tmpRoot);

    assert.equal(deleted, 0);
    assert.equal(await fse.pathExists(subDir), true);
  });

  it("handles multiple users", async () => {
    const user1Tmp = path.join(tmpRoot, "user1", "_tmp");
    const user2Tmp = path.join(tmpRoot, "user2", "_tmp");

    await createFileWithAge(path.join(user1Tmp, "old1.html"), "a", 25 * 60 * 60 * 1000);
    await createFileWithAge(path.join(user2Tmp, "old2.html"), "b", 30 * 60 * 60 * 1000);
    await createFileWithAge(path.join(user2Tmp, "recent.html"), "c", 1 * 60 * 60 * 1000);

    const deleted = await cleanupOldTmpFiles(tmpRoot);

    assert.equal(deleted, 2);
    assert.equal(await fse.pathExists(path.join(user1Tmp, "old1.html")), false);
    assert.equal(await fse.pathExists(path.join(user2Tmp, "old2.html")), false);
    assert.equal(await fse.pathExists(path.join(user2Tmp, "recent.html")), true);
  });

  it("respects custom maxAgeMs", async () => {
    const userTmp = path.join(tmpRoot, "user1", "_tmp");
    // Create a file that is 2 hours old
    await createFileWithAge(
      path.join(userTmp, "two-hour-file.html"),
      "content",
      2 * 60 * 60 * 1000,
    );

    // With default 24h max age, file should be kept
    let deleted = await cleanupOldTmpFiles(tmpRoot);
    assert.equal(deleted, 0);
    assert.equal(await fse.pathExists(path.join(userTmp, "two-hour-file.html")), true);

    // With 1h max age, file should be deleted
    deleted = await cleanupOldTmpFiles(tmpRoot, 1 * 60 * 60 * 1000);
    assert.equal(deleted, 1);
    assert.equal(await fse.pathExists(path.join(userTmp, "two-hour-file.html")), false);
  });

  it("handles non-existent dataDir gracefully", async () => {
    const nonExistent = path.join(tmpRoot, "does-not-exist");
    const deleted = await cleanupOldTmpFiles(nonExistent);

    assert.equal(deleted, 0);
  });

  it("skips non-directory entries in dataDir", async () => {
    // Create a regular file in dataDir (not a directory)
    await fse.writeFile(path.join(tmpRoot, "some-file.txt"), "not a directory", "utf-8");
    // Also create a valid user _tmp
    const userTmp = path.join(tmpRoot, "user1", "_tmp");
    await createFileWithAge(path.join(userTmp, "old.html"), "a", 25 * 60 * 60 * 1000);

    const deleted = await cleanupOldTmpFiles(tmpRoot);

    assert.equal(deleted, 1);
  });

  it("uses DEFAULT_MAX_AGE_MS of 24 hours", () => {
    assert.equal(DEFAULT_MAX_AGE_MS, 24 * 60 * 60 * 1000);
  });
});

// ---------------------------------------------------------------------------
// startPeriodicCleanup
// ---------------------------------------------------------------------------

describe("startPeriodicCleanup", () => {
  beforeEach(async () => {
    // 自清：tmpRoot 是跨运行复用的固定路径，残留过期文件会让本套件断言带上环境污染
    // （同 cleanupOldTmpFiles 的 deleted=6 事故）。每个用例都从空目录出发。
    await removeDirWithRetry(tmpRoot);
    await fse.ensureDir(tmpRoot);
  });

  afterEach(async () => {
    await removeDirWithRetry(tmpRoot);
  });

  it("returns a handle with a stop method", () => {
    const handle = startPeriodicCleanup(tmpRoot, 60_000);
    assert.equal(typeof handle.stop, "function");
    handle.stop();
  });

  it("runs initial cleanup immediately", async () => {
    const userTmp = path.join(tmpRoot, "user1", "_tmp");
    await createFileWithAge(path.join(userTmp, "old.html"), "a", 25 * 60 * 60 * 1000);

    const handle = startPeriodicCleanup(tmpRoot, 60_000);

    // Give the async cleanup a moment to complete
    await new Promise((resolve) => setTimeout(resolve, 100));

    assert.equal(await fse.pathExists(path.join(userTmp, "old.html")), false);

    handle.stop();
  });
});
