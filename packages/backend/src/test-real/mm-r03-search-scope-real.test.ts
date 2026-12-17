import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { runRealCaseAndSaveOnPass } from "./_helpers.js";
import { findEvent } from "../agents/sse-helpers.js";
import { SkipCaseError, type RealMode, dirContainsText } from "./_helpers.js";
import {
  FIXTURE_MAP_A,
  FIXTURE_MAP_B,
  FIXTURE_PAGE_A,
  FIXTURE_PAGE_B,
} from "../test-cases/_fixtures/multi-map/fixtures.js";
import { resolveDataSpace, resolveLayout } from "../services/knowledge-maps/paths.js";

/**
 * mm-r03-search-scope (real) — R03 的模型侧：真模型按图搜索。
 *
 * P1-2（2026-12-09）：two-maps 种子；A/B 各一 turn 搜自家指纹。
 * search_content 是 silent 工具（无 SSE），断言 aiText 回显 + raw-log 落盘。
 * 路由层五家族隔离由 mock（map-scope-families.test.ts）覆盖。
 *
 * 录制：TEST_REAL_MODE=force-real-and-record node --import tsx --test src/test-real/mm-r03-search-scope-real.test.ts
 * 回放：npm run test:real:only-cached（0 token，依赖提交的 recorded-responses.json）
 * 本文件不登记 scripts/test-multi-map.mjs；由 `test:real` scope 自动发现。
 */
describe("mm-r03-search-scope (real)", () => {
  it("real: 真模型在各图只搜到自家内容", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    try {
      await runRealCaseAndSaveOnPass("mm-r03-search-scope", { realMode }, async (result) => {
        assert.equal(result.steps.length, 2, "应恰好跑完 A/B 两 turns");
        const space = resolveDataSpace(resolveLayout(result.dataDir), result.userId);
        const expectations = [
          { mapId: FIXTURE_MAP_A, own: FIXTURE_PAGE_A, other: FIXTURE_PAGE_B },
          { mapId: FIXTURE_MAP_B, own: FIXTURE_PAGE_B, other: FIXTURE_PAGE_A },
        ] as const;
        for (let i = 0; i < expectations.length; i++) {
          const { mapId, own, other } = expectations[i];
          const step = result.steps[i];
          assert.ok(findEvent(step.sseEvents, "done"), `step[${i}](${mapId}) 应有 done 事件`);
          assert.ok(
            step.aiText.includes(own),
            `step[${i}](${mapId}) 应报自家指纹，实际：${JSON.stringify(step.aiText.slice(0, 300))}`,
          );
          assert.ok(
            !step.aiText.includes(other),
            `step[${i}](${mapId}) 不应报另一图指纹（串图）`,
          );
          assert.ok(
            await dirContainsText(path.join(space.mapDirOf(mapId), "llm-raw-logs"), own),
            `${mapId} 的 raw-log 应含搜索命中的自家指纹`,
          );
        }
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
