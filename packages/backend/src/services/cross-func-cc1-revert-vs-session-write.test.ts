/**
 * 交叉功能测试 CC1 — git 回退与 session/编辑写互斥（withWriteLock）
 *
 * 守护不变式：git revertToCommit 传入 mapService 后，整个回退包在该 user 的
 * withWriteLock 内，与 session turn / 直接 REST 写互斥。这是方案 B 修复的核心裂缝
 * ——此前 revertToCommit 只拿 withCommitLock，git 的文件级写绕过 MapService，
 * 可与并发 writeNode 互相覆盖。
 *
 * 验证点：
 *   1. 回退持锁期间，一个 withWriteLock 写操作阻塞，不与回退重叠。
 *   2. 回退完成后 revision 被 bump（polling 客户端能感知）。
 *   3. 回退与写不重叠（串行），最终数据一致。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { GitStateService } from "./git-state-service.js";
import { MapService } from "./map-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test", "cross-func-cc1-revert-vs-write");

describe("CC1 git revert vs session write — mutual exclusion", () => {
  const userId = "user1";
  let git: GitStateService;
  let mapService: MapService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
    git = new GitStateService(TEST_DIR);
    mapService = new MapService(TEST_DIR);
    await git.ensureRepo(userId);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("revert waits for an in-flight write lock — mutual exclusion proven", async () => {
    // Seed: one node + commit (revert target).
    await mapService.initUser(userId, [{ id: "math", label: "数学" }]);
    const c1 = await git.autoCommitIfAvailable(userId, "seed: math");

    // Add a child + commit — state to be reverted away.
    await mapService.addNode(userId, "math", { id: "math-child", label: "子节点" });
    await git.autoCommitIfAvailable(userId, "add child");

    // A "session write" grabs the write lock first and holds it via a gate.
    // This simulates an in-flight agent turn / edit when the revert is requested.
    let releaseWrite: (() => void) | null = null;
    const writeGate = new Promise<void>((r) => { releaseWrite = r; });
    let writeDone = false;
    const writeP = mapService.withWriteLock(userId, async () => {
      await writeGate;
      writeDone = true;
    });

    // While the write holds the lock, start the revert. It must block on
    // withWriteLock — it should NOT complete before we release the write gate.
    let revertCompleted = false;
    const revertP = git.revertToCommit(userId, c1!.fullHash, mapService).then(() => {
      revertCompleted = true;
    });

    // Yield to the event loop a few times so revertP would run if it could.
    await new Promise<void>((r) => setTimeout(r, 30));
    assert.equal(revertCompleted, false, "revert must block while write lock is held");
    assert.equal(writeDone, false, "write still holding");

    // Release the write — revert should now acquire and complete.
    releaseWrite!();
    await writeP;
    await revertP;

    assert.equal(revertCompleted, true, "revert completes after write releases");

    // Child was reverted away.
    const afterRevert = await mapService.readFullMap(userId);
    assert.ok(!Object.prototype.hasOwnProperty.call(afterRevert.nodes, "math-child"), "child reverted away");
  });

  it("revert bumps map revision so polling clients refresh", async () => {
    await mapService.initUser(userId, [{ id: "math", label: "数学" }]);
    const c1 = await git.autoCommitIfAvailable(userId, "seed");

    const revBefore = mapService.getRevision(userId);
    await mapService.addNode(userId, "math", { id: "child", label: "C" });
    await git.autoCommitIfAvailable(userId, "add child");
    const revAfterAdd = mapService.getRevision(userId);
    // addNode itself does not bump (revision bumps at logical boundaries); revert should.

    await git.revertToCommit(userId, c1!.fullHash, mapService);
    const revAfterRevert = mapService.getRevision(userId);

    assert.ok(revAfterRevert > revBefore, "revision must increase after revert");
    assert.ok(revAfterRevert > revAfterAdd, "revision must increase after revert even if add didn't bump");
  });
});
