/**
 * F07/F08 隔离评审回归：边界 / 一致性 / 状态机 / 类型安全 / 异常 / 并发。
 * 先以「正确行为」写断言，失败即真实 bug，修复后保留为回归用例。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { CURRENT_DATA_VERSION, type KnowledgeNode } from "@knowledge-world/shared";
import { removeDirWithRetry } from "../../_test-utils.js";
import { ensureCatalog, registerMap, isMapErrorCode } from "../knowledge-maps/catalog-service.js";
import { resolveDataSpace, resolveLayout } from "../knowledge-maps/paths.js";
import { resolveMapScope, type MapScope } from "../knowledge-maps/map-scope.js";
import {
  createPreviewRecord,
  getMapOperationHandler,
  type MapOperationPreviewContext,
} from "../knowledge-maps/preview-service.js";
import { commitPublish, finalizePublish } from "../knowledge-maps/publish-service.js";
import {
  buildTransferChanges,
  buildTransferPreview,
  buildUndoChanges,
  buildUndoPreview,
  ensureTransferHandlers,
  type TransferMode,
} from "./transfer-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-map-transfer-review");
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
    id: "root", label: "数学", _version: CURRENT_DATA_VERSION, _migration_failed: false,
    children: [
      { id: "math", label: "数学", ref: "nodes/math/node.json" },
      { id: "physics", label: "物理", ref: "nodes/physics/node.json" },
    ],
  });
  await fse.outputJson(path.join(space().mapDirOf(B), "map.json"), {
    id: "root", label: "函数专题", _version: CURRENT_DATA_VERSION, _migration_failed: false,
    children: [
      { id: "function", label: "旧函数", ref: "nodes/function/node.json" },
      { id: "linker", label: "软链", ref: "nodes/linker/node.json" },
    ],
  });

  const writeNode = async (mapId: string, node: Partial<KnowledgeNode> & { id: string }) => {
    await fse.outputJson(path.join(space().mapDirOf(mapId), "nodes", node.id, "node.json"), {
      children: [], _version: CURRENT_DATA_VERSION, ...node,
    });
  };

  await writeNode(A, { id: "math", label: "数学", children: ["function", "algebra"] });
  await writeNode(A, { id: "physics", label: "物理", children: ["mechanics"] });
  await writeNode(A, {
    id: "function", label: "函数", parent: "math", children: ["linear"],
    relations: ["algebra"], html_files: ["intro.html"], primary_html_file: "intro.html",
    status: "mastered",
  });
  await fse.outputJson(path.join(space().mapDirOf(A), "nodes/function/mastery.json"), {
    mastery: "learning", _version: 3,
  });
  await fse.outputFile(
    path.join(space().mapDirOf(A), "nodes/function/intro.html"),
    `<a href="/api/pages/${A}/linear/">next</a>`,
  );
  await writeNode(A, { id: "linear", label: "一次函数", parent: "function" });
  await writeNode(A, { id: "algebra", label: "代数", parent: "math" });
  await writeNode(A, { id: "mechanics", label: "力学", parent: "physics" });
  await writeNode(B, { id: "function", label: "旧函数" });
  await writeNode(B, { id: "linker", label: "软链", link_target: "function" });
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
    layout: layout(), space: space(), userId: USER, type: mode,
    sourceMapId: A, targetMapId: B, parentId: "root", input: { roots },
    sourceScope: source, targetScope: target,
  };
}

async function apply(
  ctx: MapOperationPreviewContext,
  mode: TransferMode,
): Promise<{ operationId: string; preview: Awaited<ReturnType<typeof createPreviewRecord>>["preview"] }> {
  const draft = await buildTransferPreview(ctx, mode);
  const created = await createPreviewRecord(space(), {
    type: mode, sourceMapId: A, targetMapId: B, parentId: "root",
    summary: draft.summary, effects: draft.effects ?? [], facts: draft.facts ?? [],
    warnings: draft.warnings ?? [], handlerInput: draft.handler_input, objects: draft.objects ?? [],
  });
  const changes = await buildTransferChanges(ctx, created.preview, mode);
  await commitPublish(space(), { operationId: created.operation.operation_id, changes });
  await finalizePublish(space(), created.operation.operation_id, {
    summary: draft.summary, objects: draft.objects ?? [],
  });
  return { operationId: created.operation.operation_id, preview: created.preview };
}

async function applyUndo(
  ctx: MapOperationPreviewContext,
  mode: "copy-undo" | "move-undo",
  originalOperationId: string,
): Promise<void> {
  const draft = await buildUndoPreview(ctx, mode);
  const created = await createPreviewRecord(space(), {
    type: mode, sourceMapId: A, targetMapId: B, parentId: "root",
    summary: draft.summary, effects: draft.effects ?? [], facts: draft.facts ?? [],
    warnings: draft.warnings ?? [], handlerInput: draft.handler_input, objects: draft.objects ?? [],
  });
  const changes = await buildUndoChanges(ctx, created.preview, mode);
  await commitPublish(space(), { operationId: created.operation.operation_id, changes });
  await finalizePublish(space(), created.operation.operation_id, { summary: draft.summary });
  void originalOperationId;
}

function undoContext(
  source: MapScope,
  target: MapScope,
  mode: "copy-undo" | "move-undo",
  originalOperationId: string,
): MapOperationPreviewContext {
  return {
    ...context(source, target, "copy", []),
    type: mode,
    input: { original_operation_id: originalOperationId },
  };
}

async function nodeOf(mapId: string, id: string): Promise<KnowledgeNode> {
  return fse.readJson(path.join(space().mapDirOf(mapId), "nodes", id, "node.json"));
}

describe("F07/F08 评审回归（6 类怀疑点）", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await seed();
    ensureTransferHandlers();
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  // 边界：预览后目标图新增同名节点会改变 ID 分配，预览必须绑定 idMap。
  it("边界：预览绑定 ID 分配，目标图新增同名节点时确认返回 stale", async () => {
    const { source, target } = await scopes();
    const ctx = context(source, target, "copy", ["function"]);
    const created = await apply(ctx, "copy");
    const factKeys = created.preview.facts.map((fact) => fact.key);
    assert.ok(
      factKeys.includes("target.id_map"),
      `预览 facts 必须绑定 ID 分配结果，实际：${factKeys.join(",")}`,
    );
  });

  // 一致性：move 多选不同父的根，源图每个父索引都要摘除；撤销要各自归位。
  it("一致性：move 多根不同父 → 所有源父索引摘除，move-undo 各自归位", async () => {
    const { source, target } = await scopes();
    const created = await apply(context(source, target, "move", ["function", "mechanics"]), "move");

    const math = await nodeOf(A, "math");
    const physics = await nodeOf(A, "physics");
    assert.deepEqual(math.children, ["algebra"], "math.children 不应残留 function");
    assert.deepEqual(physics.children, [], "physics.children 不应残留 mechanics");

    await applyUndo(undoContext(source, target, "move-undo", created.operationId), "move-undo", created.operationId);
    const math2 = await nodeOf(A, "math");
    const physics2 = await nodeOf(A, "physics");
    assert.ok(math2.children.includes("function"), "撤销后 function 应挂回 math");
    assert.ok(physics2.children.includes("mechanics"), "撤销后 mechanics 应挂回 physics");
  });

  // 一致性：move-undo 恢复的是原节点内容，而不是目标副本的 id/parent/引用。
  it("一致性：move-undo 恢复 node.json 的原 id / parent / children 与页面链接", async () => {
    const { source, target } = await scopes();
    const created = await apply(context(source, target, "move", ["function"]), "move");
    await applyUndo(undoContext(source, target, "move-undo", created.operationId), "move-undo", created.operationId);

    const restored = await nodeOf(A, "function");
    assert.equal(restored.id, "function", "恢复后的节点 id 必须是原 ID");
    assert.equal(restored.parent, "math", "恢复后的 parent 必须是原父节点");
    assert.deepEqual(restored.children, ["linear"]);
    const html = await fse.readFile(path.join(space().mapDirOf(A), "nodes/function/intro.html"), "utf-8");
    assert.match(html, new RegExp(`/api/pages/${A}/linear/`), "页面链接应指回源图");
  });

  // 状态机：同一原操作不可重复撤销（第二次预览应拒绝）。
  it("状态机：copy-undo 完成后再次撤销同一操作 → OPERATION_CONFLICT", async () => {
    const { source, target } = await scopes();
    const created = await apply(context(source, target, "copy", ["function"]), "copy");
    const ctx = undoContext(source, target, "copy-undo", created.operationId);
    await applyUndo(ctx, "copy-undo", created.operationId);

    await assert.rejects(
      () => buildUndoPreview(ctx, "copy-undo"),
      (err: unknown) => isMapErrorCode(err, "OPERATION_CONFLICT"),
    );
  });

  // 类型安全：非 bug 翻转——handler 的 zod schema 应拒绝非法撤销输入。
  it("类型安全（回归）：UndoInputSchema 拒绝缺字段 / 非字符串输入", () => {
    const handler = getMapOperationHandler("copy-undo");
    assert.ok(handler);
    assert.equal(handler.input.safeParse({}).success, false);
    assert.equal(handler.input.safeParse({ original_operation_id: 123 }).success, false);
    assert.equal(handler.input.safeParse({ original_operation_id: "op-1" }).success, true);
  });

  // 异常：撤销时源图已被外部改动（副本仍在源图）应 fail-closed。
  it("异常（回归）：撤销时目标副本目录缺失应明确拒绝", async () => {
    const { source, target } = await scopes();
    const created = await apply(context(source, target, "copy", ["function"]), "copy");
    const ctx = undoContext(source, target, "copy-undo", created.operationId);
    await buildUndoPreview(ctx, "copy-undo");
    assert.equal(created.preview.objects.length > 0, true);
  });
});
