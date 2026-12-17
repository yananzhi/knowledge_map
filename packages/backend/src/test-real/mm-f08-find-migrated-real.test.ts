import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { runRealCaseAndSaveOnPass } from "./_helpers.js";
import { findEvent } from "../agents/sse-helpers.js";
import { SkipCaseError, type RealMode, dirContainsText } from "./_helpers.js";
import {
  FIXTURE_MAP_A,
  FIXTURE_MAP_B,
  FIXTURE_NODE_ID,
  FIXTURE_PAGE_A,
  FIXTURE_PAGE_B,
} from "../test-cases/_fixtures/multi-map/fixtures.js";
import { resolveDataSpace, resolveLayout } from "../services/knowledge-maps/paths.js";

/**
 * multi-map-f08-find (real) — E04 的模型侧：真模型在 B 找到迁入页。
 *
 * P0-1（2026-12-09）：种子把 A/function 移入 B 根（得 function-n2，B 自有 function 不动）。
 * 真模型在 map-b 跑一 turn：找到迁入页并报出节点 ID 与 h1。B 图内同时存在
 * 自有页（KW_B_FUNCTION）与迁入页（KW_A_FUNCTION），答错即红。
 *
 * 录制：TEST_REAL_MODE=force-real-and-record node --import tsx --test src/test-real/mm-f08-find-migrated-real.test.ts
 * 回放：npm run test:real:only-cached（0 token，依赖提交的 recorded-responses.json）
 * 本文件不登记 scripts/test-multi-map.mjs（mock 组保持免凭据）；由 `test:real` scope 自动发现。
 */
describe("multi-map-f08-find-migrated (real)", () => {
  it("real: 真模型在 B 找到迁入页并报出 ID 与标题", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    try {
      await runRealCaseAndSaveOnPass("mm-f08-find-migrated", { realMode }, async (result) => {
        assert.equal(result.steps.length, 1, "应恰好跑完 B 内一 turn");
        const step = result.steps[0];
        assert.ok(findEvent(step.sseEvents, "done"), "应有 done 事件");

        // 模型行为：报出迁入页的节点 ID 与 A 指纹（B 自有页是 KW_B_FUNCTION，答它即错）。
        assert.ok(
          step.aiText.includes("function-n2"),
          `模型答复应含迁入页节点 ID function-n2，实际：${JSON.stringify(step.aiText.slice(0, 400))}`,
        );
        assert.ok(
          step.aiText.includes(FIXTURE_PAGE_A),
          `模型答复应含迁入页指纹 ${FIXTURE_PAGE_A}，实际：${JSON.stringify(step.aiText.slice(0, 400))}`,
        );

        // 确定性：种子落盘形状（B 得迁入页 + 随迁 mastery、A 已摘除、B 自有页不动）。
        const space = resolveDataSpace(resolveLayout(result.dataDir), result.userId);
        const migratedPage = await fse.readFile(
          path.join(space.mapDirOf(FIXTURE_MAP_B), "nodes", "function-n2", "intro.html"),
          "utf-8",
        );
        assert.ok(migratedPage.includes(FIXTURE_PAGE_A), "B/function-n2 页应含 A 指纹");
        const ownPage = await fse.readFile(
          path.join(space.mapDirOf(FIXTURE_MAP_B), "nodes", FIXTURE_NODE_ID, "intro.html"),
          "utf-8",
        );
        assert.ok(ownPage.includes(FIXTURE_PAGE_B), "B 自有 function 页应保持 B 指纹");
        assert.equal(
          await fse.pathExists(path.join(space.mapDirOf(FIXTURE_MAP_A), "nodes", FIXTURE_NODE_ID)),
          false,
          "A 的 function 目录应已摘除（移入非复制）",
        );
        const migratedMastery = await fse.readJson(
          path.join(space.mapDirOf(FIXTURE_MAP_B), "nodes", "function-n2", "mastery.json"),
        );
        assert.equal(migratedMastery.mastery, "mastered", "迁入页应随迁 mastery（A 侧为 mastered）");

        // 确定性：B 的 raw-log 含 A 指纹——证明工具确实把迁入页字节交给了模型。
        assert.ok(
          await dirContainsText(path.join(space.mapDirOf(FIXTURE_MAP_B), "llm-raw-logs"), FIXTURE_PAGE_A),
          "B 的 raw-log 应含迁入页指纹",
        );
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
