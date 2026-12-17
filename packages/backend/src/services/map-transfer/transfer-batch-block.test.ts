import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import {
  CURRENT_DATA_VERSION,
  type KnowledgeNode,
  type TaskBatch,
  type TaskNode,
  type TaskNodeStatus,
} from "@knowledge-world/shared";
import { removeDirWithRetry } from "../../_test-utils.js";
import { ensureCatalog, registerMap, isMapErrorCode } from "../knowledge-maps/catalog-service.js";
import { resolveDataSpace, resolveLayout } from "../knowledge-maps/paths.js";
import { resolveMapScope, type MapScope } from "../knowledge-maps/map-scope.js";
import {
  createOperationPreview,
  confirmOperationPreview,
  createPreviewRecord,
  type MapOperationPreviewContext,
} from "../knowledge-maps/preview-service.js";
import { commitPublish, finalizePublish } from "../knowledge-maps/publish-service.js";
import { httpStatusForMapError } from "../knowledge-maps/errors.js";
import { TaskBatchService } from "../task-batch-service.js";
import {
  buildTransferPreview,
  buildTransferChanges,
  buildUndoPreview,
  ensureTransferHandlers,
  type TransferMode,
} from "./transfer-service.js";

/**
 * transfer-batch-block.test.ts — R04：运行中批次与移出子树相交则阻塞（TDD）。
 *
 * 规则（见 plan/tmp/2026-12-09-r04-research.md §5）：
 *   · 只看源图（move/undo 查源 + 目标，见下）tasks/ 下的批次；
 *   · 批次“活跃” = status ∈ {planning, running, reviewing} 或任一 task ∈ {pending, running, suspended}；
 *   · 热区 = 活跃批次各任务的 spec.inputs.nodeId/parentId + 已有 result.artifacts.updatedNodeIds；
 *   · interrupted 任务的触点不计（崩溃态，等重启恢复；恢复后变 running 再拦）；
 *   · move/move-undo 预览相交 → 抛 BATCH_INTERSECT（409）；copy 相交 → 警告不断行。
 */

const TEST_DIR = path.join(process.cwd(), "data-test-transfer-batch-block");
const USER = "default";
const A = "map-math";
const B = "map-functions";

function layout() {
  return resolveLayout(TEST_DIR);
}

function space() {
  return resolveDataSpace(layout(), USER);
}

async function seed(): Promise<void> {
  await ensureCatalog({
    layout: layout(),
    userId: USER,
    firstMap: { id: A, name: "数学", legacy: true },
    now: "2026-01-01T00:00:00.000Z",
  });
  await registerMap(layout(), USER, { name: "函数专题", requestedId: B });
  await fse.outputJson(path.join(space().mapDirOf(A), "map.json"), {
    id: "root",
    label: "数学",
    _version: CURRENT_DATA_VERSION,
    _migration_failed: false,
    children: [{ id: "math", label: "数学", ref: "nodes/math/node.json" }],
  });
  await fse.outputJson(path.join(space().mapDirOf(B), "map.json"), {
    id: "root",
    label: "函数专题",
    _version: CURRENT_DATA_VERSION,
    _migration_failed: false,
    children: [],
  });

  const writeNode = async (mapId: string, node: Partial<KnowledgeNode> & { id: string }) => {
    await fse.outputJson(path.join(space().mapDirOf(mapId), "nodes", node.id, "node.json"), {
      children: [],
      _version: CURRENT_DATA_VERSION,
      ...node,
    });
  };

  await writeNode(A, { id: "math", label: "数学", children: ["function", "algebra"] });
  await writeNode(A, {
    id: "function",
    label: "函数",
    parent: "math",
    children: ["linear"],
    html_files: ["intro.html"],
    primary_html_file: "intro.html",
  });
  await fse.outputFile(
    path.join(space().mapDirOf(A), "nodes/function/intro.html"),
    "<h1>FUNCTION</h1>",
  );
  await writeNode(A, { id: "linear", label: "一次函数", parent: "function" });
  await writeNode(A, { id: "algebra", label: "代数", parent: "math" });
}

async function scopes(): Promise<{ source: MapScope; target: MapScope }> {
  return {
    source: await resolveMapScope(layout(), USER, A),
    target: await resolveMapScope(layout(), USER, B),
  };
}

function context(
  source: MapScope,
  target: MapScope,
  mode: TransferMode,
  roots: string[],
): MapOperationPreviewContext {
  return {
    layout: layout(),
    space: space(),
    userId: USER,
    type: mode,
    sourceMapId: A,
    targetMapId: B,
    parentId: "root",
    input: { roots },
    sourceScope: source,
    targetScope: target,
  };
}

function taskNode(
  id: string,
  status: TaskNodeStatus,
  inputs: { nodeId?: string; parentId?: string } = {},
  updatedNodeIds: string[] = [],
): TaskNode {
  const now = new Date().toISOString();
  return {
    id,
    parentId: id === "root" ? null : "root",
    type: "page-gen",
    spec: { type: "page-gen", description: `task-${id}`, acceptanceCriteria: [], inputs },
    status,
    result:
      updatedNodeIds.length > 0
        ? {
            status: "completed",
            report: "done",
            artifacts: { updatedNodeIds, files: [] },
            metrics: { steps: 1, durationMs: 1 },
          }
        : undefined,
    childIds: [],
    attempt: status === "pending" ? 0 : 1,
    createdAt: now,
    ...(status === "pending" ? {} : { startedAt: now }),
  };
}

function makeBatch(
  batchId: string,
  status: TaskBatch["status"],
  tasks: Record<string, TaskNode>,
): TaskBatch {
  const now = new Date().toISOString();
  return {
    _version: 1,
    batchId,
    userRequest: `请求-${batchId}`,
    parentSessionId: "session-1",
    status,
    concurrency: 2,
    rootTaskId: "root",
    tasks,
    createdAt: now,
    updatedAt: now,
    traceId: `t_${batchId}`,
  };
}

async function writeSourceBatch(batch: TaskBatch): Promise<void> {
  await new TaskBatchService(space().mapsDir).writeBatch(A, batch);
}

async function applyMove(ctx: MapOperationPreviewContext): Promise<string> {
  const draft = await buildTransferPreview(ctx, "move");
  const created = await createPreviewRecord(space(), {
    type: "move",
    sourceMapId: A,
    targetMapId: B,
    parentId: "root",
    summary: draft.summary,
    effects: draft.effects ?? [],
    facts: draft.facts ?? [],
    warnings: draft.warnings ?? [],
    handlerInput: draft.handler_input,
    objects: draft.objects ?? [],
  });
  const changes = await buildTransferChanges(ctx, created.preview, "move");
  await commitPublish(space(), { operationId: created.operation.operation_id, changes });
  await finalizePublish(space(), created.operation.operation_id, {
    summary: draft.summary,
    objects: draft.objects ?? [],
  });
  return created.operation.operation_id;
}

describe("R04 transfer 与运行中批次相交阻塞", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
    await seed();
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("T1: move 预览撞上 running 批次触及子树 → BATCH_INTERSECT", async () => {
    await writeSourceBatch(
      makeBatch("batch-running-0001", "running", {
        root: taskNode("root", "running", { nodeId: "linear" }),
      }),
    );
    const { source, target } = await scopes();
    await assert.rejects(
      () => buildTransferPreview(context(source, target, "move", ["function"]), "move"),
      (err: unknown) => {
        assert.ok(isMapErrorCode(err, "BATCH_INTERSECT"));
        assert.match((err as Error).message, /等待完成或停止后重新预览/);
        return true;
      },
    );
  });

  it("T2: running 批次只碰子树外节点 → move 预览放行", async () => {
    await writeSourceBatch(
      makeBatch("batch-running-0002", "running", {
        root: taskNode("root", "running", { nodeId: "algebra" }),
      }),
    );
    const { source, target } = await scopes();
    const draft = await buildTransferPreview(context(source, target, "move", ["function"]), "move");
    assert.ok(draft.summary.includes("移入"));
  });

  it("T3: 全终态 completed 批次（artifacts 曾触及）→ move 预览放行", async () => {
    await writeSourceBatch(
      makeBatch("batch-done-0003", "completed", {
        root: taskNode("root", "completed", {}, ["function", "linear"]),
      }),
    );
    const { source, target } = await scopes();
    const draft = await buildTransferPreview(context(source, target, "move", ["function"]), "move");
    assert.ok(draft.summary.includes("移入"));
  });

  it("T4: 批次未终态 + 已完成任务 artifacts 触及子树 → 拦（热区语义）", async () => {
    await writeSourceBatch(
      makeBatch("batch-mixed-0004", "running", {
        root: taskNode("root", "completed", {}, ["linear"]),
        "task-2": taskNode("task-2", "pending", { nodeId: "algebra" }),
      }),
    );
    const { source, target } = await scopes();
    await assert.rejects(
      () => buildTransferPreview(context(source, target, "move", ["function"]), "move"),
      (err: unknown) => isMapErrorCode(err, "BATCH_INTERSECT"),
    );
  });

  it("T5: failed 结算批次（停止语义）→ move 预览放行", async () => {
    await writeSourceBatch(
      makeBatch("batch-cancelled-0005", "failed", {
        root: taskNode("root", "failed", { nodeId: "function" }),
      }),
    );
    const { source, target } = await scopes();
    const draft = await buildTransferPreview(context(source, target, "move", ["function"]), "move");
    assert.ok(draft.summary.includes("移入"));
  });

  it("T6: interrupted 任务触及 → 不拦（崩溃态等重启恢复，届时再拦）", async () => {
    await writeSourceBatch(
      makeBatch("batch-crashed-0006", "interrupted", {
        root: taskNode("root", "interrupted", { nodeId: "function" }),
      }),
    );
    const { source, target } = await scopes();
    const draft = await buildTransferPreview(context(source, target, "move", ["function"]), "move");
    assert.ok(draft.summary.includes("移入"));
  });

  it("T7: copy 相交 → 预览成功 + warnings 提示不断行", async () => {
    await writeSourceBatch(
      makeBatch("batch-running-0007", "running", {
        root: taskNode("root", "running", { nodeId: "function" }),
      }),
    );
    const { source, target } = await scopes();
    const draft = await buildTransferPreview(context(source, target, "copy", ["function"]), "copy");
    assert.ok(draft.summary.includes("复制"));
    assert.ok(
      draft.warnings.some((w) => w.includes("批量任务")),
      `copy 相交应在 warnings 提示，实际：${JSON.stringify(draft.warnings)}`,
    );
  });

  it("T8: move-undo 源侧有 running 批次触及恢复节点 → BATCH_INTERSECT", async () => {
    const { source, target } = await scopes();
    const moveId = await applyMove(context(source, target, "move", ["function"]));
    await writeSourceBatch(
      makeBatch("batch-running-0008", "running", {
        root: taskNode("root", "running", { nodeId: "function" }),
      }),
    );
    const undoContext = {
      ...context(source, target, "move", []),
      type: "move-undo" as const,
      input: { original_operation_id: moveId },
    };
    await assert.rejects(
      () => buildUndoPreview(undoContext, "move-undo"),
      (err: unknown) => isMapErrorCode(err, "BATCH_INTERSECT"),
    );
  });

  it("T9: 确认时新起相交批次 → confirm 被拦（重校验 fail-closed）", async () => {
    ensureTransferHandlers();
    const created = await createOperationPreview(layout(), USER, {
      type: "move",
      source_map_id: A,
      target_map_id: B,
      parent_id: "root",
      input: { roots: ["function"] },
    });
    await writeSourceBatch(
      makeBatch("batch-late-0009", "running", {
        root: taskNode("root", "running", { nodeId: "linear" }),
      }),
    );
    await assert.rejects(
      () =>
        confirmOperationPreview(layout(), USER, created.operation.operation_id, {
          preview_token: created.preview.preview_token,
        }),
      (err: unknown) => isMapErrorCode(err, "BATCH_INTERSECT"),
    );
  });

  it("T10: BATCH_INTERSECT 映射 409", () => {
    assert.equal(httpStatusForMapError("BATCH_INTERSECT"), 409);
  });

  it("T11: 损坏的 tasks 文件被跳过，不阻断预览", async () => {
    await fse.outputFile(path.join(space().mapsDir, A, "tasks", "broken.json"), "{not-json");
    const { source, target } = await scopes();
    const draft = await buildTransferPreview(context(source, target, "move", ["function"]), "move");
    assert.ok(draft.summary.includes("移入"));
  });
});
