import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { runRealCaseAndSaveOnPass } from "./_helpers.js";
import { findEvent } from "../agents/sse-helpers.js";
import { SkipCaseError, type RealMode, dirContainsText } from "./_helpers.js";
import {
  FIXTURE_MAP_B,
  FIXTURE_NODE_ID,
  FIXTURE_PAGE_E01_LEGACY,
  FIXTURE_PAGE_E01_B,
} from "../test-cases/_fixtures/multi-map/fixtures.js";
import { resolveDataSpace, resolveLayout } from "../services/knowledge-maps/paths.js";
import { LEGACY_MAP_ID } from "../services/knowledge-maps/layout-migration.js";

/**
 * mm-e01-compat-write (real) — E01 的模型侧：真模型在兼容图读写 + B 同名区分。
 *
 * P1-2（2026-12-09）：migrated-v0 种子（V14 旧目录真迁移 + B 同名异义页）。
 * turn 1 在 map-legacy 读旧指纹并改标题；turn 2 在 map-b 读同名异义页。
 * UI 侧（升级旅程、默认选中、旧书签）由 e2e multi-map-f01-upgrade 覆盖（另行落盘）。
 *
 * 录制：TEST_REAL_MODE=force-real-and-record node --import tsx --test src/test-real/mm-e01-compat-write-real.test.ts
 * 回放：npm run test:real:only-cached（0 token，依赖提交的 recorded-responses.json）
 * 本文件不登记 scripts/test-multi-map.mjs；由 `test:real` scope 自动发现。
 */
describe("mm-e01-compat-write (real)", () => {
  it("real: 兼容图读写 + B 同名异义页", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    try {
      await runRealCaseAndSaveOnPass("mm-e01-compat-write", { realMode }, async (result) => {
        assert.equal(result.steps.length, 2, "应恰好跑完兼容图 + B 两 turns");
        const space = resolveDataSpace(resolveLayout(result.dataDir), result.userId);

        // turn 1（兼容图）：读到旧指纹 + 写新标题落盘。
        const compat = result.steps[0];
        assert.ok(findEvent(compat.sseEvents, "done"), "step[0] 应有 done 事件");
        assert.ok(
          compat.aiText.includes(FIXTURE_PAGE_E01_LEGACY),
          `兼容图答复应含旧指纹，实际：${JSON.stringify(compat.aiText.slice(0, 300))}`,
        );
        const compatPage = await fse.readFile(
          path.join(space.mapDirOf(LEGACY_MAP_ID), "nodes", FIXTURE_NODE_ID, "intro.html"),
          "utf-8",
        );
        assert.ok(compatPage.includes("函数（升级版）"), "兼容图页应含模型写入的新标题");
        assert.ok(
          await dirContainsText(
            path.join(space.mapDirOf(LEGACY_MAP_ID), "llm-raw-logs"),
            FIXTURE_PAGE_E01_LEGACY,
          ),
          "兼容图 raw-log 应含旧指纹",
        );

        // turn 2（B 图）：同名页，异指纹，不串。
        const bStep = result.steps[1];
        assert.ok(findEvent(bStep.sseEvents, "done"), "step[1] 应有 done 事件");
        assert.ok(
          bStep.aiText.includes(FIXTURE_PAGE_E01_B),
          `B 图答复应含 B 指纹，实际：${JSON.stringify(bStep.aiText.slice(0, 300))}`,
        );
        assert.ok(
          !bStep.aiText.includes(FIXTURE_PAGE_E01_LEGACY),
          "B 图答复不应含兼容图指纹（串图）",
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
