import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { runRealCaseAndSaveOnPass } from "./_helpers.js";
import { findEvent } from "../agents/sse-helpers.js";
import { SkipCaseError, type RealMode, dirContainsText } from "./_helpers.js";
import {
  FIXTURE_E09_NODE_ID,
  FIXTURE_MAP_B,
  FIXTURE_PAGE_E09_SPLIT,
} from "../test-cases/_fixtures/multi-map/fixtures.js";
import { resolveDataSpace, resolveLayout } from "../services/knowledge-maps/paths.js";

/**
 * mm-e09-big-read (real) — E09 的模型侧：真模型在拆出大图读已迁页。
 *
 * P1-2（2026-12-09）：perf-split 种子（A 约 2210 节点，B 为拆出的约 221 节点子树）。
 * 真模型在 map-b 按节点 id 打开已迁指纹页并回显 h1。
 * 大规模打开/切换耗时与轮询核对由 perf 专属 spec（e2e/multi-map-e09-perf.spec.ts，
 * 主配置排除，scripts/perf-multi-map.mjs 单独跑）覆盖。
 *
 * 录制：TEST_REAL_MODE=force-real-and-record node --import tsx --test src/test-real/mm-e09-big-read-real.test.ts
 * 回放：npm run test:real:only-cached（0 token，依赖提交的 recorded-responses.json）
 * 本文件不登记 scripts/test-multi-map.mjs；由 `test:real` scope 自动发现。
 */
describe("mm-e09-big-read (real)", () => {
  it("real: 真模型在大 B 图读已迁指纹页", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    try {
      await runRealCaseAndSaveOnPass("mm-e09-big-read", { realMode }, async (result) => {
        assert.equal(result.steps.length, 1, "应恰好跑完 B 内一 turn");
        const step = result.steps[0];
        assert.ok(findEvent(step.sseEvents, "done"), "应有 done 事件");
        assert.ok(
          step.aiText.includes(FIXTURE_PAGE_E09_SPLIT),
          `模型答复应含已迁页指纹，实际：${JSON.stringify(step.aiText.slice(0, 300))}`,
        );
        // 确定性：B 的树确含该节点（“目标页面能从 B 的树找到”）+ raw-log 落盘。
        const space = resolveDataSpace(resolveLayout(result.dataDir), result.userId);
        assert.equal(
          await fse.pathExists(
            path.join(space.mapDirOf(FIXTURE_MAP_B), "nodes", FIXTURE_E09_NODE_ID, "intro.html"),
          ),
          true,
          "B 的树下应有已迁指纹页",
        );
        assert.ok(
          await dirContainsText(path.join(space.mapDirOf(FIXTURE_MAP_B), "llm-raw-logs"), FIXTURE_PAGE_E09_SPLIT),
          "B 的 raw-log 应含已迁页指纹",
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
