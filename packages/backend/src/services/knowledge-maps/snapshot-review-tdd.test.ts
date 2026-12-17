/**
 * 评审 TDD 用例（snapshot-service / startup-maintenance / I05.2）。
 *   [异常] 启动续做后暂存目录残留
 *   [一致性] 补记成功但没有回写操作记录的快照状态
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";
import { removeDirWithRetry } from "../../_test-utils.js";
import { ensureCatalog, registerMap } from "./catalog-service.js";
import { GitStateService } from "../git-state-service.js";
import { createOperation, readOperation } from "./operation-service.js";
import { resolveDataSpace, resolveLayout } from "./paths.js";
import { commitPublish } from "./publish-service.js";
import {
  flushPendingSnapshots,
  recordOperationSnapshotsForChanges,
  type SnapshotGit,
} from "./snapshot-service.js";
import { recoverAllPendingOperations } from "./startup-maintenance.js";

const TEST_DIR = path.join(process.cwd(), "data-test-multi-map-snapshot-review");
const USER = "default";
const SOURCE = "map-math";
const TARGET = "map-functions";

function layout() {
  return resolveLayout(TEST_DIR);
}

function space() {
  return resolveDataSpace(layout(), USER);
}

function realGit(): GitStateService {
  return new GitStateService(space().mapsDir);
}

function unavailableGit(): SnapshotGit {
  return {
    isGitAvailable: async () => false,
    commitPathsIfAvailable: async () => null,
    getHeadCommit: async () => {
      throw new Error("git unavailable");
    },
  };
}

async function seed(): Promise<void> {
  await ensureCatalog({
    layout: layout(),
    userId: USER,
    firstMap: { id: SOURCE, name: "数学", legacy: true },
    now: "2026-01-01T00:00:00.000Z",
  });
  await registerMap(layout(), USER, { name: "函数专题", requestedId: TARGET });
  for (const mapId of [SOURCE, TARGET]) {
    const dir = space().mapDirOf(mapId);
    await fse.outputJson(path.join(dir, "map.json"), {
      id: "root",
      label: mapId,
      _version: CURRENT_DATA_VERSION,
      _migration_failed: false,
      children: [],
    });
    await fse.outputJson(path.join(dir, "nodes", "a", "node.json"), {
      id: "a",
      label: "a",
      children: [],
      _version: CURRENT_DATA_VERSION,
    });
  }
  const git = realGit();
  await git.ensureRepo(SOURCE);
  await git.ensureRepo(TARGET);
}

async function newOperation() {
  const { operation } = await createOperation(space(), {
    type: "move",
    sourceMapId: SOURCE,
    targetMapId: TARGET,
    summary: "测试操作",
  });
  return operation;
}

describe("review-tdd: snapshot-service", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await seed();
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("[异常] 启动续做 committing 操作后不留暂存目录", async () => {
    const operation = await newOperation();
    await commitPublish(space(), {
      operationId: operation.operation_id,
      changes: [
        {
          kind: "create-file",
          target: `maps/${TARGET}/nodes/a/new.json`,
          content: "{}",
          requireAbsent: true,
        },
      ],
    });
    const stagingDir = path.join(space().operationsDir, `${operation.operation_id}.staging`);
    assert.equal(await fse.pathExists(stagingDir), true, "前置条件：commitPublish 留下暂存");

    const result = await recoverAllPendingOperations(TEST_DIR);
    assert.equal(result.resumed, 1);
    const latest = await readOperation(space(), operation.operation_id);
    assert.equal(latest?.status, "completed");
    assert.equal(latest?.summary, "测试操作", "续做收尾不得抹掉创建时写入的摘要");
    assert.equal(await fse.pathExists(stagingDir), false, "续做完成后应清理暂存目录");
  });

  it("[一致性] 补记成功后操作记录的快照状态应回写为 recorded", async () => {
    const operation = await newOperation();
    await fse.writeJson(path.join(space().mapDirOf(TARGET), "nodes", "a", "extra.json"), {
      id: "extra",
      label: "extra",
      children: [],
      _version: CURRENT_DATA_VERSION,
    });
    const recorded = await recordOperationSnapshotsForChanges(
      space(),
      operation.operation_id,
      [
        {
          kind: "replace-file",
          target: `maps/${TARGET}/nodes/a/extra.json`,
          content: "{}",
        },
      ],
      unavailableGit(),
    );
    assert.equal(recorded.target?.status, "pending");
    assert.equal((await readOperation(space(), operation.operation_id))?.target_snapshot?.status, "pending");

    const flushed = await flushPendingSnapshots(space(), TARGET, realGit());
    assert.equal(flushed[0]?.status, "recorded");

    const latest = await readOperation(space(), operation.operation_id);
    assert.equal(latest?.target_snapshot?.status, "recorded", "补记成功后应同步操作记录");
    assert.equal(latest?.target_snapshot?.pending_id, null);
    assert.equal(latest?.target_snapshot?.commit, flushed[0]?.commit);
  });
});
