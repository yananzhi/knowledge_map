/**
 * 评审 TDD 用例（git-state-service / I05.2）。
 *   [边界] listChangedFiles 把调用方给的 revision 直接拼进 git 参数：
 *          以 `--` 开头的值会被 git 当成选项（如 --output=<file>）→ 可写任意文件。
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { removeDirWithRetry } from "../_test-utils.js";
import { GitStateService } from "./git-state-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-git-state-review");
const USER = "default";

describe("review-tdd: git-state-service.listChangedFiles", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("[边界] revision 以 -- 开头时不得被当成 git 选项（不得写文件）", async () => {
    const git = new GitStateService(TEST_DIR);
    await git.ensureRepo(USER);
    await fse.writeFile(path.join(TEST_DIR, USER, "a.txt"), "one", "utf-8");
    await git.autoCommit(USER, "c1");
    const head = await git.getHeadCommit(USER);

    const changed = await git.listChangedFiles(USER, "--output=injected", head.fullHash);
    const entries = await fse.readdir(path.join(TEST_DIR, USER));
    const injected = entries.filter((name) => name.startsWith("injected"));
    assert.deepEqual(injected, [], "不得把 revision 当作 --output 选项写文件");
    assert.deepEqual(changed, []);
  });

  it("[边界] 正常范围仍返回变更文件（回归）", async () => {
    const git = new GitStateService(TEST_DIR);
    await git.ensureRepo(USER);
    await fse.writeFile(path.join(TEST_DIR, USER, "a.txt"), "one", "utf-8");
    await git.autoCommit(USER, "c1");
    const base = await git.getHeadCommit(USER);
    await fse.writeFile(path.join(TEST_DIR, USER, "b.txt"), "two", "utf-8");
    await git.autoCommit(USER, "c2");
    const head = await git.getHeadCommit(USER);

    const changed = await git.listChangedFiles(USER, base.fullHash, head.fullHash);
    assert.deepEqual(changed, ["b.txt"]);
  });
});
