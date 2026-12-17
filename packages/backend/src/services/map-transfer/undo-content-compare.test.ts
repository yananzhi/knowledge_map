import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { removeDirWithRetry } from "../../_test-utils.js";
import { resolveDataSpace, resolveLayout } from "../knowledge-maps/paths.js";
import { ensureTransferHandlers } from "./transfer-service.js";
import {
  createOperationPreview,
  confirmOperationPreview,
} from "../knowledge-maps/preview-service.js";
import {
  FIXTURE_MAP_A,
  FIXTURE_MAP_B,
  createTwoMapsV1,
} from "../../test-cases/_fixtures/multi-map/fixtures.js";

/**
 * P2-1：撤销内容级比对。
 *
 * 快照非 recorded（无 Git / 提交失败）时，copy-undo 不再只告警：
 * 逐对比较副本与源（标题/状态/标签/子节点/页面字节），不一致 → REVERT_BLOCKED。
 * 语义复刻 git-head 门：源、目标任一侧改过都拦（保守但安全，且与有 Git 时一致）。
 * move-undo 无内容基线（源已摘除），保持告警（见末条用例与代码注释）。
 */
const TEST_DIR = path.join(process.cwd(), "data-test-undo-content-compare");

async function copyFunction(): Promise<string> {
  const layout = resolveLayout(TEST_DIR);
  const userId = "default";
  const { preview, operation } = await createOperationPreview(layout, userId, {
    type: "copy",
    source_map_id: FIXTURE_MAP_A,
    target_map_id: FIXTURE_MAP_B,
    parent_id: "root",
    input: { roots: ["function"] },
  });
  const confirmed = await confirmOperationPreview(layout, userId, operation.operation_id, {
    preview_token: preview.preview_token,
  });
  assert.equal(confirmed.status, "completed");
  return operation.operation_id;
}

async function previewUndo(
  originalOperationId: string,
  mode: "copy-undo" | "move-undo" = "copy-undo",
): Promise<{ status: "ok"; warnings: string[] } | { status: "blocked"; message: string }> {
  const layout = resolveLayout(TEST_DIR);
  const userId = "default";
  try {
    const { preview } = await createOperationPreview(layout, userId, {
      type: mode,
      source_map_id: FIXTURE_MAP_A,
      target_map_id: FIXTURE_MAP_B,
      parent_id: "root",
      input: { original_operation_id: originalOperationId },
    });
    return { status: "ok", warnings: preview.warnings as string[] };
  } catch (err) {
    return { status: "blocked", message: err instanceof Error ? err.message : String(err) };
  }
}

describe("P2-1 撤销内容级比对", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await createTwoMapsV1(TEST_DIR);
    ensureTransferHandlers();
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("T1 copy-undo 未改动（无 Git）：预览通过且无告警（已验证安全）", async () => {
    const opId = await copyFunction();
    const result = await previewUndo(opId);
    assert.equal(result.status, "ok");
    assert.deepEqual((result as { warnings: string[] }).warnings, []);
  });

  it("T2 副本页面被改 → REVERT_BLOCKED", async () => {
    const opId = await copyFunction();
    const space = resolveDataSpace(resolveLayout(TEST_DIR), "default");
    await fse.writeFile(
      path.join(space.mapDirOf(FIXTURE_MAP_B), "nodes", "function-n2", "intro.html"),
      "<html><body><h1>被改过</h1></body></html>",
    );
    const result = await previewUndo(opId);
    assert.equal(result.status, "blocked");
    assert.match((result as { message: string }).message, /REVERT_BLOCKED|不一致|被修改/);
  });

  it("T3 副本改标题 → REVERT_BLOCKED", async () => {
    const opId = await copyFunction();
    const space = resolveDataSpace(resolveLayout(TEST_DIR), "default");
    const nodePath = path.join(space.mapDirOf(FIXTURE_MAP_B), "nodes", "function-n2", "node.json");
    const node = await fse.readJson(nodePath);
    node.label = "改过名";
    await fse.writeJson(nodePath, node, { spaces: 2 });
    const result = await previewUndo(opId);
    assert.equal(result.status, "blocked");
  });

  it("T4 副本下加子节点 → REVERT_BLOCKED", async () => {
    const opId = await copyFunction();
    const space = resolveDataSpace(resolveLayout(TEST_DIR), "default");
    const nodePath = path.join(space.mapDirOf(FIXTURE_MAP_B), "nodes", "function-n2", "node.json");
    const node = await fse.readJson(nodePath);
    node.children = [...(node.children ?? []), "smuggled"];
    await fse.writeJson(nodePath, node, { spaces: 2 });
    const result = await previewUndo(opId);
    assert.equal(result.status, "blocked");
  });

  it("T5 源被改（副本未动）→ 同样拦（复刻 git-head 保守语义）", async () => {
    const opId = await copyFunction();
    const space = resolveDataSpace(resolveLayout(TEST_DIR), "default");
    await fse.writeFile(
      path.join(space.mapDirOf(FIXTURE_MAP_A), "nodes", "function", "intro.html"),
      "<html><body><h1>源被改过</h1></body></html>",
    );
    const result = await previewUndo(opId);
    assert.equal(result.status, "blocked");
  });

  it("T6 move-undo 无 Git：仍放行但保留告警（无基线可比）", async () => {    const layout = resolveLayout(TEST_DIR);
    const userId = "default";
    const { preview, operation } = await createOperationPreview(layout, userId, {
      type: "move",
      source_map_id: FIXTURE_MAP_A,
      target_map_id: FIXTURE_MAP_B,
      parent_id: "root",
      input: { roots: ["function"] },
    });
    const confirmed = await confirmOperationPreview(layout, userId, operation.operation_id, {
      preview_token: preview.preview_token,
    });
    assert.equal(confirmed.status, "completed");
    const result = await previewUndo(operation.operation_id, "move-undo");
    assert.equal(result.status, "ok");
    assert.ok((result as { warnings: string[] }).warnings.length > 0);
  });

  it("T7 二次撤销（全链路，Git 已自动初始化）→ REVERT_BLOCKED（git 门优先）", async () => {
    const opId = await copyFunction();
    const layout = resolveLayout(TEST_DIR);
    const userId = "default";
    // 第一次撤销成功（提交产生新 HEAD）。
    const first = await createOperationPreview(layout, userId, {
      type: "copy-undo",
      source_map_id: FIXTURE_MAP_A,
      target_map_id: FIXTURE_MAP_B,
      parent_id: "root",
      input: { original_operation_id: opId },
    });
    const done = await confirmOperationPreview(layout, userId, first.operation.operation_id, {
      preview_token: first.preview.preview_token,
    });
    assert.equal(done.status, "completed");
    // 第二次：git 门先发现 HEAD 已动（第一次撤销的提交），报 REVERT_BLOCKED。
    // 无 Git 时走缺失检查报 OPERATION_CONFLICT（见 transfer-review-tdd 状态机用例）。
    const second = await previewUndo(opId);
    assert.equal(second.status, "blocked");
    assert.match((second as { message: string }).message, /新提交/);
  });
});
