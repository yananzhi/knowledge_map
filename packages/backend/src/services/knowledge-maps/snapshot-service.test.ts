import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";
import { simpleGit } from "simple-git";
import { removeDirWithRetry } from "../../_test-utils.js";
import { ensureCatalog, registerMap } from "./catalog-service.js";
import { GitStateService } from "../git-state-service.js";
import { createOperation, readOperation } from "./operation-service.js";
import { resolveDataSpace, resolveLayout } from "./paths.js";
import { commitPublish } from "./publish-service.js";
import {
  flushAllPendingSnapshots,
  flushPendingSnapshots,
  listPendingSnapshots,
  recordOperationSnapshot,
  recordOperationSnapshotsForChanges,
  type SnapshotGit,
} from "./snapshot-service.js";
import { recoverAllPendingOperations } from "./startup-maintenance.js";

const TEST_DIR = path.join(process.cwd(), "data-test-multi-map-snapshot");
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

function throwingGit(): SnapshotGit {
  return {
    isGitAvailable: async () => true,
    commitPathsIfAvailable: async () => {
      throw new Error("commit boom");
    },
    getHeadCommit: async () => {
      throw new Error("no head");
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
    for (const nodeId of ["a", "b"]) {
      await fse.outputJson(path.join(dir, "nodes", nodeId, "node.json"), {
        id: nodeId,
        label: nodeId,
        children: [],
        _version: CURRENT_DATA_VERSION,
      });
    }
  }
  const git = realGit();
  await git.ensureRepo(SOURCE);
  await git.ensureRepo(TARGET);
}

async function newOperation(type: "move" | "copy" = "move") {
  const { operation } = await createOperation(space(), {
    type,
    sourceMapId: SOURCE,
    targetMapId: TARGET,
    summary: "测试操作",
  });
  return operation;
}

async function showNames(commit: string): Promise<string[]> {
  const output = await simpleGit(space().mapDirOf(TARGET)).raw([
    "show",
    "--name-only",
    "--pretty=format:",
    commit,
  ]);
  return output
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .sort();
}

async function writeNode(mapId: string, nodeId: string, label: string): Promise<void> {
  await fse.writeJson(path.join(space().mapDirOf(mapId), "nodes", nodeId, "node.json"), {
    id: nodeId,
    label,
    children: [],
    _version: CURRENT_DATA_VERSION,
  });
}

describe("knowledge-maps/snapshot-service (I05.2)", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await seed();
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("Git 可用且提交成功 → recorded，commit 非空，无待补文件", async () => {
    const operation = await newOperation();
    await writeNode(TARGET, "a", "after-publish");
    const result = await recordOperationSnapshot(space(), {
      mapId: TARGET,
      operationId: operation.operation_id,
      message: "post-move: 测试",
      paths: ["nodes/a/node.json"],
      git: realGit(),
    });
    assert.equal(result.state.status, "recorded");
    assert.ok(result.state.commit);
    assert.equal(result.pendingId, null);
    assert.equal(await fse.pathExists(space().operationSnapshotPathOf(operation.operation_id, TARGET)), false);
    const log = await realGit().getLog(TARGET, 10);
    assert.ok(log.some((entry) => entry.message.includes("post-move")));
  });

  it("Git 不可用 → pending，捕获内容与记录落盘", async () => {
    const operation = await newOperation();
    const result = await recordOperationSnapshot(space(), {
      mapId: TARGET,
      operationId: operation.operation_id,
      message: "post-move: 待补",
      paths: ["nodes/a/node.json", "nodes/b/node.json"],
      git: unavailableGit(),
    });
    assert.equal(result.state.status, "pending");
    assert.ok(result.pendingId);
    const record = await fse.readJson(
      space().operationSnapshotPathOf(operation.operation_id, TARGET),
    );
    assert.equal(record.status, "pending");
    assert.equal(record.files.length, 2);
    assert.ok(record.files.every((f: { captured_blob: string | null }) => f.captured_blob));
    assert.equal((await listPendingSnapshots(space(), TARGET)).length, 1);
  });

  it("Git 提交抛错 → 不冒泡给发布调用方，降级为 pending", async () => {
    const operation = await newOperation();
    const result = await recordOperationSnapshot(space(), {
      mapId: TARGET,
      operationId: operation.operation_id,
      message: "post-move: 失败降级",
      paths: ["nodes/a/node.json"],
      git: throwingGit(),
    });
    assert.equal(result.state.status, "pending");
  });

  it("补记前文件未变 → 生成提交并清理捕获目录", async () => {
    const operation = await newOperation();
    await writeNode(TARGET, "a", "pending-unchanged");
    await recordOperationSnapshot(space(), {
      mapId: TARGET,
      operationId: operation.operation_id,
      message: "post-move: 补记",
      paths: ["nodes/a/node.json"],
      git: unavailableGit(),
    });
    const flushed = await flushPendingSnapshots(space(), TARGET, realGit());
    assert.equal(flushed.length, 1);
    assert.equal(flushed[0]?.status, "recorded");
    assert.ok(flushed[0]?.commit);
    const record = await fse.readJson(
      space().operationSnapshotPathOf(operation.operation_id, TARGET),
    );
    assert.equal(record.status, "recorded");
    assert.equal(await fse.pathExists(space().operationSnapshotDirOf(operation.operation_id, TARGET)), false);
    assert.deepEqual(await showNames(record.commit), ["nodes/a/node.json"]);
  });

  it("补记前文件改内容 → 该文件 skipped，不进入提交；其余照记", async () => {
    const operation = await newOperation();
    await writeNode(TARGET, "a", "pending-a");
    await writeNode(TARGET, "b", "pending-b");
    await recordOperationSnapshot(space(), {
      mapId: TARGET,
      operationId: operation.operation_id,
      message: "post-move: 部分跳过",
      paths: ["nodes/a/node.json", "nodes/b/node.json"],
      git: unavailableGit(),
    });
    await fse.writeFile(
      path.join(space().mapDirOf(TARGET), "nodes/a/node.json"),
      JSON.stringify({ id: "a", label: "changed", children: [], _version: CURRENT_DATA_VERSION }),
    );
    const flushed = await flushPendingSnapshots(space(), TARGET, realGit());
    assert.equal(flushed[0]?.status, "recorded");
    assert.deepEqual(flushed[0]?.skipped.map((s) => s.path), ["nodes/a/node.json"]);
    assert.deepEqual(await showNames(flushed[0]?.commit ?? ""), ["nodes/b/node.json"]);
  });

  it("补记前文件被删除 → 按跳过处理，不把删除写进历史", async () => {
    const operation = await newOperation();
    await writeNode(TARGET, "a", "pending-a-deleted");
    await writeNode(TARGET, "b", "pending-b-kept");
    await recordOperationSnapshot(space(), {
      mapId: TARGET,
      operationId: operation.operation_id,
      message: "post-move: 删除跳过",
      paths: ["nodes/a/node.json", "nodes/b/node.json"],
      git: unavailableGit(),
    });
    await fse.remove(path.join(space().mapDirOf(TARGET), "nodes/a/node.json"));
    const flushed = await flushPendingSnapshots(space(), TARGET, realGit());
    assert.equal(flushed[0]?.status, "recorded");
    assert.deepEqual(flushed[0]?.skipped.map((s) => s.path), ["nodes/a/node.json"]);
    assert.deepEqual(await showNames(flushed[0]?.commit ?? ""), ["nodes/b/node.json"]);
  });

  it("捕获后新增无关文件 → 不进入本次补记提交", async () => {
    const operation = await newOperation();
    await writeNode(TARGET, "a", "pending-unrelated");
    await recordOperationSnapshot(space(), {
      mapId: TARGET,
      operationId: operation.operation_id,
      message: "post-move: 无关文件",
      paths: ["nodes/a/node.json"],
      git: unavailableGit(),
    });
    await fse.writeFile(path.join(space().mapDirOf(TARGET), "other.txt"), "later");
    const flushed = await flushPendingSnapshots(space(), TARGET, realGit());
    assert.deepEqual(await showNames(flushed[0]?.commit ?? ""), ["nodes/a/node.json"]);
    const status = await simpleGit(space().mapDirOf(TARGET)).status();
    assert.ok(status.not_added.includes("other.txt"));
  });

  it("全部文件被跳过 → superseded，不创建提交", async () => {
    const operation = await newOperation();
    await recordOperationSnapshot(space(), {
      mapId: TARGET,
      operationId: operation.operation_id,
      message: "post-move: 全部跳过",
      paths: ["nodes/a/node.json"],
      git: unavailableGit(),
    });
    await fse.writeFile(path.join(space().mapDirOf(TARGET), "nodes/a/node.json"), "{}");
    const flushed = await flushPendingSnapshots(space(), TARGET, realGit());
    assert.equal(flushed[0]?.status, "superseded");
    assert.equal(flushed[0]?.commit, null);
    const latest = await readOperation(space(), operation.operation_id);
    assert.equal(latest?.target_snapshot?.status, "unavailable");
    assert.equal(latest?.target_snapshot?.pending_id, null);
  });

  it("同一地图多条 pending 按创建顺序补记", async () => {
    const first = await newOperation();
    const second = await newOperation();
    await writeNode(TARGET, "a", "multi-1");
    await writeNode(TARGET, "b", "multi-2");
    for (const [op, file] of [
      [first, "nodes/a/node.json"],
      [second, "nodes/b/node.json"],
    ] as const) {
      await recordOperationSnapshot(space(), {
        mapId: TARGET,
        operationId: op.operation_id,
        message: `post-move: ${op.operation_id}`,
        paths: [file],
        git: unavailableGit(),
      });
    }
    const flushed = await flushPendingSnapshots(space(), TARGET, realGit());
    assert.equal(flushed.length, 2);
    assert.ok(flushed.every((item) => item.status === "recorded"));
  });

  it("Git 仍不可用 → flush 保持 pending", async () => {
    const operation = await newOperation();
    await recordOperationSnapshot(space(), {
      mapId: TARGET,
      operationId: operation.operation_id,
      message: "post-move: 仍不可用",
      paths: ["nodes/a/node.json"],
      git: unavailableGit(),
    });
    const flushed = await flushPendingSnapshots(space(), TARGET, unavailableGit());
    assert.deepEqual(flushed, []);
    const record = await fse.readJson(
      space().operationSnapshotPathOf(operation.operation_id, TARGET),
    );
    assert.equal(record.status, "pending");
  });

  it("按变更清单记录源/目标两图快照状态", async () => {
    const operation = await newOperation();
    await writeNode(TARGET, "a", "moved-in");
    await fse.remove(path.join(space().mapDirOf(SOURCE), "nodes/a/node.json"));
    const result = await recordOperationSnapshotsForChanges(
      space(),
      operation.operation_id,
      [
        { kind: "remove-file", target: `maps/${SOURCE}/nodes/a/node.json` },
        {
          kind: "create-file",
          target: `maps/${TARGET}/nodes/a/node.json`,
          content: JSON.stringify({ id: "a", label: "a", children: [], _version: CURRENT_DATA_VERSION }),
          requireAbsent: true,
        },
      ],
      realGit(),
    );
    assert.equal(result.source?.status, "recorded");
    assert.equal(result.target?.status, "recorded");
    const latest = await readOperation(space(), operation.operation_id);
    assert.equal(latest?.source_snapshot?.status, "recorded");
    assert.equal(latest?.target_snapshot?.status, "recorded");
  });

  it("create-dir 变更按目录展开为地图相对路径", async () => {
    const operation = await newOperation();
    await writeNode(TARGET, "a", "dir-snapshot");
    const result = await recordOperationSnapshotsForChanges(
      space(),
      operation.operation_id,
      [{ kind: "create-dir", target: `maps/${TARGET}/nodes/a` }],
      realGit(),
    );
    assert.equal(result.target?.status, "recorded");
    assert.deepEqual(await showNames(result.target?.commit ?? ""), ["nodes/a/node.json"]);
  });

  it("Git 不可用时按变更清单记录 → 两图都 pending", async () => {
    const operation = await newOperation();
    await writeNode(TARGET, "a", "moved-in-pending");
    await fse.remove(path.join(space().mapDirOf(SOURCE), "nodes/a/node.json"));
    const result = await recordOperationSnapshotsForChanges(
      space(),
      operation.operation_id,
      [
        { kind: "remove-file", target: `maps/${SOURCE}/nodes/a/node.json` },
        {
          kind: "create-file",
          target: `maps/${TARGET}/nodes/a/node.json`,
          content: "{}",
          requireAbsent: true,
        },
      ],
      unavailableGit(),
    );
    assert.equal(result.source?.status, "pending");
    assert.equal(result.target?.status, "pending");
    assert.notEqual(result.source?.pending_id, result.target?.pending_id);
  });

  it("启动恢复：committing 操作续做并 completed", async () => {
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
    const result = await recoverAllPendingOperations(TEST_DIR);
    assert.equal(result.resumed, 1);
    assert.equal((await readOperation(space(), operation.operation_id))?.status, "completed");
  });

  it("启动补记：数据根下所有 V1 图的 pending 快照都会被 flush", async () => {
    const operation = await newOperation();
    await writeNode(TARGET, "a", "flush-all");
    await recordOperationSnapshot(space(), {
      mapId: TARGET,
      operationId: operation.operation_id,
      message: "post-move: flush-all",
      paths: ["nodes/a/node.json"],
      git: unavailableGit(),
    });
    const flushed = await flushAllPendingSnapshots(TEST_DIR);
    assert.equal(flushed.length, 1);
    assert.equal(flushed[0]?.mapId, TARGET);
    assert.equal(flushed[0]?.status, "recorded");
  });
});
