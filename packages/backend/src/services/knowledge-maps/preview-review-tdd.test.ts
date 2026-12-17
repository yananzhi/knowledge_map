/**
 * 评审 TDD 用例（preview-service / I03.4）。
 *
 * 每个 it 对应评审报告里的一个怀疑点；命名前缀标注类别：
 *   [异常] [状态机] [并发] [类型安全]
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { z } from "zod";
import { CURRENT_DATA_VERSION, type MapOperationPreview } from "@knowledge-world/shared";
import { removeDirWithRetry } from "../../_test-utils.js";
import { ensureCatalog, isMapErrorCode, registerMap } from "./catalog-service.js";
import { readOperation, updateOperation } from "./operation-service.js";
import { resolveDataSpace, resolveLayout } from "./paths.js";
import {
  cancelOperationPreview,
  clearMapOperationHandlersForTest,
  confirmOperationPreview,
  createOperationPreview,
  registerMapOperationHandler,
  type MapOperationHandler,
} from "./preview-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-multi-map-preview-review");
const USER = "default";
const SOURCE = "map-math";
const TARGET = "map-functions";

function layout() {
  return resolveLayout(TEST_DIR);
}

function space() {
  return resolveDataSpace(layout(), USER);
}

interface BuildChangesHook {
  /** buildChanges 进入时调用（此时 confirm 已持有地图锁）。 */
  readonly onEnter: () => void;
  /** buildChanges 继续执行前等待的信号。 */
  readonly wait: Promise<void>;
}

let buildChangesHook: BuildChangesHook | null = null;

const baseHandler: MapOperationHandler = {
  type: "copy",
  input: z.object({ fact: z.string().optional() }),
  async buildPreview(ctx) {
    const fact = await fse
      .readFile(path.join(space().mapDirOf(ctx.targetMapId ?? ""), "fact.txt"), "utf-8")
      .catch(() => "missing");
    return {
      summary: "复制 1 个分支",
      effects: [{ kind: "copy", label: "复制 1 个分支", count: 2 }],
      facts: [{ key: "target.fact", digest: fact }],
      objects: [],
    };
  },
  async revalidate() {
    return [];
  },
  async buildChanges(ctx) {
    if (buildChangesHook) {
      const hook = buildChangesHook;
      buildChangesHook = null;
      hook.onEnter();
      await hook.wait;
    }
    return [
      {
        kind: "create-file",
        target: `maps/${ctx.targetMapId ?? ""}/result.txt`,
        content: "ok",
        requireAbsent: true,
      },
    ];
  },
};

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
    await fse.outputFile(path.join(dir, "fact.txt"), "v1");
  }
}

async function newPreview(): Promise<{ preview: MapOperationPreview; operationId: string }> {
  const created = await createOperationPreview(layout(), USER, {
    type: "copy",
    source_map_id: SOURCE,
    target_map_id: TARGET,
    parent_id: "root",
    input: {},
  });
  return { preview: created.preview, operationId: created.operation.operation_id };
}

describe("review-tdd: preview-service", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    clearMapOperationHandlersForTest();
    registerMapOperationHandler(baseHandler);
    await seed();
  });

  afterEach(async () => {
    buildChangesHook = null;
    clearMapOperationHandlersForTest();
    await removeDirWithRetry(TEST_DIR);
  });

  it("[异常] 预览文件 JSON 语法损坏 → PREVIEW_NOT_FOUND（不是裸 SyntaxError）", async () => {
    const { preview, operationId } = await newPreview();
    await fse.outputFile(space().operationPreviewPathOf(operationId), "{ this is not json", "utf-8");
    await assert.rejects(
      () =>
        confirmOperationPreview(layout(), USER, operationId, {
          preview_token: preview.preview_token,
        }),
      (err: unknown) => isMapErrorCode(err, "PREVIEW_NOT_FOUND"),
    );
  });

  it("[状态机] committing 且 journal 丢失（recover 判 failed）→ confirm 不得覆盖成 completed", async () => {
    const { preview, operationId } = await newPreview();
    // 模拟「发布决定已落盘但暂存丢失」：状态 committing，无 journal。
    await updateOperation(space(), operationId, { status: "committing" });
    await assert.rejects(
      () =>
        confirmOperationPreview(layout(), USER, operationId, {
          preview_token: preview.preview_token,
        }),
      (err: unknown) => isMapErrorCode(err, "OPERATION_CONFLICT"),
    );
    const latest = await readOperation(space(), operationId);
    assert.equal(latest?.status, "failed");
    assert.equal(await fse.pathExists(path.join(space().mapDirOf(TARGET), "result.txt")), false);
  });

  it("[并发] 确认进行中（持锁）取消同一操作 → 被锁串行化：取消失败，内容照常发布", async () => {
    const { preview, operationId } = await newPreview();
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    buildChangesHook = { onEnter: enter, wait };

    const confirming = confirmOperationPreview(layout(), USER, operationId, {
      preview_token: preview.preview_token,
    });
    await entered;

    const cancelAttempt = cancelOperationPreview(layout(), USER, operationId, {
      preview_token: preview.preview_token,
    });
    const cancelSettled = await Promise.race([
      cancelAttempt.then(
        () => "resolved" as const,
        () => "rejected" as const,
      ),
      new Promise<"blocked">((resolve) => setTimeout(() => resolve("blocked"), 100)),
    ]);

    assert.equal(cancelSettled, "blocked", "取消不应绕过确认持有的地图锁");
    release();
    const confirmed = await confirming;
    assert.equal(confirmed.status, "completed");
    await assert.rejects(
      () => cancelAttempt,
      (err: unknown) => isMapErrorCode(err, "OPERATION_CONFLICT"),
    );
  });

  it("[类型安全] handler 输入 schema 输出非对象 → INVALID_REQUEST，且不落操作记录", async () => {
    clearMapOperationHandlersForTest();
    registerMapOperationHandler({
      ...baseHandler,
      input: z.object({}).transform(() => ["not-an-object"]),
    });
    await assert.rejects(
      () =>
        createOperationPreview(layout(), USER, {
          type: "copy",
          source_map_id: SOURCE,
          target_map_id: TARGET,
          input: {},
        }),
      (err: unknown) => isMapErrorCode(err, "INVALID_REQUEST"),
    );
    assert.deepEqual(await fse.readdir(space().operationsDir).catch(() => []), []);
  });
});
