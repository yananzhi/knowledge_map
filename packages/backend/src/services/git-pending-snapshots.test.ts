import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";
import { removeDirWithRetry } from "../_test-utils.js";
import { GitStateService } from "./git-state-service.js";
import {
  clearSatisfiedPendingSnapshots,
  readPendingSnapshots,
  recordPendingSnapshot,
  retryPendingSnapshots,
} from "./git-pending-snapshots.js";
import { bumpMapRevision, getMapRevision } from "./concurrency/runtime-state.js";

const TEST_DIR = path.join(process.cwd(), `data-test-pending-snapshots-${process.pid}`);
const USER = "u1";

describe("pending Git snapshots", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("records failed snapshots, retries with a real commit and clears covered entries", async () => {
    const userDir = path.join(TEST_DIR, USER);
    await fse.ensureDir(userDir);
    const mapPath = path.join(userDir, "map.json");
    await fse.writeJson(mapPath, { id: "root", _version: CURRENT_DATA_VERSION, children: [] }, { spaces: 2 });
    const svc = new GitStateService(TEST_DIR);
    await svc.ensureRepo(USER);
    await svc.autoCommit(USER, "base");

    await fse.writeJson(
      mapPath,
      { id: "root", _version: CURRENT_DATA_VERSION, children: [{ id: "a", label: "A", ref: "nodes/a/node.json" }] },
      { spaces: 2 },
    );
    bumpMapRevision(userDir);
    const requestedRevision = getMapRevision(userDir);
    await recordPendingSnapshot(TEST_DIR, {
      userId: USER,
      message: "post-prompt: changed",
      error: "simulated commit failure",
      requestedRevision,
    });
    const pending = await readPendingSnapshots(TEST_DIR);
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.attempts, 1);
    assert.equal(pending[0]!.requestedRevision, requestedRevision);

    const result = await retryPendingSnapshots(TEST_DIR);
    assert.deepEqual(result, { attempted: 1, committed: 1, failed: 0, remaining: 0 });
    assert.deepEqual(await readPendingSnapshots(TEST_DIR), []);
    const head = await svc.getHeadCommit(USER);
    assert.match(head.message, /retry-pending-snapshot: post-prompt: changed/);
  });

  it("keeps a pending entry with attempts/lastError when retry fails, and clears only revisions covered by a later captured snapshot", async () => {
    const userDir = path.join(TEST_DIR, USER);
    await fse.ensureDir(userDir);
    await bumpMapRevision(userDir);
    await bumpMapRevision(userDir);
    const rev = getMapRevision(userDir);
    // One entry requested at rev, another later (rev + 1) to test partial clearing.
    await recordPendingSnapshot(TEST_DIR, {
      userId: USER,
      message: "retry-me",
      error: "first failure",
      requestedRevision: rev,
    });
    await recordPendingSnapshot(TEST_DIR, {
      userId: USER,
      message: "future-entry",
      error: "other",
      requestedRevision: rev + 1,
    });
    const failingService = {
      withRepositoryWriteLock: async () => {
        throw new Error("disk full");
      },
    };
    const result = await retryPendingSnapshots(TEST_DIR, { service: failingService });
    assert.equal(result.attempted, 2);
    assert.equal(result.failed, 2);
    assert.equal(result.committed, 0);
    const afterFail = await readPendingSnapshots(TEST_DIR);
    assert.equal(afterFail.length, 2);
    const retried = afterFail.find((e) => e.message === "retry-me")!;
    assert.equal(retried.attempts, 2);
    assert.equal(retried.lastError, "disk full");

    const removed = await clearSatisfiedPendingSnapshots(TEST_DIR, USER, rev);
    assert.equal(removed, 1);
    const left = await readPendingSnapshots(TEST_DIR);
    assert.equal(left.length, 1);
    assert.equal(left[0]!.message, "future-entry");
  });

  it("a successful autoCommitIfAvailable clears covered pending snapshots", async () => {
    const userDir = path.join(TEST_DIR, USER);
    await fse.ensureDir(userDir);
    const mapPath = path.join(userDir, "map.json");
    await fse.writeJson(mapPath, { id: "root", _version: CURRENT_DATA_VERSION, children: [] }, { spaces: 2 });
    await recordPendingSnapshot(TEST_DIR, {
      userId: USER,
      message: "post-prompt: older",
      error: "old failure",
      requestedRevision: 0,
    });
    const svc = new GitStateService(TEST_DIR);
    await svc.ensureRepo(USER);
    const commit = await svc.autoCommitIfAvailable(USER, "auto: captured later");
    assert.ok(commit);
    assert.deepEqual(await readPendingSnapshots(TEST_DIR), []);
  });
});
