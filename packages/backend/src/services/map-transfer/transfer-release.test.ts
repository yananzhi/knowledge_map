/**
 * transfer-release.test.ts — R02「两图发布、撤销和历史」确定性故障注入验收。
 *
 * 设计讨论稿 §R02 / 03-ZIP与跨图整理.md §F08 独立验收 4：
 *   确认移入时分别模拟目标写失败、发布前中断、发布决定后中断、重复确认，
 *   逐项核对两图与操作记录；恢复完成后重新打开内容，验证可接续操作。
 *
 * 为什么是确定性注入而不是真 LLM：
 *   R02 验的是**文件、引用、活动和历史结果的可恢复性**，与模型文字无关。
 *   这里用真实磁盘 + 真实 publish/preview 服务，在发布协议的关键断点注入故障，
 *   断言两图状态与操作记录状态机；真 LLM 生成类验收另见 04-验证与发布.md 边界记录。
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";
import { removeDirWithRetry } from "../../_test-utils.js";
import { ensureCatalog, registerMap, isMapErrorCode } from "../knowledge-maps/catalog-service.js";
import { resolveDataSpace, resolveLayout } from "../knowledge-maps/paths.js";
import { resolveMapScope } from "../knowledge-maps/map-scope.js";
import {
  confirmOperationPreview,
  createOperationPreview,
  createPreviewRecord,
  type MapOperationPreviewContext,
} from "../knowledge-maps/preview-service.js";
import { readOperation, updateOperation } from "../knowledge-maps/operation-service.js";
import {
  commitPublish,
  finalizePublish,
  recoverOperation,
} from "../knowledge-maps/publish-service.js";
import {
  buildTransferChanges,
  buildTransferPreview,
  ensureTransferHandlers,
  type TransferMode,
} from "./transfer-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-map-transfer-release");
const USER = "default";
const A = "map-math";
const B = "map-functions";
const FINGERPRINT = "KW_R02_A_FUNCTION_FINGERPRINT";

function layout() {
  return resolveLayout(TEST_DIR);
}
function space() {
  return resolveDataSpace(layout(), USER);
}
function nodeFile(mapId: string, nodeId: string, file = "node.json"): string {
  return path.join(space().mapDirOf(mapId), "nodes", nodeId, file);
}
function stagingDirOf(operationId: string): string {
  return path.join(space().operationsDir, `${operationId}.staging`);
}
function journalPath(operationId: string): string {
  return path.join(stagingDirOf(operationId), "journal.json");
}

async function seed(): Promise<void> {
  await ensureCatalog({
    layout: layout(),
    userId: USER,
    firstMap: { id: A, name: "数学", legacy: true },
    now: "2026-01-01T00:00:00.000Z",
  });
  await registerMap(layout(), USER, { name: "函数专题", requestedId: B });

  for (const [mapId, label, children] of [
    [A, "数学", [{ id: "function", label: "函数", ref: "nodes/function/node.json" }]],
    [B, "函数专题", [{ id: "function", label: "旧函数", ref: "nodes/function/node.json" }]],
  ] as const) {
    await fse.outputJson(path.join(space().mapDirOf(mapId), "map.json"), {
      id: "root",
      label,
      _version: CURRENT_DATA_VERSION,
      _migration_failed: false,
      children,
    });
  }

  const writeNode = async (mapId: string, node: Record<string, unknown> & { id: string }) => {
    await fse.outputJson(nodeFile(mapId, node.id), {
      _version: CURRENT_DATA_VERSION,
      children: [],
      ...node,
    });
  };
  await writeNode(A, {
    id: "function",
    label: "函数",
    children: ["linear"],
    html_files: ["intro.html"],
    primary_html_file: "intro.html",
  });
  await fse.outputFile(
    nodeFile(A, "function", "intro.html"),
    `<html><body><h1>${FINGERPRINT}</h1></body></html>`,
    "utf-8",
  );
  await fse.outputJson(nodeFile(A, "function", "mastery.json"), {
    _version: 3,
    mastery: "learning",
  });
  await writeNode(A, {
    id: "linear",
    label: "一次函数",
    parent: "function",
    html_files: ["linear.html"],
  });
  await fse.outputFile(nodeFile(A, "linear", "linear.html"), "<h1>LINEAR</h1>", "utf-8");
  await writeNode(B, { id: "function", label: "旧函数" });
}

async function scopes() {
  return {
    source: await resolveMapScope(layout(), USER, A),
    target: await resolveMapScope(layout(), USER, B),
  };
}

function context(
  source: Awaited<ReturnType<typeof scopes>>["source"],
  target: Awaited<ReturnType<typeof scopes>>["target"],
  mode: TransferMode,
): MapOperationPreviewContext {
  return {
    layout: layout(),
    space: space(),
    userId: USER,
    type: mode,
    sourceMapId: A,
    targetMapId: B,
    parentId: "root",
    input: { roots: ["function"] },
    sourceScope: source,
    targetScope: target,
  };
}

/** 真实走一遍预览 → 变更生成，但不发布；返回可注入故障的 changes。 */
async function preparePublish(mode: TransferMode = "move") {
  const { source, target } = await scopes();
  const ctx = context(source, target, mode);
  const draft = await buildTransferPreview(ctx, mode);
  const created = await createPreviewRecord(space(), {
    type: mode,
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
  const changes = await buildTransferChanges(ctx, created.preview, mode);
  return { created, changes, draft };
}

/** 预占第一个目标节点目录，制造「目标写失败」。 */
async function blockFirstTarget(changes: readonly { kind: string; target: string }[]): Promise<string> {
  const first = changes.find((change) => change.kind === "create-dir");
  assert.ok(first, "move changes 必须含 create-dir");
  const abs = path.join(space().spaceRoot, first.target);
  await fse.ensureDir(abs);
  return abs;
}

describe("R02 两图发布恢复（确定性故障注入）", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await seed();
    ensureTransferHandlers();
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("发布决定前中断：恢复回滚，两图保持预览前状态，操作 cancelled", async () => {
    const { created } = await preparePublish("move");
    const operationId = created.operation.operation_id;

    // 模拟：暂存已写，但 operation.status 仍是 prepared（决定尚未落盘）。
    await fse.ensureDir(stagingDirOf(operationId));
    await fse.outputFile(path.join(stagingDirOf(operationId), "partial.tmp"), "uncommitted");
    assert.equal((await readOperation(space(), operationId))?.status, "prepared");
    assert.equal(await fse.pathExists(journalPath(operationId)), false);

    assert.equal(await recoverOperation(space(), operationId), "rolled-back");
    const operation = await readOperation(space(), operationId);
    assert.equal(operation?.status, "cancelled");
    assert.equal(await fse.pathExists(stagingDirOf(operationId)), false);
    // 决定未落盘 → 目标不得被写、源不得被删。
    assert.equal(await fse.pathExists(nodeFile(A, "function")), true);
    assert.equal(await fse.pathExists(nodeFile(B, "function-n2")), false);
    assert.equal(await fse.pathExists(nodeFile(B, "function")), true);
  });

  it("目标写失败：源不被提前删除，操作保持 committing 且 journal 可续做", async () => {
    const { created, changes } = await preparePublish("move");
    const operationId = created.operation.operation_id;
    await blockFirstTarget(changes);

    await assert.rejects(
      () => commitPublish(space(), { operationId, changes }),
      (err: unknown) => isMapErrorCode(err, "OPERATION_CONFLICT"),
    );

    // 「目标先写、源后删」：第一条就失败时，A 的内容与学习记录必须完整保留。
    assert.equal(await fse.pathExists(nodeFile(A, "function")), true);
    assert.equal(await fse.pathExists(nodeFile(A, "function", "mastery.json")), true);
    assert.equal(await fse.pathExists(nodeFile(A, "linear")), true);
    const aMap = await fse.readJson(path.join(space().mapDirOf(A), "map.json"));
    assert.ok((aMap.children as { id: string }[]).some((child) => child.id === "function"));

    // 发布决定已落盘、journal 保留且尚未应用任何条目 → 重启可续做。
    assert.equal((await readOperation(space(), operationId))?.status, "committing");
    const journal = await fse.readJson(journalPath(operationId));
    assert.equal(journal.appliedIds.length, 0);
    assert.ok(journal.entries.length > 0);
  });

  it("发布决定后中断：排除冲突后续做，两图一致并可 finalize 接续操作", async () => {
    const { created, changes, draft } = await preparePublish("move");
    const operationId = created.operation.operation_id;
    const blocked = await blockFirstTarget(changes);
    await assert.rejects(
      () => commitPublish(space(), { operationId, changes }),
      (err: unknown) => isMapErrorCode(err, "OPERATION_CONFLICT"),
    );

    // 模拟运维清掉冲突后重启恢复。
    await fse.remove(blocked);
    assert.equal(await recoverOperation(space(), operationId), "resumed");
    assert.equal((await readOperation(space(), operationId))?.status, "committing");

    await finalizePublish(space(), operationId, {
      summary: draft.summary,
      objects: draft.objects ?? [],
    });

    const operation = await readOperation(space(), operationId);
    assert.equal(operation?.status, "completed");
    assert.equal(operation?.objects.length, 2);
    assert.equal(await fse.pathExists(stagingDirOf(operationId)), false);

    // B 得到完整副本 + 随迁记录；A 的源节点与父索引被摘除；内容可继续读。
    assert.equal(await fse.pathExists(nodeFile(B, "function-n2")), true);
    assert.equal(await fse.pathExists(nodeFile(B, "linear")), true);
    assert.equal(await fse.pathExists(nodeFile(B, "function-n2", "mastery.json")), true);
    assert.ok(
      (await fse.readFile(nodeFile(B, "function-n2", "intro.html"), "utf-8")).includes(FINGERPRINT),
    );
    assert.equal(await fse.pathExists(nodeFile(A, "function")), false);
    const aMap = await fse.readJson(path.join(space().mapDirOf(A), "map.json"));
    assert.equal((aMap.children as { id: string }[]).some((child) => child.id === "function"), false);
    // B 原有同名节点不能被恢复流程误删。
    assert.equal(await fse.pathExists(nodeFile(B, "function")), true);
  });

  it("committing 但 journal 丢失：标记 failed 而不是误判 completed", async () => {
    const { created } = await preparePublish("copy");
    const operationId = created.operation.operation_id;
    await updateOperation(space(), operationId, { status: "committing" });
    assert.equal(await fse.pathExists(journalPath(operationId)), false);

    assert.equal(await recoverOperation(space(), operationId), "nothing");
    const operation = await readOperation(space(), operationId);
    assert.equal(operation?.status, "failed");
    assert.match(String(operation?.error), /暂存丢失/);
    // 无法自愈时两图保持原样，交给人工核对。
    assert.equal(await fse.pathExists(nodeFile(A, "function")), true);
    assert.equal(await fse.pathExists(nodeFile(B, "function-n2")), false);
  });

  it("完整双图发布 + 重复确认幂等 + Git 失败降级为待补快照", async () => {
    const { preview, operation } = await createOperationPreview(layout(), USER, {
      type: "move",
      source_map_id: A,
      target_map_id: B,
      parent_id: "root",
      input: { roots: ["function", "linear"] },
    });
    const first = await confirmOperationPreview(layout(), USER, operation.operation_id, {
      preview_token: preview.preview_token,
    });
    assert.equal(first.status, "completed", JSON.stringify(first.differences));

    // 父子重复入选收敛为一棵闭合子树：只产生 2 个对象，不重复发布。
    assert.equal(first.operation.objects.length, 2);
    assert.equal(await fse.pathExists(nodeFile(B, "function-n2")), true);
    assert.equal(await fse.pathExists(nodeFile(A, "function")), false);

    // R02 重复确认：同一 operationId 第二次确认幂等返回 completed，不重复写节点。
    const second = await confirmOperationPreview(layout(), USER, operation.operation_id, {
      preview_token: preview.preview_token,
    });
    assert.equal(second.status, "completed");
    const bMap = await fse.readJson(path.join(space().mapDirOf(B), "map.json"));
    const ids = (bMap.children as { id: string }[]).map((child) => child.id);
    assert.equal(ids.filter((id) => id === "function-n2").length, 1, "副本不应重复挂载");

    // 单边 Git 失败：本样本没有 Git 仓库，源侧记录「删除节点目录」时 git add 会失败。
    // 关键回归点是「内容已发布、Git 降级」——操作必须保持 completed，快照必须明确记为
    // pending/unavailable 供操作详情定位，绝不能被降级成 failed 或留下 null。
    assert.equal(first.operation.status, "completed");
    assert.ok(first.operation.source_snapshot, "source_snapshot 不应为空");
    assert.ok(first.operation.target_snapshot, "target_snapshot 不应为空");
    const snapshotStates = [
      String(first.operation.source_snapshot.status),
      String(first.operation.target_snapshot.status),
    ];
    for (const state of snapshotStates) {
      assert.ok(
        ["recorded", "pending", "unavailable"].includes(state),
        `快照状态必须是明确枚举，实际 ${state}`,
      );
    }
    assert.ok(
      snapshotStates.some((state) => state === "pending" || state === "unavailable"),
      `无 Git 环境应至少有一侧降级为待补，实际 ${snapshotStates.join("/")}`,
    );
  });
});
