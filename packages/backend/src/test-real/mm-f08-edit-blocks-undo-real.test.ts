import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { runRealCaseAndSaveOnPass } from "./_helpers.js";
import { findEvent } from "../agents/sse-helpers.js";
import { SkipCaseError, type RealMode } from "./_helpers.js";
import {
  FIXTURE_MAP_A,
  FIXTURE_MAP_B,
  FIXTURE_NODE_ID,
} from "../test-cases/_fixtures/multi-map/fixtures.js";
import { resolveDataSpace, resolveLayout } from "../services/knowledge-maps/paths.js";
import { GitStateService } from "../services/git-state-service.js";
import { queryOperations, readOperation } from "../services/knowledge-maps/operation-service.js";
import { createOperationPreview } from "../services/knowledge-maps/preview-service.js";
import { isMapErrorCode } from "../services/knowledge-maps/catalog-service.js";
import { ensureTransferHandlers } from "../services/map-transfer/transfer-service.js";

/**
 * multi-map-f08-edit (real) — E05 的模型侧：真模型编辑后 move-undo 被阻塞。
 *
 * P0-1（2026-12-09）：种子把 A/function 移入 B（得 function-n2，两图快照 recorded）。
 * 真模型在 map-b 跑一 turn，把迁入页标题改成「函数初识」。测试随后复刻生产路由
 * 的 turn 后提交纪律（chat-send-routes 的 post-prompt autoCommit），再做 move-undo
 * 预览——目标图 HEAD 已超前快照，必须抛 REVERT_BLOCKED，且两图内容零回滚。
 *
 * 语义说明：撤销阻塞只认 git HEAD（assertUnchanged），未提交的脏树不会触发；
 * 生产正是靠路由层 pre/post-prompt 提交把 turn 改动变成 HEAD 推进。编辑本身来自
 * 真模型，测试内的 post-commit 只是复刻这一纪律，不是替模型改数据。
 *
 * 录制：TEST_REAL_MODE=force-real-and-record node --import tsx --test src/test-real/mm-f08-edit-blocks-undo-real.test.ts
 * 回放：npm run test:real:only-cached（0 token，依赖提交的 recorded-responses.json）
 * 本文件不登记 scripts/test-multi-map.mjs（mock 组保持免凭据）；由 `test:real` scope 自动发现。
 */
describe("multi-map-f08-edit-blocks-undo (real)", () => {
  it("real: 真模型编辑迁入页后 move-undo 被 REVERT_BLOCKED", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    try {
      await runRealCaseAndSaveOnPass("mm-f08-edit-blocks-undo", { realMode }, async (result) => {
        assert.equal(result.steps.length, 1, "应恰好跑完 B 内一 turn");
        const step = result.steps[0];
        assert.ok(findEvent(step.sseEvents, "done"), "应有 done 事件");
        assert.ok(
          step.aiText.includes("函数初识"),
          `模型答复应提及新标题「函数初识」，实际：${JSON.stringify(step.aiText.slice(0, 400))}`,
        );

        const layout = resolveLayout(result.dataDir);
        const space = resolveDataSpace(layout, result.userId);
        const migratedPagePath = path.join(space.mapDirOf(FIXTURE_MAP_B), "nodes", "function-n2", "intro.html");

        // 门 1（fail-honest）：模型真改了页才继续，否则后文阻塞断言无意义。
        const editedPage = await fse.readFile(migratedPagePath, "utf-8");
        assert.ok(editedPage.includes("函数初识"), "B/function-n2 页应含模型写入的新标题「函数初识」");

        // 复刻生产路由的 turn 后提交纪律（chat-send-routes post-prompt）。
        const git = new GitStateService(space.mapsDir);
        const postCommit = await git.autoCommitIfAvailable(FIXTURE_MAP_B, "post-prompt: 改迁入页标题");
        assert.ok(postCommit, "post-prompt 提交应成功（git 不可用则 E05 前提不成立）");

        // 找到种子创建的 move 操作（种子内恰好一次 move）。
        ensureTransferHandlers();
        const moves = await queryOperations(space, { type: "move", status: "completed", limit: 10, offset: 0 });
        assert.equal(moves.total, 1, "应恰好有一条已完成的 move 操作");
        const moveId = moves.items[0].operation_id;

        // 目标图 HEAD 已超前快照 → move-undo 预览必须抛 REVERT_BLOCKED。
        await assert.rejects(
          () =>
            createOperationPreview(layout, result.userId, {
              type: "move-undo",
              source_map_id: FIXTURE_MAP_A,
              target_map_id: FIXTURE_MAP_B,
              parent_id: "root",
              input: { original_operation_id: moveId },
            }),
          (err: unknown) => isMapErrorCode(err, "REVERT_BLOCKED"),
          "目标图被真模型改过后，move-undo 预览应被 REVERT_BLOCKED",
        );

        // 阻塞后零回滚：B 页仍是编辑后内容、A 仍无 function、原 move 仍 completed。
        const stillEdited = await fse.readFile(migratedPagePath, "utf-8");
        assert.ok(stillEdited.includes("函数初识"), "阻塞后 B 页不应被回滚");
        assert.equal(
          await fse.pathExists(path.join(space.mapDirOf(FIXTURE_MAP_A), "nodes", FIXTURE_NODE_ID)),
          false,
          "阻塞后 A 不应恢复 function 目录",
        );
        const moveOp = await readOperation(space, moveId);
        assert.equal(moveOp?.status, "completed", "原 move 操作应保持 completed");
      });
    } catch (err) {
      if (err instanceof SkipCaseError) {
        t.skip(err.message);
        return;
      }
      throw err;
    }
  });
});
