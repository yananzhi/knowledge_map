import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { z } from "zod";
import {
  CURRENT_DATA_VERSION,
  type MapOperation,
  type MapOperationPreview,
} from "@knowledge-world/shared";
import { removeDirWithRetry } from "../../_test-utils.js";
import {
  archiveMap,
  ensureCatalog,
  isMapErrorCode,
  registerMap,
} from "./catalog-service.js";
import { resolveDataSpace, resolveLayout } from "./paths.js";
import {
  cancelOperationPreview,
  cleanupStalePreviews,
  clearMapOperationHandlersForTest,
  confirmOperationPreview,
  createOperationPreview,
  registerMapOperationHandler,
  toOperationPreviewView,
  type MapOperationHandler,
} from "./preview-service.js";
import { commitPublish } from "./publish-service.js";
import { readOperation } from "./operation-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-multi-map-preview");
const USER = "default";
const SOURCE = "map-math";
const TARGET = "map-functions";

let buildChangesCalls = 0;

function layout() {
  return resolveLayout(TEST_DIR);
}

function space() {
  return resolveDataSpace(layout(), USER);
}

async function seedMaps(): Promise<void> {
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
    await fse.outputFile(path.join(dir, "fact.txt"), "v1");
  }
}

async function readFact(targetMapId: string | null): Promise<string> {
  if (!targetMapId) return "";
  const file = path.join(space().mapDirOf(targetMapId), "fact.txt");
  try {
    return await fse.readFile(file, "utf-8");
  } catch {
    return "missing";
  }
}

const handler: MapOperationHandler = {
  type: "copy",
  input: z.object({ fact: z.string().optional() }),
  async buildPreview(ctx) {
    const fact = await readFact(ctx.targetMapId);
    return {
      summary: "复制 1 个分支（8 个节点，3 页）",
      effects: [{ kind: "copy", label: "复制 1 个分支", count: 8 }],
      facts: [{ key: "target.fact", digest: fact }],
      handler_input: { fact },
      objects: [{ source_id: "function", target_id: "function", pages: { "intro.html": "intro2.html" } }],
    };
  },
  async revalidate(ctx, preview) {
    const actual = await readFact(ctx.targetMapId);
    const expected = preview.facts.find((f) => f.key === "target.fact")?.digest ?? "";
    return actual === expected
      ? []
      : [{ key: "target.fact", label: "目标图状态", expected, actual }];
  },
  async buildChanges(ctx) {
    buildChangesCalls++;
    const target = ctx.targetMapId;
    if (!target) throw new Error("target required");
    return [
      {
        kind: "create-file",
        target: `maps/${target}/result.txt`,
        content: "ok",
        requireAbsent: true,
      },
    ];
  },
};

async function newPreview() {
  return createOperationPreview(layout(), USER, {
    type: "copy",
    source_map_id: SOURCE,
    target_map_id: TARGET,
    parent_id: "root",
    input: {},
  });
}

function tokenOf(preview: MapOperationPreview): string {
  return preview.preview_token;
}

async function cancelForTest(operationId: string, token: string): Promise<MapOperation> {
  return cancelOperationPreview(layout(), USER, operationId, { preview_token: token });
}

describe("knowledge-maps/preview-service (I03.4)", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    buildChangesCalls = 0;
    clearMapOperationHandlersForTest();
    registerMapOperationHandler(handler);
    await seedMaps();
  });

  afterEach(async () => {
    clearMapOperationHandlersForTest();
    await removeDirWithRetry(TEST_DIR);
  });

  it("未注册 handler → INVALID_REQUEST，且不落操作记录", async () => {
    clearMapOperationHandlersForTest();
    await assert.rejects(
      () => newPreview(),
      (err: unknown) => isMapErrorCode(err, "INVALID_REQUEST"),
    );
    assert.deepEqual(await fse.readdir(space().operationsDir).catch(() => []), []);
  });

  it("输入 schema 失败 → INVALID_REQUEST，不落操作记录", async () => {
    await assert.rejects(
      () =>
        createOperationPreview(layout(), USER, {
          type: "copy",
          source_map_id: SOURCE,
          target_map_id: TARGET,
          input: { fact: 123 },
        }),
      (err: unknown) => isMapErrorCode(err, "INVALID_REQUEST"),
    );
    assert.deepEqual(await fse.readdir(space().operationsDir).catch(() => []), []);
  });

  it("目标地图 archived → MAP_ARCHIVED", async () => {
    await archiveMap(layout(), USER, TARGET);
    await assert.rejects(() => newPreview(), (err: unknown) => isMapErrorCode(err, "MAP_ARCHIVED"));
  });

  it("目标地图不存在 → MAP_NOT_FOUND", async () => {
    await assert.rejects(
      () =>
        createOperationPreview(layout(), USER, {
          type: "copy",
          source_map_id: SOURCE,
          target_map_id: "map-missing",
          input: {},
        }),
      (err: unknown) => isMapErrorCode(err, "MAP_NOT_FOUND"),
    );
  });

  it("合法预览：操作 prepared、预览文件落盘、token/expires/digest 存在", async () => {
    const { preview, operation } = await newPreview();
    assert.equal(operation.status, "prepared");
    assert.equal(operation.type, "copy");
    assert.match(operation.request_digest ?? "", /^[a-f0-9]{64}$/);
    assert.equal(preview.operation_id, operation.operation_id);
    assert.equal(preview.summary, "复制 1 个分支（8 个节点，3 页）");
    assert.equal(preview.facts[0]?.digest, "v1");
    assert.ok(Date.parse(preview.expires_at) > Date.now());
    assert.ok(await fse.pathExists(space().operationPreviewPathOf(operation.operation_id)));
  });

  it("详情视图不含 token / facts / handler_input", async () => {
    const { preview } = await newPreview();
    const view = toOperationPreviewView(preview);
    const text = JSON.stringify(view);
    assert.equal(text.includes(tokenOf(preview)), false);
    assert.equal(text.includes("handler_input"), false);
    assert.equal(text.includes("\"facts\""), false);
    assert.equal(view.effects[0]?.label, "复制 1 个分支");
  });

  it("确认成功：completed、summary/objects 写入、预览文件清理、结果文件存在", async () => {
    const { preview, operation } = await newPreview();
    const result = await confirmOperationPreview(layout(), USER, operation.operation_id, {
      preview_token: tokenOf(preview),
    });
    assert.equal(result.status, "completed");
    assert.equal(result.operation.status, "completed");
    assert.equal(result.operation.summary, preview.summary);
    assert.equal(result.operation.objects[0]?.source_id, "function");
    assert.equal(result.operation.objects[0]?.pages["intro.html"], "intro2.html");
    assert.equal(result.operation.target_snapshot?.status, "recorded");
    assert.equal(await fse.pathExists(space().operationPreviewPathOf(operation.operation_id)), false);
    assert.equal(
      await fse.readFile(path.join(space().mapDirOf(TARGET), "result.txt"), "utf-8"),
      "ok",
    );
  });

  it("相同操作重复确认 → 返回原结果，不重复应用", async () => {
    const { preview, operation } = await newPreview();
    await confirmOperationPreview(layout(), USER, operation.operation_id, {
      preview_token: tokenOf(preview),
    });
    const again = await confirmOperationPreview(layout(), USER, operation.operation_id, {
      preview_token: tokenOf(preview),
      request_digest: operation.request_digest ?? undefined,
    });
    assert.equal(again.status, "completed");
    assert.equal(buildChangesCalls, 1);
  });

  it("确认 token 错 → PREVIEW_NOT_FOUND", async () => {
    const { operation } = await newPreview();
    await assert.rejects(
      () =>
        confirmOperationPreview(layout(), USER, operation.operation_id, {
          preview_token: "wrong-token",
        }),
      (err: unknown) => isMapErrorCode(err, "PREVIEW_NOT_FOUND"),
    );
  });

  it("确认摘要错 → OPERATION_CONFLICT", async () => {
    const { preview, operation } = await newPreview();
    await assert.rejects(
      () =>
        confirmOperationPreview(layout(), USER, operation.operation_id, {
          preview_token: tokenOf(preview),
          request_digest: "wrong",
        }),
      (err: unknown) => isMapErrorCode(err, "OPERATION_CONFLICT"),
    );
  });

  it("预览过期 → PREVIEW_EXPIRED", async () => {
    const { preview, operation } = await newPreview();
    const file = space().operationPreviewPathOf(operation.operation_id);
    const raw = await fse.readJson(file);
    raw.preview.expires_at = "2020-01-01T00:00:00.000Z";
    await fse.writeJson(file, raw, { spaces: 2 });
    await assert.rejects(
      () =>
        confirmOperationPreview(layout(), USER, operation.operation_id, {
          preview_token: tokenOf(preview),
        }),
      (err: unknown) => isMapErrorCode(err, "PREVIEW_EXPIRED"),
    );
  });

  it("预览后事实变化 → stale + 具体差异，操作仍 prepared", async () => {
    const { preview, operation } = await newPreview();
    await fse.writeFile(path.join(space().mapDirOf(TARGET), "fact.txt"), "v2");
    const result = await confirmOperationPreview(layout(), USER, operation.operation_id, {
      preview_token: tokenOf(preview),
    });
    assert.equal(result.status, "stale");
    assert.equal(result.differences[0]?.key, "target.fact");
    assert.equal(result.differences[0]?.actual, "v2");
    assert.equal((await readOperation(space(), operation.operation_id))?.status, "prepared");
    assert.equal(await fse.pathExists(path.join(space().mapDirOf(TARGET), "result.txt")), false);
  });

  it("事实恢复后可继续确认", async () => {
    const { preview, operation } = await newPreview();
    const file = path.join(space().mapDirOf(TARGET), "fact.txt");
    await fse.writeFile(file, "v2");
    const stale = await confirmOperationPreview(layout(), USER, operation.operation_id, {
      preview_token: tokenOf(preview),
    });
    assert.equal(stale.status, "stale");
    await fse.writeFile(file, "v1");
    const ok = await confirmOperationPreview(layout(), USER, operation.operation_id, {
      preview_token: tokenOf(preview),
    });
    assert.equal(ok.status, "completed");
  });

  it("取消：cancelled、预览清理；重复取消幂等", async () => {
    const { preview, operation } = await newPreview();
    const cancelled = await cancelForTest(operation.operation_id, tokenOf(preview));
    assert.equal(cancelled.status, "cancelled");
    assert.equal(await fse.pathExists(space().operationPreviewPathOf(operation.operation_id)), false);
    const again = await cancelForTest(operation.operation_id, tokenOf(preview));
    assert.equal(again.status, "cancelled");
  });

  it("已完成操作取消 → OPERATION_CONFLICT", async () => {
    const { preview, operation } = await newPreview();
    await confirmOperationPreview(layout(), USER, operation.operation_id, {
      preview_token: tokenOf(preview),
    });
    await assert.rejects(
      () => cancelForTest(operation.operation_id, tokenOf(preview)),
      (err: unknown) => isMapErrorCode(err, "OPERATION_CONFLICT"),
    );
  });

  it("committing 状态确认 → 续做并 completed", async () => {
    const { preview, operation } = await newPreview();
    await commitPublish(space(), {
      operationId: operation.operation_id,
      changes: [
        {
          kind: "create-file",
          target: `maps/${TARGET}/result.txt`,
          content: "ok",
          requireAbsent: true,
        },
      ],
    });
    const result = await confirmOperationPreview(layout(), USER, operation.operation_id, {
      preview_token: tokenOf(preview),
    });
    assert.equal(result.status, "completed");
    assert.equal(result.operation.status, "completed");
  });

  it("同一操作两次并发确认 → 只应用一次", async () => {
    const { preview, operation } = await newPreview();
    const results = await Promise.all([
      confirmOperationPreview(layout(), USER, operation.operation_id, {
        preview_token: tokenOf(preview),
      }),
      confirmOperationPreview(layout(), USER, operation.operation_id, {
        preview_token: tokenOf(preview),
      }),
    ]);
    assert.deepEqual(
      results.map((r) => r.status),
      ["completed", "completed"],
    );
    assert.equal(buildChangesCalls, 1);
  });

  it(
    "A→B 与 B→A 并发确认不死锁",
    { timeout: 15000 },
    async () => {
      const forward = await createOperationPreview(layout(), USER, {
        type: "copy",
        source_map_id: SOURCE,
        target_map_id: TARGET,
        input: {},
      });
      const backward = await createOperationPreview(layout(), USER, {
        type: "copy",
        source_map_id: TARGET,
        target_map_id: SOURCE,
        input: {},
      });
      const results = await Promise.all([
        confirmOperationPreview(layout(), USER, forward.operation.operation_id, {
          preview_token: forward.preview.preview_token,
        }),
        confirmOperationPreview(layout(), USER, backward.operation.operation_id, {
          preview_token: backward.preview.preview_token,
        }),
      ]);
      assert.deepEqual(results.map((r) => r.status), ["completed", "completed"]);
    },
  );
});

describe("knowledge-maps/preview-service 过期预览清理（P2-3a）", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    clearMapOperationHandlersForTest();
    registerMapOperationHandler(handler);
    await seedMaps();
  });

  afterEach(async () => {
    clearMapOperationHandlersForTest();
  });

  async function expirePreview(operationId: string): Promise<void> {
    const file = space().operationPreviewPathOf(operationId);
    const record = await fse.readJson(file);
    record.preview.expires_at = new Date(Date.now() - 1000).toISOString();
    await fse.writeJson(file, record);
  }

  it("过期 prepared + cancel 模式 → 操作 cancelled + 预览文件删除", async () => {
    const { operation } = await newPreview();
    await expirePreview(operation.operation_id);
    const result = await cleanupStalePreviews(space(), { cancelExpiredPrepared: true });
    assert.equal(result.removedPreviews, 1);
    assert.equal(result.cancelledOperations, 1);
    const op = await readOperation(space(), operation.operation_id);
    assert.equal(op?.status, "cancelled");
    assert.equal(await fse.pathExists(space().operationPreviewPathOf(operation.operation_id)), false);
  });

  it("过期 prepared + 非 cancel 模式 → 跳过（留给启动清理）", async () => {
    const { operation } = await newPreview();
    await expirePreview(operation.operation_id);
    const result = await cleanupStalePreviews(space(), {});
    assert.equal(result.removedPreviews, 0);
    const op = await readOperation(space(), operation.operation_id);
    assert.equal(op?.status, "prepared");
  });

  it("终态操作残留预览 → 删除文件，操作不动", async () => {
    const created = await newPreview();
    await confirmOperationPreview(layout(), USER, created.operation.operation_id, {
      preview_token: tokenOf(created.preview),
    });
    // 模拟崩溃路径残留：重建预览文件
    await fse.outputJson(space().operationPreviewPathOf(created.operation.operation_id), {
      version: 1,
      preview: { ...created.preview },
    });
    const result = await cleanupStalePreviews(space(), {});
    assert.equal(result.removedPreviews, 1);
    const op = await readOperation(space(), created.operation.operation_id);
    assert.equal(op?.status, "completed");
  });

  it("孤儿预览（无操作记录）→ 删除", async () => {
    await fse.outputJson(space().operationPreviewPathOf("op-orphan-1"), {
      version: 1,
      preview: {
        version: 1,
        operation_id: "op-orphan-1",
        preview_token: "t",
        type: "copy",
        source_map_id: SOURCE,
        target_map_id: TARGET,
        parent_id: "root",
        request_digest: "d",
        summary: "s",
        effects: [],
        facts: [],
        warnings: [],
        handler_input: {},
        objects: [],
        created_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 60000).toISOString(),
      },
    });
    const result = await cleanupStalePreviews(space(), {});
    assert.equal(result.removedPreviews, 1);
  });

  it("有效 prepared → 保留", async () => {
    const { operation } = await newPreview();
    const result = await cleanupStalePreviews(space(), { cancelExpiredPrepared: true });
    assert.equal(result.removedPreviews, 0);
    assert.equal(result.cancelledOperations, 0);
    assert.equal(await fse.pathExists(space().operationPreviewPathOf(operation.operation_id)), true);
  });

  it("新建预览时惰性清理同空间过期项（失败不阻断）", async () => {
    const stale = await newPreview();
    await expirePreview(stale.operation.operation_id);
    // 惰性模式不 cancel prepared，只清残留/孤儿：再造一个终态残留验证被清
    const done = await newPreview();
    await confirmOperationPreview(layout(), USER, done.operation.operation_id, {
      preview_token: tokenOf(done.preview),
    });
    await fse.outputJson(space().operationPreviewPathOf(done.operation.operation_id), {
      version: 1,
      preview: { ...done.preview },
    });
    await newPreview();
    // 惰性清理是 fire-and-forget：轮询等它落定（最多 5s）。
    const leftover = space().operationPreviewPathOf(done.operation.operation_id);
    let gone = false;
    for (let i = 0; i < 50 && !gone; i++) {
      gone = !(await fse.pathExists(leftover));
      if (!gone) await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(gone, true, "终态残留预览应被惰性清理");
    const op = await readOperation(space(), stale.operation.operation_id);
    assert.equal(op?.status, "prepared");
  });
});
