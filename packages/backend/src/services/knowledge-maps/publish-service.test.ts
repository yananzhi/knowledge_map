import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { removeDirWithRetry } from "../../_test-utils.js";
import { resolveDataSpace, resolveLayout } from "./paths.js";
import {
  createOperation,
  listOperations,
  listPendingOperations,
  readOperation,
  updateOperation,
} from "./operation-service.js";
import {
  cancelPublish,
  commitPublish,
  finalizePublish,
  recoverOperation,
  type PublishChange,
} from "./publish-service.js";
import { isMapErrorCode } from "./catalog-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-multi-map-publish");

function space() {
  const layout = resolveLayout(TEST_DIR);
  return resolveDataSpace(layout, "default");
}

async function newOperation(spaceObj = space()) {
  return createOperation(spaceObj, {
    type: "copy",
    sourceMapId: "map-math",
    targetMapId: "map-functions",
    idempotencyKey: null,
    requestDigest: "digest-1",
    summary: "复制 1 个分支",
  });
}

describe("knowledge-maps/operation-service", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("创建后可按 ID 读回，状态为 prepared", async () => {
    const s = space();
    const { operation, created } = await newOperation(s);
    assert.equal(created, true);
    assert.equal(operation.status, "prepared");
    assert.match(operation.operation_id, /^op-/);

    const read = await readOperation(s, operation.operation_id);
    assert.equal(read?.summary, "复制 1 个分支");
    assert.equal(read?.source_map_id, "map-math");
  });

  it("幂等键相同且摘要一致 → 返回原记录，不新增第二份", async () => {
    const s = space();
    const first = await createOperation(s, {
      type: "copy",
      idempotencyKey: "idem-1",
      requestDigest: "same",
    });
    const second = await createOperation(s, {
      type: "copy",
      idempotencyKey: "idem-1",
      requestDigest: "same",
    });
    assert.equal(second.created, false);
    assert.equal(second.operation.operation_id, first.operation.operation_id);
    assert.equal((await listOperations(s)).length, 1);
  });

  it("幂等键相同但摘要不同 → OPERATION_CONFLICT", async () => {
    const s = space();
    await createOperation(s, { type: "copy", idempotencyKey: "idem-2", requestDigest: "a" });
    await assert.rejects(
      () => createOperation(s, { type: "copy", idempotencyKey: "idem-2", requestDigest: "b" }),
      (err: unknown) => isMapErrorCode(err, "OPERATION_CONFLICT"),
    );
  });

  it("更新状态并保留创建时间", async () => {
    const s = space();
    const { operation } = await newOperation(s);
    await new Promise((r) => setTimeout(r, 5));
    const updated = await updateOperation(s, operation.operation_id, { status: "committing" });
    assert.equal(updated.status, "committing");
    assert.equal(updated.created_at, operation.created_at);
    assert.notEqual(updated.updated_at, operation.updated_at);
  });

  it("listPendingOperations 只返回未终态", async () => {
    const s = space();
    const a = await newOperation(s);
    const b = await newOperation(s);
    const c = await newOperation(s);
    await updateOperation(s, b.operation.operation_id, { status: "committing" });
    await updateOperation(s, c.operation.operation_id, { status: "completed" });

    const pending = await listPendingOperations(s);
    const ids = pending.map((op) => op.operation_id).sort();
    assert.deepEqual(ids, [a.operation.operation_id, b.operation.operation_id].sort());
  });

  it("损坏的操作文件不阻断列举", async () => {
    const s = space();
    const { operation } = await newOperation(s);
    await fse.writeFile(s.operationPathOf("op-broken"), "{not json");
    const all = await listOperations(s);
    assert.equal(all.length, 1);
    assert.equal(all[0].operation_id, operation.operation_id);
  });
});

describe("knowledge-maps/publish-service", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("单图文件创建/替换/删除一次发布生效", async () => {
    const s = space();
    await fse.outputJson(path.join(s.spaceRoot, "maps", "map-math", "map.json"), { label: "旧" });
    const { operation } = await newOperation(s);

    const changes: PublishChange[] = [
      { kind: "create-file", target: "maps/map-math/nodes/a/node.json", content: '{"id":"a"}', requireAbsent: true },
      { kind: "replace-file", target: "maps/map-math/map.json", content: '{"label":"新"}' },
      { kind: "remove-file", target: "maps/map-math/map.json.tmp" },
    ];
    const result = await commitPublish(s, { operationId: operation.operation_id, changes });
    assert.equal(result.status, "completed");

    const created = await fse.readFile(
      path.join(s.spaceRoot, "maps", "map-math", "nodes", "a", "node.json"),
      "utf-8",
    );
    assert.equal(created, '{"id":"a"}');
    const replaced = await fse.readJson(path.join(s.spaceRoot, "maps", "map-math", "map.json"));
    assert.equal(replaced.label, "新");
    // 暂存已清空仅由 finalize 负责
    await finalizePublish(s, operation.operation_id, { summary: "done" });
    assert.equal(await fse.pathExists(path.join(s.operationsDir, `${operation.operation_id}.staging`)), false);
    const op = await readOperation(s, operation.operation_id);
    assert.equal(op?.status, "completed");
  });

  it("目标已存在且要求不存在 → OPERATION_CONFLICT，目标不被覆盖", async () => {
    const s = space();
    const target = path.join(s.spaceRoot, "maps", "map-functions", "nodes", "function", "node.json");
    await fse.outputJson(target, { id: "existing" });
    const { operation } = await newOperation(s);

    await assert.rejects(
      () =>
        commitPublish(s, {
          operationId: operation.operation_id,
          changes: [
            { kind: "create-file", target: "maps/map-functions/nodes/function/node.json", content: '{"id":"new"}', requireAbsent: true },
          ],
        }),
      (err: unknown) => isMapErrorCode(err, "OPERATION_CONFLICT"),
    );
    assert.deepEqual(await fse.readJson(target), { id: "existing" });
  });

  it("替换时前置摘要不符 → OPERATION_CONFLICT（预览过期）", async () => {
    const s = space();
    const target = path.join(s.spaceRoot, "maps", "map-math", "map.json");
    await fse.outputJson(target, { label: "v1" });
    const { operation } = await newOperation(s);

    await assert.rejects(
      () =>
        commitPublish(s, {
          operationId: operation.operation_id,
          changes: [
            {
              kind: "replace-file",
              target: "maps/map-math/map.json",
              content: '{"label":"v2"}',
              expectedDigest: "not-the-real-digest",
            },
          ],
        }),
      (err: unknown) => isMapErrorCode(err, "OPERATION_CONFLICT"),
    );
    assert.deepEqual(await fse.readJson(target), { label: "v1" });
  });

  it("整目录发布：暂存目录 rename 到目标", async () => {
    const s = space();
    const staging = path.join(s.spaceRoot, "tmp-map-src");
    await fse.outputJson(path.join(staging, "map.json"), { id: "root", label: "新图" });
    await fse.outputJson(path.join(staging, "nodes", "root", "node.json"), { id: "root" });
    const { operation } = await newOperation(s);

    const result = await commitPublish(s, {
      operationId: operation.operation_id,
      changes: [
        { kind: "create-dir", target: "maps/map-functions", stagedDir: "tmp-map-src", requireAbsent: true },
      ],
    });
    assert.equal(result.status, "completed");
    const map = await fse.readJson(
      path.join(s.spaceRoot, "maps", "map-functions", "map.json"),
    );
    assert.equal(map.label, "新图");
    assert.equal(await fse.pathExists(staging), false);
  });

  it("发布决定前中断（prepared）→ 恢复为回滚，目标不变", async () => {
    const s = space();
    const target = path.join(s.spaceRoot, "maps", "map-math", "map.json");
    await fse.outputJson(target, { label: "原始" });
    const { operation } = await newOperation(s);

    // 模拟：只写了暂存，没写发布决定（commitPublish 未调用）
    await fse.ensureDir(path.join(s.operationsDir, `${operation.operation_id}.staging`));
    await fse.writeFile(
      path.join(s.operationsDir, `${operation.operation_id}.staging`, "journal.json"),
      "{}",
    );

    const action = await recoverOperation(s, operation.operation_id);
    assert.equal(action, "rolled-back");
    assert.deepEqual(await fse.readJson(target), { label: "原始" });
    const op = await readOperation(s, operation.operation_id);
    assert.equal(op?.status, "cancelled");
    assert.equal(
      await fse.pathExists(path.join(s.operationsDir, `${operation.operation_id}.staging`)),
      false,
    );
  });

  it("发布决定后中断（committing）→ 恢复续做同一结果，重复恢复不出第二份", async () => {
    const s = space();
    const target = path.join(s.spaceRoot, "maps", "map-math", "nodes", "a", "node.json");
    const { operation } = await newOperation(s);

    // 手工制造「决定已落盘、变更未应用」的状态
    await fse.ensureDir(path.join(s.operationsDir, `${operation.operation_id}.staging`));
    const stagingDir = path.join(s.operationsDir, `${operation.operation_id}.staging`);
    await fse.writeFile(path.join(stagingDir, "file-c1"), '{"id":"a"}');
    await fse.writeJson(path.join(stagingDir, "journal.json"), {
      version: 1,
      spaceRoot: s.spaceRoot,
      entries: [
        {
          id: "c1",
          kind: "create-file",
          target: "maps/map-math/nodes/a/node.json",
          stagedFile: "file-c1",
          requireAbsent: true,
          digest: "x",
        },
      ],
      appliedIds: [],
    });
    await updateOperation(s, operation.operation_id, { status: "committing" });

    const action = await recoverOperation(s, operation.operation_id);
    assert.equal(action, "resumed");
    assert.equal(await fse.readFile(target, "utf-8"), '{"id":"a"}');

    // 再恢复一次：不变、不报错
    const again = await recoverOperation(s, operation.operation_id);
    assert.equal(again, "resumed");
    assert.equal(await fse.readFile(target, "utf-8"), '{"id":"a"}');
  });

  it("取消只清暂存，不动目标，记录为 cancelled", async () => {
    const s = space();
    const target = path.join(s.spaceRoot, "keep.txt");
    await fse.ensureDir(s.spaceRoot);
    await fse.writeFile(target, "keep");
    const { operation } = await newOperation(s);
    await fse.ensureDir(path.join(s.operationsDir, `${operation.operation_id}.staging`));

    await cancelPublish(s, operation.operation_id, "用户取消");
    const op = await readOperation(s, operation.operation_id);
    assert.equal(op?.status, "cancelled");
    assert.equal(op?.error, "用户取消");
    assert.equal(await fse.readFile(target, "utf-8"), "keep");
  });

  it("已完成的操作不能再次发布或取消", async () => {
    const s = space();
    const { operation } = await newOperation(s);
    await commitPublish(s, { operationId: operation.operation_id, changes: [] });
    await finalizePublish(s, operation.operation_id, {});

    const again = await commitPublish(s, { operationId: operation.operation_id, changes: [] });
    assert.equal(again.status, "completed");
    await assert.rejects(
      () => cancelPublish(s, operation.operation_id, "x"),
      (err: unknown) => isMapErrorCode(err, "OPERATION_CONFLICT"),
    );
  });

  it("路径越界被拒绝", async () => {
    const s = space();
    const { operation } = await newOperation(s);
    await assert.rejects(
      () =>
        commitPublish(s, {
          operationId: operation.operation_id,
          changes: [{ kind: "create-file", target: "../../evil.txt", content: "x" }],
        }),
      (err: unknown) => isMapErrorCode(err, "INVALID_REQUEST"),
    );
  });
});
